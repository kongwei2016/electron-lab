/**
 * 剪辑器状态（zustand）：
 *  - 媒体库 sources、片段 segments（顺序即导出顺序）、选区 in/out、当前播放时间
 *  - 片段编辑带撤销/重做历史（拖动类操作在开始时打一次快照）
 *  - 工程自动保存到主进程本地存储，启动时可恢复
 */
import { create } from 'zustand'
import { isVideoFile } from '@shared/constants'
import {
  invertRanges,
  moveItem,
  normalizeRange,
  pickColor,
  splitSegment,
  subtractRange,
  type Range
} from '@shared/timeline'
import { clamp } from '@shared/time'
import type { MediaInfo, Project, Segment, TaskInfo, ThumbnailSet } from '@shared/types'
import { invoke } from '../../lib/api'
import { createLogger } from '../../lib/telemetry'
import { toastError, useApp } from '../../store/app-store'

const log = createLogger('editor')
const MAX_HISTORY = 100

export interface EditorSource {
  key: string
  path: string
  name: string
  duration: number
  info: MediaInfo
  proxyPath?: string
  proxyTaskId?: string
  thumbs?: ThumbnailSet
  waveform?: number[]
  previewError?: string
}

interface EditorState {
  projectId: string
  projectName: string
  createdAt: number
  sources: EditorSource[]
  activeKey: string | null
  segments: Segment[]
  selectedId: string | null
  inPoint: number | null
  outPoint: number | null
  currentTime: number
  playing: boolean
  zoom: number
  sequenceMode: boolean
  exportOpen: boolean
  importing: boolean
  past: Segment[][]
  future: Segment[][]
}

const newId = (): string => crypto.randomUUID()

function freshProject(): Pick<EditorState, 'projectId' | 'projectName' | 'createdAt'> {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return {
    projectId: newId(),
    projectName: `未命名工程 ${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`,
    createdAt: Date.now()
  }
}

export const useEditor = create<EditorState>(() => ({
  ...freshProject(),
  sources: [],
  activeKey: null,
  segments: [],
  selectedId: null,
  inPoint: null,
  outPoint: null,
  currentTime: 0,
  playing: false,
  zoom: 1,
  sequenceMode: false,
  exportOpen: false,
  importing: false,
  past: [],
  future: []
}))

const get = useEditor.getState
const set = useEditor.setState

export const selectActive = (s: EditorState): EditorSource | undefined => s.sources.find((x) => x.key === s.activeKey)

function commit(mutate: (segments: Segment[]) => Segment[]): void {
  set((s) => {
    const next = mutate(s.segments)
    if (next === s.segments) return s
    return { past: [...s.past.slice(-(MAX_HISTORY - 1)), s.segments], future: [], segments: next }
  })
}

function patchSource(key: string, patch: Partial<EditorSource>): void {
  set((s) => ({ sources: s.sources.map((x) => (x.key === key ? { ...x, ...patch } : x)) }))
}

