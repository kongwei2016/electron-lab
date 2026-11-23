/** 跨进程共享的常量（主进程 / 预加载 / 渲染进程 / 本地服务均可引用，禁止引入任何运行时依赖） */

export const APP_NAME = 'ElectronLab'
export const APP_ID = 'com.electronlab.desktop'

/** 浏览器唤起客户端的自定义协议：electronlab://open?path=... */
export const DEEP_LINK_SCHEME = 'electronlab'

/** 生产环境渲染进程页面所使用的协议（替代 file://，便于下发 CSP 与做路径白名单） */
export const APP_SCHEME = 'app'
export const APP_HOST = 'bundle'

/** 本地媒体访问协议：用于 <video>/<img> 读取本地视频、缩略图（支持 Range 请求） */
export const MEDIA_SCHEME = 'lab-media'

/** IPC 通道名：所有渲染进程 -> 主进程的请求都经由单一 rpc 通道，按 method 分发 */
export const IPC_RPC_CHANNEL = 'rpc'
export const IPC_EVENT_PREFIX = 'evt:'
export const IPC_SERVICE_PORT_CHANNEL = 'service:port'

/** 本地 HTTP 桥默认端口（浏览器检测客户端是否运行） */
export const DEFAULT_BRIDGE_PORT = 37651

export const VIDEO_EXTENSIONS = [
  'mp4',
  'm4v',
  'mov',
  'mkv',
  'webm',
  'avi',
  'flv',
  'wmv',
  'ts',
  'mts',
  'm2ts',
  'mpg',
  'mpeg',
  '3gp',
  'ogv'
] as const

export function isVideoFile(path: string): boolean {
  const dot = path.lastIndexOf('.')
  if (dot < 0) return false
  const ext = path.slice(dot + 1).toLowerCase()
  return (VIDEO_EXTENSIONS as readonly string[]).includes(ext)
}

/** 构造 lab-media:// URL（渲染进程用来播放本地视频/展示缩略图） */
export function toMediaUrl(absPath: string, version?: string | number): string {
  const v = version === undefined ? '' : `&v=${encodeURIComponent(String(version))}`
  return `${MEDIA_SCHEME}://local/?p=${encodeURIComponent(absPath)}${v}`
}
