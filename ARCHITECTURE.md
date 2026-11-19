# 架构说明 (ARCHITECTURE.md)

## 模块与文件职责

- `plugin.json`：定义 Antigravity 插件的元数据、展示信息、图标与推荐指令。
- `hooks.json`：注册 Antigravity 生命周期钩子（如 `SessionStart`），实现会话开启时的自动化注入。
- `sidecars/manager/sidecar.json`：声明后台伴随进程配置，确保插件常驻运行与进程崩溃自动拉起。
- `sidecars/manager/main.mjs`：伴随进程启动入口，负责启动 CDP 注入器并在启动时自检主进程挂钩完整性。
- `scripts/session_hook.js`：会话启动时的初始化、启动挂钩自愈检测与热注入脚本。
- `src/constants.js`：集中管理路径配置、仓库元数据、Google 官方 OAuth 参数、系统凭据标识、启动挂钩标记与 UI 元素选择器。
- `src/i18n.js`：集中管理 10 种语言的多语言词典、语言代码规范化与模板格式化逻辑。
- `src/config_store.js`：持久化管理插件配置（语言偏好、忽略的更新版本、检查更新时间戳），保存在 `~/.gemini/antigravity/account-manager-config.json`。
- `src/http_client.js`：统一封装代理自适应 HTTP/HTTPS 请求、CONNECT 隧道、重定向跟踪与超时控制。
- `src/credential_manager.js`：封装 Windows 凭据管理器（WinCred）与本地 Token 文件的读写逻辑。
- `src/wincred.ps1`：基于标准输入输出管道的 Windows 凭据读写专有脚本，避免超长命令行截断。
- `src/account_store.js`：持久化管理所有保存的 Google 账号列表，并在初次加载时自动读取保存当前登录账号。
- `src/oauth_service.js`：处理 Google OAuth 2.0 授权流程（启动本地回调服务、拉起浏览器、换取 Token 并展示多语言回调页）。
- `src/account_switcher.js`：执行账号切换逻辑，包括 Token 过期前预刷新、凭据更新与客户端重载通知。
- `src/updater.js`：实现插件初次启动静默检查更新（对比 GitHub 远端版本）以及基于 Git / Zip 的一键更新。
- `src/ui_script.js`：构建注入到 Antigravity 前端界面的原生风格按钮、多语言下拉选择器、更新横幅与弹出菜单交互组件（自适应 CDP Binding 与控制台桥接）。
- `src/bridge_handler.js`：统一封装前后端双向通信业务分发、静默更新检查与 Language Server 同步脚本，供 CDP 与主进程挂钩共用。
- `src/boot_hook_installer.js`：负责向 Antigravity `resources/app.asar` 安全写入/剥离主进程启动挂钩，支持与 `zh-cn-ui` 等补丁共存以及退出后单次自动补写。
- `src/main_boot_hook.js`：运行在 Antigravity Electron 主进程中的启动挂钩，监听 `web-contents-created` 向主窗口 `WebContentsView` 注入 UI 并处理通信桥接与更新自愈。
- `src/cdp_injector.js`：基于 Chrome DevTools 协议与 Antigravity 渲染窗口建立 WebSocket 连接并作为调试端口存在时的热注入与兼容通道。
- `install.js`：一键安装脚本，自动将插件同步到全局目录、安装 Electron 主进程启动挂钩并对存在调试端口的窗口执行热注入（支持源目录与目标目录相同时安全跳过自拷贝）。
- `uninstall.js`：一键卸载脚本，清理插件文件、仅剥离本插件的 `app.asar` 启动挂钩并从运行界面中移除挂载的 DOM 元素。
- `skills/account-manager/SKILL.md`：为智能体提供插件快速安装、更新、卸载、多账号管理及安装/更新后的社区反馈引导规范。
- `AGENTS.md`：定义项目开发规范、Agent 执行规范、编码原则与凭据安全约束。
- `CHANGELOG.md`：记录插件各版本的变更日志。
- `README.md` / `README.zh.md`：项目功能介绍、使用说明与 Agent 规范索引。

## 模块调用关系

```mermaid
flowchart TD
    subgraph Antigravity Desktop App
        UI["渲染进程 DOM 界面 (button[data-testid='settings-button'])"]
        LS["后端语言服务 (language_server.exe)"]
    end

    subgraph Plugin Core
        BOOT["主进程挂钩 (src/main_boot_hook.js)"]
        HOOKINST["ASAR 挂钩安装器 (src/boot_hook_installer.js)"]
        SIDE["伴随进程 (sidecars/manager/main.mjs)"]
        CDP["CDP 注入管理 (src/cdp_injector.js)"]
        BRIDGE["公共通信桥接 (src/bridge_handler.js)"]
        UIS["前端注入脚本 (src/ui_script.js)"]
        CFG["配置持久化 (src/config_store.js)"]
        I18N["多语言词典 (src/i18n.js)"]
        UPD["静默检查与更新 (src/updater.js)"]
        HTTP["代理自适应请求 (src/http_client.js)"]
        STORE["账号存储管理 (src/account_store.js)"]
        SWITCH["账号切换核心 (src/account_switcher.js)"]
        OAUTH["OAuth 授权服务 (src/oauth_service.js)"]
        CRED["系统凭据管理 (src/credential_manager.js)"]
    end

    BOOT -- "web-contents-created / executeJavaScript" --> UI
    BOOT --> BRIDGE
    BOOT --> HOOKINST
    SIDE --> CDP
    SIDE --> HOOKINST
    CDP -- "WebSocket / DevToolsActivePort (可选兼容)" --> UI
    CDP --> BRIDGE
    BRIDGE -- 注入 --> UIS
    BRIDGE --> CFG
    BRIDGE --> UPD
    UIS -- "__agyAccountBridge / console-message" --> BRIDGE
    UIS --> I18N
    BRIDGE --> STORE
    BRIDGE --> SWITCH
    BRIDGE --> OAUTH
    UPD --> HTTP
    UPD --> CFG
    OAUTH --> HTTP
    OAUTH --> I18N
    SWITCH --> STORE
    SWITCH --> OAUTH
    SWITCH --> CRED
    CRED -- WinCred / File --> LS
```

