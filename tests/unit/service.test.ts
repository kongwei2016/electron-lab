import { request } from 'node:http'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AppError } from '@shared/errors'
import type { TaskInfo } from '@shared/types'
import { HttpBridge, isHostAllowed, isOriginAllowed } from '../../src/service/http-bridge'
import { numberedPath } from '../../src/service/jobs'
import { parseProbe, parseRate } from '../../src/service/probe'
import { TaskQueue } from '../../src/service/task-queue'

describe('ffprobe 解析', () => {
  it('解析帧率、旋转、封面图与音轨', () => {
    const info = parseProbe(
      {
        format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '10.5', bit_rate: '4000000' },
        streams: [
          { codec_type: 'video', codec_name: 'mjpeg', width: 300, height: 300, disposition: { attached_pic: 1 } },
          {
            codec_type: 'video',
            codec_name: 'h264',
            width: 1920,
            height: 1080,
            pix_fmt: 'yuv420p',
            avg_frame_rate: '30000/1001',
            side_data_list: [{ rotation: -90 }]
          },
          { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2 }
        ]
      },
      '/v/手机.mp4',
      1024,
      1700000000000
    )
    expect(info).toMatchObject({
      name: '手机.mp4',
      duration: 10.5,
      playable: true,
      video: { codec: 'h264', width: 1080, height: 1920, rotation: 270, fps: 29.97 },
      audio: { codec: 'aac', sampleRate: 48000, channels: 2 }
    })
    expect(info.key).toMatch(/^[0-9a-f]{16}$/)
  })

  it('parseRate', () => {
    expect(parseRate('25/1')).toBe(25)
    expect(parseRate('0/0')).toBe(0)
    expect(parseRate(undefined)).toBe(0)
  })

  it('分段导出文件命名', () => {
    // 输出路径按当前平台拼接（Windows 为反斜杠），期望值同样用 join 计算
    const out = join('/a', 'out.mp4')
    expect(numberedPath(out, 3, 12)).toBe(join('/a', 'out_03.mp4'))
    expect(numberedPath(out, 7, 120)).toBe(join('/a', 'out_007.mp4'))
  })
})

describe('TaskQueue', () => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

  it('并发上限、排队、完成状态', async () => {
    const events: TaskInfo[] = []
    const q = new TaskQueue(1, (t) => events.push(t))
    let running = 0
    let maxRunning = 0
    const job = async (): Promise<{ outputs: string[] }> => {
      running++
      maxRunning = Math.max(maxRunning, running)
      await sleep(20)
      running--
      return { outputs: ['/o.mp4'] }
    }
    const a = q.add('export', 'A', job)
    q.add('export', 'B', job)
    expect(q.stats()).toEqual({ running: 1, queued: 1 })
    await sleep(80)
    expect(maxRunning).toBe(1)
    const done = q.list().filter((t) => t.status === 'succeeded')
    expect(done).toHaveLength(2)
    expect(done.find((t) => t.id === a.id)?.outputs).toEqual(['/o.mp4'])
    expect(events.filter((e) => e.id === a.id).map((e) => e.status)).toEqual(['queued', 'running', 'succeeded'])
  })

  it('取消排队中与运行中的任务', async () => {
    const q = new TaskQueue(1, () => undefined)
    const running = q.add(
      'export',
      'run',
      (ctx) =>
        new Promise((_r, reject) => {
          ctx.signal.addEventListener('abort', () => reject(new AppError('TASK_CANCELED', 'x')))
        })
    )
    const queued = q.add('export', 'wait', async () => undefined)
    q.cancel(queued.id)
    q.cancel(running.id)
    await sleep(10)
    const byId = Object.fromEntries(q.list().map((t) => [t.id, t.status]))
    expect(byId[queued.id]).toBe('canceled')
    expect(byId[running.id]).toBe('canceled')
  })

  it('失败任务记录错误信息，进度事件节流', async () => {
    const events: Array<{ t: TaskInfo; important: boolean }> = []
    const q = new TaskQueue(2, (t, important) => events.push({ t, important }))
    const task = q.add('export', 'bad', async (ctx) => {
      for (let i = 1; i <= 100; i++) ctx.progress(i / 100)
      throw new Error('ffmpeg 爆炸了')
    })
    await sleep(10)
    const final = q.list().find((t) => t.id === task.id)!
    expect(final.status).toBe('failed')
    expect(final.error).toBe('ffmpeg 爆炸了')
    // 100 次进度回调在 200ms 窗口内只会发出 1 次进度事件
    expect(events.filter((e) => !e.important).length).toBeLessThanOrEqual(1)
  })
})

