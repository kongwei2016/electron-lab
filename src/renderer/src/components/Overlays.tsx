/** 全局浮层：Toast、模态框、任务托盘 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { formatTime } from '@shared/time'
import type { TaskInfo } from '@shared/types'
import { invoke } from '../lib/api'
import { toastError, useApp } from '../store/app-store'
import { Icon } from './Icon'

export function Toasts() {
  const toasts = useApp((s) => s.toasts)
  const dismiss = useApp((s) => s.dismiss)
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`} role="status">
          <Icon name={t.kind === 'success' ? 'check' : t.kind === 'info' ? 'info' : 'alert'} size={16} />
          <div className="toast-body">
            <div className="toast-title">{t.title}</div>
            {t.detail ? <div className="toast-detail">{t.detail}</div> : null}
            {t.actions?.length ? (
              <div className="toast-actions">
                {t.actions.map((a) => (
                  <button
                    key={a.label}
                    className="link"
                    onClick={() => {
                      a.run()
                      dismiss(t.id)
                    }}
                  >
                    {a.label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
          <button className="icon-btn" aria-label="关闭" onClick={() => dismiss(t.id)}>
            <Icon name="x" size={14} />
          </button>
        </div>
      ))}
    </div>
  )
}

export function Modal({
  title,
  onClose,
  children,
  footer,
  width = 520
}: {
  title: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  width?: number
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" style={{ width }} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <h3>{title}</h3>
          <button className="icon-btn" aria-label="关闭" onClick={onClose}>
            <Icon name="x" size={16} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer ? <div className="modal-foot">{footer}</div> : null}
      </div>
    </div>
  )
}

const STATUS_TEXT: Record<TaskInfo['status'], string> = {
  queued: '排队中',
  running: '进行中',
  succeeded: '已完成',
  failed: '失败',
  canceled: '已取消'
}

export function TaskTray() {
  const tasks = useApp((s) => s.tasks)
  const removeTask = useApp((s) => s.removeTask)
  const [collapsed, setCollapsed] = useState(false)
  const list = useMemo(
    () =>
      Object.values(tasks).sort((a, b) => {
        const active = (t: TaskInfo): number => (t.status === 'running' ? 0 : t.status === 'queued' ? 1 : 2)
        return active(a) - active(b) || b.createdAt - a.createdAt
      }),
    [tasks]
  )
  if (list.length === 0) return null
  const activeCount = list.filter((t) => t.status === 'running' || t.status === 'queued').length

  return (
    <div className={`task-tray ${collapsed ? 'collapsed' : ''}`}>
      <button className="task-tray-head" onClick={() => setCollapsed((c) => !c)}>
        <span>任务 {activeCount > 0 ? `（${activeCount} 个进行中）` : ''}</span>
        <Icon name={collapsed ? 'chevronUp' : 'chevronDown'} size={14} />
      </button>
      {!collapsed && (
        <div className="task-list">
          {list.map((t) => (
            <div key={t.id} className={`task ${t.status}`} data-testid="task-item" data-status={t.status}>
              <div className="task-title" title={t.title}>
                {t.title}
              </div>
              <div className="task-meta">
                <span>{STATUS_TEXT[t.status]}</span>
                {t.status === 'running' && (
                  <span>
                    {(t.progress * 100).toFixed(1)}%{t.speed ? ` · ${t.speed}` : ''}
                    {t.etaSec !== undefined ? ` · 剩余 ${formatTime(t.etaSec, { ms: false })}` : ''}
                  </span>
                )}
              </div>
              {(t.status === 'running' || t.status === 'queued') && (
                <div className="progress">
                  <div className="progress-bar" style={{ width: `${(t.progress * 100).toFixed(1)}%` }} />
                </div>
              )}
              {t.error ? <div className="task-error">{t.error}</div> : null}
              <div className="task-actions">
                {(t.status === 'running' || t.status === 'queued') && (
                  <button
                    className="link danger"
                    onClick={() => invoke('tasks.cancel', { id: t.id }).catch((e) => toastError('取消失败', e))}
                  >
                    取消
                  </button>
                )}
                {t.status === 'succeeded' && t.kind === 'export' && t.outputs?.[0] && (
                  <>
                    <button
                      className="link"
                      onClick={() =>
                        invoke('shell.showInFolder', { path: t.outputs![0]! }).catch((e) => toastError('打开失败', e))
                      }
                    >
                      在文件夹中显示
                    </button>
                    <button
                      className="link"
                      onClick={() =>
                        invoke('shell.openPath', { path: t.outputs![0]! }).catch((e) => toastError('打开失败', e))
                      }
                    >
                      播放
                    </button>
                  </>
                )}
                {t.status !== 'running' && t.status !== 'queued' && (
                  <button className="link muted" onClick={() => removeTask(t.id)}>
                    移除
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
