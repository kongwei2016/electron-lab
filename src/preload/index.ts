/**
 * 预加载脚本（sandbox + contextIsolation）：页面与系统之间唯一的桥。
 *  - 只暴露最小 API：invoke(method, params) / on(event) / onService(event) / getPathForFile
 *  - 事件名白名单，页面无法监听任意 IPC 通道
 *  - 本地服务的直连 MessagePort 留在隔离世界中，页面只拿到结构化事件数据，拿不到端口本身
 */
import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import { IPC_EVENT_PREFIX, IPC_RPC_CHANNEL, IPC_SERVICE_PORT_CHANNEL } from '@shared/constants'
import { MAIN_EVENT_NAMES, type PreloadApi, type RpcEnvelope } from '@shared/ipc'

const allowedEvents = new Set<string>(MAIN_EVENT_NAMES)
const SERVICE_EVENTS = new Set(['task.update'])

// ── 本地服务直连通道
let servicePort: MessagePort | null = null
const serviceListeners = new Map<string, Set<(payload: unknown) => void>>()

ipcRenderer.on(IPC_SERVICE_PORT_CHANNEL, (event: IpcRendererEvent) => {
  const [port] = event.ports
  if (!port) return
  servicePort?.close()
  servicePort = port
  port.onmessage = (e: MessageEvent) => {
    const msg = e.data as { t?: string; event?: string; payload?: unknown }
    if (msg?.t !== 'evt' || typeof msg.event !== 'string') return
    const set = serviceListeners.get(msg.event)
    if (!set) return
    for (const fn of [...set]) {
      try {
        fn(msg.payload)
      } catch (err) {
        console.error('[preload] service listener error', err)
      }
    }
  }
})

const api: PreloadApi = {
  platform: process.platform,

  invoke(method: string, params?: unknown): Promise<RpcEnvelope<unknown>> {
    if (typeof method !== 'string') {
      return Promise.resolve({
        ok: false,
        error: { name: 'AppError', code: 'INVALID_PARAMS', message: 'method 必须是字符串' }
      })
    }
    return ipcRenderer.invoke(IPC_RPC_CHANNEL, method, params) as Promise<RpcEnvelope<unknown>>
  },

  on(event: string, listener: (payload: unknown) => void): () => void {
    if (!allowedEvents.has(event)) throw new Error(`不允许订阅的事件：${event}`)
    const channel = IPC_EVENT_PREFIX + event
    const wrapped = (_e: IpcRendererEvent, payload: unknown): void => listener(payload)
    ipcRenderer.on(channel, wrapped)
    return () => {
      ipcRenderer.removeListener(channel, wrapped)
    }
  },

  onService(event: string, listener: (payload: unknown) => void): () => void {
    if (!SERVICE_EVENTS.has(event)) throw new Error(`不允许订阅的服务事件：${event}`)
    let set = serviceListeners.get(event)
    if (!set) {
      set = new Set()
      serviceListeners.set(event, set)
    }
    set.add(listener)
    return () => {
      set.delete(listener)
    }
  },

  isServiceConnected(): boolean {
    return servicePort !== null
  },

  /** Electron 32+ 移除了 File.path，拖拽文件需通过 webUtils 获取真实路径 */
  getPathForFile(file: File): string {
    return webUtils.getPathForFile(file)
  }
}

contextBridge.exposeInMainWorld('electronLab', api)

// 预加载阶段的异常也纳入监控
window.addEventListener('error', (e) => {
  if (e.filename?.includes('preload')) {
    void ipcRenderer.invoke(IPC_RPC_CHANNEL, 'error.report', {
      kind: 'preload-error',
      message: String(e.message),
      stack: e.error instanceof Error ? e.error.stack : undefined
    })
  }
})
