/**
 * 主进程日志中心：主进程、渲染进程、本地服务的日志最终都写到同一个按天滚动的文件。
 *  - 内存缓冲 + 定时批量落盘（不阻塞事件循环），error 级别与退出时同步刷盘（崩溃前不丢日志）
 *  - 按日期分文件，单文件超过上限自动切分，超过保留天数自动清理
 */
import { appendFile, appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { LogEntry, LogLevel } from '@shared/types'

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }
const MAX_FILE_BYTES = 10 * 1024 * 1024
const RETAIN_DAYS = 14
const FLUSH_INTERVAL_MS = 300

export interface ScopedLogger {
  debug(message: string, meta?: unknown): void
  info(message: string, meta?: unknown): void
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void
}

function pad(n: number, w = 2): string {
  return String(n).padStart(w, '0')
}

function formatTime(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
}

function serializeMeta(meta: unknown): string {
  if (meta === undefined) return ''
  if (meta instanceof Error) return ` ${meta.stack ?? meta.message}`
  try {
    return ` ${JSON.stringify(meta, (_k, v: unknown) => (v instanceof Error ? { message: v.message, stack: v.stack } : v))}`
  } catch {
    return ` ${String(meta)}`
  }
}

class Logger {
  private level: LogLevel = 'info'
  private dir: string | null = null
  private buffer: string[] = []
  private timer: ReturnType<typeof setTimeout> | null = null
  private fileDate = ''
  private filePart = 0
  private echo = true
  private readonly ring: string[] = []

  init(dir: string, level: LogLevel, opts: { echo: boolean }): void {
    this.dir = dir
    this.level = level
    this.echo = opts.echo
    mkdirSync(dir, { recursive: true })
    this.cleanup()
  }

  setLevel(level: LogLevel): void {
    this.level = level
  }

  getLevel(): LogLevel {
    return this.level
  }

  scope(scope: string): ScopedLogger {
    const w = (level: LogLevel) => (message: string, meta?: unknown) =>
      this.write({ level, scope, message, meta, time: Date.now() })
    return { debug: w('debug'), info: w('info'), warn: w('warn'), error: w('error') }
  }

  write(entry: LogEntry): void {
    if (LEVEL_ORDER[entry.level] < LEVEL_ORDER[this.level]) return
    const line = `${formatTime(entry.time)} [${entry.level.toUpperCase().padEnd(5)}] [${entry.scope}] ${entry.message}${serializeMeta(entry.meta)}`
    this.ring.push(line)
    if (this.ring.length > 1000) this.ring.splice(0, this.ring.length - 1000)
    if (this.echo) {
      const fn = entry.level === 'error' ? console.error : entry.level === 'warn' ? console.warn : console.log
      fn(line)
    }
    if (!this.dir) return
    this.buffer.push(line)
    if (entry.level === 'error') this.flushSync()
    else if (!this.timer) this.timer = setTimeout(() => this.flush(), FLUSH_INTERVAL_MS)
  }

  /** 当前日志文件（按天 + 分片） */
  currentFile(): string {
    const d = new Date()
    const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    if (date !== this.fileDate) {
      this.fileDate = date
      this.filePart = 0
    }
    const name = (part: number): string => (part === 0 ? `app-${date}.log` : `app-${date}.${part}.log`)
    let file = join(this.dir ?? '.', name(this.filePart))
    try {
      while (statSync(file).size > MAX_FILE_BYTES) {
        this.filePart++
        file = join(this.dir ?? '.', name(this.filePart))
      }
    } catch {
      // 文件尚不存在
    }
    return file
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.dir || this.buffer.length === 0) return
    const chunk = this.buffer.join('\n') + '\n'
    this.buffer = []
    appendFile(this.currentFile(), chunk, (err) => {
      if (err) console.error('[logger] 写日志失败', err)
    })
  }

  flushSync(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.dir || this.buffer.length === 0) return
    const chunk = this.buffer.join('\n') + '\n'
    this.buffer = []
    try {
      appendFileSync(this.currentFile(), chunk)
    } catch (err) {
      console.error('[logger] 写日志失败', err)
    }
  }

  /** 读取当前日志文件末尾 N 行（诊断页使用） */
  async tail(lines: number): Promise<{ file: string; lines: string[] }> {
    this.flushSync()
    const file = this.currentFile()
    try {
      const text = await readFile(file, 'utf8')
      const all = text.split('\n').filter(Boolean)
      return { file, lines: all.slice(-lines) }
    } catch {
      return { file, lines: this.ring.slice(-lines) }
    }
  }

  private cleanup(): void {
    if (!this.dir) return
    const expireBefore = Date.now() - RETAIN_DAYS * 24 * 3600 * 1000
    try {
      for (const name of readdirSync(this.dir)) {
        if (!name.endsWith('.log') && !name.endsWith('.jsonl')) continue
        const file = join(this.dir, name)
        if (statSync(file).mtimeMs < expireBefore) unlinkSync(file)
      }
    } catch (err) {
      console.warn('[logger] 清理旧日志失败', err)
    }
  }
}

export const logger = new Logger()
export const log = logger.scope('main')
