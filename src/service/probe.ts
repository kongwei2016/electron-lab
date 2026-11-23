/**
 * ffprobe 结果解析（parseProbe 为纯函数，单元测试覆盖）。
 */
import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { AppError } from '@shared/errors'
import { buildProbeArgs, isLikelyPlayable } from '@shared/ffmpeg-args'
import type { MediaInfo } from '@shared/types'
import { runProcess } from './ffmpeg'

interface ProbeStream {
  codec_type?: string
  codec_name?: string
  profile?: string
  width?: number
  height?: number
  pix_fmt?: string
  r_frame_rate?: string
  avg_frame_rate?: string
  duration?: string
  bit_rate?: string
  sample_rate?: string
  channels?: number
  tags?: Record<string, string>
  disposition?: Record<string, number>
  side_data_list?: Array<{ rotation?: number }>
}

export interface ProbeJson {
  format?: { format_name?: string; duration?: string; bit_rate?: string }
  streams?: ProbeStream[]
}

export function parseRate(rate: string | undefined): number {
  if (!rate) return 0
  const [n, d] = rate.split('/').map(Number)
  if (!n || !Number.isFinite(n)) return 0
  const v = d ? n / d : n
  return Number.isFinite(v) && v > 0 && v < 1000 ? Math.round(v * 1000) / 1000 : 0
}

function rotationOf(s: ProbeStream): number {
  const raw = s.side_data_list?.find((x) => typeof x.rotation === 'number')?.rotation ?? Number(s.tags?.rotate ?? 0)
  const r = (((Math.round(raw / 90) * 90) % 360) + 360) % 360
  return Number.isFinite(r) ? r : 0
}

export function mediaKey(path: string, size: number, mtimeMs: number): string {
  return createHash('sha1')
    .update(`${path}|${size}|${Math.round(mtimeMs)}`)
    .digest('hex')
    .slice(0, 16)
}

export function parseProbe(json: ProbeJson, path: string, size: number, mtimeMs: number): MediaInfo {
  const streams = json.streams ?? []
  const v = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1)
  const a = streams.find((s) => s.codec_type === 'audio')
  const formatName = json.format?.format_name ?? ''
  const duration = Number(json.format?.duration) || Number(v?.duration) || Number(a?.duration) || 0

  let video: MediaInfo['video']
  if (v) {
    const rotation = rotationOf(v)
    const swap = rotation === 90 || rotation === 270
    const w = v.width ?? 0
    const h = v.height ?? 0
    video = {
      codec: v.codec_name ?? 'unknown',
      profile: v.profile,
      // 存储「显示尺寸」：ffmpeg 解码时会按旋转元数据自动旋转
      width: swap ? h : w,
      height: swap ? w : h,
      fps: parseRate(v.avg_frame_rate) || parseRate(v.r_frame_rate) || 30,
      rotation,
      pixFmt: v.pix_fmt ?? '',
      bitRate: Number(v.bit_rate) || undefined
    }
  }
  const audio: MediaInfo['audio'] = a
    ? {
        codec: a.codec_name ?? 'unknown',
        sampleRate: Number(a.sample_rate) || 0,
        channels: a.channels ?? 0,
        bitRate: Number(a.bit_rate) || undefined
      }
    : undefined

  return {
    key: mediaKey(path, size, mtimeMs),
    path,
    name: basename(path),
    size,
    mtimeMs,
    duration,
    formatName,
    bitRate: Number(json.format?.bit_rate) || 0,
    video,
    audio,
    playable: isLikelyPlayable(formatName, video?.codec, video?.pixFmt)
  }
}

export async function probe(ffprobe: string | null, path: string): Promise<MediaInfo> {
  if (!ffprobe) throw new AppError('FFMPEG_NOT_FOUND', '未找到 ffprobe，请在 设置 → 高级 中配置路径')
  const st = await stat(path)
  if (!st.isFile()) throw new AppError('INVALID_PARAMS', '不是文件')
  const { stdout } = await runProcess({
    bin: ffprobe,
    args: buildProbeArgs(path),
    timeoutMs: 30_000,
    collectStdout: true
  })
  let json: ProbeJson
  try {
    json = JSON.parse(stdout.toString('utf8')) as ProbeJson
  } catch {
    throw new AppError('UNSUPPORTED', '无法解析媒体信息')
  }
  const info = parseProbe(json, path, st.size, st.mtimeMs)
  if (!(info.duration > 0)) throw new AppError('UNSUPPORTED', '无法获取媒体时长，文件可能已损坏')
  return info
}
