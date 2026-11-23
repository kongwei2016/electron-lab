import { toMediaUrl } from '@shared/constants'
import { formatBytes, formatTime } from '@shared/time'
import { Icon } from '../../components/Icon'
import { useApp } from '../../store/app-store'
import { editor, useEditor } from './editor-store'

/** 媒体库：已导入的视频（可多个），点击切换到预览/时间轴 */
export function MediaBin() {
  const sources = useEditor((s) => s.sources)
  const activeKey = useEditor((s) => s.activeKey)
  const segments = useEditor((s) => s.segments)
  const importing = useEditor((s) => s.importing)
  const tasks = useApp((s) => s.tasks)

  return (
    <div className="panel media-bin">
      <div className="panel-head">
        <h3>
          媒体 <span className="count">{sources.length}</span>
        </h3>
        <button
          className="icon-btn"
          title="导入视频 (⌘/Ctrl+O)"
          onClick={() => void editor.openImportDialog()}
          disabled={importing}
        >
          <Icon name="plus" size={16} />
        </button>
      </div>
      <div className="media-list">
        {sources.map((s) => {
          const used = segments.filter((x) => x.sourceKey === s.key).length
          const proxyTask = s.proxyTaskId ? tasks[s.proxyTaskId] : undefined
          const cover = s.thumbs?.items[0]?.path
          return (
            <div
              key={s.key}
              className={`media-item ${s.key === activeKey ? 'active' : ''}`}
              onClick={() => editor.setActive(s.key)}
              title={s.path}
              data-testid="media-item"
            >
              <div className="media-cover">
                {cover ? <img src={toMediaUrl(cover)} alt="" draggable={false} /> : <Icon name="film" size={22} />}
                <span className="media-duration mono">{formatTime(s.duration, { ms: false })}</span>
              </div>
              <div className="media-meta">
                <div className="media-name">{s.name}</div>
                <div className="muted small">
                  {s.info.video ? `${s.info.video.width}×${s.info.video.height}` : '无视频'} ·{' '}
                  {formatBytes(s.info.size)}
                </div>
                <div className="muted small">
                  {used > 0 ? `${used} 个片段` : '未使用'}
                  {s.proxyPath ? ' · 代理' : ''}
                  {proxyTask && proxyTask.status === 'running'
                    ? ` · 代理 ${(proxyTask.progress * 100).toFixed(0)}%`
                    : ''}
                </div>
              </div>
              <button
                className="icon-btn danger remove"
                title={used > 0 ? `移除（同时删除 ${used} 个片段）` : '移除'}
                onClick={(e) => {
                  e.stopPropagation()
                  editor.removeSource(s.key)
                }}
              >
                <Icon name="x" size={14} />
              </button>
            </div>
          )
        })}
        {sources.length === 0 && <div className="empty-hint small">暂无媒体</div>}
      </div>
    </div>
  )
}
