/**
 * 文件管理：快捷位置 / 磁盘卷、面包屑导航、虚拟列表、目录监听自动刷新、
 * 新建 / 重命名 / 复制路径 / 移到废纸篓 / 默认程序打开 / 在剪辑器中打开、文本预览。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isVideoFile } from '@shared/constants'
import { formatBytes } from '@shared/time'
import type { DirEntry, QuickAccessItem } from '@shared/types'
import { Icon, type IconName } from '../../components/Icon'
import { Modal } from '../../components/Overlays'
import { VirtualList } from '../../components/VirtualList'
import { invoke, onMain } from '../../lib/api'
import { baseName, crumbs, joinPath, parentOf } from '../../lib/paths'
import { toastError, useApp } from '../../store/app-store'
import { editor } from '../editor/editor-store'

const TEXT_EXT = new Set([
  'txt',
  'md',
  'json',
  'log',
  'js',
  'ts',
  'tsx',
  'css',
  'html',
  'xml',
  'yml',
  'yaml',
  'csv',
  'ini',
  'srt',
  'vtt',
  'sh',
  'py'
])

const ROOT_ICON: Record<QuickAccessItem['kind'], IconName> = {
  home: 'home',
  desktop: 'monitor',
  documents: 'file',
  downloads: 'download',
  videos: 'film',
  volume: 'drive'
}

type SortKey = 'name' | 'size' | 'mtime'

export default function FilesPage() {
  const [roots, setRoots] = useState<QuickAccessItem[]>([])
  const [cwd, setCwd] = useState('')
  const [entries, setEntries] = useState<DirEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showHidden, setShowHidden] = useState(false)
  const [filter, setFilter] = useState('')
  const [sort, setSort] = useState<{ key: SortKey; asc: boolean }>({ key: 'name', asc: true })
  const [selected, setSelected] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [confirmTrash, setConfirmTrash] = useState<DirEntry | null>(null)
  const [preview, setPreview] = useState<{ name: string; content: string; truncated: boolean } | null>(null)
  const [pathInput, setPathInput] = useState('')
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const load = useCallback(
    async (dir: string, opts: { quiet?: boolean } = {}) => {
      if (!opts.quiet) setLoading(true)
      try {
        const list = await invoke('fs.list', { path: dir, showHidden })
        setEntries(list)
        setCwd(dir)
        setPathInput(dir)
        setError(null)
      } catch (err) {
        setError((err as Error).message)
        if (!opts.quiet) setEntries([])
        setCwd(dir)
        setPathInput(dir)
      } finally {
        setLoading(false)
      }
    },
    [showHidden]
  )

  useEffect(() => {
    invoke('fs.roots')
      .then((r) => {
        setRoots(r)
        const start = r.find((x) => x.kind === 'videos') ?? r[0]
        if (start) void load(start.path)
      })
      .catch((err) => toastError('读取快捷位置失败', err))
    // 只在首次进入时定位到初始目录
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (cwd) void load(cwd, { quiet: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showHidden])

  // 监听当前目录变化（外部新增 / 删除文件时自动刷新）
  useEffect(() => {
    if (!cwd) return
    let watchId: string | null = null
    let disposed = false
    invoke('fs.watch', { path: cwd })
      .then((r) => {
        if (disposed) void invoke('fs.unwatch', { watchId: r.watchId })
        else watchId = r.watchId
      })
      .catch(() => undefined)
    const off = onMain('fs.changed', (e) => {
      if (e.watchId !== watchId) return
      if (reloadTimer.current) clearTimeout(reloadTimer.current)
      reloadTimer.current = setTimeout(() => void load(cwd, { quiet: true }), 300)
    })
    return () => {
      disposed = true
      off()
      if (watchId) void invoke('fs.unwatch', { watchId })
    }
  }, [cwd, load])

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase()
    const list = q ? entries.filter((e) => e.name.toLowerCase().includes(q)) : entries
    const dir = (e: DirEntry): number => (e.kind === 'directory' ? 0 : 1)
    const collator = new Intl.Collator('zh-CN', { numeric: true })
    return [...list].sort((a, b) => {
      const d = dir(a) - dir(b)
      if (d !== 0) return d
      const r =
        sort.key === 'name'
          ? collator.compare(a.name, b.name)
          : sort.key === 'size'
            ? a.size - b.size
            : a.mtimeMs - b.mtimeMs
      return sort.asc ? r : -r
    })
  }, [entries, filter, sort])

  const open = async (e: DirEntry): Promise<void> => {
    if (e.kind === 'directory') return load(e.path)
    if (isVideoFile(e.path)) {
      useApp.getState().setPage('editor')
      return editor.importPaths([e.path])
    }
    if (TEXT_EXT.has(e.ext) && e.size < 2 * 1024 * 1024) {
      try {
        const r = await invoke('fs.readText', { path: e.path, maxBytes: 256 * 1024 })
        setPreview({ name: e.name, ...r })
      } catch (err) {
        toastError('无法预览', err)
      }
      return
    }
    await invoke('shell.openPath', { path: e.path }).catch((err) => toastError('打开失败', err))
  }

  const createFolder = async (): Promise<void> => {
    const names = new Set(entries.map((e) => e.name))
    let name = '新建文件夹'
    for (let i = 2; names.has(name); i++) name = `新建文件夹 ${i}`
    try {
      await invoke('fs.mkdir', { path: joinPath(cwd, name) })
      await load(cwd, { quiet: true })
      setRenaming(joinPath(cwd, name))
    } catch (err) {
      toastError('新建文件夹失败', err)
    }
  }

  const rename = async (e: DirEntry, name: string): Promise<void> => {
    setRenaming(null)
    if (!name || name === e.name) return
    if (/[\\/]/.test(name)) return toastError('重命名失败', new Error('名称不能包含路径分隔符'))
    try {
      await invoke('fs.rename', { from: e.path, to: joinPath(cwd, name) })
      await load(cwd, { quiet: true })
    } catch (err) {
      toastError('重命名失败', err)
    }
  }

  const trash = async (e: DirEntry): Promise<void> => {
    setConfirmTrash(null)
    try {
      await invoke('fs.trash', { path: e.path })
      useApp.getState().toast({ kind: 'success', title: `已移到废纸篓：${e.name}` })
      await load(cwd, { quiet: true })
    } catch (err) {
      toastError('删除失败', err)
    }
  }

  const sortBy = (key: SortKey): void => setSort((s) => ({ key, asc: s.key === key ? !s.asc : true }))
  const parent = cwd ? parentOf(cwd) : null

  return (
    <div className="page files-page">
      <header className="page-head">
        <h1>文件</h1>
        <div className="row gap-sm">
          <label className="check small">
            <input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} />
            显示隐藏文件
          </label>
          <input
            className="input sm"
            placeholder="筛选当前目录…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>
      </header>

      <div className="files-layout">
        <aside className="panel files-side">
          <div className="side-title">位置</div>
          {roots.map((r) => (
            <button
              key={r.id}
              className={`side-item ${cwd === r.path ? 'active' : ''}`}
              onClick={() => void load(r.path)}
              title={r.path}
            >
              <Icon name={ROOT_ICON[r.kind]} size={15} />
              <span className="ellipsis">{r.label}</span>
            </button>
          ))}
        </aside>

        <section className="panel files-main">
          <div className="files-toolbar">
            <button
              className="icon-btn"
              title="上级目录"
              disabled={!parent}
              onClick={() => parent && void load(parent)}
            >
              <Icon name="arrowUp" size={16} />
            </button>
            <button className="icon-btn" title="刷新" onClick={() => void load(cwd)}>
              <Icon name="refresh" size={16} />
            </button>
            <div className="crumbs">
              {crumbs(cwd).map((c, i, arr) => (
                <span key={c.path} className="crumb">
                  <button className="link" onClick={() => void load(c.path)}>
                    {c.label}
                  </button>
                  {i < arr.length - 1 && <Icon name="chevronRight" size={12} />}
                </span>
              ))}
            </div>
            <input
              className="input sm mono path-input"
              value={pathInput}
              onChange={(e) => setPathInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void load(pathInput.trim())}
              aria-label="路径"
            />
            <button className="btn sm" onClick={() => void createFolder()} disabled={!cwd}>
              <Icon name="plus" size={14} /> 新建文件夹
            </button>
          </div>

          <div className="file-header">
            <button className="link" onClick={() => sortBy('name')}>
              名称 {sort.key === 'name' ? (sort.asc ? '↑' : '↓') : ''}
            </button>
            <button className="link right" onClick={() => sortBy('size')}>
              大小 {sort.key === 'size' ? (sort.asc ? '↑' : '↓') : ''}
            </button>
            <button className="link right" onClick={() => sortBy('mtime')}>
              修改时间 {sort.key === 'mtime' ? (sort.asc ? '↑' : '↓') : ''}
            </button>
            <span />
          </div>

          {error ? (
            <div className="files-error">
              <Icon name="alert" size={20} />
              <span>{error}</span>
            </div>
          ) : (
            <VirtualList
              className="file-list"
              items={visible}
              rowHeight={34}
              getKey={(e) => e.path}
              renderRow={(e) => (
                <div
                  className={`file-row ${selected === e.path ? 'selected' : ''} ${e.hidden ? 'hidden-file' : ''}`}
                  onClick={() => setSelected(e.path)}
                  onDoubleClick={() => void open(e)}
                  data-testid="file-row"
                >
                  <span className="file-name">
                    <Icon
                      name={e.kind === 'directory' ? 'folder' : isVideoFile(e.path) ? 'film' : 'file'}
                      size={15}
                      className={e.kind === 'directory' ? 'icon-folder' : ''}
                    />
                    {renaming === e.path ? (
                      <input
                        className="input sm"
                        autoFocus
                        defaultValue={e.name}
                        onFocus={(ev) => {
                          const dot = e.kind === 'file' ? e.name.lastIndexOf('.') : -1
                          ev.target.setSelectionRange(0, dot > 0 ? dot : e.name.length)
                        }}
                        onBlur={(ev) => void rename(e, ev.target.value.trim())}
                        onKeyDown={(ev) => {
                          if (ev.key === 'Enter') (ev.target as HTMLInputElement).blur()
                          if (ev.key === 'Escape') setRenaming(null)
                        }}
                      />
                    ) : (
                      <span className="ellipsis">{e.name}</span>
                    )}
                  </span>
                  <span className="right muted mono small">{e.kind === 'file' ? formatBytes(e.size) : '—'}</span>
                  <span className="right muted small">{e.mtimeMs ? new Date(e.mtimeMs).toLocaleString() : '—'}</span>
                  <span className="row-actions">
                    {isVideoFile(e.path) && (
                      <button className="icon-btn" title="在剪辑器中打开" onClick={() => void open(e)}>
                        <Icon name="scissors" size={14} />
                      </button>
                    )}
                    <button
                      className="icon-btn"
                      title="在文件夹中显示"
                      onClick={() =>
                        void invoke('shell.showInFolder', { path: e.path }).catch((err) => toastError('操作失败', err))
                      }
                    >
                      <Icon name="external" size={14} />
                    </button>
                    <button className="icon-btn" title="重命名" onClick={() => setRenaming(e.path)}>
                      <Icon name="edit" size={14} />
                    </button>
                    <button
                      className="icon-btn"
                      title="复制路径"
                      onClick={() =>
                        void navigator.clipboard
                          .writeText(e.path)
                          .then(() => useApp.getState().toast({ kind: 'success', title: '已复制路径' }))
                      }
                    >
                      <Icon name="copy" size={14} />
                    </button>
                    <button className="icon-btn danger" title="移到废纸篓" onClick={() => setConfirmTrash(e)}>
                      <Icon name="trash" size={14} />
                    </button>
                  </span>
                </div>
              )}
            />
          )}
          <div className="files-status muted small">
            {loading ? '加载中…' : `${visible.length} 项${filter ? `（筛选自 ${entries.length} 项）` : ''}`}
            {selected ? ` · 已选中 ${baseName(selected)}` : ''}
          </div>
        </section>
      </div>

      {confirmTrash && (
        <Modal
          title="移到废纸篓"
          onClose={() => setConfirmTrash(null)}
          footer={
            <div className="row gap-sm right-align">
              <button className="btn" onClick={() => setConfirmTrash(null)}>
                取消
              </button>
              <button className="btn danger" onClick={() => void trash(confirmTrash)}>
                移到废纸篓
              </button>
            </div>
          }
        >
          <p>
            确定要将「{confirmTrash.name}」移到废纸篓吗？
            {confirmTrash.kind === 'directory' ? '文件夹内的所有内容都会被移走。' : ''}
          </p>
        </Modal>
      )}
      {preview && (
        <Modal title={preview.name} onClose={() => setPreview(null)} width={760}>
          <pre className="text-preview">{preview.content}</pre>
          {preview.truncated && <p className="muted small">文件较大，仅显示前 256KB</p>}
        </Modal>
      )}
    </div>
  )
}
