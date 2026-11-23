/**
 * 轻量文档存储（不依赖 electron，可单元测试）：
 *  - 文件格式：{ version, updatedAt, data }，支持按版本号逐级迁移
 *  - 原子写入：写 .tmp -> fsync -> 备份旧文件为 .bak -> rename 覆盖（断电/崩溃不会写出半个文件）
 *  - 损坏恢复：主文件解析失败时隔离为 .corrupt-<时间戳> 并回退到 .bak，再不行使用默认值
 *  - 写入合并：高频 set 只在 debounce 后落盘一次；退出前 flushSync 保证不丢数据
 *  - Windows 兼容：rename 偶发 EPERM/EBUSY（杀毒软件/索引服务占用）时重试
 */
import { closeSync, copyFileSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs'
import { copyFile, mkdir, open, rename } from 'node:fs/promises'
import { dirname } from 'node:path'

export interface StoreLogger {
  warn(message: string, meta?: unknown): void
}

export interface JsonStoreOptions<T> {
  file: string
  version: number
  defaults: () => T
  /** key 为源版本号：migrations[1] 负责把 v1 数据升级为 v2 */
  migrations?: Record<number, (data: unknown) => unknown>
  /** 校验 / 修复，返回合法数据（可抛错，抛错视为数据损坏） */
  sanitize?: (data: unknown) => T
  debounceMs?: number
  logger?: StoreLogger
}

interface Envelope {
  version: number
  updatedAt: number
  data: unknown
}

const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES'])

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export class JsonStore<T> {
  private data: T
  private timer: ReturnType<typeof setTimeout> | null = null
  private chain: Promise<void> = Promise.resolve()
  private dirty = false
  private readonly listeners = new Set<(data: T) => void>()
  /** 加载过程中发生的恢复动作（便于上层记录日志 / 单测断言） */
  readonly recovery: string[] = []

  constructor(private readonly opts: JsonStoreOptions<T>) {
    this.data = this.load()
  }

  get file(): string {
    return this.opts.file
  }

  get(): T {
    return this.data
  }

  set(next: T | ((prev: T) => T)): T {
    this.data = typeof next === 'function' ? (next as (prev: T) => T)(this.data) : next
    this.dirty = true
    this.schedule()
    for (const fn of [...this.listeners]) fn(this.data)
    return this.data
  }

  onChange(fn: (data: T) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  /** 立即异步落盘（串行化，避免并发写同一个 .tmp） */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.dirty) return this.chain
    this.dirty = false
    const content = this.serialize()
    this.chain = this.chain
      .then(() => this.writeAtomic(content))
      .catch((err) => {
        this.dirty = true
        this.opts.logger?.warn(`[store] 写入失败 ${this.opts.file}`, err)
      })
    return this.chain
  }

  /** 进程退出前调用：同步写盘 */
  flushSync(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.dirty) return
    this.dirty = false
    this.writeAtomicSync(this.serialize())
  }

  // ───────────────────────── 读取 ─────────────────────────

  private load(): T {
    const { file } = this.opts
    const candidates: Array<{ path: string; isBackup: boolean }> = [
      { path: file, isBackup: false },
      { path: `${file}.bak`, isBackup: true }
    ]
    for (const c of candidates) {
      let raw: string
      try {
        raw = readFileSync(c.path, 'utf8')
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
        this.opts.logger?.warn(`[store] 读取失败 ${c.path}`, err)
        continue
      }
      try {
        const data = this.upgrade(JSON.parse(raw))
        if (c.isBackup) {
          this.recovery.push('restored-from-backup')
          this.opts.logger?.warn(`[store] 主文件不可用，已从备份恢复：${file}`)
          this.dirty = true
          this.schedule()
        }
        return data
      } catch (err) {
        this.opts.logger?.warn(`[store] 数据损坏 ${c.path}`, err)
        if (!c.isBackup) this.quarantine(c.path)
      }
    }
    if (this.recovery.length > 0) this.recovery.push('reset-to-defaults')
    return this.opts.defaults()
  }

  private upgrade(parsed: unknown): T {
    const isEnvelope =
      typeof parsed === 'object' && parsed !== null && 'version' in parsed && 'data' in (parsed as object)
    let version = isEnvelope ? Number((parsed as Envelope).version) || 0 : 0
    let data: unknown = isEnvelope ? (parsed as Envelope).data : parsed
    const target = this.opts.version
    while (version < target) {
      const migrate = this.opts.migrations?.[version]
      if (migrate) data = migrate(data)
      version++
      this.recovery.push(`migrated-to-v${version}`)
    }
    if (version > target) {
      this.opts.logger?.warn(`[store] ${this.opts.file} 由更新版本写入（v${version} > v${target}），按当前版本解析`)
    }
    if (version !== (isEnvelope ? Number((parsed as Envelope).version) : 0)) {
      this.dirty = true
      this.schedule()
    }
    return this.opts.sanitize ? this.opts.sanitize(data) : (data as T)
  }

  private quarantine(path: string): void {
    const target = `${path}.corrupt-${Date.now()}`
    try {
      renameSync(path, target)
      this.recovery.push('quarantined')
    } catch {
      // 隔离失败不影响继续启动
    }
  }

  // ───────────────────────── 写入 ─────────────────────────

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.flush(), this.opts.debounceMs ?? 300)
    // 不阻止进程退出
    ;(this.timer as { unref?: () => void }).unref?.()
  }

  private serialize(): string {
    const env: Envelope = { version: this.opts.version, updatedAt: Date.now(), data: this.data }
    return JSON.stringify(env, null, 2)
  }

  private async writeAtomic(content: string): Promise<void> {
    const { file } = this.opts
    const tmp = `${file}.tmp`
    await mkdir(dirname(file), { recursive: true })
    const fh = await open(tmp, 'w')
    try {
      await fh.writeFile(content, 'utf8')
      await fh.sync()
    } finally {
      await fh.close()
    }
    try {
      await copyFile(file, `${file}.bak`)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, file)
        return
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? ''
        if (attempt >= 4 || !RETRYABLE.has(code)) throw err
        await new Promise((r) => setTimeout(r, 50 * (attempt + 1)))
      }
    }
  }

  private writeAtomicSync(content: string): void {
    const { file } = this.opts
    const tmp = `${file}.tmp`
    mkdirSync(dirname(file), { recursive: true })
    const fd = openSync(tmp, 'w')
    try {
      writeSync(fd, content, null, 'utf8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    try {
      copyFileSync(file, `${file}.bak`)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, file)
        return
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? ''
        if (attempt >= 4 || !RETRYABLE.has(code)) throw err
        sleepSync(50 * (attempt + 1))
      }
    }
  }
}
