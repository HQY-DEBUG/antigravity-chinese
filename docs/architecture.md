# Antigravity 2.0 简体中文汉化套件架构与安全设计文档

## 1. 总体架构概览

### 1.1 背景与架构选型依据

Google Antigravity 2.0 桌面端基于 Electron 构建，前端与本地服务呈现高度混合的运行时形态：

1. **Electron 桌面外壳与嵌入式资源**：主进程入口（`dist/main.js`）与预加载脚本（`dist/preload.js`）封装在 `resources/app.asar` 归档内，原生应用菜单、右键菜单与系统托盘由 Electron `Menu` / `Tray` API 在主进程直接创建。
2. **语言服务器嵌入式前端与多源视图**：UI 既包含本地 `file://` / `agy-*:` 协议页面，也包含由内置语言服务器挂载的本地 `http://localhost` / `127.0.0.1` / `[::1]` 前端视图，部分组件位于开放 `ShadowRoot` 或同源 `iframe` 中。
3. **严格沙盒化渲染进程**：渲染器启用了 `contextIsolation: true` 与 `sandbox: true`，预加载脚本在受限环境中执行，不能假设可随时读取本地磁盘词典文件。
4. **插件生态与自主可控诉求**：Antigravity 插件（Rules / Skills / MCP Server / MCP App）虽然能提供 AI 交互规范与可视化侧边栏面板，但受权限边界隔离无法修改客户端原生菜单与主界面 DOM；反之，若仅有离线磁盘补丁工具，则缺乏客户端内一键诊断、词条检索与可视化热配置能力。

基于上述约束，本套件采用 **“Antigravity 原生插件 + 客户端双层运行时注入引擎”** 的融合架构：

- **原生插件与控制平面**：由 `plugin.json`、`mcp_config.json`、`rules/AGENTS.md`、`skills/chinese-localization/SKILL.md`、MCP 服务（`server/index.mjs`）及 CLI 工具（`bin/agy-zh.mjs`）组成，负责环境探测、流式 ASAR 补丁编排、词库检索与用户配置文件（`user-config.json`）持久化管理。
- **双层运行时注入引擎**：由主进程钩子（`dist/zh-cn/main-hook.js`）与渲染层沙盒预加载脚本（注入 `dist/preload.js` 末尾的 IIFE）组成，实现客户端启动零延迟汉化、原生菜单与托盘翻译、IPC 配置热同步，并通过多层防误伤体系与协议隔离保证代码编辑器、终端、图标字体和插件自身 MCP App 面板不受干扰。

### 1.2 组件协作图

```mermaid
flowchart TD
    User["用户 / Antigravity 对话入口"] --> PluginEntry["原生插件层 (Skills / Rules / MCP App 面板)"]
    User --> CliEntry["命令行入口 (bin/agy-zh.mjs)"]

    PluginEntry --> McpServer["MCP 服务与控制平面 (server/index.mjs)"]
    CliEntry --> Patcher["补丁编排与状态管理 (patcher / detector.mjs)"]
    McpServer --> Patcher
    McpServer --> UserCfgMgr["用户配置与状态模块 (src/core/user-config.mjs)"]
    Patcher --> UserCfgMgr

    UserCfgMgr --> ConfigFile["用户数据目录 (~/.gemini/antigravity-chinese/user-config.json)"]
    UserCfgMgr --> StateFile["补丁状态文件 (patch-state.json)"]

    Patcher --> DictEngine["词库聚合与编译器 (src/dictionaries/index.mjs)"]
    Patcher --> RuntimeBuilder["运行时脚本生成器 (src/core/runtime-builder.mjs)"]
    DictEngine --> RuntimeBuilder
    Patcher --> AsarCore["流式 ASAR 重打包引擎 (src/core/asar.mjs)"]

    RuntimeBuilder -->|"生成主进程钩子"| MainHook["主进程钩子 (dist/zh-cn/main-hook.js)"]
    RuntimeBuilder -->|"生成自包含沙盒 IIFE"| PreloadPayload["预加载运行时 (dist/preload.js)"]
    AsarCore -->|"原子写入"| AppAsar["客户端核心归档 (resources/app.asar)"]
    AsarCore -->|"创建/校验原版备份"| AppBak["原版备份 (resources/app.asar.bak)"]

    AppAsar --> MainHook
    AppAsar --> PreloadPayload
    MainHook -->|"app.commandLine.appendSwitch & Menu/Tray Hook"| NativeShell["Electron 原生菜单与托盘"]
    MainHook -->|"ipcMain.handle agy-zh:get-runtime-config"| ConfigFile
    PreloadPayload <-->|"ipcRenderer.invoke 热同步配置"| MainHook
    PreloadPayload -->|"MutationObserver + rAF + WeakMap"| ClientDom["Antigravity 渲染层 DOM / ShadowRoot"]
```

