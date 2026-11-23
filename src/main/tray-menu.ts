/**
 * 系统托盘 + 应用菜单。菜单命令统一转换为 menu.command 事件推给渲染进程处理。
 */
import { app, Menu, nativeImage, shell, Tray, type MenuItemConstructorOptions } from 'electron'
import type { MenuCommand } from '@shared/types'
import { isDev, isMac } from './env'
import { appIconForTray } from './window'

export interface MenuActions {
  command: (cmd: MenuCommand) => void
  showWindow: () => void
  checkUpdates: () => void
  openLogs: () => void
  quit: () => void
}

export function buildAppMenu(actions: MenuActions): void {
  const cmd = (command: MenuCommand) => () => actions.command(command)
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' as const, label: `关于 ${app.name}` },
              { type: 'separator' as const },
              { label: '设置…', accelerator: 'CmdOrCtrl+,', click: cmd('navigate:settings') },
              { label: '检查更新…', click: actions.checkUpdates },
              { type: 'separator' as const },
              { role: 'services' as const, label: '服务' },
              { type: 'separator' as const },
              { role: 'hide' as const, label: `隐藏 ${app.name}` },
              { role: 'hideOthers' as const, label: '隐藏其他' },
              { role: 'unhide' as const, label: '全部显示' },
              { type: 'separator' as const },
              { label: `退出 ${app.name}`, accelerator: 'Cmd+Q', click: actions.quit }
            ]
          }
        ]
      : []),
    {
      label: '文件',
      submenu: [
        { label: '打开视频…', accelerator: 'CmdOrCtrl+O', click: cmd('open-video') },
        { label: '保存工程', accelerator: 'CmdOrCtrl+S', click: cmd('save-project') },
        { label: '导出…', accelerator: 'CmdOrCtrl+E', click: cmd('export') },
        { type: 'separator' },
        isMac ? { role: 'close', label: '关闭窗口' } : { label: '退出', accelerator: 'Alt+F4', click: actions.quit }
      ]
    },
    {
      label: '编辑',
      submenu: [
        // 撤销/重做交给剪辑器（输入框内的撤销由页面自行处理）
        { label: '撤销', accelerator: 'CmdOrCtrl+Z', click: cmd('undo') },
        { label: '重做', accelerator: isMac ? 'Shift+Cmd+Z' : 'Ctrl+Y', click: cmd('redo') },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '视图',
      submenu: [
        { label: '剪辑', accelerator: 'CmdOrCtrl+1', click: cmd('navigate:editor') },
        { label: '文件', accelerator: 'CmdOrCtrl+2', click: cmd('navigate:files') },
        { label: '应用与系统', accelerator: 'CmdOrCtrl+3', click: cmd('navigate:apps') },
        { label: '设置', accelerator: 'CmdOrCtrl+4', click: cmd('navigate:settings') },
        { label: '诊断', accelerator: 'CmdOrCtrl+5', click: cmd('navigate:diagnostics') },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
        ...(isDev
          ? ([
              { type: 'separator' },
              { role: 'reload', label: '重新加载' },
              { role: 'toggleDevTools', label: '开发者工具' }
            ] as MenuItemConstructorOptions[])
          : [])
      ]
    },
    { role: 'windowMenu', label: '窗口' },
    {
      role: 'help',
      label: '帮助',
      submenu: [
        { label: '诊断信息', click: cmd('navigate:diagnostics') },
        { label: '打开日志目录', click: actions.openLogs },
        { label: '检查更新…', click: actions.checkUpdates },
        { type: 'separator' },
        { label: 'Electron 文档', click: () => void shell.openExternal('https://www.electronjs.org/docs') }
      ]
    }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

export function createTray(actions: MenuActions): Tray {
  const image = nativeImage.createFromPath(appIconForTray())
  if (isMac) image.setTemplateImage(true)
  const tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image)
  tray.setToolTip(app.name)
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '显示主窗口', click: actions.showWindow },
      { label: '打开视频…', click: () => actions.command('open-video') },
      { type: 'separator' },
      { label: '检查更新…', click: actions.checkUpdates },
      { label: '打开日志目录', click: actions.openLogs },
      { type: 'separator' },
      { label: '退出', click: actions.quit }
    ])
  )
  if (!isMac) tray.on('click', actions.showWindow)
  return tray
}
