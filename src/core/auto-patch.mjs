/**
 * Antigravity 版本更新自动重汉化守护模块。
 *
 * 解决官方客户端自动升级覆盖 app.asar 导致汉化失效的问题：
 * 1. 提供 syncLocalizationIfNeeded()：当检测到曾开启汉化（存在 patch-state.json）
 *    但当前客户端变为未汉化状态，且 Antigravity.exe 未在运行时，自动重新注入汉化；
 *    若客户端正在运行，则安全跳过，绝不强杀用户工作窗口。
 * 2. 在 Windows 下提供零闪烁计划任务（wscript + hidden VBS），支持开机/定时静默巡检。
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getFullStatus, applyLocalization } from "./patcher.mjs";
import { resolveDataDir, loadPatchState } from "./user-config.mjs";

export const AUTO_PATCH_TASK_NAME = "AntigravityChineseAutoPatch";
const FORBIDDEN_SL2_PATTERN = /sl2/i;

function assertAllowedPath(targetPath) {
  if (typeof targetPath === "string" && FORBIDDEN_SL2_PATTERN.test(targetPath)) {
    throw new Error(`拒绝访问受限路径: ${targetPath}`);
  }
}

/**
 * 检测 Antigravity 桌面端主进程当前是否正在运行。
 * @returns {boolean} 是否正在运行
 */
