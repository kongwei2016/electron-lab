/**
 * 端到端测试：启动真实应用（构建产物），覆盖安全基线、IPC 防护、导入 -> 多段剪辑 -> 导出、
 * 本地服务崩溃自愈、配置持久化、本地 HTTP 桥。
 */
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { autoApproveDialogs, launchApp, makeTestVideo, makeWorkDir, probeDuration, seekVideo } from './helpers'

test.describe.configure({ mode: 'serial' })

let app: ElectronApplication
let page: Page
let work: string
let video: string

test.beforeAll(async () => {
  work = makeWorkDir()
  video = makeTestVideo(work, '样例 视频.mp4', 12)
  // 通过命令行参数打开文件（等价于文件关联 / 「打开方式」）
  ;({ app, page } = await launchApp(work, [video]))
})

test.afterAll(async () => {
  await app?.close()
  rmSync(work, { recursive: true, force: true })
})

test('安全基线：页面中无法访问 Node / Electron', async () => {
  const r = await page.evaluate(() => ({
    require: typeof (window as unknown as { require?: unknown }).require,
    process: typeof (window as unknown as { process?: unknown }).process,
    bridgeKeys: Object.keys(window.electronLab).sort()
  }))
  expect(r.require).toBe('undefined')
  expect(r.process).toBe('undefined')
  expect(r.bridgeKeys).toEqual(['getPathForFile', 'invoke', 'isServiceConnected', 'on', 'onService', 'platform'])
})

test('IPC 防护：拒绝未知方法、非法参数与敏感路径', async () => {
  const ssh = join(homedir(), '.ssh')
  const r = await page.evaluate(async (sshDir) => {
    const api = window.electronLab
    return {
      unknown: await api.invoke('evil.exec', { cmd: 'rm -rf /' }),
      invalid: await api.invoke('fs.list', { path: 123 }),
      relative: await api.invoke('fs.list', { path: 'relative/dir' }),
      sensitive: await api.invoke('fs.list', { path: sshDir }),
      notAllowedEvent: (() => {
        try {
          api.on('evil-channel', () => undefined)
          return 'subscribed'
        } catch {
          return 'rejected'
        }
      })()
    }
  }, ssh)
  expect(r.unknown).toMatchObject({ ok: false, error: { code: 'UNKNOWN_METHOD' } })
  expect(r.invalid).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
  expect(r.relative).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
  expect(r.sensitive).toMatchObject({ ok: false, error: { code: 'PATH_NOT_ALLOWED' } })
  expect(r.notAllowedEvent).toBe('rejected')
})

test('命令行参数打开视频：媒体库、预览、缩略图', async () => {
  await expect(page.getByTestId('media-item')).toHaveCount(1)
  await expect(page.getByTestId('media-item')).toContainText('样例 视频.mp4')
  await expect
    .poll(() =>
      page.evaluate(() => document.querySelector<HTMLVideoElement>('[data-testid="preview-video"]')!.readyState)
    )
    .toBeGreaterThanOrEqual(1)
  await expect(page.locator('.tl-thumbs img').first()).toBeVisible()
  // 本地服务直连通道已建立（进度事件不经过主进程）
  expect(await page.evaluate(() => window.electronLab.isServiceConnected())).toBe(true)
})

test('多段剪辑：I/O 标记入出点 + Enter 添加两个片段', async () => {
  await page.getByTestId('editor-page').click({ position: { x: 5, y: 5 } })
  for (const [a, b] of [
    [1, 3],
    [5, 7.5]
  ] as const) {
    await seekVideo(page, a)
    await page.keyboard.press('i')
    await seekVideo(page, b)
    await page.keyboard.press('o')
    await page.keyboard.press('Enter')
  }
  await expect(page.getByTestId('segment-row')).toHaveCount(2)
  await expect(page.getByTestId('timeline-segment')).toHaveCount(2)
  await expect(page.getByTestId('total-duration')).toHaveText('00:04.500')
})

test('分割、撤销与重做', async () => {
  await seekVideo(page, 6)
  await page.keyboard.press('s')
  await expect(page.getByTestId('segment-row')).toHaveCount(3)
  await page.getByTitle('撤销 (⌘/Ctrl+Z)').click()
  await expect(page.getByTestId('segment-row')).toHaveCount(2)
  await page.getByTitle('重做').click()
  await expect(page.getByTestId('segment-row')).toHaveCount(3)
  await page.getByTitle('撤销 (⌘/Ctrl+Z)').click()
  await expect(page.getByTestId('segment-row')).toHaveCount(2)
  await expect(page.getByTestId('total-duration')).toHaveText('00:04.500')
})

