/**
 * 渲染进程日志与异常上报：
 *  - 日志批量（1s / 50 条）发送到主进程统一落盘，开发环境同时输出到控制台
 *  - 全局 error / unhandledrejection 捕获，按「消息+位置」去重限流后上报
 */
import { errorMessage } from '@shared/errors'
import type { LogEntry, LogLevel } from '@shared/types'
import { invoke } from './api'

let buffer: LogEntry[] = []
let timer: ReturnType<typeof setTimeout> | null = null

function flush(): void {
  timer = null
  if (buffer.length === 0) return
  const entries = buffer
  buffer = []
  void invoke('log.write', { entries }).catch(() => undefined)
}

/** IPC 只能传可结构化克隆的数据：先做一次 JSON 往返，失败则转成字符串 */
function toCloneable(meta: unknown): unknown {
  if (meta === undefined) return undefined
  try {
    return JSON.parse(JSON.stringify(meta))
  } catch {
    return String(meta)
  }
}

function write(level: LogLevel, scope: string, message: string, meta?: unknown): void {
  if (import.meta.env.DEV) {
    const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log
    fn(`[${scope}] ${message}`, meta ?? '')
  }
  buffer.push({ level, scope, message, meta: toCloneable(meta), time: Date.now() })
  if (buffer.length >= 50) flush()
  else timer ??= setTimeout(flush, 1000)
}

export function createLogger(scope: string): Record<LogLevel, (message: string, meta?: unknown) => void> {
  return {
    debug: (m, meta) => write('debug', scope, m, meta),
    info: (m, meta) => write('info', scope, m, meta),
    warn: (m, meta) => write('warn', scope, m, meta),
    error: (m, meta) => write('error', scope, m, meta)
  }
}

const reported = new Map<string, number>()

export function reportError(kind: string, err: unknown, extra?: Record<string, unknown>): void {
  const message = errorMessage(err)
  const stack = err instanceof Error ? err.stack : undefined
  const key = `${kind}:${message}:${stack?.split('\n')[1] ?? ''}`
  const now = Date.now()
  if (now - (reported.get(key) ?? 0) < 10_000) return
  reported.set(key, now)
  void invoke('error.report', { kind, message, stack, extra }).catch(() => undefined)
}

export function installGlobalErrorHandlers(): void {
  window.addEventListener('error', (e) => {
    reportError('window.error', e.error ?? e.message, { source: e.filename, line: e.lineno, col: e.colno })
  })
  window.addEventListener('unhandledrejection', (e) => {
    reportError('unhandledrejection', e.reason)
  })
  window.addEventListener('beforeunload', flush)
}
