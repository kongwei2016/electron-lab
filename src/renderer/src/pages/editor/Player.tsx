import { useEffect, useRef, useState } from 'react'
import { toMediaUrl } from '@shared/constants'
import { formatTime, formatTimecode } from '@shared/time'
import { Icon } from '../../components/Icon'
import { editor, player, selectActive, useEditor } from './editor-store'

/** 时间显示单独成组件：每帧更新时只重渲染这一小块 */
function TimeDisplay({ duration, fps }: { duration: number; fps: number }) {
  const t = useEditor((s) => s.currentTime)
  return (
    <div className="time-display mono" title={`时间码 ${formatTimecode(t, fps)}`} data-testid="time-display">
      <span>{formatTime(t)}</span>
      <span className="muted"> / {formatTime(duration)}</span>
    </div>
  )
}

export function Player() {
  const source = useEditor(selectActive)
  const playing = useEditor((s) => s.playing)
  const sequenceMode = useEditor((s) => s.sequenceMode)
  const ref = useRef<HTMLVideoElement>(null)
  const [rate, setRate] = useState(1)
  const [muted, setMuted] = useState(false)

  useEffect(() => {
    player.attach(ref.current)
    return () => player.attach(null)
  }, [])

  useEffect(() => {
    if (ref.current) ref.current.playbackRate = rate
  }, [rate, source?.key])

  const src = source ? toMediaUrl(source.proxyPath ?? source.path, source.proxyPath ? 'proxy' : undefined) : undefined
  const fps = source?.info.video?.fps ?? 30

  return (
    <div className="player">
      <div className="video-wrap">
        <video
          ref={ref}
          src={src}
          preload="auto"
          muted={muted}
          playsInline
          data-testid="preview-video"
          onLoadedMetadata={() => {
            if (source) editor.setPreviewError(source.key, undefined)
            player.onLoaded()
          }}
          onPlay={() => player.onPlayStateChange(true)}
          onPause={() => player.onPlayStateChange(false)}
          onSeeked={() => {
            if (ref.current?.paused) useEditor.setState({ currentTime: ref.current.currentTime })
          }}
          onError={() => {
            if (!source) return
            const code = ref.current?.error?.code
            editor.setPreviewError(source.key, code === 4 ? '当前格式无法直接预览' : `预览出错（code=${code ?? '?'}）`)
          }}
          onClick={() => player.toggle()}
        />
        {!source && (
          <div className="video-empty">
            <Icon name="film" size={40} />
            <p>导入视频后在这里预览</p>
          </div>
        )}
        {source?.previewError && !source.proxyPath && (
          <div className="video-overlay">
            <Icon name="alert" size={28} />
            <p>{source.previewError}</p>
            <p className="muted small">可以生成一个低分辨率的预览代理用于剪辑，导出时仍使用原始视频。</p>
            {source.proxyTaskId ? (
              <p className="muted small">正在生成预览代理…</p>
            ) : (
              <button className="btn primary" onClick={() => void editor.createProxy(source.key)}>
                生成预览代理
              </button>
            )}
          </div>
        )}
        {sequenceMode && <div className="badge sequence-badge">成片预览中</div>}
        {source?.proxyPath && <div className="badge proxy-badge">代理预览</div>}
      </div>

      <div className="player-controls">
        <div className="row gap-sm">
          <button className="icon-btn" title="上一帧 (←)" onClick={() => player.step(-1)} disabled={!source}>
            <Icon name="stepBack" size={16} />
          </button>
          <button
            className="icon-btn play"
            title="播放 / 暂停 (空格)"
            onClick={() => player.toggle()}
            disabled={!source}
            data-testid="play-toggle"
          >
            <Icon name={playing ? 'pause' : 'play'} size={18} />
          </button>
          <button className="icon-btn" title="下一帧 (→)" onClick={() => player.step(1)} disabled={!source}>
            <Icon name="stepForward" size={16} />
          </button>
          {source && <TimeDisplay duration={source.duration} fps={fps} />}
        </div>
        <div className="row gap-sm">
          {source?.info.video && (
            <span className="muted small mono">
              {source.info.video.width}×{source.info.video.height} · {fps}fps · {source.info.video.codec}
            </span>
          )}
          <select
            className="select sm"
            value={rate}
            onChange={(e) => setRate(Number(e.target.value))}
            title="播放速度"
            disabled={!source}
          >
            {[0.25, 0.5, 1, 1.5, 2].map((r) => (
              <option key={r} value={r}>
                {r}×
              </option>
            ))}
          </select>
          <button className="icon-btn" title={muted ? '取消静音' : '静音'} onClick={() => setMuted((m) => !m)}>
            <Icon name={muted ? 'mute' : 'volume'} size={16} />
          </button>
        </div>
      </div>
    </div>
  )
}