---

## 2. 双层汉化运行机制

### 2.1 渲染层：`dist/preload.js` 自包含沙盒 IIFE

渲染层运行时代码由 `src/core/runtime-builder.mjs` 中的 `buildPreloadRuntimeScript()` 生成，并通过 `injectIntoPreloadSource()` 以起止标记 `/* __AGY_ZH_CN_START__ */` 与 `/* __AGY_ZH_CN_END__ */` 幂等追加至 `app.asar` 内的 `dist/preload.js` 末尾。

1. **沙盒与协议准入隔离（`contextIsolation: true, sandbox: true`）**：
   - 生成阶段通过 `safeSerializeForInlineJs()` 转义 `U+2028`、`U+2029` 以及注释定界符 `/*`、`*/`，将全部静态词库（`MODULES_MAP`）、动态正则（`RAW_PATTERN_RULES`）、默认配置（`runtimeConfig`）与免疫清单直接内联到 IIFE 闭包的变量中。运行时零外部文件 I/O，不依赖 Node.js `fs`。
   - 入口先执行 `isAllowedTargetLocation(location)` 校验页面来源：仅放行 `file:`、`about:`、`agy-*:` 协议以及本机回环地址（`http:` / `https:` 且 `hostname` 为 `localhost`、`127.0.0.1`、`::1`、`[::1]` 或 `*.localhost`），并**明确跳过 `agy-mcp-app:` 协议**（防止误翻译插件自带的可视化面板）与外部网页；同时使用 `globalThis.__AGY_ZH_CN_RUNTIME_LOADED__` 确保单上下文只初始化一次。

2. **首屏零延迟内联词典**：
   - IIFE 执行后立即调用 `rebuildActiveTables()` 将启用模块的词条与内联自定义覆盖合并至 `activeExactMap`（`Object.create(null)` 原型安全字典）并编译 `activePatterns`。
   - 若 `document.readyState !== "loading"` 则立刻执行 `bootstrapDomTranslation()`，否则监听一次 `DOMContentLoaded`，在首屏渲染阶段同步完成初次 DOM 与开放 `ShadowRoot`、本地同源 `iframe` 的扫描翻译。

3. **`MutationObserver` 与 `requestAnimationFrame` 微批处理**：
   - 通过 `observeAndScanRoot()` 对根节点挂载 `MutationObserver`，监听 `childList`、`subtree`、`characterData` 以及限定集合 `OBSERVER_ATTR_FILTER`（`placeholder`、`title`、`aria-label`、`class`、`contenteditable`、`role`、`translate`、`data-icon`、`type`）。
   - `handleMutations()` 不在回调中直接修改 DOM，而是按变更类型去重归集到 4 个待处理集合：`pendingTextNodes`、`pendingAttrElements`、`pendingSubtrees`、`pendingRestoreSubtrees`。当免疫相关属性（`IMMUNITY_ATTRS`）发生变化时，动态评估元素是否进入或脱离保护区，决定触发恢复还是重新扫描。
   - `scheduleFlush()` 将刷新动作合并到下一次 `requestAnimationFrame`（若环境不存在 `requestAnimationFrame`，则回退 `setTimeout(flushPending, 16)`）；`flushPending()` 内使用 `hasQueuedAncestor()` 跳过已被祖先子树覆盖的冗余节点，并用 `isFlushing` 标志防止自身写入 DOM 引发重入风暴。

