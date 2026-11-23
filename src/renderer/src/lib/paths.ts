/** 渲染进程的路径工具（沙箱中没有 Node path 模块，按平台分隔符处理） */
import { platform } from './api'

export const SEP = platform === 'win32' ? '\\' : '/'

export function joinPath(dir: string, name: string): string {
  if (!dir) return name
  return /[\\/]$/.test(dir) ? `${dir}${name}` : `${dir}${SEP}${name}`
}

export function baseName(p: string): string {
  const parts = p.split(/[\\/]+/).filter(Boolean)
  return parts[parts.length - 1] ?? p
}

/** 上级目录；已是根目录时返回 null */
export function parentOf(p: string): string | null {
  if (platform === 'win32') {
    if (/^[a-zA-Z]:\\?$/.test(p)) return null
    const trimmed = p.replace(/\\+$/, '')
    const idx = trimmed.lastIndexOf('\\')
    if (idx < 0) return null
    const parent = trimmed.slice(0, idx)
    return /^[a-zA-Z]:$/.test(parent) ? `${parent}\\` : parent
  }
  if (p === '/') return null
  const trimmed = p.replace(/\/+$/, '')
  const idx = trimmed.lastIndexOf('/')
  return idx <= 0 ? '/' : trimmed.slice(0, idx)
}

/** 面包屑：[{ label, path }] */
export function crumbs(p: string): Array<{ label: string; path: string }> {
  const out: Array<{ label: string; path: string }> = []
  let cur: string | null = p
  while (cur) {
    out.unshift({ label: baseName(cur) || cur, path: cur })
    cur = parentOf(cur)
  }
  return out
}

export function extOf(name: string): string {
  const i = name.lastIndexOf('.')
  return i > 0 ? name.slice(i + 1).toLowerCase() : ''
}
