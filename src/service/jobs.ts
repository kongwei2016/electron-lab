/**
 * 长任务实现：多段导出（快速 / 精确 / 分段单独导出）、预览代理。
 * 统一约定：先写到同目录下的临时文件，成功后再 rename 为目标文件——取消或失败不会留下半截视频。
 */
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { AppError } from '@shared/errors'
import {
  buildConcatArgs,
  buildConcatList,
  buildFastCutArgs,
  buildPreciseExportArgs,
  buildProxyArgs,
  targetCanvas
} from '@shared/ffmpeg-args'
import type { ExportRequest, ExportSegment } from '@shared/types'
import { runProcess } from './ffmpeg'
import { exists } from './media-cache'
import { probe } from './probe'
import type { TaskContext } from './task-queue'

export interface JobEnv {
  ffmpegPath: string | null
  ffprobePath: string | null
  tempDir: string
  cacheDir: string
  hardwareEncoders: string[]
  log: (level: 'info' | 'warn', message: string) => void
}

function requireFfmpeg(env: JobEnv): string {
  if (!env.ffmpegPath) throw new AppError('FFMPEG_NOT_FOUND', '未找到 ffmpeg，请在 设置 → 高级 中配置路径')
  return env.ffmpegPath
}

/** /a/b/out.mp4 -> /a/b/.out.partial-xxxx.mp4（保留扩展名，ffmpeg 依此选择封装格式） */
function partialPath(output: string): string {
  const ext = extname(output)
  return join(dirname(output), `.${basename(output, ext)}.partial-${randomBytes(3).toString('hex')}${ext}`)
}

/** /a/b/out.mp4 + 3 -> /a/b/out_03.mp4 */
export function numberedPath(output: string, index: number, total: number): string {
  const ext = extname(output)
  const width = Math.max(2, String(total).length)
  return join(dirname(output), `${basename(output, ext)}_${String(index).padStart(width, '0')}${ext}`)
}

const dur = (s: ExportSegment): number => Math.max(0, s.end - s.start)

export async function runExport(ctx: TaskContext, env: JobEnv, req: ExportRequest): Promise<{ outputs: string[] }> {
  const ffmpeg = requireFfmpeg(env)
  await mkdir(dirname(req.outputPath), { recursive: true })
  const total = req.segments.reduce((sum, s) => sum + dur(s), 0) || 1

  if (req.separateFiles) {
    const outputs: string[] = []
    let doneSec = 0
    for (let i = 0; i < req.segments.length; i++) {
      const seg = req.segments[i]!
      const out = numberedPath(req.outputPath, i + 1, req.segments.length)
      const base = doneSec
      await exportOne(ctx, env, ffmpeg, req, [seg], out, (sec, speed) => ctx.progress((base + sec) / total, speed))
      outputs.push(out)
      doneSec += dur(seg)
    }
    return { outputs }
  }
  await exportOne(ctx, env, ffmpeg, req, req.segments, req.outputPath, (sec, speed) => ctx.progress(sec / total, speed))
  return { outputs: [req.outputPath] }
}

async function exportOne(
  ctx: TaskContext,
  env: JobEnv,
  ffmpeg: string,
  req: ExportRequest,
  segments: ExportSegment[],
  output: string,
  onSec: (doneSec: number, speed?: string | null) => void
): Promise<void> {
  if (req.mode === 'fast') {
    const sameSource = segments.every((s) => s.path === segments[0]!.path)
    if (!sameSource) throw new AppError('UNSUPPORTED', '快速模式只支持同一个源视频的片段，请改用精确模式')
    await fastExport(ctx, env, ffmpeg, segments, output, onSec)
  } else {
    await preciseExport(ctx, env, ffmpeg, req, segments, output, onSec)
  }
}

