---
name: chinese-localization
description: 管理 Google Antigravity 2.0 桌面端简体中文界面汉化：打开可视化控制面板、检测客户端版本与汉化状态、安全备份并安装中文补丁、一键无损还原英文原版、检索内置词库以及管理用户自定义词条覆盖。当用户要求汉化 Antigravity、检查汉化状态、还原界面语言或调整翻译词条时使用此技能。
---

# Antigravity 简体中文汉化管理技能

本技能由 `antigravity-chinese` 插件提供，配合插件内置的 `antigravity-chinese` MCP 服务与 `agy-zh` 命令行工具完成客户端界面的安全汉化与词库管理。

## 可用工具与推荐流程

1. **打开可视化汉化控制面板（推荐首选）**
   - 调用 MCP 工具 `open_chinese_panel`（支持在对话内嵌卡片、右侧辅助面板或左侧全局栏打开）。
   - 用户可在面板内直观查看检测到的 Antigravity 安装路径、客户端版本、备份状态、词库分类统计，并执行一键汉化、一键还原、模块开关切换和自定义词条编辑。

2. **检测客户端与汉化状态**
   - 调用 MCP 工具 `get_localization_status`（或执行 `node bin/agy-zh.mjs status`）。
   - 返回本机 Antigravity 安装目录、`app.asar` 版本号、Electron 完整性熔断状态、当前是否已注入中文运行时及 `.bak` 备份校验信息。

3. **执行安全汉化或无损还原**
   - **安装/更新汉化**：调用 `apply_localization`（或执行 `node bin/agy-zh.mjs install`）。该操作会先对原始 `app.asar` 计算 SHA-256 并创建 `app.asar.bak` 备份，随后注入沙盒兼容的预加载翻译器与主进程菜单/托盘钩子。
   - **无损还原原版**：调用 `restore_localization`（或执行 `node bin/agy-zh.mjs restore`）。使用备份文件校验并恢复原始 `app.asar`。
   - **生效提示**：首次安装补丁或执行还原后，提醒用户**完全退出并重启 Antigravity 桌面客户端**以使主进程菜单与预加载脚本生效；而仅修改“自定义词条”或“模块开关”时，只需刷新窗口（`Ctrl+R` / `Cmd+R`）即可生效。

4. **检索词库与配置自定义翻译**
   - 调用 `search_dictionary` 按英文原文、中文译文或所属模块（如 `sidebar`、`chat`、`settings`、`permissions`、`models`、`customizations`、`electron`）检索内置词条。
   - 调用 `update_user_config` 添加或删除用户自定义词条覆盖（保存在用户目录配置文件中，升级客户端或重打补丁不会丢失），或按模块独立开启/关闭翻译。

## 安全原则

- 严禁修改代码编辑器（Monaco / Prism）、终端（xterm）、数学公式（KaTeX）、Material Symbols 图标字体及用户输入内容，所有翻译均受多层选择器免疫保护。
- 若用户机器自定义了非标准安装路径，可通过 `installDir` 参数显式传入包含 `resources/app.asar` 的客户端根目录。
