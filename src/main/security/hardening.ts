/**
 * 会话级安全加固（Electron Security Checklist）：
 *  - Web 权限请求（摄像头/定位/通知…）默认全部拒绝，仅放行白名单
 *  - 拦截任意导航与新窗口，外链交给系统浏览器（需 shell.openExternal 权限）
 *  - 禁止 <webview>、禁止加载远程内容
 *  - 开发模式下为 Vite Dev Server 注入 CSP（生产 CSP 由 app:// 协议下发）
 */
import { app, session, shell, type WebContents } from 'electron'
import { MEDIA_SCHEME } from '@shared/constants'
import { isAppUrl, isDev } from '../env'
import { logger } from '../logger'

const log = logger.scope('security')

const ALLOWED_WEB_PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen'])

export function hardenSession(): void {
  const ses = session.defaultSession

  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const allowed = ALLOWED_WEB_PERMISSIONS.has(permission) && isAppUrl(details.requestingUrl)
    if (!allowed) log.warn(`拒绝 Web 权限请求 ${permission} <- ${details.requestingUrl} (wc=${wc.id})`)
    callback(allowed)
  })
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) => {
    return ALLOWED_WEB_PERMISSIONS.has(permission) && isAppUrl(requestingOrigin)
  })

  if (isDev) {
    // Vite HMR 需要 ws 与内联 preamble 脚本，仅开发环境放宽
    const devCsp = [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      `img-src 'self' data: blob: ${MEDIA_SCHEME}:`,
      `media-src 'self' blob: ${MEDIA_SCHEME}:`,
      "connect-src 'self' ws://localhost:* ws://127.0.0.1:*",
      "object-src 'none'"
    ].join('; ')
    ses.webRequest.onHeadersReceived((details, callback) => {
      if (details.resourceType === 'mainFrame' && isAppUrl(details.url)) {
        callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [devCsp] } })
      } else {
        callback({})
      }
    })
  }
}

/** 对所有 webContents 生效的导航防护 */
export function installNavigationGuards(onExternalUrl: (url: string) => void): void {
  app.on('web-contents-created', (_e, contents: WebContents) => {
    contents.on('will-navigate', (event, url) => {
      if (!isAppUrl(url)) {
        event.preventDefault()
        log.warn(`阻止页面导航到 ${url}`)
        if (/^https?:\/\//.test(url)) onExternalUrl(url)
      }
    })
    contents.on('will-redirect', (event, url) => {
      if (!isAppUrl(url)) {
        event.preventDefault()
        log.warn(`阻止重定向到 ${url}`)
      }
    })
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//.test(url)) onExternalUrl(url)
      else log.warn(`阻止打开新窗口 ${url}`)
      return { action: 'deny' }
    })
    contents.on('will-attach-webview', (event) => {
      event.preventDefault()
      log.warn('阻止创建 <webview>')
    })
  })
}

/** 外链统一走系统浏览器，且只允许 http(s) */
export async function openExternalSafely(url: string): Promise<void> {
  const u = new URL(url)
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`不支持的协议：${u.protocol}`)
  await shell.openExternal(u.toString())
}
