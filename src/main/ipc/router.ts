/**
 * IPC 路由：单一 `rpc` 通道 + 方法表分发。
 *  1. 来源校验：只接受本应用页面主 frame 的调用（拒绝 iframe / 被导航走的页面）
 *  2. 参数校验：zod schema（剥离未知字段）
 *  3. 统一错误信封：{ ok:false, error:{ code, message } }，渲染进程可按 code 做差异化提示
 *  4. 可观测性：慢调用告警、失败日志
 */
import { BrowserWindow, ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'
import type { z } from 'zod'
import { IPC_EVENT_PREFIX, IPC_RPC_CHANNEL } from '@shared/constants'
import { AppError, serializeError } from '@shared/errors'
import type { MainEventName, MainEvents, MainMethod, MainParams, MainResult, RpcEnvelope } from '@shared/ipc'
import { isAppUrl, isDev } from '../env'
import { logger } from '../logger'

const log = logger.scope('ipc')
const SLOW_CALL_MS = 800

export interface RouteContext {
  sender: WebContents
  window: BrowserWindow | null
}

export interface Route<K extends MainMethod> {
  schema?: z.ZodType
  handler: (params: MainParams<K>, ctx: RouteContext) => Promise<Awaited<MainResult<K>>> | Awaited<MainResult<K>>
}

export type RouteTable = { [K in MainMethod]: Route<K> }

export function isTrustedSender(event: IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame
  if (!frame || frame.parent) return false
  return isAppUrl(frame.url)
}

export function registerRpc(routes: RouteTable): void {
  ipcMain.handle(IPC_RPC_CHANNEL, async (event, method: unknown, params: unknown): Promise<RpcEnvelope<unknown>> => {
    const t0 = performance.now()
    const name = typeof method === 'string' ? method : '(invalid)'
    try {
      if (!isTrustedSender(event)) {
        throw new AppError('UNTRUSTED_SENDER', `拒绝来自不可信页面的调用：${event.senderFrame?.url ?? 'unknown'}`)
      }
      if (typeof method !== 'string' || !Object.hasOwn(routes, method)) {
        throw new AppError('UNKNOWN_METHOD', `未知方法：${name}`)
      }
      const route = routes[method as MainMethod] as Route<MainMethod>
      let input = params
      if (route.schema) {
        const parsed = route.schema.safeParse(params)
        if (!parsed.success) {
          const detail = parsed.error.issues
            .slice(0, 3)
            .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
            .join('; ')
          throw new AppError('INVALID_PARAMS', `参数不合法：${detail}`)
        }
        input = parsed.data
      }
      const ctx: RouteContext = { sender: event.sender, window: BrowserWindow.fromWebContents(event.sender) }
      const data = await route.handler(input as never, ctx)
      const ms = performance.now() - t0
      if (ms > SLOW_CALL_MS && method !== 'export.start') log.warn(`慢调用 ${method} ${ms.toFixed(0)}ms`)
      else if (method !== 'log.write') log.debug(`${method} ${ms.toFixed(1)}ms`)
      return { ok: true, data }
    } catch (err) {
      const error = serializeError(err)
      if (error.code === 'INTERNAL' || error.code === 'IO_ERROR') log.error(`调用 ${name} 失败`, err)
      else log.info(`调用 ${name} 被拒绝/失败：${error.code} ${error.message}`)
      // 生产环境不把主进程堆栈暴露给页面
      if (!isDev) delete error.stack
      return { ok: false, error }
    }
  })
}

export function broadcast<E extends MainEventName>(event: E, payload: MainEvents[E]): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(IPC_EVENT_PREFIX + event, payload)
  }
}

export function sendTo<E extends MainEventName>(wc: WebContents, event: E, payload: MainEvents[E]): void {
  if (!wc.isDestroyed()) wc.send(IPC_EVENT_PREFIX + event, payload)
}
