# ElectronLab 架构设计

本文说明 ElectronLab 的进程模型、通信架构、安全与权限、本地存储、构建发布、性能与可观测性设计，以及关键取舍。

## 1. 进程模型

```mermaid
flowchart LR
  subgraph Renderer["渲染进程（React，sandbox + contextIsolation）"]
    UI[页面 / zustand 状态]
    PRE[preload：唯一的桥]
  end
  subgraph Main["主进程（Electron 主进程）"]
    GW[IPC 路由：来源校验 / zod 校验 / 权限 / 错误信封]
    SYS[系统能力：文件、Shell、应用、对话框、托盘、菜单、协议]
    DATA[本地数据：配置、权限、工程、最近文件]
    MON[日志 / 异常监控 / 更新]
    HOST[ServiceHost：本地服务 Supervisor]
  end
  subgraph Service["本地服务（utilityProcess，独立 Node 进程）"]
    RPC[RPC 处理]
    FF[FFmpeg / FFprobe 子进程]
    Q[任务队列：并发 / 取消 / 进度]
    BR[本地 HTTP 桥 127.0.0.1]
  end
  Browser[浏览器网页]

  UI -- invoke / 事件 --> PRE
  PRE -- ipcRenderer.invoke('rpc') --> GW
  GW --> SYS & DATA & MON
  GW -- 鉴权后转发媒体请求 --> HOST
  HOST -- RPC over parentPort --> RPC
  RPC --> Q --> FF
  Q -. 进度事件（MessagePort 直连，不经主进程）.-> PRE
  Browser -- electronlab:// 唤起 --> Main
  Browser -- fetch /api/ping /api/open --> BR
```

| 进程          | 职责                                                                                     | 为什么这样分                                                                                                                       |
| ------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 主进程        | 窗口与生命周期、系统资源访问、权限、存储、日志、更新；所有渲染进程请求的**唯一安全网关** | 主进程卡顿会冻结所有窗口，因此只做轻量的编排和鉴权                                                                                 |
| 渲染进程      | UI；无 Node 能力，只能通过 preload 暴露的 4 个函数与外界交互                             | 即使页面被注入脚本，也拿不到 `require` / `process`                                                                                 |
| 本地服务      | 所有重计算和长任务：探测、缩略图、波形、导出、代理转码；本地 HTTP 桥                     | 用 `utilityProcess`（而不是 `child_process.fork`）：由 Chromium 管理、可在崩溃时得到 `child-process-gone`、支持 `MessagePort` 传递 |
| FFmpeg 子进程 | 实际的编解码                                                                             | 由本地服务按队列调度，取消时 SIGTERM → 2s 后 SIGKILL                                                                               |

## 2. 通信架构

### 2.1 渲染进程 → 主进程：单通道类型化 RPC

- 契约集中定义在 [`src/shared/ipc.ts`](../src/shared/ipc.ts) 的 `MainApi` 接口中：每个方法只有**一个参数对象**，便于校验与演进。
- 主进程以 `createRoutes(...) satisfies RouteTable` 实现：**漏实现或签名不符会编译失败**。
- 渲染进程 `invoke('fs.list', { path })` 获得完整的参数 / 返回值类型推导。
- 所有请求走同一个 `rpc` 通道，由 [`ipc/router.ts`](../src/main/ipc/router.ts) 统一处理：
  1. **来源校验**：只接受本应用页面的主 frame（拒绝 iframe、被导航走的页面）；
  2. **参数校验**：zod schema，剥离未知字段；
  3. **权限校验**：敏感操作调用 `PermissionManager.ensure()`；
  4. **错误信封**：返回 `{ ok, data } | { ok:false, error:{ code, message } }`，而不是 throw —— Error 跨 `contextBridge` 会丢失自定义字段，信封能完整保留错误码；
  5. **可观测性**：慢调用（>800ms）告警、失败日志。

### 2.2 主进程 → 渲染进程：白名单事件

`webContents.send('evt:<name>')`，preload 只允许订阅 `MAIN_EVENT_NAMES` 中的事件（配置变更、更新状态、深链接、菜单命令、服务状态等）。

### 2.3 主进程 ↔ 本地服务：通用 RpcPeer

[`src/shared/rpc.ts`](../src/shared/rpc.ts) 是与传输层无关的 RPC：请求 / 响应 / 事件、超时、错误结构化透传、对端断开时拒绝所有挂起请求。主进程侧传输层是 `utilityProcess.postMessage`，服务侧是 `process.parentPort`。

