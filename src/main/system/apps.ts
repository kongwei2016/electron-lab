/**
 * 已安装应用程序的扫描、图标与启动（跨平台）：
 *  - macOS：/Applications、/System/Applications、~/Applications 下的 .app 包
 *  - Windows：开始菜单（全局 + 当前用户）中的 .lnk 快捷方式，解析 target 并过滤卸载程序
 *  - Linux：/usr/share/applications 与 ~/.local/share/applications 下的 .desktop
 * 启动时只允许启动扫描结果中的条目，防止渲染进程借此执行任意程序。
 */
import { app, shell } from 'electron'
import { spawn } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { AppError } from '@shared/errors'
import type { InstalledApp } from '@shared/types'
import { isMac, isWin } from '../env'
import { logger } from '../logger'
import { macAppIcon } from './mac-icon'

const log = logger.scope('apps')
const SKIP_PATTERN = /uninstall|卸载|readme|help|帮助|license|website|官网/i

async function safeReaddir(dir: string): Promise<string[]> {
  return readdir(dir).catch(() => [] as string[])
}

async function scanMac(): Promise<InstalledApp[]> {
  const home = app.getPath('home')
  const roots: Array<{ dir: string; source: InstalledApp['source'] }> = [
    { dir: '/Applications', source: 'system' },
    { dir: '/Applications/Utilities', source: 'system' },
    { dir: '/System/Applications', source: 'system' },
    { dir: '/System/Applications/Utilities', source: 'system' },
    { dir: join(home, 'Applications'), source: 'user' }
  ]
  const out: InstalledApp[] = []
  for (const { dir, source } of roots) {
    for (const name of await safeReaddir(dir)) {
      const full = join(dir, name)
      if (name.endsWith('.app')) {
        out.push({ name: name.slice(0, -4), path: full, source })
      } else if (!name.startsWith('.') && dir === '/Applications' && name !== 'Utilities') {
        // 例如 /Applications/Adobe Photoshop 2025/Adobe Photoshop 2025.app
        for (const inner of await safeReaddir(full)) {
          if (inner.endsWith('.app')) out.push({ name: inner.slice(0, -4), path: join(full, inner), source })
        }
      }
    }
  }
  return out
}

async function walkLnk(dir: string, depth: number, acc: string[]): Promise<void> {
  if (depth > 3) return
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const e of entries) {
    const full = join(dir, e.name)
    if (e.isDirectory()) await walkLnk(full, depth + 1, acc)
    else if (e.name.toLowerCase().endsWith('.lnk')) acc.push(full)
  }
}

async function scanWindows(): Promise<InstalledApp[]> {
  const programData = process.env.ProgramData ?? 'C:\\ProgramData'
  const roaming = process.env.APPDATA ?? join(app.getPath('home'), 'AppData', 'Roaming')
  const roots = [
    join(programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    join(roaming, 'Microsoft', 'Windows', 'Start Menu', 'Programs')
  ]
  const links: string[] = []
  for (const r of roots) await walkLnk(r, 0, links)
  const seen = new Set<string>()
  const out: InstalledApp[] = []
  for (const lnk of links) {
    const name = basename(lnk, extname(lnk))
    if (SKIP_PATTERN.test(name)) continue
    let target: string
    try {
      target = shell.readShortcutLink(lnk).target
    } catch {
      continue
    }
    if (!target.toLowerCase().endsWith('.exe') || SKIP_PATTERN.test(basename(target))) continue
    const key = target.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ name, path: lnk, target, source: 'start-menu' })
  }
  return out
}

async function scanLinux(): Promise<InstalledApp[]> {
  const dirs = ['/usr/share/applications', join(app.getPath('home'), '.local', 'share', 'applications')]
  const out: InstalledApp[] = []
  for (const dir of dirs) {
    for (const name of await safeReaddir(dir)) {
      if (!name.endsWith('.desktop')) continue
      const file = join(dir, name)
      const text = await readFile(file, 'utf8').catch(() => '')
      if (/^NoDisplay=true/m.test(text)) continue
      const display = /^Name=(.+)$/m.exec(text)?.[1]?.trim()
      if (display) out.push({ name: display, path: file, source: 'desktop-entry' })
    }
  }
  return out
}

export class AppScanner {
  private cache: InstalledApp[] | null = null
  private readonly icons = new Map<string, string | null>()

  async list(refresh = false): Promise<InstalledApp[]> {
    if (this.cache && !refresh) return this.cache
    const t0 = Date.now()
    const apps = isMac ? await scanMac() : isWin ? await scanWindows() : await scanLinux()
    const collator = new Intl.Collator('zh-CN', { sensitivity: 'base', numeric: true })
    this.cache = apps.sort((a, b) => collator.compare(a.name, b.name))
    log.info(`扫描到 ${apps.length} 个应用，用时 ${Date.now() - t0}ms`)
    return this.cache
  }

  async icon(path: string): Promise<string | null> {
    if (this.icons.has(path)) return this.icons.get(path) ?? null
    const entry = this.assertKnown(path)
    let dataUrl: string | null
    try {
      if (isMac) {
        // 详见 mac-icon.ts：macOS 上 getFileIcon / QuickLook 都拿不到真实应用图标
        dataUrl = await macAppIcon(path)
      } else {
        // Windows 上 getFileIcon 会从 exe 资源中提取图标，优先使用快捷方式解析出的目标程序
        // 注意：size 'large' 在 macOS 上不受支持（实测会导致主进程退出），仅用于 Windows
        const img = await app.getFileIcon(entry.target ?? path, { size: isWin ? 'large' : 'normal' })
        dataUrl = img.isEmpty() ? null : img.toDataURL()
      }
    } catch {
      dataUrl = null
    }
    this.icons.set(path, dataUrl)
    return dataUrl
  }

  async launch(path: string): Promise<void> {
    const entry = this.assertKnown(path)
    log.info(`启动应用 ${entry.name} (${path})`)
    if (!isMac && !isWin) {
      const child = spawn('gio', ['launch', path], { detached: true, stdio: 'ignore' })
      child.on('error', (err) => log.warn('启动失败', err))
      child.unref()
      return
    }
    const err = await shell.openPath(path)
    if (err) throw new AppError('IO_ERROR', `启动失败：${err}`)
  }

  private assertKnown(path: string): InstalledApp {
    const entry = this.cache?.find((a) => a.path === path)
    if (!entry) throw new AppError('INVALID_PARAMS', '只能操作已扫描到的应用程序')
    return entry
  }
}
