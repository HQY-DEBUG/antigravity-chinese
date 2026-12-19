#!/usr/bin/env node
/**
 * Antigravity 2.0 简体中文汉化套件命令行工具（agy-zh）。
 *
 * 提供客户端状态诊断、安全备份与中文注入、一键无损还原、ASAR 完整性自检、
 * 词库统计与检索、自定义词条覆盖管理及模块开关控制能力。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  VALID_MODULE_IDS,
  loadUserConfig,
  setCustomOverride,
  removeCustomOverride,
  setModuleEnabled,
  resolveDataDir,
} from "../src/core/user-config.mjs";
import { getDictionaryStats, searchDictionary } from "../src/dictionaries/index.mjs";

const FORBIDDEN_PATH_PATTERN = /sl2/i;

const COMMAND_ALIASES = Object.freeze({
  status: "status",
  install: "install",
  apply: "install",
  restore: "restore",
  uninstall: "restore",
  reset: "restore",
  verify: "verify",
  check: "verify",
  stats: "stats",
  search: "search",
  override: "override",
  module: "module",
  help: "help",
});

const MODULE_LABELS = Object.freeze({
  sidebar: "侧边栏与主导航",
  chat: "对话面板与画布",
  settings: "设置与偏好项",
  permissions: "权限、策略与沙盒",
  models: "模型与智能体",
  customizations: "插件与自定义扩展",
  electron: "原生菜单与托盘",
  patterns: "动态正则规则",
});

// ---- 通用显示与错误处理辅助函数 ----//

/**
 * 校验路径参数未命中受限目录关键字（*SL2*）。
 * @param {string} targetPath 待校验路径
 * @param {string} flagName 选项名称
 */
function assertAllowedPathInput(targetPath, flagName) {
  if (typeof targetPath === "string" && FORBIDDEN_PATH_PATTERN.test(targetPath)) {
    throw new Error(`选项 ${flagName} 包含受限路径关键字，已被安全策略拦截`);
  }
}

/**
 * 格式化字节大小为易读文本。
 * @param {number} bytes 字节数
 * @returns {string} 格式化后的体积文本
 */
function formatByteSize(bytes) {
  const numeric = Number(bytes);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return "0 B";
  }
  const units = ["B", "KB", "MB", "GB"];
  let value = numeric;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const digits = unitIndex === 0 ? 0 : 2;
  return `${value.toFixed(digits)} ${units[unitIndex]}`;
}

/**
 * 估算文本在等宽终端中的显示宽度（中文及全角字符按 2 列计算）。
 * @param {string} text 待计算文本
 * @returns {number} 估算显示宽度
 */
function getDisplayWidth(text) {
  let width = 0;
  for (const ch of String(text)) {
    const code = ch.codePointAt(0) || 0;
    const isWide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x20000 && code <= 0x2fffd);
    width += isWide ? 2 : 1;
  }
  return width;
}

/**
 * 按终端显示宽度在右侧补齐空格，使中英文混排表格对齐。
 * @param {string} text 原始文本
 * @param {number} targetWidth 目标显示宽度
 * @returns {string} 补齐后的文本
 */
function padDisplayRight(text, targetWidth) {
  const str = String(text);
  const diff = targetWidth - getDisplayWidth(str);
  return diff > 0 ? `${str}${" ".repeat(diff)}` : str;
}

/**
 * 识别常见文件占用或权限错误并生成友好排障提示。
 * @param {unknown} error 捕获到的异常对象或错误消息
 * @returns {{ message: string, hint: string }} 整理后的错误说明与操作建议
 */
function formatFriendlyError(error) {
  const rawMessage = error instanceof Error ? error.message : String(error || "未知错误");
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  const combined = `${code} ${rawMessage}`.toLowerCase();

  let hint = "";
  if (
    code === "EBUSY" ||
    code === "ETXTBSY" ||
    combined.includes("ebusy") ||
    combined.includes("resource busy") ||
    combined.includes("being used by another process") ||
    combined.includes("文件被占用") ||
    combined.includes("正在使用")
  ) {
    hint = "请先完全退出正在运行的 Antigravity 桌面客户端（包括系统托盘进程），再重新执行此命令。";
  } else if (
    code === "EPERM" ||
    code === "EACCES" ||
    combined.includes("eperm") ||
    combined.includes("eacces") ||
    combined.includes("permission denied")
  ) {
    hint =
      "请确认已完全关闭 Antigravity 客户端且当前终端对安装目录具有写入权限（必要时请以管理员身份运行）。";
  } else if (
    combined.includes("integrity") ||
    combined.includes("fuse") ||
    combined.includes("熔断")
  ) {
    hint =
      "检测到客户端可能启用了 Electron Fuses ASAR 完整性校验；如需强行测试注入请谨慎使用 --force，或参考说明处理完整性校验。";
  }

  return {
    message: rawMessage,
    hint,
  };
}

/**
 * 统一输出 JSON 载荷。
 * @param {unknown} payload 待输出数据
 */