4. **`WeakMap` 双向无损文本还原**：
   - 使用 `textNodeRecords = new WeakMap()` 记录 `{ originalText, appliedText }`，使用 `elementAttrRecords = new WeakMap()` 记录元素每个已译属性的 `{ originalValue, appliedValue }`，不污染 DOM 节点自身属性且不阻碍垃圾回收。
   - 当配置禁用汉化（`enabled: false`）、关闭属性翻译、元素动态进入免疫区，或用户修改了自定义词条时，`restoreTextNode()` / `restoreElementAttributes()` 会先校验当前节点值是否仍严格等于 `appliedText` / `appliedValue`：只有未被应用框架或用户覆写时才无损写回 `originalText` / `originalValue`。

5. **通过 `ipcRenderer` 热同步用户自定义配置**：
   - 在脚本末尾尝试按需调用 `require("electron").ipcRenderer.invoke("agy-zh:get-runtime-config")`。
   - 获取到主进程返回的最新 `user-config.json` 后，经 `applyRemoteConfig()` 与当前内联配置进行快照比对（`isConfigChanged()`）；如有变化则重建词表并调用 `reapplyAllTranslations()` 热更新全页 DOM、`trackedShadowRoots` 与 `trackedIframeElements`。因此仅调整自定义词条或模块开关时无需重新打包 `app.asar`，刷新窗口即可生效。
   - 若遇到严格沙盒屏蔽 `require("electron")` 的情况，异常会被静默捕获，引擎平滑继续使用内联词库。

### 2.2 主进程层：`dist/zh-cn/main-hook.js`

主进程钩子由 `buildMainHookScript()` 生成并写入 `app.asar` 内的 `dist/zh-cn/main-hook.js`，同时由 `injectIntoMainSource()` 在 `dist/main.js` 的 `const electron_1 = require("electron");` 之后（若后续版本编译产物变更，则按序回退至通用 `require("electron")` 声明、`"use strict";`、shebang 行或文件首部）插入幂等加载语句：

```javascript
/* __AGY_ZH_CN_START__ */
try { require("./zh-cn/main-hook.js"); } catch (err) { console.error("[agy-zh] main hook error:", err); }
/* __AGY_ZH_CN_END__ */
```

主进程钩子由 `globalThis.__AGY_ZH_MAIN_HOOK_INSTALLED__` 保证幂等执行，核心职责包括：

1. **早期设置 Chromium `zh-CN` 语言开关**：在 `electron.app.isReady()` 为 `false` 且配置 `enabled !== false` 时，调用 `electron.app.commandLine.appendSwitch("lang", "zh-CN")`，引导 Chromium 与内置本地化包（配合安装目录下 `locales/zh-CN.pak`）优先采用简体中文区域上下文。
2. **递归汉化应用菜单与右键弹出菜单**：
   - 拦截 `Menu.buildFromTemplate`：通过 `cloneAndTranslateMenuItem()` 浅拷贝菜单模板项，翻译 `label`、`toolTip`、`sublabel` 并递归处理数组子菜单或已有 `Menu` 实例，不破坏原模板对象引用。
   - 拦截 `Menu.setApplicationMenu` 与 `Menu.prototype.popup`：通过 `translateMenuInstanceItems()` 结合 `visited` `Set` 防环遍历动态构建的菜单实例，兼容部分平台只读 `MenuItem` 属性的异常保护。
   - **助记符（Mnemonic）兼容处理**：`translateMenuText()` 先保留首尾空白，使用完整核心文本尝试命中（如 `"&File"` 命中 `"文件(&F)"`）；若未命中且含 `&`，则通过 `stripMenuMnemonic()` 剔除单个助记符 `&`（同时保护 `&&` 转义字面量）后再次检索 `ELECTRON_EXACT_MAP`、`customOverrides` 与动态正则。
