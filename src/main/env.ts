/**
 * 运行环境与路径解析（开发 / 打包 / E2E 三种形态）。
 */
import { app } from 'electron'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'

export const isMac = process.platform === 'darwin'
export const isWin = process.platform === 'win32'
export const isLinux = process.platform === 'linux'
export const isDev = !app.isPackaged
export const isE2E = process.env.ELECTRON_LAB_E2E === '1'

/**
 * 隔离用户数据目录：
 *  - E2E / 手动指定：ELECTRON_LAB_USER_DATA
 *  - 开发模式：<appData>/ElectronLab-dev，避免与已安装的正式版互相污染
 * 必须在 app ready、requestSingleInstanceLock 之前调用。
 */
export function configureUserDataPath(): void {
  const override = process.env.ELECTRON_LAB_USER_DATA
  if (override) app.setPath('userData', override)
  else if (isDev) app.setPath('userData', join(app.getPath('appData'), `${app.getName()}-dev`))
  // 日志统一放在 userData/logs，方便用户一键打包反馈
  app.setAppLogsPath(join(app.getPath('userData'), 'logs'))
}

/** 资源目录：开发时为 <项目>/resources，打包后为 process.resourcesPath */
export function resourcesDir(): string {
  return app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
}

export function iconPath(name = 'icon.png'): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'icons', name)
    : join(app.getAppPath(), 'resources', 'icons', name)
}

const exe = (name: string): string => (isWin ? `${name}.exe` : name)

/** 在 PATH 及常见安装目录中查找可执行文件（macOS GUI 应用不会继承 shell 的 PATH） */
export function findInPath(name: string): string | null {
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  if (isMac) dirs.push('/opt/homebrew/bin', '/usr/local/bin')
  if (isLinux) dirs.push('/usr/bin', '/usr/local/bin', '/snap/bin')
  for (const dir of dirs) {
    const candidate = join(dir, exe(name))
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * FFmpeg 查找顺序：用户配置 > 随应用打包的二进制 > 系统 PATH。
 * 打包后二进制位于 resources/bin（electron-builder extraResources，asar 之外，可直接执行）。
 */
export function resolveFfmpegBinaries(overrides: { ffmpegPath?: string; ffprobePath?: string } = {}): {
  ffmpegPath: string | null
  ffprobePath: string | null
} {
  // 开发目录与 electron-builder 的 ${os}-${arch} 命名一致（见 scripts/fetch-ffmpeg.mjs）
  const osKey = isMac ? 'mac' : isWin ? 'win' : 'linux'
  const bundledDir = app.isPackaged
    ? join(process.resourcesPath, 'bin')
    : join(app.getAppPath(), 'resources', 'bin', `${osKey}-${process.arch}`)
  const pick = (name: 'ffmpeg' | 'ffprobe', override?: string): string | null => {
    if (override && existsSync(override)) return override
    const bundled = join(bundledDir, exe(name))
    if (existsSync(bundled)) return bundled
    return findInPath(name)
  }
  return { ffmpegPath: pick('ffmpeg', overrides.ffmpegPath), ffprobePath: pick('ffprobe', overrides.ffprobePath) }
}

/** 渲染进程入口：开发为 Vite Dev Server，生产为 app://bundle/index.html */
export function rendererUrl(): string {
  if (isDev && process.env.ELECTRON_RENDERER_URL) return process.env.ELECTRON_RENDERER_URL
  return 'app://bundle/index.html'
}

/** 判断某个 URL 是否属于本应用页面（用于 IPC 来源校验、导航拦截、权限判断） */
export function isAppUrl(url: string): boolean {
  try {
    const u = new URL(url)
    if (u.protocol === 'app:' && u.host === 'bundle') return true
    if (isDev && process.env.ELECTRON_RENDERER_URL) {
      return u.origin === new URL(process.env.ELECTRON_RENDERER_URL).origin
    }
    return false
  } catch {
    return false
  }
}