describe('本地 HTTP 桥', () => {
  it('Origin / Host 校验', () => {
    const allowed = ['null', 'http://localhost', 'https://app.example.com']
    expect(isOriginAllowed('http://localhost:5500', allowed)).toBe(true)
    expect(isOriginAllowed('http://localhost.evil.com', allowed)).toBe(false)
    expect(isOriginAllowed('https://app.example.com', allowed)).toBe(true)
    expect(isOriginAllowed('null', allowed)).toBe(true)
    expect(isOriginAllowed('https://evil.com', allowed)).toBe(false)
    expect(isHostAllowed('127.0.0.1:37651', 37651)).toBe(true)
    expect(isHostAllowed('evil.com:37651', 37651)).toBe(false)
  })

  it('ping / open / CORS / 防 DNS Rebinding', async () => {
    const opened: Array<{ paths: string[]; origin: string }> = []
    const bridge = new HttpBridge(
      (paths, origin) => opened.push({ paths, origin }),
      () => undefined
    )
    const port = await bridge.apply({
      enabled: true,
      port: 38000 + Math.floor(Math.random() * 1000),
      allowedOrigins: ['http://localhost'],
      appName: 'ElectronLab',
      appVersion: '1.2.3'
    })
    expect(port).not.toBeNull()
    const base = `http://127.0.0.1:${port}`
    try {
      const ping = await fetch(`${base}/api/ping`)
      expect(await ping.json()).toMatchObject({ app: 'ElectronLab', version: '1.2.3' })

      const evil = await fetch(`${base}/api/ping`, { headers: { origin: 'https://evil.com' } })
      expect(evil.status).toBe(403)

      const good = await fetch(`${base}/api/open`, {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', 'content-type': 'application/json' },
        body: JSON.stringify({ paths: ['/v/a.mp4', 123] })
      })
      expect(good.status).toBe(202)
      expect(good.headers.get('access-control-allow-origin')).toBe('http://localhost:3000')
      expect(opened).toEqual([{ paths: ['/v/a.mp4'], origin: 'http://localhost:3000' }])

      const noOrigin = await fetch(`${base}/api/open`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paths: ['/x'] })
      })
      expect(noOrigin.status).toBe(403)

      const formPost = await fetch(`${base}/api/open`, {
        method: 'POST',
        headers: { origin: 'http://localhost', 'content-type': 'text/plain' },
        body: '{"paths":["/x"]}'
      })
      expect(formPost.status).toBe(415)

      // Private Network Access 预检
      const preflight = await fetch(`${base}/api/open`, {
        method: 'OPTIONS',
        headers: {
          origin: 'http://localhost:8080',
          'access-control-request-method': 'POST',
          'access-control-request-private-network': 'true'
        }
      })
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get('access-control-allow-private-network')).toBe('true')

      // fetch(undici) 会忽略自定义 Host 头，这里用 node:http 模拟 DNS Rebinding（Host 为攻击者域名）
      const rebindingStatus = await new Promise<number>((resolve, reject) => {
        const req = request(
          { host: '127.0.0.1', port, path: '/api/ping', headers: { host: `attacker.com:${port}` } },
          (res) => {
            res.resume()
            resolve(res.statusCode ?? 0)
          }
        )
        req.on('error', reject)
        req.end()
      })
      expect(rebindingStatus).toBe(421)
    } finally {
      await bridge.stop()
    }
  })
})
