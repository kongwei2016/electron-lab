/**
 * 集成测试：调用真实的 ffmpeg / ffprobe 二进制，验证本地服务的媒体管线。
 * 需要先执行 `npm run fetch:ffmpeg`（postinstall 会自动执行），缺少二进制时自动跳过。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ExportRequest } from '@shared/types'
import { runExport, runProxy, type JobEnv } from '../../src/service/jobs'
import { computeWaveform, generateThumbnails } from '../../src/service/media-cache'
import { probe } from '../../src/service/probe'
import type { TaskContext } from '../../src/service/task-queue'

const OS = ({ darwin: 'mac', win32: 'win', linux: 'linux' } as Record<string, string>)[process.platform]
const BIN = join(process.cwd(), 'resources', 'bin', `${OS}-${process.arch}`)
const exe = (n: string): string => join(BIN, process.platform === 'win32' ? `${n}.exe` : n)
const ffmpeg = exe('ffmpeg')
const ffprobe = exe('ffprobe')
const available = existsSync(ffmpeg) && existsSync(ffprobe)

function makeVideo(file: string, source: string, withAudio: boolean, seconds: number): void {
  const args = ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', source]
  if (withAudio) args.push('-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000')
  // -g 30：每秒一个关键帧，快速模式（关键帧对齐）的误差可控
  args.push('-t', String(seconds), '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-pix_fmt', 'yuv420p')
  if (withAudio) args.push('-c:a', 'aac', '-shortest')
  args.push('-y', file)
  execFileSync(ffmpeg, args)
}

function ctx(signal = new AbortController().signal): TaskContext & { values: number[] } {
  const values: number[] = []
  return { signal, values, progress: (f) => values.push(f) }
}

describe.skipIf(!available)('FFmpeg 媒体管线（真实二进制）', () => {
  let dir: string
  let srcA: string
  let srcB: string
  let env: JobEnv

  const request = (patch: Partial<ExportRequest>): ExportRequest => ({
    outputPath: join(dir, 'out.mp4'),
    mode: 'precise',
    separateFiles: false,
    segments: [],
    video: { encoder: 'libx264', crf: 26, preset: 'ultrafast', width: 0, height: 0, fps: 0 },
    audio: { bitrate: '128k' },
    ...patch
  })

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'pipeline-'))
    // 文件名包含空格、中文、括号与单引号，覆盖转义问题
    srcA = join(dir, '源 A (1080p).mp4')
    srcB = join(dir, "源'B 竖屏.mov")
    makeVideo(srcA, 'testsrc2=size=1920x1080:rate=30', true, 10)
    makeVideo(srcB, 'testsrc=size=720x1280:rate=25', false, 6)
    env = {
      ffmpegPath: ffmpeg,
      ffprobePath: ffprobe,
      tempDir: join(dir, 'tmp'),
      cacheDir: join(dir, 'cache'),
      hardwareEncoders: [],
      log: () => undefined
    }
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('探测媒体信息', async () => {
    const a = await probe(ffprobe, srcA)
    expect(a.duration).toBeCloseTo(10, 0)
    expect(a).toMatchObject({ playable: true, video: { codec: 'h264', width: 1920, height: 1080, fps: 30 } })
    expect(a.audio?.codec).toBe('aac')
    const b = await probe(ffprobe, srcB)
    expect(b.audio).toBeUndefined()
    expect(b.video).toMatchObject({ width: 720, height: 1280, fps: 25 })
  })

  it('生成缩略图（命中缓存时不重复生成）', async () => {
    const p = { path: srcA, key: 'a', duration: 10, count: 6, height: 72 }
    const first = await generateThumbnails(ffmpeg, env.cacheDir, p)
    expect(first.items).toHaveLength(6)
    expect(first.items.every((i) => existsSync(i.path))).toBe(true)
    const t0 = Date.now()
    await generateThumbnails(ffmpeg, env.cacheDir, p)
    expect(Date.now() - t0).toBeLessThan(500)
  })

  it('计算音频波形', async () => {
    const peaks = await computeWaveform(ffmpeg, env.cacheDir, { path: srcA, key: 'a', duration: 10, buckets: 200 })
    expect(peaks).toHaveLength(200)
    expect(Math.max(...peaks)).toBeCloseTo(1, 1)
    expect(peaks.slice(10, 190).every((v) => v > 0.5)).toBe(true)
  })

  it('快速模式：同源多段无损拼接', async () => {
    const out = join(dir, 'fast.mp4')
    const c = ctx()
    const res = await runExport(
      c,
      env,
      request({
        mode: 'fast',
        outputPath: out,
        segments: [
          { path: srcA, start: 1, end: 3, hasAudio: true },
          { path: srcA, start: 6, end: 8.5, hasAudio: true }
        ]
      })
    )
    expect(res.outputs).toEqual([out])
    const info = await probe(ffprobe, out)
    // 流复制按关键帧对齐（测试视频每秒一个关键帧），允许 ±1s 误差
    expect(Math.abs(info.duration - 4.5)).toBeLessThan(1.1)
    expect(info.video).toMatchObject({ width: 1920, height: 1080 })
    expect(c.values.length).toBeGreaterThan(0)
  })

  it('快速模式拒绝多源拼接', async () => {
    await expect(
      runExport(
        ctx(),
        env,
        request({
          mode: 'fast',
          outputPath: join(dir, 'x.mp4'),
          segments: [
            { path: srcA, start: 0, end: 1, hasAudio: true },
            { path: srcB, start: 0, end: 1, hasAudio: false }
          ]
        })
      )
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' })
  })

  it('精确模式：不同分辨率 / 帧率 / 有无音轨的多源拼接，帧级精确', async () => {
    const out = join(dir, 'precise.mp4')
    const c = ctx()
    await runExport(
      c,
      env,
      request({
        outputPath: out,
        segments: [
          { path: srcA, start: 2, end: 4, hasAudio: true },
          { path: srcB, start: 1, end: 3.5, hasAudio: false }
        ],
        video: { encoder: 'libx264', crf: 26, preset: 'ultrafast', width: 1280, height: 720, fps: 30 }
      })
    )
    const info = await probe(ffprobe, out)
    expect(Math.abs(info.duration - 4.5)).toBeLessThan(0.15)
    expect(info.video).toMatchObject({ width: 1280, height: 720, fps: 30 })
    expect(info.audio?.codec).toBe('aac')
    expect(c.values.at(-1)).toBeGreaterThan(0.8)
  })

  it('分段单独导出', async () => {
    const res = await runExport(
      ctx(),
      env,
      request({
        outputPath: join(dir, 'clip.mp4'),
        separateFiles: true,
        segments: [
          { path: srcA, start: 0, end: 1.5, hasAudio: true },
          { path: srcA, start: 5, end: 6, hasAudio: true }
        ],
        video: { encoder: 'libx264', crf: 28, preset: 'ultrafast', width: 640, height: 360, fps: 30 }
      })
    )
    expect(res.outputs).toEqual([join(dir, 'clip_01.mp4'), join(dir, 'clip_02.mp4')])
    const d = await Promise.all(res.outputs.map(async (p) => (await probe(ffprobe, p)).duration))
    expect(d[0]).toBeCloseTo(1.5, 0)
    expect(d[1]).toBeCloseTo(1, 0)
  })

  it('取消导出：任务以 TASK_CANCELED 结束且不留下半成品', async () => {
    const ac = new AbortController()
    const out = join(dir, 'canceled.mp4')
    const p = runExport(
      ctx(ac.signal),
      env,
      request({
        outputPath: out,
        segments: [{ path: srcA, start: 0, end: 10, hasAudio: true }],
        video: { encoder: 'libx264', crf: 18, preset: 'slow', width: 1920, height: 1080, fps: 30 }
      })
    )
    setTimeout(() => ac.abort(), 300)
    await expect(p).rejects.toMatchObject({ code: 'TASK_CANCELED' })
    expect(existsSync(out)).toBe(false)
    expect(readdirSync(dir).some((n) => n.includes('.partial-'))).toBe(false)
  })

  it('预览代理', async () => {
    const res = await runProxy(ctx(), env, { path: srcB, key: 'b', duration: 6 })
    const info = await probe(ffprobe, res.outputs[0]!)
    expect(info.video?.height).toBe(540)
    expect(info.playable).toBe(true)
  })
})
