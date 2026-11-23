/**
 * lab-media:// 协议的访问白名单。
 * 渲染进程只能读取「用户主动导入的媒体文件」以及「应用自己生成的缓存（缩略图/代理）」，
 * 即使页面被注入脚本，也无法借媒体协议读取任意本地文件。
 */
import { isInside } from './path-guard'

export class MediaAccess {
  private readonly files = new Set<string>()
  private readonly roots: string[] = []

  constructor(private readonly platform: NodeJS.Platform = process.platform) {}

  private norm(p: string): string {
    return this.platform === 'win32' || this.platform === 'darwin' ? p.toLowerCase() : p
  }

  allowFile(path: string): void {
    this.files.add(this.norm(path))
  }

  allowRoot(dir: string): void {
    if (!this.roots.includes(dir)) this.roots.push(dir)
  }

  isAllowed(path: string): boolean {
    if (this.files.has(this.norm(path))) return true
    return this.roots.some((r) => isInside(path, r, this.platform))
  }
}