### 2.4 本地服务 → 渲染进程：MessagePort 直连

导出进度这类高频事件如果经主进程中转，会占用主进程事件循环。`ServiceHost` 为每个窗口创建 `MessageChannelMain`，一端交给服务、一端交给页面：

- 端口保存在 preload 的隔离世界中，页面只能拿到结构化的事件数据；
- 页面刷新 / 崩溃恢复（`did-finish-load`）、服务重启后自动重建通道；
- 新连接建立时服务会推送一次当前任务快照，状态不会丢失。

控制类事件（任务状态迁移、日志、异常）仍发给主进程，用于系统通知、日志落盘和异常监控。

### 2.5 服务的自愈

`ServiceHost` 监听进程退出：指数退避重启（0.5s、1s、2s…最多 10s），**1 分钟内崩溃超过 5 次则熔断**并在 UI 显示原因；挂起的调用会以 `SERVICE_UNAVAILABLE` 立即失败，而不是一直等待。E2E 中有「服务崩溃 → 自动重启 → 重建直连通道」的用例。

## 3. 系统资源访问

| 能力        | 实现                                                                                                | 跨平台要点                                                                                                                                                                    |
| ----------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 文件 / 目录 | 列表（虚拟列表渲染）、stat、文本预览（限长 + 二进制检测）、新建、重命名、复制、移到废纸篓、目录监听 | 跨分区重命名（EXDEV）降级为复制 + 删除；Windows 隐藏文件判定；盘符探测带超时（断开的网络映射盘会卡住）                                                                        |
| 应用程序    | 扫描已安装应用、提取图标、启动                                                                      | macOS 扫描 `.app`，图标用 `sips` 转换 `.icns`（`getFileIcon` 只按扩展名取图标，`size:'large'` 甚至会让主进程退出）；Windows 解析开始菜单 `.lnk`；**只能启动扫描结果中的应用** |
| Shell       | 默认程序打开、在文件夹中显示、打开外链                                                              | 外链只允许 http(s)                                                                                                                                                            |
| 系统信息    | OS / CPU / 内存 / 显示器 / GPU 特性                                                                 |                                                                                                                                                                               |

## 4. 桌面交互

- **自定义协议唤起**：`electronlab://open?path=...`、`electronlab://navigate?page=...`
  - macOS 由 Info.plist 声明 + `open-url` 事件（可能早于 ready，需尽早注册并排队）；
  - Windows 由 NSIS 安装脚本写注册表 + 运行时 `setAsDefaultProtocolClient`，参数经 `second-instance` 的 argv 传入；
  - 链接视为**不可信输入**：严格解析、禁止网络路径（防 NTLM 凭据泄露）、打开文件前弹窗二次确认。
- **本地 HTTP 桥**：协议只能单向唤起，网页无法知道客户端是否已安装 / 在运行。桥只监听 `127.0.0.1`，校验 `Host`（防 DNS Rebinding）、Origin 白名单 + CORS、POST 必须是 `application/json`（强制预检，防表单 CSRF）。
- **单实例**：第二个实例把 argv（深链接 / 文件）转交给第一个实例后退出。
- **文件打开**：拖拽导入（`webUtils.getPathForFile`）、macOS「打开方式」（`open-file`）、命令行参数。
- **托盘、应用菜单、系统通知**（窗口不在前台时导出完成会通知）。

示例网页见 [`docs/browser-integration.html`](browser-integration.html)。

## 5. 安全与权限

分层防护，任何一层失守都不会直接导致任意代码执行或任意文件读写：

1. **进程隔离**：`sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`，preload 只暴露 4 个函数。
2. **内容安全**：生产环境用 `app://` 自定义协议加载页面（而不是 `file://`），由协议处理器下发严格 CSP；禁止任意导航、新窗口、`<webview>`；Web 权限（摄像头、定位等）默认全部拒绝。
3. **IPC 网关**：来源校验 + zod 校验 + 方法白名单。
4. **能力权限（PermissionManager）**：写文件、删除、启动程序、打开外链、网页请求打开文件等能力分别授权；`granted / prompt / denied` 三态，询问时可「记住选择」，可在设置页随时修改；并发请求只弹一次框。
5. **路径访问控制（PathGuard）**：必须绝对路径、解析符号链接（防软链逃逸）、敏感目录（`~/.ssh`、Keychains、Windows Credentials…）禁止读写、系统目录与应用私有目录只读、可选「严格目录模式」。
6. **媒体协议白名单**：`lab-media://` 只能读取用户导入的文件和应用缓存目录。渲染进程只持有媒体 key，真实路径由主进程维护。
7. **导出路径能力令牌**：保存对话框中用户亲自选择的路径、默认导出目录内的路径可直接导出，其他路径需要 `fs.write` 授权。
8. **二进制加固（Electron Fuses）**：禁用 `RunAsNode`、`NODE_OPTIONS`、`--inspect`，启用 ASAR 完整性校验与「只从 ASAR 加载」。

