import { useEffect, useState, type DragEvent } from 'react'
import type { RecentFile } from '@shared/types'
import { Icon } from '../../components/Icon'
import { getPathForFile, invoke, modKey } from '../../lib/api'
import { useApp } from '../../store/app-store'
import { editor, installAutosave, player, useEditor } from './editor-store'
import { ExportDialog } from './ExportDialog'
import { MediaBin } from './MediaBin'
import { Player } from './Player'
import { SegmentList } from './SegmentList'
import { Timeline } from './Timeline'

function isEditable(el: EventTarget | null): boolean {
  const t = el as HTMLElement | null
  if (!t) return false
  const tag = t.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable
}

/** 剪辑器快捷键（焦点在输入框内时不拦截） */
function useEditorShortcuts(active: boolean): void {
  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent): void => {
      if (isEditable(e.target) || useEditor.getState().exportOpen) return
      const s = useEditor.getState()
      const mod = e.metaKey || e.ctrlKey
      let handled = true
      switch (e.key) {
        case ' ':
          player.toggle()
          break
        case 'ArrowLeft':
          if (e.shiftKey) player.seek(s.currentTime - 1)
          else player.step(-1)
          break
        case 'ArrowRight':
          if (e.shiftKey) player.seek(s.currentTime + 1)
          else player.step(1)
          break
        case 'Home':
          player.seek(0)
          break
        case 'End':
          player.seek(Number.MAX_SAFE_INTEGER)
          break
        case 'i':
        case 'I':
          editor.setIn(s.currentTime)
          break
        case 'o':
        case 'O':
          editor.setOut(s.currentTime)
          break
        case 'Enter':
          editor.addFromRange()
          break
        case 'a':
        case 'A':
          if (mod) handled = false
          else editor.addWholeSource()
          break
        case 's':
        case 'S':
          if (mod) handled = false
          else editor.splitAtPlayhead()
          break
        case 'p':
        case 'P':
          if (s.sequenceMode) player.pause()
          else player.playSequence()
          break
        case 'Delete':
        case 'Backspace':
          if (e.shiftKey) editor.removeRange()
          else editor.deleteSelected()
          break
        case 'Escape':
          editor.clearRange()
          editor.select(null)
          break
        case '=':
        case '+':
          editor.setZoom(s.zoom * 1.5)
          break
        case '-':
          editor.setZoom(s.zoom / 1.5)
          break
        default:
          handled = false
      }
      if (handled) e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active])
}

function EmptyState() {
  const [recent, setRecent] = useState<RecentFile[]>([])
  useEffect(() => {
    invoke('recent.list')
      .then(setRecent)
      .catch(() => setRecent([]))
  }, [])
  return (
    <div className="editor-empty">
      <div className="drop-card">
        <Icon name="film" size={44} />
        <h2>拖入视频开始剪辑</h2>
        <p className="muted">支持 MP4、MOV、MKV、WebM、AVI 等格式，可同时导入多个视频进行多段拼接</p>
        <button className="btn primary lg" onClick={() => void editor.openImportDialog()} data-testid="import-button">
          <Icon name="upload" size={16} /> 导入视频（{modKey}+O）
        </button>
      </div>
      {recent.length > 0 && (
        <div className="recent">
          <div className="row between">
            <h4>最近打开</h4>
            <button
              className="link small"
              onClick={() =>
                void invoke('recent.clear')
                  .then(() => setRecent([]))
                  .catch(() => undefined)
              }
            >
              清空
            </button>
          </div>
          {recent.slice(0, 8).map((r) => (
            <button
              key={r.path}
              className="recent-item"
              onClick={() => void editor.importPaths([r.path])}
              title={r.path}
            >
              <Icon name="file" size={14} />
              <span className="grow ellipsis">{r.name}</span>
              <span className="muted small">{new Date(r.openedAt).toLocaleDateString()}</span>
            </button>
          ))}
        </div>
      )}
      <div className="shortcut-card">
        <h4>快捷键</h4>
        <div className="shortcuts">
          {[
            ['空格', '播放 / 暂停'],
            ['← / →', '逐帧（Shift 为 1 秒）'],
            ['I / O', '设置入点 / 出点'],
            ['Enter', '选区添加为片段'],
            ['S', '在播放头处分割'],
            ['Delete', '删除选中片段'],
            ['P', '预览成片'],
            [`${modKey}+Z`, '撤销'],
            [`${modKey}+E`, '导出']
          ].map(([k, v]) => (
            <div key={k} className="shortcut">
              <kbd>{k}</kbd>
              <span>{v}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

export default function EditorPage({ active = true }: { active?: boolean }) {
  const hasSources = useEditor((s) => s.sources.length > 0)
  const exportOpen = useEditor((s) => s.exportOpen)
  const projectName = useEditor((s) => s.projectName)
  const importing = useEditor((s) => s.importing)
  const [dragOver, setDragOver] = useState(false)
  useEditorShortcuts(active)

  useEffect(() => {
    installAutosave()
  }, [])

  // 离开剪辑页时暂停播放
  useEffect(() => {
    if (!active) player.pause()
  }, [active])

  const onDrop = (e: DragEvent): void => {
    e.preventDefault()
    setDragOver(false)
    const paths = Array.from(e.dataTransfer.files)
      .map((f) => getPathForFile(f))
      .filter(Boolean)
    if (paths.length) void editor.importPaths(paths)
  }

  return (
    <div
      className={`editor ${dragOver ? 'drag-over' : ''}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault()
          setDragOver(true)
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragOver(false)
      }}
      onDrop={onDrop}
      data-testid="editor-page"
    >
      <header className="page-head">
        <div className="row gap-sm">
          <h1>视频剪辑</h1>
          {hasSources && (
            <input
              className="input sm project-name"
              value={projectName}
              onChange={(e) => useEditor.setState({ projectName: e.target.value })}
              aria-label="工程名称"
            />
          )}
          {importing && <span className="muted small">正在导入…</span>}
        </div>
        <div className="row gap-sm">
          <button className="btn" onClick={() => void editor.openImportDialog()}>
            <Icon name="upload" size={15} /> 导入
          </button>
          {hasSources && (
            <>
              <button className="btn" onClick={() => void editor.saveProject()} title={`保存工程（${modKey}+S）`}>
                <Icon name="save" size={15} /> 保存
              </button>
              <button
                className="btn"
                onClick={() => {
                  editor.newProject()
                  useApp.getState().toast({ kind: 'info', title: '已新建工程' })
                }}
              >
                新建
              </button>
            </>
          )}
        </div>
      </header>

      {hasSources ? (
        <div className="editor-grid">
          <MediaBin />
          <Player />
          <SegmentList />
          <Timeline />
        </div>
      ) : (
        <EmptyState />
      )}

      {dragOver && (
        <div className="drop-overlay">
          <Icon name="upload" size={36} />
          <p>松开以导入视频</p>
        </div>
      )}
      {exportOpen && <ExportDialog />}
    </div>
  )
}
