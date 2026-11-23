/**
 * 主进程 <-> 本地服务（utilityProcess）契约。
 * 本地服务负责所有重计算 / 长任务：ffprobe 探测、缩略图、波形、导出、预览代理、本地 HTTP 桥。
 */
import type {
  ErrorReport,
  ExportRequest,
  FfmpegStatus,
  LogEntry,
  LogLevel,
  MediaInfo,
  ServiceHealth,
  TaskInfo,
  ThumbnailSet
} from './types'

export interface BridgeConfig {
  enabled: boolean
  port: number
  allowedOrigins: string[]
  appName: string
  appVersion: string
}

export interface ServiceConfig {
  ffmpegPath: string | null
  ffprobePath: string | null
  cacheDir: string
  tempDir: string
  maxConcurrentTasks: number
  logLevel: LogLevel
  bridge: BridgeConfig
}

export interface ServiceApi {
  'service.init': (p: ServiceConfig) => { ffmpeg: FfmpegStatus; bridgePort: number | null }
  'service.configure': (p: Partial<ServiceConfig>) => { ffmpeg: FfmpegStatus; bridgePort: number | null }
  'service.health': (p: void) => ServiceHealth
  'service.shutdown': (p: void) => void
  'media.probe': (p: { path: string }) => MediaInfo
  'media.thumbnails': (p: {
    path: string
    key: string
    duration: number
    count: number
    height: number
  }) => ThumbnailSet
  'media.waveform': (p: { path: string; key: string; duration: number; buckets: number }) => number[]
  'media.proxy': (p: { path: string; key: string; duration: number; name: string }) => TaskInfo
  'export.start': (p: ExportRequest & { title: string }) => TaskInfo
  'tasks.list': (p: void) => TaskInfo[]
  'tasks.cancel': (p: { id: string }) => void
  'debug.crash': (p: void) => void
  'debug.throw': (p: void) => void
}

/** 本地服务 -> 主进程 的事件（低频控制类） */
export interface ServiceEventsForMain {
  'service.ready': { pid: number }
  'task.update': TaskInfo
  log: LogEntry
  error: ErrorReport
  'bridge.open': { paths: string[]; origin: string }
  'bridge.status': { port: number | null; error?: string }
}

/** 主进程 -> 本地服务 的控制消息（携带 MessagePort，不走 RPC） */
export type ServiceControlMessage =
  | { t: 'ctl'; op: 'attach-renderer'; webContentsId: number }
  | { t: 'ctl'; op: 'detach-renderer'; webContentsId: number }
