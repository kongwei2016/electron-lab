/**
 * 自动更新（electron-updater）：
 *  - 懒加载：启动完成后再 import，避免拖慢首屏
 *  - 默认「检查 -> 用户确认下载 -> 退出时安装」，可在设置中开启自动下载
 *  - Feed：打包时写入的 app-update.yml（electron-builder publish 配置），或设置中自定义 generic 地址
 *  - Windows（NSIS）支持差分下载；macOS 需签名 + zip 产物才能静默替换
 *  - 开发模式默认禁用；设置 ELECTRON_LAB_DEV_UPDATE=1 时读取根目录 dev-app-update.yml 进行联调
 */
import { app } from 'electron'
import type { AppUpdater, ProgressInfo, UpdateInfo } from 'electron-updater'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { errorMessage } from '@shared/errors'
import type { Settings } from '@shared/settings'
import type { UpdateStatus } from '@shared/types'
import { isDev, isE2E } from './env'
import { logger } from './logger'

const log = logger.scope('updater')

export class UpdaterService {
  private updater: AppUpdater | null = null
  private status: UpdateStatus = { state: 'idle' }
  private loading: Promise<AppUpdater | null> | null = null

  constructor(
    private readonly getSettings: () => Settings,
    private readonly onStatus: (s: UpdateStatus) => void
  ) {}

  getStatus(): UpdateStatus {
    return this.status
  }

  private disabledReason(): string | null {
    if (isE2E) return '测试环境不检查更新'
    if (isDev && process.env.ELECTRON_LAB_DEV_UPDATE !== '1')
      return '开发模式下不检查更新（设置 ELECTRON_LAB_DEV_UPDATE=1 可联调）'
    if (process.platform === 'linux' && !process.env.APPIMAGE) return '当前安装方式不支持自动更新'
    // --dir 目录包 / 绿色版不包含 app-update.yml，且用户未配置自定义更新地址
    if (
      app.isPackaged &&
      !this.getSettings().update.feedUrl &&
      !existsSync(join(process.resourcesPath, 'app-update.yml'))
    ) {
      return '当前安装包未包含更新配置（app-update.yml），可在下方配置自定义更新地址'
    }
    return null
  }

  private async load(): Promise<AppUpdater | null> {
    if (this.updater) return this.updater
    const reason = this.disabledReason()
    if (reason) {
      this.setStatus({ state: 'disabled', reason })
      return null
    }
    this.loading ??= (async () => {
      // electron-updater 是 CJS，且 autoUpdater 以 getter 形式导出：Node 的 CJS 具名导出检测识别不到，
      // 动态 import 时具名导出为 undefined（只在打包后出现），需回退到 default（即 module.exports）
      const mod = await import('electron-updater')
      const autoUpdater: AppUpdater =
        mod.autoUpdater ?? (mod as unknown as { default: { autoUpdater: AppUpdater } }).default.autoUpdater
      autoUpdater.logger = {
        info: (m: unknown) => log.info(String(m)),
        warn: (m: unknown) => log.warn(String(m)),
        error: (m: unknown) => log.error(String(m)),
        debug: (m: string) => log.debug(m)
      }
      autoUpdater.forceDevUpdateConfig = isDev
      autoUpdater.autoInstallOnAppQuit = true
      this.applySettings(autoUpdater)

      autoUpdater.on('checking-for-update', () => this.setStatus({ state: 'checking' }))
      autoUpdater.on('update-available', (info: UpdateInfo) =>
        this.setStatus({
          state: 'available',
          version: info.version,
          releaseDate: info.releaseDate,
          releaseNotes: typeof info.releaseNotes === 'string' ? info.releaseNotes : undefined
        })
      )
      autoUpdater.on('update-not-available', (info: UpdateInfo) =>
        this.setStatus({ state: 'not-available', version: info.version })
      )
      autoUpdater.on('download-progress', (p: ProgressInfo) =>
        this.setStatus({
          state: 'downloading',
          percent: Math.round(p.percent * 10) / 10,
          bytesPerSecond: p.bytesPerSecond,
          transferred: p.transferred,
          total: p.total
        })
      )
      autoUpdater.on('update-downloaded', (info: UpdateInfo) =>
        this.setStatus({ state: 'downloaded', version: info.version })
      )
      autoUpdater.on('error', (err: Error) => this.setStatus({ state: 'error', message: errorMessage(err) }))
      this.updater = autoUpdater
      return autoUpdater
    })()
    return this.loading
  }

  private applySettings(u: AppUpdater): void {
    const s = this.getSettings().update
    u.autoDownload = s.autoDownload
    u.allowPrerelease = s.allowPrerelease
    if (s.feedUrl) u.setFeedURL({ provider: 'generic', url: s.feedUrl })
  }

  /** 设置变化后同步给 updater */
  refreshSettings(): void {
    if (this.updater) this.applySettings(this.updater)
  }

  async check(): Promise<UpdateStatus> {
    const u = await this.load()
    if (!u) return this.status
    try {
      await u.checkForUpdates()
    } catch (err) {
      // 'error' 事件通常已更新过状态，避免重复记录
      if (this.status.state !== 'error') this.setStatus({ state: 'error', message: errorMessage(err) })
    }
    return this.status
  }

  async download(): Promise<void> {
    const u = await this.load()
    if (!u) return
    try {
      await u.downloadUpdate()
    } catch (err) {
      this.setStatus({ state: 'error', message: errorMessage(err) })
    }
  }

  /** 先完成优雅退出（停止本地服务、刷盘），再交给 updater 退出并安装 */
  async install(prepare: () => Promise<void>): Promise<void> {
    if (!this.updater || this.status.state !== 'downloaded') return
    log.info('退出并安装更新')
    await prepare()
    // isSilent=false：Windows 显示安装进度；isForceRunAfter=true：安装后自动重启
    this.updater.quitAndInstall(false, true)
  }

  /** 启动后延迟检查，避免与首屏渲染争抢资源 */
  scheduleStartupCheck(delayMs = 8000): void {
    if (!this.getSettings().update.autoCheck) return
    setTimeout(() => {
      if (app.isReady()) void this.check()
    }, delayMs)
  }

  private setStatus(s: UpdateStatus): void {
    this.status = s
    if (s.state !== 'downloading') log.info(`更新状态：${s.state}`)
    this.onStatus(s)
  }
}
