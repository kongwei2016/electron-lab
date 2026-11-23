import { describe, expect, it } from 'vitest'
import { AppError } from '@shared/errors'
import { RpcPeer, type RpcMessage, type RpcTransport } from '@shared/rpc'

/** 内存中的一对传输端点（异步投递，模拟真实 postMessage 语义） */
function pair(): [RpcTransport, RpcTransport] {
  const handlers: [Array<(m: unknown) => void>, Array<(m: unknown) => void>] = [[], []]
  const make = (self: 0 | 1): RpcTransport => ({
    post: (msg: RpcMessage) => {
      const copy = structuredClone(msg)
      queueMicrotask(() => handlers[self === 0 ? 1 : 0].forEach((h) => h(copy)))
    },
    subscribe: (h) => {
      handlers[self].push(h)
      return () => {
        handlers[self] = handlers[self].filter((x) => x !== h) as never
      }
    }
  })
  return [make(0), make(1)]
}

interface ServerApi {
  add: (p: { a: number; b: number }) => number
  fail: (p: void) => void
  slow: (p: void) => string
}
interface ServerEvents {
  tick: { n: number }
}

function setup() {
  const [a, b] = pair()
  const server = new RpcPeer<ServerApi, Record<string, never>, ServerEvents>(b, {
    name: 'server',
    handlers: {
      add: ({ a, b }) => a + b,
      fail: () => {
        throw new AppError('PERMISSION_DENIED', 'nope', { key: 'x' })
      },
      slow: () => new Promise((r) => setTimeout(() => r('done'), 200))
    }
  })
  const client = new RpcPeer<Record<string, never>, ServerApi, Record<string, never>, ServerEvents>(a, {
    name: 'client',
    defaultTimeoutMs: 1000
  })
  return { server, client }
}

describe('RpcPeer', () => {
  it('请求 / 响应', async () => {
    const { client } = setup()
    await expect(client.call('add', { a: 2, b: 3 })).resolves.toBe(5)
  })

  it('错误跨端点传递后保留 code 与 details', async () => {
    const { client } = setup()
    const err = await client.call('fail', undefined).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AppError)
    expect(err).toMatchObject({ code: 'PERMISSION_DENIED', message: 'nope', details: { key: 'x' } })
  })

  it('未实现的方法返回 UNKNOWN_METHOD', async () => {
    const { client } = setup()
    await expect(client.call('nope' as never, undefined as never)).rejects.toMatchObject({ code: 'UNKNOWN_METHOD' })
  })

  it('超时', async () => {
    const { client } = setup()
    await expect(client.call('slow', undefined, { timeoutMs: 50 })).rejects.toMatchObject({ code: 'TIMEOUT' })
    expect(client.pendingCount).toBe(0)
  })

  it('事件推送', async () => {
    const { client, server } = setup()
    const got: number[] = []
    client.on('tick', (p) => got.push(p.n))
    server.emit('tick', { n: 1 })
    server.emit('tick', { n: 2 })
    await new Promise((r) => setTimeout(r, 10))
    expect(got).toEqual([1, 2])
  })

  it('dispose 时拒绝所有挂起请求（对端进程退出场景）', async () => {
    const { client } = setup()
    const pending = client.call('slow', undefined)
    client.dispose('服务已退出')
    await expect(pending).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    await expect(client.call('add', { a: 1, b: 1 })).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
  })
})