function printJson(payload) {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

/**
 * 统一输出失败信息（自动适配 JSON 与文本模式）。
 * @param {boolean} asJson 是否以 JSON 输出
 * @param {string} message 错误描述
 * @param {string} [hint=""] 补充排障建议
 * @param {unknown} [details] 附加结构化详情
 */
function printFailure(asJson, message, hint = "", details = undefined) {
  if (asJson) {
    const payload = {
      ok: false,
      error: message,
    };
    if (hint) {
      payload.hint = hint;
    }
    if (details !== undefined) {
      payload.details = details;
    }
    printJson(payload);
    return;
  }

  console.error(`[错误] ${message}`);
  if (hint) {
    console.error(`[建议] ${hint}`);
  }
}

/**
 * 按需动态加载补丁编排模块（../src/core/patcher.mjs），
 * 确保 help、stats、search、override、module 等纯词库/配置命令无需提前依赖补丁模块即可运行。
 * @returns {Promise<{
 *   getFullStatus: Function,
 *   applyLocalization: Function,
 *   restoreLocalization: Function,
 *   verifyLocalization: Function
 * }>}
 */
async function loadPatcherModule() {
  return import("../src/core/patcher.mjs");
}

// ---- 命令行参数解析器 ----//

/**
 * 解析命令行参数数组为结构化命令与选项对象。
 * 支持长短选项、等号赋值（--key=value）以及 `--` 选项结束标记。
 *
 * @param {string[]} [argv=[]] 命令行参数数组（不含 node 与脚本路径）
 * @returns {{
 *   command: string,
 *   rawCommand: string,
 *   args: string[],
 *   positionals: string[],
 *   installDir: string,
 *   dataDir: string,
 *   moduleId: string,
 *   limit: number | undefined,
 *   dryRun: boolean,
 *   force: boolean,
 *   keepBackup: boolean,
 *   json: boolean,
 *   help: boolean,
 *   errors: string[]
 * }}
 */
export function parseCliArgs(argv = []) {
  const tokens = Array.isArray(argv) ? argv.map((item) => String(item)) : [];
  const positionals = [];
  const errors = [];

  let installDir = "";
  let dataDir = "";
  let moduleId = "";
  let limit = undefined;
  let dryRun = false;
  let force = false;
  let keepBackup = false;
  let json = false;
  let help = false;
  let stopParsingFlags = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];

    if (stopParsingFlags) {
      positionals.push(token);
      continue;
    }

    if (token === "--") {
      stopParsingFlags = true;
      continue;
    }

    if (token === "-h" || token === "--help") {
      help = true;
      continue;
    }

    if (token === "--dry-run") {
      dryRun = true;
      continue;
    }

    if (token === "--force") {
      force = true;
      continue;
    }

    if (token === "--keep-backup") {
      keepBackup = true;
      continue;
    }

    if (token === "--json") {
      json = true;
      continue;
    }

    // 处理带值选项（支持 `--flag value` 与 `--flag=value`）
    let flagName = token;
    let inlineValue = null;
    const eqIndex = token.indexOf("=");
    if (token.startsWith("-") && eqIndex !== -1) {
      flagName = token.slice(0, eqIndex);
      inlineValue = token.slice(eqIndex + 1);
    }

    const consumeValue = (optLabel) => {
      if (inlineValue !== null) {
        return inlineValue;
      }
      if (i + 1 >= tokens.length) {
        errors.push(`选项 ${optLabel} 缺少参数值`);
        return null;
      }
      i += 1;
      return tokens[i];
    };

    if (flagName === "--install-dir" || flagName === "-d") {
      const value = consumeValue(flagName);
      if (value !== null) {
        installDir = value;
      }
      continue;
    }

    if (flagName === "--data-dir") {
      const value = consumeValue(flagName);
      if (value !== null) {
        dataDir = value;
      }
      continue;
    }

    if (flagName === "--module" || flagName === "-m") {
      const value = consumeValue(flagName);
      if (value !== null) {
        moduleId = value;
      }
      continue;
    }

    if (flagName === "--limit" || flagName === "-n") {
      const rawValue = consumeValue(flagName);
      if (rawValue !== null) {
        const parsed = Number(rawValue);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          errors.push(`选项 ${flagName} 的值必须为正整数，当前为 "${rawValue}"`);
        } else {
          limit = parsed;
        }
      }
      continue;
    }

    if (token.startsWith("-") && token !== "-") {
      errors.push(`未知选项: ${token}`);
      continue;
    }

    positionals.push(token);
  }

  const rawCommand = positionals.length > 0 ? positionals[0] : "";
  const normalizedKey = rawCommand.toLowerCase();
  let command = "status";

  if (rawCommand) {
    command = COMMAND_ALIASES[normalizedKey] || normalizedKey;
  } else if (help) {
    command = "help";
  }

  const args = rawCommand ? positionals.slice(1) : [];

  return {
    command,
    rawCommand,
    args,
    positionals,
    installDir,
    dataDir,
    moduleId,
    limit,
    dryRun,
    force,
    keepBackup,
    json,
    help,
    errors,
  };
}

// ---- 帮助文档与各子命令实现 ----//

/**
 * 生成清晰的中文 CLI 帮助文本。
 * @returns {string} 帮助说明字符串
 */
