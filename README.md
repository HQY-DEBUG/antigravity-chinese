# antigravity-chinese

Google Antigravity 2.0 的简体中文插件，包含两部分：

1. **桌面端界面汉化**：汉化侧边栏、对话画布、设置中心、权限与沙盒、模型与子代理面板、插件市场、原生菜单与托盘，附带可视化控制面板。
2. **协作工作规则**：每个阶段性进展都提交，提交后及时推送，最多 8 个并发任务，支持分派给 Claude、Codex、Gemini 协作。

## 一键安装（推荐）

双击运行 `scripts\install.bat`，它会依次：检查 Node.js、安装 Antigravity 插件、确认并关闭正在运行的 Antigravity、备份并注入汉化、完整性自检。还原英文原版运行 `scripts\uninstall.bat`。

脚本发现 Antigravity 正在运行时会询问是否强制关闭，关闭会中断进行中的对话与任务，请先保存工作。完成后手动重新启动 Antigravity 即可。

## 安装插件

```powershell
agy plugin install e:\hqy\antigravity-chinese
```

安装后即可在对话里让代理“打开中文汉化中心”，或使用侧边栏的“中文汉化中心”入口。需要 Node.js 18 及以上，无第三方依赖，无需 `npm install`。

## 汉化桌面客户端

汉化通过修改客户端的 `app.asar` 实现，因此**必须先完全退出 Antigravity（含托盘图标）**，再执行安装。

```powershell
node bin/agy-zh.mjs status              # 查看客户端版本与汉化状态
node bin/agy-zh.mjs install --dry-run   # 预检，不写入磁盘
node bin/agy-zh.mjs install             # 备份并注入汉化
node bin/agy-zh.mjs verify              # 完整性与语法自检
node bin/agy-zh.mjs restore             # 一键还原英文原版
```

| 场景 | 生效方式 |
| --- | --- |
| 首次安装、还原 | 完全退出并重启 Antigravity |
| 修改模块开关、自定义词条 | 在客户端内按 `Ctrl+R` 刷新窗口 |

### 常用命令

| 命令 | 说明 |
| --- | --- |
| `stats` | 查看各模块词条数量 |
| `search <关键词>` | 检索内置词库 |
| `override set <原文> <译文>` | 添加自定义词条，优先级高于内置词库 |
| `override list` / `override remove <原文>` | 查看或删除自定义词条 |
| `module enable <id>` / `module disable <id>` | 开关词库模块 |

### 词库规模

7 个静态模块共 1,520 条精确词条（跨模块去重后），另有 40 条全串锚定的动态规则（如 `3 agents running`）。

## 安全设计

- **先备份再修改**：首次安装前把干净的 `app.asar` 复制为 `app.asar.bak`；官方客户端自动升级后，会刷新备份，避免还原时把客户端降级。
- **不碰输入内容**：不翻译代码编辑器、终端、数学公式、输入框内容，以及 Material Symbols 连字图标（全小写词条一律不收录）。
- **异常隔离**：注入脚本包在 `try/catch` 中，初始化失败不会影响客户端原有功能。
- **完整性开关检查**：检测到 Electron 的 ASAR 完整性校验被开启时会中止，除非显式传入 `--force`。

架构细节见 [docs/architecture.md](docs/architecture.md)。

## 已知限制

- 客户端每次官方升级会覆盖补丁，需要重新执行 `install`。
- 汉化依赖客户端 `v2.38.0` 的实测结构，未来版本若调整 `dist/main.js` 或 `dist/preload.js`，需要更新注入逻辑。
- 词库来自对 `v2.38.0` 前端包的字符串提取，未收录的新词条会保持英文，可用 `override set` 补充。
- 自定义排除选择器如果依赖已被翻译的属性值（例如 `[title="保存"]`），可能出现反复还原与重新翻译，请改用不依赖译文的选择器。
- 并发上限、提交与推送规则以插件规则形式提示代理遵守，并不是强制机制。
- **汉化补丁尚未在真实运行的客户端里做过目视验证**：打补丁、还原、幂等已在真实 `app.asar` 的副本上跑通，但本机客户端正在运行，未直接修改。

## 开发与测试

```powershell
npm test                              # 运行全部测试
agy plugin validate . --strict        # 校验插件清单
```

| 目录 | 内容 |
| --- | --- |
| `src/dictionaries/` | 7 个词库模块、动态规则、聚合与检索入口 |
| `src/core/` | ASAR 读写与重打包、安装探测、注入脚本生成、补丁编排、用户配置 |
| `server/` | 零依赖的 stdio MCP 服务 |
| `ui/` | 单文件 MCP App 控制面板 |
| `bin/` | 命令行工具 `agy-zh` |
| `rules/`、`skills/` | 插件规则与技能 |
| `tests/` | 词库、ASAR、防误伤、MCP 协议测试 |