3. **拦截系统托盘与动态代理计数菜单**：
   - 拦截 `Tray.prototype.setToolTip` 与 `Tray.prototype.setContextMenu`，对托盘悬停文本和动态上下文菜单即时翻译（如 `"3 agents running"` -> `"3 个代理运行中"`、`"2 background tasks running"` -> `"2 个后台任务运行中"`）。
4. **提供 `agy-zh:get-runtime-config` IPC 服务**：
   - 先调用 `ipcMain.removeHandler("agy-zh:get-runtime-config")` 防止重复注册报错，再注册 `ipcMain.handle("agy-zh:get-runtime-config", ...)`。
   - 每次响应时通过 `loadUserConfigSafe()` 实时从磁盘读取并校验 `user-config.json`（数据目录解析优先级：`AGY_ZH_DATA_DIR` 环境变量 -> 构建时注入的 `FALLBACK_CUSTOM_DATA_DIR` -> `~/.gemini/antigravity-chinese`，并过滤未展开的 `${...}` 占位符与 `/sl2/i` 受限路径）。

---

## 3. 多层防误伤安全体系

为杜绝汉化引擎误修改用户编写的代码、终端输出、数学公式、图标字体或长篇对话正文，`src/core/runtime-builder.mjs` 与词库单测构建了覆盖“DOM 结构 -> 属性语义 -> 连字标识 -> 文本形态 -> 来源与路径”的六层防御体系：

| 防御层级 | 核心机制与实现常量 | 具体规则 / 匹配清单 | 保护对象与设计目的 |
| :--- | :--- | :--- | :--- |
| 1. 标签黑名单 | `IMMUNE_TAG_NAMES` 与祖先标签遍历 | `SCRIPT`、`STYLE`、`NOSCRIPT`、`CODE`、`PRE`、`KBD`、`SAMP`、`VAR`、`TEXTAREA`、`SVG`、`MATH`、`CANVAS`、`VIDEO`、`AUDIO`、`TEMPLATE`；额外识别自定义公式标签 `MJX-CONTAINER` | 彻底跳过脚本、样式表、代码块、行内代码、按键提示、矢量图形、多媒体及多行文本域 |
| 2. 可编辑区与输入保护 | `isContentEditable`、`hasEditableAttr()` 与 `INPUT` 类型过滤 | `el.isContentEditable === true`、`[contenteditable]`（空串 / `"true"` / `"plaintext-only"`）、`[role="textbox"]`；属性翻译时对 `INPUT` 排除 `type` 为 `password` / `hidden` / `file` 的 `placeholder`，且 `placeholder` 禁用动态正则 | 保护用户输入草稿、富文本编辑器与敏感输入框，防止用户输入或密码占位被篡改 |
| 3. 编辑器、终端与公式选择器免疫 | `BUILTIN_IMMUNE_SELECTORS`、`BUILTIN_IMMUNE_CLASS_SET` 及用户 `excludedSelectors` | `.monaco-editor`、`.monaco-diff-editor`、`.monaco-tokenized-source`、`.cm-editor`、`.CodeMirror`、`.xterm`、`.xterm-screen`、`.xterm-rows`、`.katex`、`.katex-mathml`、`.katex-html`、`mjx-container`、`.prismjs`、`[class*="language-"]`、`.token`、`[translate="no"]`、`.notranslate` | 免疫 Monaco/CodeMirror 编辑器、xterm 终端、Prism 语法高亮、KaTeX/MathJax 数学公式及标准禁译区域（支持穿透 `ShadowRoot` 向上溯源宿主链） |
| 4. Google Material Symbols 图标连字与代码保留字保护 | 选择器免疫 + `LOWERCASE_ID_RE` + 词库单测门禁 | 1) 类名/属性免疫：`.google-symbols`、`.material-symbols-outlined`、`.material-symbols-rounded`、`.material-symbols-sharp`、`.material-icons`、`.codicon`、`.symbol`、`[data-icon]`；2) 运行时 `shouldSkipCore()` 强制拦截匹配 `/^[a-z0-9_.-]+$/` 的全小写标识符；3) 词库单元测试拦截 `/^[a-z0-9_]+$/` 全小写词条及 `Function`、`Class`、`Return`、`Const`、`Async`、`Await` 等 JS/TS 保留字 | Material Symbols 依赖纯小写连字（如 `close`、`settings`、`search`、`add`、`delete`、`check`、`menu`）渲染矢量图标；一旦翻译成中文会导致界面图标崩溃为方块或文字，多层拦截可从根源消除该风险 |
| 5. 长文本、路径、URL 与正则全串锚定 | `MAX_TRANSLATABLE_LENGTH`、`MAX_PATTERN_LENGTH`、`shouldSkipCore()` | 1) 核心文本长度超过 `160` 字符直接跳过；2) 包含 `://`、`\\` 或以 `./`、`../` 开头直接跳过；3) 动态正则仅限单行（无 `\n` / `\r`）且长度不超过 `100` 字符，且每条规则必须以 `^` 开头、`$` 结尾 | 避免长篇对话、日志堆栈、URL 链接和文件系统路径被误译；杜绝无锚点子串正则破坏长句上下文 |
| 6. 来源协议与路径红线 | `isAllowedTargetLocation()` 与 `FORBIDDEN_SL2_PATTERN` | 1) 渲染层排除 `agy-mcp-app:` 与非本地外部域名；2) 全项目核心模块严禁读写、枚举或访问任何匹配 `/sl2/i` 的磁盘路径与 ASAR 内部路径 | 确保本套件自带 MCP App 控制面板保持原貌、外部网页不被注入，并严格落实敏感路径隔离约束 |