export const editor = {
  // ───────────── 媒体导入
  async importPaths(paths: string[]): Promise<void> {
    const videos = paths.filter(isVideoFile)
    if (videos.length === 0) {
      useApp
        .getState()
        .toast({ kind: 'warning', title: '没有可导入的视频文件', detail: '支持 mp4 / mov / mkv / webm / avi 等格式' })
      return
    }
    set({ importing: true })
    try {
      const infos = await invoke('media.import', { paths: videos })
      const existing = new Set(get().sources.map((s) => s.key))
      const added = infos.filter((i) => !existing.has(i.key))
      set((s) => ({
        sources: [
          ...s.sources,
          ...added.map((info) => ({ key: info.key, path: info.path, name: info.name, duration: info.duration, info }))
        ],
        activeKey: infos[0]?.key ?? s.activeKey,
        inPoint: null,
        outPoint: null
      }))
      for (const info of added) {
        void editor.loadAssets(info.key)
        if (!info.playable) {
          useApp.getState().toast({
            kind: 'warning',
            title: `「${info.name}」可能无法直接预览`,
            detail: `编码 ${info.video?.codec ?? '未知'} / ${info.formatName}，可生成预览代理（不影响导出画质）`,
            actions: [{ label: '生成预览代理', run: () => void editor.createProxy(info.key) }],
            timeoutMs: 10_000
          })
        }
      }
      if (added.length) log.info(`导入 ${added.length} 个视频`)
    } catch (err) {
      toastError('导入失败', err)
    } finally {
      set({ importing: false })
    }
  },

  async openImportDialog(): Promise<void> {
    try {
      const paths = await invoke('dialog.openFiles', {
        title: '选择要剪辑的视频',
        multi: true,
        filters: [
          {
            name: '视频',
            extensions: ['mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'flv', 'wmv', 'ts', 'mts', 'mpg', '3gp']
          },
          { name: '所有文件', extensions: ['*'] }
        ]
      })
      if (paths.length) await editor.importPaths(paths)
    } catch (err) {
      toastError('打开文件失败', err)
    }
  },

  async loadAssets(key: string): Promise<void> {
    const settings = useApp.getState().settings?.editor
    const src = get().sources.find((s) => s.key === key)
    if (!src) return
    const count = settings?.thumbnailCount ?? 24
    invoke('media.thumbnails', { key, count, height: 72 })
      .then((thumbs) => patchSource(key, { thumbs }))
      .catch((err) => log.warn('缩略图生成失败', String(err)))
    if ((settings?.showWaveform ?? true) && src.info.audio) {
      const buckets = Math.round(clamp(src.duration * 25, 200, 8000))
      invoke('media.waveform', { key, buckets })
        .then((waveform) => patchSource(key, { waveform }))
        .catch((err) => log.warn('波形生成失败', String(err)))
    }
  },

  async createProxy(key: string): Promise<void> {
    try {
      const task = await invoke('media.createProxy', { key })
      useApp.getState().upsertTask(task)
      patchSource(key, { proxyTaskId: task.id, previewError: undefined })
    } catch (err) {
      toastError('生成预览代理失败', err)
    }
  },

  onTaskFinished(task: TaskInfo): void {
    if (task.kind !== 'proxy' || task.status !== 'succeeded') return
    const key = task.meta?.key
    const out = task.outputs?.[0]
    if (key && out) {
      patchSource(key, { proxyPath: out, previewError: undefined })
      useApp.getState().toast({ kind: 'success', title: '预览代理已生成', detail: '现在可以流畅预览了' })
    }
  },

  setPreviewError(key: string, message: string | undefined): void {
    patchSource(key, { previewError: message })
  },

  removeSource(key: string): void {
    set((s) => {
      const sources = s.sources.filter((x) => x.key !== key)
      return {
        sources,
        activeKey: s.activeKey === key ? (sources[0]?.key ?? null) : s.activeKey,
        segments: s.segments.filter((x) => x.sourceKey !== key),
        past: [...s.past, s.segments],
        future: [],
        inPoint: null,
        outPoint: null
      }
    })
  },

  setActive(key: string): void {
    if (get().activeKey === key) return
    set({ activeKey: key, inPoint: null, outPoint: null, currentTime: 0, zoom: 1 })
  },

  // ───────────── 选区
  setIn(t: number | null): void {
    set((s) => ({ inPoint: t, outPoint: t !== null && s.outPoint !== null && s.outPoint <= t ? null : s.outPoint }))
  },
  setOut(t: number | null): void {
    set((s) => ({ outPoint: t, inPoint: t !== null && s.inPoint !== null && s.inPoint >= t ? null : s.inPoint }))
  },
  setRange(a: number | null, b: number | null): void {
    set({ inPoint: a, outPoint: b })
  },
  clearRange(): void {
    set({ inPoint: null, outPoint: null })
  },

  // ───────────── 片段编辑
  addSegment(range: Range, sourceKey: string): Segment {
    const seg: Segment = {
      id: newId(),
      sourceKey,
      start: range.start,
      end: range.end,
      color: pickColor(get().segments.length)
    }
    commit((segs) => [...segs, seg])
    set({ selectedId: seg.id })
    return seg
  },

  /** 用当前选区（入点/出点）新建片段 */
  addFromRange(): boolean {
    const s = get()
    const src = selectActive(s)
    if (!src || s.inPoint === null || s.outPoint === null) return false
    const range = normalizeRange(s.inPoint, s.outPoint, src.duration)
    if (!range) return false
    editor.addSegment(range, src.key)
    set({ inPoint: null, outPoint: null })
    return true
  },

  /** 整段加入（配合「分割」工作流：先整段加入，再在播放头处切开、删除不要的部分） */
  addWholeSource(): void {
    const src = selectActive(get())
    if (src) editor.addSegment({ start: 0, end: src.duration }, src.key)
  },

  /** 在播放头处分割片段（优先选中的片段） */
  splitAtPlayhead(): boolean {
    const s = get()
    const src = selectActive(s)
    if (!src) return false
    const t = s.currentTime
    const target =
      s.segments.find((x) => x.id === s.selectedId && x.sourceKey === src.key && t > x.start && t < x.end) ??
      s.segments.find((x) => x.sourceKey === src.key && t > x.start && t < x.end)
    if (!target) return false
    const parts = splitSegment(target, t, newId())
    if (!parts) return false
    commit((segs) => segs.flatMap((x) => (x.id === target.id ? parts : [x])))
    set({ selectedId: parts[1].id })
    return true
  },

  /** 删除选区、保留其余：对当前视频的片段做减法；若当前视频还没有片段，则以整段为基础 */
  removeRange(): boolean {
    const s = get()
    const src = selectActive(s)
    if (!src || s.inPoint === null || s.outPoint === null) return false
    const cut = normalizeRange(s.inPoint, s.outPoint, src.duration)
    if (!cut) return false
    const own = s.segments.filter((x) => x.sourceKey === src.key)
    if (own.length === 0) {
      const keep = invertRanges([cut], src.duration)
      commit((segs) => [
        ...segs,
        ...keep.map((r, i) => ({
          id: newId(),
          sourceKey: src.key,
          start: r.start,
          end: r.end,
          color: pickColor(segs.length + i)
        }))
      ])
    } else {
      commit((segs) => segs.flatMap((x) => (x.sourceKey === src.key ? subtractRange(x, cut, newId) : [x])))
    }
    set({ inPoint: null, outPoint: null })
    return true
  },

  deleteSegment(id: string): void {
    commit((segs) => segs.filter((x) => x.id !== id))
    set((s) => ({ selectedId: s.selectedId === id ? null : s.selectedId }))
  },

  deleteSelected(): boolean {
    const id = get().selectedId
    if (!id) return false
    editor.deleteSegment(id)
    return true
  },

  moveSegment(from: number, to: number): void {
    if (from === to) return
    commit((segs) => moveItem(segs, from, to))
  },

  /** 拖动开始：记录一次历史快照 */
  beginEdit(): void {
    set((s) => ({ past: [...s.past.slice(-(MAX_HISTORY - 1)), s.segments], future: [] }))
  },

  /** 拖动过程中的实时更新（不写历史） */
  updateSegmentLive(id: string, patch: Partial<Segment>): void {
    set((s) => ({ segments: s.segments.map((x) => (x.id === id ? { ...x, ...patch } : x)) }))
  },

  renameSegment(id: string, label: string): void {
    commit((segs) => segs.map((x) => (x.id === id ? { ...x, label: label || undefined } : x)))
  },

  select(id: string | null): void {
    set({ selectedId: id })
  },

  clearSegments(): void {
    commit(() => [])
    set({ selectedId: null })
  },

  undo(): void {
    set((s) => {
      const prev = s.past[s.past.length - 1]
      if (!prev) return s
      return { past: s.past.slice(0, -1), future: [s.segments, ...s.future], segments: prev }
    })
  },

  redo(): void {
    set((s) => {
      const next = s.future[0]
      if (!next) return s
      return { past: [...s.past, s.segments], future: s.future.slice(1), segments: next }
    })
  },

  setZoom(zoom: number): void {
    set({ zoom: Math.max(1, zoom) })
  },

  openExport(open: boolean): void {
    if (open && get().segments.length === 0) {
      useApp.getState().toast({ kind: 'warning', title: '还没有片段', detail: '先在时间轴上标记入点/出点并添加片段' })
      return
    }
    set({ exportOpen: open })
  },

  // ───────────── 工程
  toProject(): Project {
    const s = get()
    return {
      id: s.projectId,
      name: s.projectName,
      sources: s.sources.map((x) => ({
        key: x.key,
        path: x.path,
        name: x.name,
        duration: x.duration,
        proxyPath: x.proxyPath
      })),
      segments: s.segments,
      createdAt: s.createdAt,
      updatedAt: Date.now()
    }
  },

  async saveProject(silent = false): Promise<void> {
    const s = get()
    if (s.sources.length === 0) return
    try {
      await invoke('projects.save', editor.toProject())
      if (!silent) useApp.getState().toast({ kind: 'success', title: '工程已保存', detail: s.projectName })
    } catch (err) {
      if (!silent) toastError('保存工程失败', err)
      else log.warn('自动保存失败', String(err))
    }
  },

  async loadProject(project: Project): Promise<void> {
    const paths = project.sources.map((x) => x.path)
    let infos: MediaInfo[] = []
    try {
      infos = paths.length ? await invoke('media.import', { paths }) : []
    } catch (err) {
      toastError('恢复工程时部分视频无法打开', err)
    }
    // 文件被修改过时 key 会变化：按路径重新映射
    const keyMap = new Map<string, string>()
    for (const old of project.sources) {
      const info = infos.find((i) => i.path === old.path)
      if (info) keyMap.set(old.key, info.key)
    }
    const segments = project.segments
      .filter((x) => keyMap.has(x.sourceKey))
      .map((x) => ({ ...x, sourceKey: keyMap.get(x.sourceKey)! }))
    set({
      projectId: project.id,
      projectName: project.name,
      createdAt: project.createdAt,
      sources: infos.map((info) => ({
        key: info.key,
        path: info.path,
        name: info.name,
        duration: info.duration,
        info,
        proxyPath: project.sources.find((x) => x.path === info.path)?.proxyPath
      })),
      activeKey: infos[0]?.key ?? null,
      segments,
      past: [],
      future: [],
      selectedId: null,
      inPoint: null,
      outPoint: null
    })
    for (const info of infos) void editor.loadAssets(info.key)
    log.info(`已恢复工程 ${project.name}：${infos.length} 个视频，${segments.length} 个片段`)
  },

  newProject(): void {
    set({
      ...freshProject(),
      sources: [],
      activeKey: null,
      segments: [],
      past: [],
      future: [],
      selectedId: null,
      inPoint: null,
      outPoint: null,
      currentTime: 0
    })
  }
}

/** 片段 / 媒体变化后 1s 自动保存（防抖） */
let autosaveInstalled = false
export function installAutosave(): void {
  if (autosaveInstalled) return
  autosaveInstalled = true
  let timer: ReturnType<typeof setTimeout> | null = null
  useEditor.subscribe((s, prev) => {
    if (s.segments === prev.segments && s.sources === prev.sources && s.projectName === prev.projectName) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => void editor.saveProject(true), 1000)
  })
}

