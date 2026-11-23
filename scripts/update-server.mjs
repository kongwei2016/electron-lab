#!/usr/bin/env node
/**
 * 本地自动更新服务器（联调 electron-updater 的 generic provider）。
 *
 *   1. 把 package.json 的 version 改为更高版本（如 0.2.0）后执行 npm run dist
 *   2. 把 release/0.2.0 下的 latest*.yml、安装包 / zip、.blockmap 复制到 release/updates
 *   3. npm run update-server，启动旧版本应用 -> 设置 -> 检查更新
 *
 * 支持 Range 请求（electron-updater 的差分下载依赖它）。
 * 用法：node scripts/update-server.mjs [目录=release/updates] [端口=8899]
 */
import { createReadStream, existsSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = resolve(process.argv[2] ?? join(ROOT, 'release', 'updates'))
const port = Number(process.argv[3] ?? 8899)
const TYPES = { '.yml': 'text/yaml', '.yaml': 'text/yaml', '.json': 'application/json', '.zip': 'application/zip' }

if (!existsSync(dir)) {
  console.error(`[update-server] 目录不存在：${dir}`)
  process.exit(1)
}

createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
  const file = normalize(join(dir, decodeURIComponent(url.pathname)))
  const log = (status) =>
    console.log(`[update-server] ${req.method} ${url.pathname} ${status} ${req.headers.range ?? ''}`)
  if (!file.startsWith(dir + sep) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404).end('not found')
    return log(404)
  }
  const size = statSync(file).size
  const type = TYPES[extname(file)] ?? 'application/octet-stream'
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '')
  if (m && (m[1] || m[2])) {
    const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]))
    const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
    res.writeHead(206, {
      'content-type': type,
      'content-length': end - start + 1,
      'content-range': `bytes ${start}-${end}/${size}`,
      'accept-ranges': 'bytes'
    })
    createReadStream(file, { start, end }).pipe(res)
    return log(206)
  }
  res.writeHead(200, { 'content-type': type, 'content-length': size, 'accept-ranges': 'bytes' })
  createReadStream(file).pipe(res)
  log(200)
}).listen(port, '127.0.0.1', () => {
  console.log(`[update-server] http://127.0.0.1:${port}/  ->  ${dir}`)
})
