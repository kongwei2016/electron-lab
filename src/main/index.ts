/**
 * 主进程入口：负责启动编排与生命周期。
 *
 * 启动顺序（按对首屏的影响排序，能延后的都延后）：
 *   ① ready 之前：用户数据目录、日志、配置、异常监控、单实例锁、特权协议、硬件加速开关、深链接监听
 *   ② ready 之后：安全加固 -> 协议 -> IPC -> 菜单 -> 创建窗口（ready-to-show 再显示）
 *                本地服务与窗口并行启动，不阻塞首屏
 *   ③ 首屏之后：托盘、自动更新检查、资源采样
 */
import { getMarks, mark } from './perf'
mark('main:start')

import { app, BrowserWindow, Notification, dialog, nativeTheme, shell, type Tray, type WebContents } from 'electron'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DEEP_LINK_SCHEME } from '@shared/constants'
import { extractDeepLinks, extractFileArgs, parseDeepLink } from '@shared/deeplink'
import { errorMessage } from '@shared/errors'
import type { ServiceConfig, ServiceEventsForMain } from '@shared/service-api'
import type { DeepLinkAction, TaskInfo } from '@shared/types'
import { configureUserDataPath, isDev, isE2E, isMac, isWin, resolveFfmpegBinaries } from './env'
import { createRoutes } from './ipc/handlers'
import { broadcast, registerRpc, sendTo } from './ipc/router'
import { logger } from './logger'
import { MediaRegistry } from './media'
import { monitor } from './monitor'
import { registerAppProtocol, registerMediaProtocol, registerPrivilegedSchemes } from './protocols'
import { hardenSession, installNavigationGuards, openExternalSafely } from './security/hardening'
import { MediaAccess } from './security/media-access'
import { defaultGuardConfig, PathGuard } from './security/path-guard'
import { PermissionManager, type Prompter } from './security/permissions'
import { ServiceHost } from './service-host'
import { SettingsService } from './settings'
import { Library } from './store/library'
import { AppScanner } from './system/apps'
import { FsWatchers } from './system/watchers'
import { buildAppMenu, createTray, type MenuActions } from './tray-menu'
import { UpdaterService } from './updater'
import { WindowManager } from './window'

// ───────────────────────── ① ready 之前 ─────────────────────────

configureUserDataPath()
const dataDir = app.getPath('userData')
const logsDir = app.getPath('logs')
logger.init(logsDir, 'info', { echo: isDev || isE2E })
const log = logger.scope('main')

const settings = new SettingsService(dataDir)
logger.setLevel(settings.get().advanced.logLevel)
monitor.init({
  logsDir,
  getReportUrl: () => settings.get().advanced.errorReportUrl,
  crashReportUrl: settings.get().advanced.crashReportUrl
})
log.info(
  `启动 ${app.getName()} v${app.getVersion()} (${process.platform}-${process.arch}) electron=${process.versions.electron} packaged=${app.isPackaged}`
)

/** 单实例：第二个实例把参数（深链接 / 文件）转交给第一个实例后退出 */
if (!app.requestSingleInstanceLock()) {
  log.info('已有实例在运行，转交参数后退出')
  app.quit()
} else {
  bootstrap()
}

function mediaCacheDir(): string {
  // 开发 / E2E 隔离在 userData 下；正式环境放到系统缓存目录（不参与漫游同步、可被系统清理）
  if (isDev || process.env.ELECTRON_LAB_USER_DATA) return join(dataDir, 'media-cache')
  const name = app.getName()
  if (isMac) return join(homedir(), 'Library', 'Caches', name, 'media-cache')
  if (isWin) return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), name, 'Cache', 'media')
  return join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), name, 'media-cache')
}