// ───────────────────────── 播放控制器 ─────────────────────────

/**
 * 播放控制器（单例）：持有 <video> 元素，负责
 *  - rAF 驱动的播放头同步（比 timeupdate 的 4Hz 更平滑）
 *  - 片段试听（播放到片段结尾自动停止）
 *  - 成片预览（按片段顺序跨视频连续播放）
 */
class PlayerController {
  private video: HTMLVideoElement | null = null
  private raf = 0
  private stopAt: number | null = null
  private sequenceIndex = -1
  private pending: { time: number; play: boolean } | null = null

  attach(video: HTMLVideoElement | null): void {
    this.video = video
  }

  get element(): HTMLVideoElement | null {
    return this.video
  }

  /** <video> loadedmetadata 时调用：应用切换视频前挂起的定位 */
  onLoaded(): void {
    const v = this.video
    if (!v || !this.pending) return
    const { time, play } = this.pending
    this.pending = null
    v.currentTime = time
    if (play) void v.play().catch(() => undefined)
  }

  onPlayStateChange(playing: boolean): void {
    set({ playing })
    if (playing) this.loop()
    else {
      cancelAnimationFrame(this.raf)
      this.sync()
    }
  }

  private sync(): void {
    const v = this.video
    if (v) set({ currentTime: v.currentTime })
  }

