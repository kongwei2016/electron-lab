/**
 * 媒体缓存：缩略图、波形、预览代理。按媒体 key 分目录，过期自动清理。
 */
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildThumbnailArgs, buildWaveformArgs } from '@shared/ffmpeg-args'
import type { ThumbnailSet } from '@shared/types'
import { runProcess } from './ffmpeg'

const CACHE_TTL_MS = 30 * 24 * 3600 * 1000

export async function exists(p: string): Promise<boolean> {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

/** 有限并发的 map（避免同时拉起几十个 ffmpeg） */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, i: number) => Promise<R>
): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i] as T, i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

export async function generateThumbnails(
  ffmpeg: string,
  cacheDir: string,
  p: { path: string; key: string; duration: number; count: number; height: number }
): Promise<ThumbnailSet> {
  const dir = join(cacheDir, 'thumbs', p.key)
  await mkdir(dir, { recursive: true })
  const now = new Date()
  await utimes(dir, now, now).catch(() => undefined)
  const times = Array.from({ length: p.count }, (_, i) => (p.duration * (i + 0.5)) / p.count)
  const results = await mapLimit(times, 4, async (t, i) => {
    const file = join(dir, `h${p.height}_n${p.count}_${i}.jpg`)
    if (await exists(file)) return { time: t, path: file }
    const tmp = join(dir, `h${p.height}_n${p.count}_${i}.tmp.jpg`)
    // 靠近结尾的时间点可能定位不到帧，失败后往前退一点重试
    for (const at of [t, Math.max(0, t - 1), Math.max(0, t * 0.9)]) {
      try {
        await runProcess({ bin: ffmpeg, args: buildThumbnailArgs(p.path, at, tmp, p.height), timeoutMs: 20_000 })
        if (await exists(tmp)) {
          await rename(tmp, file)
          return { time: t, path: file }
        }
      } catch {
        // 换个时间点重试
      }
    }
    return null
  })
  return { key: p.key, height: p.height, items: results.filter((x): x is { time: number; path: string } => x !== null) }
}

/**
 * 计算音频波形峰值：ffmpeg 解码为单声道 PCM 流，边读边按桶取最大绝对值（不落盘、内存恒定）。
 */
export async function computeWaveform(
  ffmpeg: string,
  cacheDir: string,
  p: { path: string; key: string; duration: number; buckets: number }
): Promise<number[]> {
  const dir = join(cacheDir, 'waveform')
  const file = join(dir, `${p.key}_${p.buckets}.json`)
  try {
    return JSON.parse(await readFile(file, 'utf8')) as number[]
  } catch {
    // 无缓存
  }
  const sampleRate = p.duration > 1800 ? 1000 : p.duration > 300 ? 2000 : 4000
  const perBucket = Math.max(1, (p.duration * sampleRate) / p.buckets)
  const peaks = new Float32Array(p.buckets)
  let sampleIndex = 0
  let carry: Buffer | null = null

  await runProcess({
    bin: ffmpeg,
    args: buildWaveformArgs(p.path, sampleRate),
    timeoutMs: 180_000,
    onStdout: (chunk) => {
      const buf: Buffer = carry ? Buffer.concat([carry, chunk]) : chunk
      const n = buf.length >> 1
      for (let i = 0; i < n; i++) {
        const v = Math.abs(buf.readInt16LE(i * 2)) / 32768
        const b = Math.min(p.buckets - 1, Math.floor(sampleIndex / perBucket))
        if (v > peaks[b]!) peaks[b] = v
        sampleIndex++
      }
      carry = buf.length & 1 ? buf.subarray(buf.length - 1) : null
    }
  })

  let max = 0.05
  for (const v of peaks) if (v > max) max = v
  const out = Array.from(peaks, (v) => Math.round((v / max) * 1000) / 1000)
  await mkdir(dir, { recursive: true })
  await writeFile(file, JSON.stringify(out)).catch(() => undefined)
  return out
}

/** 清理超过 TTL 未使用的缓存（启动时后台执行） */
export async function cleanupCache(cacheDir: string): Promise<number> {
  let removed = 0
  const expire = Date.now() - CACHE_TTL_MS
  for (const sub of ['thumbs', 'waveform', 'proxies']) {
    const dir = join(cacheDir, sub)
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const full = join(dir, name)
      const st = await stat(full).catch(() => null)
      if (st && st.mtimeMs < expire) {
        await rm(full, { recursive: true, force: true })
        removed++
      }
    }
  }
  return removed
}