export function formatHelpText() {
  return [
    "Antigravity 2.0 简体中文汉化套件 CLI（agy-zh）",
    "",
    "用法：",
    "  agy-zh [命令] [参数] [选项]",
    "",
    "命令列表（默认执行 status）：",
    "  status                           查看客户端路径、版本、汉化状态、备份与词库概览",
    "  install                          安全备份原版 app.asar 并注入简体中文汉化（别名: apply）",
    "  restore                          从备份或标记清理一键无损还原英文原版（别名: uninstall, reset）",
    "  verify                           对 app.asar 进行完整性、语法与注入标记自检（别名: check）",
    "  stats                            按模块统计并展示内置词条数与动态规则总数",
    "  search <关键词>                  检索词库中的英文原文、中文译文与所属模块",
    "  override set <原文> <译文>       新增或更新用户自定义词条覆盖",
    "  override remove <原文>           移除指定的用户自定义词条覆盖",
    "  override list                    列出当前所有用户自定义词条覆盖",
    "  module enable <模块ID>           启用指定汉化模块",
    "  module disable <模块ID>          禁用指定汉化模块",
    "  module list                      查看各汉化模块当前启用状态",
    "  help                             显示本帮助说明",
    "",
    "全局选项：",
    "  -d, --install-dir <路径>         显式指定 Antigravity 客户端根目录、resources 或 app.asar 路径",
    "      --data-dir <路径>            指定配置与状态数据目录（默认 ~/.gemini/antigravity-chinese）",
    "  -m, --module <模块ID>            限定检索模块（如 sidebar, chat, settings, custom）",
    "  -n, --limit <数量>               限制 search 返回的最大条数（默认 50，最大 200）",
    "      --dry-run                    预演 install 流程，不实际修改磁盘文件",
    "      --force                      强制重新备份或覆盖安装",
    "      --keep-backup                执行 restore 还原后保留 app.asar.bak 备份文件",
    "      --json                       以格式化 JSON 输出结果，便于脚本集成",
    "  -h, --help                       显示帮助信息",
    "",
    `可用模块 ID：${VALID_MODULE_IDS.join(", ")}`,
    "",
    "常用示例：",
    "  agy-zh                           查看当前客户端汉化与备份状态",
    "  agy-zh install --dry-run         预演汉化注入流程而不改动文件",
    "  agy-zh install                   安装简体中文汉化（自动创建 app.asar.bak 备份）",
    "  agy-zh verify                    自检 app.asar 完整性与注入状态",
    "  agy-zh restore                   一键无损还原为原版界面",
    "  agy-zh stats                     查看各模块词条数量统计",
    '  agy-zh search "Settings" -n 10   搜索包含 Settings 的词条（最多 10 条）',
    '  agy-zh override set "New Chat" "发起新对话"',
    "  agy-zh module disable models     禁用 models 模块翻译",
  ].join("\n");
}

/**
 * 从 getFullStatus 返回值中兼容抽取诊断字段，适配扁平或嵌套返回结构。
 * @param {Record<string, any>} rawStatus getFullStatus 原始返回对象
 * @param {string} dataDir 数据目录
 * @returns {Record<string, any>} 归一化后的状态视图数据
 */
function normalizeStatusView(rawStatus, dataDir) {
  const status = rawStatus && typeof rawStatus === "object" ? rawStatus : {};
  const installation =
    (status.detection && typeof status.detection === "object" && status.detection) ||
    (status.installation && typeof status.installation === "object" && status.installation) ||
    status;
  const userConfig =
    (status.userConfig && typeof status.userConfig === "object" && status.userConfig) ||
    (status.config && typeof status.config === "object" && status.config) ||
    loadUserConfig(dataDir);
  const patchState =
    status.patchState && typeof status.patchState === "object" ? status.patchState : null;
  const dictStats =
    (status.dictionaryStats &&
      typeof status.dictionaryStats === "object" &&
      status.dictionaryStats) ||
    (status.dictionary && typeof status.dictionary === "object" && status.dictionary) ||
    getDictionaryStats();

  const enabledModules = userConfig.enabledModules || {};
  const totalModuleCount = VALID_MODULE_IDS.length;
  const activeModuleCount = VALID_MODULE_IDS.filter((id) => enabledModules[id] !== false).length;
  const customOverrideCount = Object.keys(userConfig.customOverrides || {}).length;

  const found = Boolean(installation.found ?? status.found ?? installation.installDir);
  const fuses =
    installation.fuses && typeof installation.fuses === "object"
      ? installation.fuses
      : { found: false, asarIntegrityEnabled: false, onlyLoadAppFromAsar: false };

  return {
    found,
    reason: installation.reason || status.reason || "",
    searchedDirs: installation.searchedDirs || status.searchedDirs || [],
    installDir: installation.installDir || "",
    asarPath: installation.asarPath || "",
    appVersion: installation.appVersion || patchState?.appVersion || "",
    electronVersion: installation.electronVersion || "",
    isPatched: Boolean(installation.isPatched ?? status.isPatched),
    mainPatched: Boolean(installation.mainPatched),
    preloadPatched: Boolean(installation.preloadPatched),
    hookFilePresent: Boolean(installation.hookFilePresent),
    hasBackup: Boolean(installation.hasBackup ?? status.hasBackup),
    backupAsarPath: installation.backupAsarPath || "",
    backupSize: Number(installation.backupSize || 0),
    asarSize: Number(installation.asarSize || 0),
    hasZhCnPak: Boolean(installation.hasZhCnPak),
    fuses,
    patchState,
    activeModuleCount,
    totalModuleCount,
    customOverrideCount,
    totalUniqueEntries: Number(dictStats.totalUniqueEntries || 0),
    patternCount: Number(dictStats.patternCount || 0),
    resolvedDataDir: resolveDataDir(dataDir),
  };
}

/**
 * 执行 status 子命令。
 * @param {ReturnType<typeof parseCliArgs>} parsed 解析后的命令行参数
 * @returns {Promise<number>} 退出码
 */
