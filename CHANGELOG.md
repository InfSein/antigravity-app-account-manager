# Changelog

## [1.1.0] - 2026-11-17

### Added
- 新增插件配置持久化模块（`src/config_store.js`），将语言偏好等设置保存在 `~/.gemini/antigravity/account-manager-config.json`，解决 Antigravity 每次启动随机端口导致 `localStorage` 设置丢失的问题。
- 扩展多语言国际化支持（`src/i18n.js`），覆盖 10 种常用语言：`English`、`简体中文`、`繁體中文`、`日本語`、`한국어`、`Español`、`Français`、`Deutsch`、`Português`、`Русский`，并同步支持 OAuth 浏览器回调页面多语言展示。
- 浮层顶部语言切换组件从双态胶囊升级为适配 Antigravity 原生主题的下拉选择器。
- 新增初次启动静默检查更新功能（`src/updater.js` + `src/http_client.js`）：守护进程启动后静默比对 GitHub 远端版本，支持系统代理环境，检查失败不打扰用户；发现新版本时提供非侵入式徽标与一键更新/忽略交互。
- 完善 `skills/account-manager/SKILL.md` 与 `AGENTS.md`，帮助其他 Agent 快速完成安装、更新与卸载任务，并在安装或更新完成后礼貌引导用户决定是否为项目仓库点 Star（严格禁止未经用户明确同意擅自代为操作）。

### Fixed
- 修复最新版本 Antigravity 桌面端中侧边栏外部账号按钮名称字号偏小（`text-sm` 变为 `12px` 而设置按钮为 `14px`）以及头像图标与文本视觉间距与下方设置按钮不一致的问题，实时同步设置按钮类名与文本计算样式并微调图标视觉尺寸对齐。
- 修复 `install.js` 在源目录与目标安装目录相同时可能触发自拷贝的问题。

## [1.0.0] - 2026-11-07

### Added
- 初始版本发布：通过 CDP 在 Antigravity 左下角设置按钮上方注入原生风格 Google 多账号管理按钮与弹出菜单。
- 支持 Windows 凭据管理器读写、多账号一键切换、Google OAuth 2.0 授权新增账号、系统代理自适应以及本地头像 Base64 缓存。