  private loop = (): void => {
    const v = this.video
    if (!v) return
    const t = v.currentTime
    set({ currentTime: t })
    if (this.stopAt !== null && t >= this.stopAt - 0.02) {
      if (this.sequenceIndex >= 0) {
        this.advanceSequence()
      } else {
        v.pause()
        v.currentTime = this.stopAt
        this.stopAt = null
      }
    }
    if (!v.paused) this.raf = requestAnimationFrame(this.loop)
  }

  toggle(): void {
    const v = this.video
    if (!v || !v.src) return
    if (v.paused) {
      if (v.ended || v.currentTime >= v.duration - 0.01) v.currentTime = 0
      void v.play().catch(() => undefined)
    } else this.pause()
  }

  pause(): void {
    this.stopAt = null
    this.stopSequence()
    this.video?.pause()
  }

  seek(t: number): void {
    const v = this.video
    const src = selectActive(get())
    if (!v || !src) return
    const time = clamp(t, 0, src.duration)
    this.stopAt = null
    this.stopSequence()
    v.currentTime = time
    set({ currentTime: time })
  }

  step(frames: number): void {
    const src = selectActive(get())
    const fps = src?.info.video?.fps || 30
    this.video?.pause()
    this.seek(get().currentTime + frames / fps)
  }

