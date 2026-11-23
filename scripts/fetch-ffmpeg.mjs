#!/usr/bin/env node
/**
 * 下载指定平台/架构的 ffmpeg + ffprobe 静态二进制到 resources/bin/<platform>-<arch>/
 *
 * 为什么不直接依赖 ffmpeg-static / ffprobe-static：
 *   - ffmpeg-static 只会下载「当前机器」的二进制，无法在 macOS 上为 Windows 打包；
 *   - ffprobe-static 把所有平台的二进制塞进一个 npm 包（解压 350MB+）。
 * 这里直接复用 ffmpeg-static 的 GitHub Release 产物，按「目标平台」按需下载，
 * electron-builder 的 beforePack 钩子会在打包前自动调用本脚本。
 *
 * 用法：
 *   node scripts/fetch-ffmpeg.mjs                       # 当前平台
 *   node scripts/fetch-ffmpeg.mjs --platform win32 --arch x64
 *   node scripts/fetch-ffmpeg.mjs --if-missing --soft-fail   # postinstall 使用
 *
 * 环境变量：
 *   FFMPEG_BINARIES_URL   镜像根地址（国内可用 https://registry.npmmirror.com/-/binary/ffmpeg-static）
 *   FFMPEG_BINARY_RELEASE Release tag，默认 b6.1.1（FFmpeg 6.1.1）
 */
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, chmodSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'
import { createGunzip } from 'node:zlib'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_BASE = 'https://github.com/eugeneware/ffmpeg-static/releases/download'
const RELEASE = process.env.FFMPEG_BINARY_RELEASE || 'b6.1.1'
const BASE = (process.env.FFMPEG_BINARIES_URL || DEFAULT_BASE).replace(/\/+$/, '')

/** ffmpeg-static 的 Release 中实际提供的平台组合 */
const SUPPORTED = new Set([
  'darwin-x64',
  'darwin-arm64',
  'win32-x64',
  'linux-x64',
  'linux-arm64',
  'linux-ia32',
  'linux-arm'
])

function parseArgs(argv) {
  const opts = { platform: process.platform, arch: process.arch, ifMissing: false, softFail: false, force: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--platform') opts.platform = argv[++i]
    else if (a === '--arch') opts.arch = argv[++i]
    else if (a === '--if-missing') opts.ifMissing = true
    else if (a === '--soft-fail') opts.softFail = true
    else if (a === '--force') opts.force = true
  }
  return opts
}

/**
 * 目录命名采用 electron-builder 的 ${os}-${arch}（mac / win / linux），
 * 这样 extraResources 可以直接用 `resources/bin/${os}-${arch}` 按「目标平台」取文件
 * （注意：electron-builder 的 ${platform} 宏展开的是构建机平台，不能用于交叉打包）。
 */
const OS_KEY = { darwin: 'mac', win32: 'win', linux: 'linux' }

export function binDir(platform, arch) {
  return join(ROOT, 'resources', 'bin', `${OS_KEY[platform] ?? platform}-${arch}`)
}

function exeName(name, platform) {
  return platform === 'win32' ? `${name}.exe` : name
}

function isReady(file) {
  try {
    return statSync(file).size > 1024 * 1024
  } catch {
    return false
  }
}

async function download(url, dest, { gunzip }) {
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${res.statusText} <- ${url}`)

  const total = Number(res.headers.get('content-length')) || 0
  let received = 0
  let lastPrint = 0
  const progress = new Transform({
    transform(chunk, _enc, cb) {
      received += chunk.length
      const now = Date.now()
      if (process.stdout.isTTY && now - lastPrint > 200) {
        lastPrint = now
        const pct = total ? ((received / total) * 100).toFixed(1) + '%' : `${(received / 1e6).toFixed(1)}MB`
        process.stdout.write(`\r    ${pct}   `)
      }
      cb(null, chunk)
    }
  })

  const tmp = `${dest}.download`
  rmSync(tmp, { force: true })
  const stages = [Readable.fromWeb(res.body), progress]
  if (gunzip) stages.push(createGunzip())
  stages.push(createWriteStream(tmp))
  await pipeline(...stages)
  if (process.stdout.isTTY) process.stdout.write('\r')
  renameSync(tmp, dest)
}

export async function fetchFfmpeg({ platform, arch, ifMissing = false, force = false } = {}) {
  platform ||= process.platform
  arch ||= process.arch
  const key = `${platform}-${arch}`
  if (!SUPPORTED.has(key)) {
    throw new Error(`ffmpeg-static ${RELEASE} 未提供 ${key} 的二进制，支持：${[...SUPPORTED].join(', ')}`)
  }

  const dir = binDir(platform, arch)
  mkdirSync(dir, { recursive: true })
  const targets = ['ffmpeg', 'ffprobe'].map((name) => ({ name, file: join(dir, exeName(name, platform)) }))

  // 默认幂等：已存在则跳过（--if-missing 仅为语义标记），--force 强制重新下载
  if (!force && targets.every((t) => isReady(t.file))) {
    if (ifMissing) console.log(`[fetch-ffmpeg] ${key} 已存在，跳过（--force 可强制重新下载）`)
    return dir
  }

  for (const t of targets) {
    if (!force && isReady(t.file)) continue
    const url = `${BASE}/${RELEASE}/${t.name}-${key}.gz`
    console.log(`[fetch-ffmpeg] 下载 ${t.name} (${key})\n    ${url}`)
    await download(url, t.file, { gunzip: true })
    if (platform !== 'win32') chmodSync(t.file, 0o755)
  }

  const license = join(dir, 'LICENSE')
  if (!existsSync(license)) {
    try {
      await download(`${BASE}/${RELEASE}/${key}.LICENSE`, license, { gunzip: false })
    } catch (err) {
      console.warn(`[fetch-ffmpeg] LICENSE 下载失败（可忽略）：${err.message}`)
    }
  }
  console.log(`[fetch-ffmpeg] 完成 -> ${dir}`)
  return dir
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const opts = parseArgs(process.argv.slice(2))
  fetchFfmpeg(opts).catch((err) => {
    console.error(`[fetch-ffmpeg] 失败：${err.message}`)
    console.error(
      '  可设置镜像后重试：FFMPEG_BINARIES_URL=https://registry.npmmirror.com/-/binary/ffmpeg-static npm run fetch:ffmpeg'
    )
    process.exit(opts.softFail ? 0 : 1)
  })
}
