/**
 * electron-builder beforePack 钩子：按「目标」平台 / 架构准备 ffmpeg + ffprobe。
 * 例如在 macOS 上执行 --win --x64 时，会下载 Windows x64 的二进制到 resources/bin/win-x64。
 */
const path = require('node:path')
const { pathToFileURL } = require('node:url')

// electron-builder 的 Arch 枚举
const ARCH = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' }

exports.default = async function beforePack(context) {
  const platform = context.electronPlatformName
  const arch = ARCH[context.arch]
  if (arch === 'universal') {
    throw new Error('universal 包需要同时包含 x64 / arm64 的 ffmpeg，请改为分别构建 --x64 与 --arm64')
  }
  const { fetchFfmpeg } = await import(pathToFileURL(path.join(__dirname, 'fetch-ffmpeg.mjs')).href)
  console.log(`  • [before-pack] 准备 ffmpeg：${platform}-${arch}`)
  await fetchFfmpeg({ platform, arch })
}
