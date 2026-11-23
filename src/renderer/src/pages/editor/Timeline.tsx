/**
 * 时间轴：刻度尺（拖动定位）、缩略图条 + 波形（拖动框选入出点 / 单击定位）、片段轨道（拖边裁剪 / 拖动平移）、播放头。
 * 性能要点：
 *  - 缩略图、刻度只渲染可视窗口内的元素；波形用与视口等宽的 canvas 重绘
 *  - 播放头通过 store.subscribe 直接改 transform，不触发 React 重渲染
 *  - Ctrl/⌘ + 滚轮以光标为锚点缩放（原生非 passive 监听）
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent
} from 'react'
import { toMediaUrl } from '@shared/constants'
import { clamp, formatTime, snapToFrame } from '@shared/time'
import { MIN_SEGMENT_SEC, moveSegment, rulerTicks, trimSegment } from '@shared/timeline'
import type { Segment } from '@shared/types'
import { Icon } from '../../components/Icon'
import { editor, player, selectActive, useEditor } from './editor-store'

const PAD = 8
const RULER_H = 24
const THUMB_H = 56
const WAVE_H = 36

/** 滚动等高频事件合并到下一帧再 setState */
function useRafState<T>(initial: T): [T, (v: T) => void] {
  const [state, setState] = useState(initial)
  const frame = useRef(0)
  const latest = useRef(initial)
  const update = useCallback((v: T): void => {
    latest.current = v
    cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(() => setState(latest.current))
  }, [])
  useEffect(() => () => cancelAnimationFrame(frame.current), [])
  return [state, update]
}

/** 通用拖拽：pointer capture 保证拖出元素后仍能收到事件 */
function drag(
  e: ReactPointerEvent,
  handlers: { move: (ev: PointerEvent, dx: number) => void; up?: (ev: PointerEvent, moved: boolean) => void },
  threshold = 3
): void {
  if (e.button !== 0) return
  e.preventDefault()
  e.stopPropagation()
  const el = e.currentTarget as HTMLElement
  el.setPointerCapture(e.pointerId)
  const x0 = e.clientX
  let moved = false
  const onMove = (ev: PointerEvent): void => {
    const dx = ev.clientX - x0
    if (!moved && Math.abs(dx) < threshold) return
    moved = true
    handlers.move(ev, dx)
  }
  const onUp = (ev: PointerEvent): void => {
    el.removeEventListener('pointermove', onMove)
    el.removeEventListener('pointerup', onUp)
    el.removeEventListener('pointercancel', onUp)
    if (el.hasPointerCapture(ev.pointerId)) el.releasePointerCapture(ev.pointerId)
    handlers.up?.(ev, moved)
  }
  el.addEventListener('pointermove', onMove)
  el.addEventListener('pointerup', onUp)
  el.addEventListener('pointercancel', onUp)
}

