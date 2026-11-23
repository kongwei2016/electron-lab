/**
 * 全局 UI 状态：当前页面、配置、应用信息、本地服务状态、更新状态、Toast、任务列表。
 */
import { create } from 'zustand'
import type { DeepPartial, Settings } from '@shared/settings'
import type { AppInfo, PageId, ServiceStatus, TaskInfo, UpdateStatus } from '@shared/types'
import { invoke } from '../lib/api'

export interface Toast {
  id: number
  kind: 'info' | 'success' | 'error' | 'warning'
  title: string
  detail?: string
  actions?: Array<{ label: string; run: () => void }>
  timeoutMs?: number
}

interface AppState {
  page: PageId
  settings: Settings | null
  appInfo: AppInfo | null
  service: ServiceStatus
  update: UpdateStatus
  toasts: Toast[]
  tasks: Record<string, TaskInfo>
  restartRequired: boolean
  setPage: (page: PageId) => void
  setSettings: (s: Settings) => void
  updateSettings: (patch: DeepPartial<Settings>) => Promise<void>
  setAppInfo: (info: AppInfo) => void
  setService: (s: ServiceStatus) => void
  setUpdate: (s: UpdateStatus) => void
  toast: (t: Omit<Toast, 'id'>) => number
  dismiss: (id: number) => void
  upsertTask: (t: TaskInfo) => void
  removeTask: (id: string) => void
}

let toastSeq = 0

export const useApp = create<AppState>((set, get) => ({
  page: 'editor',
  settings: null,
  appInfo: null,
  service: { state: 'starting', pid: null, restarts: 0 },
  update: { state: 'idle' },
  toasts: [],
  tasks: {},
  restartRequired: false,

  setPage: (page) => set({ page }),
  setSettings: (settings) => set({ settings }),
  updateSettings: async (patch) => {
    try {
      const res = await invoke('settings.update', patch)
      set({ settings: res.settings, restartRequired: get().restartRequired || res.restartRequired })
    } catch (err) {
      get().toast({ kind: 'error', title: '保存设置失败', detail: (err as Error).message })
    }
  },
  setAppInfo: (appInfo) => set({ appInfo }),
  setService: (service) => set({ service }),
  setUpdate: (update) => set({ update }),

  toast: (t) => {
    const id = ++toastSeq
    set((s) => ({ toasts: [...s.toasts.slice(-4), { ...t, id }] }))
    const timeout = t.timeoutMs ?? (t.kind === 'error' ? 8000 : 4000)
    if (timeout > 0) setTimeout(() => get().dismiss(id), timeout)
    return id
  },
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  upsertTask: (t) =>
    set((s) => {
      const prev = s.tasks[t.id]
      // 乱序保护：已结束的任务不会被迟到的进度事件覆盖
      if (
        prev &&
        prev.status !== 'queued' &&
        prev.status !== 'running' &&
        (t.status === 'running' || t.status === 'queued')
      ) {
        return s
      }
      return { tasks: { ...s.tasks, [t.id]: t } }
    }),
  removeTask: (id) =>
    set((s) => {
      const tasks = { ...s.tasks }
      delete tasks[id]
      return { tasks }
    })
}))

export function toastError(title: string, err: unknown): void {
  useApp.getState().toast({ kind: 'error', title, detail: err instanceof Error ? err.message : String(err) })
}
