/**
 * 诊断中心：启动耗时、进程资源、渲染性能（FPS / 长任务 / JS 堆）、异常记录、日志尾部、异常演练。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { DiagnosticsSnapshot, ErrorRecord, SimulateKind } from '@shared/types'
import { Icon } from '../../components/Icon'
import { invoke } from '../../lib/api'
import { toastError, useApp } from '../../store/app-store'

function useVisibleInterval(fn: () => void, ms: number): void {
  const ref = useRef(fn)
  ref.current = fn
  useEffect(() => {
    ref.current()
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') ref.current()
    }, ms)
    return () => clearInterval(id)
  }, [ms])
}

/** 渲染进程性能：FPS（rAF 计数）+ 长任务（PerformanceObserver）+ JS 堆 */
function useRendererPerf(): { fps: number; longTasks: number; heapMB: number | null } {
  const [state, setState] = useState({ fps: 0, longTasks: 0, heapMB: null as number | null })
  useEffect(() => {
    let frames = 0
    let longTasks = 0
    let raf = 0
    const tick = (): void => {
      frames++
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    let observer: PerformanceObserver | null = null
    try {
      observer = new PerformanceObserver((list) => {
        longTasks += list.getEntries().length
      })
      observer.observe({ type: 'longtask', buffered: true })
    } catch {
      observer = null
    }
    const id = setInterval(() => {
      const mem = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory
      setState({ fps: frames, longTasks, heapMB: mem ? Math.round(mem.usedJSHeapSize / 1024 / 1024) : null })
      frames = 0
    }, 1000)
    return () => {
      cancelAnimationFrame(raf)
      clearInterval(id)
      observer?.disconnect()
    }
  }, [])
  return state
}

function Bomb(): never {
  throw new Error('【演练】React 组件渲染异常')
}

const DRILLS: Array<{ kind: SimulateKind; label: string; desc: string }> = [
  { kind: 'main-exception', label: '主进程异常', desc: 'uncaughtException → 记录 + 提示对话框' },
  { kind: 'main-rejection', label: '主进程 Promise 拒绝', desc: 'unhandledRejection → 记录' },
  { kind: 'renderer-crash', label: '渲染进程崩溃', desc: 'render-process-gone → 自动重载页面' },
  { kind: 'renderer-hang', label: '页面卡死 8 秒', desc: 'unresponsive → 提示等待或重载' },
  { kind: 'service-exception', label: '本地服务异常', desc: '服务内 uncaughtException → 上报主进程' },
  { kind: 'service-crash', label: '本地服务崩溃', desc: '进程退出 → 指数退避自动重启' }
]

export default function DiagnosticsPage() {
  const [snap, setSnap] = useState<DiagnosticsSnapshot | null>(null)
  const [errors, setErrors] = useState<ErrorRecord[]>([])
  const [logs, setLogs] = useState<{ file: string; lines: string[] }>({ file: '', lines: [] })
  const [expanded, setExpanded] = useState<string | null>(null)
  const [bomb, setBomb] = useState(false)
  const perf = useRendererPerf()
  const service = useApp((s) => s.service)

  const refresh = useCallback(() => {
    invoke('diag.snapshot')
      .then(setSnap)
      .catch(() => undefined)
    invoke('diag.errors')
      .then(setErrors)
      .catch(() => undefined)
  }, [])
  useVisibleInterval(refresh, 2000)

  const loadLogs = useCallback(() => {
    invoke('diag.logs', { lines: 200 })
      .then(setLogs)
      .catch((err) => toastError('读取日志失败', err))
  }, [])
  useEffect(loadLogs, [loadLogs])

  const simulate = async (kind: SimulateKind): Promise<void> => {
    try {
      await invoke('diag.simulate', { kind })
      useApp.getState().toast({ kind: 'info', title: '已触发演练', detail: kind })
      setTimeout(refresh, 800)
    } catch (err) {
      toastError('演练触发失败', err)
    }
  }

  const maxT = Math.max(1, ...(snap?.startup.map((m) => m.t) ?? [1]))
  const totalMem = snap?.metrics.reduce((sum, m) => sum + m.memoryMB, 0) ?? 0

  return (
    <div className="page diag-page">
      <header className="page-head">
        <h1>诊断</h1>
        <div className="row gap-sm">
          <button className="btn sm" onClick={() => void invoke('diag.openLogsFolder')}>
            <Icon name="folder" size={14} /> 日志目录
          </button>
          <button
            className="btn sm"
            onClick={() =>
              void invoke('diag.exportReport')
                .then((p) => p && useApp.getState().toast({ kind: 'success', title: '诊断报告已导出', detail: p }))
                .catch((err) => toastError('导出失败', err))
            }
          >
            <Icon name="download" size={14} /> 导出诊断报告
          </button>
        </div>
      </header>

      <div className="cards">
        <div className="card">
          <div className="card-title">本地服务</div>
          <div className={`card-value status-${service.state}`} data-testid="service-state">
            {service.state}
          </div>
          <div className="muted small">
            pid {service.pid ?? '-'} · 重启 {service.restarts} 次
            {snap?.service.health ? ` · 内存 ${snap.service.health.rssMB}MB` : ''}
          </div>
          {service.lastError && <div className="small danger-text">{service.lastError}</div>}
        </div>
        <div className="card">
          <div className="card-title">进程总内存</div>
          <div className="card-value">{totalMem.toFixed(0)} MB</div>
          <div className="muted small">
            {snap?.metrics.length ?? 0} 个进程 · 已运行 {snap?.uptimeSec ?? 0}s
          </div>
        </div>
        <div className="card">
          <div className="card-title">渲染性能</div>
          <div className="card-value">{perf.fps} FPS</div>
          <div className="muted small">
            长任务 {perf.longTasks} 次{perf.heapMB !== null ? ` · JS 堆 ${perf.heapMB}MB` : ''}
          </div>
        </div>
        <div className="card">
          <div className="card-title">异常记录</div>
          <div className="card-value">{errors.length}</div>
          <div className="muted small">含主进程 / 渲染进程 / 本地服务 / 原生崩溃</div>
        </div>
      </div>

      <div className="diag-grid">
        <section className="panel">
          <div className="panel-head">
            <h3>启动耗时</h3>
            <span className="muted small">相对主进程启动（ms）</span>
          </div>
          <div className="startup-list" data-testid="startup-marks">
            {snap?.startup.map((m) => (
              <div key={`${m.name}-${m.t}`} className="startup-row">
                <span className="mono small">{m.name}</span>
                <div className="bar-track">
                  <div className="bar" style={{ width: `${(m.t / maxT) * 100}%` }} />
                </div>
                <span className="mono small right">{m.t}</span>
              </div>
            ))}
          </div>
        </section>

        <section className="panel">
          <div className="panel-head">
            <h3>进程资源</h3>
          </div>
          <table className="table">
            <thead>
              <tr>
                <th>类型</th>
                <th>名称</th>
                <th className="right">PID</th>
                <th className="right">CPU %</th>
                <th className="right">内存 MB</th>
              </tr>
            </thead>
            <tbody>
              {snap?.metrics.map((m) => (
                <tr key={m.pid}>
                  <td>{m.type}</td>
                  <td className="ellipsis">{m.name ?? '-'}</td>
                  <td className="right mono">{m.pid}</td>
                  <td className="right mono">{m.cpuPercent}</td>
                  <td className="right mono">{m.memoryMB}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section className="panel">
          <div className="panel-head">
            <h3>异常演练</h3>
            <span className="muted small">验证异常监控与自愈机制</span>
          </div>
          <div className="drills">
            {DRILLS.map((d) => (
              <button key={d.kind} className="drill" onClick={() => void simulate(d.kind)}>
                <b>{d.label}</b>
                <span className="muted small">{d.desc}</span>
              </button>
            ))}
            <button className="drill" onClick={() => setBomb(true)}>
              <b>React 渲染异常</b>
              <span className="muted small">ErrorBoundary 兜底 + 上报</span>
            </button>
          </div>
          {bomb && <Bomb />}
        </section>

        <section className="panel">
          <div className="panel-head">
            <h3>异常记录</h3>
            <button
              className="btn sm"
              onClick={() => void invoke('diag.clearErrors').then(() => setErrors([]))}
              disabled={errors.length === 0}
            >
              清空
            </button>
          </div>
          <div className="error-list">
            {errors.length === 0 && <div className="empty-hint small">暂无异常 🎉</div>}
            {errors.map((e) => (
              <div key={e.id} className="error-item" onClick={() => setExpanded(expanded === e.id ? null : e.id)}>
                <div className="row gap-sm">
                  <span className={`tag src-${e.source}`}>{e.source}</span>
                  <span className="mono small muted">{new Date(e.time).toLocaleTimeString()}</span>
                  <span className="mono small">{e.kind}</span>
                </div>
                <div className="error-msg">{e.message}</div>
                {expanded === e.id && e.stack && <pre className="stack">{e.stack}</pre>}
              </div>
            ))}
          </div>
        </section>

        <section className="panel span-2">
          <div className="panel-head">
            <h3>日志</h3>
            <div className="row gap-sm">
              <span className="muted small mono ellipsis">{logs.file}</span>
              <button className="btn sm" onClick={loadLogs}>
                <Icon name="refresh" size={14} /> 刷新
              </button>
            </div>
          </div>
          <pre className="log-view">{logs.lines.join('\n')}</pre>
        </section>
      </div>
    </div>
  )
}
