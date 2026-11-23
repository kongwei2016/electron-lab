/**
 * 与传输层无关的轻量 RPC（请求/响应 + 事件），用于：
 *   - 主进程 <-> 本地服务（utilityProcess.postMessage / process.parentPort）
 *   - 本地服务 -> 渲染进程（MessageChannelMain 直连端口，仅事件）
 * 特性：请求超时、错误结构化透传、对端断开时拒绝所有挂起请求。
 */
import { AppError, deserializeError, serializeError, type SerializedError } from './errors'

export type RpcMessage =
  | { t: 'req'; id: number; method: string; params: unknown }
  | { t: 'res'; id: number; ok: true; result: unknown }
  | { t: 'res'; id: number; ok: false; error: SerializedError }
  | { t: 'evt'; event: string; payload: unknown }

export interface RpcTransport {
  post(msg: RpcMessage): void
  /** 订阅原始消息，返回取消订阅函数 */
  subscribe(handler: (msg: unknown) => void): () => void
}

/**
 * 自引用约束：允许直接传入 interface（interface 没有隐式索引签名，不能满足 Record<string, fn>）
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type MethodMap<T> = { [K in keyof T]: (params: any) => unknown }
export type EventMap<T> = { [K in keyof T]: unknown }

export type HandlerMap<M extends MethodMap<M>> = {
  [K in keyof M]?: (params: Parameters<M[K]>[0]) => ReturnType<M[K]> | Promise<Awaited<ReturnType<M[K]>>>
}

export interface RpcPeerOptions<Local extends MethodMap<Local>> {
  name?: string
  handlers?: HandlerMap<Local>
  defaultTimeoutMs?: number
}

interface Pending {
  method: string
  resolve: (v: unknown) => void
  reject: (e: unknown) => void
  timer: ReturnType<typeof setTimeout> | null
}

export function isRpcMessage(raw: unknown): raw is RpcMessage {
  if (typeof raw !== 'object' || raw === null) return false
  const t = (raw as { t?: unknown }).t
  return t === 'req' || t === 'res' || t === 'evt'
}

export class RpcPeer<
  Local extends MethodMap<Local>,
  Remote extends MethodMap<Remote>,
  LocalEvents extends EventMap<LocalEvents> = Record<string, unknown>,
  RemoteEvents extends EventMap<RemoteEvents> = Record<string, unknown>
> {
  readonly name: string
  private seq = 0
  private readonly pending = new Map<number, Pending>()
  private readonly handlers = new Map<string, (params: unknown) => unknown>()
  private readonly listeners = new Map<string, Set<(payload: unknown) => void>>()
  private readonly unsubscribe: () => void
  private readonly defaultTimeoutMs: number
  private disposed = false

  constructor(
    private readonly transport: RpcTransport,
    opts: RpcPeerOptions<Local> = {}
  ) {
    this.name = opts.name ?? 'rpc'
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 30_000
    for (const [method, fn] of Object.entries(opts.handlers ?? {})) {
      if (fn) this.handlers.set(method, fn as (params: unknown) => unknown)
    }
    this.unsubscribe = transport.subscribe((raw) => this.handleMessage(raw))
  }

  get pendingCount(): number {
    return this.pending.size
  }

  handle<K extends keyof Local & string>(method: K, fn: NonNullable<HandlerMap<Local>[K]>): void {
    this.handlers.set(method, fn as (params: unknown) => unknown)
  }

  call<K extends keyof Remote & string>(
    method: K,
    params: Parameters<Remote[K]>[0],
    opts: { timeoutMs?: number } = {}
  ): Promise<Awaited<ReturnType<Remote[K]>>> {
    if (this.disposed) {
      return Promise.reject(new AppError('SERVICE_UNAVAILABLE', `[${this.name}] 通道已关闭，无法调用 ${method}`))
    }
    const id = ++this.seq
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id)
              reject(new AppError('TIMEOUT', `[${this.name}] 调用 ${method} 超时（${timeoutMs}ms）`))
            }, timeoutMs)
          : null
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject, timer })
      try {
        this.transport.post({ t: 'req', id, method, params })
      } catch (err) {
        if (timer) clearTimeout(timer)
        this.pending.delete(id)
        reject(err)
      }
    })
  }

  emit<K extends keyof LocalEvents & string>(event: K, payload: LocalEvents[K]): void {
    if (this.disposed) return
    this.transport.post({ t: 'evt', event, payload })
  }

  on<K extends keyof RemoteEvents & string>(event: K, listener: (payload: RemoteEvents[K]) => void): () => void {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(listener as (payload: unknown) => void)
    return () => set.delete(listener as (payload: unknown) => void)
  }

  /** 对端断开 / 进程退出时调用：拒绝全部挂起请求 */
  dispose(reason = '通道已关闭'): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribe()
    for (const [id, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer)
      p.reject(new AppError('SERVICE_UNAVAILABLE', `[${this.name}] ${reason}（${p.method}）`))
      this.pending.delete(id)
    }
    this.listeners.clear()
  }

  private handleMessage(raw: unknown): void {
    if (!isRpcMessage(raw)) return
    switch (raw.t) {
      case 'req':
        void this.handleRequest(raw.id, raw.method, raw.params)
        break
      case 'res': {
        const p = this.pending.get(raw.id)
        if (!p) return
        this.pending.delete(raw.id)
        if (p.timer) clearTimeout(p.timer)
        if (raw.ok) p.resolve(raw.result)
        else p.reject(deserializeError(raw.error))
        break
      }
      case 'evt': {
        const set = this.listeners.get(raw.event)
        if (!set) return
        for (const fn of [...set]) {
          try {
            fn(raw.payload)
          } catch {
            // 监听器异常不应影响其他监听器
          }
        }
        break
      }
    }
  }

  private async handleRequest(id: number, method: string, params: unknown): Promise<void> {
    const fn = this.handlers.get(method)
    try {
      if (!fn) throw new AppError('UNKNOWN_METHOD', `[${this.name}] 未实现的方法：${method}`)
      const result = await fn(params)
      if (!this.disposed) this.transport.post({ t: 'res', id, ok: true, result })
    } catch (err) {
      if (!this.disposed) this.transport.post({ t: 'res', id, ok: false, error: serializeError(err) })
    }
  }
}