async function handleStatusCommand(parsed) {
  const { getFullStatus } = await loadPatcherModule();
  const rawStatus = await getFullStatus({
    installDir: parsed.installDir,
    dataDir: parsed.dataDir,
  });

  if (parsed.json) {
    printJson({
      ok: true,
      command: "status",
      status: rawStatus,
    });
    return 0;
  }

  const view = normalizeStatusView(rawStatus, parsed.dataDir);
  const lines = ["=== Antigravity 2.0 简体中文汉化状态概览 ===", ""];

  if (view.found) {
    lines.push(`客户端路径     : ${view.installDir}`);
    if (view.asarPath) {
      const sizeText = view.asarSize > 0 ? ` (${formatByteSize(view.asarSize)})` : "";
      lines.push(`核心归档       : ${view.asarPath}${sizeText}`);
    }
    lines.push(
      `客户端版本     : ${view.appVersion || "未知"}${
        view.electronVersion ? ` (Electron ${view.electronVersion})` : ""
      }`
    );

    let patchLabel = "未汉化（原版）";
    if (view.isPatched) {
      patchLabel = "已汉化（主进程 + 预加载脚本 + Hook 就绪）";
    } else if (view.mainPatched || view.preloadPatched || view.hookFilePresent) {
      patchLabel = "部分注入（建议执行 verify 检查或使用 install --force 修复）";
    }
    lines.push(`汉化状态       : ${patchLabel}`);
    lines.push(
      `注入详情       : main.js=${view.mainPatched ? "已注入" : "未注入"} | preload.js=${
        view.preloadPatched ? "已注入" : "未注入"
      } | main-hook.js=${view.hookFilePresent ? "存在" : "缺失"}`
    );

    const backupLabel = view.hasBackup
      ? `已备份 (${formatByteSize(view.backupSize)}) -> ${view.backupAsarPath}`
      : "无备份文件（首次执行 install 时将自动创建）";
    lines.push(`备份状态       : ${backupLabel}`);
    lines.push(`原生语言包     : ${view.hasZhCnPak ? "存在 zh-CN.pak" : "未检测到 zh-CN.pak"}`);

    let fusesLabel = "未检测到 Fuses 哨兵标记";
    if (view.fuses.found) {
      const integrity = view.fuses.asarIntegrityEnabled ? "开启" : "关闭";
      const onlyAsar = view.fuses.onlyLoadAppFromAsar ? "开启" : "关闭";
      fusesLabel = `ASAR 完整性校验=${integrity} | 仅从 ASAR 加载=${onlyAsar}`;
    }
    lines.push(`Electron Fuses : ${fusesLabel}`);
  } else {
    lines.push("客户端路径     : 未检测到 Antigravity 安装目录");
    if (view.reason) {
      lines.push(`检测说明       : ${view.reason}`);
    }
    if (view.searchedDirs.length > 0) {
      lines.push(`已探测路径     : ${view.searchedDirs.join(", ")}`);
    }
    lines.push("提示           : 可通过 --install-dir <路径> 手动指定客户端目录。");
  }

  lines.push("");
  lines.push(`激活模块数     : ${view.activeModuleCount} / ${view.totalModuleCount}`);
  lines.push(
    `词库统计       : 内置去重词条 ${view.totalUniqueEntries} 条 | 动态正则规则 ${view.patternCount} 条 | 自定义覆盖 ${view.customOverrideCount} 条`
  );
  lines.push(`配置数据目录   : ${view.resolvedDataDir}`);

  if (view.patchState && view.patchState.patchedAt) {
    lines.push(`最近注入时间   : ${view.patchState.patchedAt}`);
  }
  if (view.patchState && view.found && !view.isPatched) {
    const prevVer = view.patchState.appVersion || "旧版";
    const curVer = view.appVersion || "新版";
    lines.push(
      `版本更新提示   : 检测到客户端已由 ${prevVer} 更新至 ${curVer}，原补丁已被官方覆盖失效，请运行 agy-zh install 或 agy-zh sync 重新注入`
    );
  }

  console.log(lines.join("\n"));
  return 0;
}

/**
 * 执行 install 子命令（别名 apply）。
 * @param {ReturnType<typeof parseCliArgs>} parsed 解析后的命令行参数
 * @returns {Promise<number>} 退出码
 */
async function handleInstallCommand(parsed) {
  const { applyLocalization } = await loadPatcherModule();
  const result = await applyLocalization({
    installDir: parsed.installDir,
    dataDir: parsed.dataDir,
    dryRun: parsed.dryRun,
    force: parsed.force,
  });

  const isFailed =
    !result || result.ok === false || result.success === false || Boolean(result.error);

  if (isFailed) {
    const errText = result?.error || result?.reason || result?.message || "汉化注入失败";
    const friendly = formatFriendlyError(errText);
    printFailure(parsed.json, friendly.message, friendly.hint, result);
    return 1;
  }

  if (parsed.json) {
    printJson({
      ok: true,
      command: "install",
      ...result,
    });
    return 0;
  }

  const modeTitle = parsed.dryRun || result.dryRun ? "[预演完成 / Dry-Run]" : "[汉化完成]";
  console.log(`${modeTitle} ${result.message || "已完成简体中文补丁处理。"}`);

  if (result.installDir) {
    console.log(`  客户端目录   : ${result.installDir}`);
  }
  if (result.appVersion) {
    console.log(`  客户端版本   : ${result.appVersion}`);
  }
  if (result.backupAsarPath) {
    console.log(`  备份文件     : ${result.backupAsarPath}`);
  }
  if (result.asarPath) {
    console.log(`  目标归档     : ${result.asarPath}`);
  }
  if (Number.isFinite(result.dictionaryCount)) {
    console.log(`  注入词条数   : ${result.dictionaryCount} 条`);
  }

  if (parsed.dryRun || result.dryRun) {
    console.log("提示：当前为 --dry-run 预演模式，未对磁盘上的 app.asar 进行实际修改。");
  } else {
    console.log("提示：请完全退出并重新启动 Antigravity 桌面客户端，以使中文汉化生效。");
  }

  return 0;
}

