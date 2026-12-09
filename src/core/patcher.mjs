/**
 * Antigravity 2.0 简体中文汉化补丁编排器。
 *
 * 负责统筹状态查询、防降级安全备份、脚本语法预校验、ASAR 补丁注入、
 * 完整性验证以及一键无损还原，并统一处理 Windows 文件占用锁定错误。
 */

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import {
  MARKER_START,
  MARKER_END,
  MAIN_HOOK_REL_PATH,
  getCandidateInstallDirs,
  resolveClientPaths,
  detectInstallation,
  computeFileSha256,
} from "./detector.mjs";
import {
  parseAsarArchive,
  readAsarFile,
  hasAsarFile,
  repackAsarWithChanges,
} from "./asar.mjs";
import {
  stripInjectedBlock,
  injectIntoPreloadSource,
  injectIntoMainSource,
  buildPreloadRuntimeScript,
  buildMainHookScript,
} from "./runtime-builder.mjs";
import {
  resolveDataDir,
  loadUserConfig,
  saveUserConfig,
  loadPatchState,
  savePatchState,
  clearPatchState,
} from "./user-config.mjs";
import {
  getDictionaryStats,
  buildCompiledDictionary,
} from "../dictionaries/index.mjs";

// ---- 内部常量 ----//
const FORBIDDEN_SL2_PATTERN = /sl2/i;
const FILE_LOCK_ERROR_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

const PACKAGE_JSON_REL_PATH = "package.json";
const MAIN_ENTRY_REL_PATH = "dist/main.js";
const PRELOAD_ENTRY_REL_PATH = "dist/preload.js";

const _hookRelFromDist = path.posix.relative("dist", MAIN_HOOK_REL_PATH);
const MAIN_HOOK_REQUIRE_PATH = _hookRelFromDist.startsWith(".")
  ? _hookRelFromDist
  : `./${_hookRelFromDist}`;

const APPLY_FILE_LOCKED_MESSAGE =
  "无法写入 app.asar（文件正被运行中的 Antigravity.exe 占用或缺少目录写入权限）。请先完全退出 Antigravity 桌面客户端（含右下角托盘图标），再运行 agy-zh install 完成首次注入。";

const RESTORE_FILE_LOCKED_MESSAGE =
  "无法写入或还原 app.asar（文件正被运行中的 Antigravity.exe 占用或缺少目录写入权限）。请先完全退出 Antigravity 桌面客户端（含右下角托盘图标），再重新执行还原操作。";

// ---- 内部通用工具函数 ----//

/**
 * 规范化可选参数对象，防止传入 null 或非对象值导致解构报错。
 * @param {unknown} options 原始参数
 * @returns {Record<string, any>} 安全参数对象
 */
function normalizeOptions(options) {
  if (options && typeof options === "object" && !Array.isArray(options)) {
    return options;
  }
  return {};
}

/**
 * 判断路径是否命中受限关键字（严格禁止访问 *SL2* 相关路径）。
 * @param {unknown} targetPath 待检查路径
 * @returns {boolean} 是否属于受限路径
 */
function isForbiddenPath(targetPath) {
  return typeof targetPath === "string" && FORBIDDEN_SL2_PATTERN.test(targetPath);
}

/**
 * 判断错误是否为 Windows/POSIX 文件占用或权限锁定异常。
 * @param {unknown} error 捕获到的异常对象
 * @returns {boolean} 是否属于文件占用或权限异常
 */
function isFileLockError(error) {
  return Boolean(
    error &&
      typeof error === "object" &&
      typeof error.code === "string" &&
      FILE_LOCK_ERROR_CODES.has(error.code)
  );
}

/**
 * 安全检查指定路径是否为常规文件（自动拦截受限路径）。
 * @param {string} filePath 文件路径
 * @returns {boolean} 是否存在且为普通文件
 */
