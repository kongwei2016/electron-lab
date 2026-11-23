/**
 * 多段剪辑的时间轴运算（纯函数）：
 *   - 片段（Segment）= 源视频上的一个保留区间 [start, end)，导出时按列表顺序拼接
 *   - 支持：规范化区间、分割、裁剪、重排、反选（删除选区保留其余）、序列时间换算、刻度计算
 */
import { clamp } from './time'
import type { Segment } from './types'

export interface Range {
  start: number
  end: number
}

/** 最短片段时长（秒），避免产生 0 帧片段 */
export const MIN_SEGMENT_SEC = 0.1

export const SEGMENT_COLORS = ['#4f8cff', '#2bb673', '#f5a623', '#e5534b', '#a371f7', '#1fb6c1', '#d4579f', '#8a9a5b']

export function pickColor(index: number): string {
  return SEGMENT_COLORS[index % SEGMENT_COLORS.length]!
}

/** 两个时间点 -> 合法区间（排序、夹取到 [0, duration]、长度不足返回 null） */
export function normalizeRange(a: number, b: number, duration: number): Range | null {
  if (![a, b, duration].every(Number.isFinite) || duration <= 0) return null
  const start = clamp(Math.min(a, b), 0, duration)
  const end = clamp(Math.max(a, b), 0, duration)
  return end - start >= MIN_SEGMENT_SEC ? { start, end } : null
}

export function rangeDuration(r: Range): number {
  return Math.max(0, r.end - r.start)
}

export function totalDuration(ranges: readonly Range[]): number {
  return ranges.reduce((sum, r) => sum + rangeDuration(r), 0)
}

/** 在 at 处把片段一分为二；at 太靠近边界时返回 null */
export function splitSegment(seg: Segment, at: number, newId: string): [Segment, Segment] | null {
  if (at - seg.start < MIN_SEGMENT_SEC || seg.end - at < MIN_SEGMENT_SEC) return null
  return [
    { ...seg, end: at },
    { ...seg, id: newId, start: at }
  ]
}

/** 拖动片段左/右边缘：保持最短时长且不越界 */
export function trimSegment(seg: Segment, edge: 'start' | 'end', t: number, duration: number): Segment {
  if (edge === 'start') {
    return { ...seg, start: clamp(t, 0, seg.end - MIN_SEGMENT_SEC) }
  }
  return { ...seg, end: clamp(t, seg.start + MIN_SEGMENT_SEC, duration) }
}

/** 整体平移片段（保持时长） */
export function moveSegment(seg: Segment, delta: number, duration: number): Segment {
  const len = seg.end - seg.start
  const start = clamp(seg.start + delta, 0, Math.max(0, duration - len))
  return { ...seg, start, end: start + len }
}

/** 列表内移动元素（用于片段排序） */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const out = list.slice()
  if (from < 0 || from >= out.length) return out
  const target = clamp(to, 0, out.length - 1)
  const [item] = out.splice(from, 1)
  out.splice(target, 0, item as T)
  return out
}

/** 区间并集（排序后合并重叠/相邻区间） */
export function mergeRanges(ranges: readonly Range[]): Range[] {
  const sorted = ranges
    .filter((r) => r.end > r.start)
    .map((r) => ({ ...r }))
    .sort((a, b) => a.start - b.start)
  const out: Range[] = []
  for (const r of sorted) {
    const last = out[out.length - 1]
    if (last && r.start <= last.end + 1e-6) last.end = Math.max(last.end, r.end)
    else out.push(r)
  }
  return out
}

/** 求补集：删除 ranges 后剩余的部分（「删除选中区间，保留其余」） */
export function invertRanges(ranges: readonly Range[], duration: number): Range[] {
  const merged = mergeRanges(ranges)
  const out: Range[] = []
  let cursor = 0
  for (const r of merged) {
    if (r.start - cursor >= MIN_SEGMENT_SEC) out.push({ start: cursor, end: Math.min(r.start, duration) })
    cursor = Math.max(cursor, r.end)
  }
  if (duration - cursor >= MIN_SEGMENT_SEC) out.push({ start: cursor, end: duration })
  return out
}

/**
 * 从片段中减去一个区间（「删除选区」），返回剩余部分（0~2 段）。
 * 左半段沿用原 id，右半段（若左半段存在）使用新 id。
 */
export function subtractRange(seg: Segment, cut: Range, newId: () => string): Segment[] {
  if (cut.end <= seg.start || cut.start >= seg.end) return [seg]
  const out: Segment[] = []
  if (cut.start - seg.start >= MIN_SEGMENT_SEC) out.push({ ...seg, end: cut.start })
  if (seg.end - cut.end >= MIN_SEGMENT_SEC) {
    out.push({ ...seg, id: out.length > 0 ? newId() : seg.id, start: cut.end })
  }
  return out
}

/** 查找某个时间点所在的片段（同一源） */
export function findSegmentAt(segments: readonly Segment[], sourceKey: string, t: number): Segment | undefined {
  return segments.find((s) => s.sourceKey === sourceKey && t >= s.start && t < s.end)
}

/** 成片时间 -> （片段序号, 源时间） */
export function locateInSequence(
  ranges: readonly Range[],
  outputTime: number
): { index: number; sourceTime: number } | null {
  let acc = 0
  for (let i = 0; i < ranges.length; i++) {
    const len = rangeDuration(ranges[i]!)
    if (outputTime < acc + len) return { index: i, sourceTime: ranges[i]!.start + (outputTime - acc) }
    acc += len
  }
  return null
}

/** （片段序号, 源时间） -> 成片时间 */
export function sequenceTime(ranges: readonly Range[], index: number, sourceTime: number): number {
  let acc = 0
  for (let i = 0; i < index && i < ranges.length; i++) acc += rangeDuration(ranges[i]!)
  const r = ranges[index]
  return r ? acc + clamp(sourceTime - r.start, 0, rangeDuration(r)) : acc
}

const NICE_STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600]

/** 根据缩放计算刻度间隔：保证相邻主刻度之间至少 minPx 像素 */
export function rulerStep(pxPerSec: number, minPx = 80): number {
  for (const step of NICE_STEPS) if (step * pxPerSec >= minPx) return step
  return NICE_STEPS[NICE_STEPS.length - 1]!
}

/**
 * 计算刻度；传入 range 时只生成可视窗口内的刻度（长视频高倍缩放时避免生成数万个节点）
 */
export function rulerTicks(
  duration: number,
  pxPerSec: number,
  minPx = 80,
  range?: { from: number; to: number }
): { step: number; major: number[]; minor: number[] } {
  const step = rulerStep(pxPerSec, minPx)
  const minorStep = step / 5
  const major: number[] = []
  const minor: number[] = []
  if (!(duration > 0) || !(pxPerSec > 0)) return { step, major, minor }
  const from = Math.max(0, range?.from ?? 0)
  const to = Math.min(duration, range?.to ?? duration)
  const first = Math.max(0, Math.ceil(from / minorStep - 1e-9))
  const last = Math.floor(to / minorStep + 1e-9)
  for (let i = first; i <= last; i++) {
    const t = Number((i * minorStep).toFixed(4))
    if (i % 5 === 0) major.push(t)
    else minor.push(t)
  }
  return { step, major, minor }
}