function bootstrap(): void {
  if (!settings.get().advanced.hardwareAcceleration) {
    app.disableHardwareAcceleration()
    log.warn('已禁用硬件加速（设置项）')
  }
  if (isWin) app.setAppUserModelId('com.electronlab.desktop')
  registerPrivilegedSchemes()

  // 深链接注册：打包后由安装包/Info.plist 声明；开发模式下 Windows 需带上入口参数
  if (!isE2E) {
    if (app.isPackaged) app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME)
    else if (isWin && process.argv[1]) {
      app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME, process.execPath, [resolve(process.argv[1])])
    }
  }

  const cacheDir = mediaCacheDir()
  const mediaAccess = new MediaAccess()
  mediaAccess.allowRoot(cacheDir)

  const guardBase = defaultGuardConfig(process.platform, homedir(), process.env, dataDir)
  const guard = new PathGuard(() => ({
    platform: process.platform,
    home: homedir(),
    ...guardBase,
    strict: settings.get().security.strictPathScope,
    allowedRoots: settings.get().security.allowedRoots
  }))

  const windows = new WindowManager(dataDir, {
    preload: join(__dirname, '../preload/index.js'),
    closeToTray: () => settings.get().general.closeToTray
  })

  const prompter: Prompter = async (req) => {
    const win = windows.main
    const opts = {
      type: (req.risk === 'high' ? 'warning' : 'question') as 'warning' | 'question',
      title: '权限请求',
      message: `是否允许 ${app.getName()}「${req.title}」？`,
      detail: [req.description, req.detail].filter(Boolean).join('\n\n'),
      buttons: ['允许', '拒绝'],
      defaultId: 0,
      cancelId: 1,
      checkboxLabel: '记住我的选择',
      checkboxChecked: false,
      noLink: true
    }
    const res = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
    return { allow: res.response === 0, remember: res.checkboxChecked }
  }
  const permissions = new PermissionManager(dataDir, prompter)
  const library = new Library(dataDir)
  const watchers = new FsWatchers()
  const apps = new AppScanner()

  const serviceConfig = (): ServiceConfig => {
    const s = settings.get()
    return {
      ...resolveFfmpegBinaries({ ffmpegPath: s.advanced.ffmpegPath, ffprobePath: s.advanced.ffprobePath }),
      cacheDir,
      tempDir: join(app.getPath('temp'), `${app.getName()}-work`),
      maxConcurrentTasks: s.advanced.maxConcurrentTasks,
      logLevel: s.advanced.logLevel,
      bridge: { ...s.bridge, appName: app.getName(), appVersion: app.getVersion() }
    }
  }

  const service = new ServiceHost({
    getConfig: serviceConfig,
    onStatus: (status) => broadcast('service.status', status),
    onEvent: (event, payload) => handleServiceEvent(event, payload)
  })

  const media = new MediaRegistry({
    service,
    guard,
    access: mediaAccess,
    permissions,
    library,
    exportDir: () => settings.get().editor.exportDir || app.getPath('videos')
  })

  const updater = new UpdaterService(
    () => settings.get(),
    (s) => broadcast('updater.status', s)
  )

  // ── 深链接 / 外部打开文件：页面就绪前先排队
  const pending: Array<() => void> = []
  let rendererReady = false
  const whenRendererReady = (fn: () => void): void => {
    if (rendererReady && windows.main) fn()
    else pending.push(fn)
  }

  const openFiles = (paths: string[]): void => {
    if (paths.length === 0) return
    whenRendererReady(() => {
      windows.showMain()
      broadcast('app.openFiles', { paths })
      broadcast('navigate', { page: 'editor' })
    })
  }

  const handleDeepLink = (raw: string): void => {
    const action: DeepLinkAction = parseDeepLink(raw)
    log.info(`收到深链接 ${action.action}`, action.action === 'unknown' ? action.reason : undefined)
    whenRendererReady(async () => {
      windows.showMain()
      broadcast('deeplink', action)
      if (action.action === 'navigate') broadcast('navigate', { page: action.page })
      if (action.action === 'open') {
        try {
          // 来自浏览器的请求视为外部输入：二次确认 + 禁止网络路径
          await guard.check(action.path, 'read', { external: true })
          await permissions.ensure('bridge.open', `网页请求打开：${action.path}`)
          openFiles([action.path])
        } catch (err) {
          log.warn(`深链接打开文件被拒绝：${errorMessage(err)}`)
          if (windows.main) void dialog.showMessageBox(windows.main, { type: 'warning', message: errorMessage(err) })
        }
      }
    })
  }

  const isFileSync = (p: string): boolean => {
    try {
      return statSync(p).isFile()
    } catch {
      return false
    }
  }

  const handleArgv = (argv: string[]): void => {
    for (const link of extractDeepLinks(argv)) handleDeepLink(link)
    openFiles(extractFileArgs(argv, isFileSync))
  }

  // macOS：深链接 / 打开文件事件可能在 ready 之前到达，必须尽早注册
  app.on('open-url', (event, url) => {
    event.preventDefault()
    handleDeepLink(url)
  })
  app.on('open-file', (event, path) => {
    event.preventDefault()
    openFiles([path])
  })
  app.on('second-instance', (_e, argv) => {
    log.info('第二个实例启动，聚焦主窗口')
    windows.showMain()
    handleArgv(argv)
  })

  function handleServiceEvent<K extends keyof ServiceEventsForMain>(event: K, payload: ServiceEventsForMain[K]): void {
    switch (event) {
      case 'log': {
        const e = payload as ServiceEventsForMain['log']
        logger.write({ ...e, scope: `service/${e.scope}` })
        break
      }
      case 'error':
        monitor.report('service', payload as ServiceEventsForMain['error'])
        break
      case 'task.update': {
        const task = payload as TaskInfo
        if (task.status === 'succeeded' || task.status === 'failed' || task.status === 'canceled') {
          broadcast('task.finished', task)
          notifyTask(task)
        }
        break
      }
      case 'bridge.open': {
        const { paths, origin } = payload as ServiceEventsForMain['bridge.open']
        void (async () => {
          try {
            const checked = await Promise.all(paths.map((p) => guard.check(p, 'read', { external: true })))
            await permissions.ensure('bridge.open', `来源：${origin}\n请求打开：\n${checked.join('\n')}`)
            openFiles(checked)
          } catch (err) {
            log.warn(`本地桥打开文件被拒绝：${errorMessage(err)}`)
          }
        })()
        break
      }
      case 'bridge.status': {
        const s = payload as ServiceEventsForMain['bridge.status']
        if (s.error) log.warn(`本地 HTTP 桥：${s.error}`)
        break
      }
    }
  }

  function notifyTask(task: TaskInfo): void {
    if (task.kind !== 'export' || !Notification.isSupported()) return
    const focused = BrowserWindow.getFocusedWindow()
    if (focused && task.status !== 'failed') return
    const n = new Notification({
      title: task.status === 'succeeded' ? '导出完成' : task.status === 'failed' ? '导出失败' : '导出已取消',
      body: task.status === 'failed' ? (task.error ?? task.title) : task.title,
      silent: task.status !== 'failed'
    })
    n.on('click', () => {
      windows.showMain()
      if (task.outputs?.[0]) shell.showItemInFolder(task.outputs[0])
    })
    n.show()
  }

  // 托盘必须被长期引用：只创建不保存的 Tray 会被 GC 回收，图标随机消失（Electron 经典问题）
  let tray: Tray | null = null

  // ── 退出流程：停止本地服务（取消 ffmpeg 任务）-> 刷盘 -> 真正退出
  let shutdownDone = false
  let shutdownPromise: Promise<void> | null = null
  const shutdown = (): Promise<void> => {
    shutdownPromise ??= (async () => {
      log.info('开始退出清理')
      windows.quitting = true
      tray?.destroy()
      tray = null
      watchers.disposeAll()
      await Promise.race([service.stop(), new Promise((r) => setTimeout(r, 5000))])
      settings.flushSync()
      permissions.flushSync()
      library.flushSync()
      windows.flushSync()
      log.info('退出清理完成')
      logger.flushSync()
      shutdownDone = true
    })()
    return shutdownPromise
  }
  app.on('before-quit', (event) => {
    windows.quitting = true
    if (shutdownDone) return
    event.preventDefault()
    void shutdown().then(() => app.quit())
  })

  const relaunch = (): void => {
    app.relaunch()
    app.quit()
  }

  const actions: MenuActions = {
    command: (command) => {
      windows.showMain()
      broadcast('menu.command', { command })
    },
    showWindow: () => windows.showMain(),
    checkUpdates: () => {
      windows.showMain()
      broadcast('navigate', { page: 'settings' })
      void updater.check()
    },
    openLogs: () => void shell.openPath(logsDir),
    quit: () => app.quit()
  }

  // ── 配置变更的副作用
  settings.onChange((s, changed) => {
    broadcast('settings.changed', s)
    const has = (prefix: string): boolean => changed.some((k) => k === prefix || k.startsWith(`${prefix}.`))
    if (has('general.theme')) nativeTheme.themeSource = s.general.theme
    if (has('general.launchAtLogin') && app.isPackaged) {
      app.setLoginItemSettings({ openAtLogin: s.general.launchAtLogin })
    }
    if (has('advanced.logLevel')) logger.setLevel(s.advanced.logLevel)
    if (has('update')) updater.refreshSettings()
    if (
      has('bridge') ||
      has('advanced.maxConcurrentTasks') ||
      has('advanced.ffmpegPath') ||
      has('advanced.ffprobePath') ||
      has('advanced.logLevel')
    ) {
      const cfg = serviceConfig()
      void service
        .call('service.configure', cfg)
        .then((r) => log.info(`本地服务配置已更新 bridge=${r.bridgePort ?? '关闭'}`))
        .catch((err) => log.warn('同步本地服务配置失败', err))
    }
  })

  // ───────────────────────── ② ready 之后 ─────────────────────────

  void app.whenReady().then(() => {
    mark('app:ready')
    nativeTheme.themeSource = settings.get().general.theme
    hardenSession()
    installNavigationGuards((url) => {
      void permissions
        .ensure('shell.openExternal', url)
        .then(() => openExternalSafely(url))
        .catch((err) => log.warn(`外链未打开：${errorMessage(err)}`))
    })
    registerAppProtocol(join(__dirname, '../renderer'))
    registerMediaProtocol(mediaAccess)

    registerRpc(
      createRoutes({
        settings,
        permissions,
        guard,
        media,
        library,
        service,
        updater,
        watchers,
        apps,
        cacheDir,
        onRendererReady: (wc: WebContents) => {
          rendererReady = true
          mark('renderer:ready')
          // 生产环境无法打开 DevTools，把启动耗时写进日志便于线上排查
          log.info(
            `页面就绪，启动耗时：${getMarks()
              .map((m) => `${m.name}=${m.t}ms`)
              .join(' ')}`
          )
          sendTo(wc, 'service.status', service.getStatus())
          sendTo(wc, 'updater.status', updater.getStatus())
          for (const fn of pending.splice(0)) fn()
        },
        relaunch,
        installUpdate: () => void updater.install(shutdown)
      })
    )
    buildAppMenu(actions)

    // 本地服务与窗口并行启动
    service.start()
    const win = windows.createMain()
    monitor.watchWindow(win)
    service.attachRenderer(win.webContents)

    win.once('ready-to-show', () => {
      // 非关键能力延后初始化
      setTimeout(() => {
        try {
          tray = createTray(actions)
        } catch (err) {
          log.warn('托盘创建失败', err)
        }
        updater.scheduleStartupCheck()
        startResourceSampling()
      }, 1500)
    })

    handleArgv(process.argv)
  })

  app.on('activate', () => {
    // macOS：点击 Dock 图标且没有窗口时重新创建
    if (!windows.main) {
      const win = windows.createMain()
      monitor.watchWindow(win)
      service.attachRenderer(win.webContents)
    } else windows.showMain()
  })

  app.on('window-all-closed', () => {
    if (!isMac) app.quit()
  })
}

/** 周期采样各进程内存/CPU 写入日志，异常增长时告警（便于排查内存泄漏） */
function startResourceSampling(): void {
  const sample = (): void => {
    const metrics = app.getAppMetrics()
    const totalMB = metrics.reduce((sum, m) => sum + m.memory.workingSetSize / 1024, 0)
    const browser = metrics.find((m) => m.type === 'Browser')
    log.debug(
      `资源采样 total=${totalMB.toFixed(0)}MB processes=${metrics.length} main=${((browser?.memory.workingSetSize ?? 0) / 1024).toFixed(0)}MB`
    )
    if (totalMB > 2048) log.warn(`内存占用较高：${totalMB.toFixed(0)}MB`)
  }
  sample()
  setInterval(sample, 60_000).unref()
}
