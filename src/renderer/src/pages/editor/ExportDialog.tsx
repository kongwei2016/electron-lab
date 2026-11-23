import { useMemo, useState } from 'react'
import { targetCanvas } from '@shared/ffmpeg-args'
import { formatTime } from '@shared/time'
import { totalDuration } from '@shared/timeline'
import type { ExportMode, ExportRequest, VideoEncoder } from '@shared/types'
import { Modal } from '../../components/Overlays'
import { invoke } from '../../lib/api'
import { joinPath } from '../../lib/paths'
import { toastError, useApp } from '../../store/app-store'
import { editor, useEditor } from './editor-store'

function stamp(): string {
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

const RESOLUTIONS = [
  { label: '原始分辨率', value: 0 },
  { label: '2160p (4K)', value: 2160 },
  { label: '1080p', value: 1080 },
  { label: '720p', value: 720 },
  { label: '480p', value: 480 }
]

export function ExportDialog() {
  const segments = useEditor((s) => s.segments)
  const sources = useEditor((s) => s.sources)
  const settings = useApp((s) => s.settings)
  const appInfo = useApp((s) => s.appInfo)
  const hwEncoders = appInfo?.ffmpeg.hardwareEncoders ?? []

  const firstSource = sources.find((s) => s.key === segments[0]?.sourceKey)
  const multiSource = new Set(segments.map((s) => s.sourceKey)).size > 1
  const baseName = (firstSource?.name ?? 'video').replace(/\.[^.]+$/, '')
  const exportDir = settings?.editor.exportDir || appInfo?.paths.videos || ''

  const [outputPath, setOutputPath] = useState(() => joinPath(exportDir, `${baseName}_剪辑_${stamp()}.mp4`))
  const [mode, setMode] = useState<ExportMode>(multiSource ? 'precise' : (settings?.editor.exportMode ?? 'precise'))
  const [separate, setSeparate] = useState(false)
  const [height, setHeight] = useState(0)
  const [crf, setCrf] = useState(settings?.editor.crf ?? 20)
  const [preset, setPreset] = useState(settings?.editor.preset ?? 'veryfast')
  const [encoder, setEncoder] = useState<VideoEncoder>(
    settings?.editor.encoder === 'hardware' && hwEncoders.length ? 'hardware' : 'libx264'
  )
  const [audioBitrate, setAudioBitrate] = useState(settings?.editor.audioBitrate ?? '192k')
  const [busy, setBusy] = useState(false)

  const total = totalDuration(segments)
  const canvas = useMemo(() => {
    const v = firstSource?.info.video
    return targetCanvas(v?.width ?? 1280, v?.height ?? 720, height)
  }, [firstSource, height])

  const chooseOutput = async (): Promise<void> => {
    try {
      const p = await invoke('dialog.saveFile', {
        title: '导出到',
        defaultPath: outputPath,
        filters: [
          { name: 'MP4 视频', extensions: ['mp4'] },
          { name: 'QuickTime', extensions: ['mov'] },
          { name: 'Matroska', extensions: ['mkv'] }
        ]
      })
      if (p) setOutputPath(p)
    } catch (err) {
      toastError('选择路径失败', err)
    }
  }

  const start = async (): Promise<void> => {
    if (!/\.(mp4|mov|mkv)$/i.test(outputPath)) {
      useApp.getState().toast({ kind: 'warning', title: '输出文件需以 .mp4 / .mov / .mkv 结尾' })
      return
    }
    const sourceByKey = new Map(sources.map((s) => [s.key, s]))
    const req: ExportRequest = {
      outputPath,
      mode,
      separateFiles: separate,
      segments: segments.map((seg) => {
        const src = sourceByKey.get(seg.sourceKey)!
        return { path: src.path, start: seg.start, end: seg.end, hasAudio: Boolean(src.info.audio) }
      }),
      video: {
        encoder,
        crf,
        preset: preset as ExportRequest['video']['preset'],
        width: canvas.width,
        height: canvas.height,
        fps: firstSource?.info.video?.fps ?? 30
      },
      audio: { bitrate: audioBitrate as ExportRequest['audio']['bitrate'] }
    }
    setBusy(true)
    try {
      const task = await invoke('export.start', req)
      useApp.getState().upsertTask(task)
      useApp.getState().toast({ kind: 'info', title: '已开始导出', detail: task.title })
      editor.openExport(false)
    } catch (err) {
      toastError('无法开始导出', err)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title="导出视频"
      onClose={() => editor.openExport(false)}
      width={560}
      footer={
        <>
          <span className="muted small">
            {segments.length} 个片段 · 成片 {formatTime(total)}
          </span>
          <div className="row gap-sm">
            <button className="btn" onClick={() => editor.openExport(false)}>
              取消
            </button>
            <button className="btn primary" disabled={busy} onClick={() => void start()} data-testid="start-export">
              {busy ? '正在创建任务…' : '开始导出'}
            </button>
          </div>
        </>
      }
    >
      <div className="form">
        <label className="field">
          <span className="field-label">输出文件</span>
          <div className="row gap-sm">
            <input
              className="input grow mono"
              value={outputPath}
              onChange={(e) => setOutputPath(e.target.value)}
              data-testid="export-path"
            />
            <button className="btn" onClick={() => void chooseOutput()}>
              选择…
            </button>
          </div>
        </label>

        <div className="field">
          <span className="field-label">导出模式</span>
          <div className="segmented">
            <button
              className={mode === 'precise' ? 'active' : ''}
              onClick={() => setMode('precise')}
              data-testid="mode-precise"
            >
              精确（重新编码）
            </button>
            <button
              className={mode === 'fast' ? 'active' : ''}
              disabled={multiSource}
              onClick={() => setMode('fast')}
              title={multiSource ? '片段来自多个视频时只能使用精确模式' : ''}
              data-testid="mode-fast"
            >
              快速（无损流复制）
            </button>
          </div>
          <p className="field-help">
            {mode === 'precise'
              ? '帧级精确剪切，可拼接不同分辨率/帧率的多个视频；速度取决于编码设置。'
              : '不重新编码，几乎瞬间完成且无画质损失；切点会对齐到附近的关键帧，可能略有偏差。'}
          </p>
        </div>

        {mode === 'precise' && (
          <div className="grid-2">
            <label className="field">
              <span className="field-label">分辨率</span>
              <select className="select" value={height} onChange={(e) => setHeight(Number(e.target.value))}>
                {RESOLUTIONS.map((r) => (
                  <option key={r.value} value={r.value}>
                    {r.label}
                  </option>
                ))}
              </select>
              <span className="field-help mono">
                {canvas.width}×{canvas.height} @ {firstSource?.info.video?.fps ?? 30}fps
              </span>
            </label>
            <label className="field">
              <span className="field-label">编码器</span>
              <select className="select" value={encoder} onChange={(e) => setEncoder(e.target.value as VideoEncoder)}>
                <option value="libx264">CPU（x264，兼容性最好）</option>
                <option value="hardware" disabled={hwEncoders.length === 0}>
                  硬件加速{hwEncoders.length ? `（${hwEncoders[0]}）` : '（不可用）'}
                </option>
              </select>
              <span className="field-help">硬件编码失败时自动回退到 CPU</span>
            </label>
            <label className="field">
              <span className="field-label">画质（CRF {crf}，越小越清晰）</span>
              <input type="range" min={16} max={30} value={crf} onChange={(e) => setCrf(Number(e.target.value))} />
            </label>
            <label className="field">
              <span className="field-label">编码速度</span>
              <select className="select" value={preset} onChange={(e) => setPreset(e.target.value as typeof preset)}>
                {['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow'].map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">音频码率</span>
              <select
                className="select"
                value={audioBitrate}
                onChange={(e) => setAudioBitrate(e.target.value as typeof audioBitrate)}
              >
                {['128k', '192k', '256k', '320k'].map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}

        <label className="check">
          <input type="checkbox" checked={separate} onChange={(e) => setSeparate(e.target.checked)} />
          每个片段单独导出为一个文件（文件名自动追加 _01、_02…）
        </label>
      </div>
    </Modal>
  )
}
