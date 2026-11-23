/**
 * 应用与系统：系统信息卡片 + 已安装应用（图标懒加载、搜索、一键启动）+ 外链打开演示。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { formatBytes, humanDuration } from '@shared/time'
import type { InstalledApp, SystemInfo } from '@shared/types'
import { Icon } from '../../components/Icon'
import { invoke } from '../../lib/api'
import { toastError, useApp } from '../../store/app-store'

/** 进入可视区域后才请求图标，避免一次性为数百个应用取图标 */
function AppIcon({ path }: { path: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    let cancelled = false
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        io.disconnect()
        invoke('apps.icon', { path })
          .then((url) => !cancelled && setSrc(url))
          .catch(() => undefined)
      }
    })
    io.observe(el)
    return () => {
      cancelled = true
      io.disconnect()
    }
  }, [path])
  return (
    <div ref={ref} className="app-icon">
      {src ? <img src={src} alt="" /> : <Icon name="grid" size={22} />}
    </div>
  )
}

export default function AppsPage() {
  const [info, setInfo] = useState<SystemInfo | null>(null)
  const [apps, setApps] = useState<InstalledApp[]>([])
  const [loading, setLoading] = useState(false)
  const [query, setQuery] = useState('')
  const [url, setUrl] = useState('https://www.electronjs.org')

  const loadApps = async (refresh = false): Promise<void> => {
    setLoading(true)
    try {
      setApps(await invoke('apps.list', { refresh }))
    } catch (err) {
      toastError('读取应用列表失败', err)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    invoke('system.info')
      .then(setInfo)
      .catch((err) => toastError('读取系统信息失败', err))
    void loadApps()
  }, [])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return q ? apps.filter((a) => a.name.toLowerCase().includes(q)) : apps
  }, [apps, query])

  const launch = async (app: InstalledApp): Promise<void> => {
    try {
      await invoke('apps.launch', { path: app.path })
      useApp.getState().toast({ kind: 'success', title: `已启动 ${app.name}` })
    } catch (err) {
      toastError(`启动 ${app.name} 失败`, err)
    }
  }

  return (
    <div className="page apps-page">
      <header className="page-head">
        <h1>应用与系统</h1>
      </header>

      {info && (
        <div className="cards">
          <div className="card">
            <div className="card-title">
              <Icon name="monitor" size={16} /> 操作系统
            </div>
            <div className="card-value">
              {info.os.platform} {info.os.arch}
            </div>
            <div className="muted small">{info.os.version || info.os.release}</div>
            <div className="muted small">已运行 {humanDuration(info.os.uptimeSec)}</div>
          </div>
          <div className="card">
            <div className="card-title">
              <Icon name="cpu" size={16} /> 处理器
            </div>
            <div className="card-value">{info.cpu.cores} 核</div>
            <div className="muted small ellipsis" title={info.cpu.model}>
              {info.cpu.model}
            </div>
            <div className="muted small">负载 {info.cpu.loadavg.join(' / ')}</div>
          </div>
          <div className="card">
            <div className="card-title">
              <Icon name="drive" size={16} /> 内存
            </div>
            <div className="card-value">{formatBytes(info.memory.totalBytes)}</div>
            <div className="progress">
              <div
                className="progress-bar"
                style={{ width: `${(1 - info.memory.freeBytes / info.memory.totalBytes) * 100}%` }}
              />
            </div>
            {/* os.freemem() 不含系统可回收的缓存（macOS 上通常偏小），因此标注为「空闲」而非「可用」 */}
            <div className="muted small">空闲 {formatBytes(info.memory.freeBytes)}（不含系统缓存）</div>
          </div>
          <div className="card">
            <div className="card-title">
              <Icon name="monitor" size={16} /> 显示器
            </div>
            <div className="card-value">{info.displays.length} 个</div>
            {info.displays.map((d) => (
              <div key={d.id} className="muted small">
                {d.width}×{d.height} @{d.scaleFactor}x {d.primary ? '（主）' : ''}
              </div>
            ))}
          </div>
        </div>
      )}

      <section className="panel">
        <div className="panel-head">
          <h3>
            已安装的应用 <span className="count">{apps.length}</span>
          </h3>
          <div className="row gap-sm">
            <input
              className="input sm"
              placeholder="搜索应用…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button className="btn sm" onClick={() => void loadApps(true)} disabled={loading}>
              <Icon name="refresh" size={14} /> {loading ? '扫描中…' : '重新扫描'}
            </button>
          </div>
        </div>
        <div className="app-grid" data-testid="app-grid">
          {filtered.map((a) => (
            <button
              key={a.path}
              className="app-card"
              onDoubleClick={() => void launch(a)}
              title={`${a.target ?? a.path}\n双击启动`}
            >
              <AppIcon path={a.path} />
              <span className="app-name">{a.name}</span>
              <span className="app-launch" onClick={() => void launch(a)}>
                启动
              </span>
            </button>
          ))}
          {!loading && filtered.length === 0 && <div className="empty-hint">没有找到应用</div>}
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h3>打开外部链接</h3>
        </div>
        <div className="panel-body row gap-sm">
          <input className="input grow mono" value={url} onChange={(e) => setUrl(e.target.value)} />
          <button
            className="btn"
            onClick={() => void invoke('shell.openExternal', { url }).catch((err) => toastError('无法打开链接', err))}
          >
            <Icon name="external" size={14} /> 用系统浏览器打开
          </button>
        </div>
        <p className="panel-body muted small">首次使用会弹出权限确认（打开外部链接），可在 设置 → 权限管理 中修改。</p>
      </section>
    </div>
  )
}
