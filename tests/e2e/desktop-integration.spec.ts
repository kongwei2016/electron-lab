/**
 * 桌面集成与稳定性：深链接 + 单实例转交、异常监控、预览代理、渲染进程崩溃自愈。
 */
import { spawn } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { autoApproveDialogs, FFMPEG, launchApp, makeTestVideo, makeWorkDir, ROOT } from './helpers'

test.describe.configure({ mode: 'serial' })

let app: ElectronApplication
let page: Page
let work: string

test.beforeAll(async () => {
  work = makeWorkDir()
  ;({ app, page } = await launchApp(work))
  await autoApproveDialogs(app)
})

test.afterAll(async () => {
  await app?.close()
  rmSync(work, { recursive: true, force: true })
})

/** 以第二个实例的方式启动应用：单实例锁会把参数转交给已运行的实例后退出 */
async function launchSecondInstance(arg: string): Promise<number | null> {
  const electronPath = createRequire(__filename)('electron') as string
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
  delete env.ELECTRON_RUN_AS_NODE
  env.ELECTRON_LAB_E2E = '1'
  env.ELECTRON_LAB_USER_DATA = join(work, 'userdata')
  const child = spawn(electronPath, [ROOT, arg], { env, stdio: 'ignore' })
  return new Promise((resolve) => child.on('exit', (code) => resolve(code)))
}

type Errors = { data: Array<{ source: string; kind: string; message: string }> }
const listErrors = async (): Promise<Errors['data']> =>
  ((await page.evaluate(() => window.electronLab.invoke('diag.errors'))) as Errors).data

test('深链接（第二实例转交）：navigate 跳转页面', async () => {
  const code = await launchSecondInstance('electronlab://navigate?page=settings')
  expect(code).toBe(0) // 第二个实例拿不到单实例锁，转交参数后立即退出
  await expect(page.getByTestId('perm-list')).toBeVisible()
})

test('深链接：open 经二次确认后在剪辑器中打开视频', async () => {
  const video = makeTestVideo(work, '深链接 视频.mp4', 4)
  await launchSecondInstance(`electronlab://open?path=${encodeURIComponent(video)}`)
  await expect(page.getByTestId('media-item')).toHaveCount(1)
  await expect(page.getByTestId('media-item')).toContainText('深链接 视频.mp4')
})

test('深链接：拒绝不合法的链接', async () => {
  await launchSecondInstance('electronlab://open?path=relative/evil.mp4')
  await expect(page.locator('.toast', { hasText: '无法处理的链接' })).toBeVisible()
})

test('异常监控：主进程 / 本地服务 / React 渲染异常都会被记录', async () => {
  await page.getByTestId('nav-diagnostics').click()
  await page.evaluate(() => window.electronLab.invoke('diag.simulate', { kind: 'main-rejection' }))
  await page.evaluate(() => window.electronLab.invoke('diag.simulate', { kind: 'service-exception' }))
  await page.getByText('React 渲染异常').click()
  await expect(page.locator('.error-fallback')).toBeVisible()
  await expect
    .poll(async () => (await listErrors()).map((e) => `${e.source}:${e.kind}`).sort())
    .toEqual(expect.arrayContaining(['main:unhandledRejection', 'renderer:react-render', 'service:uncaughtException']))
  // ErrorBoundary 兜底后可恢复
  await page.getByTestId('nav-settings').click()
  await expect(page.locator('.error-fallback')).toHaveCount(0)
})

test('预览代理：Chromium 无法播放的格式生成代理后可预览', async () => {
  // MPEG-4 Part 2 + AVI：Chromium 不支持
  const avi = join(work, 'legacy.avi')
  execFileSync(FFMPEG, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=640x360:rate=25',
    '-t',
    '3',
    '-c:v',
    'mpeg4',
    '-y',
    avi
  ])
  await page.getByTestId('nav-editor').click()
  // 模拟主进程广播「打开文件」（与文件关联 / 拖拽到 Dock 图标的路径一致）
  await app.evaluate(({ BrowserWindow }, p) => {
    BrowserWindow.getAllWindows()[0]!.webContents.send('evt:app.openFiles', { paths: [p] })
  }, avi)
  const toast = page.locator('.toast', { hasText: '可能无法直接预览' })
  await expect(toast).toBeVisible()
  await toast.getByRole('button', { name: '生成预览代理' }).click()
  await expect(page.locator('.toast', { hasText: '预览代理已生成' })).toBeVisible({ timeout: 60_000 })
  await expect(page.getByTestId('preview-video')).toHaveAttribute('src', /v=proxy/)
  await expect
    .poll(() =>
      page.evaluate(() => document.querySelector<HTMLVideoElement>('[data-testid="preview-video"]')!.readyState)
    )
    .toBeGreaterThanOrEqual(1)
})

test('渲染进程崩溃后自动重载恢复', async () => {
  // 先在主进程挂监听，确认崩溃确实发生（崩溃在调用后 100ms 才触发，避免竞态）
  await app.evaluate(({ BrowserWindow }) => {
    const g = globalThis as { __crashCount?: number }
    g.__crashCount = 0
    BrowserWindow.getAllWindows()[0]!.webContents.on('render-process-gone', () => {
      g.__crashCount = (g.__crashCount ?? 0) + 1
    })
  })
  await page.evaluate(() => window.electronLab.invoke('diag.simulate', { kind: 'renderer-crash' }))
  // 页面对象会随崩溃失效，改为在主进程侧确认：已崩溃过一次，且窗口已自动重新加载完成
  await expect
    .poll(
      () =>
        app.evaluate(({ BrowserWindow }) => {
          const wc = BrowserWindow.getAllWindows()[0]!.webContents
          const crashed = (globalThis as { __crashCount?: number }).__crashCount ?? 0
          return crashed === 1 && !wc.isCrashed() && !wc.isLoading()
        }),
      { timeout: 30_000 }
    )
    .toBe(true)
  // 重载后的页面可以正常调用主进程，并能查到这次崩溃的记录
  const kinds = await app.evaluate(async ({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0]!.webContents
    return (await wc.executeJavaScript(
      'window.electronLab.invoke("diag.errors").then((r) => r.data.map((e) => e.kind))'
    )) as string[]
  })
  expect(kinds.some((k) => k.startsWith('render-process-gone:'))).toBe(true)
})