---

## 4. 流式 ASAR 重打包与升级防降级备份机制

### 4.1 零依赖流式 ASAR 重打包（`src/core/asar.mjs`）

为了避免依赖第三方原生编译模块或将百兆级 `app.asar` 一次性读入内存，`src/core/asar.mjs` 仅使用 Node.js 内置模块实现了严格兼容 Electron/Chromium 格式的流式 ASAR 读写与重打包引擎：

1. **Chromium Pickle 头部解析与 4 字节对齐**：
   - `parseAsarArchive()` 校验文件最小长度不低于 16 字节（`PICKLE_HEADER_SIZE = 16`），验证魔数 `PICKLE_MAGIC_SIZE = 4`、`headerSize`、`innerPayloadSize` 与 `jsonByteLength` 的边界一致性，解析出根目录 `tree` 与 `dataOffset = 8 + headerSize`。
   - `buildAsarHeaderBuffers()` 将修改后的 JSON 目录树序列化为 UTF-8 Buffer 后，按 `alignedJsonLen = Math.ceil(jsonByteLength / 4) * 4` 计算 4 字节对齐长度并补零（`0x00`），据此反写 16 字节 Pickle 预头部，确保 `dataOffset = 16 + alignedJsonLen` 与 Chromium C++ `asar::Archive` 解析器完全一致。

2. **SHA-256 分块 Integrity 重算**：
   - `ASAR_BLOCK_SIZE` 固定为 4 MiB（`4 * 1024 * 1024` 字节）。
   - 对于通过 `upsertFiles` 新增或修改的文件（如 `dist/main.js`、`dist/preload.js`、`dist/zh-cn/main-hook.js`），调用 `computeAsarIntegrity(buf)` 计算完整文件 `SHA256` 摘要及按 4 MiB 分块的 `blocks` 哈希数组，并更新 `node.size` 与相对 `node.offset`。
   - 对于未改动但原节点缺失 `integrity` 的文件，调用 `computeStreamIntegritySync()` 在单次流式扫描中增量计算整体与分块哈希，避免回退破坏 Electron 完整性结构。

