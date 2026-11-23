/** 跨进程共享的领域类型（纯类型，无运行时代码） */

// ───────────────────────── 应用 & 系统 ─────────────────────────

export interface AppInfo {
  name: string
  version: string
  platform: string
  arch: string
  isPackaged: boolean
  locale: string
  versions: { electron: string; chrome: string; node: string; v8: string }
  paths: {
    userData: string
    logs: string
    cache: string
    crashDumps: string
    home: string
    videos: string
  }
  ffmpeg: FfmpegStatus
}

export interface FfmpegStatus {
  ffmpegPath: string | null
  ffprobePath: string | null
  version: string | null
  hardwareEncoders: string[]
}

export interface SystemInfo {
  os: { platform: string; release: string; arch: string; version: string; uptimeSec: number }
  cpu: { model: string; cores: number; speedMHz: number; loadavg: number[] }
  memory: { totalBytes: number; freeBytes: number }
  displays: Array<{ id: number; width: number; height: number; scaleFactor: number; primary: boolean }>
  gpu: Record<string, string>
}

export interface InstalledApp {
  name: string
  /** mac: .app 目录；Windows: 开始菜单 .lnk 或 .exe */
  path: string
  /** 真实可执行文件（Windows 快捷方式解析后的 target） */
  target?: string
  source: 'system' | 'user' | 'start-menu' | 'desktop-entry'
}

// ───────────────────────── 文件系统 ─────────────────────────

export type EntryKind = 'file' | 'directory' | 'symlink' | 'other'

export interface DirEntry {
  name: string
  path: string
  kind: EntryKind
  size: number
  mtimeMs: number
  ext: string
  hidden: boolean
}

export interface QuickAccessItem {
  id: string
  label: string
  path: string
  kind: 'home' | 'desktop' | 'documents' | 'downloads' | 'videos' | 'volume'
}

export interface FileFilter {
  name: string
  extensions: string[]
}

export interface FsChangeEvent {
  watchId: string
  eventType: string
  filename: string | null
}

// ───────────────────────── 媒体 & 剪辑 ─────────────────────────

export interface VideoStreamInfo {
  codec: string
  profile?: string
  width: number
  height: number
  fps: number
  rotation: number
  pixFmt: string
  bitRate?: number
}

export interface AudioStreamInfo {
  codec: string
  sampleRate: number
  channels: number
  bitRate?: number
}

export interface MediaInfo {
  /** 由 路径+大小+修改时间 计算的稳定 key，用于缓存（缩略图/波形/代理） */
  key: string
  path: string
  name: string
  size: number
  mtimeMs: number
  duration: number
  formatName: string
  bitRate: number
  video?: VideoStreamInfo
  audio?: AudioStreamInfo
  /** Chromium 是否大概率可直接播放（否则建议生成预览代理） */
  playable: boolean
}

export interface ThumbnailSet {
  key: string
  height: number
  items: Array<{ time: number; path: string }>
}

export interface Segment {
  id: string
  sourceKey: string
  start: number
  end: number
  label?: string
  color: string
}

export type ExportMode = 'fast' | 'precise'
export type VideoEncoder = 'libx264' | 'hardware'

export interface ExportSegment {
  path: string
  start: number
  end: number
  hasAudio: boolean
}

export interface ExportRequest {
  outputPath: string
  mode: ExportMode
  segments: ExportSegment[]
  /** 每个片段输出为独立文件（outputPath 作为文件名模板） */
  separateFiles: boolean
  video: {
    encoder: VideoEncoder
    crf: number
    preset: string
    /** 0 表示沿用首个片段的源分辨率 */
    height: number
    width: number
    fps: number
  }
  audio: { bitrate: string }
}

export type TaskKind = 'export' | 'proxy'
export type TaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled'

export interface TaskInfo {
  id: string
  kind: TaskKind
  title: string
  status: TaskStatus
  /** 0 ~ 1 */
  progress: number
  speed?: string
  etaSec?: number
  error?: string
  outputs?: string[]
  /** 附加信息，例如代理任务对应的媒体 key */
  meta?: Record<string, string>
  createdAt: number
  startedAt?: number
  finishedAt?: number
}

