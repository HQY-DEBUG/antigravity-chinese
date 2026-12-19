#!/usr/bin/env node
/**
 * Antigravity 2.0 简体中文汉化套件 MCP 服务端（零第三方依赖标准 Stdio + MCP Apps 协议）。
 *
 * 严格遵循：
 * - MCP Stdio 行分隔 JSON-RPC 2.0 传输规范（同时自适应解析 LSP 风格 Content-Length 帧）
 * - MCP Apps (SEP-1865) UI 资源与工具可见性/入口点扩展规范
 * - 零第三方运行时依赖，仅使用 Node.js 内置模块与本仓库内部模块
 * - 所有诊断和错误日志一律输出至 stderr，绝不污染 stdout 协议通道
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  VALID_MODULE_IDS,
  resolveDataDir,
  loadUserConfig,
  saveUserConfig,
} from "../src/core/user-config.mjs";
import {
  getFullStatus,
  applyLocalization,
  restoreLocalization,
  verifyLocalization,
} from "../src/core/patcher.mjs";
import {
  getAutoPatchTaskStatus,
  enableAutoPatchTask,
  disableAutoPatchTask,
  triggerUpdateRecoveryPromptIfNeeded,
} from "../src/core/auto-patch.mjs";
import { searchDictionary } from "../src/dictionaries/index.mjs";

// ---- 协议与资源常量 ----//

const SERVER_NAME = "antigravity-chinese";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

const UI_RESOURCE_URI = "ui://antigravity-chinese/app.html";
const UI_RESOURCE_MIME = "text/html;profile=mcp-app";
const UI_RESOURCE_MAX_BYTES = 10 * 1024 * 1024;
const SAMPLE_ENTRY_LIMIT = 30;

const VALID_PANEL_TABS = new Set(["overview", "modules", "dictionary", "custom"]);
const FORBIDDEN_PATH_PATTERN = /sl2/i;

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_APP_HTML_PATH = path.resolve(SERVER_DIR, "..", "ui", "app.html");

const UI_RESOURCE_DEFINITION = Object.freeze({
  uri: UI_RESOURCE_URI,
  name: "Antigravity 中文汉化控制面板",
  description:
    "可视化管理 Antigravity 桌面端简体中文汉化状态、模块开关、词库检索与自定义词条覆盖。",
  mimeType: UI_RESOURCE_MIME,
  _meta: {
    ui: {
      prefersBorder: false,
    },
  },
});

const TOOLS_DEFINITIONS = Object.freeze([
  {
    name: "open_chinese_panel",
    title: "中文汉化中心",
    description:
      "打开 Antigravity 简体中文汉化可视化控制面板，查看客户端汉化状态、管理分模块翻译开关、搜索词库或执行一键汉化与无损还原。",
    inputSchema: {
      type: "object",
      properties: {
        installDir: {
          type: "string",
          description: "可选：手动指定的 Antigravity 客户端安装路径",
        },
        tab: {
          type: "string",
          enum: ["overview", "modules", "dictionary", "custom"],
          description: "可选：初始打开的标签页",
        },
      },
    },
    _meta: {
      ui: {
        resourceUri: UI_RESOURCE_URI,
        visibility: ["model", "app"],
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "中文汉化中心" },
          { type: "global", title: "中文汉化中心" },
        ],
      },
    },
  },
  {
    name: "get_localization_status",
    title: "获取汉化状态",
    description:
      "探测本机 Antigravity 客户端安装路径、备份与完整性熔断状态、分模块翻译开关及内置/自定义词库统计。",
    inputSchema: {
      type: "object",
      properties: {
        installDir: {
          type: "string",
          description: "可选：手动指定的 Antigravity 客户端安装路径",
        },
      },
    },
    _meta: {
      ui: {
        visibility: ["model", "app"],
      },
    },
  },
  {
    name: "apply_localization",
    title: "安装或更新中文汉化",
    description:
      "自动备份原始 app.asar 后注入 Antigravity 简体中文运行时与原生菜单钩子；支持 dryRun 预演与 force 强制重打补丁。",
    inputSchema: {
      type: "object",
      properties: {
        installDir: {
          type: "string",
          description: "可选：手动指定的 Antigravity 客户端安装路径",
        },
        dryRun: {
          type: "boolean",
          description: "可选：是否仅执行预演检查而不修改磁盘上的 app.asar（默认 false）",
        },
        force: {
          type: "boolean",
          description: "可选：是否忽略已有校验提示强制重新写入补丁（默认 false）",
        },
      },
    },
    _meta: {
      ui: {
        visibility: ["model", "app"],
      },
    },
  },
  {
    name: "restore_localization",
    title: "无损还原英文原版",
    description:
      "优先使用 app.asar.bak 备份或无损剥离注入代码块，将 Antigravity 客户端恢复为英文原版。",
    inputSchema: {
      type: "object",
      properties: {
        installDir: {
          type: "string",
          description: "可选：手动指定的 Antigravity 客户端安装路径",
        },
        keepBackup: {
          type: "boolean",
          description: "可选：还原后是否保留 app.asar.bak 备份文件（默认 false）",
        },
      },
    },
    _meta: {
      ui: {
        visibility: ["model", "app"],
      },
    },
  },
  {
    name: "verify_localization",
    title: "校验汉化与归档完整性",
    description:
      "检查 Antigravity 客户端 app.asar 归档结构、注入脚本语法、主进程 Hook 存在性及注入标记成对闭合状态。",
    inputSchema: {
      type: "object",
      properties: {
        installDir: {
          type: "string",
          description: "可选：手动指定的 Antigravity 客户端安装路径",
        },
      },
    },
    _meta: {
      ui: {
        visibility: ["model", "app"],
      },
    },
  },
  {
    name: "search_dictionary",
    title: "检索汉化词库",
    description:
      "按英文原文、中文译文关键词或模块 ID 检索内置词库与用户自定义词条覆盖。",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "可选：搜索关键词（匹配英文原文或中文译文，不区分大小写）",
        },
        moduleId: {
          type: "string",
          description:
            "可选：限定模块 ID（sidebar、chat、settings、permissions、models、customizations、electron、custom）",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "可选：最大返回条数（默认 50，上限 200）",
        },
      },
    },
    _meta: {
      ui: {
        visibility: ["model", "app"],
      },
    },
  },
  {
    name: "update_user_config",
    title: "更新汉化用户配置",
    description:
      "更新全局汉化开关、客户端安装路径、属性/原生菜单翻译选项、分模块开关、自定义词条覆盖或排除选择器。",
    inputSchema: {
      type: "object",
      properties: {
        enabled: {
          type: "boolean",
          description: "可选：是否启用简体中文汉化",
        },
        installDir: {
          type: "string",
          description: "可选：持久化的 Antigravity 客户端安装路径（传空字符串可清除）",
        },
        translateAttributes: {
          type: "boolean",
          description: "可选：是否翻译 placeholder / title / aria-label 属性",
        },
        enableNativeMenuZh: {
          type: "boolean",
          description: "可选：是否启用 Electron 原生菜单与托盘翻译",
        },
        moduleId: {
          type: "string",
          enum: [...VALID_MODULE_IDS],
          description: "可选：要单独切换开关的模块 ID（需配合 moduleEnabled 使用）",
        },
        moduleEnabled: {
          type: "boolean",
          description: "可选：指定 moduleId 的启用状态（true 开启 / false 关闭）",
        },
        setOverride: {
          type: "object",
          description: "可选：新增或更新一条用户自定义词条覆盖",
          properties: {
            source: { type: "string", description: "英文原文" },
            target: { type: "string", description: "中文译文" },
          },
          required: ["source", "target"],
        },
        removeOverrideSource: {
          type: "string",
          description: "可选：要移除的用户自定义词条英文原文键名",
        },
        excludedSelectors: {
          type: "array",
          items: { type: "string" },
          description: "可选：额外排除翻译的 CSS 选择器列表",
        },
        autoPatchEnabled: {
          type: "boolean",
          description: "可选：开启或关闭 Windows 版本更新自动重汉化守护任务",
        },
      },
    },
    _meta: {
      ui: {
        visibility: ["model", "app"],
      },
    },
  },
]);

const TOOL_NAME_SET = new Set(TOOLS_DEFINITIONS.map((tool) => tool.name));

// ---- 通用辅助与安全校验函数 ----//

/**
 * 将日志消息安全输出至 stderr，避免干扰 stdout 的 JSON-RPC 帧流。
 * @param {string} message 日志内容
 */
