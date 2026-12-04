/**
 * 用户持久化配置与补丁状态管理模块。
 * 负责数据目录解析、用户汉化配置读写、词条与模块开关维护，以及 patch-state.json 状态持久化。
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const UNEXPANDED_TEMPLATE_PATTERN = /\$\{[^}]+\}/;
const FORBIDDEN_PATH_PATTERN = /sl2/i;

const DEFAULT_ENABLED_MODULES = Object.freeze({
  sidebar: true,
  chat: true,
  settings: true,
  permissions: true,
  models: true,
  customizations: true,
  electron: true,
  patterns: true,
});

export const VALID_MODULE_IDS = Object.freeze(Object.keys(DEFAULT_ENABLED_MODULES));

/**
 * 判断值是否为普通键值对象（排除 null 与数组）。
 * @param {unknown} value 待检查值
 * @returns {boolean} 是否为普通对象
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 规范化候选目录字符串，过滤空串及未展开的模板占位符（如 "${PLUGIN_DATA}"）。
 * @param {unknown} rawDir 原始目录输入
 * @returns {string} 有效的目录文本；无效时返回空字符串
 */
function sanitizeDirCandidate(rawDir) {
  if (typeof rawDir !== "string") {
    return "";
  }
  const trimmed = rawDir.trim();
  if (!trimmed || UNEXPANDED_TEMPLATE_PATTERN.test(trimmed)) {
    return "";
  }
  return trimmed;
}

/**
 * 校验目标路径不包含受限关键字，防止读写违规目录。
 * @param {string} targetPath 待校验路径
 * @returns {string} 校验通过的规范化路径
 */
function assertSafePath(targetPath) {
  if (FORBIDDEN_PATH_PATTERN.test(targetPath)) {
    throw new Error(`拒绝访问受限路径: ${targetPath}`);
  }
  return targetPath;
}

/**
 * 规范化自定义词条覆盖表，仅保留键值均为非空字符串的条目。
 * @param {unknown} rawOverrides 原始词条映射
 * @returns {Record<string, string>} 清洗后的词条映射
 */
function normalizeCustomOverrides(rawOverrides) {
  if (!isPlainObject(rawOverrides)) {
    return {};
  }
  const normalized = {};
  for (const [sourceText, translatedText] of Object.entries(rawOverrides)) {
    if (typeof sourceText !== "string" || typeof translatedText !== "string") {
      continue;
    }
    const cleanSource = sourceText.trim();
    const cleanTarget = translatedText.trim();
    if (cleanSource && cleanTarget) {
      normalized[cleanSource] = cleanTarget;
    }
  }
  return normalized;
}

/**
 * 规范化排除选择器列表，仅保留去重后的非空字符串数组。
 * @param {unknown} rawSelectors 原始选择器数组
 * @returns {string[]} 清洗后的选择器列表
 */
function normalizeExcludedSelectors(rawSelectors) {
  if (!Array.isArray(rawSelectors)) {
    return [];
  }
  const seen = new Set();
  const normalized = [];
  for (const item of rawSelectors) {
    if (typeof item !== "string") {
      continue;
    }
    const cleanSelector = item.trim();
    if (cleanSelector && !seen.has(cleanSelector)) {
      seen.add(cleanSelector);
      normalized.push(cleanSelector);
    }
  }
  return normalized;
}

/**
 * 深度合并模块启用开关，确保所有已知模块都有明确的布尔值。
 * @param {Record<string, boolean>} baseModules 基础模块开关
 * @param {unknown} incomingModules 待合并的模块开关对象
 * @returns {Record<string, boolean>} 合并后的模块开关
 */
function mergeEnabledModules(baseModules, incomingModules) {
  const merged = { ...baseModules };
  if (!isPlainObject(incomingModules)) {
    return merged;
  }
  for (const moduleId of VALID_MODULE_IDS) {
    if (typeof incomingModules[moduleId] === "boolean") {
      merged[moduleId] = incomingModules[moduleId];
    }
  }
  return merged;
}

