import { describe, expect, it } from 'vitest'
import { extractDeepLinks, extractFileArgs, parseDeepLink } from '@shared/deeplink'
import { formatBytes, formatTime, formatTimecode, parseTime, snapToFrame } from '@shared/time'

describe('时间格式化 / 解析', () => {
  it('formatTime', () => {
    expect(formatTime(0)).toBe('00:00.000')
    expect(formatTime(75.5)).toBe('01:15.500')
    expect(formatTime(3723.25)).toBe('01:02:03.250')
    expect(formatTime(59.9996, { ms: false })).toBe('01:00')
    expect(formatTime(-5)).toBe('00:00.000')
  })
  it('formatTimecode', () => {
    expect(formatTimecode(61.5, 30)).toBe('00:01:01:15')
  })
  it('parseTime 支持多种写法，非法返回 null', () => {
    expect(parseTime('75.5')).toBe(75.5)
    expect(parseTime('1:15.5')).toBe(75.5)
    expect(parseTime('01:02:03.25')).toBeCloseTo(3723.25)
    expect(parseTime('1:75')).toBeNull()
    expect(parseTime('abc')).toBeNull()
    expect(parseTime('')).toBeNull()
  })
  it('snapToFrame / formatBytes', () => {
    expect(snapToFrame(1.01, 30)).toBeCloseTo(1)
    expect(snapToFrame(1.02, 30)).toBeCloseTo(31 / 30)
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(10 * 1024 * 1024)).toBe('10 MB')
  })
})

describe('深链接', () => {
  it('解析 open（含中文与空格路径）', () => {
    const raw = `electronlab://open?path=${encodeURIComponent('/Users/me/视频 剪辑/a.mp4')}`
    expect(parseDeepLink(raw)).toEqual({ action: 'open', path: '/Users/me/视频 剪辑/a.mp4', raw })
  })
  it('兼容 Windows 路径与省略 // 的写法', () => {
    const r = parseDeepLink(`electronlab:open?path=${encodeURIComponent('C:\\Videos\\a.mp4')}`)
    expect(r).toMatchObject({ action: 'open', path: 'C:\\Videos\\a.mp4' })
  })
  it('拒绝网络路径、相对路径、未知页面与未知操作', () => {
    expect(parseDeepLink(`electronlab://open?path=${encodeURIComponent('\\\\evil\\share\\a.mp4')}`).action).toBe(
      'unknown'
    )
    expect(parseDeepLink('electronlab://open?path=a.mp4').action).toBe('unknown')
    expect(parseDeepLink('electronlab://navigate?page=../../etc').action).toBe('unknown')
    expect(parseDeepLink('electronlab://rm?path=/').action).toBe('unknown')
    expect(parseDeepLink('https://example.com').action).toBe('unknown')
    expect(parseDeepLink('not a url').action).toBe('unknown')
  })
  it('解析 navigate', () => {
    expect(parseDeepLink('electronlab://navigate?page=settings')).toMatchObject({
      action: 'navigate',
      page: 'settings'
    })
  })
  it('从 argv 中提取深链接与文件', () => {
    const argv = [
      '/app/ElectronLab',
      '--inspect=0',
      '.',
      'electronlab://navigate?page=apps',
      '/v/a.mp4',
      '/v/missing.mp4'
    ]
    expect(extractDeepLinks(argv)).toEqual(['electronlab://navigate?page=apps'])
    expect(extractFileArgs(argv, (p) => p === '/v/a.mp4')).toEqual(['/v/a.mp4'])
  })
})