function safeIsFile(filePath) {
  if (!filePath || isForbiddenPath(filePath)) {
    return false;
  }
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * 根据显式参数与已保存配置确定目标客户端安装路径。
 * @param {unknown} explicitInstallDir 本次显式传入的安装目录
 * @param {Record<string, any>} userConfig 当前用户配置
 * @returns {string} 目标安装路径（空字符串表示自动探测）
 */
function resolveTargetInstallDir(explicitInstallDir, userConfig) {
  const explicit = typeof explicitInstallDir === "string" ? explicitInstallDir.trim() : "";
  const saved =
    userConfig && typeof userConfig.installDir === "string"
      ? userConfig.installDir.trim()
      : "";
  return explicit || saved || "";
}

/**
 * 不解析 app.asar 内容，仅定位客户端相关磁盘路径（用于损坏恢复或校验前置诊断）。
 * @param {string} targetInstallDir 目标安装目录或空字符串
 * @returns {ReturnType<typeof resolveClientPaths>} 路径集合或 null
 */
function resolvePathsWithoutParsing(targetInstallDir) {
  if (targetInstallDir) {
    if (isForbiddenPath(targetInstallDir)) {
      return null;
    }
    return resolveClientPaths(targetInstallDir);
  }

  const candidates = getCandidateInstallDirs();
  for (const dir of candidates) {
    if (isForbiddenPath(dir)) {
      continue;
    }
    const candidatePaths = resolveClientPaths(dir);
    if (
      candidatePaths &&
      (safeIsFile(candidatePaths.asarPath) || safeIsFile(candidatePaths.backupAsarPath))
    ) {
      return candidatePaths;
    }
  }
  return null;
}

/**
 * 安全调用安装探测函数，避免损坏的 app.asar 导致外层状态查询直接崩溃。
 * @param {string} targetInstallDir 目标安装目录
 * @returns {{ thrown: boolean, error: Error | null, detection: Record<string, any> | null }}
 */
function safeDetectInstallation(targetInstallDir) {
  try {
    return {
      thrown: false,
      error: null,
      detection: detectInstallation(targetInstallDir),
    };
  } catch (error) {
    return {
      thrown: true,
      error,
      detection: null,
    };
  }
}

/**
 * 当 app.asar 损坏导致探测异常时，构造统一的未就绪诊断结构。
 * @param {string} targetInstallDir 目标目录
 * @param {Error} error 捕获到的异常
 * @returns {Record<string, any>} 诊断信息对象
 */
function buildCorruptDetectionFallback(targetInstallDir, error) {
  const resolvedPaths = resolvePathsWithoutParsing(targetInstallDir);
  const errorMessage = error instanceof Error ? error.message : String(error);
  const base = resolvedPaths ? { ...resolvedPaths } : { searchedDirs: [] };
  return {
    found: false,
    ...base,
    corruptAsar: true,
    hasBackup: Boolean(resolvedPaths && safeIsFile(resolvedPaths.backupAsarPath)),
    reason: `检测到 app.asar 但解析失败: ${errorMessage}`,
  };
}

/**
 * 从已打开的 ASAR 归档中读取 UTF-8 文本文件内容。
 * @param {string} asarPath ASAR 文件路径
 * @param {string} relativePath 归档内部相对路径
 * @param {ReturnType<typeof parseAsarArchive> | null} [archive=null] 可选已解析归档对象
 * @returns {string} UTF-8 文本内容
 */
function readAsarUtf8(asarPath, relativePath, archive = null) {
  return readAsarFile(asarPath, relativePath, archive).toString("utf8");
}

/**
 * 扫描源码中汉化注入起止标记的分布情况并校验是否严格成对闭合。
 * @param {string} sourceCode 源码文本
 * @returns {{
 *   hasStart: boolean,
 *   hasEnd: boolean,
 *   startCount: number,
 *   endCount: number,
 *   balanced: boolean,
 *   hasMarkers: boolean,
 *   isProperlyPatched: boolean
 * }} 标记检查结果
 */
function inspectMarkersInSource(sourceCode) {
  if (typeof sourceCode !== "string" || !sourceCode) {
    return {
      hasStart: false,
      hasEnd: false,
      startCount: 0,
      endCount: 0,
      balanced: true,
      hasMarkers: false,
      isProperlyPatched: false,
    };
  }

  const startPositions = [];
  const endPositions = [];

  let cursor = 0;
  while (cursor < sourceCode.length) {
    const idx = sourceCode.indexOf(MARKER_START, cursor);
    if (idx === -1) {
      break;
    }
    startPositions.push(idx);
    cursor = idx + MARKER_START.length;
  }

  cursor = 0;
  while (cursor < sourceCode.length) {
    const idx = sourceCode.indexOf(MARKER_END, cursor);
    if (idx === -1) {
      break;
    }
    endPositions.push(idx);
    cursor = idx + MARKER_END.length;
  }

  const startCount = startPositions.length;
  const endCount = endPositions.length;
  let balanced = startCount === endCount;

  if (balanced) {
    for (let i = 0; i < startCount; i += 1) {
      const startPos = startPositions[i];
      const endPos = endPositions[i];
      if (endPos <= startPos) {
        balanced = false;
        break;
      }
      if (i + 1 < startCount && startPositions[i + 1] < endPos) {
        balanced = false;
        break;
      }
    }
  }

  const hasMarkers = startCount > 0 || endCount > 0;
  return {
    hasStart: startCount > 0,
    hasEnd: endCount > 0,
    startCount,
    endCount,
    balanced,
    hasMarkers,
    isProperlyPatched: startCount > 0 && balanced,
  };
}

/**
 * 使用 Node.js vm.Script 对 JavaScript 源码执行静态语法编译校验（不实际执行）。
 * @param {string} sourceCode JavaScript 源码
 * @param {string} filename 虚拟文件名（用于定位语法报错）
 * @returns {{ valid: boolean, error: Error | null }} 语法校验结果
 */
function validateJsSyntax(sourceCode, filename) {
  if (typeof sourceCode !== "string") {
    return {
      valid: false,
      error: new TypeError(`${filename} 内容不是有效字符串`),
    };
  }

  // 若脚本首行包含 shebang（#!），校验语法时先剥离该行并保留其余行号
  const scriptToCompile = sourceCode.startsWith("#!")
    ? sourceCode.replace(/^#![^\r\n]*/, "")
    : sourceCode;

  try {
    new vm.Script(scriptToCompile, { filename });
    return { valid: true, error: null };
  } catch (error) {
    return { valid: false, error };
  }
}

/**
 * 深度检查一个 ASAR 文件的版本、核心入口脚本以及汉化标记状态。
 * @param {string} asarPath 目标 ASAR 文件路径
 * @returns {{
 *   valid: boolean,
 *   error: string | null,
 *   archive: ReturnType<typeof parseAsarArchive> | null,
 *   appVersion: string | null,
 *   mainSource: string | null,
 *   preloadSource: string | null,
 *   mainMarkers: ReturnType<typeof inspectMarkersInSource> | null,
 *   preloadMarkers: ReturnType<typeof inspectMarkersInSource> | null,
 *   hookPresent: boolean,
 *   isClean: boolean
 * }} 检查摘要
 */
function inspectAsarPackageAndEntries(asarPath) {
  const emptyResult = {
    valid: false,
    error: null,
    archive: null,
    appVersion: null,
    mainSource: null,
    preloadSource: null,
    mainMarkers: null,
    preloadMarkers: null,
    hookPresent: false,
    isClean: false,
  };

  if (!safeIsFile(asarPath)) {
    return { ...emptyResult, error: `ASAR 文件不存在: ${asarPath}` };
  }

  let archive;
  try {
    archive = parseAsarArchive(asarPath);
  } catch (error) {
    return {
      ...emptyResult,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  let appVersion = null;
  if (hasAsarFile(asarPath, PACKAGE_JSON_REL_PATH, archive)) {
    try {
      const pkgText = readAsarUtf8(asarPath, PACKAGE_JSON_REL_PATH, archive);
      const pkg = JSON.parse(pkgText);
      if (pkg && typeof pkg.version === "string") {
        appVersion = pkg.version;
      }
    } catch {
      // package.json 异常时保持 appVersion 为 null
    }
  }

  if (
    !hasAsarFile(asarPath, MAIN_ENTRY_REL_PATH, archive) ||
    !hasAsarFile(asarPath, PRELOAD_ENTRY_REL_PATH, archive)
  ) {
    return {
      ...emptyResult,
      archive,
      appVersion,
      error: `ASAR 缺少关键入口脚本 (${MAIN_ENTRY_REL_PATH} 或 ${PRELOAD_ENTRY_REL_PATH})`,
    };
  }

  try {
    const mainSource = readAsarUtf8(asarPath, MAIN_ENTRY_REL_PATH, archive);
    const preloadSource = readAsarUtf8(asarPath, PRELOAD_ENTRY_REL_PATH, archive);
    const mainMarkers = inspectMarkersInSource(mainSource);
    const preloadMarkers = inspectMarkersInSource(preloadSource);
    const hookPresent = hasAsarFile(asarPath, MAIN_HOOK_REL_PATH, archive);
    const isClean = !mainMarkers.hasMarkers && !preloadMarkers.hasMarkers && !hookPresent;

    return {
      valid: true,
      error: null,
      archive,
      appVersion,
      mainSource,
      preloadSource,
      mainMarkers,
      preloadMarkers,
      hookPresent,
      isClean,
    };
  } catch (error) {
    return {
      ...emptyResult,
      archive,
      appVersion,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * 判断备份文件与当前客户端版本是否一致（若版本号均已知则要求严格相等）。
 * @param {string | null} backupVersion 备份包内版本号
 * @param {string | null} currentVersion 当前 app.asar 版本号
 * @returns {boolean} 是否可视为同版本备份
 */
function isBackupVersionMatching(backupVersion, currentVersion) {
  if (currentVersion === null && backupVersion === null) {
    return true;
  }
  return backupVersion === currentVersion;
}

/**
 * 生成同目录不冲突的临时文件路径（默认严格使用指定前缀后缀）。
 * @param {string} basePath 基准临时路径
 * @returns {string} 尚未被占用的临时文件路径
 */
function pickAvailableTempPath(basePath) {
  if (!fs.existsSync(basePath)) {
    return basePath;
  }
  let attempt = 1;
  while (attempt <= 32) {
    const candidate = `${basePath}.${attempt}`;
    if (!fs.existsSync(candidate)) {
      return candidate;
    }
    attempt += 1;
  }
  return `${basePath}.${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 使用临时文件中转原子复制文件，防止中途中断留下半截备份或目标文件。
 * @param {string} sourcePath 源文件路径
 * @param {string} targetPath 目标文件路径
 * @param {string} tempLabel 临时文件标签（如 "bak" 或 "restore"）
 */
function copyFileAtomicWithLabel(sourcePath, targetPath, tempLabel) {
  const baseTmpPath = `${targetPath}.${tempLabel}.${process.pid}.${Date.now()}`;
  const tmpPath = pickAvailableTempPath(baseTmpPath);
  let renamed = false;

  try {
    fs.copyFileSync(sourcePath, tmpPath);
    fs.renameSync(tmpPath, targetPath);
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // 清理临时文件失败不覆盖主异常
      }
    }
  }
}

/**
 * 将已打补丁的 ASAR 剥离注入块与 Hook 文件后生成干净备份 ASAR。
 * @param {string} sourceAsarPath 已打补丁的源 ASAR 路径
 * @param {string} backupAsarPath 目标干净备份 ASAR 路径
 * @param {string} cleanMainCode 剥离标记后的 main.js 源码
 * @param {string} cleanPreloadCode 剥离标记后的 preload.js 源码
 */
function buildCleanBackupFromPatchedAsar(
  sourceAsarPath,
  backupAsarPath,
  cleanMainCode,
  cleanPreloadCode
) {
  repackAsarWithChanges(sourceAsarPath, backupAsarPath, {
    upsertFiles: {
      [MAIN_ENTRY_REL_PATH]: cleanMainCode,
      [PRELOAD_ENTRY_REL_PATH]: cleanPreloadCode,
    },
    deleteFiles: [MAIN_HOOK_REL_PATH],
  });
}

// ---- 四大核心导出函数 ----//

/**
 * 获取当前客户端探测、用户配置、补丁状态、词库统计及启用词条数量的完整状态快照。
 *
 * @param {object} [options={}] 查询参数
 * @param {string} [options.installDir=""] 可选显式指定的 Antigravity 安装路径
 * @param {string} [options.dataDir=""] 可选自定义插件数据目录
 * @returns {{
 *   detection: Record<string, any>,
 *   userConfig: Record<string, any>,
 *   patchState: Record<string, any> | null,
 *   dictionaryStats: Record<string, any>,
 *   activeDictionary: {
 *     exactCount: number,
 *     patternCount: number,
 *     customCount: number,
 *     activeModuleCount: number
 *   },
 *   dataDir: string
 * }} 统一状态对象
 */
export function getFullStatus(options = {}) {
  const opts = normalizeOptions(options);
  const resolvedDataDir = resolveDataDir(typeof opts.dataDir === "string" ? opts.dataDir : "");
  const userConfig = loadUserConfig(resolvedDataDir);
  const targetDir = resolveTargetInstallDir(opts.installDir, userConfig);

  const detectOutcome = safeDetectInstallation(targetDir);
  const detection = detectOutcome.thrown
    ? buildCorruptDetectionFallback(targetDir, detectOutcome.error)
    : detectOutcome.detection;

  const patchState = loadPatchState(resolvedDataDir);
  const dictionaryStats = getDictionaryStats();
  const compiled = buildCompiledDictionary(userConfig);
  const updateInvalidated = Boolean(
    patchState && detection.found && !detection.isPatched
  );

  return {
    detection,
    userConfig,
    patchState,
    updateInvalidated,
    previousPatchedVersion: patchState?.appVersion || "",
    dictionaryStats,
    activeDictionary: {
      exactCount: compiled.exactCount,
      patternCount: compiled.patternCount,
      customCount: compiled.customCount,
      activeModuleCount: compiled.activeModuleCount,
    },
    dataDir: resolvedDataDir,
  };
}

/**
 * 安全备份原始 app.asar 并注入简体中文预加载运行时与主进程菜单 Hook。
 * 严格执行防降级备份策略：未打补丁的新版客户端会自动刷新 .bak；已打补丁则保留同版本干净 .bak。
 *
 * @param {object} [options={}] 执行参数
 * @param {string} [options.installDir=""] 可选显式指定的客户端安装目录
 * @param {string} [options.dataDir=""] 可选自定义插件数据目录
 * @param {boolean} [options.dryRun=false] 为 true 时仅构建并校验脚本语法，不修改任何磁盘文件
 * @param {boolean} [options.force=false] 为 true 时允许绕过 Electron ASAR 完整性校验熔断提示
 * @returns {Record<string, any>} 包含 ok、code、message 及详情的统一执行结果
 */
export function applyLocalization(options = {}) {
  const opts = normalizeOptions(options);
  const dryRun = Boolean(opts.dryRun);
  const force = Boolean(opts.force);
  const explicitInstallDir = typeof opts.installDir === "string" ? opts.installDir.trim() : "";

  const resolvedDataDir = resolveDataDir(typeof opts.dataDir === "string" ? opts.dataDir : "");
  const userConfig = loadUserConfig(resolvedDataDir);
  const targetDir = resolveTargetInstallDir(explicitInstallDir, userConfig);

  const detectOutcome = safeDetectInstallation(targetDir);
  if (detectOutcome.thrown) {
    const errMsg = detectOutcome.error instanceof Error
      ? detectOutcome.error.message
      : String(detectOutcome.error);
    return {
      ok: false,
      code: "CORRUPT_ASAR",
      message: `无法解析客户端 app.asar：${errMsg}`,
      detection: buildCorruptDetectionFallback(targetDir, detectOutcome.error),
    };
  }

  const detection = detectOutcome.detection;
  if (!detection.found) {
    return {
      ok: false,
      code: "NOT_FOUND",
      message: detection.reason || "未检测到 Antigravity 安装目录，请手动指定客户端路径。",
      detection,
    };
  }

  if (detection.fuses?.asarIntegrityEnabled && !force) {
    return {
      ok: false,
      code: "FUSE_LOCKED",
      message:
        "检测到客户端启用了 Electron ASAR 完整性校验熔断开关，为防止客户端无法启动已中止修改（如需强制执行请传入 force: true）。",
      detection,
    };
  }

  // 检查当前 app.asar 结构，并规划防降级备份与源码基准源
  const currentInfo = inspectAsarPackageAndEntries(detection.asarPath);
  if (!currentInfo.valid) {
    return {
      ok: false,
      code: "INVALID_ASAR_STRUCTURE",
      message: currentInfo.error || "app.asar 结构无效，缺少必要的入口文件。",
      detection,
    };
  }

  let backupStrategy = "copy_clean_current";
  let sourceAsarForRepack = detection.asarPath;
  let cleanMainCode = "";
  let cleanPreloadCode = "";

  if (!detection.isPatched && currentInfo.isClean) {
    // 情况 1：当前 app.asar 为未打补丁的干净原版（含客户端自动升级覆盖后的场景）
    // 无论旧 app.asar.bak 是否存在，都必须用当前干净版本刷新备份以防还原降级
    backupStrategy = "copy_clean_current";
    cleanMainCode = currentInfo.mainSource;
    cleanPreloadCode = currentInfo.preloadSource;
    sourceAsarForRepack = dryRun ? detection.asarPath : detection.backupAsarPath;
  } else {
    // 情况 2：当前 app.asar 已打补丁（或存在残余注入标记）
    const backupInfo = detection.hasBackup
      ? inspectAsarPackageAndEntries(detection.backupAsarPath)
      : null;

    const canReuseBackup = Boolean(
      backupInfo &&
        backupInfo.valid &&
        backupInfo.isClean &&
        isBackupVersionMatching(backupInfo.appVersion, currentInfo.appVersion)
    );

    if (canReuseBackup) {
      // 存在同版本且干净的 app.asar.bak：保留不覆盖，并直接以其作为干净源码基准
      backupStrategy = "reuse_existing_backup";
      cleanMainCode = backupInfo.mainSource;
      cleanPreloadCode = backupInfo.preloadSource;
      sourceAsarForRepack = detection.backupAsarPath;
    } else {
      // 无可用干净备份（缺失、损坏、版本不一致或含残留标记）：从当前源码剥离补丁生成干净基准
      backupStrategy = "rebuild_clean_backup";
      cleanMainCode = stripInjectedBlock(currentInfo.mainSource);
      cleanPreloadCode = stripInjectedBlock(currentInfo.preloadSource);
      sourceAsarForRepack = dryRun ? detection.asarPath : detection.backupAsarPath;
    }
  }

  // 构建注入脚本并与干净入口源码拼接
  let preloadPayloadCode;
  let mainHookCode;
  let nextPreloadCode;
  let nextMainCode;

  try {
    preloadPayloadCode = buildPreloadRuntimeScript(userConfig);
    mainHookCode = buildMainHookScript({ dataDir: resolvedDataDir });
    nextPreloadCode = injectIntoPreloadSource(cleanPreloadCode, preloadPayloadCode);
    nextMainCode = injectIntoMainSource(cleanMainCode, MAIN_HOOK_REQUIRE_PATH);
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      code: "BUILD_RUNTIME_FAILED",
      message: `构建注入脚本失败：${errMsg}`,
    };
  }

  // 写入前执行 JS 语法预校验，确保生成的脚本 100% 可编译通过
  const preloadSyntax = validateJsSyntax(nextPreloadCode, PRELOAD_ENTRY_REL_PATH);
  if (!preloadSyntax.valid) {
    return {
      ok: false,
      code: "SYNTAX_CHECK_FAILED",
      message: `预加载注入脚本语法预校验失败 (${PRELOAD_ENTRY_REL_PATH})：${preloadSyntax.error?.message || "未知语法错误"}`,
    };
  }

  const hookSyntax = validateJsSyntax(mainHookCode, MAIN_HOOK_REL_PATH);
  if (!hookSyntax.valid) {
    return {
      ok: false,
      code: "SYNTAX_CHECK_FAILED",
      message: `主进程 Hook 脚本语法预校验失败 (${MAIN_HOOK_REL_PATH})：${hookSyntax.error?.message || "未知语法错误"}`,
    };
  }

  const mainSyntax = validateJsSyntax(nextMainCode, MAIN_ENTRY_REL_PATH);
  if (!mainSyntax.valid) {
    return {
      ok: false,
      code: "SYNTAX_CHECK_FAILED",
      message: `主进程入口注入脚本语法预校验失败 (${MAIN_ENTRY_REL_PATH})：${mainSyntax.error?.message || "未知语法错误"}`,
    };
  }

  const preview = {
    preloadBytes: Buffer.byteLength(nextPreloadCode, "utf8"),
    mainBytes: Buffer.byteLength(nextMainCode, "utf8"),
    hookBytes: Buffer.byteLength(mainHookCode, "utf8"),
  };

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      code: "DRY_RUN_OK",
      message: "预检通过（未写入磁盘）",
      installDir: detection.installDir,
      appVersion: detection.appVersion,
      backupStrategy,
      preview,
    };
  }

  // 第一阶段落盘：按选定策略生成或刷新干净的 app.asar.bak
  try {
    if (backupStrategy === "copy_clean_current") {
      copyFileAtomicWithLabel(detection.asarPath, detection.backupAsarPath, "bak");
    } else if (backupStrategy === "rebuild_clean_backup") {
      buildCleanBackupFromPatchedAsar(
        detection.asarPath,
        detection.backupAsarPath,
        cleanMainCode,
        cleanPreloadCode
      );
    }

    // 第二阶段落盘：以干净基准源流式重打包 app.asar
    repackAsarWithChanges(sourceAsarForRepack, detection.asarPath, {
      upsertFiles: {
        [PRELOAD_ENTRY_REL_PATH]: nextPreloadCode,
        [MAIN_ENTRY_REL_PATH]: nextMainCode,
        [MAIN_HOOK_REL_PATH]: mainHookCode,
      },
    });
  } catch (error) {
    if (isFileLockError(error)) {
      return {
        ok: false,
        code: "FILE_LOCKED",
        message: APPLY_FILE_LOCKED_MESSAGE,
        errorCode: error.code,
        detail: error.message,
      };
    }
    const errMsg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      code: "APPLY_FAILED",
      message: `写入汉化补丁失败：${errMsg}`,
      detail: errMsg,
    };
  }

  // 若显式传入了有效安装路径，自动记忆到用户配置中方便后续调用
  if (explicitInstallDir) {
    saveUserConfig({ installDir: detection.installDir }, resolvedDataDir);
  }

  // 计算原版备份与汉化产物的 SHA-256 摘要并持久化补丁状态
  const compiled = buildCompiledDictionary(userConfig);
  const originalSha256 = safeIsFile(detection.backupAsarPath)
    ? computeFileSha256(detection.backupAsarPath)
    : "";
  const patchedSha256 = computeFileSha256(detection.asarPath);

  const patchState = savePatchState(
    {
      patchedAt: new Date().toISOString(),
      appVersion: detection.appVersion || "",
      installDir: detection.installDir,
      asarPath: detection.asarPath,
      backupAsarPath: detection.backupAsarPath,
      originalSha256,
      patchedSha256,
      dictionaryCount: compiled.exactCount,
    },
    resolvedDataDir
  );

  // 落盘后执行完整性与语法校验
  const verification = verifyLocalization({
    installDir: detection.installDir,
    dataDir: resolvedDataDir,
  });

  if (!verification.ok) {
    return {
      ok: false,
      code: "VERIFY_FAILED",
      message: verification.message,
      verification,
      patchState,
    };
  }

  const status = getFullStatus({
    installDir: detection.installDir,
    dataDir: resolvedDataDir,
  });

  return {
    ok: true,
    code: "APPLIED",
    message: `汉化补丁注入成功（版本 ${detection.appVersion || "未知"}，已启用 ${compiled.exactCount} 条精确词条）。请完全退出并重启 Antigravity 桌面客户端使其生效。`,
    backupStrategy,
    verification,
    patchState,
    status,
  };
}

/**
 * 一键无损还原客户端至英文原版状态。
 * 优先使用干净且版本一致的 app.asar.bak 原子覆盖还原；否则从已注入文件剥离标记并移除 Hook。
 *
 * @param {object} [options={}] 还原参数
 * @param {string} [options.installDir=""] 可选显式指定的客户端安装目录
 * @param {string} [options.dataDir=""] 可选自定义插件数据目录
 * @param {boolean} [options.keepBackup=false] 为 true 时还原后保留 app.asar.bak
 * @returns {Record<string, any>} 包含 ok、code、message 的统一执行结果
 */
export function restoreLocalization(options = {}) {
  const opts = normalizeOptions(options);
  const keepBackup = Boolean(opts.keepBackup);
  const explicitInstallDir = typeof opts.installDir === "string" ? opts.installDir.trim() : "";

  const resolvedDataDir = resolveDataDir(typeof opts.dataDir === "string" ? opts.dataDir : "");
  const userConfig = loadUserConfig(resolvedDataDir);
  const targetDir = resolveTargetInstallDir(explicitInstallDir, userConfig);

  const detectOutcome = safeDetectInstallation(targetDir);
  let targetPaths = null;
  let detection = null;

  if (!detectOutcome.thrown) {
    detection = detectOutcome.detection;
    if (!detection.found) {
      targetPaths = resolvePathsWithoutParsing(targetDir);
      if (!targetPaths || !safeIsFile(targetPaths.backupAsarPath)) {
        return {
          ok: false,
          code: "NOT_FOUND",
          message: detection.reason || "未检测到 Antigravity 安装目录，无法执行还原。",
          detection,
        };
      }
    } else {
      targetPaths = detection;
    }
  } else {
    // 若 app.asar 已损坏但存在完好的 app.asar.bak，仍允许执行灾难恢复还原
    targetPaths = resolvePathsWithoutParsing(targetDir);
    if (!targetPaths || !safeIsFile(targetPaths.backupAsarPath)) {
      return {
        ok: false,
        code: "CORRUPT_ASAR",
        message: `app.asar 损坏且未找到可用备份：${detectOutcome.error?.message || "未知错误"}`,
      };
    }
  }

  const asarPath = targetPaths.asarPath;
  const backupAsarPath = targetPaths.backupAsarPath;
  const hasBackup = safeIsFile(backupAsarPath);
  const currentInfo = safeIsFile(asarPath) ? inspectAsarPackageAndEntries(asarPath) : null;
  const backupInfo = hasBackup ? inspectAsarPackageAndEntries(backupAsarPath) : null;

  const currentVersion = currentInfo && currentInfo.valid ? currentInfo.appVersion : null;
  const currentHasAnyPatch = Boolean(
    (detection && (detection.isPatched || detection.mainPatched || detection.preloadPatched || detection.hookFilePresent)) ||
      (currentInfo && currentInfo.valid && !currentInfo.isClean)
  );

  // 判断是否存在干净且与当前客户端版本一致（或当前 app.asar 已损坏无法读取版本）的备份
  const backupUsable = Boolean(
    backupInfo &&
      backupInfo.valid &&
      backupInfo.isClean &&
      (!currentInfo || !currentInfo.valid || isBackupVersionMatching(backupInfo.appVersion, currentVersion))
  );

  // 场景 A：存在干净且版本一致的备份，直接原子复制覆盖还原
  if (backupUsable) {
    try {
      restoreBackupAtomicSync(backupAsarPath, asarPath);
      if (!keepBackup && safeIsFile(backupAsarPath)) {
        fs.unlinkSync(backupAsarPath);
      }
    } catch (error) {
      if (isFileLockError(error)) {
        return {
          ok: false,
          code: "FILE_LOCKED",
          message: RESTORE_FILE_LOCKED_MESSAGE,
          errorCode: error.code,
          detail: error.message,
        };
      }
      const errMsg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        code: "RESTORE_FAILED",
        message: `使用备份还原 app.asar 失败：${errMsg}`,
        detail: errMsg,
      };
    }

    clearPatchState(resolvedDataDir);
    const verification = verifyLocalization({
      installDir: targetPaths.installDir,
      dataDir: resolvedDataDir,
    });

    return {
      ok: true,
      code: "RESTORED",
      method: "backup",
      message: "已通过原版备份成功无损还原为英文原版客户端。请完全退出并重启 Antigravity 桌面客户端使其生效。",
      keptBackup: keepBackup,
      verification,
    };
  }

  // 场景 B：无可用同版本干净备份，但当前 app.asar 含有汉化补丁，执行无损标记剥离
  if (currentHasAnyPatch && currentInfo && currentInfo.valid) {
    const cleanMain = stripInjectedBlock(currentInfo.mainSource);
    const cleanPreload = stripInjectedBlock(currentInfo.preloadSource);

    try {
      repackAsarWithChanges(asarPath, asarPath, {
        upsertFiles: {
          [PRELOAD_ENTRY_REL_PATH]: cleanPreload,
          [MAIN_ENTRY_REL_PATH]: cleanMain,
        },
        deleteFiles: [MAIN_HOOK_REL_PATH],
      });

      if (!keepBackup && hasBackup) {
        fs.unlinkSync(backupAsarPath);
      }
    } catch (error) {
      if (isFileLockError(error)) {
        return {
          ok: false,
          code: "FILE_LOCKED",
          message: RESTORE_FILE_LOCKED_MESSAGE,
          errorCode: error.code,
          detail: error.message,
        };
      }
      const errMsg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        code: "RESTORE_FAILED",
        message: `剥离汉化补丁失败：${errMsg}`,
        detail: errMsg,
      };
    }

    clearPatchState(resolvedDataDir);
    const verification = verifyLocalization({
      installDir: targetPaths.installDir,
      dataDir: resolvedDataDir,
    });

    return {
      ok: true,
      code: "RESTORED",
      method: "strip",
      message: "已无损剥离全部汉化注入代码与 Hook 文件并还原为英文原版。请完全退出并重启 Antigravity 桌面客户端使其生效。",
      keptBackup: keepBackup,
      verification,
    };
  }

  // 场景 C：客户端自身已处于干净原版状态，且不存在需要还原的同版本备份
  // 若存在旧版本遗留备份且未要求保留，则顺便清理，避免后续误解
  if (hasBackup && !keepBackup) {
    try {
      fs.unlinkSync(backupAsarPath);
    } catch {
      // 清理过期备份失败不影响已干净状态返回
    }
  }
  clearPatchState(resolvedDataDir);

  return {
    ok: true,
    code: "ALREADY_CLEAN",
    message: "当前客户端已是英文原版状态，无需还原。",
  };
}

/**
 * 通过复制临时文件并原子重命名还原 app.asar，命名严格遵循
 * `${asarPath}.restore.${process.pid}.${Date.now()}` 约定。
 * @param {string} backupAsarPath 备份文件路径
 * @param {string} asarPath 目标 app.asar 路径
 */
function restoreBackupAtomicSync(backupAsarPath, asarPath) {
  copyFileAtomicWithLabel(backupAsarPath, asarPath, "restore");
}

/**
 * 校验目标客户端 app.asar 的文件存在性、ASAR 头部格式、关键入口可读性、
 * JavaScript 语法合法性及汉化注入标记成对闭合状态。
 *
 * @param {object} [options={}] 校验参数
 * @param {string} [options.installDir=""] 可选显式指定的客户端安装目录
 * @param {string} [options.dataDir=""] 可选自定义插件数据目录
 * @returns {{
 *   ok: boolean,
 *   isPatched: boolean,
 *   checks: Array<{ name: string, passed: boolean, detail: string }>,
 *   message: string
 * }} 详细校验结果
 */
export function verifyLocalization(options = {}) {
  const opts = normalizeOptions(options);
  const resolvedDataDir = resolveDataDir(typeof opts.dataDir === "string" ? opts.dataDir : "");
  const userConfig = loadUserConfig(resolvedDataDir);
  const targetDir = resolveTargetInstallDir(opts.installDir, userConfig);

  const checks = [];
  const resolvedPaths = resolvePathsWithoutParsing(targetDir);

  if (!resolvedPaths || !safeIsFile(resolvedPaths.asarPath)) {
    const missingDetail = resolvedPaths
      ? `未找到 ASAR 文件: ${resolvedPaths.asarPath}`
      : "未检测到 Antigravity 安装目录";
    checks.push({
      name: "asar_exists",
      passed: false,
      detail: missingDetail,
    });
    return {
      ok: false,
      isPatched: false,
      checks,
      message: `校验失败：${missingDetail}`,
    };
  }

  const asarPath = resolvedPaths.asarPath;
  const asarStat = fs.statSync(asarPath);
  checks.push({
    name: "asar_exists",
    passed: asarStat.size > 0,
    detail: `存在 (${asarPath}, ${asarStat.size} 字节)`,
  });

  if (asarStat.size <= 0) {
    return {
      ok: false,
      isPatched: false,
      checks,
      message: "校验失败：app.asar 文件大小为空。",
    };
  }

  let archive;
  try {
    archive = parseAsarArchive(asarPath);
    checks.push({
      name: "asar_header",
      passed: true,
      detail: `Pickle/JSON 头部解析正常 (dataOffset=${archive.dataOffset}, jsonBytes=${archive.jsonByteLength})`,
    });
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    checks.push({
      name: "asar_header",
      passed: false,
      detail: `头部解析失败: ${errMsg}`,
    });
    return {
      ok: false,
      isPatched: false,
      checks,
      message: `校验失败：ASAR 头部损坏 (${errMsg})`,
    };
  }

  // 1. 校验 package.json 可读且 JSON 合法
  if (!hasAsarFile(asarPath, PACKAGE_JSON_REL_PATH, archive)) {
    checks.push({
      name: "package_json",
      passed: false,
      detail: `缺失 ${PACKAGE_JSON_REL_PATH}`,
    });
  } else {
    try {
      const pkgText = readAsarUtf8(asarPath, PACKAGE_JSON_REL_PATH, archive);
      const pkgObj = JSON.parse(pkgText);
      const isValidObj = Boolean(pkgObj && typeof pkgObj === "object" && !Array.isArray(pkgObj));
      checks.push({
        name: "package_json",
        passed: isValidObj,
        detail: isValidObj
          ? `解析正常 (version=${pkgObj.version || "未知"})`
          : "package.json 根节点不是合法 JSON 对象",
      });
    } catch (error) {
      checks.push({
        name: "package_json",
        passed: false,
        detail: `JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  // 2. 读取并编译校验 dist/main.js
  let mainSource = null;
  if (!hasAsarFile(asarPath, MAIN_ENTRY_REL_PATH, archive)) {
    checks.push({
      name: "dist_main_js",
      passed: false,
      detail: `缺失 ${MAIN_ENTRY_REL_PATH}`,
    });
  } else {
    try {
      mainSource = readAsarUtf8(asarPath, MAIN_ENTRY_REL_PATH, archive);
      const mainSyntax = validateJsSyntax(mainSource, MAIN_ENTRY_REL_PATH);
      checks.push({
        name: "dist_main_js",
        passed: mainSyntax.valid,
        detail: mainSyntax.valid
          ? `读取与语法校验通过 (${Buffer.byteLength(mainSource, "utf8")} 字节)`
          : `语法校验失败: ${mainSyntax.error?.message || "未知错误"}`,
      });
    } catch (error) {
      checks.push({
        name: "dist_main_js",
        passed: false,
        detail: `读取失败: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  // 3. 读取并编译校验 dist/preload.js
  let preloadSource = null;
  if (!hasAsarFile(asarPath, PRELOAD_ENTRY_REL_PATH, archive)) {
    checks.push({
      name: "dist_preload_js",
      passed: false,
      detail: `缺失 ${PRELOAD_ENTRY_REL_PATH}`,
    });
  } else {
    try {
      preloadSource = readAsarUtf8(asarPath, PRELOAD_ENTRY_REL_PATH, archive);
      const preloadSyntax = validateJsSyntax(preloadSource, PRELOAD_ENTRY_REL_PATH);
      checks.push({
        name: "dist_preload_js",
        passed: preloadSyntax.valid,
        detail: preloadSyntax.valid
          ? `读取与语法校验通过 (${Buffer.byteLength(preloadSource, "utf8")} 字节)`
          : `语法校验失败: ${preloadSyntax.error?.message || "未知错误"}`,
      });
    } catch (error) {
      checks.push({
        name: "dist_preload_js",
        passed: false,
        detail: `读取失败: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  // 4. 校验两处注入标记成对闭合与主进程 Hook 文件
  const mainMarkers = inspectMarkersInSource(mainSource || "");
  const preloadMarkers = inspectMarkersInSource(preloadSource || "");
  const hookExists = hasAsarFile(asarPath, MAIN_HOOK_REL_PATH, archive);

  const isPatched = Boolean(
    mainMarkers.isProperlyPatched && preloadMarkers.isProperlyPatched && hookExists
  );

  if (!mainMarkers.hasMarkers && !preloadMarkers.hasMarkers && !hookExists) {
    checks.push({
      name: "patch_markers",
      passed: true,
      detail: "未检测到汉化注入标记与 Hook 文件，处于英文原版状态",
    });
  } else {
    const markerIssues = [];
    if (!mainMarkers.hasMarkers) {
      markerIssues.push(`${MAIN_ENTRY_REL_PATH} 缺少注入标记`);
    } else if (!mainMarkers.balanced) {
      markerIssues.push(
        `${MAIN_ENTRY_REL_PATH} 注入标记未成对闭合 (start=${mainMarkers.startCount}, end=${mainMarkers.endCount})`
      );
    }

    if (!preloadMarkers.hasMarkers) {
      markerIssues.push(`${PRELOAD_ENTRY_REL_PATH} 缺少注入标记`);
    } else if (!preloadMarkers.balanced) {
      markerIssues.push(
        `${PRELOAD_ENTRY_REL_PATH} 注入标记未成对闭合 (start=${preloadMarkers.startCount}, end=${preloadMarkers.endCount})`
      );
    }

    if (!hookExists) {
      markerIssues.push(`缺少主进程 Hook 文件 ${MAIN_HOOK_REL_PATH}`);
    }

    checks.push({
      name: "patch_markers",
      passed: markerIssues.length === 0,
      detail:
        markerIssues.length === 0
          ? `${MAIN_ENTRY_REL_PATH} 与 ${PRELOAD_ENTRY_REL_PATH} 注入标记均成对闭合`
          : markerIssues.join("；"),
    });

    // 若处于已打补丁或半打补丁状态，额外校验 dist/zh-cn/main-hook.js 可读性与语法
    if (!hookExists) {
      checks.push({
        name: "main_hook_js",
        passed: false,
        detail: `缺少 ${MAIN_HOOK_REL_PATH}`,
      });
    } else {
      try {
        const hookSource = readAsarUtf8(asarPath, MAIN_HOOK_REL_PATH, archive);
        const hookSyntax = validateJsSyntax(hookSource, MAIN_HOOK_REL_PATH);
        checks.push({
          name: "main_hook_js",
          passed: hookSyntax.valid,
          detail: hookSyntax.valid
            ? `存在且语法校验通过 (${Buffer.byteLength(hookSource, "utf8")} 字节)`
            : `语法校验失败: ${hookSyntax.error?.message || "未知错误"}`,
        });
      } catch (error) {
        checks.push({
          name: "main_hook_js",
          passed: false,
          detail: `读取失败: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  }

  const allPassed = checks.every((item) => item.passed);
  let message;
  if (allPassed) {
    message = isPatched
      ? "校验通过：汉化补丁已完整注入，ASAR 结构、注入标记与脚本语法均正常。"
      : "校验通过：当前客户端处于英文原版状态，ASAR 结构与关键脚本语法均正常。";
  } else {
    const failedSummary = checks
      .filter((item) => !item.passed)
      .map((item) => `${item.name}(${item.detail})`)
      .join("；");
    message = `校验未通过：${failedSummary}`;
  }

  return {
    ok: allPassed,
    isPatched,
    checks,
    message,
  };
}
