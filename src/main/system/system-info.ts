import { app, screen } from 'electron'
import os from 'node:os'
import type { SystemInfo } from '@shared/types'

export function getSystemInfo(): SystemInfo {
  const cpus = os.cpus()
  const primaryId = screen.getPrimaryDisplay().id
  return {
    os: {
      platform: process.platform,
      release: os.release(),
      arch: process.arch,
      version: typeof os.version === 'function' ? os.version() : '',
      uptimeSec: Math.round(os.uptime())
    },
    cpu: {
      model: cpus[0]?.model?.trim() ?? 'unknown',
      cores: cpus.length,
      speedMHz: cpus[0]?.speed ?? 0,
      loadavg: os.loadavg().map((n) => Number(n.toFixed(2)))
    },
    memory: { totalBytes: os.totalmem(), freeBytes: os.freemem() },
    displays: screen.getAllDisplays().map((d) => ({
      id: d.id,
      width: d.size.width,
      height: d.size.height,
      scaleFactor: d.scaleFactor,
      primary: d.id === primaryId
    })),
    gpu: app.getGPUFeatureStatus() as unknown as Record<string, string>
  }
}
