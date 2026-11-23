/**
 * 主窗口：安全的 webPreferences、启动不闪白、窗口状态记忆（多显示器拔插后自动回到可见区域）。
 */
import { app, BrowserWindow, nativeTheme, screen, type Rectangle } from 'electron'
import { join } from 'node:path'
import { iconPath, isDev, isE2E, isMac, rendererUrl } from './env'
import { logger } from './logger'
import { mark } from './perf'
import { JsonStore } from './store/json-store'

const log = logger.scope('window')

interface WindowState {
  bounds: Partial<Rectangle>
  maximized: boolean
}

const DEFAULT_STATE: WindowState = { bounds: { width: 1360, height: 860 }, maximized: false }

function isVisibleOnSomeDisplay(b: Partial<Rectangle>): boolean {
  if (b.x === undefined || b.y === undefined || !b.width || !b.height) return false
  return screen.getAllDisplays().some(({ workArea: w }) => {
    const overlapX = Math.min(b.x! + b.width!, w.x + w.width) - Math.max(b.x!, w.x)
    const overlapY = Math.min(b.y! + b.height!, w.y + w.height) - Math.max(b.y!, w.y)
    return overlapX > 100 && overlapY > 50
  })
}

export class WindowManager {
  private mainWindow: BrowserWindow | null = null
  private readonly state: JsonStore<WindowState>
  /** 退出流程中不再拦截 close（用于“关闭到托盘”） */
  quitting = false

  constructor(
    dataDir: string,
    private readonly opts: { preload: string; closeToTray: () => boolean }
  ) {
    this.state = new JsonStore<WindowState>({
      file: join(dataDir, 'window-state.json'),
      version: 1,
      defaults: () => structuredClone(DEFAULT_STATE),
      debounceMs: 500,
      logger: log
    })
  }

  get main(): BrowserWindow | null {
    return this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : null
  }

  createMain(): BrowserWindow {
    const saved = this.state.get()
    const bounds = isVisibleOnSomeDisplay(saved.bounds)
      ? saved.bounds
      : { width: saved.bounds.width ?? 1360, height: saved.bounds.height ?? 860 }

    const win = new BrowserWindow({
      ...bounds,
      minWidth: 1080,
      minHeight: 680,
      show: false,
      title: 'ElectronLab',
      // 与页面背景一致，避免启动时白屏闪烁
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#14161b' : '#f5f6f8',
      icon: isMac ? undefined : iconPath('icon.png'),
      autoHideMenuBar: !isMac,
      webPreferences: {
        preload: this.opts.preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: false,
        backgroundThrottling: true,
        devTools: isDev || isE2E || process.env.ELECTRON_LAB_DEVTOOLS === '1'
      }
    })
    this.mainWindow = win
    mark('window:created')

    if (saved.maximized) win.maximize()

    win.once('ready-to-show', () => {
      mark('window:ready-to-show')
      win.show()
      if (isDev && process.env.ELECTRON_LAB_OPEN_DEVTOOLS === '1') win.webContents.openDevTools({ mode: 'detach' })
    })

    const persist = (): void => {
      if (win.isDestroyed() || win.isMinimized()) return
      const maximized = win.isMaximized()
      this.state.set({ bounds: maximized ? this.state.get().bounds : win.getBounds(), maximized })
    }
    win.on('resize', persist)
    win.on('move', persist)

    win.on('close', (e) => {
      persist()
      if (!this.quitting && this.opts.closeToTray()) {
        e.preventDefault()
        win.hide()
        log.info('窗口已隐藏到托盘')
      }
    })
    win.on('closed', () => {
      if (this.mainWindow === win) this.mainWindow = null
    })

    const url = rendererUrl()
    log.info(`加载页面 ${url}`)
    void win.loadURL(url).catch((err) => log.error('页面加载失败', err))
    return win
  }

  showMain(): BrowserWindow {
    const win = this.main ?? this.createMain()
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.show()
    win.focus()
    return win
  }

  all(): BrowserWindow[] {
    return BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed())
  }

  flushSync(): void {
    this.state.flushSync()
  }
}

export function appIconForTray(): string {
  return isMac ? iconPath('trayTemplate.png') : iconPath('tray.png')
}

export function quitApp(manager: WindowManager): void {
  manager.quitting = true
  app.quit()
}