test('精确模式导出：任务完成，输出时长正确', async () => {
  await autoApproveDialogs(app)
  const out = join(work, '导出 结果.mp4')
  await page.getByTestId('open-export').click()
  await page.getByTestId('export-path').fill(out)
  await page.getByTestId('mode-precise').click()
  await page.getByTestId('start-export').click()
  await expect(page.locator('[data-testid="task-item"][data-status="succeeded"]')).toHaveCount(1, { timeout: 120_000 })
  expect(existsSync(out)).toBe(true)
  expect(Math.abs(probeDuration(out) - 4.5)).toBeLessThan(0.2)
})

test('快速模式 + 每段单独导出', async () => {
  const out = join(work, 'clip.mp4')
  await page.getByTestId('open-export').click()
  await page.getByTestId('export-path').fill(out)
  await page.getByTestId('mode-fast').click()
  await page.getByText('每个片段单独导出').click()
  await page.getByTestId('start-export').click()
  await expect(page.locator('[data-testid="task-item"][data-status="succeeded"]')).toHaveCount(2, { timeout: 120_000 })
  expect(existsSync(join(work, 'clip_01.mp4'))).toBe(true)
  expect(existsSync(join(work, 'clip_02.mp4'))).toBe(true)
})

test('各页面正常渲染', async () => {
  const checks: Record<string, () => Promise<void>> = {
    // 文件页默认打开系统「视频」目录，CI 机器上该目录为空；跳转到测试工作目录（含测试视频）再断言，
    // 不依赖机器上已有的文件，同时覆盖地址栏输入路径跳转
    files: async () => {
      await page.getByLabel('路径').fill(work)
      await page.getByLabel('路径').press('Enter')
      await expect(page.getByTestId('file-row').filter({ hasText: '样例 视频.mp4' })).toBeVisible()
    },
    apps: () => expect(page.getByTestId('app-grid')).toBeVisible(),
    settings: () => expect(page.getByTestId('perm-list')).toBeVisible(),
    diagnostics: () => expect(page.getByTestId('service-state')).toHaveText('ready')
  }
  for (const [id, check] of Object.entries(checks)) {
    await page.getByTestId(`nav-${id}`).click()
    // 剪辑页访问后常驻（隐藏），只检查当前可见页面
    await expect(page.locator('.page-host:not([hidden]) .page-head h1')).toBeVisible()
    await check()
    await expect(page.locator('.error-fallback')).toHaveCount(0)
  }
})

test('本地服务崩溃后自动重启，并重建直连通道', async () => {
  await page.evaluate(() => window.electronLab.invoke('diag.simulate', { kind: 'service-crash' }))
  await expect
    .poll(
      async () => {
        const r = (await page.evaluate(() => window.electronLab.invoke('diag.snapshot'))) as {
          data: { service: { state: string; restarts: number } }
        }
        return `${r.data.service.state}/${r.data.service.restarts}`
      },
      { timeout: 30_000 }
    )
    .toBe('ready/1')
  await expect.poll(() => page.evaluate(() => window.electronLab.isServiceConnected())).toBe(true)
  // 重启后仍可正常处理媒体请求
  const r = await page.evaluate(() => window.electronLab.invoke('tasks.list'))
  expect(r).toMatchObject({ ok: true })
})

test('配置修改后持久化到磁盘', async () => {
  await page.evaluate(() => window.electronLab.invoke('settings.update', { editor: { crf: 23 } }))
  const file = join(work, 'userdata', 'settings.json')
  await expect.poll(() => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).data.editor.crf : null)).toBe(23)
  const bad = await page.evaluate(() => window.electronLab.invoke('settings.update', { editor: { crf: 999 } }))
  expect(bad).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
})

test('本地 HTTP 桥：浏览器可探测客户端', async () => {
  const snap = (await page.evaluate(() => window.electronLab.invoke('diag.snapshot'))) as {
    data: { service: { bridgePort: number | null } }
  }
  const port = snap.data.service.bridgePort
  expect(port).toBeTruthy()
  const res = await fetch(`http://127.0.0.1:${port}/api/ping`)
  expect(await res.json()).toMatchObject({ app: 'ElectronLab', ok: true })
  const evil = await fetch(`http://127.0.0.1:${port}/api/ping`, { headers: { origin: 'https://evil.example' } })
  expect(evil.status).toBe(403)
})
