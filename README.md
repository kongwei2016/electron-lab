# ElectronLab

基于 **Electron 45 + TypeScript + Node + FFmpeg** 的 Windows / macOS 本地视频剪辑客户端：导入本地视频，预览、标记多个片段、排序，一键无损或精确导出。

架构细节见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 需求与实现对照

| #   | 需求                                                       | 实现位置                                                                                                                                                                                                                                                                                                                                                           |
| --- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Electron + TS + Node + FFmpeg 的 Win / Mac 客户端          | 整个工程；FFmpeg 按平台分发：[`scripts/fetch-ffmpeg.mjs`](scripts/fetch-ffmpeg.mjs)                                                                                                                                                                                                                                                                                |
| 2   | 主进程 / 渲染进程 / 本地服务通信架构                       | 类型化 IPC 契约 [`src/shared/ipc.ts`](src/shared/ipc.ts) + 网关 [`src/main/ipc/router.ts`](src/main/ipc/router.ts)；本地服务（utilityProcess）RPC [`src/shared/rpc.ts`](src/shared/rpc.ts)、Supervisor [`src/main/service-host.ts`](src/main/service-host.ts)；服务 → 页面 MessagePort 直连                                                                        |
| 3   | 文件、目录、应用程序等系统资源访问与管理                   | [`src/main/system/`](src/main/system/)；页面：文件、应用与系统                                                                                                                                                                                                                                                                                                     |
| 4   | 浏览器交互（自定义协议唤起）、本地存储、用户配置、权限管理 | 深链接 [`src/shared/deeplink.ts`](src/shared/deeplink.ts)、本地 HTTP 桥 [`src/service/http-bridge.ts`](src/service/http-bridge.ts)、示例网页 [`docs/browser-integration.html`](docs/browser-integration.html)；存储 [`src/main/store/`](src/main/store/)；配置 [`src/shared/settings.ts`](src/shared/settings.ts)；权限 [`src/main/security/`](src/main/security/) |
| 5   | 构建、打包、安装、自动更新；跨平台兼容与稳定性             | [`electron-builder.yml`](electron-builder.yml)、[`build/installer.nsh`](build/installer.nsh)、[`src/main/updater.ts`](src/main/updater.ts)、[`scripts/update-server.mjs`](scripts/update-server.mjs)、[`.github/workflows/`](.github/workflows/)                                                                                                                   |
| 6   | 启动速度、内存、交互性能；日志、异常监控、自动化测试       | [`src/main/perf.ts`](src/main/perf.ts)、[`src/main/logger.ts`](src/main/logger.ts)、[`src/main/monitor.ts`](src/main/monitor.ts)、诊断页；[`tests/`](tests/)（单元 / 集成 / E2E）                                                                                                                                                                                  |
| 7   | 本地视频剪辑页面：预览、多段剪辑                           | [`src/renderer/src/pages/editor/`](src/renderer/src/pages/editor/) + [`src/service/jobs.ts`](src/service/jobs.ts)                                                                                                                                                                                                                                                  |

## 环境安装

环境要求：Node.js ≥ 22.13（推荐 24），macOS 12+ 或 Windows 10+。最终用户不用装 Node——打包后的应用运行时用的是 Electron 自带的 Node 24。

- Electron 45 的 npm 包（含其下载器 `@electron/get`）要求 Node ≥ 22.12，ESLint 10 在 22.x 上要求 ≥ 22.13；这里说的是开发机上的 Node。
- 项目根目录的 `.nvmrc` 指定 Node 24：用 fnm / nvm 时执行 `fnm use` 或 `nvm use` 切换（fnm 配了 `--use-on-cd` 时进目录会自动切）。
- CI 用 Node 22，覆盖最低支持的版本线。

国内网络慢的话先设镜像再装（Electron 二进制和 FFmpeg 都从国内拉）：

```bash
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
export FFMPEG_BINARIES_URL=https://registry.npmmirror.com/-/binary/ffmpeg-static
npm install        # postinstall 会按当前平台下载 ffmpeg / ffprobe 到 resources/bin
```

首次运行 Electron 时会自动下载它的二进制（Electron 45 起改为按需下载）。装完找不到 FFmpeg 时，执行 `npm run fetch:ffmpeg`，或在「设置 → 高级」里指定系统已安装的 ffmpeg / ffprobe。

## 快速开始

```bash
npm run dev        # 开发模式（Vite HMR）
```

## 剪辑器用法

1. 导入视频：拖入窗口、`⌘/Ctrl+O`、文件页双击、浏览器深链接或「打开方式」均可，支持同时导入多个视频。
2. 标记片段：在时间轴缩略图上**拖动框选**，或按 `I` / `O` 标记入点 / 出点，然后点「添加片段」或按 `Enter`。
   - 也可以「整段加入」后按 `S` 在播放头处分割，再删除不需要的部分；或框选后「删除选区」保留其余部分。
3. 调整：拖动片段边缘裁剪、拖动片段平移、在列表中拖拽排序，双击片段试听；`⌘/Ctrl+Z` 撤销。
4. 预览成片（`P`）：按顺序跨视频连续播放所有片段。
5. 导出（`⌘/Ctrl+E`）：
   - **精确模式**：重新编码，帧级精确，可拼接不同分辨率 / 帧率 / 有无音轨的多个视频；可选硬件编码（失败自动回退 CPU）。
   - **快速模式**：流复制，几乎瞬间完成且无损，切点对齐到关键帧。
   - 可选「每个片段单独导出」。