function logStderr(message) {
  process.stderr.write(`[antigravity-chinese/mcp] ${message}\n`);
}

/**
 * 判断值是否为普通键值对象。
 * @param {unknown} value 待检查值
 * @returns {boolean} 是否为普通对象
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 校验用户传入路径不含受限关键字（严禁访问 *SL2*）。
 * @param {unknown} value 路径输入
 * @param {string} fieldName 字段名（用于错误提示）
 * @returns {string} 去除首尾空白后的安全路径字符串
 */
function assertSafeOptionalPath(value, fieldName) {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value !== "string") {
    throw new TypeError(`${fieldName} 必须为字符串`);
  }
  const trimmed = value.trim();
  if (trimmed && FORBIDDEN_PATH_PATTERN.test(trimmed)) {
    throw new Error(`安全策略拦截：${fieldName} 禁止包含受限路径关键字`);
  }
  return trimmed;
}

/**
 * 构造 JSON-RPC 2.0 成功响应对象。
 * @param {string | number} id 请求 ID
 * @param {unknown} result 响应结果载荷
 * @returns {object} JSON-RPC 响应对象
 */
function makeJsonRpcResult(id, result) {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

/**
 * 构造 JSON-RPC 2.0 错误响应对象。
 * @param {string | number | null} id 请求 ID
 * @param {number} code JSON-RPC 错误码
 * @param {string} message 错误描述
 * @param {unknown} [data] 可选附加错误数据
 * @returns {object} JSON-RPC 错误响应对象
 */
function makeJsonRpcError(id, code, message, data = undefined) {
  const errorObj = { code, message };
  if (data !== undefined) {
    errorObj.data = data;
  }
  return {
    jsonrpc: "2.0",
    id,
    error: errorObj,
  };
}

/**
 * 构造工具执行异常时的标准 MCP 错误结果。
 * @param {string} message 错误说明文本
 * @returns {{ content: Array<{ type: "text", text: string }>, isError: true }}
 */
function makeToolErrorResult(message) {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

/**
 * 当 ui/app.html 尚未构建时返回内置的友好占位 HTML 文档。
 * @returns {string} 自包含占位 HTML
 */
function buildPlaceholderUiHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Antigravity 中文汉化控制面板</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: var(--color-background-primary, #ffffff);
      --card: var(--color-background-secondary, #f5f7fa);
      --text: var(--color-text-primary, #1f2328);
      --muted: var(--color-text-secondary, #59636e);
      --border: var(--color-border-primary, #d0d7de);
      --accent: #1f6feb;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: var(--color-background-primary, #0d1117);
        --card: var(--color-background-secondary, #161b22);
        --text: var(--color-text-primary, #e6edf3);
        --muted: var(--color-text-secondary, #9198a1);
        --border: var(--color-border-primary, #30363d);
        --accent: #58a6ff;
      }
    }
    body {
      margin: 0;
      padding: 20px;
      background: var(--bg);
      color: var(--text);
      font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
      line-height: 1.6;
    }
    .panel {
      max-width: 680px;
      margin: 0 auto;
      padding: 20px 24px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 18px;
      color: var(--accent);
    }
    p {
      margin: 8px 0;
      color: var(--muted);
      font-size: 14px;
    }
    code {
      padding: 2px 6px;
      border-radius: 4px;
      background: rgba(127, 127, 127, 0.15);
      font-size: 13px;
    }
  </style>
</head>
<body>
  <main class="panel">
    <h1>Antigravity 简体中文汉化控制面板（占位视图）</h1>
    <p>MCP 服务及全部汉化工具已正常运行，但尚未检测到前端界面文件 <code>ui/app.html</code>。</p>
    <p>请确认插件目录下存在 <code>ui/app.html</code>，随后重新打开此面板即可热加载完整界面。</p>
  </main>
</body>
</html>
`;
}

/**
 * 实时从磁盘读取控制面板 HTML 文件；文件尚不存在时返回内置占位 HTML。
 * @returns {string} HTML 文本内容
 */
function readUiHtmlFromDisk() {
  if (FORBIDDEN_PATH_PATTERN.test(UI_APP_HTML_PATH)) {
    throw new Error("安全策略拦截：UI 资源路径命中受限关键字");
  }

  let htmlString = "";
  try {
    if (fs.existsSync(UI_APP_HTML_PATH) && fs.statSync(UI_APP_HTML_PATH).isFile()) {
      htmlString = fs.readFileSync(UI_APP_HTML_PATH, "utf8");
    }
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    logStderr(`读取 ui/app.html 失败，回退占位视图: ${errMsg}`);
  }

  if (!htmlString || !htmlString.trim()) {
    htmlString = buildPlaceholderUiHtml();
  }

  const byteLen = Buffer.byteLength(htmlString, "utf8");
  if (byteLen > UI_RESOURCE_MAX_BYTES) {
    throw new Error(`UI 资源体积过大 (${byteLen} 字节)，超过 10 MiB 上限`);
  }

  return htmlString;
}

// ---- 中文状态与结果摘要格式化函数 ----//

/**
 * 生成易读的汉化状态标签文本。
 * @param {Record<string, any> | undefined} detection 客户端探测结果
 * @returns {string} 中文状态标签
 */
function describePatchStatus(detection) {
  if (!detection || !detection.found) {
    return "未检测到客户端";
  }
  if (detection.isPatched) {
    return "已汉化（主进程 + 预加载脚本 + Hook 就绪）";
  }
  if (detection.mainPatched || detection.preloadPatched || detection.hookFilePresent) {
    return "部分注入（建议执行校验或重新安装修复）";
  }
  return "未汉化（原版）";
}

/**
 * 生成完整状态对象的简洁中文摘要文本（供对话模型阅读）。
 * @param {Record<string, any>} fullStatus 完整状态对象
 * @param {string} [heading="Antigravity 简体中文汉化状态"] 标题
 * @param {string} [initialTab=""] 可选初始标签页名称
 * @returns {string} 格式化后的多行中文摘要
 */
function formatFullStatusSummary(fullStatus, heading = "Antigravity 简体中文汉化状态", initialTab = "") {
  const detection = fullStatus.detection || {};
  const userConfig = fullStatus.userConfig || {};
  const dictStats = fullStatus.dictionaryStats || {};
  const activeDict = fullStatus.activeDictionary || {};

  const lines = [heading];

  if (detection.found) {
    const versionText = detection.appVersion || "未知版本";
    const electronText = detection.electronVersion ? ` (Electron ${detection.electronVersion})` : "";
    lines.push(`- 客户端: ${detection.productName || "Antigravity"} ${versionText}${electronText}`);
    lines.push(`- 安装目录: ${detection.installDir}`);
    lines.push(`- 汉化状态: ${describePatchStatus(detection)}`);
    lines.push(
      `- 备份状态: ${detection.hasBackup ? `已备份 (${detection.backupAsarPath})` : "尚无 .bak 备份"}`
    );
    if (detection.fuses?.found) {
      lines.push(
        `- 完整性熔断: ASAR 校验=${detection.fuses.asarIntegrityEnabled ? "开启" : "关闭"}`
      );
    }
  } else {
    lines.push(`- 客户端: 未检测到安装目录${detection.reason ? `（${detection.reason}）` : ""}`);
  }

  const totalMods = Array.isArray(dictStats.moduleStats) ? dictStats.moduleStats.length : 0;
  const customCount = Object.keys(userConfig.customOverrides || {}).length;
  lines.push(`- 全局开关: ${userConfig.enabled !== false ? "已启用" : "已停用"}`);
  lines.push(
    `- 词库统计: 已激活模块 ${activeDict.activeModuleCount ?? 0}/${totalMods}，精确词条 ${
      activeDict.exactCount ?? 0
    } 条，正则规则 ${activeDict.patternCount ?? 0} 条，自定义覆盖 ${customCount} 条`
  );
  lines.push(`- 数据目录: ${fullStatus.dataDir}`);
  if (initialTab) {
    lines.push(`- 面板视图: 已就绪（初始标签页：${initialTab}）`);
  }

  return lines.join("\n");
}

/**
 * 格式化安装或还原操作结果的中文文本说明。
 * @param {string} actionLabel 操作类型名称（如 "汉化安装" / "原版还原"）
 * @param {Record<string, any>} actionResult 补丁编排器返回结果
 * @param {Record<string, any>} fullStatus 操作后的最新完整状态
 * @returns {string} 中文文本说明
 */
function formatPatchActionSummary(actionLabel, actionResult, fullStatus) {
  const code = actionResult.code || (actionResult.ok ? "OK" : "FAILED");
  const baseMessage = actionResult.message || (actionResult.ok ? `${actionLabel}已完成` : `${actionLabel}未完成`);
  const lines = [`[${actionLabel}${actionResult.ok ? "成功" : "未完成"} / ${code}] ${baseMessage}`];

  if (actionResult.ok && actionResult.dryRun && actionResult.preview) {
    const preview = actionResult.preview;
    lines.push(
      `- 预演体积: preload=${preview.preloadBytes} 字节, main=${preview.mainBytes} 字节, hook=${preview.hookBytes} 字节`
    );
  }
  if (!actionResult.ok && code === "FILE_LOCKED") {
    lines.push("- 后续指引: 请完全退出运行中的 Antigravity 桌面客户端（含系统托盘图标），然后重试当前操作。");
  } else if (!actionResult.ok && code === "FUSE_LOCKED") {
    lines.push("- 后续指引: 如确认客户端支持绕过完整性校验，可在调用时显式传入 force: true。");
  }

  const detection = fullStatus?.detection;
  if (detection?.found) {
    lines.push(`- 当前状态: ${describePatchStatus(detection)} (${detection.installDir})`);
  }
  return lines.join("\n");
}

/**
 * 格式化校验结果的中文摘要文本。
 * @param {Record<string, any>} verifyResult 校验结果对象
 * @returns {string} 多行中文校验报告
 */
function formatVerifySummary(verifyResult) {
  const statusTag = verifyResult.ok ? "校验通过" : "校验未通过";
  const lines = [`[${statusTag}] ${verifyResult.message || ""}`.trim()];
  if (Array.isArray(verifyResult.checks)) {
    for (const check of verifyResult.checks) {
      const mark = check.passed ? "通过" : "未通过";
      lines.push(`- [${mark}] ${check.name}: ${check.detail || ""}`);
    }
  }
  return lines.join("\n");
}

/**
 * 格式化词库检索结果的中文摘要文本。
 * @param {Record<string, any>} searchResult 检索结果对象
 * @returns {string} 中文检索摘要
 */
function formatSearchSummary(searchResult) {
  const lines = [
    `词库检索完成（关键词: ${searchResult.query || "全部"}，模块: ${searchResult.moduleId}）：共命中 ${searchResult.totalMatches} 条，返回 ${searchResult.returnedCount} 条。`,
  ];
  const previewItems = Array.isArray(searchResult.items) ? searchResult.items.slice(0, 20) : [];
  for (const item of previewItems) {
    lines.push(`- [${item.moduleId}] "${item.key}" -> "${item.translation}"`);
  }
  if (Array.isArray(searchResult.items) && searchResult.items.length > previewItems.length) {
    lines.push(`... 其余 ${searchResult.items.length - previewItems.length} 条已包含在 structuredContent.items 中`);
  }
  return lines.join("\n");
}

/**
 * 解析并校验 update_user_config 参数，生成可原子落盘的配置补丁与变更描述列表。
 * @param {Record<string, any>} args 工具调用参数
 * @param {string} dataDir 已解析的数据目录
 * @returns {{ patch: Record<string, any>, updatedFields: string[] }}
 */
function buildConfigPatchFromArgs(args, dataDir) {
  const patch = {};
  const updatedFields = [];

  if (args.enabled !== undefined) {
    if (typeof args.enabled !== "boolean") {
      throw new TypeError("参数 enabled 必须为布尔值");
    }
    patch.enabled = args.enabled;
    updatedFields.push(`enabled=${args.enabled}`);
  }

  if (args.installDir !== undefined) {
    patch.installDir = assertSafeOptionalPath(args.installDir, "installDir");
    updatedFields.push(`installDir=${patch.installDir || "(自动探测)"}`);
  }

  if (args.translateAttributes !== undefined) {
    if (typeof args.translateAttributes !== "boolean") {
      throw new TypeError("参数 translateAttributes 必须为布尔值");
    }
    patch.translateAttributes = args.translateAttributes;
    updatedFields.push(`translateAttributes=${args.translateAttributes}`);
  }

  if (args.enableNativeMenuZh !== undefined) {
    if (typeof args.enableNativeMenuZh !== "boolean") {
      throw new TypeError("参数 enableNativeMenuZh 必须为布尔值");
    }
    patch.enableNativeMenuZh = args.enableNativeMenuZh;
    updatedFields.push(`enableNativeMenuZh=${args.enableNativeMenuZh}`);
  }

  if (args.moduleId !== undefined || args.moduleEnabled !== undefined) {
    if (typeof args.moduleId !== "string" || !VALID_MODULE_IDS.includes(args.moduleId)) {
      throw new Error(
        `无效的 moduleId "${String(args.moduleId)}"，可选值为: ${VALID_MODULE_IDS.join(", ")}`
      );
    }
    if (typeof args.moduleEnabled !== "boolean") {
      throw new TypeError("更新模块开关时必须提供布尔类型的 moduleEnabled");
    }
    patch.enabledModules = { [args.moduleId]: args.moduleEnabled };
    updatedFields.push(`module.${args.moduleId}=${args.moduleEnabled}`);
  }

  if (args.excludedSelectors !== undefined) {
    if (!Array.isArray(args.excludedSelectors) || args.excludedSelectors.some((item) => typeof item !== "string")) {
      throw new TypeError("参数 excludedSelectors 必须为字符串数组");
    }
    patch.excludedSelectors = args.excludedSelectors;
    updatedFields.push(`excludedSelectors(${args.excludedSelectors.length}项)`);
  }

  if (args.setOverride !== undefined || args.removeOverrideSource !== undefined) {
    const currentConfig = loadUserConfig(dataDir);
    const nextOverrides = { ...(currentConfig.customOverrides || {}) };

    if (args.removeOverrideSource !== undefined) {
      if (typeof args.removeOverrideSource !== "string" || !args.removeOverrideSource.trim()) {
        throw new TypeError("参数 removeOverrideSource 必须为非空字符串");
      }
      const removeKey = args.removeOverrideSource.trim();
      delete nextOverrides[removeKey];
      updatedFields.push(`removeOverride("${removeKey}")`);
    }

    if (args.setOverride !== undefined) {
      if (!isPlainObject(args.setOverride)) {
        throw new TypeError("参数 setOverride 必须为包含 source 与 target 的对象");
      }
      if (typeof args.setOverride.source !== "string" || typeof args.setOverride.target !== "string") {
        throw new TypeError("setOverride.source 与 setOverride.target 必须为字符串");
      }
      const cleanSource = args.setOverride.source.trim();
      const cleanTarget = args.setOverride.target.trim();
      if (!cleanSource || !cleanTarget) {
        throw new Error("setOverride.source 与 setOverride.target 均不能为空");
      }
      nextOverrides[cleanSource] = cleanTarget;
      updatedFields.push(`setOverride("${cleanSource}" -> "${cleanTarget}")`);
    }

    patch.customOverrides = nextOverrides;
  }

  return { patch, updatedFields };
}

// ---- MCP 请求处理器工厂 ----//

/**
 * 创建可独立用于单元测试或绑定到 Stdio 传输层的 MCP 请求处理函数。
 *
 * @param {object} [options={}] 服务端配置
 * @param {string} [options.dataDir=""] 默认数据目录路径（通常来自 --data-dir 启动参数）
 * @returns {((message: unknown) => Promise<object | null>) & {
 *   handleMessage: (message: unknown) => Promise<object | null>,
 *   handleRequest: (message: unknown) => Promise<object | null>,
 *   dataDir: string,
 *   listTools: () => object,
 *   listResources: () => object,
 *   readResource: (uri: string) => object,
 *   callTool: (name: string, args?: object) => Promise<object>
 * }} MCP 消息处理器
 */
export function createMcpServerHandler(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const rawDataDir = assertSafeOptionalPath(opts.dataDir, "dataDir");
  const defaultDataDir = resolveDataDir(rawDataDir);

  /**
   * 按资源 URI 读取 MCP 资源内容。
   * @param {string} uri 资源 URI
   * @returns {object} resources/read 标准结果对象
   */
  function readResourceByUri(uri) {
    const htmlString = readUiHtmlFromDisk();
    return {
      contents: [
        {
          uri,
          mimeType: UI_RESOURCE_MIME,
          text: htmlString,
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    };
  }

  /**
   * 执行具体的 MCP 工具调用并返回内容与结构化载荷。
   * @param {string} toolName 工具名称
   * @param {Record<string, any>} args 工具入参对象
   * @returns {Promise<object>} CallToolResult 对象
   */
  async function executeTool(toolName, args) {
    const installDir = assertSafeOptionalPath(args.installDir, "installDir");
    const callDataDir =
      args.dataDir !== undefined
        ? resolveDataDir(assertSafeOptionalPath(args.dataDir, "dataDir"))
        : defaultDataDir;

    switch (toolName) {
      case "open_chinese_panel": {
        const requestedTab = typeof args.tab === "string" ? args.tab.trim() : "";
        const initialTab = VALID_PANEL_TABS.has(requestedTab) ? requestedTab : "overview";
        const fullStatus = await getFullStatus({ installDir, dataDir: callDataDir });
        fullStatus.autoPatchStatus = getAutoPatchTaskStatus({ dataDir: callDataDir });
        const sampleResult = searchDictionary({
          limit: SAMPLE_ENTRY_LIMIT,
          customOverrides: fullStatus.userConfig?.customOverrides,
        });
        const sampleEntries = Array.isArray(sampleResult.items) ? sampleResult.items : [];

        return {
          content: [
            {
              type: "text",
              text: formatFullStatusSummary(
                fullStatus,
                "已打开 Antigravity 中文汉化控制面板",
                initialTab
              ),
            },
          ],
          structuredContent: {
            ok: true,
            ...fullStatus,
            fullStatus,
            initialTab,
            sampleEntries,
          },
        };
      }

      case "get_localization_status": {
        const fullStatus = await getFullStatus({ installDir, dataDir: callDataDir });
        fullStatus.autoPatchStatus = getAutoPatchTaskStatus({ dataDir: callDataDir });
        return {
          content: [
            {
              type: "text",
              text: formatFullStatusSummary(fullStatus),
            },
          ],
          structuredContent: {
            ok: true,
            ...fullStatus,
            fullStatus,
          },
        };
      }

      case "apply_localization": {
        const dryRun = Boolean(args.dryRun);
        const force = Boolean(args.force);
        let actionResult;
        try {
          actionResult = await applyLocalization({
            installDir,
            dataDir: callDataDir,
            dryRun,
            force,
          });
        } catch (error) {
          const code = error && typeof error === "object" && error.code ? String(error.code) : "";
          if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
            actionResult = {
              ok: false,
              code: "FILE_LOCKED",
              message: error instanceof Error ? error.message : String(error),
            };
          } else {
            throw error;
          }
        }

        const fullStatus = await getFullStatus({ installDir, dataDir: callDataDir });
        // 业务性失败（尤其是 FILE_LOCKED / FUSE_LOCKED）不设置 MCP 协议级 isError，
        // 以确保宿主将 structuredContent 完整透传给前端控制面板渲染引导横幅。
        return {
          content: [
            {
              type: "text",
              text: formatPatchActionSummary("汉化安装", actionResult, fullStatus),
            },
          ],
          structuredContent: {
            ...actionResult,
            ...fullStatus,
            fullStatus,
          },
        };
      }

      case "restore_localization": {
        const keepBackup = Boolean(args.keepBackup);
        let actionResult;
        try {
          actionResult = await restoreLocalization({
            installDir,
            dataDir: callDataDir,
            keepBackup,
          });
        } catch (error) {
          const code = error && typeof error === "object" && error.code ? String(error.code) : "";
          if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
            actionResult = {
              ok: false,
              code: "FILE_LOCKED",
              message: error instanceof Error ? error.message : String(error),
            };
          } else {
            throw error;
          }
        }

        const fullStatus = await getFullStatus({ installDir, dataDir: callDataDir });
        return {
          content: [
            {
              type: "text",
              text: formatPatchActionSummary("原版还原", actionResult, fullStatus),
            },
          ],
          structuredContent: {
            ...actionResult,
            ...fullStatus,
            fullStatus,
          },
        };
      }

      case "verify_localization": {
        const verifyResult = await verifyLocalization({
          installDir,
          dataDir: callDataDir,
        });
        const fullStatus = await getFullStatus({ installDir, dataDir: callDataDir });

        return {
          content: [
            {
              type: "text",
              text: formatVerifySummary(verifyResult),
            },
          ],
          structuredContent: {
            ...verifyResult,
            fullStatus,
          },
        };
      }

      case "search_dictionary": {
        const userConfig = loadUserConfig(callDataDir);
        const query = typeof args.query === "string" ? args.query : "";
        const moduleId = typeof args.moduleId === "string" ? args.moduleId : "";
        const limit = args.limit !== undefined ? Number(args.limit) : 50;
        if (args.limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) {
          throw new TypeError("参数 limit 必须为正整数");
        }

        const searchResult = searchDictionary({
          query,
          moduleId,
          limit,
          customOverrides: userConfig.customOverrides,
        });

        return {
          content: [
            {
              type: "text",
              text: formatSearchSummary(searchResult),
            },
          ],
          structuredContent: {
            ok: true,
            ...searchResult,
          },
        };
      }

      case "update_user_config": {
        const { patch, updatedFields } = buildConfigPatchFromArgs(args, callDataDir);
        const updatedConfig =
          Object.keys(patch).length > 0
            ? saveUserConfig(patch, callDataDir)
            : loadUserConfig(callDataDir);

        if (typeof args.autoPatchEnabled === "boolean") {
          if (args.autoPatchEnabled) {
            enableAutoPatchTask({ dataDir: callDataDir });
          } else {
            disableAutoPatchTask({ dataDir: callDataDir });
          }
          updatedFields.push(`autoPatchEnabled=${args.autoPatchEnabled}`);
        }

        const fullStatus = await getFullStatus({
          installDir: updatedConfig.installDir,
          dataDir: callDataDir,
        });
        fullStatus.autoPatchStatus = getAutoPatchTaskStatus({ dataDir: callDataDir });

        const message =
          updatedFields.length > 0 ? "配置已更新" : "未提供变更字段，已返回当前配置";
        const summaryLines = [
          `[${message}]${updatedFields.length > 0 ? ` 变更项：${updatedFields.join("，")}` : ""}`,
          `- 当前自定义词条数: ${Object.keys(updatedConfig.customOverrides || {}).length} 条`,
          `- 提示: 若桌面客户端已安装中文补丁，可在客户端窗口按 Ctrl+R / Cmd+R 刷新界面立即同步配置（原生菜单项将在下次打开或重启后生效）。`,
        ];

        return {
          content: [
            {
              type: "text",
              text: summaryLines.join("\n"),
            },
          ],
          structuredContent: {
            ok: true,
            message,
            ...fullStatus,
            fullStatus,
          },
        };
      }

      default:
        throw new Error(`未实现的工具: ${toolName}`);
    }
  }

  /**
   * 外部公开的 MCP JSON-RPC 2.0 单条消息分发入口。
   * 对通知消息（无合法请求 id）返回 null；对请求消息返回标准 JSON-RPC 响应对象。
   *
   * @param {unknown} rawMessage 已解析的 JSON-RPC 消息对象
   * @returns {Promise<object | null>} JSON-RPC 响应对象；通知返回 null
   */
  async function handleMessage(rawMessage) {
    if (!isPlainObject(rawMessage)) {
      return makeJsonRpcError(null, -32600, "Invalid Request: 消息体必须为 JSON 对象");
    }

    const hasValidId =
      Object.prototype.hasOwnProperty.call(rawMessage, "id") &&
      (typeof rawMessage.id === "string" || typeof rawMessage.id === "number");

    if (
      (rawMessage.jsonrpc !== undefined && rawMessage.jsonrpc !== "2.0") ||
      typeof rawMessage.method !== "string" ||
      !rawMessage.method.trim()
    ) {
      return makeJsonRpcError(
        hasValidId ? rawMessage.id : null,
        -32600,
        "Invalid Request: 缺少合法的 jsonrpc 或 method 字段"
      );
    }

    const method = rawMessage.method;
    const params = rawMessage.params;

    // 通知消息（含 notifications/initialized、notifications/cancelled 等）不回包
    if (!hasValidId || method.startsWith("notifications/")) {
      return null;
    }

    const id = rawMessage.id;

    try {
      switch (method) {
        case "initialize": {
          const reqProtocol =
            isPlainObject(params) &&
            typeof params.protocolVersion === "string" &&
            params.protocolVersion.trim()
              ? params.protocolVersion.trim()
              : DEFAULT_PROTOCOL_VERSION;

          return makeJsonRpcResult(id, {
            protocolVersion: reqProtocol,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: {
              name: SERVER_NAME,
              version: SERVER_VERSION,
            },
          });
        }

        case "ping":
          return makeJsonRpcResult(id, {});

        case "resources/list":
          return makeJsonRpcResult(id, {
            resources: [UI_RESOURCE_DEFINITION],
          });

        case "resources/templates/list":
          return makeJsonRpcResult(id, {
            resourceTemplates: [],
          });

        case "resources/read": {
          if (!isPlainObject(params) || typeof params.uri !== "string" || !params.uri.trim()) {
            return makeJsonRpcError(id, -32602, "Invalid params: 缺少有效的资源 params.uri");
          }
          const requestedUri = params.uri.trim();
          if (requestedUri !== UI_RESOURCE_URI) {
            return makeJsonRpcError(id, -32002, `未找到指定资源: ${requestedUri}`, {
              uri: requestedUri,
            });
          }
          return makeJsonRpcResult(id, readResourceByUri(requestedUri));
        }

        case "tools/list":
          return makeJsonRpcResult(id, {
            tools: TOOLS_DEFINITIONS,
          });

        case "tools/call": {
          if (!isPlainObject(params) || typeof params.name !== "string" || !params.name.trim()) {
            return makeJsonRpcError(id, -32602, "Invalid params: 缺少有效的工具名称 params.name");
          }
          if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
            return makeJsonRpcError(id, -32602, "Invalid params: params.arguments 必须为对象");
          }
          const toolName = params.name.trim();
          if (!TOOL_NAME_SET.has(toolName)) {
            return makeJsonRpcError(id, -32602, `Invalid params: 未知工具 "${toolName}"`);
          }

          try {
            const toolResult = await executeTool(toolName, params.arguments || {});
            return makeJsonRpcResult(id, toolResult);
          } catch (toolError) {
            const errMsg = toolError instanceof Error ? toolError.message : String(toolError);
            return makeJsonRpcResult(id, makeToolErrorResult(`执行工具 ${toolName} 失败：${errMsg}`));
          }
        }

        default:
          return makeJsonRpcError(id, -32601, `Method not found: ${method}`);
      }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      logStderr(`处理请求 ${method} 异常: ${errMsg}`);
      return makeJsonRpcError(id, -32603, `Internal error: ${errMsg}`);
    }
  }

  handleMessage.handleMessage = handleMessage;
  handleMessage.handleRequest = handleMessage;
  handleMessage.dataDir = defaultDataDir;
  handleMessage.listTools = () => ({ tools: TOOLS_DEFINITIONS });
  handleMessage.listResources = () => ({ resources: [UI_RESOURCE_DEFINITION] });
  handleMessage.readResource = readResourceByUri;
  handleMessage.callTool = (name, args = {}) => executeTool(name, args || {});

  return handleMessage;
}

// ---- Stdio 传输帧解析与主循环 ----//

/**
 * 跳过缓冲区前导空白换行及 UTF-8 BOM，定位有效消息起始偏移。
 * @param {Buffer} buf 输入缓冲区
 * @returns {number} 首个有效字节索引；全为空白时返回 buf.length
 */
function findFrameStartOffset(buf) {
  let offset = 0;
  if (
    buf.length >= 3 &&
    buf[0] === 0xef &&
    buf[1] === 0xbb &&
    buf[2] === 0xbf
  ) {
    offset = 3;
  }
  while (offset < buf.length) {
    const byte = buf[offset];
    if (byte === 0x0a || byte === 0x0d || byte === 0x20 || byte === 0x09) {
      offset += 1;
      continue;
    }
    break;
  }
  return offset;
}

/**
 * 判断缓冲区头部是否符合 LSP 风格 HTTP 头特征（如 Content-Length / Content-Type）。
 * @param {Buffer} buf 已跳过前导空白的缓冲区
 * @returns {"header" | "incomplete-prefix" | "line"} 帧格式判定结果
 */
function classifyIncomingFrame(buf) {
  if (buf.length === 0) {
    return "line";
  }
  // 以 JSON 对象或数组开头时可直接走快速行分隔解析
  if (buf[0] === 0x7b || buf[0] === 0x5b) {
    return "line";
  }

  const headSample = buf.subarray(0, Math.min(buf.length, 32)).toString("ascii").toLowerCase();
  if (headSample.startsWith("content-length:") || headSample.startsWith("content-type:")) {
    return "header";
  }
  if (
    !headSample.includes("\n") &&
    ("content-length:".startsWith(headSample) || "content-type:".startsWith(headSample))
  ) {
    return "incomplete-prefix";
  }
  return "line";
}

/**
 * 查找头部与正文之间的空行分隔符（优先匹配 \r\n\r\n，兼容 \n\n）。
 * @param {Buffer} buf 输入缓冲区
 * @returns {{ index: number, sepLength: number } | null} 分隔符位置或 null
 */
function findHeaderEnd(buf) {
  const crlfIdx = buf.indexOf("\r\n\r\n");
  const lfIdx = buf.indexOf("\n\n");

  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx <= lfIdx)) {
    return { index: crlfIdx, sepLength: 4 };
  }
  if (lfIdx !== -1) {
    return { index: lfIdx, sepLength: 2 };
  }
  return null;
}

/**
 * 从命令行参数提取 --data-dir（支持等号连接与空格分隔两种形式）。
 * @param {string[]} [argv=[]] 命令行参数数组
 * @returns {string} 提取到的数据目录文本（未指定时为空字符串）
 */
function parseCliDataDir(argv = []) {
  let dataDir = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== "string") {
      continue;
    }
    if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
    } else if (arg.startsWith("--data_dir=")) {
      dataDir = arg.slice("--data_dir=".length);
    } else if ((arg === "--data-dir" || arg === "--data_dir") && i + 1 < argv.length) {
      dataDir = argv[i + 1];
      i += 1;
    }
  }
  return dataDir;
}

/**
 * 向 stdout 写出单条符合 MCP Stdio 规范的换行分隔 JSON-RPC 消息。
 * @param {object} payload JSON-RPC 响应对象
 */
function writeStdioMessage(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

/**
 * 启动 Stdio 字节流监听循环，自适应解码行分隔 JSON 与 Content-Length 帧并调度响应。
 * @param {ReturnType<typeof createMcpServerHandler>} handleMessage MCP 消息处理器
 */
function startStdioLoop(handleMessage) {
  let buffer = Buffer.alloc(0);
  const inFlight = new Set();
  let stdinEnded = false;

  /**
   * 解码单条文本 JSON 载荷并异步交由 MCP 处理器响应。
   * @param {string} jsonText JSON 字符串
   */
  function dispatchJsonText(jsonText) {
    const cleanText = jsonText.replace(/^\uFEFF/, "").trim();
    if (!cleanText) {
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(cleanText);
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      logStderr(`JSON 解析失败: ${errMsg}`);
      writeStdioMessage(makeJsonRpcError(null, -32700, `Parse error: ${errMsg}`));
      return;
    }

    const messages = Array.isArray(parsed) ? parsed : [parsed];
    if (Array.isArray(parsed) && parsed.length === 0) {
      writeStdioMessage(makeJsonRpcError(null, -32600, "Invalid Request: 空批量请求"));
      return;
    }

    for (const msg of messages) {
      const task = Promise.resolve()
        .then(() => handleMessage(msg))
        .then((response) => {
          if (response !== null && response !== undefined) {
            writeStdioMessage(response);
          }
        })
        .catch((error) => {
          const errMsg = error instanceof Error ? error.message : String(error);
          logStderr(`未预期分发异常: ${errMsg}`);
          const reqId =
            isPlainObject(msg) && (typeof msg.id === "string" || typeof msg.id === "number")
              ? msg.id
              : null;
          if (reqId !== null) {
            writeStdioMessage(makeJsonRpcError(reqId, -32603, `Internal error: ${errMsg}`));
          }
        })
        .finally(() => {
          inFlight.delete(task);
        });
      inFlight.add(task);
    }
  }

  /**
   * 尝试从缓冲区中尽可能多地消费完整帧。
   */
  function drainBuffer() {
    while (buffer.length > 0) {
      const startOffset = findFrameStartOffset(buffer);
      if (startOffset >= buffer.length) {
        buffer = Buffer.alloc(0);
        break;
      }
      if (startOffset > 0) {
        buffer = buffer.subarray(startOffset);
      }

      const mode = classifyIncomingFrame(buffer);
      if (mode === "incomplete-prefix") {
        break;
      }

      if (mode === "header") {
        const headerEnd = findHeaderEnd(buffer);
        if (!headerEnd) {
          break;
        }
        const headerText = buffer.subarray(0, headerEnd.index).toString("ascii");
        const lenMatch = /^Content-Length:\s*(\d+)\s*$/im.exec(headerText);
        if (!lenMatch) {
          logStderr(`收到缺少 Content-Length 的帧头: ${headerText}`);
          buffer = buffer.subarray(headerEnd.index + headerEnd.sepLength);
          writeStdioMessage(makeJsonRpcError(null, -32700, "Parse error: 缺少 Content-Length 头"));
          continue;
        }

        const contentLength = Number.parseInt(lenMatch[1], 10);
        const bodyStart = headerEnd.index + headerEnd.sepLength;
        if (buffer.length < bodyStart + contentLength) {
          break;
        }

        const bodyText = buffer.subarray(bodyStart, bodyStart + contentLength).toString("utf8");
        buffer = buffer.subarray(bodyStart + contentLength);
        dispatchJsonText(bodyText);
        continue;
      }

      const newlineIdx = buffer.indexOf(0x0a);
      if (newlineIdx === -1) {
        break;
      }

      const lineText = buffer.subarray(0, newlineIdx).toString("utf8").replace(/\r$/, "");
      buffer = buffer.subarray(newlineIdx + 1);
      dispatchJsonText(lineText);
    }
  }

  process.stdin.on("data", (chunk) => {
    const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    buffer = buffer.length === 0 ? chunkBuf : Buffer.concat([buffer, chunkBuf]);
    drainBuffer();
  });

  process.stdin.on("end", () => {
    if (stdinEnded) {
      return;
    }
    stdinEnded = true;

    // 流结束时若仍残留单行 JSON 文本（末尾无换行符），尝试收尾处理
    if (buffer.length > 0) {
      const startOffset = findFrameStartOffset(buffer);
      if (startOffset < buffer.length) {
        const tailBuf = buffer.subarray(startOffset);
        if (classifyIncomingFrame(tailBuf) === "line") {
          dispatchJsonText(tailBuf.toString("utf8"));
        }
      }
      buffer = Buffer.alloc(0);
    }

    if (inFlight.size > 0) {
      Promise.allSettled(Array.from(inFlight)).catch(() => {});
    }
  });

  process.stdin.on("error", (error) => {
    const errMsg = error instanceof Error ? error.message : String(error);
    logStderr(`标准输入流读取异常: ${errMsg}`);
  });

  process.stdin.resume();
}

/**
 * 判断当前模块是否作为 CLI 主入口直接执行（兼容 Windows 盘符大小写与符号链接）。
 * @returns {boolean} 是否直接运行
 */
function isDirectCliEntry() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    const currentFile = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryFile = fs.realpathSync(path.resolve(process.argv[1]));
    return process.platform === "win32"
      ? currentFile.toLowerCase() === entryFile.toLowerCase()
      : currentFile === entryFile;
  } catch {
    const currentFile = path.resolve(fileURLToPath(import.meta.url));
    const entryFile = path.resolve(process.argv[1]);
    return process.platform === "win32"
      ? currentFile.toLowerCase() === entryFile.toLowerCase()
      : currentFile === entryFile;
  }
}

if (isDirectCliEntry()) {
  try {
    const cliDataDir = parseCliDataDir(process.argv.slice(2));
    const handler = createMcpServerHandler({ dataDir: cliDataDir });
    startStdioLoop(handler);
    // 异步检测是否因官方客户端更新导致汉化失效；若失效则在冷却期外弹窗询问一键恢复（不阻塞 stdio）
    setTimeout(() => {
      void triggerUpdateRecoveryPromptIfNeeded({ dataDir: cliDataDir }).catch(() => {});
    }, 3000);
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    logStderr(`启动 MCP 服务失败: ${errMsg}`);
    process.exit(1);
  }
}
