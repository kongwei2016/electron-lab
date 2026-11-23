/**
 * macOS 应用图标提取。
 * 实测（Electron 45）：
 *  - app.getFileIcon 在 macOS 上按扩展名取图标，所有 .app 得到同一个通用图标；size:'large' 甚至会导致主进程退出
 *  - nativeImage.createThumbnailFromPath 对 .app 返回 QuickLook 的通用占位图
 *  - nativeImage 无法解码 .icns
 * 因此读取 Info.plist 的 CFBundleIconFile，用系统自带的 sips 把 .icns 转成 PNG。
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const MAX_CONCURRENCY = 4
let active = 0
const queue: Array<() => void> = []

async function limited<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= MAX_CONCURRENCY) await new Promise<void>((r) => queue.push(r))
  active++
  try {
    return await fn()
  } finally {
    active--
    queue.shift()?.()
  }
}

async function iconFileName(appPath: string): Promise<string | null> {
  const plist = join(appPath, 'Contents', 'Info.plist')
  try {
    const text = await readFile(plist, 'utf8')
    if (text.startsWith('<?xml')) {
      return /<key>CFBundleIconFile<\/key>\s*<string>([^<]+)<\/string>/.exec(text)?.[1]?.trim() ?? null
    }
    // 二进制 plist：交给 plutil 解析
    const { stdout } = await run('plutil', ['-extract', 'CFBundleIconFile', 'raw', '-o', '-', plist], { timeout: 3000 })
    return stdout.trim() || null
  } catch {
    return null
  }
}

async function findIcns(appPath: string): Promise<string | null> {
  const resources = join(appPath, 'Contents', 'Resources')
  const name = await iconFileName(appPath)
  const files = await readdir(resources).catch(() => [] as string[])
  if (name) {
    const wanted = name.endsWith('.icns') ? name : `${name}.icns`
    if (files.includes(wanted)) return join(resources, wanted)
  }
  // 兜底：优先 AppIcon.icns，其次任意 .icns
  const icns = files.filter((f) => f.endsWith('.icns'))
  const pick = icns.find((f) => /^appicon/i.test(f)) ?? icns[0]
  return pick ? join(resources, pick) : null
}

/** 返回 PNG data URL；失败返回 null */
export function macAppIcon(appPath: string, size = 64): Promise<string | null> {
  return limited(async () => {
    const icns = await findIcns(appPath)
    if (!icns) return null
    const out = join(tmpdir(), `electronlab-icon-${randomUUID()}.png`)
    try {
      await run('sips', ['-s', 'format', 'png', '-Z', String(size), icns, '--out', out], { timeout: 5000 })
      const png = await readFile(out)
      return `data:image/png;base64,${png.toString('base64')}`
    } catch {
      return null
    } finally {
      await rm(out, { force: true })
    }
  })
}
