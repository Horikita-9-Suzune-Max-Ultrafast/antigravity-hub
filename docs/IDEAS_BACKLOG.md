# Antigravity Hub 待执行灵感与特性整理（Ideas Backlog）

本文档用于沉淀 Antigravity Hub（`context-cache`）尚未排期或暂缓实施的功能灵感、前期调研结论与技术落地方案，方便后续按版本节奏直接拾取推进。

## 状态说明

- `待调研`：仅有想法，尚未核查宿主机制或可行性
- `设计已就绪`：已完成源码/宿主核查与技术方案设计，可直接进入开发
- `已排期`：已纳入目标版本计划
- `已搁置`：暂不推进（注明原因）

---

## 索引总览

| 编号 | 灵感主题 | 状态 | 提出日期 | 核心价值 |
| :--- | :--- | :--- | :--- | :--- |
| `IDEA-001` | Antigravity 专属外部浏览器路由 | 设计已就绪 | 2026-11-25 | 不改系统默认浏览器，单独固定 Antigravity 用 Chrome 等指定浏览器打开外链 |

---

## IDEA-001：Antigravity 专属外部浏览器路由（External Browser Routing）

- **状态**：`设计已就绪`
- **提出日期**：2026-11-25
- **来源上下文**：用户希望 Windows 系统默认浏览器保持 Edge，但单独将 Antigravity 的外部链接打开方式固定为 Chrome。

### 1. 背景与实测结论

- 经核查 Antigravity 2.0 桌面端 `resources/app.asar` 主进程代码（`dist/externalUrl.js`、`dist/ipcHandlers.js`、`dist/languageServer.js`、`dist/menu.js`、`dist/webviewBrowser.js`），所有外链跳转、OAuth 登录与文档打开均直接调用 Electron 的 `shell.openExternal(url)`，官方未提供独立浏览器配置项，也不读取 `BROWSER` 环境变量。
- 本功能仅针对 **Antigravity 调用外部浏览器打开网页**（`shell.openExternal`），不改变 Antigravity App 内置 Webview 浏览器或 Agent `browser` 子代理的载体。

### 2. 核心架构方案（零新增 ASAR 注入点）

1. **复用现有主进程挂载点**：Antigravity Hub 已在 `dist/main.js` 顶部注入 `dist/agy-console-i18n-main.js`（执行早于宿主 `dist/externalUrl.js` 等模块）。在同一主进程运行时中追加隔离的 `electron.shell.openExternal` 拦截器，**零新增 ASAR 注入点**。
2. **外部真相源热生效（免重启切换）**：
   - 在 `%USERPROFILE%\.context-cache\config.json` 新增 `externalBrowser` 段：
     ```json
     {
       "externalBrowser": {
         "mode": "system",
         "presetId": "system",
         "executablePath": ""
       }
     }
     ```
   - 主进程在点击外链瞬间通过 `statSync(configFile).mtimeMs` 缓存热读配置（平时零轮询、零 CPU 占用）；首次更新一次运行时补丁后，后续切换浏览器或切回系统默认均**即时热生效，无需重启 Antigravity**。
3. **安全边界与 Fail-Open 兜底**：
   - **仅拦截 `http:` 与 `https:`**，`mailto:`、`ms-settings:`、`x-apple.systempreferences:`、`antigravity:`、`file:` 等协议一律原样透传原生 `origOpenExternal(url, options)`。
   - 使用 `child_process.spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: false })` 以参数数组传参，**严禁 `shell: true`**（杜绝命令注入）；macOS `.app` 目录改用 `/usr/bin/open -a <appPath> <url>`。
   - 若 `mode !== 'custom'`、路径失效或 `spawn` 抛出异常 / 触发 `error` 事件，自动无缝回退调用 `origOpenExternal`，绝不阻断外链或影响主进程稳定性。
4. **复用防破坏更新管线**：
   - `PATCH_VERSION` 升至 `1.1.0`，并在 `dist/agy-console-i18n.meta.json` 写入 `capabilities.externalBrowserRouting: true`。
   - 官方更新覆盖 `app.asar` 后，复用现有 `outdated_after_update` 检测与一键重打机制自动恢复，配置存于外部真源永不丢失。

### 3. 涉及改动清单

| 层级 | 文件 | 职责 |
| :--- | :--- | :--- |
| 配置真源 | `src/core/config.mjs` | 新增 `externalBrowser` 默认项与安全清洗（去引号、禁控制字符、长度限制） |
| 路由核心 | `src/core/browser-router.mjs`（新建） | 跨平台探测已安装浏览器（Chrome / Edge / Firefox / Brave / Arc / Vivaldi）、路径校验（Windows 仅 `.exe`）、纯函数 `resolveBrowserLaunchPlan`、原生文件选择框、测试打开 |
| 主进程运行时 | `src/core/i18n/payload-templates.mjs` | 在 `buildMainRuntimeSource` 末尾追加 Fail-Open 的 `shell.openExternal` 包装器 |
| 补丁元信息 | `src/core/i18n/patch-worker.mjs`、`src/core/i18n/detector.mjs` | `PATCH_VERSION` 升至 `1.1.0`，写入并识别 `supportsExternalBrowserRouting` |
| 私有 MCP 控制面 | `src/mcp/server.mjs` | 复用私有工具 `app_config_manage`（0 新增模型工具），增加 `detect_browsers` / `pick_browser` / `test_browser` |
| CLI | `bin/ctx.mjs` | 新增 `ctx browser <status\|detect\|set <preset\|path>\|reset> [--json]` |
| 前端 UI | `src/ui/index.html`、`src/ui/app.mjs`、`src/ui/i18n-ui.mjs`、`src/ui/styles.css` | 在「插件设置 → 通用与语言」增加外部链接浏览器选择器、条件展开自定义路径/浏览/测试按钮及补丁就绪徽章（中英双语） |
| 自动化测试 | `tests/browser-router.test.mjs`（新建） | 配置清洗、路由计划、Node `vm` 沙箱热生效与 Fail-Open 回退测试、补丁版本检测、MCP 工具契约 |

### 4. 启动开发前待确认的小决策

1. **UI 入口**：默认放在「插件设置 → 通用与语言」（主行仅展示选择器与状态胶囊，选中自定义浏览器时才展开路径 / 浏览 / 测试行），不新增第 5 个顶级侧栏模块。
2. **旧版补丁（`1.0.0`）升级提示**：默认仅在设置页该项旁显示「待更新运行时补丁」徽章与一键跳转按钮，不弹出全局横幅打扰未启用此功能的用户。
3. **独立开关延伸（可选后续）**：若用户未来希望“关闭界面汉化但保留浏览器路由 / 壁纸”，可在后续另立一项支持「汉化总开关独立启停」。

---

## 新灵感追加模板

```markdown
## IDEA-XXX：<标题>

- **状态**：`待调研` | `设计已就绪` | `已排期` | `已搁置`
- **提出日期**：YYYY-MM-DD
- **背景与痛点**：
- **初步方案**：
- **边界与风险**：
- **待确认问题**：
```
