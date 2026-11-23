import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import type { StartupMark } from '@shared/types'
import { App } from './App'
import { invoke } from './lib/api'
import { installGlobalErrorHandlers } from './lib/telemetry'
import './styles/global.css'

// 启动打点使用 epoch 时间，主进程换算为「距主进程启动」的统一时间轴
const now = (): number => performance.timeOrigin + performance.now()
const marks: StartupMark[] = [
  { name: 'renderer:navigation-start', t: performance.timeOrigin },
  { name: 'renderer:script-start', t: now() }
]

installGlobalErrorHandlers()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
)

// 首帧绘制后通知主进程：上报打点 + 冲刷排队中的深链接 / 打开文件请求
requestAnimationFrame(() => {
  setTimeout(() => {
    marks.push({ name: 'renderer:first-paint', t: now() })
    void invoke('app.rendererReady', { marks })
  }, 0)
})
