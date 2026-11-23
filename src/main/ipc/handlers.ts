/**
 * IPC 方法实现：权限检查（PermissionManager）+ 路径检查（PathGuard）+ 业务调用。
 * `satisfies RouteTable` 保证与 @shared/ipc 中的契约一一对应，漏实现或类型不符都会编译失败。
 */
import { app, dialog, shell, type WebContents } from 'electron'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { AppError } from '@shared/errors'
import type { DeepPartial, Settings } from '@shared/settings'
import type { AppInfo, DiagnosticsSnapshot, ProcessMetric } from '@shared/types'
import { logger } from '../logger'
import type { MediaRegistry } from '../media'
import { monitor } from '../monitor'
import { addEpochMarks, getMarks } from '../perf'
import { openExternalSafely } from '../security/hardening'
import type { PathGuard } from '../security/path-guard'
import type { PermissionManager } from '../security/permissions'
import type { ServiceHost } from '../service-host'
import type { SettingsService } from '../settings'
import type { Library } from '../store/library'
import type { AppScanner } from '../system/apps'
import * as fsOps from '../system/fs-ops'
import { getSystemInfo } from '../system/system-info'
import type { FsWatchers } from '../system/watchers'
import type { UpdaterService } from '../updater'
import { sendTo, type RouteTable } from './router'
import {
  errorReportSchema,
  exportRequestSchema,
  fileFilterSchema,
  logEntrySchema,
  pathSchema,
  permissionKeySchema,
  projectSchema
} from './schemas'

const log = logger.scope('ipc')

export interface HandlerDeps {
  settings: SettingsService
  permissions: PermissionManager
  guard: PathGuard
  media: MediaRegistry
  library: Library
  service: ServiceHost
  updater: UpdaterService
  watchers: FsWatchers
  apps: AppScanner
  cacheDir: string
  onRendererReady: (wc: WebContents) => void
  relaunch: () => void
  installUpdate: () => void
}

const MAX_TEXT_BYTES = 2 * 1024 * 1024

