/**
 * FFmpeg / FFprobe 进程管理：
 *  - spawn 参数数组（不经 shell，天然规避注入与转义问题；Windows 隐藏控制台窗口）
 *  - 取消：AbortSignal -> SIGTERM，2s 未退出 SIGKILL
 *  - 超时、stderr 尾部保留（失败时给出可读原因）、-progress 实时进度解析
 */
import { spawn } from 'node:child_process'
import { AppError } from '@shared/errors'
import { HW_ENCODER_PRIORITY, ProgressParser, type FfmpegProgress } from '@shared/ffmpeg-args'
import type { FfmpegStatus } from '@shared/types'

export interface RunOptions {
  bin: string
  args: string[]
  signal?: AbortSignal
  timeoutMs?: number
  /** 解析 -progress pipe:1 输出 */
  onProgress?: (p: FfmpegProgress) => void
  /** 原始 stdout 数据（例如波形 PCM 流） */
  onStdout?: (chunk: Buffer) => void
  /** 是否收集完整 stdout（ffprobe JSON） */
  collectStdout?: boolean
}

export interface RunResult {
  stdout: Buffer
  stderr: string
}

const STDERR_TAIL = 16 * 1024

export function runProcess(opts: RunOptions): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new AppError('TASK_CANCELED', '任务已取消'))
      return
    }
    const child = spawn(opts.bin, opts.args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks: Buffer[] = []
    let stderr = ''
    let settled = false
    let canceled = false
    let timedOut = false
    const parser = opts.onProgress ? new ProgressParser() : null

    child.stdout.on('data', (chunk: Buffer) => {
      if (opts.collectStdout) chunks.push(chunk)
      opts.onStdout?.(chunk)
      if (parser) for (const p of parser.push(chunk.toString('utf8'))) opts.onProgress?.(p)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
      if (stderr.length > STDERR_TAIL) stderr = stderr.slice(-STDERR_TAIL)
    })

    const kill = (): void => {
      if (child.exitCode !== null || child.signalCode !== null) return
      child.kill('SIGTERM')
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }, 2000).unref()
    }
    const onAbort = (): void => {
      canceled = true
      kill()
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true
          kill()
        }, opts.timeoutMs)
      : null

    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      fn()
    }

    child.on('error', (err: NodeJS.ErrnoException) => {
      finish(() =>
        reject(
          err.code === 'ENOENT'
            ? new AppError('FFMPEG_NOT_FOUND', `找不到可执行文件：${opts.bin}`)
            : new AppError('FFMPEG_FAILED', err.message)
        )
      )
    })
    child.on('close', (code, signal) => {
      finish(() => {
        if (canceled) return reject(new AppError('TASK_CANCELED', '任务已取消'))
        if (timedOut) return reject(new AppError('TIMEOUT', `FFmpeg 执行超时（${opts.timeoutMs}ms）`))
        if (code !== 0) {
          const reason = summarizeStderr(stderr) || `退出码 ${code}${signal ? `，信号 ${signal}` : ''}`
          return reject(new AppError('FFMPEG_FAILED', reason, { code, stderr: stderr.slice(-4000) }))
        }
        resolve({ stdout: Buffer.concat(chunks), stderr })
      })
    })
  })
}

/** 取 stderr 中最有信息量的几行作为错误原因 */
export function summarizeStderr(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const important = lines.filter((l) => /error|invalid|not found|unknown|failed|no such|cannot|unsupported/i.test(l))
  return (important.length ? important : lines).slice(-3).join(' | ').slice(0, 500)
}

export async function detectFfmpeg(ffmpegPath: string | null, ffprobePath: string | null): Promise<FfmpegStatus> {
  const status: FfmpegStatus = { ffmpegPath, ffprobePath, version: null, hardwareEncoders: [] }
  if (!ffmpegPath) return status
  try {
    const [version, encoders] = await Promise.all([
      runProcess({ bin: ffmpegPath, args: ['-hide_banner', '-version'], timeoutMs: 10_000, collectStdout: true }),
      runProcess({ bin: ffmpegPath, args: ['-hide_banner', '-encoders'], timeoutMs: 10_000, collectStdout: true })
    ])
    status.version = /version\s+(\S+)/.exec(version.stdout.toString())?.[1] ?? 'unknown'
    const list = encoders.stdout.toString()
    const candidates = HW_ENCODER_PRIORITY[process.platform] ?? []
    status.hardwareEncoders = candidates.filter((name) => new RegExp(`\\s${name}\\s`).test(list))
  } catch {
    status.version = null
  }
  return status
}