/**
 * 尝试将损坏的 JSON 文件备份为 .corrupt 文件，避免后续写入直接覆盖现场。
 * @param {string} filePath 损坏文件路径
 */
function backupCorruptFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) {
      return;
    }
    const backupPath = assertSafePath(`${filePath}.corrupt.${Date.now()}`);
    fs.copyFileSync(filePath, backupPath);
  } catch {
    // 备份失败时不影响默认配置回退流程
  }
}

/**
 * 以临时文件写入再原子重命名的方式保存 JSON，降低并发读写损坏风险。
 * @param {string} filePath 目标文件路径
 * @param {unknown} payload 待序列化的数据对象
 */
function writeJsonAtomic(filePath, payload) {
  assertSafePath(filePath);
  const dirPath = assertSafePath(path.dirname(filePath));
  fs.mkdirSync(dirPath, { recursive: true });

  const tmpPath = assertSafePath(`${filePath}.tmp.${process.pid}.${Date.now()}`);
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;

  try {
    fs.writeFileSync(tmpPath, serialized, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // 忽略清理临时文件时的次生错误
    }
    throw error;
  }
}

/**
 * 解析汉化套件数据目录路径。
 * 优先级：显式传入 customDataDir -> 环境变量 AGY_ZH_DATA_DIR -> ~/.gemini/antigravity-chinese。
 * 会自动过滤未展开的模板字符串（如 "${PLUGIN_DATA}"），并禁止返回匹配 /sl2/i 的路径。
 * @param {string} [customDataDir=""] 显式指定的数据目录
 * @returns {string} 解析后的绝对目录路径
 */
export function resolveDataDir(customDataDir = "") {
  const explicitDir = sanitizeDirCandidate(customDataDir);
  const envDir = sanitizeDirCandidate(process.env.AGY_ZH_DATA_DIR);
  const fallbackDir = path.join(os.homedir(), ".gemini", "antigravity-chinese");

  const selectedDir = explicitDir || envDir || fallbackDir;
  const resolvedDir = path.resolve(selectedDir);
  return assertSafePath(resolvedDir);
}

/**
 * 生成默认的用户配置对象。
 * @returns {object} 包含完整默认字段的用户配置
 */
export function createDefaultUserConfig() {
  return {
    enabled: true,
    installDir: "",
    translateAttributes: true,
    enableNativeMenuZh: true,
    enabledModules: { ...DEFAULT_ENABLED_MODULES },
    customOverrides: {},
    excludedSelectors: [],
    updatedAt: new Date().toISOString(),
  };
}

/**
 * 获取用户配置文件（user-config.json）的完整路径。
 * @param {string} [customDataDir=""] 显式指定的数据目录
 * @returns {string} 配置文件路径
 */
export function getUserConfigPath(customDataDir = "") {
  return assertSafePath(path.join(resolveDataDir(customDataDir), "user-config.json"));
}

/**
 * 读取并校验用户配置；文件不存在或内容损坏时安全回退到默认配置。
 * @param {string} [customDataDir=""] 显式指定的数据目录
 * @returns {object} 校验与合并后的完整用户配置
 */
export function loadUserConfig(customDataDir = "") {
  const configPath = getUserConfigPath(customDataDir);
  const defaults = createDefaultUserConfig();

  if (!fs.existsSync(configPath)) {
    return defaults;
  }

  let parsed;
  try {
    const rawText = fs.readFileSync(configPath, "utf8");
    parsed = JSON.parse(rawText);
  } catch (error) {
    backupCorruptFile(configPath);
    console.warn(`[antigravity-chinese] 配置文件解析失败，已回退默认配置: ${error.message}`);
    return defaults;
  }

  if (!isPlainObject(parsed)) {
    backupCorruptFile(configPath);
    console.warn("[antigravity-chinese] 配置文件根结构非法，已回退默认配置");
    return defaults;
  }

  return {
    enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : defaults.enabled,
    installDir: typeof parsed.installDir === "string" ? parsed.installDir.trim() : defaults.installDir,
    translateAttributes:
      typeof parsed.translateAttributes === "boolean"
        ? parsed.translateAttributes
        : defaults.translateAttributes,
    enableNativeMenuZh:
      typeof parsed.enableNativeMenuZh === "boolean"
        ? parsed.enableNativeMenuZh
        : defaults.enableNativeMenuZh,
    enabledModules: mergeEnabledModules(defaults.enabledModules, parsed.enabledModules),
    customOverrides: normalizeCustomOverrides(parsed.customOverrides),
    excludedSelectors: normalizeExcludedSelectors(parsed.excludedSelectors),
    updatedAt:
      typeof parsed.updatedAt === "string" && parsed.updatedAt.trim()
        ? parsed.updatedAt.trim()
        : defaults.updatedAt,
  };
}