  /** 试听某个片段：从片段起点播放到终点停止 */
  playSegment(seg: Segment): void {
    this.stopSequence()
    this.playRange(seg.sourceKey, seg.start, seg.end)
  }

  private playRange(sourceKey: string, start: number, end: number): void {
    const v = this.video
    if (!v) return
    this.stopAt = end
    if (get().activeKey !== sourceKey) {
      this.pending = { time: start, play: true }
      set({ activeKey: sourceKey, inPoint: null, outPoint: null })
      return
    }
    v.currentTime = start
    void v.play().catch(() => undefined)
  }

  /** 成片预览：按列表顺序依次播放所有片段 */
  playSequence(): void {
    const segs = get().segments
    if (segs.length === 0) return
    this.sequenceIndex = 0
    set({ sequenceMode: true })
    const first = segs[0]!
    set({ selectedId: first.id })
    this.playRange(first.sourceKey, first.start, first.end)
  }

  private advanceSequence(): void {
    const segs = get().segments
    this.sequenceIndex++
    const next = segs[this.sequenceIndex]
    if (!next) {
      this.video?.pause()
      this.stopAt = null
      this.stopSequence()
      return
    }
    set({ selectedId: next.id })
    this.playRange(next.sourceKey, next.start, next.end)
  }

  stopSequence(): void {
    if (this.sequenceIndex >= 0) {
      this.sequenceIndex = -1
      set({ sequenceMode: false })
    }
  }
}

export const player = new PlayerController()
