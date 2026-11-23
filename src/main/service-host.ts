/**
 * 本地服务宿主（Supervisor）：
 *  - 以 utilityProcess 启动本地服务（独立 Node 进程，重计算不阻塞主进程 / UI）
 *  - 主进程 <-> 服务：RpcPeer over utilityProcess.postMessage / process.parentPort
 *  - 服务 <-> 渲染进程：为每个窗口创建 MessageChannelMain，端口分别交给服务和页面，
 *    导出进度等高频事件直达渲染进程，不占用主进程事件循环
 *  - 崩溃自愈：指数退避重启（1 分钟内超过 5 次则熔断），重启后自动为所有窗口重建直连通道
 */
import { MessageChannelMain, utilityProcess, type UtilityProcess, type WebContents } from 'electron'
import servicePath from '../service/index?modulePath'
import { IPC_SERVICE_PORT_CHANNEL } from '@shared/constants'
import { AppError, errorMessage } from '@shared/errors'
import { RpcPeer, type RpcTransport } from '@shared/rpc'
import type { ServiceApi, ServiceConfig, ServiceControlMessage, ServiceEventsForMain } from '@shared/service-api'
import type { FfmpegStatus, ServiceStatus } from '@shared/types'
import { logger } from './logger'
import { mark } from './perf'

const log = logger.scope('service-host')

type ServiceRpc = RpcPeer<Record<string, never>, ServiceApi, Record<string, never>, ServiceEventsForMain>

export interface ServiceHostHooks {
  getConfig: () => ServiceConfig
  onStatus: (status: ServiceStatus) => void
  onEvent: <K extends keyof ServiceEventsForMain>(event: K, payload: ServiceEventsForMain[K]) => void
}