export function createRoutes(d: HandlerDeps): RouteTable {
  const readable = (p: string): Promise<string> => d.guard.check(p, 'read')
  const writable = (p: string): Promise<string> => d.guard.check(p, 'write')

  return {
    // ───────────── 应用
    'app.info': {
      handler: (): AppInfo => ({
        name: app.getName(),
        version: app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        isPackaged: app.isPackaged,
        locale: app.getLocale(),
        versions: {
          electron: process.versions.electron,
          chrome: process.versions.chrome,
          node: process.versions.node,
          v8: process.versions.v8
        },
        paths: {
          userData: app.getPath('userData'),
          logs: app.getPath('logs'),
          cache: d.cacheDir,
          crashDumps: app.getPath('crashDumps'),
          home: app.getPath('home'),
          videos: app.getPath('videos')
        },
        ffmpeg: d.service.getFfmpegStatus()
      })
    },
    'app.rendererReady': {
      schema: z.object({ marks: z.array(z.object({ name: z.string().max(64), t: z.number() })).max(50) }),
      handler: (p, ctx) => {
        addEpochMarks(p.marks)
        d.onRendererReady(ctx.sender)
      }
    },
    'app.relaunch': { handler: () => d.relaunch() },

    // ───────────── 对话框
    'dialog.openFiles': {
      schema: z.object({
        title: z.string().max(200).optional(),
        filters: z.array(fileFilterSchema).max(20).optional(),
        multi: z.boolean().optional(),
        directory: z.boolean().optional(),
        defaultPath: pathSchema.optional()
      }),
      handler: async (p, ctx) => {
        const props: Array<'openFile' | 'openDirectory' | 'multiSelections' | 'createDirectory'> = [
          p.directory ? 'openDirectory' : 'openFile'
        ]
        if (p.multi) props.push('multiSelections')
        if (p.directory) props.push('createDirectory')
        const opts = { title: p.title, defaultPath: p.defaultPath, filters: p.filters, properties: props }
        const res = ctx.window ? await dialog.showOpenDialog(ctx.window, opts) : await dialog.showOpenDialog(opts)
        return res.canceled ? [] : res.filePaths
      }
    },
    'dialog.saveFile': {
      schema: z.object({
        title: z.string().max(200).optional(),
        defaultPath: pathSchema.optional(),
        filters: z.array(fileFilterSchema).max(20).optional()
      }),
      handler: async (p, ctx) => {
        const res = ctx.window ? await dialog.showSaveDialog(ctx.window, p) : await dialog.showSaveDialog(p)
        if (res.canceled || !res.filePath) return null
        // 用户亲自选择的输出路径作为「能力令牌」，导出时无需再次授权
        d.media.grantOutput(res.filePath)
        return res.filePath
      }
    },

    // ───────────── 文件与目录
    'fs.roots': { handler: () => fsOps.quickAccess() },
    'fs.list': {
      schema: z.object({ path: pathSchema, showHidden: z.boolean().optional() }),
      handler: async (p) => {
        await d.permissions.ensure('fs.read')
        return fsOps.listDir(await readable(p.path), p.showHidden ?? false)
      }
    },
    'fs.stat': {
      schema: z.object({ path: pathSchema }),
      handler: async (p) => {
        await d.permissions.ensure('fs.read')
        return fsOps.statEntry(await readable(p.path))
      }
    },
    'fs.readText': {
      schema: z.object({ path: pathSchema, maxBytes: z.number().int().positive().max(MAX_TEXT_BYTES).optional() }),
      handler: async (p) => {
        await d.permissions.ensure('fs.read')
        return fsOps.readText(await readable(p.path), p.maxBytes ?? 256 * 1024)
      }
    },
    'fs.writeText': {
      schema: z.object({ path: pathSchema, content: z.string().max(MAX_TEXT_BYTES) }),
      handler: async (p) => {
        const target = await writable(p.path)
        await d.permissions.ensure('fs.write', `写入文件：${target}`)
        await fsOps.writeText(target, p.content)
      }
    },
    'fs.mkdir': {
      schema: z.object({ path: pathSchema }),
      handler: async (p) => {
        const target = await writable(p.path)
        await d.permissions.ensure('fs.write', `新建文件夹：${target}`)
        await fsOps.makeDir(target)
      }
    },
    'fs.rename': {
      schema: z.object({ from: pathSchema, to: pathSchema }),
      handler: async (p) => {
        const from = await writable(p.from)
        const to = await writable(p.to)
        await d.permissions.ensure('fs.write', `重命名：${from}\n→ ${to}`)
        await fsOps.moveEntry(from, to)
      }
    },
    'fs.copy': {
      schema: z.object({ from: pathSchema, to: pathSchema }),
      handler: async (p) => {
        const from = await readable(p.from)
        const to = await writable(p.to)
        await d.permissions.ensure('fs.write', `复制：${from}\n→ ${to}`)
        await fsOps.copyEntry(from, to)
      }
    },
    'fs.trash': {
      schema: z.object({ path: pathSchema }),
      handler: async (p) => {
        const target = await writable(p.path)
        await d.permissions.ensure('fs.delete', `移到废纸篓：${target}`)
        await fsOps.trash(target)
      }
    },
    'fs.watch': {
      schema: z.object({ path: pathSchema }),
      handler: async (p, ctx) => {
        await d.permissions.ensure('fs.read')
        const target = await readable(p.path)
        const watchId = d.watchers.watch(target, ctx.sender, (e) => sendTo(ctx.sender, 'fs.changed', e))
        return { watchId }
      }
    },
    'fs.unwatch': {
      schema: z.object({ watchId: z.string().max(64) }),
      handler: (p) => d.watchers.unwatch(p.watchId)
    },

    // ───────────── Shell
    'shell.openPath': {
      schema: z.object({ path: pathSchema }),
      handler: async (p) => {
        const target = await readable(p.path)
        await d.permissions.ensure('shell.openPath', `打开：${target}`)
        const err = await shell.openPath(target)
        if (err) throw new AppError('IO_ERROR', err)
      }
    },
    'shell.showInFolder': {
      schema: z.object({ path: pathSchema }),
      handler: async (p) => shell.showItemInFolder(await readable(p.path))
    },
    'shell.openExternal': {
      schema: z.object({ url: z.url({ protocol: /^https?$/ }) }),
      handler: async (p) => {
        await d.permissions.ensure('shell.openExternal', p.url)
        await openExternalSafely(p.url)
      }
    },

    // ───────────── 系统与应用
    'system.info': {
      handler: async () => {
        await d.permissions.ensure('system.info')
        return getSystemInfo()
      }
    },
    'apps.list': {
      schema: z.object({ refresh: z.boolean().optional() }),
      handler: async (p) => {
        await d.permissions.ensure('system.info')
        return d.apps.list(p.refresh)
      }
    },
    'apps.icon': {
      schema: z.object({ path: pathSchema }),
      handler: (p) => d.apps.icon(p.path)
    },
    'apps.launch': {
      schema: z.object({ path: pathSchema }),
      handler: async (p) => {
        await d.permissions.ensure('app.launch', `启动：${p.path}`)
        await d.apps.launch(p.path)
      }
    },

    // ───────────── 配置
    'settings.get': { handler: () => d.settings.get() },
    'settings.update': {
      schema: z.record(z.string(), z.unknown()),
      handler: (p) => {
        const { settings, restartRequired } = d.settings.update(p as DeepPartial<Settings>)
        return { settings, restartRequired }
      }
    },
    'settings.reset': { handler: () => d.settings.reset() },

    // ───────────── 权限
    'permissions.list': { handler: () => d.permissions.list() },
    'permissions.set': {
      schema: z.object({ key: permissionKeySchema, state: z.enum(['granted', 'denied', 'prompt']) }),
      handler: (p) => {
        d.permissions.set(p.key, p.state)
        return d.permissions.list()
      }
    },
    'permissions.reset': {
      handler: () => {
        d.permissions.reset()
        return d.permissions.list()
      }
    },

    // ───────────── 媒体
    'media.import': {
      schema: z.object({ paths: z.array(pathSchema).min(1).max(50) }),
      handler: (p) => d.media.import(p.paths)
    },
    'media.thumbnails': {
      schema: z.object({
        key: z.string().max(64),
        count: z.number().int().min(1).max(120),
        height: z.number().int().min(24).max(360)
      }),
      handler: (p) => d.media.thumbnails(p.key, p.count, p.height)
    },
    'media.waveform': {
      schema: z.object({ key: z.string().max(64), buckets: z.number().int().min(10).max(20000) }),
      handler: (p) => d.media.waveform(p.key, p.buckets)
    },
    'media.createProxy': {
      schema: z.object({ key: z.string().max(64) }),
      handler: (p) => d.media.createProxy(p.key)
    },
    'export.start': {
      schema: exportRequestSchema,
      handler: (p) => d.media.startExport(p)
    },
    'tasks.list': { handler: () => d.service.call('tasks.list', undefined) },
    'tasks.cancel': {
      schema: z.object({ id: z.string().max(64) }),
      handler: (p) => d.service.call('tasks.cancel', { id: p.id })
    },

    // ───────────── 本地数据
    'projects.list': { handler: () => d.library.listProjects() },
    'projects.get': {
      schema: z.object({ id: z.string().max(128) }),
      handler: (p) => d.library.getProject(p.id)
    },
    'projects.save': { schema: projectSchema, handler: (p) => d.library.saveProject(p) },
    'projects.delete': {
      schema: z.object({ id: z.string().max(128) }),
      handler: (p) => d.library.deleteProject(p.id)
    },
    'projects.last': { handler: () => d.library.lastProject() },
    'recent.list': { handler: () => d.library.listRecent() },
    'recent.clear': { handler: () => d.library.clearRecent() },

    // ───────────── 更新
    'updater.status': { handler: () => d.updater.getStatus() },
    'updater.check': { handler: () => d.updater.check() },
    'updater.download': { handler: () => d.updater.download() },
    'updater.install': { handler: () => d.installUpdate() },

    // ───────────── 诊断
    'diag.snapshot': {
      handler: async (): Promise<DiagnosticsSnapshot> => {
        const status = d.service.getStatus()
        const health =
          status.state === 'ready'
            ? await d.service.call('service.health', undefined, { timeoutMs: 2000 }).catch(() => undefined)
            : undefined
        const metrics: ProcessMetric[] = app.getAppMetrics().map((m) => ({
          pid: m.pid,
          type: m.type,
          name: m.serviceName ?? m.name,
          cpuPercent: Math.round(m.cpu.percentCPUUsage * 10) / 10,
          memoryMB: Math.round((m.memory.workingSetSize / 1024) * 10) / 10
        }))
        return {
          startup: getMarks(),
          metrics,
          service: { ...status, health },
          gpuFeatures: app.getGPUFeatureStatus() as unknown as Record<string, string>,
          uptimeSec: Math.round(process.uptime())
        }
      }
    },
    'diag.errors': { handler: () => monitor.list() },
    'diag.clearErrors': { handler: () => monitor.clear() },
    'diag.logs': {
      schema: z.object({ lines: z.number().int().min(1).max(2000) }),
      handler: (p) => logger.tail(p.lines)
    },
    'diag.openLogsFolder': {
      handler: async () => {
        await shell.openPath(app.getPath('logs'))
      }
    },
    'diag.exportReport': {
      handler: async (_p, ctx) => {
        const defaultPath = join(app.getPath('desktop'), `electronlab-diagnostics-${Date.now()}.json`)
        const opts = { title: '导出诊断报告', defaultPath, filters: [{ name: 'JSON', extensions: ['json'] }] }
        const res = ctx.window ? await dialog.showSaveDialog(ctx.window, opts) : await dialog.showSaveDialog(opts)
        if (res.canceled || !res.filePath) return null
        const report = {
          generatedAt: new Date().toISOString(),
          app: {
            version: app.getVersion(),
            platform: process.platform,
            arch: process.arch,
            versions: process.versions
          },
          startup: getMarks(),
          metrics: app.getAppMetrics(),
          service: d.service.getStatus(),
          errors: monitor.list().slice(0, 50),
          settings: d.settings.get(),
          logs: (await logger.tail(500)).lines
        }
        await writeFile(res.filePath, JSON.stringify(report, null, 2), 'utf8')
        return res.filePath
      }
    },
    'diag.simulate': {
      schema: z.object({
        kind: z.enum([
          'main-exception',
          'main-rejection',
          'renderer-crash',
          'renderer-hang',
          'service-crash',
          'service-exception'
        ])
      }),
      handler: async (p, ctx) => {
        log.warn(`触发异常演练：${p.kind}`)
        switch (p.kind) {
          case 'main-exception':
            setTimeout(() => {
              throw new Error('【演练】主进程未捕获异常')
            }, 0)
            break
          case 'main-rejection':
            void Promise.reject(new Error('【演练】主进程未处理的 Promise 拒绝'))
            break
          case 'renderer-crash':
            setTimeout(() => ctx.sender.forcefullyCrashRenderer(), 100)
            break
          case 'renderer-hang':
            void ctx.sender.executeJavaScript('(() => { const t = Date.now(); while (Date.now() - t < 8000) {} })()')
            break
          case 'service-crash':
            await d.service.call('debug.crash', undefined, { timeoutMs: 1000 }).catch(() => undefined)
            break
          case 'service-exception':
            await d.service.call('debug.throw', undefined)
            break
        }
      }
    },
    'log.write': {
      schema: z.object({ entries: z.array(logEntrySchema).max(200) }),
      handler: (p) => {
        for (const e of p.entries) logger.write({ ...e, scope: `renderer/${e.scope}`, time: e.time })
      }
    },
    'error.report': {
      schema: errorReportSchema,
      handler: (p) => {
        monitor.report('renderer', p)
      }
    }
  } satisfies RouteTable
}
