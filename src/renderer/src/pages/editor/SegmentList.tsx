import { useState } from 'react'
import { formatTime, humanDuration } from '@shared/time'
import { totalDuration } from '@shared/timeline'
import { Icon } from '../../components/Icon'
import { editor, player, useEditor } from './editor-store'

/** 片段列表：顺序即导出顺序，支持拖拽排序、试听、重命名、删除 */
export function SegmentList() {
  const segments = useEditor((s) => s.segments)
  const sources = useEditor((s) => s.sources)
  const selectedId = useEditor((s) => s.selectedId)
  const activeKey = useEditor((s) => s.activeKey)
  const sequenceMode = useEditor((s) => s.sequenceMode)
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [overIndex, setOverIndex] = useState<number | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const multiSource = new Set(segments.map((s) => s.sourceKey)).size > 1
  const nameOf = (key: string): string => sources.find((s) => s.key === key)?.name ?? '已移除'

  return (
    <div className="panel segment-panel">
      <div className="panel-head">
        <h3>
          片段 <span className="count">{segments.length}</span>
        </h3>
        <div className="row gap-sm">
          <button className="icon-btn" title="撤销 (⌘/Ctrl+Z)" onClick={() => editor.undo()}>
            <Icon name="undo" size={15} />
          </button>
          <button className="icon-btn" title="重做" onClick={() => editor.redo()}>
            <Icon name="redo" size={15} />
          </button>
          <button
            className="icon-btn"
            title="清空片段"
            disabled={segments.length === 0}
            onClick={() => editor.clearSegments()}
          >
            <Icon name="trash" size={15} />
          </button>
        </div>
      </div>

      <div className="segment-list" data-testid="segment-list">
        {segments.length === 0 && (
          <div className="empty-hint">
            <p>还没有片段</p>
            <ol>
              <li>在时间轴上拖动框选，或按 I / O 标记入点和出点</li>
              <li>点击「添加片段」或按 Enter</li>
              <li>重复以上步骤添加多段，拖拽调整顺序</li>
              <li>点击「导出」合成为一个视频</li>
            </ol>
          </div>
        )}
        {segments.map((seg, i) => (
          <div
            key={seg.id}
            className={`segment-row ${seg.id === selectedId ? 'selected' : ''} ${overIndex === i && dragIndex !== null && dragIndex !== i ? 'drop-target' : ''}`}
            draggable={editing !== seg.id}
            onDragStart={(e) => {
              setDragIndex(i)
              e.dataTransfer.effectAllowed = 'move'
            }}
            onDragOver={(e) => {
              e.preventDefault()
              setOverIndex(i)
            }}
            onDragEnd={() => {
              setDragIndex(null)
              setOverIndex(null)
            }}
            onDrop={(e) => {
              e.preventDefault()
              if (dragIndex !== null) editor.moveSegment(dragIndex, i)
              setDragIndex(null)
              setOverIndex(null)
            }}
            onClick={() => {
              editor.select(seg.id)
              if (seg.sourceKey !== activeKey) editor.setActive(seg.sourceKey)
              setTimeout(() => player.seek(seg.start), 0)
            }}
            data-testid="segment-row"
          >
            <span className="seg-index" style={{ background: seg.color }}>
              {i + 1}
            </span>
            <div className="seg-info">
              {editing === seg.id ? (
                <input
                  className="input sm"
                  autoFocus
                  defaultValue={seg.label ?? ''}
                  placeholder={`片段 ${i + 1}`}
                  onClick={(e) => e.stopPropagation()}
                  onBlur={(e) => {
                    editor.renameSegment(seg.id, e.target.value.trim())
                    setEditing(null)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                    if (e.key === 'Escape') setEditing(null)
                  }}
                />
              ) : (
                <div className="seg-title" onDoubleClick={() => setEditing(seg.id)} title="双击重命名">
                  {seg.label ?? `片段 ${i + 1}`}
                  {multiSource && <span className="muted small"> · {nameOf(seg.sourceKey)}</span>}
                </div>
              )}
              <div className="seg-time mono">
                {formatTime(seg.start)} → {formatTime(seg.end)}
                <span className="muted"> · {(seg.end - seg.start).toFixed(2)}s</span>
              </div>
            </div>
            <div className="seg-actions" onClick={(e) => e.stopPropagation()}>
              <button className="icon-btn" title="试听此片段" onClick={() => player.playSegment(seg)}>
                <Icon name="play" size={13} />
              </button>
              <button className="icon-btn" title="上移" disabled={i === 0} onClick={() => editor.moveSegment(i, i - 1)}>
                <Icon name="chevronUp" size={14} />
              </button>
              <button
                className="icon-btn"
                title="下移"
                disabled={i === segments.length - 1}
                onClick={() => editor.moveSegment(i, i + 1)}
              >
                <Icon name="chevronDown" size={14} />
              </button>
              <button className="icon-btn danger" title="删除 (Delete)" onClick={() => editor.deleteSegment(seg.id)}>
                <Icon name="x" size={14} />
              </button>
            </div>
          </div>
        ))}
      </div>

      <div className="panel-foot">
        <div className="muted small">
          成片时长{' '}
          <b className="mono" data-testid="total-duration">
            {formatTime(totalDuration(segments))}
          </b>
          {segments.length > 0 ? `（${humanDuration(totalDuration(segments))}）` : ''}
        </div>
        <div className="row gap-sm">
          <button
            className="btn"
            disabled={segments.length === 0}
            onClick={() => (sequenceMode ? player.pause() : player.playSequence())}
            title="按顺序连续播放所有片段 (P)"
          >
            <Icon name={sequenceMode ? 'pause' : 'playCircle'} size={15} /> {sequenceMode ? '停止预览' : '预览成片'}
          </button>
          <button
            className="btn primary"
            disabled={segments.length === 0}
            onClick={() => editor.openExport(true)}
            data-testid="open-export"
          >
            <Icon name="download" size={15} /> 导出
          </button>
        </div>
      </div>
    </div>
  )
}