3. **`unpacked` 与符号链接节点保留**：
   - 遍历重建目录树时，若节点满足 `node.unpacked === true`（`isUnpackedNode()`），仅保留其元数据并清除 `offset`，不为其分配数据区偏移，也不读写磁盘上的 `app.asar.unpacked` 目录（保护原生 `.node` / 可执行依赖不被破坏）；符号链接节点（`isLinkNode()`）同样保留 `link` 元数据跳过数据区拼接。
   - 若存在原 `unpacked` 节点被显式写入 `upsertFiles` 覆盖，则重建元数据将其转为归档内常规打包文件，并保留原有 `executable` 权限位。

4. **1 MiB 流式拷贝与 Windows 原地原子替换**：
   - 未修改文件通过固定 1 MiB 缓冲区（`COPY_CHUNK_SIZE = 1024 * 1024`）从源 `fd` 分段读取并写入独占临时文件（`${targetAsarPath}.tmp.${process.pid}.${Date.now()}`），全程内存占用恒定。
   - 写入完成并 `fs.fsyncSync(targetFd)` 落盘后，在 Windows 平台执行 `fs.renameSync(tmpPath, targetAsarPath)` 之前**先显式关闭 `targetFd` 与 `sourceFd` 全部文件句柄**，规避句柄占用导致的 `EPERM` / `EBUSY`；若途中出错则在 `finally` 块自动清理临时文件，保证原 `app.asar` 不损坏。

### 4.2 Electron Fuses 诊断与升级防降级备份机制

1. **Electron Fuses 只读扫描**：
   - `detector.mjs` 中的 `inspectElectronFuses(exePath)` 使用 4 MiB 分块窗口（带 `FUSE_SCAN_OVERLAP_BYTES = 289` 字节跨块重叠区）扫描客户端主程序二进制中的哨兵字符串 `dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX`，解析版本号与 Fuse 位串，诊断 `embeddedAsarIntegrityValidation`（第 4 位）与 `onlyLoadAppFromAsar`（第 5 位）是否开启，在安装前提供环境风险预警。

2. **官方客户端自动更新后的升级防降级机制**：
   - Antigravity 官方客户端完成后台静默自动更新后，磁盘上的 `resources/app.asar` 会被替换为全新未打补丁的官方版本，而旧版遗留的 `resources/app.asar.bak` 与 `patch-state.json` 仍保留着旧版本的内容与哈希。
   - 若此时不加判断地继续沿用旧 `app.asar.bak`，或在用户点击“还原”时直接将旧 `app.asar.bak` 覆写回 `app.asar`，就会导致**客户端代码意外降级并与新版 Electron 主程序不匹配**。
   - 为此，套件通过 `detectInstallation()` 与 `patch-state.json`（由 `user-config.mjs` 的 `savePatchState()` 原子记录 `appVersion`、`originalSha256`、`patchedSha256` 等）建立版本与注入标记双重校验机制：
     - **安装 / 重打补丁路径**：先检测当前 `resources/app.asar` 是否存在注入标记（`isPatched = mainPatched && preloadPatched && hookFilePresent`）。只要当前 `app.asar` **未打补丁**（无论是首次安装还是刚被官方自动更新覆盖），系统立即以当前新版 `app.asar` 为权威原版源，**刷新覆写 `app.asar.bak`** 并记录新版 `originalSha256` 与 `appVersion`；仅当当前 `app.asar` 确实处于 `isPatched === true` 且备份版本号与当前客户端一致时，才以 `app.asar.bak` 作为干净源进行增量重打包。
     - **无损还原路径**：执行还原前，比对 `app.asar.bak` 的哈希 / 版本与 `patch-state.json` 中的记录及当前 `appVersion`。若确认备份与当前版本一致，直接以 `app.asar.bak` 原子还原；若检测到 `.bak` 缺失、版本已过期或校验不匹配（例如经历过官方更新或外部修改），严禁用旧 `.bak` 覆盖，而是降级为**标记剥离模式**：通过 `stripInjectedBlock()` 清除 `dist/main.js`、`dist/preload.js` 中的 `/* __AGY_ZH_CN_START__ */ ... /* __AGY_ZH_CN_END__ */` 代码块并利用 `repackAsarWithChanges(..., { deleteFiles: ["dist/zh-cn/main-hook.js"] })` 精准移除钩子文件，彻底避免意外降级。

