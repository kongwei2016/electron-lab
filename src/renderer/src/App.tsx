/**
 * 应用外壳：侧边导航 + 按需加载的页面 + 全局浮层，并把主进程 / 本地服务事件接入状态库。
 * 性能：页面按路由拆包（React.lazy），首屏后空闲时预取其余页面；剪辑页首次访问后常驻（切回无需重新加载视频）。
 */
import { lazy, Suspense, useEffect, useState } from 'react'
import type { PageId } from '@shared/types'
import { ErrorBoundary } from './components/ErrorBoundary'
import { Icon, type IconName } from './components/Icon'
import { TaskTray, Toasts } from './components/Overlays'
import { invoke, onMain, onService } from './lib/api'
import { createLogger } from './lib/telemetry'
import { editor } from './pages/editor/editor-store'
import { useApp } from './store/app-store'

const log = createLogger('app')

const loaders = {
  editor: () => import('./pages/editor/EditorPage'),
  files: () => import('./pages/files/FilesPage'),
  apps: () => import('./pages/apps/AppsPage'),
  settings: () => import('./pages/settings/SettingsPage'),
  diagnostics: () => import('./pages/diagnostics/DiagnosticsPage')
} satisfies Record<PageId, () => Promise<unknown>>

const EditorPage = lazy(loaders.editor)
const PAGES = {
  files: lazy(loaders.files),
  apps: lazy(loaders.apps),
  settings: lazy(loaders.settings),
  diagnostics: lazy(loaders.diagnostics)
}

const NAV: Array<{ id: PageId; label: string; icon: IconName }> = [
  { id: 'editor', label: '剪辑', icon: 'scissors' },
  { id: 'files', label: '文件', icon: 'folder' },
  { id: 'apps', label: '应用', icon: 'grid' },
  { id: 'settings', label: '设置', icon: 'sliders' },
  { id: 'diagnostics', label: '诊断', icon: 'activity' }
]

function isEditable(): boolean {
  const el = document.activeElement as HTMLElement | null
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)
}

/** 订阅主进程 / 本地服务事件（只安装一次） */
function useGlobalEvents(): void {
  useEffect(() => {
    const app = useApp.getState()
    const offs = [
      onMain('settings.changed', (s) => useApp.getState().setSettings(s)),
      onMain('service.status', (s) => {
        const prev = useApp.getState().service
        useApp.getState().setService(s)
        if (s.state === 'ready' && prev.state !== 'ready') {
          void invoke('app.info').then((i) => useApp.getState().setAppInfo(i))
          void invoke('tasks.list').then((list) => list.forEach((t) => useApp.getState().upsertTask(t)))
        }
        if (s.state === 'restarting' && prev.state === 'ready') {
          useApp.getState().toast({ kind: 'warning', title: '本地服务异常退出，正在自动重启…' })
        }
      }),
      onMain('updater.status', (s) => {
        useApp.getState().setUpdate(s)
        if (s.state === 'available') {
          useApp.getState().toast({
            kind: 'info',
            title: `发现新版本 ${s.version}`,
            actions: [{ label: '查看', run: () => useApp.getState().setPage('settings') }],
            timeoutMs: 10_000
          })
        }
      }),
      onMain('navigate', ({ page }) => useApp.getState().setPage(page)),
      onMain('app.openFiles', ({ paths }) => {
        useApp.getState().setPage('editor')
        void editor.importPaths(paths)
      }),
      onMain('deeplink', (action) => {
        log.info('收到深链接', action)
        if (action.action === 'unknown') {
          useApp.getState().toast({ kind: 'warning', title: '无法处理的链接', detail: action.reason })
        }
      }),
      onMain('menu.command', ({ command }) => {
        const st = useApp.getState()
        if (command.startsWith('navigate:')) return st.setPage(command.slice('navigate:'.length) as PageId)
        switch (command) {
          case 'open-video':
            st.setPage('editor')
            void editor.openImportDialog()
            break
          case 'export':
            st.setPage('editor')
            editor.openExport(true)
            break
          case 'save-project':
            void editor.saveProject()
            break
          case 'undo':
            if (isEditable()) document.execCommand('undo')
            else editor.undo()
            break
          case 'redo':
            if (isEditable()) document.execCommand('redo')
            else editor.redo()
            break
        }
      }),
      onMain('task.finished', (task) => {
        useApp.getState().upsertTask(task)
        editor.onTaskFinished(task)
        if (task.kind !== 'export') return
        if (task.status === 'succeeded') {
          useApp.getState().toast({
            kind: 'success',
            title: '导出完成',
            detail: task.outputs?.join('\n'),
            actions: task.outputs?.[0]
              ? [{ label: '在文件夹中显示', run: () => void invoke('shell.showInFolder', { path: task.outputs![0]! }) }]
              : undefined,
            timeoutMs: 8000
          })
        } else if (task.status === 'failed') {
          useApp.getState().toast({ kind: 'error', title: '导出失败', detail: task.error })
        }
      }),
      // 本地服务经 MessagePort 直连推送的高频进度事件
      onService('task.update', (task) => useApp.getState().upsertTask(task))
    ]

    void invoke('settings.get').then(async (settings) => {
      app.setSettings(settings)
      if (settings.general.restoreLastProject) {
        const last = await invoke('projects.last').catch(() => null)
        if (last && last.sources.length > 0) {
          await editor.loadProject(last)
          useApp.getState().toast({ kind: 'info', title: '已恢复上次的工程', detail: last.name })
        }
      }
    })
    void invoke('app.info').then(app.setAppInfo)
    return () => offs.forEach((off) => off())
  }, [])
}

