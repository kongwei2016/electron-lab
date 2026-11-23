/**
 * 文件 / 目录操作。所有入口路径均已由 PathGuard 校验，这里只负责跨平台细节：
 *  - 隐藏文件判定（Unix 点文件 / Windows 系统文件）
 *  - 跨分区重命名（EXDEV）自动降级为 复制 + 删除
 *  - 文本读取限长 + 二进制检测，避免把大文件 / 二进制塞进 IPC
 */
import { app, shell } from 'electron'
import type { Dirent, Stats } from 'node:fs'
import { access, cp, mkdir, open, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { AppError } from '@shared/errors'
import type { DirEntry, EntryKind, QuickAccessItem } from '@shared/types'
import { isMac, isWin } from '../env'

const WIN_HIDDEN = new Set(['desktop.ini', 'thumbs.db', '$recycle.bin', 'system volume information', 'ntuser.dat'])

function isHidden(name: string): boolean {
  if (name.startsWith('.')) return true
  return isWin && (WIN_HIDDEN.has(name.toLowerCase()) || name.toLowerCase().startsWith('ntuser.'))
}

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

export function toEntry(path: string, name: string, d: Dirent | null, st: Stats | null): DirEntry {
  let kind: EntryKind = 'other'
  if (st?.isDirectory()) kind = 'directory'
  else if (st?.isFile()) kind = 'file'
  else if (d?.isSymbolicLink()) kind = 'symlink'
  else if (d?.isDirectory()) kind = 'directory'
  else if (d?.isFile()) kind = 'file'
  return {
    name,
    path,
    kind,
    size: kind === 'file' ? (st?.size ?? 0) : 0,
    mtimeMs: st?.mtimeMs ?? 0,
    ext: kind === 'file' ? extname(name).slice(1).toLowerCase() : '',
    hidden: isHidden(name)
  }
}

export async function listDir(dir: string, showHidden: boolean): Promise<DirEntry[]> {
  let dirents: Dirent[]
  try {
    dirents = await readdir(dir, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOTDIR') throw new AppError('INVALID_PARAMS', `不是目录：${dir}`)
    throw err
  }
  const visible = showHidden ? dirents : dirents.filter((d) => !isHidden(d.name))
  const entries = await Promise.all(
    visible.map(async (d) => {
      const full = join(dir, d.name)
      // stat 会跟随软链接；失败（断链 / 无权限）时仍返回基础信息
      const st = await stat(full).catch(() => null)
      return toEntry(full, d.name, d, st)
    })
  )
  return entries.sort((a, b) => {
    if ((a.kind === 'directory') !== (b.kind === 'directory')) return a.kind === 'directory' ? -1 : 1
    return collator.compare(a.name, b.name)
  })
}

export async function statEntry(path: string): Promise<DirEntry> {
  const st = await stat(path)
  return toEntry(path, basename(path) || path, null, st)
}

export async function readText(path: string, maxBytes: number): Promise<{ content: string; truncated: boolean }> {
  const fh = await open(path, 'r')
  try {
    const st = await fh.stat()
    if (!st.isFile()) throw new AppError('INVALID_PARAMS', '不是文件')
    const len = Math.min(st.size, maxBytes)
    const buf = Buffer.alloc(len)
    await fh.read(buf, 0, len, 0)
    if (buf.subarray(0, Math.min(len, 8192)).includes(0)) {
      throw new AppError('UNSUPPORTED', '二进制文件不支持文本预览')
    }
    return { content: buf.toString('utf8'), truncated: st.size > maxBytes }
  } finally {
    await fh.close()
  }
}

export async function writeText(path: string, content: string): Promise<void> {
  await writeFile(path, content, 'utf8')
}

export async function makeDir(path: string): Promise<void> {
  await mkdir(path)
}

export async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

export async function moveEntry(from: string, to: string): Promise<void> {
  if (await exists(to)) throw new AppError('ALREADY_EXISTS', `目标已存在：${to}`)
  try {
    await rename(from, to)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
    await cp(from, to, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true })
    await rm(from, { recursive: true, force: true })
  }
}

export async function copyEntry(from: string, to: string): Promise<void> {
  if (await exists(to)) throw new AppError('ALREADY_EXISTS', `目标已存在：${to}`)
  await cp(from, to, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true })
}

export async function trash(path: string): Promise<void> {
  await shell.trashItem(path)
}

/** 带超时的存在性检测（断开的网络映射盘可能卡住数秒） */
async function existsWithin(path: string, ms: number): Promise<boolean> {
  return Promise.race([exists(path), new Promise<boolean>((r) => setTimeout(() => r(false), ms))])
}

export async function quickAccess(): Promise<QuickAccessItem[]> {
  const items: QuickAccessItem[] = [
    { id: 'home', label: '主目录', path: app.getPath('home'), kind: 'home' },
    { id: 'desktop', label: '桌面', path: app.getPath('desktop'), kind: 'desktop' },
    { id: 'documents', label: '文稿', path: app.getPath('documents'), kind: 'documents' },
    { id: 'downloads', label: '下载', path: app.getPath('downloads'), kind: 'downloads' },
    { id: 'videos', label: isMac ? '影片' : '视频', path: app.getPath('videos'), kind: 'videos' }
  ]
  if (isWin) {
    const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('')
    const found = await Promise.all(letters.map((l) => existsWithin(`${l}:\\`, 400)))
    letters.forEach((l, i) => {
      if (found[i]) items.push({ id: `vol-${l}`, label: `本地磁盘 (${l}:)`, path: `${l}:\\`, kind: 'volume' })
    })
  } else if (isMac) {
    const vols = await readdir('/Volumes').catch(() => [] as string[])
    for (const v of vols) {
      if (v.startsWith('.')) continue
      items.push({ id: `vol-${v}`, label: v, path: join('/Volumes', v), kind: 'volume' })
    }
  } else {
    items.push({ id: 'root', label: '根目录', path: '/', kind: 'volume' })
  }
  const checks = await Promise.all(items.map((i) => (i.kind === 'volume' ? true : exists(i.path))))
  return items.filter((_, i) => checks[i])
}