```mermaid
sequenceDiagram
    autonumber
    participant Updater as Antigravity 自动更新器
    participant User as 用户 / MCP 控制面板
    participant Patcher as 补丁编排器与探测器
    participant Bak as 原版备份 app.asar.bak
    participant Asar as 核心归档 app.asar
    participant State as 状态记录 patch-state.json

    Note over Bak,State: 初始状态：旧版已汉化，app.asar.bak 与 patch-state.json 记录 vOld
    Updater->>Asar: 官方静默升级，覆盖为新版未汉化 app.asar (vNew)
    User->>Patcher: 触发重新安装汉化 (install) 或状态检查 (status)
    Patcher->>Asar: parseAsarArchive + 检查 main.js / preload.js 注入标记
    Asar-->>Patcher: isPatched = false, appVersion = vNew
    Patcher->>State: 读取旧记录 (vOld != vNew 或当前未打补丁)

    alt 检测到新版未打补丁 app.asar
        Patcher->>Asar: 计算新版原档 SHA-256 (originalSha256)
        Patcher->>Bak: 用新版原档刷新覆写 app.asar.bak (防止后续还原降级到 vOld)
        Patcher->>Asar: 基于新版 app.asar 流式注入汉化并重算 4MiB Integrity
        Patcher->>State: 原子写入新版 patch-state.json (appVersion=vNew, originalSha256, patchedSha256)
    else 用户在异常/过期备份下触发还原 (restore)
        Patcher->>Bak: 校验备份版本与 originalSha256
        alt 备份版本匹配当前客户端
            Patcher->>Asar: 从 app.asar.bak 原子恢复原版
        else 备份版本过期或校验不一致
            Patcher->>Asar: 禁止使用旧备份，改用 stripInjectedBlock + deleteFiles 剥离补丁
        end
    end
```

---

## 5. 词库模块划分与扩展方式

### 5.1 内置词库模块清单

所有词库模块在 `src/dictionaries/index.mjs` 中统一注册聚合。基于当前仓库实测统计，7 大静态模块共包含 **1,603 条**原始词条（跨模块去重后 **1,520 条**），外加 **40 条**动态正则规则（合计 1,560 项去重规则）：

| 模块 ID | 中文名称 | 源码路径 | 词条 / 规则数 | 核心覆盖范围 |
| :--- | :--- | :--- | :--- | :--- |
| `sidebar` | 侧边栏与全局导航 | `src/dictionaries/sidebar-nav.mjs` | 240 条 | 左侧导航栏、会话生命周期管理、项目与工作区切换、标签页与辅助面板布局控制 |
| `chat` | 对话画布与交互控件 | `src/dictionaries/chat-canvas.mjs` | 310 条 | 主对话画布、消息输入栏、斜杠命令与 `@` 引用菜单、工具审批、代码差异审阅及通用按钮 |
| `settings` | 设置中心与偏好配置 | `src/dictionaries/settings.mjs` | 205 条 | 全局设置、项目覆盖设置、外观主题、系统通知、后台保活、自动更新、账户及快捷键配置 |
| `permissions` | 权限、沙盒与安全策略 | `src/dictionaries/permissions-sandbox.mjs` | 174 条 | 工具执行策略、终端沙盒、非工作区文件访问、网络访问控制、黑白名单与运行时审批弹窗 |
| `models` | 模型选择、子代理与辅助面板 | `src/dictionaries/models-agents.mjs` | 248 条 | 模型切换器、推理档位、配额用量、子代理、后台任务、产物、变更文件、终端、Swarm 与定时任务 |
| `customizations` | 插件市场与自定义扩展 | `src/dictionaries/customizations.mjs` | 218 条 | 自定义扩展中心、Agent 插件市场货架、Skills 技能、Rules 规则、Hooks 钩子与 MCP 服务管理 |
| `electron` | 原生菜单、托盘与远程外壳 | `src/dictionaries/electron-shell.mjs` | 208 条 | Electron 顶部应用菜单（含 `&` 助记符变体）、右键菜单、托盘、自动更新向导、WSL / SSH 远程提示 |
| `patterns` | 动态参数化词条 | `src/dictionaries/patterns.mjs` | 40 条 | 带数字计数、百分比、版本号、主机名或相对时间的全串锚定（`^...$`）正则规则，按 `category` 受 `electron`、`git`、`editor`、`agent`、`time`、`updater`、`remote`、`general` 归类控制 |

