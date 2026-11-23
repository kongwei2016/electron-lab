/**
 * 本地业务数据：最近打开的文件、剪辑工程（自动保存 / 恢复上次工程）。
 */
import { basename, join } from 'node:path'
import type { Project, ProjectSummary, RecentFile } from '@shared/types'
import { projectSchema } from '../ipc/schemas'
import { logger } from '../logger'
import { JsonStore } from './json-store'

const log = logger.scope('library')
const MAX_RECENT = 30
const MAX_PROJECTS = 50

interface RecentData {
  items: RecentFile[]
}

interface ProjectData {
  lastProjectId: string | null
  items: Record<string, Project>
}

export class Library {
  private readonly recent: JsonStore<RecentData>
  private readonly projects: JsonStore<ProjectData>

  constructor(dataDir: string) {
    this.recent = new JsonStore<RecentData>({
      file: join(dataDir, 'recent.json'),
      version: 1,
      defaults: () => ({ items: [] }),
      sanitize: (d) => {
        const items = Array.isArray((d as RecentData)?.items) ? (d as RecentData).items : []
        return {
          items: items
            .filter((i) => typeof i?.path === 'string' && typeof i?.openedAt === 'number')
            .slice(0, MAX_RECENT)
        }
      },
      logger: log
    })
    this.projects = new JsonStore<ProjectData>({
      file: join(dataDir, 'projects.json'),
      version: 1,
      defaults: () => ({ lastProjectId: null, items: {} }),
      debounceMs: 800,
      sanitize: (d) => {
        const raw = (d ?? {}) as Partial<ProjectData>
        const items: Record<string, Project> = {}
        for (const p of Object.values(raw.items ?? {})) {
          const r = projectSchema.safeParse(p)
          if (r.success) items[r.data.id] = r.data
          else log.warn('丢弃损坏的工程记录', r.error.issues[0])
        }
        const last = typeof raw.lastProjectId === 'string' && items[raw.lastProjectId] ? raw.lastProjectId : null
        return { lastProjectId: last, items }
      },
      logger: log
    })
  }

  addRecent(path: string): void {
    this.recent.set((d) => ({
      items: [{ path, name: basename(path), openedAt: Date.now() }, ...d.items.filter((i) => i.path !== path)].slice(
        0,
        MAX_RECENT
      )
    }))
  }

  listRecent(): RecentFile[] {
    return this.recent.get().items
  }

  clearRecent(): void {
    this.recent.set({ items: [] })
  }

  listProjects(): ProjectSummary[] {
    return Object.values(this.projects.get().items)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(summarize)
  }

  getProject(id: string): Project | null {
    return this.projects.get().items[id] ?? null
  }

  lastProject(): Project | null {
    const { lastProjectId, items } = this.projects.get()
    return lastProjectId ? (items[lastProjectId] ?? null) : null
  }

  saveProject(project: Project): ProjectSummary {
    const saved: Project = { ...project, updatedAt: Date.now() }
    this.projects.set((d) => {
      const items = { ...d.items, [saved.id]: saved }
      // 超出上限时淘汰最久未修改的工程
      const ids = Object.values(items)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((p) => p.id)
      for (const old of ids.slice(MAX_PROJECTS)) delete items[old]
      return { lastProjectId: saved.id, items }
    })
    return summarize(saved)
  }

  deleteProject(id: string): void {
    this.projects.set((d) => {
      const items = { ...d.items }
      delete items[id]
      return { lastProjectId: d.lastProjectId === id ? null : d.lastProjectId, items }
    })
  }

  flushSync(): void {
    this.recent.flushSync()
    this.projects.flushSync()
  }
}

function summarize(p: Project): ProjectSummary {
  return {
    id: p.id,
    name: p.name,
    sourceCount: p.sources.length,
    segmentCount: p.segments.length,
    updatedAt: p.updatedAt
  }
}
