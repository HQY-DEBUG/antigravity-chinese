/**
 * 中文词库汇总与检索入口。
 * 负责聚合各功能模块的精确词条与动态正则规则，提供统计、过滤编译与关键词搜索能力。
 */

import * as sidebarModule from "./sidebar-nav.mjs";
import * as chatModule from "./chat-canvas.mjs";
import * as settingsModule from "./settings.mjs";
import * as permissionsModule from "./permissions-sandbox.mjs";
import * as modelsModule from "./models-agents.mjs";
import * as customizationsModule from "./customizations.mjs";
import * as electronModule from "./electron-shell.mjs";
import {
  MODULE_ID as PATTERNS_ID,
  MODULE_NAME as PATTERNS_NAME,
  MODULE_DESCRIPTION as PATTERNS_DESCRIPTION,
  PATTERN_RULES,
} from "./patterns.mjs";

const RAW_MODULES = [
  sidebarModule,
  chatModule,
  settingsModule,
  permissionsModule,
  modelsModule,
  customizationsModule,
  electronModule,
];

export const DICTIONARY_MODULES = RAW_MODULES.map((mod) => ({
  id: mod.MODULE_ID,
  name: mod.MODULE_NAME,
  description: mod.MODULE_DESCRIPTION,
  entries: mod.EXACT_MAP || {},
}));

export { PATTERNS_ID, PATTERNS_NAME, PATTERNS_DESCRIPTION, PATTERN_RULES };

/**
 * 获取各模块词条数量与去重后总量统计信息。
 * @returns {object} 词库统计结果
 */
export function getDictionaryStats() {
  const mergedKeys = new Set();
  let totalRawEntries = 0;

  const moduleStats = DICTIONARY_MODULES.map((mod) => {
    const keys = Object.keys(mod.entries);
    totalRawEntries += keys.length;
    for (const key of keys) {
      mergedKeys.add(key);
    }
    return {
      id: mod.id,
      name: mod.name,
      description: mod.description,
      count: keys.length,
    };
  });

  return {
    moduleStats,
    totalRawEntries,
    totalUniqueEntries: mergedKeys.size,
    patternCount: PATTERN_RULES.length,
  };
}

/**
 * 按启用的模块列表与用户自定义词条编译最终运行时词典。
 * @param {object} [options]
 * @param {Record<string, boolean>} [options.enabledModules] 模块启用开关映射（未显式设为 false 即视为启用）
 * @param {Record<string, string>} [options.customOverrides] 用户自定义词条覆盖表
 * @returns {object} 编译后的精确映射表、动态规则列表及统计数据
 */
export function buildCompiledDictionary(options = {}) {
  const enabledModules = options.enabledModules || {};
  const customOverrides = options.customOverrides || {};

  const exactMap = {};
  let activeModuleCount = 0;

  for (const mod of DICTIONARY_MODULES) {
    if (enabledModules[mod.id] === false) {
      continue;
    }
    activeModuleCount += 1;
    for (const [sourceText, translatedText] of Object.entries(mod.entries)) {
      if (sourceText && translatedText) {
        exactMap[sourceText] = translatedText;
      }
    }
  }

  let customCount = 0;
  for (const [sourceText, translatedText] of Object.entries(customOverrides)) {
    const cleanSource = String(sourceText || "").trim();
    const cleanTarget = String(translatedText || "").trim();
    if (cleanSource && cleanTarget) {
      exactMap[cleanSource] = cleanTarget;
      customCount += 1;
    }
  }

  const patternsEnabled = enabledModules[PATTERNS_ID] !== false;
  const patterns = [];
  if (patternsEnabled) {
    for (const rule of PATTERN_RULES) {
      if (rule.category && enabledModules[rule.category] === false) {
        continue;
      }
      patterns.push({
        id: rule.id,
        category: rule.category || "general",
        regexSource: rule.regexSource,
        flags: rule.flags || "",
        replacement: rule.replacement,
      });
    }
  }

  return {
    exactMap,
    patterns,
    activeModuleCount,
    exactCount: Object.keys(exactMap).length,
    patternCount: patterns.length,
    customCount,
  };
}

/**
 * 在内置词库与用户自定义词条中检索匹配项。
 * @param {object} [params]
 * @param {string} [params.query] 搜索关键词（匹配英文原文或中文译文，不区分大小写）
 * @param {string} [params.moduleId] 限定模块 ID（可选）
 * @param {number} [params.limit] 最大返回条数（默认 50，上限 200）
 * @param {Record<string, string>} [params.customOverrides] 用户自定义覆盖表（可选）
 * @returns {object} 匹配结果列表与总命中数
 */
export function searchDictionary(params = {}) {
  const normalizedQuery = String(params.query || "").trim().toLowerCase();
  const targetModuleId = params.moduleId ? String(params.moduleId).trim() : "";
  const rawLimit = Number(params.limit) || 50;
  const maxLimit = Math.min(Math.max(1, rawLimit), 200);
  const customOverrides = params.customOverrides || {};

  const matches = [];
  let totalMatches = 0;

  if (!targetModuleId || targetModuleId === "custom") {
    for (const [key, value] of Object.entries(customOverrides)) {
      if (
        !normalizedQuery ||
        key.toLowerCase().includes(normalizedQuery) ||
        String(value).toLowerCase().includes(normalizedQuery)
      ) {
        totalMatches += 1;
        if (matches.length < maxLimit) {
          matches.push({
            key,
            translation: value,
            moduleId: "custom",
            moduleName: "用户自定义词条",
          });
        }
      }
    }
  }

  for (const mod of DICTIONARY_MODULES) {
    if (targetModuleId && targetModuleId !== mod.id) {
      continue;
    }
    for (const [key, value] of Object.entries(mod.entries)) {
      if (
        !normalizedQuery ||
        key.toLowerCase().includes(normalizedQuery) ||
        String(value).toLowerCase().includes(normalizedQuery)
      ) {
        totalMatches += 1;
        if (matches.length < maxLimit) {
          matches.push({
            key,
            translation: value,
            moduleId: mod.id,
            moduleName: mod.name,
          });
        }
      }
    }
  }

  return {
    query: params.query || "",
    moduleId: targetModuleId || "all",
    totalMatches,
    returnedCount: matches.length,
    items: matches,
  };
}
