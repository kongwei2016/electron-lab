/**
 * FFmpeg / FFprobe 参数构建（纯函数，便于单元测试）。
 * 约定：所有命令都以参数数组的形式交给 child_process.spawn（不经过 shell），
 * 因此路径中的空格、中文、引号都无需额外转义（concat 列表文件除外）。
 */

export type Container = 'mp4' | 'mov' | 'mkv'

export const HW_ENCODER_PRIORITY: Record<string, string[]> = {
  darwin: ['h264_videotoolbox'],
  win32: ['h264_nvenc', 'h264_qsv', 'h264_amf'],
  linux: ['h264_nvenc', 'h264_vaapi', 'h264_qsv']
}

/** 秒 -> ffmpeg 可接受的时间字符串（毫秒精度） */
export function sec(n: number): string {
  return Math.max(0, n).toFixed(3)
}

export function containerOf(path: string): Container {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  if (ext === 'mov') return 'mov'
  if (ext === 'mkv') return 'mkv'
  return 'mp4'
}

function faststart(container: Container): string[] {
  return container === 'mkv' ? [] : ['-movflags', '+faststart']
}

const BASE = ['-hide_banner', '-loglevel', 'error', '-nostdin']
const PROGRESS = ['-nostats', '-progress', 'pipe:1']

export function buildProbeArgs(input: string): string[] {
  return ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', input]
}

/** 单帧缩略图：-ss 放在 -i 之前走关键帧快速定位 */
export function buildThumbnailArgs(input: string, time: number, output: string, height: number): string[] {
  return [
    ...BASE,
    '-ss',
    sec(time),
    '-i',
    input,
    '-map',
    '0:v:0',
    '-frames:v',
    '1',
    '-an',
    '-sn',
    '-vf',
    `scale=-2:${evenInt(height)}`,
    '-q:v',
    '4',
    '-y',
    output
  ]
}

/** 解码音轨为单声道 16bit PCM（stdout），用于计算波形峰值 */
export function buildWaveformArgs(input: string, sampleRate: number): string[] {
  return [
    ...BASE,
    '-i',
    input,
    '-map',
    '0:a:0',
    '-vn',
    '-ac',
    '1',
    '-ar',
    String(Math.round(sampleRate)),
    '-f',
    's16le',
    '-acodec',
    'pcm_s16le',
    'pipe:1'
  ]
}

/** 预览代理：低分辨率 + 高频关键帧，保证 Chromium 可播放且拖动流畅 */
export function buildProxyArgs(input: string, output: string, height: number): string[] {
  return [
    ...BASE,
    ...PROGRESS,
    '-i',
    input,
    '-map',
    '0:v:0',
    '-map',
    '0:a:0?',
    '-vf',
    `scale=-2:${evenInt(height)}`,
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '28',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '15',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-ac',
    '2',
    '-movflags',
    '+faststart',
    '-y',
    output
  ]
}

export interface CutSpec {
  path: string
  start: number
  end: number
}

/**
 * 快速模式（流复制，不重新编码）：速度极快、无画质损失，但切点会对齐到前一个关键帧。
 * 中间文件统一用 mkv（几乎支持所有编码），最终再由 concat 封装为目标容器。
 */
export function buildFastCutArgs(seg: CutSpec, output: string): string[] {
  return [
    ...BASE,
    ...PROGRESS,
    '-ss',
    sec(seg.start),
    '-i',
    seg.path,
    '-t',
    sec(seg.end - seg.start),
    '-map',
    '0:v:0?',
    '-map',
    '0:a:0?',
    '-c',
    'copy',
    '-avoid_negative_ts',
    'make_zero',
    '-y',
    output
  ]
}

/** concat demuxer 列表文件：单引号包裹，内部单引号按 ffmpeg 规则转义为 '\'' */
export function buildConcatList(files: readonly string[]): string {
  const lines = files.map((f) => `file '${f.replace(/'/g, "'\\''")}'`)
  return `ffconcat version 1.0\n${lines.join('\n')}\n`
}