/**
 * 合并并原子保存用户配置，自动刷新 updatedAt 时间戳。
 * @param {object} patchOrConfig 待更新的部分字段或完整配置对象
 * @param {string} [customDataDir=""] 显式指定的数据目录
 * @returns {object} 保存后的最新完整配置
 */
export function saveUserConfig(patchOrConfig, customDataDir = "") {
  if (!isPlainObject(patchOrConfig)) {
    throw new TypeError("patchOrConfig 必须为普通对象");
  }

  const current = loadUserConfig(customDataDir);
  const nextConfig = {
    enabled:
      typeof patchOrConfig.enabled === "boolean" ? patchOrConfig.enabled : current.enabled,
    installDir:
      typeof patchOrConfig.installDir === "string"
        ? patchOrConfig.installDir.trim()
        : current.installDir,
    translateAttributes:
      typeof patchOrConfig.translateAttributes === "boolean"
        ? patchOrConfig.translateAttributes
        : current.translateAttributes,
    enableNativeMenuZh:
      typeof patchOrConfig.enableNativeMenuZh === "boolean"
        ? patchOrConfig.enableNativeMenuZh
        : current.enableNativeMenuZh,
    enabledModules: mergeEnabledModules(current.enabledModules, patchOrConfig.enabledModules),
    customOverrides: isPlainObject(patchOrConfig.customOverrides)
      ? normalizeCustomOverrides(patchOrConfig.customOverrides)
      : current.customOverrides,
    excludedSelectors: Array.isArray(patchOrConfig.excludedSelectors)
      ? normalizeExcludedSelectors(patchOrConfig.excludedSelectors)
      : current.excludedSelectors,
    updatedAt: new Date().toISOString(),
  };

  const configPath = getUserConfigPath(customDataDir);
  writeJsonAtomic(configPath, nextConfig);
  return nextConfig;
}

/**
 * 新增或更新单条用户自定义词条覆盖，并持久化保存。
 * @param {string} sourceText 原文文本
 * @param {string} translatedText 目标中文译文
 * @param {string} [customDataDir=""] 显式指定的数据目录
 * @returns {object} 保存后的最新完整配置
 */
export function setCustomOverride(sourceText, translatedText, customDataDir = "") {
  if (typeof sourceText !== "string" || typeof translatedText !== "string") {
    throw new TypeError("sourceText 与 translatedText 必须为字符串");
  }
  const cleanSource = sourceText.trim();
  const cleanTarget = translatedText.trim();
  if (!cleanSource || !cleanTarget) {
    throw new Error("原文与译文均不能为空");
  }

  const current = loadUserConfig(customDataDir);
  const nextOverrides = {
    ...current.customOverrides,
    [cleanSource]: cleanTarget,
  };
  return saveUserConfig({ customOverrides: nextOverrides }, customDataDir);
}

/**
 * 删除指定的用户自定义词条覆盖，并持久化保存。
 * @param {string} sourceText 需要移除的原文键名
 * @param {string} [customDataDir=""] 显式指定的数据目录
 * @returns {object} 保存后的最新完整配置
 */
