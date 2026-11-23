/**
 * 用户配置服务：JsonStore 持久化 + zod 校验 + 变更通知（广播给所有窗口 / 驱动副作用）。
 */
import { join } from 'node:path'
import { ZodError } from 'zod'
import { AppError } from '@shared/errors'
import {
  applySettingsPatch,
  DEFAULT_SETTINGS,
  diffSettings,
  repairSettings,
  RESTART_REQUIRED_KEYS,
  SETTINGS_VERSION,
  type DeepPartial,
  type Settings
} from '@shared/settings'
import { JsonStore } from './store/json-store'
import { logger } from './logger'

const log = logger.scope('settings')

type ChangeListener = (settings: Settings, changed: string[]) => void

export class SettingsService {
  private readonly store: JsonStore<Settings>
  private readonly listeners = new Set<ChangeListener>()

  constructor(dataDir: string) {
    this.store = new JsonStore<Settings>({
      file: join(dataDir, 'settings.json'),
      version: SETTINGS_VERSION,
      defaults: () => structuredClone(DEFAULT_SETTINGS),
      sanitize: (data) => {
        const { settings, repaired } = repairSettings(data)
        if (repaired.length) log.warn('配置文件存在非法字段，已回退为默认值', repaired)
        return settings
      },
      logger: log
    })
    if (this.store.recovery.length) log.warn('配置加载时执行了恢复', this.store.recovery)
  }

  get(): Settings {
    return this.store.get()
  }

  update(patch: DeepPartial<Settings>): { settings: Settings; changed: string[]; restartRequired: boolean } {
    const prev = this.store.get()
    let next: Settings
    try {
      next = applySettingsPatch(prev, patch)
    } catch (err) {
      if (err instanceof ZodError) {
        const detail = err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
        throw new AppError('INVALID_PARAMS', `配置项不合法：${detail}`)
      }
      throw err
    }
    const changed = diffSettings(prev, next)
    if (changed.length === 0) return { settings: prev, changed, restartRequired: false }
    this.store.set(next)
    log.info('配置已更新', changed)
    this.emit(next, changed)
    const restartRequired = changed.some((k) => (RESTART_REQUIRED_KEYS as readonly string[]).includes(k))
    return { settings: next, changed, restartRequired }
  }

  reset(): Settings {
    const prev = this.store.get()
    const next = structuredClone(DEFAULT_SETTINGS)
    this.store.set(next)
    this.emit(next, diffSettings(prev, next))
    return next
  }

  onChange(fn: ChangeListener): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  flushSync(): void {
    this.store.flushSync()
  }

  private emit(settings: Settings, changed: string[]): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(settings, changed)
      } catch (err) {
        log.error('配置变更监听器异常', err)
      }
    }
  }
}
