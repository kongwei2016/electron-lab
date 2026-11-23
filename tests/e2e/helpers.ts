import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test'

export const ROOT = resolve(__dirname, '..', '..')
const OS = ({ darwin: 'mac', win32: 'win', linux: 'linux' } as Record<string, string>)[process.platform]
const BIN = join(ROOT, 'resources', 'bin', `${OS}-${process.arch}`)
export const FFMPEG = join(BIN, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
export const FFPROBE = join(BIN, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')

export function makeWorkDir(): string {
  return mkdtempSync(join(tmpdir(), 'electronlab-e2e-'))
}

/** 生成测试视频：彩条 + 正弦音，每秒一个关键帧 */
export function makeTestVideo(dir: string, name: string, seconds = 12): string {
  const file = join(dir, name)
  execFileSync(FFMPEG, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=1280x720:rate=30',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000',
    '-t',
    String(seconds),
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-g',
    '30',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    '-y',
    file
  ])
  return file
}

export function probeDuration(file: string): number {
  const out = execFileSync(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file])
  return Number(out.toString().trim())
}

export async function launchApp(
  workDir: string,
  extraArgs: string[] = []
): Promise<{ app: ElectronApplication; page: Page }> {
  const main = join(ROOT, 'out', 'main', 'index.js')
  if (!existsSync(main)) throw new Error('请先执行 npm run build')
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
  // 在 VS Code / Electron 系工具的终端中运行时会继承该变量，导致 Electron 以纯 Node 模式启动
  delete env.ELECTRON_RUN_AS_NODE
  env.ELECTRON_LAB_E2E = '1'
  env.ELECTRON_LAB_USER_DATA = join(workDir, 'userdata')
  const app = await electron.launch({ args: [ROOT, ...extraArgs], cwd: ROOT, env })
  const page = await app.firstWindow()
  await page.waitForSelector('[data-testid="nav-editor"]')
  return { app, page }
}

/** 在主进程中桩掉原生对话框：权限确认一律「允许」 */
export async function autoApproveDialogs(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = (async () => ({ response: 0, checkboxChecked: false })) as typeof dialog.showMessageBox
  })
}

/** 把视频定位到某一时刻，并等待 seeked 事件（store 依赖它同步 currentTime） */
export async function seekVideo(page: Page, t: number): Promise<void> {
  await page.evaluate(
    (time) =>
      new Promise<void>((resolveSeek) => {
        const v = document.querySelector<HTMLVideoElement>('[data-testid="preview-video"]')!
        v.addEventListener('seeked', () => setTimeout(resolveSeek, 50), { once: true })
        v.currentTime = time
      }),
    t
  )
}