/**
 * 执行 restore 子命令（别名 uninstall / reset）。
 * @param {ReturnType<typeof parseCliArgs>} parsed 解析后的命令行参数
 * @returns {Promise<number>} 退出码
 */
async function handleRestoreCommand(parsed) {
  const { restoreLocalization } = await loadPatcherModule();
  const result = await restoreLocalization({
    installDir: parsed.installDir,
    dataDir: parsed.dataDir,
    keepBackup: parsed.keepBackup,
  });

  const isFailed =
    !result || result.ok === false || result.success === false || Boolean(result.error);

  if (isFailed) {
    const errText = result?.error || result?.reason || result?.message || "还原原版失败";
    const friendly = formatFriendlyError(errText);
    printFailure(parsed.json, friendly.message, friendly.hint, result);
    return 1;
  }

  if (parsed.json) {
    printJson({
      ok: true,
      command: "restore",
      ...result,
    });
    return 0;
  }

  console.log(`[还原完成] ${result.message || "已成功将客户端恢复为英文原版。"}`);
  if (result.asarPath) {
    console.log(`  目标归档     : ${result.asarPath}`);
  }
  if (result.method) {
    console.log(`  还原方式     : ${result.method}`);
  }
  if (result.backupAsarPath) {
    const keepText = parsed.keepBackup || result.keptBackup ? "已保留" : "已清理";
    console.log(`  备份处理     : ${keepText} (${result.backupAsarPath})`);
  }
  console.log("提示：请完全退出并重新启动 Antigravity 桌面客户端，以恢复英文原版界面。");
  return 0;
}

/**
 * 执行 verify 子命令（别名 check）。
 * @param {ReturnType<typeof parseCliArgs>} parsed 解析后的命令行参数
 * @returns {Promise<number>} 退出码
 */
async function handleVerifyCommand(parsed) {
  const { verifyLocalization } = await loadPatcherModule();
  const result = await verifyLocalization({
    installDir: parsed.installDir,
    dataDir: parsed.dataDir,
  });

  const checks = Array.isArray(result?.checks) ? result.checks : [];
  const normalizedChecks = checks.map((item, idx) => {
    const passed = Boolean(
      item?.ok ??
        item?.passed ??
        item?.valid ??
        (item?.status === "pass" || item?.status === "ok" || item?.status === "passed")
    );
    const label = item?.name || item?.title || item?.label || item?.id || `检查项 #${idx + 1}`;
    const detail = item?.message || item?.detail || item?.reason || "";
    return { passed, label, detail };
  });

  const allChecksPassed =
    normalizedChecks.length === 0 ? true : normalizedChecks.every((item) => item.passed);
  const overallOk =
    Boolean(result) &&
    result.ok !== false &&
    result.passed !== false &&
    result.valid !== false &&
    !result.error &&
    allChecksPassed;

  if (parsed.json) {
    printJson({
      ok: overallOk,
      command: "verify",
      ...result,
    });
    return overallOk ? 0 : 1;
  }

  console.log("=== Antigravity 客户端 app.asar 完整性与语法自检 ===");
  if (result?.asarPath) {
    console.log(`目标文件: ${result.asarPath}`);
  }

  if (normalizedChecks.length > 0) {
    console.log("");
    for (const item of normalizedChecks) {
      const tag = item.passed ? "[通过]" : "[失败]";
      const suffix = item.detail ? ` — ${item.detail}` : "";
      console.log(`${tag} ${item.label}${suffix}`);
    }
  } else if (result?.message || result?.reason || result?.error) {
    const tag = overallOk ? "[通过]" : "[失败]";
    console.log(`${tag} ${result.message || result.reason || result.error}`);
  }

  console.log("");
  if (overallOk) {
    console.log("自检结论：[通过] 全部检查项正常。");
    return 0;
  }

  const errDetail = result?.error || result?.reason || "部分检查项未通过，请查看上方 [失败] 项。";
  console.error(`自检结论：[失败] ${errDetail}`);
  return 1;
}

/**
 * 执行 stats 子命令，按模块展示词条数量与动态规则统计。
 * @param {ReturnType<typeof parseCliArgs>} parsed 解析后的命令行参数
 * @returns {number} 退出码
 */
function handleStatsCommand(parsed) {
  const stats = getDictionaryStats();
  const userConfig = loadUserConfig(parsed.dataDir);
  const enabledModules = userConfig.enabledModules || {};
  const customOverrideCount = Object.keys(userConfig.customOverrides || {}).length;

  if (parsed.json) {
    printJson({
      ok: true,
      command: "stats",
      ...stats,
      customOverrideCount,
      enabledModules,
      dataDir: resolveDataDir(parsed.dataDir),
    });
    return 0;
  }

  const rows = stats.moduleStats.map((mod) => ({
    id: mod.id,
    name: mod.name,
    status: enabledModules[mod.id] === false ? "已禁用" : "已启用",
    countText: `${mod.count} 条`,
    description: mod.description,
  }));

  rows.push({
    id: "patterns",
    name: MODULE_LABELS.patterns,
    status: enabledModules.patterns === false ? "已禁用" : "已启用",
    countText: `${stats.patternCount} 条规则`,
    description: "带变量、计数与状态的动态短语模板匹配规则",
  });

  console.log("=== Antigravity 中文词库模块统计 ===");
  console.log("");
  console.log(
    `${padDisplayRight("模块 ID", 16)} ${padDisplayRight("模块名称", 28)} ${padDisplayRight(
      "状态",
      8
    )} ${padDisplayRight("条目数", 12)} 说明`
  );
  console.log("-".repeat(96));

  for (const row of rows) {
    console.log(
      `${padDisplayRight(row.id, 16)} ${padDisplayRight(row.name, 28)} ${padDisplayRight(
        row.status,
        8
      )} ${padDisplayRight(row.countText, 12)} ${row.description}`
    );
  }

  console.log("-".repeat(96));
  console.log(`内置模块原始词条合计 : ${stats.totalRawEntries} 条`);
  console.log(`内置词库去重后总数   : ${stats.totalUniqueEntries} 条`);
  console.log(`动态正则规则总数     : ${stats.patternCount} 条`);
  console.log(`用户自定义词条覆盖   : ${customOverrideCount} 条`);
  console.log(`当前数据目录         : ${resolveDataDir(parsed.dataDir)}`);
  return 0;
}