无法直接预览的格式（ProRes、10bit H.264、AVI、WMV…）会提示生成预览代理，导出时仍使用原始视频。工程会自动保存，下次启动可恢复。

## 常用脚本

| 命令                                                  | 说明                                                       |
| ----------------------------------------------------- | ---------------------------------------------------------- |
| `npm run dev`                                         | 开发模式                                                   |
| `npm run build` / `npm start`                         | 生产构建 / 预览构建产物                                    |
| `npm run typecheck`                                   | 类型检查（主进程 / 预加载 / 渲染进程 / 测试 四个 TS 工程） |
| `npm run lint` / `npm run format`                     | ESLint / Prettier                                          |
| `npm test`                                            | 单元测试 + 集成测试（集成测试调用真实 FFmpeg）             |
| `npm run test:e2e`                                    | 构建后运行 Playwright E2E                                  |
| `npm run dist:mac`                                    | 打包 macOS（arm64 + x64 的 dmg / zip）                     |
| `npm run dist:win`                                    | 打包 Windows x64 NSIS 安装包（可在 macOS 上交叉打包）      |
| `npm run dist:dir`                                    | 只生成免安装目录，用于快速验证                             |
| `npm run fetch:ffmpeg -- --platform win32 --arch x64` | 手动下载指定平台的 FFmpeg                                  |
| `npm run update-server`                               | 本地自动更新服务器                                         |

## 目录结构

```
src/
  shared/      跨进程共享：IPC / 服务契约、RPC、错误模型、配置 schema、时间轴与 FFmpeg 参数等纯逻辑
  main/        主进程：启动编排、窗口、IPC 网关、安全与权限、协议、存储、日志、异常监控、更新、托盘菜单
  preload/     预加载脚本（contextBridge 暴露最小 API）
  service/     本地服务（utilityProcess）：FFmpeg 调度、任务队列、导出、缓存、本地 HTTP 桥
  renderer/    React 页面：剪辑 / 文件 / 应用与系统 / 设置 / 诊断
tests/         unit / integration / e2e
scripts/       FFmpeg 下载、图标生成、打包钩子、本地更新服务器
build/         打包资源（图标、mac entitlements、NSIS 脚本）
docs/          架构文档、浏览器集成示例页
```

## 自动更新联调

1. 正常打包并安装 / 运行当前版本。
2. 打一个更高版本：`npx electron-builder --mac zip --arm64 -c.extraMetadata.version=0.1.1`（Windows 用 `--win`）。
3. 把新版本目录下的 `latest*.yml`、安装包或 zip、`.blockmap` 复制到 `release/updates/`，执行 `npm run update-server`。
4. 在旧版本中打开「设置 → 更新 → 检查更新」。

生产环境把 `electron-builder.yml` 中 `publish.url` 改为真实的更新服务器地址。**macOS 安装更新要求 Developer ID 签名**；Windows 未签名也能更新，但建议签名以避免 SmartScreen 拦截。

## 持续集成与发布

| 触发方式                                | 工作流                                         | 做什么                                                                                    |
| --------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 推送到 `main`、提交 PR                  | [`ci.yml`](.github/workflows/ci.yml)           | 在 Windows + macOS 上执行 lint、类型检查、单元 / 集成测试、构建、E2E；**不打包**          |
| 手动触发（Actions → CI → Run workflow） | [`ci.yml`](.github/workflows/ci.yml)           | 测试通过后构建未签名安装包（macOS arm64 + x64、Windows x64），作为产物上传，**保留 7 天** |
| 推送 `v*` 标签（如 `v0.2.0`）           | [`release.yml`](.github/workflows/release.yml) | 测试后签名打包，上传到 GitHub Release（草稿）                                             |

打包只在手动触发或发版时进行：每次安装包约 0.5GB，私有仓库的 macOS 构建按 10 倍时长计费，每次推送都打包会很快耗尽 Actions 额度和产物存储空间。签名所需的 secrets 见 `release.yml` 文件头注释；未配置时生成未签名安装包。

## 常见问题

- **在 VS Code 等编辑器的终端中启动 Electron 立即退出、或表现得像 Node**：环境中可能存在 `ELECTRON_RUN_AS_NODE=1`，执行 `unset ELECTRON_RUN_AS_NODE` 后重试（E2E 辅助函数已自动处理）。
- **找不到 FFmpeg**：执行 `npm run fetch:ffmpeg`，或在「设置 → 高级」中指定系统已安装的 ffmpeg / ffprobe。
- **硬件加速导致花屏 / 黑屏**：在「设置 → 高级」中关闭硬件加速后重启。
- **日志与诊断**：「帮助 → 打开日志目录」，或在诊断页导出诊断报告。

## 第三方组件

FFmpeg 二进制来自 [ffmpeg-static](https://github.com/eugeneware/ffmpeg-static) 的 Release（GPL），许可证随二进制一同放在 `resources/bin/<os>-<arch>/LICENSE` 并打包分发。商业分发前请确认 FFmpeg 的许可证要求。
