import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { applySettingsPatch, DEFAULT_SETTINGS, diffSettings, mergeKnown, repairSettings } from '@shared/settings'
import { MediaAccess } from '../../src/main/security/media-access'
import {
  defaultGuardConfig,
  isInside,
  isNetworkPath,
  PathGuard,
  type PathGuardConfig
} from '../../src/main/security/path-guard'
import { mimeType, parseRange } from '../../src/main/protocols/range'

describe('配置 schema', () => {
  it('非法 / 缺失字段逐项回退默认值，合法字段保留', () => {
    const { settings, repaired } = repairSettings({
      general: { theme: 'neon', closeToTray: true },
      editor: { crf: 99 },
      bridge: { allowedOrigins: ['ok', 42] },
      unknownSection: { x: 1 }
    })
    expect(settings.general.theme).toBe('system')
    expect(settings.general.closeToTray).toBe(true)
    expect(settings.editor.crf).toBe(DEFAULT_SETTINGS.editor.crf)
    expect(settings.bridge.allowedOrigins).toEqual(DEFAULT_SETTINGS.bridge.allowedOrigins)
    expect(repaired).toEqual(expect.arrayContaining(['general.theme', 'editor.crf', 'bridge.allowedOrigins']))
    expect('unknownSection' in settings).toBe(false)
  })

  it('完全损坏的输入得到默认配置', () => {
    expect(repairSettings('garbage').settings).toEqual(DEFAULT_SETTINGS)
  })

  it('补丁合并：合法值生效，非法值抛错', () => {
    const next = applySettingsPatch(DEFAULT_SETTINGS, { editor: { crf: 18 } })
    expect(next.editor.crf).toBe(18)
    expect(next.editor.preset).toBe(DEFAULT_SETTINGS.editor.preset)
    expect(() => applySettingsPatch(DEFAULT_SETTINGS, { update: { feedUrl: 'ftp://x' } })).toThrow()
    expect(() => applySettingsPatch(DEFAULT_SETTINGS, { bridge: { port: 80 } })).toThrow()
  })

  it('diffSettings 返回变化的叶子路径；mergeKnown 丢弃未知键', () => {
    const next = applySettingsPatch(DEFAULT_SETTINGS, { general: { theme: 'dark' }, editor: { crf: 22 } })
    expect(diffSettings(DEFAULT_SETTINGS, next).sort()).toEqual(['editor.crf', 'general.theme'])
    expect(mergeKnown({ a: 1, b: { c: 2 } }, { b: { c: 3, d: 4 }, e: 5 })).toEqual({ a: 1, b: { c: 3 } })
  })
})

