/**
 * 路径访问控制（不依赖 electron，可单元测试）：
 *  1. 规范化：必须为绝对路径、禁止 NUL 字符，解析符号链接（防止借软链逃逸到敏感目录）
 *  2. 敏感目录黑名单：密钥/凭据目录禁止读写（~/.ssh、Keychains、Windows Credentials ...）
 *  3. 系统目录只读：/System、C:\Windows、Program Files 等禁止写入
 *  4. 应用私有目录只读：userData（配置、权限记录）不允许被渲染进程改写
 *  5. 严格模式（可选）：只允许访问用户配置的根目录
 */
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { AppError } from '@shared/errors'

export type AccessMode = 'read' | 'write'

export interface PathGuardConfig {
  platform: NodeJS.Platform
  home: string
  /** 读写均禁止 */
  sensitive: string[]
  /** 禁止写入 */
  readOnly: string[]
  strict: boolean
  allowedRoots: string[]
}

export interface CheckOptions {
  /** 外部来源（深链接 / 本地 HTTP 桥）传入的路径：禁止网络路径（防止 NTLM 凭据泄露等） */
  external?: boolean
}

function api(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

/** Windows 与 macOS 默认文件系统大小写不敏感 */
function caseInsensitive(platform: NodeJS.Platform): boolean {
  return platform === 'win32' || platform === 'darwin'
}

export function isInside(child: string, parent: string, platform: NodeJS.Platform = process.platform): boolean {
  const P = api(platform)
  const norm = (p: string): string => (caseInsensitive(platform) ? P.resolve(p).toLowerCase() : P.resolve(p))
  const rel = P.relative(norm(parent), norm(child))
  return rel === '' || (!rel.startsWith('..') && !P.isAbsolute(rel))
}

export function isNetworkPath(p: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') return /^(\\\\|\/\/)/.test(p)
  return p.startsWith('//')
}

export function defaultGuardConfig(
  platform: NodeJS.Platform,
  home: string,
  env: Record<string, string | undefined>,
  appDataDir: string
): Pick<PathGuardConfig, 'sensitive' | 'readOnly'> {
  const P = api(platform)
  const h = (...p: string[]): string => P.join(home, ...p)
  const sensitive = [h('.ssh'), h('.gnupg'), h('.aws'), h('.kube'), h('.docker')]
  const readOnly = [appDataDir]
  if (platform === 'darwin') {
    sensitive.push(h('Library', 'Keychains'), h('Library', 'Application Support', 'com.apple.TCC'))
    readOnly.push('/System', '/usr', '/bin', '/sbin', '/etc', '/private/etc', '/Library', '/Applications')
  } else if (platform === 'win32') {
    const appData = env.APPDATA ?? P.join(home, 'AppData', 'Roaming')
    const localAppData = env.LOCALAPPDATA ?? P.join(home, 'AppData', 'Local')
    const systemRoot = env.SystemRoot ?? 'C:\\Windows'
    sensitive.push(
      P.join(appData, 'Microsoft', 'Credentials'),
      P.join(appData, 'Microsoft', 'Protect'),
      P.join(localAppData, 'Microsoft', 'Credentials'),
      P.join(systemRoot, 'System32', 'config')
    )
    readOnly.push(
      systemRoot,
      env.ProgramFiles ?? 'C:\\Program Files',
      env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
      P.join(env.ProgramData ?? 'C:\\ProgramData', 'Microsoft')
    )
  } else {
    readOnly.push('/bin', '/sbin', '/usr', '/etc', '/boot', '/sys', '/proc', '/dev')
  }
  return { sensitive, readOnly }
}

export class PathGuard {
  constructor(private readonly getConfig: () => PathGuardConfig) {}

  /** 校验路径并返回规范化后的绝对路径；不合规抛出 PATH_NOT_ALLOWED / INVALID_PARAMS */
  async check(input: string, mode: AccessMode, opts: CheckOptions = {}): Promise<string> {
    const cfg = this.getConfig()
    const P = api(cfg.platform)
    if (typeof input !== 'string' || input.length === 0 || input.length > 4096 || input.includes('\0')) {
      throw new AppError('INVALID_PARAMS', '路径不合法')
    }
    if (!P.isAbsolute(input)) throw new AppError('INVALID_PARAMS', `必须使用绝对路径：${input}`)
    if (opts.external && isNetworkPath(input, cfg.platform)) {
      throw new AppError('PATH_NOT_ALLOWED', '出于安全考虑，不允许外部来源访问网络路径')
    }
    const resolved = await realpathExisting(P.resolve(input), P)
    this.assertAllowed(resolved, mode, cfg)
    return resolved
  }

  /** 同步规则校验（路径需已规范化），供测试与批量场景使用 */
  assertAllowed(resolved: string, mode: AccessMode, cfg: PathGuardConfig = this.getConfig()): void {
    const inside = (root: string): boolean => isInside(resolved, root, cfg.platform)
    if (cfg.sensitive.some(inside)) {
      throw new AppError('PATH_NOT_ALLOWED', `受保护的敏感目录，禁止访问：${resolved}`)
    }
    if (mode === 'write' && cfg.readOnly.some(inside)) {
      throw new AppError('PATH_NOT_ALLOWED', `系统或应用私有目录，禁止修改：${resolved}`)
    }
    if (cfg.strict && !cfg.allowedRoots.some(inside)) {
      throw new AppError('PATH_NOT_ALLOWED', `已开启严格目录模式，该路径不在允许范围内：${resolved}`)
    }
  }
}

/** 对已存在的最长前缀做 realpath，再拼回不存在的尾部（用于新建文件/重命名目标） */
async function realpathExisting(p: string, P: path.PlatformPath): Promise<string> {
  const tail: string[] = []
  let cur = p
  for (;;) {
    try {
      const real = await realpath(cur)
      return tail.length ? P.join(real, ...tail.reverse()) : real
    } catch {
      const parent = P.dirname(cur)
      if (parent === cur) return p
      tail.push(P.basename(cur))
      cur = parent
    }
  }
}
