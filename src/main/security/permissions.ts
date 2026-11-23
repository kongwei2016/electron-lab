/**
 * 应用级权限管理（能力模型）：
 *  - 每个敏感能力（写文件、删除、启动程序、打开外链…）对应一个 PermissionKey
 *  - 状态：granted / denied / prompt；prompt 时弹出原生对话框询问，可「记住选择」持久化
 *  - 未勾选记住的授权仅在本次会话有效；并发请求同一权限只弹一次框
 *  - 用户可在 设置 → 权限管理 中随时查看 / 修改 / 重置
 */
import { join } from 'node:path'
import { AppError } from '@shared/errors'
import type { PermissionKey, PermissionRisk, PermissionState, PermissionView } from '@shared/types'
import { JsonStore } from '../store/json-store'
import { logger } from '../logger'

const log = logger.scope('permission')

interface Descriptor {
  title: string
  description: string
  risk: PermissionRisk
  defaultState: PermissionState
}

export const PERMISSIONS: Record<PermissionKey, Descriptor> = {
  'fs.read': {
    title: '读取文件和目录',
    description: '浏览目录、读取文件信息与文本内容',
    risk: 'low',
    defaultState: 'granted'
  },
  'system.info': {
    title: '读取系统信息',
    description: '读取操作系统、CPU、内存、显示器与已安装应用列表',
    risk: 'low',
    defaultState: 'granted'
  },
  'fs.write': {
    title: '修改文件',
    description: '新建文件夹、重命名、复制、写入文件',
    risk: 'medium',
    defaultState: 'prompt'
  },
  'fs.delete': {
    title: '删除文件',
    description: '将文件或文件夹移到废纸篓 / 回收站',
    risk: 'high',
    defaultState: 'prompt'
  },
  'shell.openPath': {
    title: '用默认程序打开文件',
    description: '调用系统默认关联程序打开文件',
    risk: 'medium',
    defaultState: 'prompt'
  },
  'shell.openExternal': {
    title: '打开外部链接',
    description: '在系统默认浏览器中打开网页链接',
    risk: 'medium',
    defaultState: 'prompt'
  },
  'app.launch': {
    title: '启动应用程序',
    description: '启动本机已安装的其他应用程序',
    risk: 'high',
    defaultState: 'prompt'
  },
  'bridge.open': {
    title: '网页请求打开文件',
    description: '允许浏览器网页通过本地服务 / 自定义协议请求客户端打开本地文件',
    risk: 'high',
    defaultState: 'prompt'
  }
}

export interface PromptRequest {
  key: PermissionKey
  title: string
  description: string
  risk: PermissionRisk
  detail?: string
}

export type Prompter = (req: PromptRequest) => Promise<{ allow: boolean; remember: boolean }>

interface GrantRecord {
  state: PermissionState
  updatedAt: number
}

type GrantData = Partial<Record<PermissionKey, GrantRecord>>

const STATES: readonly PermissionState[] = ['granted', 'denied', 'prompt']

export class PermissionManager {
  private readonly store: JsonStore<GrantData>
  private readonly sessionGrants = new Set<PermissionKey>()
  private readonly inflight = new Map<PermissionKey, Promise<boolean>>()

  constructor(
    dataDir: string,
    private readonly prompter: Prompter
  ) {
    this.store = new JsonStore<GrantData>({
      file: join(dataDir, 'permissions.json'),
      version: 1,
      defaults: () => ({}),
      sanitize: (data) => {
        const out: GrantData = {}
        if (data && typeof data === 'object') {
          for (const [k, v] of Object.entries(data as Record<string, GrantRecord>)) {
            if (k in PERMISSIONS && v && STATES.includes(v.state)) {
              out[k as PermissionKey] = { state: v.state, updatedAt: Number(v.updatedAt) || 0 }
            }
          }
        }
        return out
      },
      logger: log
    })
  }

  state(key: PermissionKey): PermissionState {
    return this.store.get()[key]?.state ?? PERMISSIONS[key].defaultState
  }

  list(): PermissionView[] {
    const grants = this.store.get()
    return (Object.keys(PERMISSIONS) as PermissionKey[]).map((key) => ({
      key,
      ...pick(PERMISSIONS[key]),
      state: this.state(key),
      sessionGranted: this.sessionGrants.has(key),
      updatedAt: grants[key]?.updatedAt ?? null
    }))
  }

  set(key: PermissionKey, state: PermissionState): void {
    if (!(key in PERMISSIONS)) throw new AppError('INVALID_PARAMS', `未知权限：${key}`)
    this.sessionGrants.delete(key)
    this.store.set((prev) => ({ ...prev, [key]: { state, updatedAt: Date.now() } }))
    log.info(`权限变更 ${key} -> ${state}`)
  }

  reset(): void {
    this.sessionGrants.clear()
    this.store.set({})
    log.info('权限已重置为默认值')
  }

  /** 确保拥有某权限；被拒绝时抛出 PERMISSION_DENIED */
  async ensure(key: PermissionKey, detail?: string): Promise<void> {
    const state = this.state(key)
    if (state === 'granted' || this.sessionGrants.has(key)) return
    const desc = PERMISSIONS[key]
    if (state === 'denied') {
      throw new AppError('PERMISSION_DENIED', `「${desc.title}」权限已被拒绝，可在 设置 → 权限管理 中修改`, { key })
    }
    let pending = this.inflight.get(key)
    if (!pending) {
      pending = this.ask(key, detail).finally(() => this.inflight.delete(key))
      this.inflight.set(key, pending)
    }
    if (!(await pending)) {
      throw new AppError('PERMISSION_DENIED', `用户拒绝了「${desc.title}」权限`, { key })
    }
  }

  flushSync(): void {
    this.store.flushSync()
  }

  private async ask(key: PermissionKey, detail?: string): Promise<boolean> {
    const desc = PERMISSIONS[key]
    const { allow, remember } = await this.prompter({ key, ...pick(desc), detail })
    log.info(`权限询问 ${key}: ${allow ? '允许' : '拒绝'}${remember ? '（记住）' : ''}`)
    if (remember) this.set(key, allow ? 'granted' : 'denied')
    else if (allow) this.sessionGrants.add(key)
    return allow
  }
}

function pick(d: Descriptor): { title: string; description: string; risk: PermissionRisk } {
  return { title: d.title, description: d.description, risk: d.risk }
}
