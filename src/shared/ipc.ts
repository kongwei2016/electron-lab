/**
 * 渲染进程 <-> 主进程 的 IPC 契约（单一事实来源）。
 *
 * - MainApi：请求/响应（ipcRenderer.invoke -> ipcMain.handle），每个方法只有一个参数对象，便于校验与演进。
 * - MainEvents：主进程 -> 渲染进程的推送事件（webContents.send）。
 * - ServiceEventsForRenderer：本地服务经 MessagePort 直连推送给渲染进程的高频事件（不经过主进程）。
 *
 * 主进程以 `satisfies RouteTable` 实现全部方法，渲染进程通过 `invoke('fs.list', {...})` 获得完整类型推导。
 */
import type { SerializedError } from './errors'
import type { DeepPartial, Settings } from './settings'
import type {
  AppInfo,
  DeepLinkAction,
  DiagnosticsSnapshot,
  DirEntry,
  ErrorRecord,
  ErrorReport,
  ExportRequest,
  FileFilter,
  FsChangeEvent,
  InstalledApp,
  LogEntry,
  MediaInfo,
  MenuCommand,
  PageId,
  PermissionKey,
  PermissionState,
  PermissionView,
  Project,
  ProjectSummary,
  QuickAccessItem,
  RecentFile,
  ServiceStatus,
  SimulateKind,
  StartupMark,
  SystemInfo,
  TaskInfo,
  ThumbnailSet,
  UpdateStatus
} from './types'

type Void = void | undefined

export interface MainApi {
  // ── 应用生命周期
  'app.info': (p: Void) => AppInfo
  'app.rendererReady': (p: { marks: StartupMark[] }) => void
  'app.relaunch': (p: Void) => void

  // ── 原生对话框
  'dialog.openFiles': (p: {
    title?: string
    filters?: FileFilter[]
    multi?: boolean
    directory?: boolean
    defaultPath?: string
  }) => string[]
  'dialog.saveFile': (p: { title?: string; defaultPath?: string; filters?: FileFilter[] }) => string | null

  // ── 文件与目录
  'fs.roots': (p: Void) => QuickAccessItem[]
  'fs.list': (p: { path: string; showHidden?: boolean }) => DirEntry[]
  'fs.stat': (p: { path: string }) => DirEntry
  'fs.readText': (p: { path: string; maxBytes?: number }) => { content: string; truncated: boolean }
  'fs.writeText': (p: { path: string; content: string }) => void
  'fs.mkdir': (p: { path: string }) => void
  'fs.rename': (p: { from: string; to: string }) => void
  'fs.copy': (p: { from: string; to: string }) => void
  'fs.trash': (p: { path: string }) => void
  'fs.watch': (p: { path: string }) => { watchId: string }
  'fs.unwatch': (p: { watchId: string }) => void

  // ── Shell / 外部程序
  'shell.openPath': (p: { path: string }) => void
  'shell.showInFolder': (p: { path: string }) => void
  'shell.openExternal': (p: { url: string }) => void

  // ── 系统信息与应用程序
  'system.info': (p: Void) => SystemInfo
  'apps.list': (p: { refresh?: boolean }) => InstalledApp[]
  'apps.icon': (p: { path: string }) => string | null
  'apps.launch': (p: { path: string }) => void

  // ── 配置
  'settings.get': (p: Void) => Settings
  'settings.update': (p: DeepPartial<Settings>) => { settings: Settings; restartRequired: boolean }
  'settings.reset': (p: Void) => Settings

  // ── 权限
  'permissions.list': (p: Void) => PermissionView[]
  'permissions.set': (p: { key: PermissionKey; state: PermissionState }) => PermissionView[]
  'permissions.reset': (p: Void) => PermissionView[]

  // ── 媒体（由主进程鉴权后转发给本地服务）
  'media.import': (p: { paths: string[] }) => MediaInfo[]
  'media.thumbnails': (p: { key: string; count: number; height: number }) => ThumbnailSet
  'media.waveform': (p: { key: string; buckets: number }) => number[]
  'media.createProxy': (p: { key: string }) => TaskInfo
  'export.start': (p: ExportRequest) => TaskInfo
  'tasks.list': (p: Void) => TaskInfo[]
  'tasks.cancel': (p: { id: string }) => void

  // ── 本地数据（工程 / 最近文件）
  'projects.list': (p: Void) => ProjectSummary[]
  'projects.get': (p: { id: string }) => Project | null
  'projects.save': (p: Project) => ProjectSummary
  'projects.delete': (p: { id: string }) => void
  'projects.last': (p: Void) => Project | null
  'recent.list': (p: Void) => RecentFile[]
  'recent.clear': (p: Void) => void

  // ── 自动更新
  'updater.status': (p: Void) => UpdateStatus
  'updater.check': (p: Void) => UpdateStatus
  'updater.download': (p: Void) => void
  'updater.install': (p: Void) => void

  // ── 诊断 / 日志 / 异常
  'diag.snapshot': (p: Void) => DiagnosticsSnapshot
  'diag.errors': (p: Void) => ErrorRecord[]
  'diag.clearErrors': (p: Void) => void
  'diag.logs': (p: { lines: number }) => { file: string; lines: string[] }
  'diag.openLogsFolder': (p: Void) => void
  'diag.exportReport': (p: Void) => string | null
  'diag.simulate': (p: { kind: SimulateKind }) => void
  'log.write': (p: { entries: LogEntry[] }) => void
  'error.report': (p: ErrorReport) => void
}

export interface MainEvents {
  'settings.changed': Settings
  'updater.status': UpdateStatus
  deeplink: DeepLinkAction
  'app.openFiles': { paths: string[] }
  'menu.command': { command: MenuCommand }
  navigate: { page: PageId }
  'fs.changed': FsChangeEvent
  'service.status': ServiceStatus
  'task.finished': TaskInfo
}

export interface ServiceEventsForRenderer {
  'task.update': TaskInfo
}

export type MainMethod = keyof MainApi
export type MainParams<K extends MainMethod> = Parameters<MainApi[K]>[0]
export type MainResult<K extends MainMethod> = ReturnType<MainApi[K]>
export type MainEventName = keyof MainEvents

/** 运行时白名单：预加载脚本只放行这里列出的事件 */
export const MAIN_EVENT_NAMES: readonly MainEventName[] = [
  'settings.changed',
  'updater.status',
  'deeplink',
  'app.openFiles',
  'menu.command',
  'navigate',
  'fs.changed',
  'service.status',
  'task.finished'
]

/** invoke 的返回信封：不直接 throw，避免错误跨 contextBridge 时丢失 code */
export type RpcEnvelope<T> = { ok: true; data: T } | { ok: false; error: SerializedError }

/** 预加载脚本暴露给页面的 API（window.electronLab） */
export interface PreloadApi {
  readonly platform: string
  invoke(method: string, params?: unknown): Promise<RpcEnvelope<unknown>>
  on(event: string, listener: (payload: unknown) => void): () => void
  onService(event: string, listener: (payload: unknown) => void): () => void
  isServiceConnected(): boolean
  getPathForFile(file: File): string
}