## 6. 本地数据存储

| 数据                   | 位置                                                             | 说明                                                                                                                                            |
| ---------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 用户配置               | `userData/settings.json`                                         | zod schema + 默认值；**逐字段容错**：非法字段回退默认值而不是整份丢弃；变更广播到所有窗口并驱动副作用（主题、开机启动、日志级别、本地服务配置） |
| 权限记录               | `userData/permissions.json`                                      | 只能由主进程修改（userData 对渲染进程只读）                                                                                                     |
| 工程 / 最近文件        | `userData/projects.json`、`recent.json`                          | 剪辑工程自动保存（防抖 1s），启动时可恢复；源文件被修改后按路径重新映射                                                                         |
| 窗口状态               | `userData/window-state.json`                                     | 恢复位置大小；显示器拔掉后自动回到可见区域                                                                                                      |
| 媒体缓存               | 系统缓存目录（mac `~/Library/Caches`、Windows `%LOCALAPPDATA%`） | 缩略图 / 波形 / 预览代理；不参与漫游同步，30 天未使用自动清理                                                                                   |
| 日志 / 异常 / 崩溃转储 | `userData/logs`、`userData/Crashpad`                             | 见第 8 节                                                                                                                                       |

所有 JSON 文档都经过 [`JsonStore`](../src/main/store/json-store.ts)：

- **原子写入**：写 `.tmp` → fsync → 备份旧文件为 `.bak` → rename，断电或崩溃不会留下半个文件；
- **损坏恢复**：主文件解析失败时隔离为 `.corrupt-<时间戳>` 并回退到 `.bak`，再失败才使用默认值；
- **版本迁移**：文件带版本号，按版本逐级迁移；
- **写入合并**：高频修改防抖落盘，退出前 `flushSync` 保证不丢数据；
- **Windows 兼容**：rename 偶发 EPERM / EBUSY（杀毒软件、索引服务占用）时重试。

> **为什么不用 SQLite？** 目前的数据都是小文档，JSON 足够且无需原生模块（原生模块要针对每个 Electron ABI / 平台编译，交叉打包很麻烦）。Electron 45 内置的 Node 24 已提供 `node:sqlite`（实测可用），当出现大量结构化数据（例如上万条的媒体库索引）时可以平滑切换，`JsonStore` 的接口不需要改变调用方。

## 7. 构建、打包、安装与更新

- **构建**：electron-vite（Vite 8 / Rolldown）三目标构建；本地服务通过 `?modulePath` 导入，作为独立 chunk 交给 `utilityProcess`；渲染进程按页面拆包 + 压缩 + hidden sourcemap。
- **FFmpeg 分发**：[`scripts/fetch-ffmpeg.mjs`](../scripts/fetch-ffmpeg.mjs) 按**目标**平台下载 ffmpeg-static 的 Release 二进制到 `resources/bin/<os>-<arch>`；`beforePack` 钩子在打包前自动准备，可在 macOS 上交叉打出 Windows 安装包。二进制位于 asar 之外（可执行文件不能在 asar 中运行）。注意 electron-builder 的 `${platform}` 宏展开的是**构建机**平台，所以目录用 `${os}` 命名。
- **安装包**：Windows NSIS（可选安装目录、桌面 / 开始菜单快捷方式、协议注册与卸载清理、差分包）；macOS dmg + zip（zip 是自动更新必需的），声明协议与「打开方式」（`rank: Alternate`，不抢占默认播放器）。
- **自动更新**：electron-updater + generic 服务器。启动 8s 后检查（不影响首屏），默认「提示 → 用户确认下载 → 退出时安装」；安装前先优雅退出（停止本地服务、刷盘）。Windows 支持差分下载。
  - 已实测：0.1.0 检测到 0.1.1、完整下载并校验 sha512 成功；macOS 上安装这一步要求 Developer ID 签名（未签名时 Squirrel.Mac 会拒绝），这是平台限制。
