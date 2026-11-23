/**
 * 本地 HTTP 桥（浏览器 <-> 客户端）：自定义协议只能「单向唤起」，网页无法得知客户端是否已安装/在运行，
 * 本地桥补齐这一能力：
 *   GET  /api/ping  -> 探测客户端（返回应用名、版本）
 *   POST /api/open  -> 请求客户端打开本地文件（客户端弹窗二次确认）
 * 安全措施：仅监听 127.0.0.1；校验 Host（防 DNS Rebinding）；Origin 白名单 + CORS；
 *          POST 必须为 application/json（强制预检，防简单请求 CSRF）；请求体大小限制。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { BridgeConfig } from '@shared/service-api'

const MAX_BODY = 64 * 1024

export function isOriginAllowed(origin: string, allowed: readonly string[]): boolean {
  return allowed.some((a) => origin === a || (a.startsWith('http') && origin.startsWith(`${a}:`)))
}

export function isHostAllowed(host: string | undefined, port: number): boolean {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`
}

export class HttpBridge {
  private server: Server | null = null
  private port: number | null = null
  private config: BridgeConfig | null = null

  constructor(
    private readonly onOpen: (paths: string[], origin: string) => void,
    private readonly log: (level: 'info' | 'warn', msg: string) => void
  ) {}

  getPort(): number | null {
    return this.port
  }

  async apply(cfg: BridgeConfig): Promise<number | null> {
    const same = this.config && JSON.stringify(this.config) === JSON.stringify(cfg)
    this.config = cfg
    if (same && (this.server || !cfg.enabled)) return this.port
    await this.stop()
    if (!cfg.enabled) return null
    for (let port = cfg.port; port < cfg.port + 5; port++) {
      try {
        await this.listen(port)
        this.port = port
        this.log('info', `本地 HTTP 桥已启动 http://127.0.0.1:${port}`)
        return port
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err
        this.log('warn', `端口 ${port} 被占用，尝试下一个`)
      }
    }
    return null
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    this.port = null
    if (server) await new Promise<void>((r) => server.close(() => r()))
  }

  private listen(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => this.handle(req, res, port))
      server.once('error', reject)
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject)
        this.server = server
        resolve()
      })
    })
  }

  private handle(req: IncomingMessage, res: ServerResponse, port: number): void {
    const cfg = this.config
    const send = (status: number, body?: unknown): void => {
      res.statusCode = status
      if (body !== undefined) {
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify(body))
      } else res.end()
    }
    if (!cfg || !isHostAllowed(req.headers.host, port)) return send(421, { error: 'invalid host' })

    const origin = req.headers.origin
    const originOk = origin !== undefined && isOriginAllowed(origin, cfg.allowedOrigins)
    if (originOk) {
      res.setHeader('access-control-allow-origin', origin)
      res.setHeader('vary', 'Origin')
      res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
      res.setHeader('access-control-allow-headers', 'content-type')
      res.setHeader('access-control-max-age', '600')
      // Chromium Private Network Access：公网页面访问 127.0.0.1 前的预检需要显式同意
      if (req.headers['access-control-request-private-network'] === 'true') {
        res.setHeader('access-control-allow-private-network', 'true')
      }
    }
    // 带 Origin 但不在白名单 -> 拒绝；无 Origin（非浏览器客户端，如 curl）仅允许 ping
    if (origin !== undefined && !originOk) return send(403, { error: 'origin not allowed' })

    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
    if (req.method === 'OPTIONS') return send(204)

    if (req.method === 'GET' && url.pathname === '/api/ping') {
      return send(200, { app: cfg.appName, version: cfg.appVersion, protocol: 'electronlab', ok: true })
    }

    if (req.method === 'POST' && url.pathname === '/api/open') {
      if (!originOk || !origin) return send(403, { error: 'origin required' })
      if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
        return send(415, { error: 'content-type must be application/json' })
      }
      let size = 0
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => {
        size += c.length
        if (size > MAX_BODY) {
          send(413, { error: 'payload too large' })
          req.destroy()
        } else chunks.push(c)
      })
      req.on('end', () => {
        if (res.writableEnded) return
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { paths?: unknown }
          const paths = Array.isArray(body.paths)
            ? body.paths
                .filter((p): p is string => typeof p === 'string' && p.length > 0 && p.length < 4096)
                .slice(0, 10)
            : []
          if (paths.length === 0) return send(400, { error: 'paths required' })
          this.onOpen(paths, origin)
          send(202, { status: 'pending-confirmation' })
        } catch {
          send(400, { error: 'invalid json' })
        }
      })
      return
    }
    send(404, { error: 'not found' })
  }
}
