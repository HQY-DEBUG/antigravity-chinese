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
const MAX_LOG_LINES = 100;

function assertAllowedPath(targetPath) {
  if (typeof targetPath === "string" && FORBIDDEN_SL2_PATTERN.test(targetPath)) {
    throw new Error(`拒绝访问受限路径: ${targetPath}`);
  }
}

/**
 * 将自动重汉化事件追加写入 auto-patch.log（滚动保留最近 100 行，绝不抛错）。
 * @param {string} dataDir 配置数据目录
 * @param {string} message 日志内容
 */
export function appendAutoPatchLog(dataDir, message) {
  try {
    const resolvedDir = resolveDataDir(dataDir);
    assertAllowedPath(resolvedDir);
    fs.mkdirSync(resolvedDir, { recursive: true });
    const logPath = path.join(resolvedDir, "auto-patch.log");
    const line = `[${new Date().toISOString()}] ${String(message).replace(/\r?\n/g, " ")}`;
    let lines = [];
    if (fs.existsSync(logPath)) {
      lines = fs.readFileSync(logPath, "utf8").split(/\r?\n/).filter(Boolean);
    }
    lines.push(line);
    if (lines.length > MAX_LOG_LINES) {
      lines = lines.slice(-MAX_LOG_LINES);
    }
    fs.writeFileSync(logPath, `${lines.join("\n")}\n`, "utf8");
  } catch {
    // 日志写入失败绝不影响主流程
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
    const reason = `检测到客户端已更新（${previousVersion || "旧版"} -> ${currentVersion || "新版"}），当前客户端正在运行，将在退出后自动重新注入汉化。`;
    appendAutoPatchLog(dataDir, `sync: deferred_running (${previousVersion || "?"} -> ${currentVersion || "?"})`);
    return {
      ok: true,
      action: "deferred_running",
      previousVersion,
      currentVersion,
      reason,
    };
  }

  const applyResult = await applyLocalization({ installDir, dataDir });
  if (applyResult && applyResult.ok) {
    appendAutoPatchLog(dataDir, `sync: repatched (${previousVersion || "?"} -> ${currentVersion || "?"})`);
    return {
      ok: true,
      action: "repatched",
      previousVersion,
      currentVersion,
      result: applyResult,
      reason: `检测到客户端版本更新（${previousVersion || "旧版"} -> ${currentVersion || "新版"}），已自动完成重新汉化。`,
    };
  }

  appendAutoPatchLog(dataDir, `sync: failed (${applyResult?.code || "ERR"}: ${applyResult?.message || "unknown"})`);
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 退出后短生命周期更新盯防器：
 * 在客户端退出后（含点击“Restart to Update”升级重启）持续轮询一段时间。
 * 一旦检测到 app.asar 被官方更新器覆盖为未汉化状态且文件写入稳定，
 * 在新版客户端未锁定文件前抢先完成自动重汉化。
 *
 * @param {object} [options]
 * @param {string} [options.installDir] 可选客户端安装路径
 * @param {string} [options.dataDir] 可选配置数据目录
 * @param {number} [options.durationMs=90000] 最长盯防时长（毫秒）
 * @param {number} [options.pollMs=800] 轮询间隔（毫秒）
 * @param {number} [options.stableWindowMs=1200] 文件写入稳定确认窗口（毫秒）
 * @param {() => boolean | Promise<boolean>} [options.isRunningChecker] 进程检测器
 * @returns {Promise<object>} 盯防结果
 */
export async function watchAfterQuit(options = {}) {
  const installDir = typeof options.installDir === "string" ? options.installDir : "";
  const dataDir = typeof options.dataDir === "string" ? options.dataDir : "";
  const durationMs = Math.max(100, Number(options.durationMs) || 90000);
  const pollMs = Math.max(50, Number(options.pollMs) || 250);
  const stableWindowMs = Math.max(0, Number(options.stableWindowMs ?? 350));
  const isRunningChecker =
    typeof options.isRunningChecker === "function"
      ? options.isRunningChecker
      : isAntigravityProcessRunning;

  appendAutoPatchLog(dataDir, "watch: started after quit");
  const deadline = Date.now() + durationMs;
  let lastSnapshot = "";
  let stableSince = 0;
  let lockRetryCount = 0;

  while (Date.now() <= deadline) {
    const patchState = loadPatchState(dataDir);
    if (!patchState) {
      return { ok: true, action: "noop", reason: "未开启汉化或已主动还原" };
    }

    const status = await getFullStatus({ installDir, dataDir });
    const detection = status.detection;
    if (detection && detection.found && !detection.isPatched) {
      try {
        const stat = fs.statSync(detection.asarPath);
        const snap = `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
        if (snap !== lastSnapshot) {
          lastSnapshot = snap;
          stableSince = Date.now();
        } else if (Date.now() - stableSince >= stableWindowMs) {
          const isRunning = Boolean(await isRunningChecker());
          if (!isRunning) {
            const applyResult = await applyLocalization({ installDir, dataDir });
            if (applyResult && applyResult.ok) {
              appendAutoPatchLog(
                dataDir,
                `watch: repatched (${patchState.appVersion || "?"} -> ${detection.appVersion || "?"})`
              );
              return {
                ok: true,
                action: "repatched",
                previousVersion: patchState.appVersion || "",
                currentVersion: detection.appVersion || "",
                result: applyResult,
              };
            }
            if (applyResult && applyResult.code === "FILE_LOCKED" && lockRetryCount < 5) {
              lockRetryCount += 1;
            } else {
              appendAutoPatchLog(dataDir, `watch: failed (${applyResult?.message || "unknown"})`);
              return {
                ok: false,
                action: "failed",
                reason: applyResult?.message || "自动重汉化失败",
              };
            }
          }
        }
      } catch {
        // 更新器可能正在替换文件，忽略瞬态错误继续下轮检查
      }
    }

    if (Date.now() + pollMs > deadline) {
      break;
    }
    await sleep(pollMs);
  }

  appendAutoPatchLog(dataDir, "watch: timeout_noop");
  return {
    ok: true,
    action: "timeout_noop",
    reason: "盯防窗口期内未检测到可立即重汉化的未锁定更新",
  };
}

/**
 * 关闭正在运行的 Antigravity、重打中文补丁并自动重新启动客户端（供更新提示弹窗确认后调用）。
 * @param {object} [options]
 * @param {string} [options.installDir] 可选客户端目录
 * @param {string} [options.dataDir] 可选配置数据目录
 * @returns {Promise<object>} 执行结果
 */
export async function repatchAndRestartClient(options = {}) {
  const installDir = typeof options.installDir === "string" ? options.installDir : "";
  const dataDir = typeof options.dataDir === "string" ? options.dataDir : "";
  const status = await getFullStatus({ installDir, dataDir });
  if (!status.detection?.found) {
    return { ok: false, message: "未检测到 Antigravity 客户端" };
  }

  if (process.platform === "win32" && isAntigravityProcessRunning()) {
    try {
      execFileSync("taskkill", ["/IM", "Antigravity.exe", "/T", "/F"], {
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      // 若进程已退出则忽略
    }
    for (let i = 0; i < 15; i += 1) {
      if (!isAntigravityProcessRunning()) {
        break;
      }
      await sleep(300);
    }
  }

  const applyResult = await applyLocalization({ installDir, dataDir });
  appendAutoPatchLog(
    dataDir,
    `repatch-restart: ${applyResult.ok ? "ok" : applyResult.code} (${status.detection.appVersion || "?"})`
  );

  if (applyResult.ok && status.detection.exePath && fs.existsSync(status.detection.exePath)) {
    const { spawn } = await import("node:child_process");
    const child = spawn(status.detection.exePath, [], {
      cwd: status.detection.installDir,
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    child.unref();
  }

  return applyResult;
}

/**
 * 在检测到客户端版本更新导致汉化失效且客户端正在运行时，
 * 异步弹出一次 Windows 确认框（30 分钟冷却），询问用户是否立即自动恢复中文并重启客户端。
 * 绝不阻塞 MCP 协议响应，且在无 GUI / 测试环境下安全跳过。
 *
 * @param {object} [options]
 * @param {string} [options.dataDir] 配置数据目录
 * @param {string} [options.cliPath] agy-zh.mjs 路径
 * @param {number} [options.cooldownMs=1800000] 提示冷却时间（默认 30 分钟）
 */
export async function triggerUpdateRecoveryPromptIfNeeded(options = {}) {
  if (process.platform !== "win32" || process.env.AGY_ZH_NO_UPDATE_PROMPT === "1") {
    return { prompted: false, reason: "skipped_env_or_platform" };
  }

  const dataDir = typeof options.dataDir === "string" ? options.dataDir : "";
  const cooldownMs = Math.max(60000, Number(options.cooldownMs) || 30 * 60 * 1000);
  const resolvedDir = resolveDataDir(dataDir);
  assertAllowedPath(resolvedDir);

  const patchState = loadPatchState(resolvedDir);
  if (!patchState) {
    return { prompted: false, reason: "no_patch_state" };
  }

  const status = await getFullStatus({ dataDir: resolvedDir });
  if (!status.updateInvalidated) {
    return { prompted: false, reason: "not_invalidated" };
  }

  const promptStatePath = path.join(resolvedDir, "update-prompt-state.json");
  try {
    if (fs.existsSync(promptStatePath)) {
      const prev = JSON.parse(fs.readFileSync(promptStatePath, "utf8"));
      if (
        prev &&
        prev.version === status.detection.appVersion &&
        Date.now() - Number(prev.promptedAt || 0) < cooldownMs
      ) {
        return { prompted: false, reason: "cooldown" };
      }
    }
  } catch {
    // 忽略损坏的状态文件
  }

  try {
    fs.mkdirSync(resolvedDir, { recursive: true });
    fs.writeFileSync(
      promptStatePath,
      JSON.stringify({ version: status.detection.appVersion, promptedAt: Date.now() }),
      "utf8"
    );
  } catch {
    return { prompted: false, reason: "write_state_failed" };
  }

  const cliPath = options.cliPath || resolveDefaultCliPath();
  if (!fs.existsSync(cliPath)) {
    return { prompted: false, reason: "cli_missing" };
  }

  const promptVbsPath = path.join(resolvedDir, "prompt-update-recovery.vbs");
  const curVer = status.detection.appVersion || "新版";
  const prevVer = patchState.appVersion || "旧版";
  const repatchCmd = `"${process.execPath}" "${cliPath}" repatch-restart --data-dir="${resolvedDir}"`;
  const msg = `检测到 Antigravity 已从 ${prevVer} 更新至 ${curVer}，原中文汉化已被官方覆盖失效。是否立即关闭客户端、恢复中文汉化并自动重启？`;
  const vbs = [
    'Set sh = CreateObject("WScript.Shell")',
    `ans = sh.Popup("${escapeVbsString(msg)}", 0, "Antigravity 中文汉化更新恢复", 4 + 32 + 4096)`,
    "If ans = 6 Then",
    `  sh.Run "${escapeVbsString(repatchCmd)}", 0, False`,
    "End If",
    "",
  ].join("\r\n");
  const vbsBuffer = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from(vbs, "utf16le"),
  ]);
  fs.writeFileSync(promptVbsPath, vbsBuffer);

  const { spawn } = await import("node:child_process");
  const child = spawn("wscript.exe", ["//B", "//Nologo", promptVbsPath], {
    cwd: resolvedDir,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  appendAutoPatchLog(resolvedDir, `prompt: shown for ${prevVer} -> ${curVer}`);
  return { prompted: true, version: curVer };
}

/**
 * 生成“先同步汉化再启动 Antigravity”的隐藏启动脚本内容。
 * @param {object} options
 * @param {string} [options.nodePath] Node.js 路径
 * @param {string} options.cliPath agy-zh.mjs 路径
 * @param {string} options.exePath Antigravity.exe 路径
 * @param {string} [options.dataDir] 可选配置数据目录
 * @returns {string} VBScript 源码
 */
export function buildLauncherVbsContent({
  nodePath = process.execPath,
  cliPath,
  exePath,
  dataDir = "",
}) {
  if (!cliPath || !exePath) {
    throw new Error("cliPath 与 exePath 不能为空");
  }
  assertAllowedPath(nodePath);
  assertAllowedPath(cliPath);
  assertAllowedPath(exePath);

  const cleanDataDir =
    typeof dataDir === "string" && dataDir.trim() && dataDir.trim() !== "${PLUGIN_DATA}"
      ? dataDir.trim()
      : "";
  if (cleanDataDir) {
    assertAllowedPath(cleanDataDir);
  }

  const syncArgs = [`"${nodePath}"`, `"${cliPath}"`, "sync"];
  if (cleanDataDir) {
    syncArgs.push(`--data-dir="${cleanDataDir}"`);
  }

  return [
    "' Antigravity 中文启动器：启动前自动检查并补齐版本更新后的汉化",
    'Set sh = CreateObject("WScript.Shell")',
    `sh.Run "${escapeVbsString(syncArgs.join(" "))}", 0, True`,
    `sh.Run "${escapeVbsString(`"${exePath}"`)}", 1, False`,
    "",
  ].join("\r\n");
}

/**
 * 在用户数据目录生成启动脚本，并在 Windows 桌面创建“Antigravity (中文版).lnk”快捷方式。
 * @param {object} [options]
 * @param {string} [options.installDir] 可选客户端目录
 * @param {string} [options.dataDir] 可选配置数据目录
 * @param {string} [options.cliPath] 可选 CLI 路径
 * @returns {Promise<object>} 创建结果
 */
export async function createChineseLauncherShortcut(options = {}) {
  if (process.platform !== "win32") {
    return { ok: false, supported: false, message: "快捷方式启动器仅支持 Windows" };
  }

  const dataDir = typeof options.dataDir === "string" ? options.dataDir : "";
  const installDir = typeof options.installDir === "string" ? options.installDir : "";
  const status = await getFullStatus({ installDir, dataDir });
  if (!status.detection?.found || !status.detection.exePath) {
    return { ok: false, message: "未检测到 Antigravity 客户端，无法创建快捷方式" };
  }

  const resolvedDataDir = resolveDataDir(dataDir);
  fs.mkdirSync(resolvedDataDir, { recursive: true });
  const cliPath = options.cliPath || resolveDefaultCliPath();
  const launcherPath = path.join(resolvedDataDir, "launch-antigravity-zh.vbs");
  fs.writeFileSync(
    launcherPath,
    buildLauncherVbsContent({
      nodePath: process.execPath,
      cliPath,
      exePath: status.detection.exePath,
      dataDir: resolvedDataDir,
    }),
    "utf8"
  );

  const desktopDir = path.join(process.env.USERPROFILE || "", "Desktop");
  const shortcutPath = path.join(desktopDir, "Antigravity (中文启动).lnk");
  const psScript = [
    "$ws = New-Object -ComObject WScript.Shell;",
    `$sc = $ws.CreateShortcut('${shortcutPath.replace(/'/g, "''")}');`,
    "$sc.TargetPath = 'wscript.exe';",
    `$sc.Arguments = '//B //Nologo "${launcherPath.replace(/'/g, "''")}"';`,
    `$sc.IconLocation = '${status.detection.exePath.replace(/'/g, "''")},0';`,
    `$sc.WorkingDirectory = '${status.detection.installDir.replace(/'/g, "''")}';`,
    "$sc.Description = '启动 Antigravity（启动前自动检测并恢复中文汉化）';",
    "$sc.Save();",
  ].join(" ");

  try {
    execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript], {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return {
      ok: true,
      launcherPath,
      shortcutPath,
      message: `已创建桌面快捷方式：${shortcutPath}`,
    };
  } catch (error) {
    return {
      ok: false,
      launcherPath,
      message: `创建桌面快捷方式失败: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