export function buildConcatArgs(listPath: string, output: string): string[] {
  return [
    ...BASE,
    ...PROGRESS,
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    listPath,
    '-map',
    '0',
    '-c',
    'copy',
    ...faststart(containerOf(output)),
    '-y',
    output
  ]
}

export interface PreciseSegment extends CutSpec {
  hasAudio: boolean
}

export interface PreciseExportSpec {
  segments: readonly PreciseSegment[]
  output: string
  width: number
  height: number
  fps: number
  encoder: string
  crf: number
  preset: string
  audioBitrate: string
}

/**
 * 精确模式（重新编码）：帧级精确，可拼接不同分辨率 / 帧率 / 有无音轨的多个源。
 *  - 每个片段作为独立输入：-ss/-t 写在 -i 之前，既快速定位又在转码时保证精确
 *  - 统一缩放 + 补边到同一画布、统一帧率与像素格式，缺音轨的片段补静音，最后 concat
 */
export function buildPreciseExportArgs(spec: PreciseExportSpec): string[] {
  const W = evenInt(spec.width)
  const H = evenInt(spec.height)
  const fps = Number(spec.fps.toFixed(3))
  const withAudio = spec.segments.some((s) => s.hasAudio)
  const args = [...BASE, ...PROGRESS]
  for (const s of spec.segments) {
    args.push('-ss', sec(s.start), '-t', sec(s.end - s.start), '-i', s.path)
  }
  const chains: string[] = []
  const pads: string[] = []
  spec.segments.forEach((s, i) => {
    chains.push(
      `[${i}:v:0]scale=${W}:${H}:force_original_aspect_ratio=decrease,` +
        `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${fps},format=yuv420p,setpts=PTS-STARTPTS[v${i}]`
    )
    if (withAudio) {
      chains.push(
        s.hasAudio
          ? `[${i}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS[a${i}]`
          : `anullsrc=r=48000:cl=stereo,atrim=duration=${sec(s.end - s.start)},asetpts=PTS-STARTPTS[a${i}]`
      )
      pads.push(`[v${i}][a${i}]`)
    } else {
      pads.push(`[v${i}]`)
    }
  })
  const n = spec.segments.length
  chains.push(`${pads.join('')}concat=n=${n}:v=1:a=${withAudio ? 1 : 0}[outv]${withAudio ? '[outa]' : ''}`)
  args.push('-filter_complex', chains.join(';'), '-map', '[outv]')
  if (withAudio) args.push('-map', '[outa]')
  args.push(...videoEncoderArgs(spec.encoder, spec.crf, spec.preset, H))
  if (withAudio) args.push('-c:a', 'aac', '-b:a', spec.audioBitrate)
  args.push(...faststart(containerOf(spec.output)), '-y', spec.output)
  return args
}

/** 不同编码器的质量参数：软件编码用 CRF，硬件编码按分辨率估算码率 */
export function videoEncoderArgs(encoder: string, crf: number, preset: string, height: number): string[] {
  switch (encoder) {
    case 'h264_videotoolbox':
      return ['-c:v', encoder, '-b:v', estimateBitrate(height, crf), '-allow_sw', '1', '-pix_fmt', 'yuv420p']
    case 'h264_nvenc':
      return [
        '-c:v',
        encoder,
        '-preset',
        'p4',
        '-rc',
        'vbr',
        '-cq',
        String(crf + 3),
        '-b:v',
        '0',
        '-pix_fmt',
        'yuv420p'
      ]
    case 'h264_qsv':
      return ['-c:v', encoder, '-global_quality', String(crf + 3), '-pix_fmt', 'nv12']
    case 'h264_amf':
      return ['-c:v', encoder, '-rc', 'cqp', '-qp_i', String(crf), '-qp_p', String(crf + 2), '-pix_fmt', 'yuv420p']
    case 'h264_vaapi':
      return ['-c:v', encoder, '-qp', String(crf + 3)]
    default:
      return ['-c:v', 'libx264', '-preset', preset, '-crf', String(crf), '-pix_fmt', 'yuv420p']
  }
}