## 关键设计决定与原因

1. **采用“Electron 主进程启动挂钩 + CDP 兼容”双通道注入（适配 Antigravity 2.33.0+）**：
   - 原因：Antigravity `2.33.0` 起默认关闭了 `--remote-debugging-port` 并在启动时主动移除残留的 `DevToolsActivePort` 文件，纯 CDP 方案在常规启动模式下已无法连接到窗口。本插件改为在 `resources/app.asar` 头部以兼容模式插入一行主进程启动入口（位于其它插件如 `zh-cn-ui` 的首行标记之后，确保彼此 128 字节检测互不干扰，卸载时仅剥离本插件标记行），通过 Electron `web-contents-created` 直接向主窗口 `WebContentsView` 注入界面并以 `console-message` / `executeJavaScript` 完成双向通信；同时保留 `DevToolsActivePort` CDP 通道作为显式开启调试端口或旧版客户端的热注入兼容。
2. **账号按钮直接插入在设置按钮上方并动态对齐字体与图文间距**：
   - 原因：设置按钮（`button[data-testid="settings-button"]`）拥有完全契合 Antigravity 视觉风格的外观。新版 Antigravity 中 `text-sm` 已调整为 `12px`，而设置按钮文字继承 `14px`；因此移除 `text-sm` 并读取设置按钮的图标容器宽度与文本计算样式，外层保持 `16px` 图标盒、内层圆形头像采用 `14px` 留出与 Material 图标一致的视觉留白，实现字号、对齐线和图文间距的完全一致。
3. **语言偏好落盘至 `~/.gemini/antigravity/account-manager-config.json`**：
   - 原因：Antigravity 每次重启使用随机本地端口（如 `https://127.0.0.1:53329`），导致按 Origin 隔离的 `localStorage` 在重启后失效。通过 CDP Bridge 将语言配置和忽略更新版本持久化到本地文件，并在注入与页面重载前刷新 `Page.addScriptToEvaluateOnNewDocument`（同时清理旧 `identifier` 避免重复注入），彻底解决设置无法保存的问题。
4. **共享多语言词典与自定义下拉选择器**：
   - 原因：将 10 种语言词条抽离至 `src/i18n.js` 供前端浮层与 OAuth 回调页共用；前端放弃旧版双态胶囊与系统原生 `<select>`（避免 Windows 深色主题下原生下拉弹窗样式割裂），改用继承 Antigravity CSS 变量的自定义下拉菜单。
5. **初次启动静默检查更新与公共 HTTP 代理客户端**：
   - 原因：复用统一的 `src/http_client.js`（支持环境变量代理、Windows 注册表代理检查及 CONNECT 隧道）在守护进程启动 2.5 秒后静默拉取远端 `package.json` 比对语义化版本。网络异常时静默记录日志不打扰用户，仅在发现新版本且未被忽略时在按钮角标与浮层中温和提示并支持一键更新。
6. **通过动态随机 `writer_id` 配合 GetAuthStatus 触发 language_server 强制重载**：
   - 原因：`language_server.exe` 的 `syncWithStoredToken` 通过对比凭据存储中的 `writer_id` 来感知外部账号变动。通过 CDP 发起内部 RPC 触发 `validateCurrentAuth`，使语言服务立即读取更新后的凭据。
7. **零外部 npm 依赖设计**：
   - 原因：纯利用 Node.js 22 全局 `WebSocket`、内置 `http`/`https` 及 PowerShell 原生 P/Invoke，无需 `npm install` 即可开箱即用，避免网络依赖和依赖膨胀。
8. **基于 Stdin 输入流的 WinCred 读写架构**：
   - 原因：Windows 命令行参数有 8191 字符上限，而 Google OAuth Token JSON 包含较大字段。通过 `src/wincred.ps1` 走标准输入流传递数据，彻底杜绝“命令行过长”异常。
9. **客户端状态持久化与延迟平滑重载**：
   - 原因：切换或新增账号后，仅修改凭据不足以更新前端 React 缓存和现有连接。通过将新账号写入本地存储，并延迟 600ms 调用 `window.location.reload()`，使前端页面、聊天上下文和配额信息彻底刷新并与后台语言服务保持绝对同步。
10. **Token 严格有效性校验与过期阻断**：
    - 原因：在账号切换时主动预先校验 Access Token，若已过期且无法自动刷新，立即向用户明确报错阻断，避免将失效 Token 写入系统导致“切换假成功”。
11. **同步更新 `nativeStorage` / `app_storage.json` 的 `lastLoginUsername` 避免重复安全提示弹窗**：
    - 原因：Antigravity 客户端只保存单个 `agy.onboarding.lastLoginUsername` 并与当前登录邮箱比对，一旦不一致便判定为 `account_changed` 并弹出“安全提示与数据使用说明”。在切换账号时同步更新 `app_storage.json` 与 `window.nativeStorage`，确保多账号来回切换不再重复弹窗。
12. **头像代理拉取与 Base64 本地持久化**：
    - 原因：Antigravity 渲染进程直连 `lh3.googleusercontent.com` 受网络环境限制会超时失败。通过后端代理隧道在授权或初始化时将远程头像转为 `data:image/...;base64` 格式保存，使前端无需外网请求即可秒开显示头像。
