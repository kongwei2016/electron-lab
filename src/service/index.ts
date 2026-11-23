/**
 * 本地服务入口（运行在 utilityProcess 中）。
 *
 *   主进程 ──RPC(parentPort)──▶ 本服务：探测、缩略图、波形、导出、代理、配置、健康检查
 *   本服务 ──事件(parentPort)──▶ 主进程：日志、异常、任务状态迁移、本地桥请求
 *   本服务 ──事件(MessagePort)──▶ 渲染进程：任务进度（高频，直连，不经过主进程）
 */
import type { MessagePortMain } from 'electron'
import { AppError, errorMessage } from '@shared/errors'
import { RpcPeer, type RpcTransport } from '@shared/rpc'
import type { ServiceApi, ServiceConfig, ServiceControlMessage, ServiceEventsForMain } from '@shared/service-api'
import type { FfmpegStatus, LogLevel, TaskInfo } from '@shared/types'
import { detectFfmpeg } from './ffmpeg'
import { HttpBridge } from './http-bridge'
import { runExport, runProxy, type JobEnv } from './jobs'
import { cleanupCache, computeWaveform, generateThumbnails } from './media-cache'
import { probe } from './probe'
import { TaskQueue } from './task-queue'

const parentPort = process.parentPort
if (!parentPort) {
  console.error('本地服务必须以 utilityProcess 方式启动')
  process.exit(1)
}

const startedAt = Date.now()
const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }
let config: ServiceConfig | null = null
let ffmpeg: FfmpegStatus = { ffmpegPath: null, ffprobePath: null, version: null, hardwareEncoders: [] }
const rendererPorts = new Map<number, MessagePortMain>()

// ── 与主进程的 RPC（控制消息携带 MessagePort，单独处理）
const transport: RpcTransport = {
  post: (msg) => parentPort.postMessage(msg),
  subscribe: (handler) => {
    const listener = (e: Electron.MessageEvent): void => {
      const data = e.data as { t?: string }
      if (data?.t === 'ctl') handleControl(e.data as ServiceControlMessage, e.ports)
      else handler(e.data)
    }
    parentPort.on('message', listener)
    return () => parentPort.off('message', listener)
  }
}
const rpc = new RpcPeer<ServiceApi, Record<string, never>, ServiceEventsForMain, Record<string, never>>(transport, {
  name: 'service'
})

function log(level: LogLevel, scope: string, message: string, meta?: unknown): void {
  if (LEVELS[level] < LEVELS[config?.logLevel ?? 'info']) return
  rpc.emit('log', { level, scope, message, meta, time: Date.now() })
}

function emitToRenderers(task: TaskInfo): void {
  const msg = { t: 'evt', event: 'task.update', payload: task }
  for (const [id, port] of rendererPorts) {
    try {
      port.postMessage(msg)
    } catch {
      rendererPorts.delete(id)
    }
  }
}

function handleControl(msg: ServiceControlMessage, ports: MessagePortMain[]): void {
  if (msg.op === 'attach-renderer') {
    const port = ports[0]
    if (!port) return
    rendererPorts.get(msg.webContentsId)?.close()
    rendererPorts.set(msg.webContentsId, port)
    port.on('close', () => {
      if (rendererPorts.get(msg.webContentsId) === port) rendererPorts.delete(msg.webContentsId)
    })
    port.start()
    // 新连接（页面刷新 / 服务重启）先同步一次当前任务快照
    for (const t of queue.list()) port.postMessage({ t: 'evt', event: 'task.update', payload: t })
    log('debug', 'port', `窗口 ${msg.webContentsId} 已连接`)
  } else if (msg.op === 'detach-renderer') {
    rendererPorts.get(msg.webContentsId)?.close()
    rendererPorts.delete(msg.webContentsId)
  }
}

const queue = new TaskQueue(2, (task, important) => {
  emitToRenderers(task)
  if (important) {
    rpc.emit('task.update', task)
    log(
      task.status === 'failed' ? 'warn' : 'info',
      'task',
      `${task.title} -> ${task.status}${task.error ? `：${task.error}` : ''}`
    )
  }
})

const bridge = new HttpBridge(
  (paths, origin) => rpc.emit('bridge.open', { paths, origin }),
  (level, msg) => log(level, 'bridge', msg)
)

function requireConfig(): ServiceConfig {
  if (!config) throw new AppError('SERVICE_UNAVAILABLE', '本地服务尚未初始化')
  return config
}

