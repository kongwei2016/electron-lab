/**
 * 媒体网关（主进程侧）：渲染进程的媒体请求先在这里完成鉴权，再转发给本地服务执行。
 *  - 导入：路径校验 -> ffprobe 探测 -> 加入媒体协议白名单 -> 记录最近文件
 *  - 导出：输出路径必须是「用户在保存对话框中选择的路径」或「位于默认导出目录内」，否则需要 fs.write 权限
 *  - 渲染进程只持有媒体 key，真实路径由主进程维护，避免任意路径透传到 ffmpeg
 */
import { app } from 'electron'
import { dirname } from 'node:path'
import { AppError } from '@shared/errors'
import type { ExportRequest, MediaInfo, TaskInfo, ThumbnailSet } from '@shared/types'
import { logger } from './logger'
import type { PathGuard } from './security/path-guard'
import { isInside } from './security/path-guard'
import type { MediaAccess } from './security/media-access'
import type { PermissionManager } from './security/permissions'
import type { ServiceHost } from './service-host'
import type { Library } from './store/library'

const log = logger.scope('media')

export class MediaRegistry {
  private readonly sources = new Map<string, MediaInfo>()
  /** 用户通过保存对话框选择过的输出路径（能力令牌） */
  private readonly grantedOutputs = new Set<string>()

  constructor(
    private readonly deps: {
      service: ServiceHost
      guard: PathGuard
      access: MediaAccess
      permissions: PermissionManager
      library: Library
      exportDir: () => string
    }
  ) {}

  grantOutput(path: string): void {
    this.grantedOutputs.add(path)
  }

  async import(paths: string[], opts: { external?: boolean } = {}): Promise<MediaInfo[]> {
    const out: MediaInfo[] = []
    for (const p of paths) {
      const resolved = await this.deps.guard.check(p, 'read', { external: opts.external })
      const info = await this.deps.service.call('media.probe', { path: resolved }, { timeoutMs: 30_000 })
      if (!info.video) throw new AppError('UNSUPPORTED', `未找到视频轨道：${info.name}`)
      this.sources.set(info.key, info)
      this.deps.access.allowFile(resolved)
      this.deps.library.addRecent(resolved)
      log.info(`导入媒体 ${info.name} ${info.video.width}x${info.video.height} ${info.duration.toFixed(2)}s`)
      out.push(info)
    }
    return out
  }

  get(key: string): MediaInfo {
    const info = this.sources.get(key)
    if (!info) throw new AppError('NOT_FOUND', '媒体未导入或已失效，请重新导入')
    return info
  }

  thumbnails(key: string, count: number, height: number): Promise<ThumbnailSet> {
    const info = this.get(key)
    return this.deps.service.call(
      'media.thumbnails',
      { path: info.path, key, duration: info.duration, count, height },
      { timeoutMs: 180_000 }
    )
  }

  waveform(key: string, buckets: number): Promise<number[]> {
    const info = this.get(key)
    if (!info.audio) return Promise.resolve([])
    return this.deps.service.call(
      'media.waveform',
      { path: info.path, key, duration: info.duration, buckets },
      { timeoutMs: 180_000 }
    )
  }

  createProxy(key: string): Promise<TaskInfo> {
    const info = this.get(key)
    return this.deps.service.call('media.proxy', { path: info.path, key, duration: info.duration, name: info.name })
  }

  async startExport(req: ExportRequest): Promise<TaskInfo> {
    const known = new Set([...this.sources.values()].map((s) => s.path))
    for (const seg of req.segments) {
      if (!known.has(seg.path)) throw new AppError('INVALID_PARAMS', '导出片段引用了未导入的媒体')
      if (seg.end - seg.start < 0.05) throw new AppError('INVALID_PARAMS', '片段时长过短')
    }
    const output = await this.deps.guard.check(req.outputPath, 'write')
    if (known.has(output)) throw new AppError('INVALID_PARAMS', '输出文件不能覆盖源视频')
    const granted =
      this.grantedOutputs.has(req.outputPath) ||
      this.grantedOutputs.has(output) ||
      isInside(dirname(output), this.deps.exportDir())
    if (!granted) await this.deps.permissions.ensure('fs.write', `导出视频到：${output}`)

    const name = output.split(/[\\/]/).pop() ?? output
    const task = await this.deps.service.call('export.start', {
      ...req,
      outputPath: output,
      title: `导出 ${name}（${req.segments.length} 个片段）`
    })
    log.info(`创建导出任务 ${task.id} mode=${req.mode} segments=${req.segments.length} -> ${output}`)
    return task
  }

  defaultExportDir(): string {
    return this.deps.exportDir() || app.getPath('videos')
  }
}