export class ServiceHost {
  private child: UtilityProcess | null = null
  private rpc: ServiceRpc | null = null
  private status: ServiceStatus = { state: 'stopped', pid: null, restarts: 0, bridgePort: null }
  private ffmpeg: FfmpegStatus = { ffmpegPath: null, ffprobePath: null, version: null, hardwareEncoders: [] }
  private readonly waiters = new Set<{ resolve: () => void; reject: (e: unknown) => void }>()
  private readonly renderers = new Map<number, WebContents>()
  private crashTimes: number[] = []
  private stopping = false
  private restartTimer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly hooks: ServiceHostHooks) {}

  getStatus(): ServiceStatus {
    return { ...this.status }
  }

  getFfmpegStatus(): FfmpegStatus {
    return this.ffmpeg
  }

  start(): void {
    this.stopping = false
    this.setStatus({ state: this.status.restarts > 0 ? 'restarting' : 'starting' })
    const child = utilityProcess.fork(servicePath, [], {
      serviceName: 'ElectronLab Media Service',
      stdio: 'pipe'
    })
    this.child = child

    // stdio 为 pipe 时必须消费输出，否则缓冲区写满会阻塞子进程
    child.stdout?.on('data', (d: Buffer) => log.debug(`[stdout] ${d.toString().trimEnd()}`))
    child.stderr?.on('data', (d: Buffer) => log.warn(`[stderr] ${d.toString().trimEnd()}`))

    const transport: RpcTransport = {
      post: (msg) => child.postMessage(msg),
      subscribe: (handler) => {
        child.on('message', handler)
        return () => child.off('message', handler)
      }
    }
    const rpc: ServiceRpc = new RpcPeer<Record<string, never>, ServiceApi, Record<string, never>, ServiceEventsForMain>(
      transport,
      { name: 'main->service' }
    )
    this.rpc = rpc
    const forward = <K extends keyof ServiceEventsForMain>(event: K): void => {
      rpc.on(event, (payload) => this.hooks.onEvent(event, payload))
    }
    forward('task.update')
    forward('log')
    forward('error')
    forward('bridge.open')
    forward('bridge.status')

    child.once('spawn', () => {
      log.info(`本地服务进程已启动 pid=${child.pid}`)
      void this.initialize(child, rpc)
    })
    child.once('exit', (code) => this.handleExit(child, code))
    child.on('error', (type, location, report) => {
      log.error(`本地服务致命错误 ${type} @ ${location}`, report.slice(0, 2000))
    })
  }

  private async initialize(child: UtilityProcess, rpc: ServiceRpc): Promise<void> {
    try {
      const res = await rpc.call('service.init', this.hooks.getConfig(), { timeoutMs: 20_000 })
      if (this.child !== child) return
      this.ffmpeg = res.ffmpeg
      this.setStatus({ state: 'ready', pid: child.pid ?? null, bridgePort: res.bridgePort, lastError: undefined })
      mark('service:ready')
      log.info(`本地服务就绪 ffmpeg=${res.ffmpeg.version ?? '未找到'} bridge=${res.bridgePort ?? '关闭'}`)
      for (const w of this.waiters) w.resolve()
      this.waiters.clear()
      for (const wc of this.renderers.values()) this.connectRenderer(wc)
    } catch (err) {
      log.error('本地服务初始化失败', err)
      this.setStatus({ lastError: errorMessage(err) })
      child.kill()
    }
  }

  private handleExit(child: UtilityProcess, code: number): void {
    if (this.child !== child) return
    this.rpc?.dispose('本地服务已退出')
    this.rpc = null
    this.child = null
    if (this.stopping) {
      this.setStatus({ state: 'stopped', pid: null, bridgePort: null })
      return
    }
    const now = Date.now()
    this.crashTimes = this.crashTimes.filter((t) => now - t < 60_000)
    this.crashTimes.push(now)
    const lastError = `本地服务异常退出（code=${code}）`
    log.error(lastError)
    if (this.crashTimes.length > 5) {
      this.setStatus({ state: 'crashed', pid: null, lastError: `${lastError}，1 分钟内崩溃过多，已停止自动重启` })
      for (const w of this.waiters) w.reject(new AppError('SERVICE_UNAVAILABLE', '本地服务不可用'))
      this.waiters.clear()
      return
    }
    const delay = Math.min(10_000, 500 * 2 ** (this.crashTimes.length - 1))
    this.setStatus({ state: 'restarting', pid: null, restarts: this.status.restarts + 1, lastError })
    log.warn(`${delay}ms 后重启本地服务`)
    this.restartTimer = setTimeout(() => this.start(), delay)
  }

  /** 手动重启（熔断后由用户触发） */
  restart(): void {
    this.crashTimes = []
    if (this.restartTimer) clearTimeout(this.restartTimer)
    if (this.child) this.child.kill()
    else this.start()
  }

  whenReady(timeoutMs = 15_000): Promise<void> {
    if (this.status.state === 'ready' && this.rpc) return Promise.resolve()
    if (this.status.state === 'crashed') {
      return Promise.reject(new AppError('SERVICE_UNAVAILABLE', this.status.lastError ?? '本地服务不可用'))
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(timer)
          resolve()
        },
        reject: (e: unknown) => {
          clearTimeout(timer)
          reject(e)
        }
      }
      const timer = setTimeout(() => {
        this.waiters.delete(waiter)
        reject(new AppError('SERVICE_UNAVAILABLE', '等待本地服务就绪超时'))
      }, timeoutMs)
      this.waiters.add(waiter)
    })
  }

  async call<K extends keyof ServiceApi & string>(
    method: K,
    params: Parameters<ServiceApi[K]>[0],
    opts: { timeoutMs?: number } = {}
  ): Promise<Awaited<ReturnType<ServiceApi[K]>>> {
    await this.whenReady()
    if (!this.rpc) throw new AppError('SERVICE_UNAVAILABLE', '本地服务不可用')
    return this.rpc.call(method, params, opts)
  }

  /** 登记窗口：每次页面加载完成（含刷新、崩溃恢复）都会重建直连端口 */
  attachRenderer(wc: WebContents): void {
    if (this.renderers.has(wc.id)) return
    const id = wc.id
    this.renderers.set(id, wc)
    wc.on('did-finish-load', () => this.connectRenderer(wc))
    wc.once('destroyed', () => {
      this.renderers.delete(id)
      this.postControl({ t: 'ctl', op: 'detach-renderer', webContentsId: id })
    })
  }

  private connectRenderer(wc: WebContents): void {
    if (!this.child || this.status.state !== 'ready' || wc.isDestroyed()) return
    const { port1, port2 } = new MessageChannelMain()
    this.child.postMessage({ t: 'ctl', op: 'attach-renderer', webContentsId: wc.id } satisfies ServiceControlMessage, [
      port1
    ])
    wc.postMessage(IPC_SERVICE_PORT_CHANNEL, null, [port2])
    log.debug(`已为窗口 ${wc.id} 建立服务直连通道`)
  }

  private postControl(msg: ServiceControlMessage): void {
    try {
      this.child?.postMessage(msg)
    } catch {
      // 进程已退出
    }
  }

  async stop(): Promise<void> {
    this.stopping = true
    if (this.restartTimer) clearTimeout(this.restartTimer)
    const child = this.child
    if (!child) return
    try {
      await this.rpc?.call('service.shutdown', undefined, { timeoutMs: 3000 })
    } catch {
      // 忽略：下面会强制结束
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill()
        resolve()
      }, 2000)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  private setStatus(patch: Partial<ServiceStatus>): void {
    this.status = { ...this.status, ...patch }
    this.hooks.onStatus(this.getStatus())
  }
}