function jobEnv(): JobEnv {
  const c = requireConfig()
  return {
    ffmpegPath: ffmpeg.ffmpegPath,
    ffprobePath: ffmpeg.ffprobePath,
    tempDir: c.tempDir,
    cacheDir: c.cacheDir,
    hardwareEncoders: ffmpeg.hardwareEncoders,
    log: (level, message) => log(level, 'job', message)
  }
}

function requireFfmpeg(): string {
  if (!ffmpeg.ffmpegPath) throw new AppError('FFMPEG_NOT_FOUND', '未找到 ffmpeg，请在 设置 → 高级 中配置路径')
  return ffmpeg.ffmpegPath
}

async function applyConfig(next: ServiceConfig, prev: ServiceConfig | null): Promise<number | null> {
  config = next
  queue.setConcurrency(next.maxConcurrentTasks)
  if (!prev || prev.ffmpegPath !== next.ffmpegPath || prev.ffprobePath !== next.ffprobePath) {
    ffmpeg = await detectFfmpeg(next.ffmpegPath, next.ffprobePath)
    log(
      ffmpeg.version ? 'info' : 'warn',
      'ffmpeg',
      `ffmpeg=${ffmpeg.ffmpegPath ?? '无'} version=${ffmpeg.version ?? '不可用'} hw=[${ffmpeg.hardwareEncoders.join(',')}]`
    )
  }
  let port: number | null = null
  try {
    port = await bridge.apply(next.bridge)
    rpc.emit('bridge.status', { port })
  } catch (err) {
    rpc.emit('bridge.status', { port: null, error: errorMessage(err) })
  }
  return port
}

rpc.handle('service.init', async (cfg) => {
  const bridgePort = await applyConfig(cfg, null)
  void cleanupCache(cfg.cacheDir).then((n) => n > 0 && log('info', 'cache', `已清理 ${n} 个过期缓存`))
  return { ffmpeg, bridgePort }
})

rpc.handle('service.configure', async (patch) => {
  const prev = requireConfig()
  const next: ServiceConfig = { ...prev, ...patch, bridge: { ...prev.bridge, ...(patch.bridge ?? {}) } }
  const bridgePort = await applyConfig(next, prev)
  return { ffmpeg, bridgePort }
})

rpc.handle('service.health', () => {
  const mem = process.memoryUsage()
  const { running, queued } = queue.stats()
  return {
    pid: process.pid,
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    rssMB: Math.round(mem.rss / 1024 / 1024),
    heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
    runningTasks: running,
    queuedTasks: queued,
    bridgePort: bridge.getPort()
  }
})

rpc.handle('service.shutdown', async () => {
  log('info', 'service', '收到退出指令，取消所有任务')
  queue.cancelAll()
  await bridge.stop()
  setTimeout(() => process.exit(0), 300)
})

rpc.handle('media.probe', (p) => probe(ffmpeg.ffprobePath, p.path))

rpc.handle('media.thumbnails', (p) => generateThumbnails(requireFfmpeg(), requireConfig().cacheDir, p))

rpc.handle('media.waveform', (p) => computeWaveform(requireFfmpeg(), requireConfig().cacheDir, p))

rpc.handle('media.proxy', (p) =>
  queue.add('proxy', `生成预览代理：${p.name}`, (ctx) => runProxy(ctx, jobEnv(), p), { key: p.key })
)

rpc.handle('export.start', (req) => {
  const { title, ...request } = req
  requireFfmpeg()
  return queue.add('export', title, (ctx) => runExport(ctx, jobEnv(), request))
})

rpc.handle('tasks.list', () => queue.list())

rpc.handle('tasks.cancel', (p) => queue.cancel(p.id))

rpc.handle('debug.crash', () => {
  log('warn', 'debug', '【演练】本地服务即将崩溃')
  setTimeout(() => {
    const crash = (process as unknown as { crash?: () => void }).crash
    if (typeof crash === 'function') crash()
    else process.abort()
  }, 50)
})

rpc.handle('debug.throw', () => {
  setTimeout(() => {
    throw new Error('【演练】本地服务未捕获异常')
  }, 0)
})

// ── 进程级异常：上报主进程（不退出，由主进程监控决定后续）
process.on('uncaughtException', (err) => {
  rpc.emit('error', { kind: 'uncaughtException', message: errorMessage(err), stack: err.stack })
})
process.on('unhandledRejection', (reason) => {
  rpc.emit('error', {
    kind: 'unhandledRejection',
    message: errorMessage(reason),
    stack: reason instanceof Error ? reason.stack : undefined
  })
})

rpc.emit('service.ready', { pid: process.pid })