function PageFallback() {
  return <div className="page-loading">加载中…</div>
}

export function App() {
  const page = useApp((s) => s.page)
  const setPage = useApp((s) => s.setPage)
  const service = useApp((s) => s.service)
  const version = useApp((s) => s.appInfo?.version)
  const [editorVisited, setEditorVisited] = useState(page === 'editor')
  useGlobalEvents()

  useEffect(() => {
    if (page === 'editor') setEditorVisited(true)
  }, [page])

  // 首屏完成后空闲预取其余页面，切换时无需等待网络/解析
  useEffect(() => {
    const idle = window.requestIdleCallback ?? ((cb: () => void) => setTimeout(cb, 1500))
    idle(() => Object.values(loaders).forEach((load) => void load()))
  }, [])

  const Page = page === 'editor' ? null : PAGES[page]

  return (
    <div className="app">
      <nav className="sidebar" aria-label="主导航">
        <div className="brand" title="ElectronLab">
          <Icon name="film" size={22} />
        </div>
        {NAV.map((n) => (
          <button
            key={n.id}
            className={`nav-item ${page === n.id ? 'active' : ''}`}
            onClick={() => setPage(n.id)}
            data-testid={`nav-${n.id}`}
          >
            <Icon name={n.icon} size={20} />
            <span>{n.label}</span>
          </button>
        ))}
        <div className="sidebar-foot">
          <span className={`dot status-${service.state}`} title={`本地服务：${service.state}`} />
          <span className="version">v{version ?? ''}</span>
        </div>
      </nav>

      <main className="content">
        {editorVisited && (
          <div className="page-host" hidden={page !== 'editor'}>
            <ErrorBoundary name="剪辑">
              <Suspense fallback={<PageFallback />}>
                <EditorPage active={page === 'editor'} />
              </Suspense>
            </ErrorBoundary>
          </div>
        )}
        {Page && (
          <div className="page-host">
            <ErrorBoundary key={page} name={NAV.find((n) => n.id === page)?.label ?? page}>
              <Suspense fallback={<PageFallback />}>
                <Page />
              </Suspense>
            </ErrorBoundary>
          </div>
        )}
      </main>

      <TaskTray />
      <Toasts />
    </div>
  )
}
