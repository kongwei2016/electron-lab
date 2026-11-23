import { describe, expect, it } from 'vitest'
import {
  buildConcatList,
  buildFastCutArgs,
  buildPreciseExportArgs,
  containerOf,
  estimateBitrate,
  isLikelyPlayable,
  ProgressParser,
  targetCanvas,
  videoEncoderArgs
} from '@shared/ffmpeg-args'

describe('ffmpeg 参数构建', () => {
  it('concat 列表正确转义单引号', () => {
    expect(buildConcatList(["/tmp/it's a.mkv", 'C:\\v\\b.mkv'])).toBe(
      "ffconcat version 1.0\nfile '/tmp/it'\\''s a.mkv'\nfile 'C:\\v\\b.mkv'\n"
    )
  })

  it('快速剪切：输入定位 + 流复制', () => {
    const args = buildFastCutArgs({ path: '/a b.mp4', start: 1.5, end: 4 }, '/o.mkv')
    expect(args).toEqual(expect.arrayContaining(['-ss', '1.500', '-i', '/a b.mp4', '-t', '2.500', '-c', 'copy']))
    expect(args.indexOf('-ss')).toBeLessThan(args.indexOf('-i'))
  })

  it('精确导出：统一画布、缺音轨补静音、concat 拼接', () => {
    const args = buildPreciseExportArgs({
      segments: [
        { path: '/a.mp4', start: 0, end: 2, hasAudio: true },
        { path: '/b.mov', start: 5, end: 6.5, hasAudio: false }
      ],
      output: '/out.mp4',
      width: 1280,
      height: 720,
      fps: 29.97,
      encoder: 'libx264',
      crf: 20,
      preset: 'veryfast',
      audioBitrate: '192k'
    })
    const graph = args[args.indexOf('-filter_complex') + 1]!
    expect(graph).toContain('[0:v:0]scale=1280:720:force_original_aspect_ratio=decrease')
    expect(graph).toContain('fps=29.97')
    expect(graph).toContain('[0:a:0]aresample=48000')
    expect(graph).toContain('anullsrc=r=48000:cl=stereo,atrim=duration=1.500')
    expect(graph).toContain('[v0][a0][v1][a1]concat=n=2:v=1:a=1[outv][outa]')
    expect(args).toEqual(expect.arrayContaining(['-map', '[outv]', '-map', '[outa]', '-c:v', 'libx264', '-crf', '20']))
    expect(args).toContain('+faststart')
    expect(args[args.length - 1]).toBe('/out.mp4')
  })

  it('所有片段都没有音轨时不输出音频流', () => {
    const args = buildPreciseExportArgs({
      segments: [{ path: '/a.mp4', start: 0, end: 2, hasAudio: false }],
      output: '/out.mkv',
      width: 641,
      height: 361,
      fps: 25,
      encoder: 'libx264',
      crf: 20,
      preset: 'fast',
      audioBitrate: '128k'
    })
    const graph = args[args.indexOf('-filter_complex') + 1]!
    expect(graph).toContain('concat=n=1:v=1:a=0[outv]')
    expect(graph).toContain('scale=640:360') // 宽高修正为偶数
    expect(args).not.toContain('[outa]')
    expect(args).not.toContain('+faststart') // mkv 不需要
  })

  it('硬件编码器参数', () => {
    expect(videoEncoderArgs('h264_videotoolbox', 20, 'fast', 1080)).toEqual(
      expect.arrayContaining(['-c:v', 'h264_videotoolbox', '-b:v', '8000k'])
    )
    expect(videoEncoderArgs('h264_nvenc', 20, 'fast', 720)).toEqual(expect.arrayContaining(['-cq', '23']))
    expect(estimateBitrate(720, 26)).toBe(`${Math.round((8000 * (720 * 720)) / (1080 * 1080) / 2)}k`)
  })

  it('画布计算保持宽高比且为偶数', () => {
    expect(targetCanvas(1920, 1080, 720)).toEqual({ width: 1280, height: 720 })
    expect(targetCanvas(1080, 1920, 0)).toEqual({ width: 1080, height: 1920 })
    expect(targetCanvas(1280, 720, 1080)).toEqual({ width: 1280, height: 720 }) // 不放大
    expect(targetCanvas(0, 0, 720)).toEqual({ width: 1280, height: 720 })
  })

  it('容器与可播放性判断', () => {
    expect(containerOf('/a/B.MOV')).toBe('mov')
    expect(containerOf('/a/b.mkv')).toBe('mkv')
    expect(isLikelyPlayable('mov,mp4,m4a,3gp,3g2,mj2', 'h264', 'yuv420p')).toBe(true)
    expect(isLikelyPlayable('mov,mp4,m4a,3gp,3g2,mj2', 'h264', 'yuv420p10le')).toBe(false)
    expect(isLikelyPlayable('avi', 'mpeg4', 'yuv420p')).toBe(false)
    expect(isLikelyPlayable('matroska,webm', 'vp9', 'yuv420p')).toBe(true)
    expect(isLikelyPlayable('mov,mp4,m4a,3gp,3g2,mj2', 'prores', 'yuv422p10le')).toBe(false)
  })
})

describe('ProgressParser', () => {
  it('解析跨 chunk 的进度块', () => {
    const p = new ProgressParser()
    expect(p.push('frame=10\nout_time_us=1500000\nspe')).toEqual([])
    const blocks = p.push('ed=2.5x\nprogress=continue\nout_time_us=N/A\nout_time=00:00:03.250000\nprogress=end\n')
    expect(blocks).toEqual([
      { outTimeSec: 1.5, speed: '2.5x', fps: null, done: false },
      { outTimeSec: 3.25, speed: null, fps: null, done: true }
    ])
  })
})