- **签名与公证**：配置证书环境变量后 electron-builder 自动签名；macOS 公证配置 `APPLE_*` 变量。本地无证书打包时，fuses 翻转后会重新做 ad-hoc 签名（否则 Apple Silicon 会直接 SIGKILL）。

## 8. 稳定性、性能与可观测性

### 启动速度

- ready 之前只做必要的同步工作；本地服务与窗口**并行**启动；托盘、更新检查、资源采样延后到首屏之后。
- `show: false` + `ready-to-show` + 与页面一致的 `backgroundColor`，配合 `index.html` 内联骨架屏，杜绝白屏闪烁。
- 渲染进程按页面拆包，首屏后空闲时预取其余页面；`app://` 协议开启 V8 code cache。
- 启动打点贯穿主进程、渲染进程与服务（统一换算到主进程时间轴），在诊断页可视化，并写入日志。实测（Apple M2）：开发构建首帧约 250–400ms，打包后 `ready-to-show` 约 280ms。

### 内存与交互性能

- 重计算在本地服务进程，FFmpeg 子进程有并发上限；缩略图并发 4 路、按需生成并缓存。
- 时间轴：只渲染可视窗口内的缩略图和刻度，波形用与视口等宽的 canvas 重绘；播放头通过 store 订阅直接改 `transform`，不触发 React 重渲染；rAF 驱动播放头（比 `timeupdate` 的 4Hz 更流畅）；滚动事件合并到下一帧。
- 文件列表虚拟滚动；进度事件节流（≤5 次/秒）；离开剪辑页自动暂停播放。
- 诊断页实时显示各进程内存 / CPU、渲染 FPS、长任务、JS 堆；主进程每分钟采样一次写入日志，超阈值告警。

### 日志

主进程、渲染进程、本地服务的日志统一写入 `userData/logs/app-YYYY-MM-DD.log`：内存缓冲批量落盘，error 级别与退出时同步刷盘；单文件超过 10MB 自动分片，保留 14 天。生产环境把启动耗时写入日志，便于线上排查。

### 异常监控

| 来源     | 捕获方式                                                        | 处理                                                                              |
| -------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| 主进程   | `uncaughtException` / `unhandledRejection`                      | 记录 + 限频弹窗（可选择重启）                                                     |
| 渲染进程 | `window.onerror` / `unhandledrejection` / React ErrorBoundary   | 去重限流后上报；页面级兜底，单页崩溃不影响整体                                    |
| 本地服务 | 进程内异常上报；进程崩溃由 Supervisor 处理                      | 自动重启 + 熔断                                                                   |
| 原生崩溃 | Crashpad minidump；`render-process-gone` / `child-process-gone` | 渲染进程崩溃自动重载（5 分钟内最多 3 次，防崩溃循环）；页面无响应时提示等待或重载 |

记录写入 `errors.jsonl`（跨重启保留），可配置上报地址（类似 Sentry DSN）与 minidump 上传地址。诊断页提供「异常演练」按钮，可逐一验证上述机制。

## 9. 测试体系

| 层级     | 工具                   | 覆盖                                                                                                                                                                                            |
| -------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 单元测试 | Vitest                 | 时间轴运算、时间格式、FFmpeg 参数构建与进度解析、RPC、JsonStore（原子写 / 损坏恢复 / 迁移）、配置容错、PathGuard（含软链逃逸）、Range 解析、深链接解析、任务队列、HTTP 桥（CORS / Host / CSRF） |
| 集成测试 | Vitest + 真实 FFmpeg   | 探测、缩略图缓存、波形、快速导出、多源精确导出（不同分辨率 / 帧率 / 有无音轨）、分段导出、取消不留半成品、预览代理                                                                              |
| E2E      | Playwright（Electron） | 安全基线、IPC 防护、导入 → 多段剪辑 → 撤销重做 → 两种模式导出并校验时长、各页面渲染、服务崩溃自愈、配置持久化、HTTP 桥、深链接（第二实例转交）、异常监控、预览代理、渲染进程崩溃恢复            |
| CI       | GitHub Actions         | Windows + macOS 矩阵执行全部检查并产出安装包；打标签自动签名发布                                                                                                                                |