export function removeCustomOverride(sourceText, customDataDir = "") {
  if (typeof sourceText !== "string") {
    throw new TypeError("sourceText 必须为字符串");
  }
  const cleanSource = sourceText.trim();
  if (!cleanSource) {
    throw new Error("要移除的原文键名不能为空");
  }

  const current = loadUserConfig(customDataDir);
  const nextOverrides = { ...current.customOverrides };
  delete nextOverrides[cleanSource];
  return saveUserConfig({ customOverrides: nextOverrides }, customDataDir);
}

/**
 * 切换指定词库模块的启用状态，并持久化保存。
 * @param {string} moduleId 模块标识符
 * @param {boolean} enabled 是否启用
 * @param {string} [customDataDir=""] 显式指定的数据目录
 * @returns {object} 保存后的最新完整配置
 */
export function setModuleEnabled(moduleId, enabled, customDataDir = "") {
  if (typeof moduleId !== "string" || !VALID_MODULE_IDS.includes(moduleId)) {
    throw new Error(
      `无效的模块标识 "${String(moduleId)}"，可选值为: ${VALID_MODULE_IDS.join(", ")}`
    );
  }

  return saveUserConfig(
    {
      enabledModules: {
        [moduleId]: Boolean(enabled),
      },
    },
    customDataDir
  );
}

/**
 * 获取补丁状态记录文件（patch-state.json）的完整路径。
 * @param {string} [customDataDir=""] 显式指定的数据目录
 * @returns {string} 状态文件路径
 */
export function getPatchStatePath(customDataDir = "") {
  return assertSafePath(path.join(resolveDataDir(customDataDir), "patch-state.json"));
}

/**
 * 读取当前补丁安装状态；文件不存在或损坏时返回 null。
 * @param {string} [customDataDir=""] 显式指定的数据目录
 * @returns {object | null} 补丁状态对象或 null
 */
export function loadPatchState(customDataDir = "") {
  const statePath = getPatchStatePath(customDataDir);
  if (!fs.existsSync(statePath)) {
    return null;
  }

  try {
    const rawText = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(rawText);
    if (!isPlainObject(parsed)) {
      return null;
    }
    return parsed;
  } catch (error) {
    console.warn(`[antigravity-chinese] 补丁状态文件解析失败: ${error.message}`);
    return null;
  }
}

/**
 * 原子写入补丁安装状态记录到 patch-state.json。
 * @param {object} state 补丁状态字段对象
 * @param {string} [customDataDir=""] 显式指定的数据目录
 * @returns {object} 规范化并保存后的补丁状态对象
 */
export function savePatchState(state, customDataDir = "") {
  if (!isPlainObject(state)) {
    throw new TypeError("state 必须为普通对象");
  }

  const parsedDictCount = Number(state.dictionaryCount);
  const normalizedState = {
    patchedAt:
      typeof state.patchedAt === "string" && state.patchedAt.trim()
        ? state.patchedAt.trim()
        : new Date().toISOString(),
    appVersion: typeof state.appVersion === "string" ? state.appVersion.trim() : "",
    installDir: typeof state.installDir === "string" ? state.installDir.trim() : "",
    asarPath: typeof state.asarPath === "string" ? state.asarPath.trim() : "",
    backupAsarPath: typeof state.backupAsarPath === "string" ? state.backupAsarPath.trim() : "",
    originalSha256: typeof state.originalSha256 === "string" ? state.originalSha256.trim() : "",
    patchedSha256: typeof state.patchedSha256 === "string" ? state.patchedSha256.trim() : "",
    dictionaryCount: Number.isFinite(parsedDictCount) ? parsedDictCount : 0,
  };

  const statePath = getPatchStatePath(customDataDir);
  writeJsonAtomic(statePath, normalizedState);
  return normalizedState;
}

/**
 * 清理补丁状态记录文件（patch-state.json）。
 * @param {string} [customDataDir=""] 显式指定的数据目录
 * @returns {boolean} 是否实际删除了已存在的状态文件
 */
export function clearPatchState(customDataDir = "") {
  const statePath = getPatchStatePath(customDataDir);
  if (!fs.existsSync(statePath)) {
    return false;
  }
  fs.unlinkSync(statePath);
  return true;
}