### 5.2 用户自定义配置结构与覆盖优先级

用户个性化配置持久化存储在 `~/.gemini/antigravity-chinese/user-config.json`（可通过 `--data-dir` 或 `AGY_ZH_DATA_DIR` 重定向，由 `src/core/user-config.mjs` 原子写入），与客户端安装目录彻底解耦，因此在官方升级客户端或重新安装汉化补丁时不会丢失：

```json
{
  "enabled": true,
  "installDir": "",
  "translateAttributes": true,
  "enableNativeMenuZh": true,
  "enabledModules": {
    "sidebar": true,
    "chat": true,
    "settings": true,
    "permissions": true,
    "models": true,
    "customizations": true,
    "electron": true,
    "patterns": true
  },
  "customOverrides": {
    "New Conversation": "开启新会话"
  },
  "excludedSelectors": [
    ".custom-ignore-region"
  ],
  "updatedAt": "2026-12-04T00:00:00.000Z"
}
```

运行时词条解析与匹配严格遵守以下优先级（由高到低）：

1. **总开关与防误伤拦截（最高优先级）**：若 `enabled === false`、元素命中黑名单/免疫选择器/自定义 `excludedSelectors`，或文本触发长文本（> 160 字符）、路径/URL、纯小写标识符正则（`/^[a-z0-9_.-]+$/`），则**直接跳过翻译并还原已有译文**。
2. **用户自定义词条覆盖（`customOverrides`）**：在 `buildCompiledDictionary()` 与 `rebuildActiveTables()` 中最后写入 `exactMap` / `activeExactMap`，可覆盖任意内置模块词条；在主进程 `lookupNativeDictionary()` 中同样优先检查 `customOverrides`。
3. **内置 7 大静态模块（`EXACT_MAP`）**：仅加载 `enabledModules[mod.id] !== false` 的模块词条；主进程菜单/托盘翻译优先查阅 `electron` 模块及 `customOverrides`。
4. **动态参数化正则规则（`PATTERN_RULES`）**：仅当精确词典未命中、文本为单行且长度 ≤ 100 字符、非 `placeholder` 属性，且全局 `enabledModules.patterns !== false` 与规则所属 `category` 均未禁用时，按注册顺序尝试全串锚定替换。
5. **原文回退**：以上均未命中时原样保留英文原文。

### 5.3 扩展方式

用户与开发者可通过以下三种途径扩展或定制汉化行为：

- **可视化面板 / MCP 工具**：在 Antigravity 对话中调用 `open_chinese_panel` 打开控制面板，或调用 `search_dictionary`、`update_user_config` 增删 `customOverrides`、切换 `enabledModules` 开关与追加 `excludedSelectors`，保存后在客户端按 `Ctrl+R` / `Cmd+R` 即可通过 IPC 热同步生效。
- **CLI 命令**：使用 `agy-zh override set <原文> <译文>`、`agy-zh override remove <原文>`、`agy-zh module enable/disable <模块ID>` 快速管理配置。
- **源码级新增内置词条**：按功能归属向 `src/dictionaries/*.mjs` 的 `EXACT_MAP` 添加键值（需避免全小写单词及 JS/TS 保留字），或向 `patterns.mjs` 添加带 `^...$` 全串锚定的正则规则，随后执行 `npm test` 运行 `tests/dictionary.test.mjs` 验证词库完整性与防误伤门禁。
