/**
 * 自定义协议：
 *  - app://bundle/*      生产环境渲染进程资源（替代 file://：可下发 CSP 响应头、限制路径、启用 V8 code cache）
 *  - lab-media://local/  本地媒体流（支持 Range，用于 <video> 播放和拖动；受 MediaAccess 白名单约束）
 */
import { protocol } from 'electron'
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join, normalize, sep } from 'node:path'
import { Readable } from 'node:stream'
import { APP_HOST, APP_SCHEME, MEDIA_SCHEME } from '@shared/constants'
import { logger } from '../logger'
import type { MediaAccess } from '../security/media-access'
import { mimeType, parseRange } from './range'

const log = logger.scope('protocol')

/** 生产环境 CSP：只允许加载自身脚本，媒体/图片仅允许 lab-media 协议 */
export const PROD_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: blob: ${MEDIA_SCHEME}:`,
  `media-src 'self' blob: ${MEDIA_SCHEME}:`,
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join('; ')

/** 必须在 app ready 之前调用 */
export function registerPrivilegedSchemes(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: APP_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true }
    },
    {
      scheme: MEDIA_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
    }
  ])
}

function textResponse(status: number, body: string): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } })
}

export function registerAppProtocol(rendererRoot: string): void {
  const root = normalize(rendererRoot)
  protocol.handle(APP_SCHEME, async (req) => {
    const url = new URL(req.url)
    if (url.host !== APP_HOST) return textResponse(404, 'Not Found')
    let pathname = decodeURIComponent(url.pathname)
    if (pathname === '/' || pathname === '') pathname = '/index.html'
    const file = normalize(join(root, pathname))
    if (!file.startsWith(root + sep)) {
      log.warn(`拦截越界访问 ${req.url}`)
      return textResponse(403, 'Forbidden')
    }
    try {
      const body = await readFile(file)
      const headers: Record<string, string> = {
        'content-type': mimeType(file),
        'x-content-type-options': 'nosniff'
      }
      if (file.endsWith('.html')) headers['content-security-policy'] = PROD_CSP
      return new Response(body, { status: 200, headers })
    } catch {
      return textResponse(404, 'Not Found')
    }
  })
}

export function registerMediaProtocol(access: MediaAccess): void {
  protocol.handle(MEDIA_SCHEME, async (req) => {
    const url = new URL(req.url)
    const raw = url.searchParams.get('p')
    if (!raw) return textResponse(400, 'Missing path')
    const file = normalize(raw)
    if (!access.isAllowed(file)) {
      log.warn(`拒绝未授权的媒体访问：${file}`)
      return textResponse(403, 'Forbidden')
    }
    let size: number
    try {
      const st = await stat(file)
      if (!st.isFile()) return textResponse(404, 'Not Found')
      size = st.size
    } catch {
      return textResponse(404, 'Not Found')
    }
    const headers: Record<string, string> = {
      'content-type': mimeType(file),
      'accept-ranges': 'bytes',
      'cache-control': 'no-cache'
    }
    const range = parseRange(req.headers.get('range'), size)
    if (range === 'unsatisfiable') {
      return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${size}` } })
    }
    if (range) {
      const stream = createReadStream(file, { start: range.start, end: range.end })
      return new Response(Readable.toWeb(stream) as ReadableStream, {
        status: 206,
        headers: {
          ...headers,
          'content-length': String(range.end - range.start + 1),
          'content-range': `bytes ${range.start}-${range.end}/${size}`
        }
      })
    }
    return new Response(Readable.toWeb(createReadStream(file)) as ReadableStream, {
      status: 200,
      headers: { ...headers, 'content-length': String(size) }
    })
  })
}
