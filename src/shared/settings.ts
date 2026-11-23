/**
 * 用户配置：schema（zod）+ 默认值 + 容错修复 + 补丁合并。
 * 渲染进程只允许 `import type { Settings }`，避免把 zod 打进渲染进程包。
 */
import { z } from 'zod'

export const SETTINGS_VERSION = 1

const logLevel = z.enum(['debug', 'info', 'warn', 'error'])
const x264Preset = z.enum(['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow'])

export const settingsSchema = z.object({
  general: z.object({
    theme: z.enum(['system', 'light', 'dark']),
    launchAtLogin: z.boolean(),
    closeToTray: z.boolean(),
    restoreLastProject: z.boolean()
  }),
  editor: z.object({
    /** 为空表示使用系统「影片/视频」目录 */
    exportDir: z.string().max(4096),
    exportMode: z.enum(['fast', 'precise']),
    encoder: z.enum(['libx264', 'hardware']),
    crf: z.number().int().min(14).max(35),
    preset: x264Preset,
    audioBitrate: z.enum(['128k', '192k', '256k', '320k']),
    thumbnailCount: z.number().int().min(8).max(60),
    showWaveform: z.boolean()
  }),
  update: z.object({
    autoCheck: z.boolean(),
    autoDownload: z.boolean(),
    allowPrerelease: z.boolean(),
    /** 为空表示使用打包时写入的 app-update.yml */
    feedUrl: z.union([z.literal(''), z.url({ protocol: /^https?$/ })])
  }),
  security: z.object({
    /** 严格模式：文件操作只允许发生在 allowedRoots 之内 */
    strictPathScope: z.boolean(),
    allowedRoots: z.array(z.string().min(1).max(4096)).max(50)
  }),
  bridge: z.object({
    enabled: z.boolean(),
    port: z.number().int().min(1024).max(65535),
    allowedOrigins: z.array(z.string().min(1).max(256)).max(50)
  }),
  advanced: z.object({
    hardwareAcceleration: z.boolean(),
    ffmpegPath: z.string().max(4096),
    ffprobePath: z.string().max(4096),
    logLevel,
    maxConcurrentTasks: z.number().int().min(1).max(4),
    errorReportUrl: z.union([z.literal(''), z.url({ protocol: /^https?$/ })]),
    crashReportUrl: z.union([z.literal(''), z.url({ protocol: /^https?$/ })])
  })
})

export type Settings = z.infer<typeof settingsSchema>

export const DEFAULT_SETTINGS: Settings = {
  general: { theme: 'system', launchAtLogin: false, closeToTray: false, restoreLastProject: true },
  editor: {
    exportDir: '',
    exportMode: 'precise',
    encoder: 'libx264',
    crf: 20,
    preset: 'veryfast',
    audioBitrate: '192k',
    thumbnailCount: 24,
    showWaveform: true
  },
  update: { autoCheck: true, autoDownload: false, allowPrerelease: false, feedUrl: '' },
  security: { strictPathScope: false, allowedRoots: [] },
  bridge: {
    enabled: true,
    port: 37651,
    allowedOrigins: ['null', 'http://localhost', 'http://127.0.0.1']
  },
  advanced: {
    hardwareAcceleration: true,
    ffmpegPath: '',
    ffprobePath: '',
    logLevel: 'info',
    maxConcurrentTasks: 2,
    errorReportUrl: '',
    crashReportUrl: ''
  }
}

/** 修改后需要重启应用才能生效的配置项 */
export const RESTART_REQUIRED_KEYS = ['advanced.hardwareAcceleration', 'advanced.crashReportUrl'] as const

export type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * 以 base 的结构为准做深合并：只合并 base 中存在的键（丢弃未知键），数组整体替换。
 */
export function mergeKnown<T>(base: T, patch: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(patch)) {
    return (patch === undefined ? base : (patch as T)) as T
  }
  const out: Record<string, unknown> = { ...base }
  for (const key of Object.keys(base)) {
    if (!(key in patch)) continue
    const b = (base as Record<string, unknown>)[key]
    const p = patch[key]
    out[key] = isPlainObject(b) ? mergeKnown(b, p) : p
  }
  return out as T
}

function getAt(obj: unknown, path: PropertyKey[]): unknown {
  let cur: unknown = obj
  for (const k of path) {
    if (!isPlainObject(cur) && !Array.isArray(cur)) return undefined
    cur = (cur as Record<PropertyKey, unknown>)[k as string]
  }
  return cur
}

function setAt(obj: Record<string, unknown>, path: PropertyKey[], value: unknown): void {
  let cur: Record<string, unknown> = obj
  for (let i = 0; i < path.length - 1; i++) {
    const k = path[i] as string
    if (!isPlainObject(cur[k])) cur[k] = {}
    cur = cur[k] as Record<string, unknown>
  }
  cur[path[path.length - 1] as string] = value
}

/**
 * 容错加载：磁盘上的配置可能来自旧版本、被手工改坏或部分缺失。
 * 策略：先按默认结构合并，再把校验失败的字段逐个回退为默认值，而不是整份丢弃。
 */
export function repairSettings(input: unknown): { settings: Settings; repaired: string[] } {
  const merged = mergeKnown(DEFAULT_SETTINGS, isPlainObject(input) ? input : {}) as unknown as Record<string, unknown>
  const repaired: string[] = []
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = settingsSchema.safeParse(merged)
    if (res.success) return { settings: res.data, repaired }
    for (const issue of res.error.issues) {
      // 数组内部元素出错时，整体回退该数组
      const idx = issue.path.findIndex((p) => typeof p === 'number')
      const path = idx >= 0 ? issue.path.slice(0, idx) : issue.path
      if (path.length === 0) continue
      setAt(merged, path, structuredClone(getAt(DEFAULT_SETTINGS, path)))
      repaired.push(path.join('.'))
    }
  }
  return { settings: structuredClone(DEFAULT_SETTINGS), repaired: ['*'] }
}

/** 应用来自 UI 的部分更新；非法值直接抛出（由调用方转换为 INVALID_PARAMS） */
export function applySettingsPatch(current: Settings, patch: DeepPartial<Settings>): Settings {
  const merged = mergeKnown(current, patch)
  return settingsSchema.parse(merged)
}

/** 计算两个配置对象之间发生变化的叶子路径，例如 ['editor.crf', 'general.theme'] */
export function diffSettings(a: Settings, b: Settings): string[] {
  const out: string[] = []
  const walk = (x: unknown, y: unknown, prefix: string): void => {
    if (isPlainObject(x) && isPlainObject(y)) {
      for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
        walk(x[k], y[k], prefix ? `${prefix}.${k}` : k)
      }
      return
    }
    if (JSON.stringify(x) !== JSON.stringify(y)) out.push(prefix)
  }
  walk(a, b, '')
  return out
}