export function isAntigravityProcessRunning() {
  try {
    if (process.platform === "win32") {
      const output = execFileSync(
        "tasklist",
        ["/FI", "IMAGENAME eq Antigravity.exe", "/NH"],
        { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
      );
      return /antigravity\.exe/i.test(output);
    }

    const processPattern = process.platform === "darwin" ? "Antigravity" : "antigravity";
    execFileSync("pgrep", ["-x", processPattern], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * 检查是否因客户端版本更新导致汉化失效；若满足安全条件则自动重新注入汉化。
 *
 * 触发重注入的必要条件（缺一不可）：
 * 1. 存在 patch-state.json（说明用户之前启用了汉化，而非主动还原英文原版）；
 * 2. 当前客户端已检测到但未处于汉化状态（说明刚被官方升级覆盖）；
 * 3. 客户端当前未在运行（避免与正在运行的主进程发生文件锁冲突）。
 *
 * @param {object} [options]
 * @param {string} [options.installDir] 可选客户端安装路径
 * @param {string} [options.dataDir] 可选配置数据目录
 * @param {() => boolean | Promise<boolean>} [options.isRunningChecker] 进程检测器（方便单测注入）
 * @returns {Promise<object>} 执行动作与状态说明
 */
export async function syncLocalizationIfNeeded(options = {}) {
  const installDir = typeof options.installDir === "string" ? options.installDir : "";
  const dataDir = typeof options.dataDir === "string" ? options.dataDir : "";
  const isRunningChecker =
    typeof options.isRunningChecker === "function"
      ? options.isRunningChecker
      : isAntigravityProcessRunning;

  const patchState = loadPatchState(dataDir);
  if (!patchState) {
    return {
      ok: true,
      action: "noop",
      reason: "未开启汉化（无历史注入记录）",
    };
  }

  const status = await getFullStatus({ installDir, dataDir });
  if (!status.detection?.found) {
    return {
      ok: false,
      action: "skipped",
      reason: status.detection?.reason || "未检测到 Antigravity 客户端",
    };
  }

  if (status.detection.isPatched) {
    return {
      ok: true,
      action: "noop",
      currentVersion: status.detection.appVersion || "",
      reason: "客户端当前已处于汉化状态",
    };
  }

  const previousVersion = patchState.appVersion || "";
  const currentVersion = status.detection.appVersion || "";
  const isRunning = Boolean(await isRunningChecker());

  if (isRunning) {
    return {
      ok: true,
      action: "deferred_running",
      previousVersion,
      currentVersion,
      reason: `检测到客户端已更新（${previousVersion || "旧版"} -> ${currentVersion || "新版"}），当前客户端正在运行，将在退出后自动重新注入汉化。`,
    };
  }

  const applyResult = await applyLocalization({ installDir, dataDir });
  if (applyResult && applyResult.ok) {
    return {
      ok: true,
      action: "repatched",
      previousVersion,
      currentVersion,
      result: applyResult,
      reason: `检测到客户端版本更新（${previousVersion || "旧版"} -> ${currentVersion || "新版"}），已自动完成重新汉化。`,
    };
  }

  return {
    ok: false,
    action: "failed",
    previousVersion,
    currentVersion,
    result: applyResult,
    reason: applyResult?.message || "自动重新注入汉化失败",
  };
}

/**
 * 获取 Windows 隐藏窗口执行脚本（run-sync-hidden.vbs）的路径。
 * @param {string} [dataDir] 可选配置数据目录
 * @returns {string} VBS 脚本绝对路径
 */
export function getAutoPatchScriptPath(dataDir = "") {
  const resolvedDir = resolveDataDir(dataDir);
  assertAllowedPath(resolvedDir);
  return path.join(resolvedDir, "run-sync-hidden.vbs");
}

/**
 * 转义 VBScript 字符串字面量内的双引号。
 * @param {string} rawText 原始文本
 * @returns {string} VBS 安全字符串
 */
function escapeVbsString(rawText) {
  return String(rawText).replace(/"/g, '""');
}

/**
 * 生成用于计划任务静默调用 `agy-zh sync` 的无黑框 VBScript 内容。
 * @param {object} options
 * @param {string} [options.nodePath] Node.js 可执行文件路径
 * @param {string} options.cliPath agy-zh.mjs 入口绝对路径
 * @param {string} [options.dataDir] 可选配置数据目录
 * @returns {string} VBScript 源码
 */
export function buildHiddenVbsContent({ nodePath = process.execPath, cliPath, dataDir = "" }) {
  if (!cliPath) {
    throw new Error("cliPath 不能为空");
  }
  assertAllowedPath(nodePath);
  assertAllowedPath(cliPath);

  const cleanDataDir =
    typeof dataDir === "string" && dataDir.trim() && dataDir.trim() !== "${PLUGIN_DATA}"
      ? dataDir.trim()
      : "";
  if (cleanDataDir) {
    assertAllowedPath(cleanDataDir);
  }

  const commandParts = [
    `"${nodePath}"`,
    `"${cliPath}"`,
    "sync",
  ];
  if (cleanDataDir) {
    commandParts.push(`--data-dir="${cleanDataDir}"`);
  }

  const fullCommand = commandParts.join(" ");
  return [
    "' Antigravity 简体中文汉化：版本更新静默巡检启动脚本（隐藏窗口，零闪烁）",
    `CreateObject("WScript.Shell").Run "${escapeVbsString(fullCommand)}", 0, False`,
    "",
  ].join("\r\n");
}

/**
 * 解析默认的 CLI 入口路径（bin/agy-zh.mjs）。
 * @returns {string} 绝对路径
 */
function resolveDefaultCliPath() {
  const currentFile = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(currentFile), "..", "..", "bin", "agy-zh.mjs");
}

/**
 * 查询 Windows 版本更新自动重汉化守护计划任务的状态。
 * @param {object} [options]
 * @param {string} [options.dataDir] 可选配置数据目录
 * @param {string} [options.taskName] 计划任务名
 * @returns {object} 状态结果
 */
export function getAutoPatchTaskStatus(options = {}) {
  const dataDir = typeof options.dataDir === "string" ? options.dataDir : "";
  const taskName = options.taskName || AUTO_PATCH_TASK_NAME;
  const scriptPath = getAutoPatchScriptPath(dataDir);
  const scriptExists = fs.existsSync(scriptPath);

  if (process.platform !== "win32") {
    return {
      supported: false,
      enabled: false,
      taskName,
      scriptPath,
      scriptExists,
      platform: process.platform,
      reason: "自动守护计划任务目前仅支持 Windows",
    };
  }

  try {
    execFileSync("schtasks", ["/Query", "/TN", taskName], {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return {
      supported: true,
      enabled: true,
      taskName,
      scriptPath,
      scriptExists,
      platform: process.platform,
      reason: "已启用版本更新自动重汉化守护（Windows 计划任务运行中）",
    };
  } catch {
    return {
      supported: true,
      enabled: false,
      taskName,
      scriptPath,
      scriptExists,
      platform: process.platform,
      reason: "尚未启用版本更新自动重汉化守护",
    };
  }
}

/**
 * 在 Windows 上创建/更新版本更新自动重汉化守护计划任务（每 N 分钟无窗口巡检）。
 * @param {object} [options]
 * @param {string} [options.dataDir] 可选配置数据目录
 * @param {string} [options.cliPath] 可选 CLI 入口路径
 * @param {number} [options.intervalMinutes] 巡检间隔（分钟，默认 5）
 * @param {string} [options.taskName] 计划任务名
 * @returns {object} 执行结果
 */
export function enableAutoPatchTask(options = {}) {
  if (process.platform !== "win32") {
    return {
      ok: false,
      supported: false,
      enabled: false,
      message: "自动守护计划任务目前仅支持 Windows",
    };
  }

  const dataDir = typeof options.dataDir === "string" ? options.dataDir : "";
  const cliPath = options.cliPath || resolveDefaultCliPath();
  const intervalMinutes = Math.max(1, Math.min(60, Number(options.intervalMinutes) || 5));
  const taskName = options.taskName || AUTO_PATCH_TASK_NAME;

  const resolvedDataDir = resolveDataDir(dataDir);
  assertAllowedPath(resolvedDataDir);
  fs.mkdirSync(resolvedDataDir, { recursive: true });

  const scriptPath = getAutoPatchScriptPath(dataDir);
  const vbsContent = buildHiddenVbsContent({
    nodePath: process.execPath,
    cliPath,
    dataDir: resolvedDataDir,
  });
  fs.writeFileSync(scriptPath, vbsContent, "utf8");

  const taskCommand = `wscript.exe //B //Nologo "${scriptPath}"`;
  try {
    execFileSync(
      "schtasks",
      [
        "/Create",
        "/F",
        "/TN",
        taskName,
        "/SC",
        "MINUTE",
        "/MO",
        String(intervalMinutes),
        "/TR",
        taskCommand,
      ],
      { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
    );

    return {
      ok: true,
      supported: true,
      enabled: true,
      taskName,
      scriptPath,
      intervalMinutes,
      message: `已启用版本更新自动重汉化守护（每 ${intervalMinutes} 分钟静默检测一次，无弹窗闪烁）。`,
    };
  } catch (error) {
    return {
      ok: false,
      supported: true,
      enabled: false,
      taskName,
      scriptPath,
      message: `创建计划任务失败: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * 关闭并清理 Windows 版本更新自动重汉化守护计划任务与 VBS 脚本。
 * @param {object} [options]
 * @param {string} [options.dataDir] 可选配置数据目录
 * @param {string} [options.taskName] 计划任务名
 * @returns {object} 执行结果
 */
export function disableAutoPatchTask(options = {}) {
  const dataDir = typeof options.dataDir === "string" ? options.dataDir : "";
  const taskName = options.taskName || AUTO_PATCH_TASK_NAME;
  const scriptPath = getAutoPatchScriptPath(dataDir);

  if (process.platform !== "win32") {
    return {
      ok: false,
      supported: false,
      enabled: false,
      message: "自动守护计划任务目前仅支持 Windows",
    };
  }

  try {
    execFileSync("schtasks", ["/Delete", "/F", "/TN", taskName], {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    // 若任务原本不存在则视为已清理
  }

  try {
    if (fs.existsSync(scriptPath)) {
      fs.unlinkSync(scriptPath);
    }
  } catch {
    // 忽略局部清理异常
  }

  return {
    ok: true,
    supported: true,
    enabled: false,
    taskName,
    scriptPath,
    message: "已关闭并清理版本更新自动重汉化守护任务。",
  };
}
