/**
 * 启动性能打点：统一换算为「距主进程启动的毫秒数」，渲染进程的打点通过 epoch 时间换算后合并。
 */
import type { StartupMark } from '@shared/types'

const marks: StartupMark[] = []

export function mark(name: string): void {
  marks.push({ name, t: Math.round(performance.now()) })
}

/** 渲染进程上报的打点：t 为 epoch 毫秒（performance.timeOrigin + performance.now()） */
export function addEpochMarks(list: StartupMark[]): void {
  for (const m of list) {
    if (typeof m?.name !== 'string' || typeof m?.t !== 'number') continue
    marks.push({ name: m.name.slice(0, 64), t: Math.round(m.t - performance.timeOrigin) })
  }
}

export function getMarks(): StartupMark[] {
  return [...marks].sort((a, b) => a.t - b.t)
}