/**
 * 执行 search 子命令，按关键词或模块检索词库。
 * @param {ReturnType<typeof parseCliArgs>} parsed 解析后的命令行参数
 * @returns {number} 退出码
 */
function handleSearchCommand(parsed) {
  const query = parsed.args.join(" ").trim();
  const allowedSearchModules = [...VALID_MODULE_IDS, "custom"];

  if (parsed.moduleId && !allowedSearchModules.includes(parsed.moduleId)) {
    printFailure(
      parsed.json,
      `无效的模块 ID "${parsed.moduleId}"`,
      `可选模块 ID 为：${allowedSearchModules.join(", ")}`
    );
    return 1;
  }

  if (!query && !parsed.moduleId) {
    printFailure(
      parsed.json,
      "请提供搜索关键词或通过 --module 指定检索模块",
      '示例：agy-zh search "Settings" 或 agy-zh search --module sidebar'
    );
    return 1;
  }

  const userConfig = loadUserConfig(parsed.dataDir);
  const result = searchDictionary({
    query,
    moduleId: parsed.moduleId,
    limit: parsed.limit,
    customOverrides: userConfig.customOverrides,
  });

  if (parsed.json) {
    printJson({
      ok: true,
      command: "search",
      ...result,
    });
    return 0;
  }

  const scopeLabel = parsed.moduleId ? `模块 ${parsed.moduleId}` : "全部模块";
  const queryLabel = query ? `关键词 "${query}"` : "全部词条";
  console.log(
    `=== 词库检索结果（${scopeLabel}，${queryLabel}，共命中 ${result.totalMatches} 条，展示 ${result.returnedCount} 条）===`
  );

  if (result.items.length === 0) {
    console.log("未找到匹配的词条。");
    return 0;
  }

  console.log("");
  for (let i = 0; i < result.items.length; i += 1) {
    const item = result.items[i];
    console.log(
      `${String(i + 1).padStart(2, " ")}. [${item.moduleName} (${item.moduleId})] ${JSON.stringify(
        item.key
      )} => ${JSON.stringify(item.translation)}`
    );
  }

  if (result.totalMatches > result.returnedCount) {
    console.log(`\n提示：共有 ${result.totalMatches} 条命中，可使用 -n/--limit 增大返回上限。`);
  }
  return 0;
}

/**
 * 执行 override 子命令（set / remove / list）。
 * @param {ReturnType<typeof parseCliArgs>} parsed 解析后的命令行参数
 * @returns {number} 退出码
 */
function handleOverrideCommand(parsed) {
  const action = (parsed.args[0] || "list").toLowerCase();

  if (action === "list" || action === "ls") {
    const config = loadUserConfig(parsed.dataDir);
    const entries = Object.entries(config.customOverrides || {});

    if (parsed.json) {
      printJson({
        ok: true,
        command: "override",
        action: "list",
        count: entries.length,
        customOverrides: config.customOverrides,
      });
      return 0;
    }

    console.log(`=== 用户自定义词条覆盖（共 ${entries.length} 条）===`);
    if (entries.length === 0) {
      console.log("当前尚未配置任何自定义词条覆盖。");
      console.log('提示：可通过 agy-zh override set "<原文>" "<译文>" 添加。');
      return 0;
    }

    for (let i = 0; i < entries.length; i += 1) {
      const [source, target] = entries[i];
      console.log(`${String(i + 1).padStart(2, " ")}. ${JSON.stringify(source)} => ${JSON.stringify(target)}`);
    }
    return 0;
  }

  if (action === "set") {
    const sourceText = parsed.args[1];
    const translatedText = parsed.args[2];
    if (!sourceText || !translatedText || parsed.args.length > 3) {
      printFailure(
        parsed.json,
        "override set 需要两个参数：<原文> 与 <译文>",
        '示例：agy-zh override set "New Conversation" "发起新对话"'
      );
      return 1;
    }

    const updated = setCustomOverride(sourceText, translatedText, parsed.dataDir);
    if (parsed.json) {
      printJson({
        ok: true,
        command: "override",
        action: "set",
        source: sourceText.trim(),
        target: translatedText.trim(),
        customOverrides: updated.customOverrides,
      });
      return 0;
    }

    console.log(
      `[已保存] 自定义词条覆盖：${JSON.stringify(sourceText.trim())} => ${JSON.stringify(
        translatedText.trim()
      )}`
    );
    console.log("提示：若客户端已安装汉化，在界面中刷新窗口（Ctrl+R / Cmd+R）即可加载最新自定义词条。");
    return 0;
  }

  if (action === "remove" || action === "rm" || action === "delete") {
    const sourceText = parsed.args[1];
    if (!sourceText || parsed.args.length > 2) {
      printFailure(
        parsed.json,
        "override remove 需要一个参数：<原文>",
        '示例：agy-zh override remove "New Conversation"'
      );
      return 1;
    }

    const beforeConfig = loadUserConfig(parsed.dataDir);
    const cleanSource = sourceText.trim();
    const existed = Object.prototype.hasOwnProperty.call(
      beforeConfig.customOverrides || {},
      cleanSource
    );
    const updated = removeCustomOverride(cleanSource, parsed.dataDir);

    if (parsed.json) {
      printJson({
        ok: true,
        command: "override",
        action: "remove",
        source: cleanSource,
        existed,
        customOverrides: updated.customOverrides,
      });
      return 0;
    }

    if (existed) {
      console.log(`[已移除] 自定义词条覆盖：${JSON.stringify(cleanSource)}`);
      console.log("提示：在 Antigravity 窗口中刷新（Ctrl+R / Cmd+R）即可恢复默认译文。");
    } else {
      console.log(`[未变更] 未找到原文为 ${JSON.stringify(cleanSource)} 的自定义覆盖条目。`);
    }
    return 0;
  }

  printFailure(
    parsed.json,
    `不支持的 override 子操作: ${action}`,
    "可用操作：override set <原文> <译文> | override remove <原文> | override list"
  );
  return 1;
}

