/**
 * 自定义协议（深链接）解析，纯函数：
 *   electronlab://open?path=<绝对路径>      在剪辑器中打开视频
 *   electronlab://navigate?page=settings   跳转页面
 * 外部输入一律视为不可信：严格校验 action、页面白名单、路径格式（禁止网络路径 / NUL）。
 */
import { DEEP_LINK_SCHEME } from './constants'
import type { DeepLinkAction, PageId } from './types'

const PAGES: readonly PageId[] = ['editor', 'files', 'apps', 'settings', 'diagnostics']
const MAX_URL_LENGTH = 8192

function isAbsoluteAnyPlatform(p: string): boolean {
  return p.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(p)
}

function isNetworkPath(p: string): boolean {
  return /^(\\\\|\/\/)/.test(p)
}

export function isDeepLink(arg: string): boolean {
  return typeof arg === 'string' && arg.toLowerCase().startsWith(`${DEEP_LINK_SCHEME}:`)
}

export function parseDeepLink(raw: string): DeepLinkAction {
  if (typeof raw !== 'string' || raw.length > MAX_URL_LENGTH) {
    return { action: 'unknown', raw: String(raw).slice(0, 200), reason: '链接过长或格式错误' }
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { action: 'unknown', raw, reason: '无法解析的链接' }
  }
  if (url.protocol !== `${DEEP_LINK_SCHEME}:`) {
    return { action: 'unknown', raw, reason: `不支持的协议 ${url.protocol}` }
  }
  // 兼容 electronlab://open?... 与 electronlab:open?...（部分系统会去掉 //）
  const action = (url.hostname || url.pathname.replace(/^\/+/, '').split('/')[0] || '').toLowerCase()

  if (action === 'open') {
    const path = url.searchParams.get('path') ?? ''
    if (!path) return { action: 'unknown', raw, reason: '缺少 path 参数' }
    if (path.includes('\0') || path.length > 4096) return { action: 'unknown', raw, reason: '路径不合法' }
    if (isNetworkPath(path)) return { action: 'unknown', raw, reason: '不允许打开网络路径' }
    if (!isAbsoluteAnyPlatform(path)) return { action: 'unknown', raw, reason: '必须是绝对路径' }
    return { action: 'open', path, raw }
  }
  if (action === 'navigate') {
    const page = (url.searchParams.get('page') ?? '') as PageId
    if (!PAGES.includes(page)) return { action: 'unknown', raw, reason: `未知页面 ${page}` }
    return { action: 'navigate', page, raw }
  }
  return { action: 'unknown', raw, reason: `未知操作 ${action || '(空)'}` }
}

/** 从命令行参数中提取深链接（Windows / Linux 通过 argv 传入） */
export function extractDeepLinks(argv: readonly string[]): string[] {
  return argv.filter(isDeepLink)
}

/**
 * 从命令行参数中提取要打开的文件（文件关联 / 「打开方式」/ 命令行启动）。
 * 跳过 electron 可执行文件、应用入口、开关参数与深链接。
 */
export function extractFileArgs(argv: readonly string[], isFile: (p: string) => boolean): string[] {
  return argv
    .slice(1)
    .filter((a) => a && !a.startsWith('-') && !isDeepLink(a) && isAbsoluteAnyPlatform(a) && !isNetworkPath(a))
    .filter((a) => !/\.(js|cjs|mjs|asar)$/i.test(a) && isFile(a))
}
