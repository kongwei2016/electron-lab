/**
 * 设置：常规 / 剪辑 / 权限管理 / 浏览器集成 / 更新 / 高级 / 关于。
 * 开关与下拉框即时保存；文本框失焦或回车保存（避免输入过程中反复校验失败）。
 */
import { useEffect, useState, type ReactNode } from 'react'
import { DEEP_LINK_SCHEME } from '@shared/constants'
import type { DeepPartial, Settings } from '@shared/settings'
import { formatBytes } from '@shared/time'
import type { PermissionState, PermissionView } from '@shared/types'
import { Icon } from '../../components/Icon'
import { invoke } from '../../lib/api'
import { toastError, useApp } from '../../store/app-store'

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="panel settings-section">
      <div className="panel-head">
        <h3>{title}</h3>
      </div>
      <div className="settings-body">{children}</div>
    </section>
  )
}

function Row({ label, help, children }: { label: string; help?: ReactNode; children: ReactNode }) {
  return (
    <div className="setting-row">
      <div className="setting-label">
        <div>{label}</div>
        {help ? <div className="muted small">{help}</div> : null}
      </div>
      <div className="setting-control">{children}</div>
    </div>
  )
}

function Toggle({ checked, onChange, testId }: { checked: boolean; onChange: (v: boolean) => void; testId?: string }) {
  return (
    <label className="toggle" data-testid={testId}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="toggle-track" />
    </label>
  )
}

/** 文本类配置：本地编辑，失焦 / 回车时提交 */
function TextSetting({
  value,
  onCommit,
  placeholder,
  mono = true
}: {
  value: string
  onCommit: (v: string) => void
  placeholder?: string
  mono?: boolean
}) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  return (
    <input
      className={`input ${mono ? 'mono' : ''}`}
      value={draft}
      placeholder={placeholder}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => draft !== value && onCommit(draft.trim())}
      onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
    />
  )
}

const PERM_LABEL: Record<PermissionState, string> = { granted: '允许', prompt: '每次询问', denied: '拒绝' }
const RISK_LABEL = { low: '低', medium: '中', high: '高' } as const

const NAV = [
  ['general', '常规'],
  ['editor', '剪辑'],
  ['permissions', '权限管理'],
  ['browser', '浏览器集成'],
  ['update', '更新'],
  ['advanced', '高级'],
  ['about', '关于']
] as const