describe('路径访问控制 PathGuard', () => {
  it('isInside：子路径判断，Windows / macOS 大小写不敏感', () => {
    expect(isInside('/a/b/c', '/a/b', 'linux')).toBe(true)
    expect(isInside('/a/bc', '/a/b', 'linux')).toBe(false)
    expect(isInside('/A/B/c', '/a/b', 'darwin')).toBe(true)
    expect(isInside('/A/B/c', '/a/b', 'linux')).toBe(false)
    expect(isInside('C:\\Windows\\System32', 'c:\\windows', 'win32')).toBe(true)
    expect(isInside('D:\\data', 'C:\\', 'win32')).toBe(false)
  })

  it('isNetworkPath', () => {
    expect(isNetworkPath('\\\\server\\share', 'win32')).toBe(true)
    expect(isNetworkPath('C:\\x', 'win32')).toBe(false)
    expect(isNetworkPath('//server/share', 'linux')).toBe(true)
  })

  const winCfg: PathGuardConfig = {
    platform: 'win32',
    home: 'C:\\Users\\me',
    ...defaultGuardConfig(
      'win32',
      'C:\\Users\\me',
      { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' },
      'C:\\Users\\me\\AppData\\Roaming\\ElectronLab'
    ),
    strict: false,
    allowedRoots: []
  }
  const guard = new PathGuard(() => winCfg)

  it('敏感目录读写均禁止', () => {
    expect(() => guard.assertAllowed('C:\\Users\\me\\.ssh\\id_rsa', 'read')).toThrow(/敏感/)
    expect(() => guard.assertAllowed('C:\\Users\\me\\AppData\\Roaming\\Microsoft\\Credentials\\x', 'read')).toThrow()
  })

  it('系统目录与应用私有目录只读', () => {
    expect(() => guard.assertAllowed('C:\\Windows\\notepad.exe', 'read')).not.toThrow()
    expect(() => guard.assertAllowed('C:\\Windows\\evil.dll', 'write')).toThrow(/禁止修改/)
    expect(() =>
      guard.assertAllowed('C:\\Users\\me\\AppData\\Roaming\\ElectronLab\\permissions.json', 'write')
    ).toThrow()
    expect(() => guard.assertAllowed('C:\\Users\\me\\Videos\\a.mp4', 'write')).not.toThrow()
  })

  it('严格模式只允许白名单目录', () => {
    const strict = new PathGuard(() => ({ ...winCfg, strict: true, allowedRoots: ['D:\\Work'] }))
    expect(() => strict.assertAllowed('D:\\work\\a.mp4', 'write')).not.toThrow()
    expect(() => strict.assertAllowed('C:\\Users\\me\\a.mp4', 'read')).toThrow(/严格/)
  })

  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'guard-')))
  afterAll(() => rmSync(tmp, { recursive: true, force: true }))

  it('拒绝相对路径 / NUL / 外部来源的网络路径', async () => {
    const g = new PathGuard(() => ({ ...winCfg, platform: process.platform, sensitive: [], readOnly: [] }))
    await expect(g.check('relative/a.mp4', 'read')).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await expect(g.check(`${tmp}/a\0b`, 'read')).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    if (process.platform !== 'win32') {
      await expect(g.check('//server/share/a.mp4', 'read', { external: true })).rejects.toMatchObject({
        code: 'PATH_NOT_ALLOWED'
      })
    }
  })

  it.skipIf(process.platform === 'win32')('解析符号链接，防止借软链逃逸到敏感目录', async () => {
    const secret = join(tmp, 'secret')
    mkdirSync(secret)
    symlinkSync(secret, join(tmp, 'innocent-link'))
    const g = new PathGuard(() => ({
      platform: process.platform,
      home: tmp,
      sensitive: [secret],
      readOnly: [],
      strict: false,
      allowedRoots: []
    }))
    await expect(g.check(join(tmp, 'innocent-link', 'key.pem'), 'read')).rejects.toMatchObject({
      code: 'PATH_NOT_ALLOWED'
    })
    await expect(g.check(join(tmp, 'new-folder', 'x.txt'), 'write')).resolves.toBe(join(tmp, 'new-folder', 'x.txt'))
  })
})

describe('媒体协议白名单与 Range', () => {
  it('只允许已导入文件与缓存目录', () => {
    const access = new MediaAccess('darwin')
    access.allowFile('/Users/me/Movies/A.mp4')
    access.allowRoot('/Users/me/Library/Caches/ElectronLab')
    expect(access.isAllowed('/users/me/movies/a.mp4')).toBe(true)
    expect(access.isAllowed('/Users/me/Library/Caches/ElectronLab/thumbs/1.jpg')).toBe(true)
    expect(access.isAllowed('/etc/passwd')).toBe(false)
    expect(access.isAllowed('/Users/me/Library/Caches/ElectronLab/../../../.ssh/id_rsa')).toBe(false)
  })

  it('parseRange', () => {
    expect(parseRange(null, 100)).toBeNull()
    expect(parseRange('bytes=0-', 100)).toEqual({ start: 0, end: 99 })
    expect(parseRange('bytes=10-19', 100)).toEqual({ start: 10, end: 19 })
    expect(parseRange('bytes=90-200', 100)).toEqual({ start: 90, end: 99 })
    expect(parseRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 })
    expect(parseRange('bytes=100-', 100)).toBe('unsatisfiable')
    expect(parseRange('bytes=5-1', 100)).toBe('unsatisfiable')
    expect(parseRange('items=0-1', 100)).toBeNull()
  })

  it('mimeType', () => {
    expect(mimeType('/a/b.MP4')).toBe('video/mp4')
    expect(mimeType('/a/index.html')).toContain('text/html')
    expect(mimeType('/a/noext')).toBe('application/octet-stream')
  })
})