/**
 * 执行 module 子命令（enable / disable / list）。
 * @param {ReturnType<typeof parseCliArgs>} parsed 解析后的命令行参数
 * @returns {number} 退出码
 */
function handleModuleCommand(parsed) {
  const action = (parsed.args[0] || "list").toLowerCase();

  if (action === "list" || action === "ls") {
    const config = loadUserConfig(parsed.dataDir);
    const modules = VALID_MODULE_IDS.map((id) => ({
      id,
      name: MODULE_LABELS[id] || id,
      enabled: config.enabledModules?.[id] !== false,
    }));

    if (parsed.json) {
      printJson({
        ok: true,
        command: "module",
        action: "list",
        modules,
      });
      return 0;
    }

    console.log("=== 汉化模块启用状态 ===");
    for (const mod of modules) {
      console.log(
        `  ${padDisplayRight(mod.id, 16)} ${padDisplayRight(mod.name, 20)} ${
          mod.enabled ? "[已启用]" : "[已禁用]"
        }`
      );
    }
    return 0;
  }

  if (action === "enable" || action === "disable") {
    const moduleId = parsed.args[1];
    if (!moduleId || parsed.args.length > 2) {
      printFailure(
        parsed.json,
        `module ${action} 需要指定模块 ID`,
        `可选模块 ID：${VALID_MODULE_IDS.join(", ")}`
      );
      return 1;
    }

    const enabled = action === "enable";
    const updated = setModuleEnabled(moduleId, enabled, parsed.dataDir);

    if (parsed.json) {
      printJson({
        ok: true,
        command: "module",
        action,
        moduleId,
        enabled,
        enabledModules: updated.enabledModules,
      });
      return 0;
    }

    console.log(
      `[已更新] 模块 "${moduleId}" (${MODULE_LABELS[moduleId] || moduleId}) 已${
        enabled ? "启用" : "禁用"
      }。`
    );
    console.log("提示：在 Antigravity 客户端窗口中刷新（Ctrl+R / Cmd+R）即可应用模块开关变更。");
    return 0;
  }

  printFailure(
    parsed.json,
    `不支持的 module 子操作: ${action}`,
    "可用操作：module enable <模块ID> | module disable <模块ID> | module list"
  );
  return 1;
}

/**
 * 执行 sync 子命令：检测是否因版本更新导致汉化失效，并在客户端未运行时静默重注入。
 * @param {ReturnType<typeof parseCliArgs>} parsed 解析后的命令行参数
 * @returns {Promise<number>} 退出码
 */
async function handleSyncCommand(parsed) {
  const { syncLocalizationIfNeeded } = await import("../src/core/auto-patch.mjs");
  const result = await syncLocalizationIfNeeded({
    installDir: parsed.installDir,
    dataDir: parsed.dataDir,
  });

  if (parsed.json) {
    printJson({ command: "sync", ...result });
    return result.ok ? 0 : 1;
  }

  console.log(`[${result.ok ? "同步完成" : "同步跳过"}] ${result.reason}`);
  return result.ok ? 0 : 1;
}

/**
 * 执行 auto-patch 子命令：管理版本更新自动重汉化守护任务（enable | disable | status）。
 * @param {ReturnType<typeof parseCliArgs>} parsed 解析后的命令行参数
 * @returns {Promise<number>} 退出码
 */
async function handleAutoPatchCommand(parsed) {
  const {
    enableAutoPatchTask,
    disableAutoPatchTask,
    getAutoPatchTaskStatus,
  } = await import("../src/core/auto-patch.mjs");
  const action = parsed.args[0] || "status";

  if (action === "status") {
    const status = getAutoPatchTaskStatus({ dataDir: parsed.dataDir });
    if (parsed.json) {
      printJson({ ok: true, command: "auto-patch", action, ...status });
      return 0;
    }
    console.log(`守护状态 : ${status.enabled ? "已启用" : "未启用"} (${status.reason})`);
    return 0;
  }

  if (action === "enable") {
    const result = enableAutoPatchTask({ dataDir: parsed.dataDir });
    if (parsed.json) {
      printJson({ command: "auto-patch", action, ...result });
      return result.ok ? 0 : 1;
    }
    console.log(result.message);
    return result.ok ? 0 : 1;
  }

  if (action === "disable") {
    const result = disableAutoPatchTask({ dataDir: parsed.dataDir });
    if (parsed.json) {
      printJson({ command: "auto-patch", action, ...result });
      return result.ok ? 0 : 1;
    }
    console.log(result.message);
    return result.ok ? 0 : 1;
  }

  printFailure(
    parsed.json,
    `不支持的 auto-patch 子操作: ${action}`,
    "可用操作：auto-patch enable | auto-patch disable | auto-patch status"
  );
  return 1;
}