export default function SettingsPage() {
  const settings = useApp((s) => s.settings)
  const appInfo = useApp((s) => s.appInfo)
  const service = useApp((s) => s.service)
  const update = useApp((s) => s.update)
  const restartRequired = useApp((s) => s.restartRequired)
  const save = useApp((s) => s.updateSettings)
  const [perms, setPerms] = useState<PermissionView[]>([])

  useEffect(() => {
    invoke('permissions.list')
      .then(setPerms)
      .catch((err) => toastError('读取权限失败', err))
  }, [])

  if (!settings) return <div className="page">加载中…</div>
  const s = settings
  const set = (patch: DeepPartial<Settings>): void => void save(patch)

  const pickDir = async (title: string): Promise<string | null> => {
    const r = await invoke('dialog.openFiles', { title, directory: true }).catch((err) => {
      toastError('选择目录失败', err)
      return [] as string[]
    })
    return r[0] ?? null
  }

  const setPerm = async (key: PermissionView['key'], state: PermissionState): Promise<void> => {
    try {
      setPerms(await invoke('permissions.set', { key, state }))
    } catch (err) {
      toastError('修改权限失败', err)
    }
  }

  const updateText = (() => {
    switch (update.state) {
      case 'idle':
        return '尚未检查'
      case 'disabled':
        return update.reason
      case 'checking':
        return '正在检查更新…'
      case 'available':
        return `发现新版本 ${update.version}`
      case 'not-available':
        return `已是最新版本（${update.version}）`
      case 'downloading':
        return `正在下载 ${update.percent}%（${formatBytes(update.bytesPerSecond)}/s）`
      case 'downloaded':
        return `新版本 ${update.version} 已下载，重启即可安装`
      case 'error':
        return `更新失败：${update.message}`
    }
  })()

  return (
    <div className="page settings-page">
      <header className="page-head">
        <h1>设置</h1>
        <button
          className="btn sm"
          onClick={() =>
            void invoke('settings.reset')
              .then((next) => {
                useApp.getState().setSettings(next)
                useApp.getState().toast({ kind: 'success', title: '已恢复默认设置' })
              })
              .catch((err) => toastError('重置失败', err))
          }
        >
          恢复默认
        </button>
      </header>

      {restartRequired && (
        <div className="banner warning">
          <Icon name="info" size={16} /> 部分设置需要重启应用后生效
          <button className="btn sm" onClick={() => void invoke('app.relaunch')}>
            立即重启
          </button>
        </div>
      )}

      <div className="settings-layout">
        <nav className="settings-nav">
          {NAV.map(([id, label]) => (
            <a
              key={id}
              href={`#${id}`}
              onClick={(e) => {
                e.preventDefault()
                document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
              }}
            >
              {label}
            </a>
          ))}
        </nav>

        <div className="settings-content">
          <Section id="general" title="常规">
            <Row label="外观主题">
              <select
                className="select"
                value={s.general.theme}
                onChange={(e) => set({ general: { theme: e.target.value as Settings['general']['theme'] } })}
                data-testid="theme-select"
              >
                <option value="system">跟随系统</option>
                <option value="light">浅色</option>
                <option value="dark">深色</option>
              </select>
            </Row>
            <Row label="开机自动启动" help="仅安装版生效">
              <Toggle checked={s.general.launchAtLogin} onChange={(v) => set({ general: { launchAtLogin: v } })} />
            </Row>
            <Row label="关闭窗口时最小化到托盘">
              <Toggle checked={s.general.closeToTray} onChange={(v) => set({ general: { closeToTray: v } })} />
            </Row>
            <Row label="启动时恢复上次的工程">
              <Toggle
                checked={s.general.restoreLastProject}
                onChange={(v) => set({ general: { restoreLastProject: v } })}
              />
            </Row>
          </Section>

          <Section id="editor" title="剪辑">
            <Row
              label="默认导出目录"
              help={s.editor.exportDir ? undefined : `未设置时使用：${appInfo?.paths.videos ?? ''}`}
            >
              <div className="row gap-sm">
                <TextSetting value={s.editor.exportDir} onCommit={(v) => set({ editor: { exportDir: v } })} />
                <button
                  className="btn sm"
                  onClick={async () => {
                    const dir = await pickDir('选择默认导出目录')
                    if (dir) set({ editor: { exportDir: dir } })
                  }}
                >
                  选择…
                </button>
              </div>
            </Row>
            <Row label="默认导出模式">
              <select
                className="select"
                value={s.editor.exportMode}
                onChange={(e) => set({ editor: { exportMode: e.target.value as 'fast' | 'precise' } })}
              >
                <option value="precise">精确（重新编码）</option>
                <option value="fast">快速（流复制）</option>
              </select>
            </Row>
            <Row label="默认编码器" help={`可用硬件编码器：${appInfo?.ffmpeg.hardwareEncoders.join(', ') || '无'}`}>
              <select
                className="select"
                value={s.editor.encoder}
                onChange={(e) => set({ editor: { encoder: e.target.value as 'libx264' | 'hardware' } })}
              >
                <option value="libx264">CPU（x264）</option>
                <option value="hardware">硬件加速</option>
              </select>
            </Row>
            <Row label={`默认画质 CRF ${s.editor.crf}`} help="14~35，数值越小画质越高、文件越大">
              <input
                type="range"
                min={14}
                max={35}
                value={s.editor.crf}
                onChange={(e) => set({ editor: { crf: Number(e.target.value) } })}
              />
            </Row>
            <Row label="编码速度">
              <select
                className="select"
                value={s.editor.preset}
                onChange={(e) => set({ editor: { preset: e.target.value as Settings['editor']['preset'] } })}
              >
                {['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow'].map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </select>
            </Row>
            <Row label="时间轴缩略图数量" help="8~60，越多越精细，生成越慢">
              <input
                className="input num"
                type="number"
                min={8}
                max={60}
                value={s.editor.thumbnailCount}
                onChange={(e) => {
                  const v = Number(e.target.value)
                  if (v >= 8 && v <= 60) set({ editor: { thumbnailCount: v } })
                }}
              />
            </Row>
            <Row label="显示音频波形">
              <Toggle checked={s.editor.showWaveform} onChange={(v) => set({ editor: { showWaveform: v } })} />
            </Row>
          </Section>

          <Section id="permissions" title="权限管理">
            <p className="muted small">
              敏感操作需要授权。选择「每次询问」时会弹出系统对话框，勾选「记住我的选择」后保存在本地。
            </p>
            <div className="perm-list" data-testid="perm-list">
              {perms.map((p) => (
                <div key={p.key} className="perm-row">
                  <div className="perm-info">
                    <div>
                      {p.title} <span className={`risk ${p.risk}`}>风险 {RISK_LABEL[p.risk]}</span>
                      {p.sessionGranted && <span className="tag">本次会话已授权</span>}
                    </div>
                    <div className="muted small">
                      {p.description} · <code>{p.key}</code>
                    </div>
                  </div>
                  <div className="segmented sm">
                    {(['granted', 'prompt', 'denied'] as const).map((st) => (
                      <button
                        key={st}
                        className={p.state === st ? 'active' : ''}
                        onClick={() => void setPerm(p.key, st)}
                      >
                        {PERM_LABEL[st]}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            <div className="row gap-sm">
              <button
                className="btn sm"
                onClick={() =>
                  void invoke('permissions.reset')
                    .then(setPerms)
                    .catch((err) => toastError('重置失败', err))
                }
              >
                重置所有权限
              </button>
            </div>
            <Row
              label="严格目录模式"
              help="开启后，文件操作只能在下方「允许的目录」内进行（敏感目录与系统目录始终受保护）"
            >
              <Toggle
                checked={s.security.strictPathScope}
                onChange={(v) => set({ security: { strictPathScope: v } })}
              />
            </Row>
            <Row label="允许的目录">
              <div className="stack">
                {s.security.allowedRoots.map((r) => (
                  <div key={r} className="row gap-sm">
                    <code className="grow ellipsis">{r}</code>
                    <button
                      className="icon-btn danger"
                      onClick={() =>
                        set({ security: { allowedRoots: s.security.allowedRoots.filter((x) => x !== r) } })
                      }
                    >
                      <Icon name="x" size={14} />
                    </button>
                  </div>
                ))}
                <button
                  className="btn sm"
                  onClick={async () => {
                    const dir = await pickDir('添加允许访问的目录')
                    if (dir && !s.security.allowedRoots.includes(dir)) {
                      set({ security: { allowedRoots: [...s.security.allowedRoots, dir] } })
                    }
                  }}
                >
                  <Icon name="plus" size={14} /> 添加目录
                </button>
              </div>
            </Row>
          </Section>

          <Section id="browser" title="浏览器集成">
            <Row label="自定义协议" help="在浏览器中点击以下链接即可唤起客户端（需安装版；开发模式下 Windows 也可用）">
              <div className="stack">
                <code>{DEEP_LINK_SCHEME}://open?path=&lt;视频绝对路径&gt;</code>
                <code>{DEEP_LINK_SCHEME}://navigate?page=settings</code>
                <span className="muted small">仓库 docs/browser-integration.html 提供了完整的网页示例</span>
              </div>
            </Row>
            <Row
              label="本地 HTTP 桥"
              help={
                service.bridgePort
                  ? `运行中：http://127.0.0.1:${service.bridgePort}/api/ping`
                  : '网页可通过它探测客户端是否运行、请求打开文件'
              }
            >
              <Toggle checked={s.bridge.enabled} onChange={(v) => set({ bridge: { enabled: v } })} />
            </Row>
            <Row label="端口">
              <input
                className="input num"
                type="number"
                min={1024}
                max={65535}
                defaultValue={s.bridge.port}
                onBlur={(e) => {
                  const v = Number(e.target.value)
                  if (v !== s.bridge.port) set({ bridge: { port: v } })
                }}
              />
            </Row>
            <Row label="允许的网页来源（Origin）" help="每行一个；null 表示本地打开的 HTML 文件">
              <textarea
                className="input mono"
                rows={3}
                defaultValue={s.bridge.allowedOrigins.join('\n')}
                onBlur={(e) =>
                  set({
                    bridge: {
                      allowedOrigins: e.target.value
                        .split('\n')
                        .map((x) => x.trim())
                        .filter(Boolean)
                    }
                  })
                }
              />
            </Row>
          </Section>

          <Section id="update" title="更新">
            <div className="update-box" data-testid="update-status">
              <div>
                <div className="update-text">{updateText}</div>
                <div className="muted small">当前版本 {appInfo?.version}</div>
                {update.state === 'downloading' && (
                  <div className="progress">
                    <div className="progress-bar" style={{ width: `${update.percent}%` }} />
                  </div>
                )}
              </div>
              <div className="row gap-sm">
                <button
                  className="btn sm"
                  disabled={update.state === 'checking' || update.state === 'downloading'}
                  onClick={() => void invoke('updater.check').catch((err) => toastError('检查更新失败', err))}
                >
                  检查更新
                </button>
                {update.state === 'available' && (
                  <button className="btn sm primary" onClick={() => void invoke('updater.download')}>
                    下载更新
                  </button>
                )}
                {update.state === 'downloaded' && (
                  <button className="btn sm primary" onClick={() => void invoke('updater.install')}>
                    重启并安装
                  </button>
                )}
              </div>
            </div>
            <Row label="启动时自动检查更新">
              <Toggle checked={s.update.autoCheck} onChange={(v) => set({ update: { autoCheck: v } })} />
            </Row>
            <Row label="发现更新后自动下载">
              <Toggle checked={s.update.autoDownload} onChange={(v) => set({ update: { autoDownload: v } })} />
            </Row>
            <Row label="接收测试版">
              <Toggle checked={s.update.allowPrerelease} onChange={(v) => set({ update: { allowPrerelease: v } })} />
            </Row>
            <Row label="自定义更新地址" help="generic 服务器地址，留空使用安装包内置配置">
              <TextSetting
                value={s.update.feedUrl}
                placeholder="https://updates.example.com/electron-lab/"
                onCommit={(v) => set({ update: { feedUrl: v } })}
              />
            </Row>
          </Section>

          <Section id="advanced" title="高级">
            <Row label="硬件加速" help="遇到花屏、黑屏等显卡兼容问题时可关闭（重启生效）">
              <Toggle
                checked={s.advanced.hardwareAcceleration}
                onChange={(v) => set({ advanced: { hardwareAcceleration: v } })}
              />
            </Row>
            <Row
              label="FFmpeg 路径"
              help={`当前：${appInfo?.ffmpeg.ffmpegPath ?? '未找到'}（${appInfo?.ffmpeg.version ?? '-'}）`}
            >
              <TextSetting
                value={s.advanced.ffmpegPath}
                placeholder="留空使用内置版本"
                onCommit={(v) => set({ advanced: { ffmpegPath: v } })}
              />
            </Row>
            <Row label="FFprobe 路径">
              <TextSetting
                value={s.advanced.ffprobePath}
                placeholder="留空使用内置版本"
                onCommit={(v) => set({ advanced: { ffprobePath: v } })}
              />
            </Row>
            <Row label="同时运行的导出任务数">
              <select
                className="select"
                value={s.advanced.maxConcurrentTasks}
                onChange={(e) => set({ advanced: { maxConcurrentTasks: Number(e.target.value) } })}
              >
                {[1, 2, 3, 4].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </Row>
            <Row label="日志级别">
              <select
                className="select"
                value={s.advanced.logLevel}
                onChange={(e) => set({ advanced: { logLevel: e.target.value as Settings['advanced']['logLevel'] } })}
              >
                {['debug', 'info', 'warn', 'error'].map((l) => (
                  <option key={l}>{l}</option>
                ))}
              </select>
            </Row>
            <Row label="异常上报地址" help="设置后，异常记录会以 JSON POST 到该地址（类似 Sentry DSN）">
              <TextSetting
                value={s.advanced.errorReportUrl}
                placeholder="https://monitor.example.com/api/errors"
                onCommit={(v) => set({ advanced: { errorReportUrl: v } })}
              />
            </Row>
            <Row label="崩溃转储上传地址" help="Crashpad minidump 上传地址（重启生效）">
              <TextSetting
                value={s.advanced.crashReportUrl}
                placeholder="https://monitor.example.com/api/minidump"
                onCommit={(v) => set({ advanced: { crashReportUrl: v } })}
              />
            </Row>
          </Section>

          <Section id="about" title="关于">
            {appInfo && (
              <div className="about-grid mono small">
                <span>版本</span>
                <span>
                  {appInfo.name} {appInfo.version}（{appInfo.isPackaged ? '安装版' : '开发版'}）
                </span>
                <span>运行时</span>
                <span>
                  Electron {appInfo.versions.electron} · Chromium {appInfo.versions.chrome} · Node{' '}
                  {appInfo.versions.node}
                </span>
                <span>平台</span>
                <span>
                  {appInfo.platform}-{appInfo.arch} · {appInfo.locale}
                </span>
                {(
                  [
                    ['数据目录', appInfo.paths.userData],
                    ['日志目录', appInfo.paths.logs],
                    ['媒体缓存', appInfo.paths.cache],
                    ['崩溃转储', appInfo.paths.crashDumps]
                  ] as const
                ).map(([label, p]) => (
                  <PathRow key={label} label={label} path={p} />
                ))}
              </div>
            )}
          </Section>
        </div>
      </div>
    </div>
  )
}

function PathRow({ label, path }: { label: string; path: string }) {
  return (
    <>
      <span>{label}</span>
      <span className="row gap-sm">
        <span className="ellipsis grow" title={path}>
          {path}
        </span>
        <button
          className="link small"
          onClick={() => void invoke('shell.openPath', { path }).catch((err) => toastError('打开失败', err))}
        >
          打开
        </button>
      </span>
    </>
  )
}
