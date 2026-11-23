#!/usr/bin/env node
/**
 * 生成应用图标与托盘图标（纯 Node 实现的矢量光栅化 + PNG 编码，无第三方依赖）：
 *   build/icon.png                    1024×1024，electron-builder 据此生成 .icns / .ico
 *   resources/icons/icon.png          512×512，Windows / Linux 窗口图标
 *   resources/icons/tray(@2x).png     Windows / Linux 托盘（彩色）
 *   resources/icons/trayTemplate(@2x).png  macOS 菜单栏模板图（黑色 + alpha，系统自动反色）
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// ───────────── PNG 编码 ─────────────
const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc32(buf) {
  let c = 0xffffffff
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}
function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size)
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

// ───────────── 几何（坐标均为 0~1 的归一化值） ─────────────
function inRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false
  const cx = Math.min(Math.max(x, x0 + r), x1 - r)
  const cy = Math.min(Math.max(y, y0 + r), y1 - r)
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r
}
function inTriangle(x, y, [ax, ay], [bx, by], [cx, cy]) {
  const s = (px, py, qx, qy, rx, ry) => (px - rx) * (qy - ry) - (qx - rx) * (py - ry)
  const d1 = s(x, y, ax, ay, bx, by)
  const d2 = s(x, y, bx, by, cx, cy)
  const d3 = s(x, y, cx, cy, ax, ay)
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0))
}
function inRing(x, y, cx, cy, r0, r1) {
  const d = Math.hypot(x - cx, y - cy)
  return d >= r0 && d <= r1
}

/** 4×4 超采样光栅化：shade(x, y) 返回 [r,g,b,a] 或 null */
function render(size, shade) {
  const out = Buffer.alloc(size * size * 4)
  const S = 4
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (let sy = 0; sy < S; sy++) {
        for (let sx = 0; sx < S; sx++) {
          const c = shade((px + (sx + 0.5) / S) / size, (py + (sy + 0.5) / S) / size)
          if (!c) continue
          const ca = c[3] / 255
          r += c[0] * ca
          g += c[1] * ca
          b += c[2] * ca
          a += ca
        }
      }
      const i = (py * size + px) * 4
      const n = S * S
      if (a > 0) {
        out[i] = Math.round(r / a)
        out[i + 1] = Math.round(g / a)
        out[i + 2] = Math.round(b / a)
      }
      out[i + 3] = Math.round((a / n) * 255)
    }
  }
  return out
}

// ───────────── 图形 ─────────────
const PLAY = [
  [0.43, 0.3],
  [0.43, 0.62],
  [0.69, 0.46]
]

/** 应用图标：圆角矩形渐变底 + 白色播放三角 + 底部「多段时间轴」 */
function appIcon(x, y) {
  // macOS 图标网格：1024 画布内 824 的圆角矩形
  if (!inRoundRect(x, y, 0.1, 0.1, 0.9, 0.9, 0.18)) return null
  const t = (x + y - 0.2) / 1.6
  const bg = [Math.round(79 + (139 - 79) * t), Math.round(140 + (92 - 140) * t), Math.round(255 + (246 - 255) * t), 255]
  if (inTriangle(x, y, ...PLAY)) return [255, 255, 255, 255]
  // 时间轴上的三个片段
  const segs = [
    [0.24, 0.42],
    [0.46, 0.6],
    [0.64, 0.76]
  ]
  // 半透明白色需要先与底色混合（光栅器按 alpha 计算覆盖率，不做图层叠加）
  const over = (a) => [0, 1, 2].map((i) => Math.round(bg[i] + (255 - bg[i]) * a)).concat(255)
  if (y >= 0.71 && y <= 0.77) {
    for (const [s0, s1] of segs) if (inRoundRect(x, y, s0, 0.71, s1, 0.77, 0.025)) return over(1)
    if (x >= 0.24 && x <= 0.76 && y >= 0.732 && y <= 0.748) return over(0.35)
  }
  return bg
}

/** 托盘图标：圆环 + 播放三角 */
function trayGlyph(color) {
  return (x, y) => {
    if (inRing(x, y, 0.5, 0.5, 0.36, 0.47)) return color
    if (inTriangle(x, y, [0.41, 0.31], [0.41, 0.69], [0.71, 0.5])) return color
    return null
  }
}

function write(rel, size, shade) {
  const file = join(ROOT, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, encodePng(size, render(size, shade)))
  console.log(`[gen-icons] ${rel} (${size}×${size})`)
}

write('build/icon.png', 1024, appIcon)
write('resources/icons/icon.png', 512, appIcon)
write('resources/icons/tray.png', 32, trayGlyph([79, 140, 255, 255]))
write('resources/icons/tray@2x.png', 64, trayGlyph([79, 140, 255, 255]))
write('resources/icons/trayTemplate.png', 16, trayGlyph([0, 0, 0, 255]))
write('resources/icons/trayTemplate@2x.png', 32, trayGlyph([0, 0, 0, 255]))