/**
 * 执行 post-update-watch 子命令：在客户端退出后 90 秒内盯防官方升级覆盖并抢先重汉化。
 * @param {ReturnType<typeof parseCliArgs>} parsed 解析后的命令行参数
 * @returns {Promise<number>} 退出码
 */
async function handlePostUpdateWatchCommand(parsed) {
  const { watchAfterQuit } = await import("../src/core/auto-patch.mjs");
  const result = await watchAfterQuit({
    installDir: parsed.installDir,
    dataDir: parsed.dataDir,
  });
  if (parsed.json) {
    printJson({ command: "post-update-watch", ...result });
  }
  return result.ok ? 0 : 1;
}

/**
 * 执行 launcher 子命令：创建桌面“Antigravity (中文启动)”快捷方式（启动前自动同步汉化）。
 * @param {ReturnType<typeof parseCliArgs>} parsed 解析后的命令行参数
 * @returns {Promise<number>} 退出码
 */
async function handleLauncherCommand(parsed) {
  const { createChineseLauncherShortcut } = await import("../src/core/auto-patch.mjs");
  const result = await createChineseLauncherShortcut({
    installDir: parsed.installDir,
    dataDir: parsed.dataDir,
  });
  if (parsed.json) {
    printJson({ command: "launcher", ...result });
    return result.ok ? 0 : 1;
  }
  console.log(result.message);
  return result.ok ? 0 : 1;
}

/**
 * 执行 repatch-restart 子命令：关闭客户端、补丁注入并自动重启（供更新提示弹窗确认后调用）。
 * @param {ReturnType<typeof parseCliArgs>} parsed 解析后的命令行参数
 * @returns {Promise<number>} 退出码
 */
async function handleRepatchRestartCommand(parsed) {
  const { repatchAndRestartClient } = await import("../src/core/auto-patch.mjs");
  const result = await repatchAndRestartClient({
    installDir: parsed.installDir,
    dataDir: parsed.dataDir,
  });
  if (parsed.json) {
    printJson({ command: "repatch-restart", ...result });
  } else if (result.message) {
    console.log(result.message);
  }
  return result.ok ? 0 : 1;
}

// ---- 主执行入口 ----//

/**
 * 执行命令行主流程并返回进程退出码（0 表示成功，非 0 表示失败）。
 * 该函数不主动调用 process.exit，便于自动化测试直接调用与断言。
 *
 * @param {string[]} [argv=process.argv.slice(2)] 命令行参数数组
 * @returns {Promise<number>} 退出码
 */
export async function runCli(argv = process.argv.slice(2)) {
  const parsed = parseCliArgs(argv);

  if (parsed.help || parsed.command === "help") {
    if (parsed.json) {
      printJson({
        ok: true,
        command: "help",
        usage: formatHelpText(),
        validModules: VALID_MODULE_IDS,
      });
    } else {
      console.log(formatHelpText());
    }
    return 0;
  }

  if (parsed.errors.length > 0) {
    printFailure(
      parsed.json,
      parsed.errors.join("；"),
      "请运行 agy-zh --help 查看完整参数说明。"
    );
    return 1;
  }

  try {
    assertAllowedPathInput(parsed.installDir, "--install-dir");
    assertAllowedPathInput(parsed.dataDir, "--data-dir");

    switch (parsed.command) {
      case "status":
        return await handleStatusCommand(parsed);
      case "install":
        return await handleInstallCommand(parsed);
      case "restore":
        return await handleRestoreCommand(parsed);
      case "verify":
        return await handleVerifyCommand(parsed);
      case "stats":
        return handleStatsCommand(parsed);
      case "search":
        return handleSearchCommand(parsed);
      case "override":
        return handleOverrideCommand(parsed);
      case "module":
        return handleModuleCommand(parsed);
      case "sync":
      case "auto-repatch":
        return await handleSyncCommand(parsed);
      case "auto-patch":
        return await handleAutoPatchCommand(parsed);
      case "post-update-watch":
        return await handlePostUpdateWatchCommand(parsed);
      case "launcher":
        return await handleLauncherCommand(parsed);
      case "repatch-restart":
        return await handleRepatchRestartCommand(parsed);
      default:
        printFailure(
          parsed.json,
          `未知命令: ${parsed.rawCommand}`,
          "请运行 agy-zh --help 查看可用命令。"
        );
        return 1;
    }
  } catch (error) {
    const friendly = formatFriendlyError(error);
    printFailure(parsed.json, friendly.message, friendly.hint);
    return 1;
  }
}

/**
 * 判断当前模块是否作为 CLI 主进程直接运行（兼容 Windows 路径与软链接）。
 * @returns {boolean} 是否为直接入口执行
 */
function isMainEntrypoint() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    const entryPath = fs.realpathSync(path.resolve(process.argv[1]));
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    return entryPath === selfPath;
  } catch {
    return false;
  }
}

if (isMainEntrypoint()) {
  const exitCode = await runCli(process.argv.slice(2));
  if (typeof exitCode === "number" && exitCode !== 0) {
    process.exitCode = exitCode;
  }
}
