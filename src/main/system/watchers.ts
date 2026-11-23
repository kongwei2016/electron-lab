/**
 * 目录监听：按窗口归属管理 fs.watch，窗口销毁时自动释放，防止句柄泄漏。
 */
import { watch, type FSWatcher } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import type { FsChangeEvent } from '@shared/types'
import { logger } from '../logger'

const log = logger.scope('watch')
const MAX_WATCHERS_PER_OWNER = 8

export class FsWatchers {
  private readonly watchers = new Map<string, { watcher: FSWatcher; owner: number; path: string }>()
  /** 已挂过 destroyed 监听的窗口：每个窗口只挂一次，避免反复切换目录时监听器累积 */
  private readonly hookedOwners = new Set<number>()

  watch(path: string, owner: WebContents, emit: (e: FsChangeEvent) => void): string {
    const owned = [...this.watchers.entries()].filter(([, w]) => w.owner === owner.id)
    // 每个窗口最多同时监听 N 个目录，超出时淘汰最早的
    for (const [id] of owned.slice(0, Math.max(0, owned.length - MAX_WATCHERS_PER_OWNER + 1))) this.unwatch(id)

    const watchId = randomUUID()
    const watcher = watch(path, { persistent: false }, (eventType, filename) => {
      emit({ watchId, eventType, filename: filename ? filename.toString() : null })
    })
    watcher.on('error', (err) => {
      log.warn(`监听出错，已停止：${path}`, err)
      this.unwatch(watchId)
    })
    this.watchers.set(watchId, { watcher, owner: owner.id, path })
    if (!this.hookedOwners.has(owner.id)) {
      const ownerId = owner.id
      this.hookedOwners.add(ownerId)
      owner.once('destroyed', () => {
        this.hookedOwners.delete(ownerId)
        this.disposeOwner(ownerId)
      })
    }
    return watchId
  }

  unwatch(watchId: string): void {
    const w = this.watchers.get(watchId)
    if (!w) return
    w.watcher.close()
    this.watchers.delete(watchId)
  }

  disposeOwner(ownerId: number): void {
    for (const [id, w] of this.watchers) if (w.owner === ownerId) this.unwatch(id)
  }

  disposeAll(): void {
    for (const id of [...this.watchers.keys()]) this.unwatch(id)
  }
}