/** 快速模式：逐段流复制 -> concat demuxer 拼接（不重新编码） */
async function fastExport(
  ctx: TaskContext,
  env: JobEnv,
  ffmpeg: string,
  segments: ExportSegment[],
  output: string,
  onSec: (doneSec: number, speed?: string | null) => void
): Promise<void> {
  await mkdir(env.tempDir, { recursive: true })
  const work = await mkdtemp(join(env.tempDir, 'export-'))
  const tmpOut = partialPath(output)
  try {
    const parts: string[] = []
    let doneSec = 0
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!
      const part = join(work, `part${String(i).padStart(4, '0')}.mkv`)
      const base = doneSec
      await runProcess({
        bin: ffmpeg,
        args: buildFastCutArgs(seg, part),
        signal: ctx.signal,
        onProgress: (p) => onSec(base + Math.min(dur(seg), p.outTimeSec ?? 0) * 0.95, p.speed)
      })
      parts.push(part)
      doneSec += dur(seg)
    }
    const list = join(work, 'list.ffconcat')
    await writeFile(list, buildConcatList(parts), 'utf8')
    await runProcess({ bin: ffmpeg, args: buildConcatArgs(list, tmpOut), signal: ctx.signal })
    await rename(tmpOut, output)
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined)
    await rm(tmpOut, { force: true }).catch(() => undefined)
  }
}

/** 精确模式：filter_complex 统一画布后 concat 重新编码；硬件编码失败自动回退 libx264 */
async function preciseExport(
  ctx: TaskContext,
  env: JobEnv,
  ffmpeg: string,
  req: ExportRequest,
  segments: ExportSegment[],
  output: string,
  onSec: (doneSec: number, speed?: string | null) => void
): Promise<void> {
  let { width, height, fps } = req.video
  if (!(width > 0 && height > 0 && fps > 0)) {
    const info = await probe(env.ffprobePath, segments[0]!.path)
    const canvas = targetCanvas(info.video?.width ?? 1280, info.video?.height ?? 720, height)
    width = canvas.width
    height = canvas.height
    fps = fps > 0 ? fps : (info.video?.fps ?? 30)
  }
  const preferred = req.video.encoder === 'hardware' ? (env.hardwareEncoders[0] ?? 'libx264') : 'libx264'
  const encoders = preferred === 'libx264' ? ['libx264'] : [preferred, 'libx264']
  const tmpOut = partialPath(output)
  try {
    for (let i = 0; i < encoders.length; i++) {
      const encoder = encoders[i]!
      const args = buildPreciseExportArgs({
        segments,
        output: tmpOut,
        width,
        height,
        fps,
        encoder,
        crf: req.video.crf,
        preset: req.video.preset,
        audioBitrate: req.audio.bitrate
      })
      try {
        env.log('info', `精确导出 encoder=${encoder} canvas=${width}x${height}@${fps}`)
        await runProcess({
          bin: ffmpeg,
          args,
          signal: ctx.signal,
          onProgress: (p) => onSec(p.outTimeSec ?? 0, p.speed)
        })
        await rename(tmpOut, output)
        return
      } catch (err) {
        const retry = i < encoders.length - 1 && err instanceof AppError && err.code === 'FFMPEG_FAILED'
        if (!retry) throw err
        env.log('warn', `硬件编码器 ${encoder} 失败，回退到 libx264：${err.message}`)
      }
    }
  } finally {
    await rm(tmpOut, { force: true }).catch(() => undefined)
  }
}

/** 预览代理：Chromium 无法直接播放的格式（ProRes / 10bit / AVI / WMV…）转为 540p H.264 */
export async function runProxy(
  ctx: TaskContext,
  env: JobEnv,
  p: { path: string; key: string; duration: number }
): Promise<{ outputs: string[] }> {
  const ffmpeg = requireFfmpeg(env)
  const dir = join(env.cacheDir, 'proxies')
  const out = join(dir, `${p.key}.mp4`)
  if (await exists(out)) return { outputs: [out] }
  await mkdir(dir, { recursive: true })
  const tmp = join(dir, `${p.key}.partial.mp4`)
  try {
    await runProcess({
      bin: ffmpeg,
      args: buildProxyArgs(p.path, tmp, 540),
      signal: ctx.signal,
      onProgress: (pr) => ctx.progress((pr.outTimeSec ?? 0) / (p.duration || 1), pr.speed)
    })
    await rename(tmp, out)
    return { outputs: [out] }
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined)
  }
}
