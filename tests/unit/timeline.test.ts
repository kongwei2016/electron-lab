import { describe, expect, it } from 'vitest'
import {
  invertRanges,
  locateInSequence,
  mergeRanges,
  MIN_SEGMENT_SEC,
  moveItem,
  moveSegment,
  normalizeRange,
  rulerStep,
  rulerTicks,
  sequenceTime,
  splitSegment,
  subtractRange,
  totalDuration,
  trimSegment
} from '@shared/timeline'
import type { Segment } from '@shared/types'

const seg = (start: number, end: number, id = 's1'): Segment => ({ id, sourceKey: 'k', start, end, color: '#000' })

describe('normalizeRange', () => {
  it('排序并夹取到 [0, duration]', () => {
    expect(normalizeRange(8, 2, 10)).toEqual({ start: 2, end: 8 })
    expect(normalizeRange(-3, 15, 10)).toEqual({ start: 0, end: 10 })
  })
  it('过短或非法输入返回 null', () => {
    expect(normalizeRange(1, 1 + MIN_SEGMENT_SEC / 2, 10)).toBeNull()
    expect(normalizeRange(Number.NaN, 2, 10)).toBeNull()
    expect(normalizeRange(1, 2, 0)).toBeNull()
  })
})

describe('splitSegment / trimSegment / moveSegment', () => {
  it('在中间分割为两段，右半段使用新 id', () => {
    const parts = splitSegment(seg(0, 10), 4, 'new')
    expect(parts).toEqual([seg(0, 4), seg(4, 10, 'new')])
  })
  it('分割点太靠近边界时不分割', () => {
    expect(splitSegment(seg(0, 10), 0.05, 'x')).toBeNull()
    expect(splitSegment(seg(0, 10), 9.99, 'x')).toBeNull()
  })
  it('裁剪保持最短时长且不越界', () => {
    expect(trimSegment(seg(2, 5), 'start', 6, 10).start).toBeCloseTo(5 - MIN_SEGMENT_SEC)
    expect(trimSegment(seg(2, 5), 'end', 20, 10).end).toBe(10)
    expect(trimSegment(seg(2, 5), 'start', -1, 10).start).toBe(0)
  })
  it('平移保持时长并限制在视频范围内', () => {
    expect(moveSegment(seg(2, 5), 10, 10)).toMatchObject({ start: 7, end: 10 })
    expect(moveSegment(seg(2, 5), -5, 10)).toMatchObject({ start: 0, end: 3 })
  })
})

describe('列表与区间运算', () => {
  it('moveItem 移动元素且不修改原数组', () => {
    const list = ['a', 'b', 'c', 'd']
    expect(moveItem(list, 0, 2)).toEqual(['b', 'c', 'a', 'd'])
    expect(moveItem(list, 3, 0)).toEqual(['d', 'a', 'b', 'c'])
    expect(list).toEqual(['a', 'b', 'c', 'd'])
  })
  it('mergeRanges 合并重叠区间', () => {
    expect(
      mergeRanges([
        { start: 5, end: 7 },
        { start: 1, end: 3 },
        { start: 2, end: 4 }
      ])
    ).toEqual([
      { start: 1, end: 4 },
      { start: 5, end: 7 }
    ])
  })
  it('invertRanges 求补集（删除选区保留其余）', () => {
    expect(invertRanges([{ start: 3, end: 5 }], 10)).toEqual([
      { start: 0, end: 3 },
      { start: 5, end: 10 }
    ])
    expect(invertRanges([{ start: 0, end: 10 }], 10)).toEqual([])
  })
  it('subtractRange 从片段中挖掉一段', () => {
    let n = 0
    const id = (): string => `n${++n}`
    expect(subtractRange(seg(0, 10), { start: 3, end: 5 }, id)).toEqual([seg(0, 3), seg(5, 10, 'n1')])
    expect(subtractRange(seg(0, 10), { start: 0, end: 4 }, id)).toEqual([seg(4, 10)])
    expect(subtractRange(seg(0, 10), { start: 11, end: 12 }, id)).toEqual([seg(0, 10)])
    expect(subtractRange(seg(2, 4), { start: 0, end: 10 }, id)).toEqual([])
  })
  it('totalDuration 累加片段时长', () => {
    expect(totalDuration([seg(1, 3), seg(5, 7.5)])).toBeCloseTo(4.5)
  })
})

describe('成片时间换算', () => {
  const ranges = [
    { start: 10, end: 12 },
    { start: 0, end: 3 }
  ]
  it('成片时间 -> 片段与源时间', () => {
    expect(locateInSequence(ranges, 1)).toEqual({ index: 0, sourceTime: 11 })
    expect(locateInSequence(ranges, 2.5)).toEqual({ index: 1, sourceTime: 0.5 })
    expect(locateInSequence(ranges, 5)).toBeNull()
  })
  it('片段与源时间 -> 成片时间', () => {
    expect(sequenceTime(ranges, 1, 1)).toBe(3)
    expect(sequenceTime(ranges, 0, 11)).toBe(1)
  })
})

describe('刻度', () => {
  it('相邻主刻度至少间隔 minPx 像素', () => {
    expect(rulerStep(100, 80)).toBe(1)
    expect(rulerStep(10, 80)).toBe(10)
  })
  it('只生成可视范围内的刻度', () => {
    const all = rulerTicks(60, 100, 80)
    const part = rulerTicks(60, 100, 80, { from: 10, to: 12 })
    expect(all.major).toHaveLength(61)
    expect(part.major).toEqual([10, 11, 12])
    expect(part.minor.every((t) => t >= 10 && t <= 12)).toBe(true)
  })
})
