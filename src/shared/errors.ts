/**
 * 统一错误模型：跨进程传输时错误会被序列化为 SerializedError，
 * 接收方再还原为 AppError，保证 code 等结构化信息不丢失（contextBridge / IPC 默认只保留 message）。
 */

export type ErrorCode =
  | 'INVALID_PARAMS'
  | 'PERMISSION_DENIED'
  | 'PATH_NOT_ALLOWED'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'UNTRUSTED_SENDER'
  | 'UNKNOWN_METHOD'
  | 'FFMPEG_NOT_FOUND'
  | 'FFMPEG_FAILED'
  | 'TASK_CANCELED'
  | 'TIMEOUT'
  | 'SERVICE_UNAVAILABLE'
  | 'UNSUPPORTED'
  | 'IO_ERROR'
  | 'INTERNAL'

export interface SerializedError {
  name: string
  code: ErrorCode
  message: string
  stack?: string
  details?: unknown
}

export class AppError extends Error {
  readonly code: ErrorCode
  readonly details?: unknown

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message)
    this.name = 'AppError'
    this.code = code
    this.details = details
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError
}

/** Node 系统错误码 -> 业务错误码 */
const NODE_CODE_MAP: Record<string, ErrorCode> = {
  ENOENT: 'NOT_FOUND',
  ENOTDIR: 'INVALID_PARAMS',
  EISDIR: 'INVALID_PARAMS',
  EEXIST: 'ALREADY_EXISTS',
  ENOTEMPTY: 'ALREADY_EXISTS',
  EACCES: 'PERMISSION_DENIED',
  EPERM: 'PERMISSION_DENIED',
  EBUSY: 'IO_ERROR',
  EMFILE: 'IO_ERROR',
  ENOSPC: 'IO_ERROR',
  EXDEV: 'IO_ERROR',
  ETIMEDOUT: 'TIMEOUT'
}

export function serializeError(err: unknown): SerializedError {
  if (err instanceof AppError) {
    return { name: err.name, code: err.code, message: err.message, stack: err.stack, details: err.details }
  }
  if (err instanceof Error) {
    const nodeCode = (err as NodeLikeError).code
    const code = (nodeCode && NODE_CODE_MAP[nodeCode]) || 'INTERNAL'
    return { name: err.name, code, message: err.message, stack: err.stack }
  }
  return { name: 'Error', code: 'INTERNAL', message: typeof err === 'string' ? err : safeStringify(err) }
}

export function deserializeError(e: SerializedError): AppError {
  const err = new AppError(e.code, e.message, e.details)
  if (e.stack) err.stack = e.stack
  return err
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return typeof err === 'string' ? err : safeStringify(err)
}

interface NodeLikeError extends Error {
  code?: string
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}