export function Timeline() {
  const source = useEditor(selectActive)
  const segments = useEditor((s) => s.segments)
  const selectedId = useEditor((s) => s.selectedId)
  const inPoint = useEditor((s) => s.inPoint)
  const outPoint = useEditor((s) => s.outPoint)
  const zoom = useEditor((s) => s.zoom)

  const scrollRef = useRef<HTMLDivElement>(null)
  const playheadRef = useRef<HTMLDivElement>(null)
  const waveRef = useRef<HTMLCanvasElement>(null)
  const pendingScroll = useRef<{ t: number; anchorX: number } | null>(null)
  const [width, setWidth] = useState(800)
  const [scrollLeft, setScrollLeft] = useRafState(0)

  const duration = source?.duration ?? 0
  const fitPps = duration > 0 ? Math.max(0.0005, (width - PAD * 2) / duration) : 1
  const maxZoom = Math.max(1, 300 / fitPps)
  const z = clamp(zoom, 1, maxZoom)
  const pps = fitPps * z
  const contentWidth = Math.max(width, Math.ceil(duration * pps) + PAD * 2)
  const fps = source?.info.video?.fps || 30
  const view = useRef({ pps, z, maxZoom, duration })
  view.current = { pps, z, maxZoom, duration }

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setWidth(el.clientWidth))
    ro.observe(el)
    setWidth(el.clientWidth)
    return () => ro.disconnect()
  }, [])

  const timeAt = (clientX: number): number => {
    const el = scrollRef.current
    if (!el) return 0
    const rect = el.getBoundingClientRect()
    return clamp((clientX - rect.left + el.scrollLeft - PAD) / view.current.pps, 0, view.current.duration)
  }

  // 缩放后按锚点恢复滚动位置
  useLayoutEffect(() => {
    const p = pendingScroll.current
    const el = scrollRef.current
    if (p && el) {
      el.scrollLeft = Math.max(0, PAD + p.t * pps - p.anchorX)
      setScrollLeft(el.scrollLeft)
      pendingScroll.current = null
    }
  }, [pps, setScrollLeft])

  const zoomTo = (next: number, anchor?: { t: number; anchorX: number }): void => {
    const el = scrollRef.current
    const t = anchor?.t ?? useEditor.getState().currentTime
    const anchorX = anchor?.anchorX ?? (el ? PAD + t * view.current.pps - el.scrollLeft : width / 2)
    pendingScroll.current = { t, anchorX }
    editor.setZoom(clamp(next, 1, view.current.maxZoom))
  }

  // Ctrl/⌘ + 滚轮缩放（触控板双指捏合同样会产生 ctrlKey 滚轮事件）
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      if (!(e.ctrlKey || e.metaKey)) return
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      const anchorX = e.clientX - rect.left
      const t = (anchorX + el.scrollLeft - PAD) / view.current.pps
      pendingScroll.current = { t, anchorX }
      editor.setZoom(clamp(view.current.z * Math.exp(-e.deltaY * 0.01), 1, view.current.maxZoom))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  // 播放头：订阅 currentTime 直接更新 DOM；播放时自动翻页跟随
  useEffect(() => {
    const update = (t: number): void => {
      const x = PAD + t * pps
      if (playheadRef.current) playheadRef.current.style.transform = `translateX(${x}px)`
      const sc = scrollRef.current
      if (sc && useEditor.getState().playing && (x > sc.scrollLeft + sc.clientWidth - 24 || x < sc.scrollLeft)) {
        sc.scrollLeft = Math.max(0, x - 48)
      }
    }
    update(useEditor.getState().currentTime)
    return useEditor.subscribe((s, prev) => {
      if (s.currentTime !== prev.currentTime) update(s.currentTime)
    })
  }, [pps])

  // 波形：只绘制可视窗口
  const waveform = source?.waveform
  useEffect(() => {
    const c = waveRef.current
    if (!c || !waveform?.length || !(duration > 0)) return
    const dpr = window.devicePixelRatio || 1
    c.width = Math.round(width * dpr)
    c.height = Math.round(WAVE_H * dpr)
    c.style.width = `${width}px`
    c.style.height = `${WAVE_H}px`
    const ctx = c.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, WAVE_H)
    ctx.fillStyle = getComputedStyle(c).color
    const n = waveform.length
    const mid = WAVE_H / 2
    for (let x = 0; x < width; x++) {
      const t0 = (scrollLeft + x - PAD) / pps
      const t1 = t0 + 1 / pps
      if (t1 < 0 || t0 > duration) continue
      const i0 = clamp(Math.floor((t0 / duration) * n), 0, n - 1)
      const i1 = clamp(Math.floor((t1 / duration) * n), i0, n - 1)
      let peak = 0
      for (let i = i0; i <= i1; i++) if (waveform[i]! > peak) peak = waveform[i]!
      const h = Math.max(1, peak * (WAVE_H - 6))
      ctx.fillRect(x, mid - h / 2, 1, h)
    }
  }, [waveform, width, scrollLeft, pps, duration])

  // 可视窗口内的刻度
  const ticks = useMemo(
    () =>
      rulerTicks(duration, pps, 90, {
        from: (scrollLeft - PAD) / pps - 1,
        to: (scrollLeft + width) / pps + 1
      }),
    [duration, pps, scrollLeft, width]
  )

  // 可视窗口内的缩略图格子
  const tiles = useMemo(() => {
    const items = source?.thumbs?.items
    const v = source?.info.video
    if (!items?.length || !v || !(duration > 0)) return []
    const tileW = Math.max(40, Math.round(THUMB_H * (v.width / v.height || 16 / 9)))
    const first = Math.max(0, Math.floor((scrollLeft - PAD) / tileW))
    const last = Math.min(Math.ceil((duration * pps) / tileW), Math.ceil((scrollLeft + width) / tileW))
    const out: Array<{ x: number; w: number; path: string }> = []
    for (let i = first; i < last; i++) {
      const x = PAD + i * tileW
      const t = (i * tileW + tileW / 2) / pps
      const idx = clamp(Math.floor((t / duration) * items.length), 0, items.length - 1)
      out.push({ x, w: Math.min(tileW, PAD + duration * pps - x), path: items[idx]!.path })
    }
    return out
  }, [source?.thumbs, source?.info.video, duration, pps, scrollLeft, width])

  const own = useMemo(
    () => segments.map((seg, index) => ({ seg, index })).filter(({ seg }) => seg.sourceKey === source?.key),
    [segments, source?.key]
  )

  const onRulerDown = (e: ReactPointerEvent): void => {
    player.seek(timeAt(e.clientX))
    drag(e, { move: (ev) => player.seek(timeAt(ev.clientX)) }, 0)
  }

  const onTrackDown = (e: ReactPointerEvent): void => {
    const t0 = timeAt(e.clientX)
    drag(e, {
      move: (ev) => {
        const t = timeAt(ev.clientX)
        editor.setRange(snapToFrame(Math.min(t0, t), fps), snapToFrame(Math.max(t0, t), fps))
      },
      up: (_ev, moved) => {
        if (!moved) {
          player.seek(t0)
          return
        }
        const s = useEditor.getState()
        if (s.inPoint !== null && s.outPoint !== null && s.outPoint - s.inPoint < MIN_SEGMENT_SEC) editor.clearRange()
      }
    })
  }

  const onSegmentDown = (e: ReactPointerEvent, seg: Segment, mode: 'start' | 'end' | 'move'): void => {
    const orig = { ...seg }
    const t0 = timeAt(e.clientX)
    let began = false
    drag(e, {
      move: (ev) => {
        if (!began) {
          began = true
          editor.beginEdit()
          editor.select(seg.id)
        }
        const dt = timeAt(ev.clientX) - t0
        if (mode === 'move') {
          const m = moveSegment(orig, snapToFrame(dt, fps), duration)
          editor.updateSegmentLive(seg.id, { start: m.start, end: m.end })
        } else {
          const edge = snapToFrame(orig[mode] + dt, fps)
          const tr = trimSegment(orig, mode, edge, duration)
          editor.updateSegmentLive(seg.id, { start: tr.start, end: tr.end })
          player.seek(mode === 'start' ? tr.start : tr.end)
        }
      },
      up: (_ev, moved) => {
        if (!moved) {
          editor.select(seg.id)
          player.seek(seg.start)
        }
      }
    })
  }

  const rangeValid = inPoint !== null && outPoint !== null && outPoint - inPoint >= MIN_SEGMENT_SEC
  const zoomSlider = maxZoom > 1 ? Math.round((Math.log(z) / Math.log(maxZoom)) * 100) : 0

  return (
    <div className="timeline">
      <div className="timeline-toolbar">
        <div className="row gap-sm">
          <button
            className="btn sm"
            disabled={!source}
            title="在播放头处设置入点 (I)"
            onClick={() => editor.setIn(useEditor.getState().currentTime)}
          >
            <Icon name="inPoint" size={14} /> 入点
          </button>
          <button
            className="btn sm"
            disabled={!source}
            title="在播放头处设置出点 (O)"
            onClick={() => editor.setOut(useEditor.getState().currentTime)}
          >
            <Icon name="outPoint" size={14} /> 出点
          </button>
          <button
            className="btn sm primary"
            disabled={!rangeValid}
            title="将选区添加为片段 (Enter)"
            onClick={() => editor.addFromRange()}
            data-testid="add-segment"
          >
            <Icon name="plus" size={14} /> 添加片段
          </button>
          <button
            className="btn sm"
            disabled={!rangeValid}
            title="删除选区，保留其余部分 (Shift+Delete)"
            onClick={() => editor.removeRange()}
          >
            <Icon name="scissors" size={14} /> 删除选区
          </button>
          <span className="divider" />
          <button
            className="btn sm"
            disabled={!source}
            title="整段加入片段列表 (A)"
            onClick={() => editor.addWholeSource()}
          >
            整段加入
          </button>
          <button
            className="btn sm"
            disabled={!source}
            title="在播放头处分割片段 (S)"
            onClick={() => editor.splitAtPlayhead()}
          >
            <Icon name="split" size={14} /> 分割
          </button>
          {inPoint !== null || outPoint !== null ? (
            <span className="muted small mono range-info">
              选区 {inPoint !== null ? formatTime(inPoint) : '--'} → {outPoint !== null ? formatTime(outPoint) : '--'}
              {rangeValid ? `（${(outPoint! - inPoint!).toFixed(2)}s）` : ''}
              <button className="link small" onClick={() => editor.clearRange()}>
                清除
              </button>
            </span>
          ) : (
            <span className="muted small hint">拖动缩略图框选区间，或用 I / O 标记入出点</span>
          )}
        </div>
        <div className="row gap-sm">
          <button className="icon-btn" title="缩小 (-)" disabled={!source || z <= 1} onClick={() => zoomTo(z / 1.5)}>
            <Icon name="zoomOut" size={16} />
          </button>
          <input
            type="range"
            className="zoom-slider"
            min={0}
            max={100}
            value={zoomSlider}
            disabled={!source || maxZoom <= 1}
            onChange={(e) => zoomTo(Math.pow(maxZoom, Number(e.target.value) / 100))}
            aria-label="时间轴缩放"
          />
          <button
            className="icon-btn"
            title="放大 (+)"
            disabled={!source || z >= maxZoom}
            onClick={() => zoomTo(z * 1.5)}
          >
            <Icon name="zoomIn" size={16} />
          </button>
          <button className="btn sm" disabled={!source || z === 1} onClick={() => zoomTo(1, { t: 0, anchorX: 0 })}>
            适应
          </button>
        </div>
      </div>

      <div
        className="timeline-scroll"
        ref={scrollRef}
        onScroll={(e) => setScrollLeft(e.currentTarget.scrollLeft)}
        data-testid="timeline"
      >
        {!source ? (
          <div className="timeline-empty">导入视频后，在这里标记入点 / 出点，添加多个片段</div>
        ) : (
          <div className="timeline-content" style={{ width: contentWidth }}>
            <div className="tl-ruler" style={{ height: RULER_H }} onPointerDown={onRulerDown}>
              {ticks.minor.map((t) => (
                <div key={`m${t}`} className="tick minor" style={{ left: PAD + t * pps }} />
              ))}
              {ticks.major.map((t) => (
                <div key={`M${t}`} className="tick major" style={{ left: PAD + t * pps }}>
                  <span>{formatTime(t, { ms: ticks.step < 1 })}</span>
                </div>
              ))}
            </div>

            <div className="tl-track" onPointerDown={onTrackDown}>
              <div className="tl-thumbs" style={{ height: THUMB_H }}>
                {tiles.map((tile) => (
                  <img
                    key={tile.x}
                    src={toMediaUrl(tile.path)}
                    style={{ left: tile.x, width: tile.w, height: THUMB_H }}
                    draggable={false}
                    decoding="async"
                    alt=""
                  />
                ))}
                {!source.thumbs && <div className="tl-loading">正在生成缩略图…</div>}
              </div>
              {source.info.audio && (
                <div className="tl-wave" style={{ height: WAVE_H }}>
                  {waveform?.length ? (
                    <canvas ref={waveRef} className="wave-canvas" style={{ left: scrollLeft }} />
                  ) : (
                    <div className="tl-loading">正在分析音频…</div>
                  )}
                </div>
              )}
            </div>

            <div className="tl-lane">
              {own.map(({ seg, index }) => (
                <div
                  key={seg.id}
                  className={`tl-seg ${seg.id === selectedId ? 'selected' : ''}`}
                  style={{
                    left: PAD + seg.start * pps,
                    width: Math.max(4, (seg.end - seg.start) * pps),
                    background: seg.color
                  }}
                  onPointerDown={(e) => onSegmentDown(e, seg, 'move')}
                  onDoubleClick={() => player.playSegment(seg)}
                  title={`#${index + 1} ${formatTime(seg.start)} → ${formatTime(seg.end)}（双击试听）`}
                  data-testid="timeline-segment"
                >
                  <div className="handle left" onPointerDown={(e) => onSegmentDown(e, seg, 'start')} />
                  <span className="seg-label">#{index + 1}</span>
                  <div className="handle right" onPointerDown={(e) => onSegmentDown(e, seg, 'end')} />
                </div>
              ))}
            </div>

            {inPoint !== null && outPoint !== null && (
              <div
                className="tl-range"
                style={{ left: PAD + inPoint * pps, width: Math.max(1, (outPoint - inPoint) * pps) }}
              />
            )}
            {inPoint !== null && <div className="tl-marker in" style={{ left: PAD + inPoint * pps }} />}
            {outPoint !== null && <div className="tl-marker out" style={{ left: PAD + outPoint * pps }} />}

            <div className="tl-playhead" ref={playheadRef}>
              <div className="tl-playhead-knob" />
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