// ───────────────────────── 工程（本地数据） ─────────────────────────

export interface ProjectSource {
  key: string
  path: string
  name: string
  duration: number
  proxyPath?: string
}

export interface Project {
  id: string
  name: string
  sources: ProjectSource[]
  segments: Segment[]
  createdAt: number
  updatedAt: number
}

export interface ProjectSummary {
  id: string
  name: string
  sourceCount: number
  segmentCount: number
  updatedAt: number
}

export interface RecentFile {
  path: string
  name: string
  openedAt: number
}

// ───────────────────────── 权限 ─────────────────────────

export type PermissionKey =
  | 'fs.read'
  | 'fs.write'
  | 'fs.delete'
  | 'shell.openPath'
  | 'shell.openExternal'
  | 'app.launch'
  | 'system.info'
  | 'bridge.open'

export type PermissionState = 'granted' | 'denied' | 'prompt'
export type PermissionRisk = 'low' | 'medium' | 'high'

export interface PermissionView {
  key: PermissionKey
  title: string
  description: string
  risk: PermissionRisk
  state: PermissionState
  /** 本次会话内临时授权（未勾选“记住”） */
  sessionGranted: boolean
  updatedAt: number | null
}

// ───────────────────────── 更新 ─────────────────────────

export type UpdateStatus =
  | { state: 'idle' }
  | { state: 'disabled'; reason: string }
  | { state: 'checking' }
  | { state: 'available'; version: string; releaseDate?: string; releaseNotes?: string }
  | { state: 'not-available'; version: string }
  | { state: 'downloading'; percent: number; bytesPerSecond: number; transferred: number; total: number }
  | { state: 'downloaded'; version: string }
  | { state: 'error'; message: string }

// ───────────────────────── 桌面交互 ─────────────────────────

export type PageId = 'editor' | 'files' | 'apps' | 'settings' | 'diagnostics'

export type DeepLinkAction =
  | { action: 'open'; path: string; raw: string }
  | { action: 'navigate'; page: PageId; raw: string }
  | { action: 'unknown'; raw: string; reason: string }

export type MenuCommand = 'open-video' | 'export' | 'undo' | 'redo' | 'save-project' | `navigate:${PageId}`

// ───────────────────────── 日志 & 诊断 ─────────────────────────

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface LogEntry {
  level: LogLevel
  scope: string
  message: string
  time: number
  meta?: unknown
}

export type ErrorSource = 'main' | 'renderer' | 'preload' | 'service' | 'native'

export interface ErrorRecord {
  id: string
  time: number
  source: ErrorSource
  kind: string
  message: string
  stack?: string
  extra?: Record<string, unknown>
}

export interface ErrorReport {
  kind: string
  message: string
  stack?: string
  extra?: Record<string, unknown>
}

export interface StartupMark {
  name: string
  /** 距离进程启动的毫秒数 */
  t: number
}

export interface ProcessMetric {
  pid: number
  type: string
  name?: string
  cpuPercent: number
  memoryMB: number
}

export type ServiceState = 'starting' | 'ready' | 'restarting' | 'crashed' | 'stopped'

export interface ServiceStatus {
  state: ServiceState
  pid: number | null
  restarts: number
  lastError?: string
  bridgePort?: number | null
}

export interface ServiceHealth {
  pid: number
  uptimeSec: number
  rssMB: number
  heapUsedMB: number
  runningTasks: number
  queuedTasks: number
  bridgePort: number | null
}

export interface DiagnosticsSnapshot {
  startup: StartupMark[]
  metrics: ProcessMetric[]
  service: ServiceStatus & { health?: ServiceHealth }
  gpuFeatures: Record<string, string>
  uptimeSec: number
}

export type SimulateKind =
  'main-exception' | 'main-rejection' | 'renderer-crash' | 'renderer-hang' | 'service-crash' | 'service-exception'
