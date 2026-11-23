import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { JsonStore } from '../../src/main/store/json-store'

interface Data {
  count: number
  name: string
}

let dir: string
let file: string
const defaults = (): Data => ({ count: 0, name: 'default' })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jsonstore-'))
  file = join(dir, 'data.json')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('JsonStore', () => {
  it('首次加载使用默认值，写入后可重新读取', async () => {
    const s = new JsonStore<Data>({ file, version: 1, defaults })
    expect(s.get()).toEqual(defaults())
    s.set({ count: 5, name: 'x' })
    await s.flush()
    const env = JSON.parse(readFileSync(file, 'utf8'))
    expect(env).toMatchObject({ version: 1, data: { count: 5, name: 'x' } })
    expect(new JsonStore<Data>({ file, version: 1, defaults }).get()).toEqual({ count: 5, name: 'x' })
  })

  it('原子写入：不残留临时文件，第二次写入会生成 .bak 备份', async () => {
    const s = new JsonStore<Data>({ file, version: 1, defaults })
    s.set({ count: 1, name: 'a' })
    await s.flush()
    s.set({ count: 2, name: 'b' })
    await s.flush()
    expect(readdirSync(dir).sort()).toEqual(['data.json', 'data.json.bak'])
    expect(JSON.parse(readFileSync(`${file}.bak`, 'utf8')).data.count).toBe(1)
  })

  it('多次 set 合并为一次落盘（防抖）', async () => {
    const s = new JsonStore<Data>({ file, version: 1, defaults, debounceMs: 30 })
    for (let i = 1; i <= 50; i++) s.set((d) => ({ ...d, count: i }))
    expect(existsSync(file)).toBe(false)
    await new Promise((r) => setTimeout(r, 120))
    expect(JSON.parse(readFileSync(file, 'utf8')).data.count).toBe(50)
  })

  it('主文件损坏时从 .bak 恢复，并隔离损坏文件', async () => {
    const s = new JsonStore<Data>({ file, version: 1, defaults })
    s.set({ count: 1, name: 'good' })
    await s.flush()
    s.set({ count: 2, name: 'newer' })
    await s.flush()
    writeFileSync(file, '{ "version": 1, "data": { broken')
    const restored = new JsonStore<Data>({ file, version: 1, defaults })
    expect(restored.get()).toEqual({ count: 1, name: 'good' })
    expect(restored.recovery).toEqual(expect.arrayContaining(['quarantined', 'restored-from-backup']))
    expect(readdirSync(dir).some((n) => n.startsWith('data.json.corrupt-'))).toBe(true)
  })

  it('主文件与备份都损坏时回退默认值', () => {
    writeFileSync(file, 'garbage')
    writeFileSync(`${file}.bak`, 'garbage')
    const s = new JsonStore<Data>({ file, version: 1, defaults })
    expect(s.get()).toEqual(defaults())
    expect(s.recovery).toContain('reset-to-defaults')
  })

  it('按版本逐级迁移（兼容无信封的旧格式）', () => {
    writeFileSync(file, JSON.stringify({ cnt: 7 }))
    const s = new JsonStore<Data>({
      file,
      version: 2,
      defaults,
      migrations: {
        0: (d) => ({ count: (d as { cnt: number }).cnt }),
        1: (d) => ({ ...(d as object), name: 'migrated' })
      }
    })
    expect(s.get()).toEqual({ count: 7, name: 'migrated' })
    expect(s.recovery).toEqual(['migrated-to-v1', 'migrated-to-v2'])
  })

  it('sanitize 抛错视为损坏', () => {
    writeFileSync(file, JSON.stringify({ version: 1, data: { count: 'x' } }))
    const s = new JsonStore<Data>({
      file,
      version: 1,
      defaults,
      sanitize: (d) => {
        if (typeof (d as Data).count !== 'number') throw new Error('invalid')
        return d as Data
      }
    })
    expect(s.get()).toEqual(defaults())
  })

  it('flushSync 在退出前同步写盘', () => {
    const s = new JsonStore<Data>({ file, version: 1, defaults, debounceMs: 10_000 })
    s.set({ count: 9, name: 'sync' })
    s.flushSync()
    expect(JSON.parse(readFileSync(file, 'utf8')).data).toEqual({ count: 9, name: 'sync' })
  })
})
