/**
 * IPC 入参校验（zod）。渲染进程被视为「半可信」：所有跨进程输入都必须校验类型与边界。
 */
import { z } from 'zod'

export const pathSchema = z.string().min(1).max(4096)
const id = z.string().min(1).max(128)
const finiteSec = z
  .number()
  .finite()
  .min(0)
  .max(24 * 3600 * 10)

export const fileFilterSchema = z.object({
  name: z.string().max(100),
  extensions: z.array(z.string().max(20)).max(50)
})

export const segmentSchema = z.object({
  id,
  sourceKey: id,
  start: finiteSec,
  end: finiteSec,
  label: z.string().max(200).optional(),
  color: z.string().max(32)
})

export const projectSchema = z.object({
  id,
  name: z.string().min(1).max(200),
  sources: z
    .array(
      z.object({
        key: id,
        path: pathSchema,
        name: z.string().max(512),
        duration: finiteSec,
        proxyPath: pathSchema.optional()
      })
    )
    .max(200),
  segments: z.array(segmentSchema).max(2000),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative()
})

export const exportRequestSchema = z.object({
  outputPath: pathSchema,
  mode: z.enum(['fast', 'precise']),
  segments: z
    .array(z.object({ path: pathSchema, start: finiteSec, end: finiteSec, hasAudio: z.boolean() }))
    .min(1)
    .max(500),
  separateFiles: z.boolean(),
  video: z.object({
    encoder: z.enum(['libx264', 'hardware']),
    crf: z.number().int().min(10).max(40),
    preset: z.enum(['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow']),
    height: z.number().int().min(0).max(4320),
    width: z.number().int().min(0).max(7680),
    fps: z.number().min(0).max(240)
  }),
  audio: z.object({ bitrate: z.enum(['128k', '192k', '256k', '320k']) })
})

export const logEntrySchema = z.object({
  level: z.enum(['debug', 'info', 'warn', 'error']),
  scope: z.string().max(64),
  message: z.string().max(8000),
  time: z.number(),
  meta: z.unknown().optional()
})

export const errorReportSchema = z.object({
  kind: z.string().max(64),
  message: z.string().max(8000),
  stack: z.string().max(32000).optional(),
  extra: z.record(z.string(), z.unknown()).optional()
})

export const permissionKeySchema = z.enum([
  'fs.read',
  'fs.write',
  'fs.delete',
  'shell.openPath',
  'shell.openExternal',
  'app.launch',
  'system.info',
  'bridge.open'
])
