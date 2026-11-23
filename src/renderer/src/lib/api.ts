/**
 * 渲染进程调用层：对预加载暴露的通用 invoke/on 做完整类型包装。
 *   const entries = await invoke('fs.list', { path })   // 参数、返回值均由 @shared/ipc 推导
 */
import { deserializeError } from '@shared/errors'
import type { MainEvents, MainMethod, MainParams, MainResult, ServiceEventsForRenderer } from '@shared/ipc'

const bridge = window.electronLab

type ArgsOf<K extends MainMethod> = [MainParams<K>] extends [void | undefined]
  ? [params?: MainParams<K>]
  : [params: MainParams<K>]

export async function invoke<K extends MainMethod>(method: K, ...args: ArgsOf<K>): Promise<Awaited<MainResult<K>>> {
  const envelope = await bridge.invoke(method, args[0])
  if (envelope.ok) return envelope.data as Awaited<MainResult<K>>
  throw deserializeError(envelope.error)
}

export function onMain<E extends keyof MainEvents>(event: E, listener: (payload: MainEvents[E]) => void): () => void {
  return bridge.on(event, listener as (p: unknown) => void)
}

export function onService<E extends keyof ServiceEventsForRenderer>(
  event: E,
  listener: (payload: ServiceEventsForRenderer[E]) => void
): () => void {
  return bridge.onService(event, listener as (p: unknown) => void)
}

export function getPathForFile(file: File): string {
  return bridge.getPathForFile(file)
}

export const platform = bridge.platform
export const isMac = platform === 'darwin'
export const modKey = isMac ? '⌘' : 'Ctrl'