/** 以 1080p@CRF20 ≈ 8Mbps 为基准，按像素面积和 CRF（每 6 档码率减半）粗略估算 */
export function estimateBitrate(height: number, crf: number): string {
  const base = 8_000 * ((height * height) / (1080 * 1080))
  const kbps = Math.max(800, Math.round(base * Math.pow(2, (20 - crf) / 6)))
  return `${kbps}k`
}

export function evenInt(n: number): number {
  const v = Math.max(2, Math.round(n))
  return v % 2 === 0 ? v : v - 1
}

/** 由源尺寸 + 目标高度计算输出画布（保持宽高比，宽高均为偶数） */
export function targetCanvas(
  srcWidth: number,
  srcHeight: number,
  targetHeight: number
): { width: number; height: number } {
  if (!(srcWidth > 0 && srcHeight > 0)) return { width: 1280, height: 720 }
  if (!(targetHeight > 0) || targetHeight >= srcHeight) return { width: evenInt(srcWidth), height: evenInt(srcHeight) }
  return { width: evenInt((srcWidth * targetHeight) / srcHeight), height: evenInt(targetHeight) }
}

// ───────────────────────── 进度解析 ─────────────────────────

export interface FfmpegProgress {
  outTimeSec: number | null
  speed: string | null
  fps: number | null
  done: boolean
}

/**
 * 解析 `-progress pipe:1` 输出：key=value 行，以 progress=continue|end 结束一个块。
 * 支持跨 chunk 的半行拼接。
 */
export class ProgressParser {
  private buffer = ''
  private block: Record<string, string> = {}

  push(chunk: string): FfmpegProgress[] {
    this.buffer += chunk
    const out: FfmpegProgress[] = []
    let idx: number
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim()
      this.buffer = this.buffer.slice(idx + 1)
      if (!line) continue
      const eq = line.indexOf('=')
      if (eq < 0) continue
      const key = line.slice(0, eq).trim()
      const value = line.slice(eq + 1).trim()
      this.block[key] = value
      if (key === 'progress') {
        out.push(parseBlock(this.block))
        this.block = {}
      }
    }
    return out
  }
}

function parseBlock(b: Record<string, string>): FfmpegProgress {
  // out_time_us 为微秒；部分版本 out_time_ms 实际也是微秒（ffmpeg 的历史问题），优先 out_time_us
  let outTimeSec: number | null = null
  const us = Number(b.out_time_us ?? b.out_time_ms)
  if (Number.isFinite(us) && us >= 0) outTimeSec = us / 1_000_000
  else if (b.out_time && /^\d+:\d+:\d+(\.\d+)?$/.test(b.out_time)) {
    const [h, m, s] = b.out_time.split(':').map(Number) as [number, number, number]
    outTimeSec = h * 3600 + m * 60 + s
  }
  const fps = Number(b.fps)
  const speed = b.speed && b.speed !== 'N/A' ? b.speed : null
  return { outTimeSec, speed, fps: Number.isFinite(fps) ? fps : null, done: b.progress === 'end' }
}

// ───────────────────────── 可播放性判断 ─────────────────────────

const PLAYABLE_CONTAINERS = ['mov', 'mp4', 'matroska', 'webm', 'ogg']
const PLAYABLE_VIDEO = new Set(['h264', 'hevc', 'vp8', 'vp9', 'av1', 'theora'])
const PLAYABLE_PIX = new Set(['yuv420p', 'yuvj420p', 'nv12', ''])

/** 粗略判断 Chromium 能否直接播放（渲染进程播放失败时仍会兜底提示生成代理） */
export function isLikelyPlayable(formatName: string, videoCodec?: string, pixFmt?: string): boolean {
  if (!videoCodec) return false
  const containerOk = PLAYABLE_CONTAINERS.some((c) => formatName.split(',').includes(c))
  if (!containerOk || !PLAYABLE_VIDEO.has(videoCodec)) return false
  // Chromium 不支持 10bit / 4:2:2 的 H.264
  if (videoCodec === 'h264' && !PLAYABLE_PIX.has(pixFmt ?? '')) return false
  return true
}
