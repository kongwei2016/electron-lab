/**
 * 异常监控中心：
 *  - 主进程：uncaughtException / unhandledRejection
 *  - 渲染进程：window.onerror / unhandledrejection / React ErrorBoundary（经 IPC 上报）
 *  - 本地服务：进程内异常（经 RPC 上报）、进程崩溃（child-process-gone / exit）
 *  - 原生崩溃：crashReporter（Crashpad）生成 minidump，可配置上传地址
 *  - 渲染进程崩溃自动重载（限频）、页面无响应提示
 * 记录写入日志 + errors.jsonl（跨重启保留），可选上报到远端（errorReportUrl，类似 Sentry DSN）。
 */
import { app, BrowserWindow, crashReporter, dialog, net, type WebContents } from 'electron'
import { appendFile, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { errorMessage } from '@shared/errors'
import type { ErrorRecord, ErrorReport, ErrorSource } from '@shared/types'
import { logger } from './logger'

const log = logger.scope('monitor')
const MAX_RECORDS = 200
/** errors.jsonl 超过该行数时，启动时截断为最近 MAX_RECORDS 条 */
const MAX_HISTORY_LINES = 1000

export interface MonitorOptions {
  logsDir: string
  getReportUrl: () => string
  crashReportUrl: string
}

export class Monitor {
  private records: ErrorRecord[] = []
  private file = ''
  private getReportUrl: () => string = () => ''
  private reportTimestamps: number[] = []
  private lastDialogAt = 0
  private readonly reloadHistory = new Map<number, number[]>()
  private readonly listeners = new Set<(r: ErrorRecord) => void>()

  /** 尽早调用（app ready 之前），越早越能捕获启动阶段的问题 */
  init(opts: MonitorOptions): void {
    this.file = join(opts.logsDir, 'errors.jsonl')
    this.getReportUrl = opts.getReportUrl
    this.loadHistory()

    crashReporter.start({
      submitURL: opts.crashReportUrl,
      uploadToServer: Boolean(opts.crashReportUrl),
      compress: true,
      rateLimit: true,
      globalExtra: { channel: app.isPackaged ? 'release' : 'dev' }
    })

    process.on('uncaughtException', (err) => {
      this.capture('main', 'uncaughtException', err)
      this.maybeShowFatalDialog(err)
    })
    process.on('unhandledRejection', (reason) => {
      this.capture('main', 'unhandledRejection', reason)
    })

    app.on('render-process-gone', (_e, wc, details) => {
      this.capture('native', `render-process-gone:${details.reason}`, `渲染进程退出（${details.reason}）`, {
        exitCode: details.exitCode,
        url: safeUrl(wc)
      })
      if (details.reason !== 'clean-exit') this.recoverRenderer(wc)
    })
    app.on('child-process-gone', (_e, details) => {
      if (details.reason === 'clean-exit') return
      this.capture('native', `child-process-gone:${details.type}`, `子进程退出 ${details.type}（${details.reason}）`, {
        reason: details.reason,
        exitCode: details.exitCode,
        name: details.name,
        serviceName: details.serviceName
      })
    })
  }

  /** 监听窗口无响应 */
  watchWindow(win: BrowserWindow): void {
    let timer: ReturnType<typeof setTimeout> | null = null
    win.on('unresponsive', () => {
      this.capture('renderer', 'unresponsive', '页面无响应')
      timer = setTimeout(async () => {
        if (win.isDestroyed()) return
        const { response } = await dialog.showMessageBox(win, {
          type: 'warning',
          title: '页面无响应',
          message: '页面长时间无响应，是否重新加载？',
          buttons: ['重新加载', '继续等待'],
          defaultId: 1,
          cancelId: 1,
          noLink: true
        })
        if (response === 0 && !win.isDestroyed()) win.webContents.reload()
      }, 5000)
    })
    win.on('responsive', () => {
      if (timer) clearTimeout(timer)
      timer = null
    })
  }

  report(source: ErrorSource, report: ErrorReport): ErrorRecord {
    return this.push({
      id: randomUUID(),
      time: Date.now(),
      source,
      kind: String(report.kind || 'error').slice(0, 64),
      message: String(report.message || '').slice(0, 4000),
      stack: report.stack ? String(report.stack).slice(0, 16000) : undefined,
      extra: report.extra
    })
  }

  capture(source: ErrorSource, kind: string, err: unknown, extra?: Record<string, unknown>): ErrorRecord {
    return this.report(source, {
      kind,
      message: errorMessage(err),
      stack: err instanceof Error ? err.stack : undefined,
      extra
    })
  }

  list(): ErrorRecord[] {
    return [...this.records].reverse()
  }

  clear(): void {
    this.records = []
  }

  onRecord(fn: (r: ErrorRecord) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  crashDumpsDir(): string {
    return app.getPath('crashDumps')
  }

  private push(record: ErrorRecord): ErrorRecord {
    this.records.push(record)
    if (this.records.length > MAX_RECORDS) this.records.splice(0, this.records.length - MAX_RECORDS)
    log.error(
      `[${record.source}] ${record.kind}: ${record.message}`,
      record.stack ? { stack: record.stack } : undefined
    )
    if (this.file) {
      appendFile(this.file, JSON.stringify(record) + '\n', () => undefined)
    }
    void this.sendRemote(record)
    for (const fn of [...this.listeners]) fn(record)
    return record
  }

  /** 远端上报：限流（每分钟最多 30 条），失败静默 */
  private async sendRemote(record: ErrorRecord): Promise<void> {
    const url = this.getReportUrl()
    if (!url || !app.isReady()) return
    const now = Date.now()
    this.reportTimestamps = this.reportTimestamps.filter((t) => now - t < 60_000)
    if (this.reportTimestamps.length >= 30) return
    this.reportTimestamps.push(now)
    try {
      await net.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          app: app.getName(),
          version: app.getVersion(),
          platform: process.platform,
          arch: process.arch,
          record
        })
      })
    } catch (err) {
      log.warn('异常上报失败', errorMessage(err))
    }
  }

  private loadHistory(): void {
    try {
      const all = readFileSync(this.file, 'utf8').trim().split('\n')
      // errors.jsonl 持续追加、修改时间总是最新，不会被按天清理，这里按条数截断防止无限增长
      if (all.length > MAX_HISTORY_LINES) {
        writeFileSync(this.file, all.slice(-MAX_RECORDS).join('\n') + '\n')
      }
      const lines = all.slice(-100)
      this.records = lines.flatMap((l) => {
        try {
          return [JSON.parse(l) as ErrorRecord]
        } catch {
          return []
        }
      })
    } catch {
      this.records = []
    }
  }

  /** 渲染进程崩溃后自动重载；5 分钟内超过 3 次则停止，避免崩溃循环 */
  private recoverRenderer(wc: WebContents): void {
    const win = BrowserWindow.fromWebContents(wc)
    if (!win || win.isDestroyed()) return
    const now = Date.now()
    const history = (this.reloadHistory.get(wc.id) ?? []).filter((t) => now - t < 5 * 60_000)
    if (history.length >= 3) {
      log.error('渲染进程频繁崩溃，停止自动重载')
      void dialog.showMessageBox(win, {
        type: 'error',
        title: '页面崩溃',
        message: '页面多次崩溃，已停止自动恢复。',
        detail: '可在「帮助 → 打开日志目录」中查看日志并反馈问题。',
        buttons: ['确定']
      })
      return
    }
    history.push(now)
    this.reloadHistory.set(wc.id, history)
    log.warn(`渲染进程崩溃，${history.length} 次自动重载`)
    setTimeout(() => {
      if (!wc.isDestroyed()) wc.reload()
    }, 500)
  }

  private maybeShowFatalDialog(err: unknown): void {
    if (!app.isReady() || Date.now() - this.lastDialogAt < 60_000) return
    this.lastDialogAt = Date.now()
    void dialog
      .showMessageBox({
        type: 'error',
        title: '程序异常',
        message: '主进程发生未处理的异常，已记录到日志。',
        detail: errorMessage(err),
        buttons: ['继续使用', '重新启动'],
        defaultId: 0,
        noLink: true
      })
      .then(({ response }) => {
        if (response === 1) {
          app.relaunch()
          app.exit(0)
        }
      })
  }
}

function safeUrl(wc: WebContents): string {
  try {
    return wc.getURL()
  } catch {
    return ''
  }
}

export const monitor = new Monitor()
