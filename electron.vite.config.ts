import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

const shared = resolve('src/shared')

/**
 * 三个构建目标：
 *  - main：主进程（本地服务 src/service 通过 `?modulePath` 导入，作为独立 chunk 输出给 utilityProcess）
 *  - preload：预加载脚本（sandbox 模式要求单文件 CJS，依赖全部打包进来）
 *  - renderer：React 页面，按页面拆包
 * package.json 中 dependencies（electron-updater）自动 external，其余依赖打包进产物，减少运行时模块解析。
 */
export default defineConfig({
  main: {
    resolve: { alias: { '@shared': shared } }
  },
  preload: {
    resolve: { alias: { '@shared': shared } }
  },
  renderer: {
    resolve: {
      alias: {
        '@shared': shared,
        '@renderer': resolve('src/renderer/src')
      }
    },
    plugins: [react()],
    build: {
      // electron-vite 默认不压缩；渲染进程压缩后体积约减少 60%，缩短解析时间
      minify: true,
      // hidden：生成 .map 供异常平台还原堆栈，但产物中不引用、也不打进安装包
      sourcemap: 'hidden'
    }
  }
})
