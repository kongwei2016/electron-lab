/** 时间 / 体积格式化与解析（纯函数，单元测试覆盖） */

export function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v))
}

/** 秒 -> "HH:MM:SS.mmm"；不足 1 小时省略小时位 */
export function formatTime(sec: number, opts: { ms?: boolean; forceHours?: boolean } = {}): string {
  const { ms = true, forceHours = false } = opts
  if (!Number.isFinite(sec) || sec < 0) sec = 0
  const totalMs = Math.round(sec * 1000)
  const h = Math.floor(totalMs / 3_600_000)
  const m = Math.floor((totalMs % 3_600_000) / 60_000)
  const s = Math.floor((totalMs % 60_000) / 1000)
  const msPart = totalMs % 1000
  const pad = (n: number, w = 2): string => String(n).padStart(w, '0')
  const base = h > 0 || forceHours ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
  return ms ? `${base}.${pad(msPart, 3)}` : base
}

/** 秒 -> 时间码 "HH:MM:SS:FF" */
export function formatTimecode(sec: number, fps: number): string {
  const f = fps > 0 ? fps : 30
  const totalFrames = Math.round(Math.max(0, sec) * f)
  const frames = totalFrames % Math.round(f)
  const totalSec = Math.floor(totalFrames / Math.round(f))
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(Math.floor(totalSec / 3600))}:${pad(Math.floor((totalSec % 3600) / 60))}:${pad(totalSec % 60)}:${pad(frames)}`
}

/**
 * 解析用户输入的时间：支持 "75.5"、"1:15.5"、"00:01:15.500"。
 * 非法输入返回 null。
 */
export function parseTime(input: string): number | null {
  const text = input.trim()
  if (!text) return null
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text)
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(text)
  if (!m) return null
  const h = m[1] ? Number(m[1]) : 0
  const min = Number(m[2])
  const s = Number(m[3])
  if (min >= 60 || s >= 60) return null
  return h * 3600 + min * 60 + s
}

/** 对齐到最近的帧边界 */
export function snapToFrame(sec: number, fps: number): number {
  if (!(fps > 0)) return sec
  return Math.round(sec * fps) / fps
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '-'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = bytes
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)} ${units[i]}`
}

/** 人类可读的时长："1 小时 2 分"、"3 分 5 秒"、"12.3 秒" */
export function humanDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '-'
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)} 秒`
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = Math.round(sec % 60)
  return h > 0 ? `${h} 小时 ${m} 分` : `${m} 分 ${s} 秒`
}
