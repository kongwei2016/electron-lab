/**
 * 任务队列：并发上限、排队、取消（AbortController）、进度节流、ETA 估算、历史记录上限。
 * 状态迁移（queued -> running -> succeeded/failed/canceled）总是立即通知；进度最多每 200ms 通知一次。
 */
import { randomUUID } from 'node:crypto'
import { AppError, errorMessage } from '@shared/errors'
import type { TaskInfo, TaskKind } from '@shared/types'

export interface TaskContext {
  signal: AbortSignal
  /** fraction: 0~1 */
  progress(fraction: number, speed?: string | null): void
}

export type TaskRunner = (ctx: TaskContext) => Promise<{ outputs?: string[] } | void>

interface Entry {
  info: TaskInfo
  runner: TaskRunner
  controller: AbortController
  lastEmit: number
}

const PROGRESS_INTERVAL_MS = 200
const MAX_HISTORY = 50

export class TaskQueue {
  private readonly entries = new Map<string, Entry>()
  private readonly waiting: string[] = []
  private running = 0

  constructor(
    private concurrency: number,
    /** important=true 表示状态迁移（需要通知主进程），false 为普通进度 */
    private readonly emit: (info: TaskInfo, important: boolean) => void
  ) {}

  setConcurrency(n: number): void {
    this.concurrency = Math.max(1, n)
    this.pump()
  }

  add(kind: TaskKind, title: string, runner: TaskRunner, meta?: Record<string, string>): TaskInfo {
    const info: TaskInfo = {
      id: randomUUID(),
      kind,
      title,
      status: 'queued',
      progress: 0,
      meta,
      createdAt: Date.now()
    }
    this.entries.set(info.id, { info, runner, controller: new AbortController(), lastEmit: 0 })
    this.waiting.push(info.id)
    this.trimHistory()
    this.emit({ ...info }, true)
    this.pump()
    return { ...info }
  }

  cancel(id: string): void {
    const e = this.entries.get(id)
    if (!e) throw new AppError('NOT_FOUND', '任务不存在')
    if (e.info.status === 'queued') {
      this.waiting.splice(this.waiting.indexOf(id), 1)
      this.finish(e, 'canceled')
    } else if (e.info.status === 'running') {
      e.controller.abort()
    }
  }

  cancelAll(): void {
    for (const e of this.entries.values()) {
      if (e.info.status === 'queued' || e.info.status === 'running') this.cancel(e.info.id)
    }
  }

  list(): TaskInfo[] {
    return [...this.entries.values()].map((e) => ({ ...e.info })).sort((a, b) => b.createdAt - a.createdAt)
  }

  stats(): { running: number; queued: number } {
    return { running: this.running, queued: this.waiting.length }
  }

  private pump(): void {
    while (this.running < this.concurrency && this.waiting.length > 0) {
      const id = this.waiting.shift()!
      const e = this.entries.get(id)
      if (e) void this.run(e)
    }
  }

  private async run(e: Entry): Promise<void> {
    this.running++
    e.info.status = 'running'
    e.info.startedAt = Date.now()
    this.emit({ ...e.info }, true)
    const ctx: TaskContext = {
      signal: e.controller.signal,
      progress: (fraction, speed) => {
        const p = Math.min(0.999, Math.max(0, Number.isFinite(fraction) ? fraction : 0))
        if (p < e.info.progress) return
        e.info.progress = p
        if (speed) e.info.speed = speed
        const elapsed = (Date.now() - (e.info.startedAt ?? Date.now())) / 1000
        e.info.etaSec = p > 0.02 ? Math.round((elapsed / p) * (1 - p)) : undefined
        const now = Date.now()
        if (now - e.lastEmit >= PROGRESS_INTERVAL_MS) {
          e.lastEmit = now
          this.emit({ ...e.info }, false)
        }
      }
    }
    try {
      const res = await e.runner(ctx)
      if (e.controller.signal.aborted) throw new AppError('TASK_CANCELED', '任务已取消')
      e.info.outputs = res?.outputs
      e.info.progress = 1
      this.finish(e, 'succeeded')
    } catch (err) {
      const canceled = e.controller.signal.aborted || (err instanceof AppError && err.code === 'TASK_CANCELED')
      if (!canceled) e.info.error = errorMessage(err)
      this.finish(e, canceled ? 'canceled' : 'failed')
    } finally {
      this.running--
      this.pump()
    }
  }

  private finish(e: Entry, status: TaskInfo['status']): void {
    e.info.status = status
    e.info.finishedAt = Date.now()
    e.info.etaSec = undefined
    this.emit({ ...e.info }, true)
  }

  private trimHistory(): void {
    const done = [...this.entries.values()]
      .filter((e) => e.info.status !== 'queued' && e.info.status !== 'running')
      .sort((a, b) => a.info.createdAt - b.info.createdAt)
    for (const e of done.slice(0, Math.max(0, done.length - MAX_HISTORY))) this.entries.delete(e.info.id)
  }
}
