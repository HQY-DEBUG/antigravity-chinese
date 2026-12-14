/**
 * Antigravity 2.0 运行时注入代码生成器与防误伤翻译引擎模块
 *
 * 负责生成沙盒兼容的预加载 IIFE 脚本（注入 dist/preload.js）、
 * 主进程原生菜单/托盘与 IPC 钩子脚本（写入 dist/zh-cn/main-hook.js）、
 * 幂等注入与剥离源码工具，以及无 Electron 依赖的纯 JS 单元测试评估器。
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { MARKER_START, MARKER_END, MAIN_HOOK_REL_PATH } from "./detector.mjs";
import {
  DICTIONARY_MODULES,
  PATTERN_RULES,
  buildCompiledDictionary,
} from "../dictionaries/index.mjs";

export { MARKER_START, MARKER_END, MAIN_HOOK_REL_PATH };

// ---- 公共防误伤标签与选择器常量 ----//

/** 严禁翻译内部文本或属性的 HTML/MathML/SVG 标签黑名单 */
export const IMMUNE_TAG_NAMES = Object.freeze([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "CODE",
  "PRE",
  "KBD",
  "SAMP",
  "VAR",
  "TEXTAREA",
  "SVG",
  "MATH",
  "CANVAS",
  "VIDEO",
  "AUDIO",
  "TEMPLATE",
]);

/** 内置代码编辑器、终端、数学公式、图标字体与显式禁译选择器列表 */
export const BUILTIN_IMMUNE_SELECTORS = Object.freeze([
  ".monaco-editor",
  ".monaco-diff-editor",
  ".monaco-tokenized-source",
  ".cm-editor",
  ".CodeMirror",
  ".xterm",
  ".xterm-screen",
  ".xterm-rows",
  ".katex",
  ".katex-mathml",
  ".katex-html",
  "mjx-container",
  ".prismjs",
  '[class*="language-"]',
  ".token",
  ".google-symbols",
  ".material-symbols-outlined",
  ".material-symbols-rounded",
  ".material-symbols-sharp",
  ".material-icons",
  ".codicon",
  ".symbol",
  "[data-icon]",
  '[translate="no"]',
  ".notranslate",
]);

const IMMUNE_TAG_SET = new Set(IMMUNE_TAG_NAMES);

const BUILTIN_IMMUNE_CLASS_SET = new Set([
  "monaco-editor",
  "monaco-diff-editor",
  "monaco-tokenized-source",
  "cm-editor",
  "CodeMirror",
  "xterm",
  "xterm-screen",
  "xterm-rows",
  "katex",
  "katex-mathml",
  "katex-html",
  "prismjs",
  "token",
  "google-symbols",
  "material-symbols-outlined",
  "material-symbols-rounded",
  "material-symbols-sharp",
  "material-icons",
  "codicon",
  "symbol",
  "notranslate",
]);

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

const WHITESPACE_EDGE_RE = /^(\s*)([\s\S]*?)(\s*)$/;
const LOWERCASE_IDENT_RE = /^[a-z0-9_.-]+$/;
const MAX_TRANSLATABLE_LENGTH = 280;
const MAX_PATTERN_LENGTH = 100;

// ---- 内部通用工具函数 ----//

/**
 * 转义正则表达式特殊字符，用于安全构造标记剥离正则。
 * @param {string} rawText 原始字面文本
 * @returns {string} 转义后的正则片段
 */
function escapeRegExp(rawText) {
  return rawText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const STRIP_INJECTED_BLOCK_RE = new RegExp(
  `(?:\\r?\\n)?${escapeRegExp(MARKER_START)}[\\s\\S]*?${escapeRegExp(MARKER_END)}(?:\\r?\\n)?`,
  "g"
);

/**
 * 将任意数据安全序列化为可内联进 JS 源码的 JSON 字符串。
 * 转义 U+2028/U+2029 与块注释定界符，防止特殊词条破坏注入标记匹配。
 * @param {unknown} value 待序列化数据
 * @returns {string} 安全的 JSON 文本
 */
function safeSerializeForInlineJs(value) {
  return JSON.stringify(value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
    .replace(/\/\*/g, "\\u002f*")
    .replace(/\*\//g, "*\\u002f");
}

/**
 * 规范化模块启用开关映射，保留默认模块与用户扩展类别开关。
 * @param {unknown} rawModules 原始模块开关对象
 * @returns {Record<string, boolean>} 规范化后的布尔映射
 */
function normalizeEnabledModules(rawModules) {
  const normalized = { ...DEFAULT_ENABLED_MODULES };
  if (!rawModules || typeof rawModules !== "object" || Array.isArray(rawModules)) {
    return normalized;
  }
  for (const [key, value] of Object.entries(rawModules)) {
    if (typeof key === "string" && key.trim() && typeof value === "boolean") {
      normalized[key.trim()] = value;
    }
  }
  return normalized;
}

/**
 * 规范化自定义词条覆盖表，仅保留键值均为非空字符串的条目。
 * @param {unknown} rawOverrides 原始词条映射
 * @returns {Record<string, string>} 清洗后的覆盖词条映射
 */
function normalizeCustomOverrides(rawOverrides) {
  const normalized = {};
  if (!rawOverrides || typeof rawOverrides !== "object" || Array.isArray(rawOverrides)) {
    return normalized;
  }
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
 * 规范化用户排除 CSS 选择器列表。
 * @param {unknown} rawSelectors 原始选择器数组
 * @returns {string[]} 去重且非空的选择器数组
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
    const clean = item.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      normalized.push(clean);
    }
  }
  return normalized;
}

/**
 * 构建供测试评估器使用的安全核心文本翻译函数。
 * @param {object} [config] 运行时配置
 * @returns {{ exactMap: Record<string, string>, compiledPatterns: Array<{ regex: RegExp, replacement: string }> }}
 */
function compileEvaluatorTables(config = {}) {
  const compiled = buildCompiledDictionary({
    enabledModules: normalizeEnabledModules(config.enabledModules),
    customOverrides: normalizeCustomOverrides(config.customOverrides),
  });

  const compiledPatterns = [];
  for (const rule of compiled.patterns) {
    if (!rule || !rule.regexSource || typeof rule.replacement !== "string") {
      continue;
    }
    try {
      compiledPatterns.push({
        regex: new RegExp(rule.regexSource, rule.flags || ""),
        replacement: rule.replacement,
      });
    } catch {
      // 忽略无效正则规则，避免影响整体词库运行
    }
  }

  return {
    exactMap: compiled.exactMap,
    compiledPatterns,
  };
}

/**
 * 判断核心文本是否触发路径、URL、长度或纯小写连字标识安全跳过规则。
 * @param {string} coreText 已剥离首尾空白的核心文本
 * @returns {boolean} true 表示应跳过翻译
 */
function shouldSkipCoreText(coreText) {
  if (!coreText) {
    return true;
  }
  if (coreText.length > MAX_TRANSLATABLE_LENGTH) {
    return true;
  }
  if (LOWERCASE_IDENT_RE.test(coreText)) {
    return true;
  }
  if (
    coreText.includes("://") ||
    coreText.includes("\\") ||
    coreText.startsWith("./") ||
    coreText.startsWith("../")
  ) {
    return true;
  }
  return false;
}

/**
 * 使用指定精确词表与动态正则表执行核心界面文本翻译。
 * @param {string} rawText 原始文本
 * @param {Record<string, string>} exactMap 精确映射表
 * @param {Array<{ regex: RegExp, replacement: string }>} compiledPatterns 编译后的正则规则列表
 * @param {boolean} [allowPatterns=true] 是否允许动态正则规则回退
 * @returns {string} 翻译后文本；未命中或触发保护时返回原文本
 */
function evaluateUiText(rawText, exactMap, compiledPatterns, allowPatterns = true) {
  if (typeof rawText !== "string" || !rawText) {
    return rawText;
  }

  const edgeMatch = WHITESPACE_EDGE_RE.exec(rawText);
  if (!edgeMatch) {
    return rawText;
  }

  const leadingWs = edgeMatch[1];
  const coreText = edgeMatch[2];
  const trailingWs = edgeMatch[3];

  if (shouldSkipCoreText(coreText)) {
    return rawText;
  }

  if (Object.prototype.hasOwnProperty.call(exactMap, coreText)) {
    const exactTarget = exactMap[coreText];
    if (typeof exactTarget === "string" && exactTarget) {
      return `${leadingWs}${exactTarget}${trailingWs}`;
    }
  }

  if (
    !allowPatterns ||
    coreText.includes("\n") ||
    coreText.includes("\r") ||
    coreText.length > MAX_PATTERN_LENGTH
  ) {
    return rawText;
  }

  for (const pattern of compiledPatterns) {
    const regex = pattern.regex;
    if (regex.global || regex.sticky) {
      regex.lastIndex = 0;
    }
    if (regex.test(coreText)) {
      if (regex.global || regex.sticky) {
        regex.lastIndex = 0;
      }
      const replaced = coreText.replace(regex, pattern.replacement);
      if (replaced && replaced !== coreText) {
        return `${leadingWs}${replaced}${trailingWs}`;
      }
    }
  }

  return rawText;
}

/**
 * 将描述器中的类名集合（数组、Set 或空白分隔字符串）统一拆分为去重数组。
 * @param {unknown} rawClasses 原始类名输入
 * @returns {string[]} 类名列表
 */
function normalizeClassListInput(rawClasses) {
  const result = [];
  if (!rawClasses) {
    return result;
  }

  const items = Array.isArray(rawClasses) || rawClasses instanceof Set
    ? Array.from(rawClasses)
    : [rawClasses];

  for (const item of items) {
    if (typeof item !== "string") {
      continue;
    }
    const parts = item.trim().split(/\s+/);
    for (const part of parts) {
      if (part) {
        result.push(part);
      }
    }
  }
  return result;
}

/**
 * 将描述器中的属性集合统一规范化为小写键名对象。
 * @param {unknown} rawAttributes 原始属性输入（对象、Map 或键值列表）
 * @returns {Record<string, unknown>} 小写键名属性映射
 */
function normalizeAttributesInput(rawAttributes) {
  const normalized = {};
  if (!rawAttributes || typeof rawAttributes !== "object") {
    return normalized;
  }

  if (rawAttributes instanceof Map) {
    for (const [key, value] of rawAttributes.entries()) {
      if (typeof key === "string") {
        normalized[key.toLowerCase()] = value;
      }
    }
    return normalized;
  }

  if (Array.isArray(rawAttributes)) {
    for (const entry of rawAttributes) {
      if (entry && typeof entry.name === "string") {
        normalized[entry.name.toLowerCase()] = entry.value;
      }
    }
    return normalized;
  }

  for (const [key, value] of Object.entries(rawAttributes)) {
    normalized[key.toLowerCase()] = value;
  }
  return normalized;
}

/**
 * 判断属性值是否代表开启 contenteditable。
 * @param {unknown} attrValue contenteditable 属性值
 * @returns {boolean} 是否处于可编辑状态
 */
function isEditableAttributeValue(attrValue) {
  if (attrValue === true) {
    return true;
  }
  if (typeof attrValue !== "string") {
    return false;
  }
  const lower = attrValue.trim().toLowerCase();
  return lower === "" || lower === "true" || lower === "plaintext-only";
}

/**
 * 在元素描述器上匹配常见用户自定义排除 CSS 选择器（支持标签、类、ID 与属性选择器）。
 * @param {string} selector 单个 CSS 选择器
 * @param {string} tagNameUpper 大写标签名
 * @param {Set<string>} ownAndAncestorClasses 当前与祖先类名集合
 * @param {string[]} ancestorTagsUpper 大写祖先标签列表
 * @param {Record<string, unknown>} attrs 规范化属性映射
 * @returns {boolean} 是否命中排除规则
 */
function matchSimpleSelectorOnDescriptor(
  selector,
  tagNameUpper,
  ownAndAncestorClasses,
  ancestorTagsUpper,
  attrs
) {
  const trimmed = selector.trim();
  if (!trimmed) {
    return false;
  }

  // 支持逗号分隔的复合选择器列表
  if (trimmed.includes(",")) {
    return trimmed
      .split(",")
      .some((part) =>
        matchSimpleSelectorOnDescriptor(
          part,
          tagNameUpper,
          ownAndAncestorClasses,
          ancestorTagsUpper,
          attrs
        )
      );
  }

  // 简化解析末段简单选择器或单一条件（如 .foo / #id / [attr] / [attr="val"] / tag）
  if (trimmed.startsWith(".")) {
    return ownAndAncestorClasses.has(trimmed.slice(1));
  }
  if (trimmed.startsWith("#")) {
    return String(attrs.id || "") === trimmed.slice(1);
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    const containsMatch = /^([a-zA-Z0-9_-]+)\*=\s*["']?([^"'\]]+)["']?$/.exec(inner);
    if (containsMatch) {
      const attrName = containsMatch[1].toLowerCase();
      const needle = containsMatch[2];
      if (attrName === "class") {
        for (const cls of ownAndAncestorClasses) {
          if (cls.includes(needle)) {
            return true;
          }
        }
        return false;
      }
      return String(attrs[attrName] ?? "").includes(needle);
    }

    const eqMatch = /^([a-zA-Z0-9_-]+)=\s*["']?([^"'\]]*)["']?$/.exec(inner);
    if (eqMatch) {
      const attrName = eqMatch[1].toLowerCase();
      const expected = eqMatch[2];
      return (
        Object.prototype.hasOwnProperty.call(attrs, attrName) &&
        String(attrs[attrName]) === expected
      );
    }

    const attrKey = inner.toLowerCase();
    return (
      Object.prototype.hasOwnProperty.call(attrs, attrKey) &&
      attrs[attrKey] !== undefined &&
      attrs[attrKey] !== null &&
      attrs[attrKey] !== false
    );
  }

  if (/^[a-zA-Z][a-zA-Z0-9-]*$/.test(trimmed)) {
    const upper = trimmed.toUpperCase();
    return tagNameUpper === upper || ancestorTagsUpper.includes(upper);
  }

  return false;
}

// ---- 导出的源码注入与剥离函数 ----//

/**
 * 移除源码中所有由 MARKER_START 到 MARKER_END 包裹的注入代码块（含紧邻单换行），
 * 确保重复执行注入操作 100% 幂等且可完整清理还原。
 * @param {string} sourceCode 原始或已打补丁的源码文本
 * @returns {string} 清理后的源码文本
 */
export function stripInjectedBlock(sourceCode) {
  if (typeof sourceCode !== "string" || !sourceCode) {
    return "";
  }
  return sourceCode.replace(STRIP_INJECTED_BLOCK_RE, "");
}

/**
 * 将预加载运行时载荷安全注入到 dist/preload.js 源码末尾。
 * @param {string} originalPreloadCode 原版 preload.js 源码
 * @param {string} [preloadPayloadCode] 由 buildPreloadRuntimeScript 生成的 IIFE 脚本；未传入时自动构建默认脚本
 * @returns {string} 注入后的 preload.js 源码
 */
export function injectIntoPreloadSource(originalPreloadCode, preloadPayloadCode) {
  if (typeof originalPreloadCode !== "string") {
    throw new TypeError("originalPreloadCode 必须为字符串");
  }

  const payload =
    preloadPayloadCode === undefined ? buildPreloadRuntimeScript() : preloadPayloadCode;
  if (typeof payload !== "string") {
    throw new TypeError("preloadPayloadCode 必须为字符串");
  }

  // 汉化脚本任何同步异常都不能中断原 preload 的执行，否则整个客户端界面会失去 IPC 能力
  const guardedPayload =
    `try {\n${payload}\n} catch (agyZhInjectError) {\n` +
    `  try { console.error("[agy-zh] preload 注入脚本初始化失败:", agyZhInjectError); } catch (_ignored) {}\n` +
    `}`;

  const cleaned = stripInjectedBlock(originalPreloadCode);
  return `${cleaned}\n${MARKER_START}\n${guardedPayload}\n${MARKER_END}\n`;
}

/**
 * 将主进程 Hook 引入语句安全注入到 dist/main.js 源码中。
 * 优先定位 `const electron_1 = require("electron");` 并在其紧后方插入；
 * 若因未来版本编译产物结构变化而未匹配，则回退到 `"use strict";` 之后或文件头部插入。
 * @param {string} originalMainCode 原版 main.js 源码
 * @param {string} [hookRequirePath="./zh-cn/main-hook.js"] main-hook.js 相对 main.js 的引用路径
 * @returns {string} 注入后的 main.js 源码
 */
export function injectIntoMainSource(originalMainCode, hookRequirePath = "./zh-cn/main-hook.js") {
  if (typeof originalMainCode !== "string") {
    throw new TypeError("originalMainCode 必须为字符串");
  }
  if (typeof hookRequirePath !== "string" || !hookRequirePath.trim()) {
    throw new TypeError("hookRequirePath 必须为非空字符串");
  }

  const cleaned = stripInjectedBlock(originalMainCode);
  const hookStatement = `try { require(${JSON.stringify(hookRequirePath)}); } catch (err) { console.error("[agy-zh] main hook error:", err); }`;
  const blockWithLeadingNewline = `\n${MARKER_START}\n${hookStatement}\n${MARKER_END}\n`;

  // 1. 优先精确匹配 TypeScript/tsc 编译产出的 electron_1 导入语句
  const exactElectronAnchor = 'const electron_1 = require("electron");';
  const exactIndex = cleaned.indexOf(exactElectronAnchor);
  if (exactIndex !== -1) {
    const insertPos = exactIndex + exactElectronAnchor.length;
    return `${cleaned.slice(0, insertPos)}${blockWithLeadingNewline}${cleaned.slice(insertPos)}`;
  }

  // 2. 兼容单引号或不同变量后缀的顶层 electron 导入声明
  const topLevelElectronRe = /^[^\S\r\n]*(?:const|let|var)\s+electron(?:_\d+)?\s*=\s*require\(\s*["']electron["']\s*\);?/m;
  const electronMatch = topLevelElectronRe.exec(cleaned);
  if (electronMatch) {
    const insertPos = electronMatch.index + electronMatch[0].length;
    return `${cleaned.slice(0, insertPos)}${blockWithLeadingNewline}${cleaned.slice(insertPos)}`;
  }

  // 3. 回退到 "use strict"; 声明之后，保持严格模式指令位于文件首句
  const strictDoubleAnchor = '"use strict";';
  const strictSingleAnchor = "'use strict';";
  const doubleIdx = cleaned.indexOf(strictDoubleAnchor);
  if (doubleIdx !== -1) {
    const insertPos = doubleIdx + strictDoubleAnchor.length;
    return `${cleaned.slice(0, insertPos)}${blockWithLeadingNewline}${cleaned.slice(insertPos)}`;
  }
  const singleIdx = cleaned.indexOf(strictSingleAnchor);
  if (singleIdx !== -1) {
    const insertPos = singleIdx + strictSingleAnchor.length;
    return `${cleaned.slice(0, insertPos)}${blockWithLeadingNewline}${cleaned.slice(insertPos)}`;
  }

  // 4. 若存在 shebang 行则紧随其后插入，否则直接置于文件最顶部
  const hashbangMatch = /^#![^\r\n]*/.exec(cleaned);
  if (hashbangMatch) {
    const insertPos = hashbangMatch[0].length;
    return `${cleaned.slice(0, insertPos)}${blockWithLeadingNewline}${cleaned.slice(insertPos)}`;
  }

  return `${MARKER_START}\n${hookStatement}\n${MARKER_END}\n${cleaned}`;
}

// ---- 导出的预加载与主进程脚本生成器 ----//

/**
 * 生成注入 dist/preload.js 末尾的完全自包含沙盒兼容 IIFE 运行时脚本。
 * 内联按模块拆分的词库与动态正则规则以实现首屏零延迟汉化，
 * 同时通过可选的 ipcRenderer.invoke("agy-zh:get-runtime-config") 热合并用户最新配置并支持 WeakMap 无损还原。
 * @param {object} [options={}] 生成配置选项
 * @param {boolean} [options.enabled=true] 默认是否启用汉化
 * @param {Record<string, boolean>} [options.enabledModules] 默认模块开关映射
 * @param {Record<string, string>} [options.customOverrides] 默认自定义词条覆盖表
 * @param {string[]} [options.excludedSelectors] 默认排除的 CSS 选择器列表
 * @param {boolean} [options.translateAttributes=true] 是否默认翻译 placeholder/title/aria-label 属性
 * @returns {string} 可直接嵌入 preload.js 的自执行 JavaScript 源码
 */
export function buildPreloadRuntimeScript(options = {}) {
  const modulesMap = {};
  for (const mod of DICTIONARY_MODULES) {
    modulesMap[mod.id] = mod.entries;
  }

  const serializedPatternRules = PATTERN_RULES.map((rule) => ({
    id: rule.id,
    category: rule.category || "general",
    regexSource: rule.regexSource,
    flags: rule.flags || "",
    replacement: rule.replacement,
  }));

  const defaultConfig = {
    enabled: options.enabled !== false,
    translateAttributes: options.translateAttributes !== false,
    enabledModules: normalizeEnabledModules(options.enabledModules),
    customOverrides: normalizeCustomOverrides(options.customOverrides),
    excludedSelectors: normalizeExcludedSelectors(options.excludedSelectors),
  };

  // 内联静态词表与配置，确保 contextIsolation + sandbox 下零本地文件依赖即可运行
  const inlineModulesJson = safeSerializeForInlineJs(modulesMap);
  const inlinePatternsJson = safeSerializeForInlineJs(serializedPatternRules);
  const inlineConfigJson = safeSerializeForInlineJs(defaultConfig);
  const inlineBlacklistTagsJson = safeSerializeForInlineJs(IMMUNE_TAG_NAMES);
  const inlineImmuneSelectorJson = safeSerializeForInlineJs(BUILTIN_IMMUNE_SELECTORS.join(", "));
  const inlineImmuneClassesJson = safeSerializeForInlineJs(Array.from(BUILTIN_IMMUNE_CLASS_SET));

  return `(function () {
  "use strict";
  if (typeof window === "undefined" || typeof document === "undefined" || typeof location === "undefined") {
    return;
  }

  var rootGlobal = typeof globalThis !== "undefined" ? globalThis : window;
  if (rootGlobal.__AGY_ZH_CN_RUNTIME_LOADED__) {
    return;
  }

  function isAllowedTargetLocation(loc) {
    if (!loc || typeof loc.protocol !== "string") {
      return false;
    }
    var protocol = loc.protocol.toLowerCase();
    // 明确跳过插件内嵌 MCP App 页面与外部非本地网页
    if (protocol === "agy-mcp-app:") {
      return false;
    }
    if (protocol === "file:" || protocol === "about:") {
      return true;
    }
    if (protocol.indexOf("agy-") === 0) {
      return true;
    }
    if (protocol === "http:" || protocol === "https:") {
      var host = String(loc.hostname || "").toLowerCase();
      return (
        host === "localhost" ||
        host === "127.0.0.1" ||
        host === "::1" ||
        host === "[::1]" ||
        host.slice(-10) === ".localhost"
      );
    }
    return false;
  }

  if (!isAllowedTargetLocation(location)) {
    return;
  }
  rootGlobal.__AGY_ZH_CN_RUNTIME_LOADED__ = true;

  var MODULES_MAP = ${inlineModulesJson};
  var RAW_PATTERN_RULES = ${inlinePatternsJson};
  var runtimeConfig = ${inlineConfigJson};

  var BLACKLIST_TAGS = new Set(${inlineBlacklistTagsJson});
  var BUILTIN_IMMUNE_SELECTOR = ${inlineImmuneSelectorJson};
  var BUILTIN_IMMUNE_CLASSES = new Set(${inlineImmuneClassesJson});
  var EDGE_WS_RE = /^(\\s*)([\\s\\S]*?)(\\s*)$/;
  var LOWERCASE_ID_RE = /^[a-z0-9_.-]+$/;
  var IMMUNITY_ATTRS = new Set(["class", "contenteditable", "role", "translate", "data-icon", "type"]);
  var OBSERVER_ATTR_FILTER = ["placeholder", "title", "aria-label", "class", "contenteditable", "role", "translate", "data-icon", "type"];
  var NODE_TEXT = typeof Node !== "undefined" ? Node.TEXT_NODE : 3;
  var NODE_ELEMENT = typeof Node !== "undefined" ? Node.ELEMENT_NODE : 1;
  var NODE_DOC_FRAGMENT = typeof Node !== "undefined" ? Node.DOCUMENT_FRAGMENT_NODE : 11;

  // 使用 WeakMap 追踪已翻译文本节点与元素属性原文，支持配置切换或关闭时无损还原
  var textNodeRecords = new WeakMap();
  var elementAttrRecords = new WeakMap();
  var observedRoots = new WeakSet();
  var hookedIframes = new WeakSet();
  var trackedShadowRoots = new Set();
  var trackedIframeElements = new Set();

  var activeExactMap = Object.create(null);
  var activePatterns = [];
  var activeCustomSelectors = [];

  var pendingTextNodes = new Set();
  var pendingAttrElements = new Set();
  var pendingSubtrees = new Set();
  var pendingRestoreSubtrees = new Set();
  var flushScheduled = false;
  var isFlushing = false;

  function cloneEnabledModules(raw) {
    var result = {};
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      var keys = Object.keys(raw);
      for (var i = 0; i < keys.length; i += 1) {
        var key = keys[i];
        if (typeof raw[key] === "boolean") {
          result[key] = raw[key];
        }
      }
    }
    return result;
  }

  function cloneCustomOverrides(raw) {
    var result = {};
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      var keys = Object.keys(raw);
      for (var i = 0; i < keys.length; i += 1) {
        var key = keys[i];
        var val = raw[key];
        if (typeof key === "string" && typeof val === "string") {
          var cleanKey = key.trim();
          var cleanVal = val.trim();
          if (cleanKey && cleanVal) {
            result[cleanKey] = cleanVal;
          }
        }
      }
    }
    return result;
  }

  function cloneExcludedSelectors(raw) {
    var result = [];
    if (!Array.isArray(raw)) {
      return result;
    }
    var seen = new Set();
    for (var i = 0; i < raw.length; i += 1) {
      if (typeof raw[i] === "string") {
        var clean = raw[i].trim();
        if (clean && !seen.has(clean)) {
          seen.add(clean);
          result.push(clean);
        }
      }
    }
    return result;
  }

  function rebuildActiveTables() {
    var nextExact = Object.create(null);
    var enabledMods = runtimeConfig.enabledModules || {};
    var moduleIds = Object.keys(MODULES_MAP);

    for (var i = 0; i < moduleIds.length; i += 1) {
      var modId = moduleIds[i];
      if (enabledMods[modId] === false) {
        continue;
      }
      var entries = MODULES_MAP[modId];
      if (!entries) {
        continue;
      }
      var keys = Object.keys(entries);
      for (var j = 0; j < keys.length; j += 1) {
        var k = keys[j];
        var v = entries[k];
        if (k && v) {
          nextExact[k] = v;
        }
      }
    }

    var overrides = runtimeConfig.customOverrides || {};
    var overrideKeys = Object.keys(overrides);
    for (var m = 0; m < overrideKeys.length; m += 1) {
      var ok = overrideKeys[m];
      var ov = overrides[ok];
      if (ok && ov) {
        nextExact[ok] = ov;
      }
    }

    var nextPatterns = [];
    if (enabledMods.patterns !== false) {
      for (var p = 0; p < RAW_PATTERN_RULES.length; p += 1) {
        var rule = RAW_PATTERN_RULES[p];
        if (rule.category && enabledMods[rule.category] === false) {
          continue;
        }
        try {
          nextPatterns.push({
            regex: new RegExp(rule.regexSource, rule.flags || ""),
            replacement: rule.replacement
          });
        } catch {
          // 忽略异常正则规则
        }
      }
    }

    activeExactMap = nextExact;
    activePatterns = nextPatterns;
    activeCustomSelectors = cloneExcludedSelectors(runtimeConfig.excludedSelectors);
  }

  function shouldSkipCore(core) {
    if (!core || core.length > 280) {
      return true;
    }
    if (LOWERCASE_ID_RE.test(core)) {
      return true;
    }
    if (
      core.indexOf("://") !== -1 ||
      core.indexOf("\\\\") !== -1 ||
      core.indexOf("./") === 0 ||
      core.indexOf("../") === 0
    ) {
      return true;
    }
    return false;
  }

  function translateText(rawText, allowPatterns) {
    if (runtimeConfig.enabled === false || typeof rawText !== "string" || !rawText) {
      return null;
    }
    var match = EDGE_WS_RE.exec(rawText);
    if (!match) {
      return null;
    }
    var lead = match[1];
    var core = match[2];
    var trail = match[3];

    if (shouldSkipCore(core)) {
      return null;
    }

    if (Object.prototype.hasOwnProperty.call(activeExactMap, core)) {
      var exactHit = activeExactMap[core];
      if (typeof exactHit === "string" && exactHit) {
        return lead + exactHit + trail;
      }
    }

    if (!allowPatterns || core.indexOf("\\n") !== -1 || core.indexOf("\\r") !== -1 || core.length > 100) {
      return null;
    }

    for (var i = 0; i < activePatterns.length; i += 1) {
      var rule = activePatterns[i];
      var re = rule.regex;
      if (re.global || re.sticky) {
        re.lastIndex = 0;
      }
      if (re.test(core)) {
        if (re.global || re.sticky) {
          re.lastIndex = 0;
        }
        var replaced = core.replace(re, rule.replacement);
        if (replaced && replaced !== core) {
          return lead + replaced + trail;
        }
      }
    }

    return null;
  }

  function hasEditableAttr(el) {
    if (!el || typeof el.getAttribute !== "function") {
      return false;
    }
    if (el.hasAttribute("contenteditable")) {
      var ce = String(el.getAttribute("contenteditable") || "").trim().toLowerCase();
      if (ce === "" || ce === "true" || ce === "plaintext-only") {
        return true;
      }
    }
    var role = el.getAttribute("role");
    if (role && String(role).trim().toLowerCase() === "textbox") {
      return true;
    }
    return false;
  }

  function matchesElementSelf(el) {
    if (!el || el.nodeType !== NODE_ELEMENT) {
      return false;
    }
    var tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
    if (BLACKLIST_TAGS.has(tag)) {
      return true;
    }
    if (el.isContentEditable === true || hasEditableAttr(el)) {
      return true;
    }
    if (typeof el.matches === "function") {
      try {
        if (el.matches(BUILTIN_IMMUNE_SELECTOR)) {
          return true;
        }
      } catch {
        // 个别模拟 DOM 环境不支持复杂属性选择器时走类表兜底检查
      }
    }

    if (tag === "MJX-CONTAINER") {
      return true;
    }
    if (el.hasAttribute && (el.hasAttribute("data-icon") || String(el.getAttribute("translate") || "").toLowerCase() === "no")) {
      return true;
    }
    if (el.classList) {
      for (var c = 0; c < el.classList.length; c += 1) {
        var cls = el.classList[c];
        if (BUILTIN_IMMUNE_CLASSES.has(cls) || cls.indexOf("language-") !== -1) {
          return true;
        }
      }
    }

    for (var i = 0; i < activeCustomSelectors.length; i += 1) {
      var sel = activeCustomSelectors[i];
      if (typeof el.matches === "function") {
        try {
          if (el.matches(sel)) {
            return true;
          }
        } catch {
          // 忽略用户配置中的非法 CSS 选择器
        }
      }
    }
    return false;
  }

  function isElementImmune(el) {
    var cur = el;
    while (cur) {
      if (cur.nodeType === NODE_ELEMENT && matchesElementSelf(cur)) {
        return true;
      }
      if (cur.parentElement) {
        cur = cur.parentElement;
      } else if (cur.parentNode && cur.parentNode.host) {
        // 跨越 ShadowRoot 边界检查宿主及其祖先是否处于免疫区域
        cur = cur.parentNode.host;
      } else {
        cur = null;
      }
    }
    return false;
  }

  function getParentElementOrHost(node) {
    if (!node) {
      return null;
    }
    if (node.parentElement) {
      return node.parentElement;
    }
    if (node.parentNode && node.parentNode.host) {
      return node.parentNode.host;
    }
    return null;
  }

  function restoreTextNode(textNode) {
    var record = textNodeRecords.get(textNode);
    if (!record) {
      return;
    }
    if (textNode.nodeValue === record.appliedText && textNode.nodeValue !== record.originalText) {
      textNode.nodeValue = record.originalText;
    }
    textNodeRecords.delete(textNode);
  }

  function restoreElementAttributes(el) {
    var attrMap = elementAttrRecords.get(el);
    if (!attrMap) {
      return;
    }
    attrMap.forEach(function (rec, attrName) {
      if (el.hasAttribute(attrName) && el.getAttribute(attrName) === rec.appliedValue) {
        if (el.getAttribute(attrName) !== rec.originalValue) {
          el.setAttribute(attrName, rec.originalValue);
        }
      }
    });
    elementAttrRecords.delete(el);
  }

  function processTextNode(textNode) {
    if (!textNode || textNode.nodeType !== NODE_TEXT || !textNode.parentNode) {
      return;
    }
    var hostEl = getParentElementOrHost(textNode);
    if (hostEl && isElementImmune(hostEl)) {
      restoreTextNode(textNode);
      return;
    }

    var currentVal = textNode.nodeValue;
    var record = textNodeRecords.get(textNode);
    if (runtimeConfig.enabled === false) {
      restoreTextNode(textNode);
      return;
    }

    var sourceVal = record && currentVal === record.appliedText ? record.originalText : currentVal;
    var translated = translateText(sourceVal, true);

    if (translated && translated !== sourceVal) {
      if (currentVal !== translated) {
        textNode.nodeValue = translated;
      }
      textNodeRecords.set(textNode, {
        originalText: sourceVal,
        appliedText: translated
      });
      return;
    }

    if (record) {
      if (currentVal === record.appliedText && currentVal !== record.originalText) {
        textNode.nodeValue = record.originalText;
      }
      textNodeRecords.delete(textNode);
    }
  }

  function processElementAttributes(el, skipImmunityCheck) {
    if (!el || el.nodeType !== NODE_ELEMENT) {
      return;
    }
    if (!skipImmunityCheck && isElementImmune(el)) {
      restoreElementAttributes(el);
      return;
    }
    if (runtimeConfig.enabled === false || runtimeConfig.translateAttributes === false) {
      restoreElementAttributes(el);
      return;
    }

    var tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
    var targetAttrs = ["title", "aria-label"];
    if (tag === "INPUT") {
      var inputType = String(el.getAttribute("type") || "text").trim().toLowerCase();
      if (inputType !== "password" && inputType !== "hidden" && inputType !== "file") {
        targetAttrs.push("placeholder");
      }
    }

    var attrMap = elementAttrRecords.get(el);
    for (var i = 0; i < targetAttrs.length; i += 1) {
      var attrName = targetAttrs[i];
      if (!el.hasAttribute(attrName)) {
        if (attrMap) {
          attrMap.delete(attrName);
        }
        continue;
      }

      var currentVal = el.getAttribute(attrName);
      var rec = attrMap ? attrMap.get(attrName) : null;
      var sourceVal = rec && currentVal === rec.appliedValue ? rec.originalValue : currentVal;
      var allowPatterns = attrName !== "placeholder";
      var translated = translateText(sourceVal, allowPatterns);

      if (translated && translated !== sourceVal) {
        if (currentVal !== translated) {
          el.setAttribute(attrName, translated);
        }
        if (!attrMap) {
          attrMap = new Map();
          elementAttrRecords.set(el, attrMap);
        }
        attrMap.set(attrName, {
          originalValue: sourceVal,
          appliedValue: translated
        });
      } else if (rec) {
        if (currentVal === rec.appliedValue && currentVal !== rec.originalValue) {
          el.setAttribute(attrName, rec.originalValue);
        }
        attrMap.delete(attrName);
      }
    }

    if (attrMap && attrMap.size === 0) {
      elementAttrRecords.delete(el);
    }
  }

  function hookAndAttachIframe(iframeEl) {
    if (!iframeEl || iframeEl.nodeType !== NODE_ELEMENT) {
      return;
    }
    if (!hookedIframes.has(iframeEl)) {
      hookedIframes.add(iframeEl);
      trackedIframeElements.add(iframeEl);
      iframeEl.addEventListener("load", function () {
        hookAndAttachIframe(iframeEl);
      });
    }
    try {
      var frameWin = iframeEl.contentWindow;
      var frameDoc = iframeEl.contentDocument || (frameWin && frameWin.document);
      if (!frameWin || !frameDoc || !isAllowedTargetLocation(frameWin.location)) {
        return;
      }
      var frameRoot = frameDoc.documentElement || frameDoc.body || frameDoc;
      if (frameRoot) {
        observeAndScanRoot(frameRoot);
      }
    } catch {
      // 跨域 iframe 访问受限，安全忽略
    }
  }

  function restoreSubtree(root) {
    if (!root) {
      return;
    }
    var stack = [root];
    while (stack.length > 0) {
      var node = stack.pop();
      if (!node) {
        continue;
      }
      if (node.nodeType === NODE_TEXT) {
        restoreTextNode(node);
        continue;
      }
      if (node.nodeType === NODE_ELEMENT) {
        restoreElementAttributes(node);
        if (node.shadowRoot) {
          stack.push(node.shadowRoot);
        }
      }
      if (node.childNodes && node.childNodes.length > 0) {
        for (var i = node.childNodes.length - 1; i >= 0; i -= 1) {
          stack.push(node.childNodes[i]);
        }
      }
    }
  }

  function scanSubtree(root, restoreImmune) {
    if (!root) {
      return;
    }
    if (root.nodeType === NODE_TEXT) {
      processTextNode(root);
      return;
    }

    var rootHost = getParentElementOrHost(root);
    if (rootHost && isElementImmune(rootHost)) {
      if (restoreImmune) {
        restoreSubtree(root);
      }
      return;
    }

    var stack = [root];
    while (stack.length > 0) {
      var node = stack.pop();
      if (!node) {
        continue;
      }
      if (node.nodeType === NODE_TEXT) {
        processTextNode(node);
        continue;
      }
      if (node.nodeType === NODE_ELEMENT) {
        if (matchesElementSelf(node)) {
          if (restoreImmune) {
            restoreSubtree(node);
          }
          continue;
        }
        processElementAttributes(node, true);
        if (node.tagName && node.tagName.toUpperCase() === "IFRAME") {
          hookAndAttachIframe(node);
        }
        if (node.shadowRoot) {
          observeAndScanRoot(node.shadowRoot, restoreImmune);
        }
      }
      if (node.childNodes && node.childNodes.length > 0) {
        for (var i = node.childNodes.length - 1; i >= 0; i -= 1) {
          stack.push(node.childNodes[i]);
        }
      }
    }
  }

  function hasQueuedAncestor(node, containerSet) {
    var cur = getParentElementOrHost(node);
    while (cur) {
      if (containerSet.has(cur)) {
        return true;
      }
      cur = getParentElementOrHost(cur);
    }
    return false;
  }

  function flushPending() {
    flushScheduled = false;
    if (isFlushing) {
      return;
    }
    isFlushing = true;
    try {
      var restoreBatch = Array.from(pendingRestoreSubtrees);
      var subtreeBatch = Array.from(pendingSubtrees);
      var subtreeSet = new Set(subtreeBatch);
      var attrBatch = Array.from(pendingAttrElements);
      var textBatch = Array.from(pendingTextNodes);

      pendingRestoreSubtrees.clear();
      pendingSubtrees.clear();
      pendingAttrElements.clear();
      pendingTextNodes.clear();

      for (var r = 0; r < restoreBatch.length; r += 1) {
        var restoreNode = restoreBatch[r];
        if (isElementImmune(restoreNode)) {
          restoreSubtree(restoreNode);
        } else {
          scanSubtree(restoreNode, false);
        }
      }
      for (var s = 0; s < subtreeBatch.length; s += 1) {
        var subtreeNode = subtreeBatch[s];
        if (!hasQueuedAncestor(subtreeNode, subtreeSet)) {
          scanSubtree(subtreeNode, false);
        }
      }
      for (var a = 0; a < attrBatch.length; a += 1) {
        processElementAttributes(attrBatch[a], false);
      }
      for (var t = 0; t < textBatch.length; t += 1) {
        processTextNode(textBatch[t]);
      }
    } finally {
      isFlushing = false;
    }
  }

  function scheduleFlush() {
    if (flushScheduled) {
      return;
    }
    flushScheduled = true;
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(flushPending);
    } else {
      setTimeout(flushPending, 16);
    }
  }

  function handleMutations(mutations) {
    for (var i = 0; i < mutations.length; i += 1) {
      var m = mutations[i];
      if (m.type === "characterData") {
        pendingTextNodes.add(m.target);
      } else if (m.type === "attributes") {
        pendingAttrElements.add(m.target);
        if (m.attributeName && IMMUNITY_ATTRS.has(m.attributeName)) {
          if (isElementImmune(m.target)) {
            pendingRestoreSubtrees.add(m.target);
          } else {
            pendingSubtrees.add(m.target);
          }
        }
      } else if (m.type === "childList") {
        for (var j = 0; j < m.addedNodes.length; j += 1) {
          var added = m.addedNodes[j];
          if (added.nodeType === NODE_TEXT) {
            pendingTextNodes.add(added);
          } else if (added.nodeType === NODE_ELEMENT || added.nodeType === NODE_DOC_FRAGMENT) {
            pendingSubtrees.add(added);
          }
        }
      }
    }
    if (
      pendingTextNodes.size > 0 ||
      pendingAttrElements.size > 0 ||
      pendingSubtrees.size > 0 ||
      pendingRestoreSubtrees.size > 0
    ) {
      scheduleFlush();
    }
  }

  function observeAndScanRoot(root, restoreImmune) {
    if (!root) {
      return;
    }
    if (!observedRoots.has(root)) {
      observedRoots.add(root);
      if (typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot) {
        trackedShadowRoots.add(root);
      } else if (root.host && root.nodeType === NODE_DOC_FRAGMENT) {
        trackedShadowRoots.add(root);
      }
      if (typeof MutationObserver === "function") {
        try {
          var observer = new MutationObserver(handleMutations);
          observer.observe(root, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: OBSERVER_ATTR_FILTER
          });
        } catch {
          // 忽略观察异常
        }
      }
    }
    scanSubtree(root, Boolean(restoreImmune));
  }

  function reapplyAllTranslations(restoreImmune) {
    var mainRoot = document.documentElement || document.body;
    if (mainRoot) {
      scanSubtree(mainRoot, Boolean(restoreImmune));
    }

    trackedShadowRoots.forEach(function (sr) {
      if (!sr.host || !sr.host.isConnected) {
        trackedShadowRoots.delete(sr);
        return;
      }
      scanSubtree(sr, Boolean(restoreImmune));
    });

    trackedIframeElements.forEach(function (frameEl) {
      if (!frameEl.isConnected) {
        trackedIframeElements.delete(frameEl);
        return;
      }
      try {
        var frameWin = frameEl.contentWindow;
        var frameDoc = frameEl.contentDocument || (frameWin && frameWin.document);
        if (frameWin && frameDoc && isAllowedTargetLocation(frameWin.location)) {
          var frameRoot = frameDoc.documentElement || frameDoc.body || frameDoc;
          if (frameRoot) {
            scanSubtree(frameRoot, Boolean(restoreImmune));
          }
        }
      } catch {
        // 忽略跨域异常
      }
    });
  }

  function isConfigChanged(nextCfg) {
    return JSON.stringify(runtimeConfig) !== JSON.stringify(nextCfg);
  }

  function applyRemoteConfig(remoteConfig) {
    if (!remoteConfig || typeof remoteConfig !== "object") {
      return;
    }
    var normalized = {
      enabled: typeof remoteConfig.enabled === "boolean" ? remoteConfig.enabled : runtimeConfig.enabled,
      translateAttributes:
        typeof remoteConfig.translateAttributes === "boolean"
          ? remoteConfig.translateAttributes
          : runtimeConfig.translateAttributes,
      enabledModules: remoteConfig.enabledModules
        ? Object.assign({}, runtimeConfig.enabledModules, cloneEnabledModules(remoteConfig.enabledModules))
        : runtimeConfig.enabledModules,
      customOverrides: remoteConfig.customOverrides
        ? cloneCustomOverrides(remoteConfig.customOverrides)
        : runtimeConfig.customOverrides,
      excludedSelectors: Array.isArray(remoteConfig.excludedSelectors)
        ? cloneExcludedSelectors(remoteConfig.excludedSelectors)
        : runtimeConfig.excludedSelectors
    };

    if (!isConfigChanged(normalized)) {
      return;
    }

    var selectorsChanged =
      JSON.stringify(runtimeConfig.excludedSelectors) !== JSON.stringify(normalized.excludedSelectors);
    runtimeConfig = normalized;
    rebuildActiveTables();
    reapplyAllTranslations(selectorsChanged || runtimeConfig.enabled === false);
  }

  function bootstrapDomTranslation() {
    var targetRoot = document.documentElement || document.body || document;
    if (targetRoot) {
      observeAndScanRoot(targetRoot, false);
    }
  }

  rebuildActiveTables();

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrapDomTranslation, { once: true });
  } else {
    bootstrapDomTranslation();
  }

  // 与主进程通信获取用户最新配置文件（热合并自定义词条、模块开关或禁用状态）
  try {
    var electronModule = typeof require === "function" ? require("electron") : null;
    var ipcRenderer = electronModule && electronModule.ipcRenderer;
    if (ipcRenderer && typeof ipcRenderer.invoke === "function") {
      ipcRenderer
        .invoke("agy-zh:get-runtime-config")
        .then(function (remoteConfig) {
          applyRemoteConfig(remoteConfig);
        })
        .catch(function () {
          // 忽略 IPC 通道不可用情况，继续使用内联词库
        });
    }
  } catch {
    // 严格沙盒或非 Electron 环境安全忽略
  }
})();`;
}

/**
 * 生成写入 app.asar 内 dist/zh-cn/main-hook.js 的 CommonJS 主进程钩子脚本。
 * 负责读取用户配置文件、设置 Chromium 语言开关、注册运行时配置 IPC，
 * 以及拦截 Electron Menu / Tray 实现原生菜单与托盘的简体中文翻译。
 * @param {object} [options={}] 生成配置选项
 * @param {string} [options.dataDir] 可选默认数据目录（优先级低于环境变量 AGY_ZH_DATA_DIR）
 * @returns {string} 符合 CommonJS 规范的 "use strict"; 脚本源码
 */
export function buildMainHookScript(options = {}) {
  const electronModule = DICTIONARY_MODULES.find((mod) => mod.id === "electron");
  const electronExactMap = electronModule ? electronModule.entries : {};
  const serializedPatternRules = PATTERN_RULES.map((rule) => ({
    id: rule.id,
    category: rule.category || "general",
    regexSource: rule.regexSource,
    flags: rule.flags || "",
    replacement: rule.replacement,
  }));

  const fallbackDataDir =
    typeof options.dataDir === "string" && options.dataDir.trim() ? options.dataDir.trim() : "";

  const inlineElectronExactJson = safeSerializeForInlineJs(electronExactMap);
  const inlinePatternsJson = safeSerializeForInlineJs(serializedPatternRules);
  const inlineDefaultModulesJson = safeSerializeForInlineJs(DEFAULT_ENABLED_MODULES);
  const inlineFallbackDirJson = safeSerializeForInlineJs(fallbackDataDir);
  const defaultWatchCliPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "bin",
    "agy-zh.mjs"
  );
  const watchCliPath =
    typeof options.watchCliPath === "string"
      ? options.watchCliPath
      : defaultWatchCliPath;
  const inlineWatchCliPathJson = safeSerializeForInlineJs(watchCliPath);
  const inlineWatchNodePathJson = safeSerializeForInlineJs(process.execPath || "node");

  return `"use strict";

(function () {
  var rootGlobal = typeof globalThis !== "undefined" ? globalThis : global;
  if (rootGlobal.__AGY_ZH_MAIN_HOOK_INSTALLED__) {
    return;
  }
  rootGlobal.__AGY_ZH_MAIN_HOOK_INSTALLED__ = true;

  var fs = require("fs");
  var path = require("path");
  var os = require("os");
  var electron = require("electron");

  var ELECTRON_EXACT_MAP = ${inlineElectronExactJson};
  var RAW_PATTERN_RULES = ${inlinePatternsJson};
  var DEFAULT_ENABLED_MODULES = ${inlineDefaultModulesJson};
  var FALLBACK_CUSTOM_DATA_DIR = ${inlineFallbackDirJson};

  var FORBIDDEN_PATH_RE = /sl2/i;
  var UNEXPANDED_TEMPLATE_RE = /\\$\\{[^}]+\\}/;
  var EDGE_WS_RE = /^(\\s*)([\\s\\S]*?)(\\s*)$/;
  var LOWERCASE_ID_RE = /^[a-z0-9_.-]+$/;

  var compiledPatternsCache = RAW_PATTERN_RULES.map(function (rule) {
    try {
      return {
        category: rule.category || "general",
        regex: new RegExp(rule.regexSource, rule.flags || ""),
        replacement: rule.replacement
      };
    } catch {
      return null;
    }
  }).filter(Boolean);

  function sanitizeDirCandidate(raw) {
    if (typeof raw !== "string") {
      return "";
    }
    var trimmed = raw.trim();
    if (!trimmed || UNEXPANDED_TEMPLATE_RE.test(trimmed) || FORBIDDEN_PATH_RE.test(trimmed)) {
      return "";
    }
    return trimmed;
  }

  function resolveUserConfigPath() {
    var envDir = sanitizeDirCandidate(process.env.AGY_ZH_DATA_DIR);
    var optionDir = sanitizeDirCandidate(FALLBACK_CUSTOM_DATA_DIR);
    var defaultDir = path.join(os.homedir(), ".gemini", "antigravity-chinese");
    var selectedDir = envDir || optionDir || defaultDir;
    var resolved = path.resolve(selectedDir);
    if (FORBIDDEN_PATH_RE.test(resolved)) {
      resolved = path.resolve(defaultDir);
    }
    return path.join(resolved, "user-config.json");
  }

  function createDefaultConfig() {
    return {
      enabled: true,
      installDir: "",
      translateAttributes: true,
      enableNativeMenuZh: true,
      enabledModules: Object.assign({}, DEFAULT_ENABLED_MODULES),
      customOverrides: {},
      excludedSelectors: [],
      updatedAt: new Date().toISOString()
    };
  }

  function normalizeConfig(raw) {
    var defaults = createDefaultConfig();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return defaults;
    }

    var mergedModules = Object.assign({}, defaults.enabledModules);
    if (raw.enabledModules && typeof raw.enabledModules === "object" && !Array.isArray(raw.enabledModules)) {
      var modKeys = Object.keys(raw.enabledModules);
      for (var i = 0; i < modKeys.length; i += 1) {
        var modId = modKeys[i];
        if (typeof raw.enabledModules[modId] === "boolean") {
          mergedModules[modId] = raw.enabledModules[modId];
        }
      }
    }

    var normalizedOverrides = {};
    if (raw.customOverrides && typeof raw.customOverrides === "object" && !Array.isArray(raw.customOverrides)) {
      var overKeys = Object.keys(raw.customOverrides);
      for (var j = 0; j < overKeys.length; j += 1) {
        var sk = overKeys[j];
        var sv = raw.customOverrides[sk];
        if (typeof sk === "string" && typeof sv === "string") {
          var cleanK = sk.trim();
          var cleanV = sv.trim();
          if (cleanK && cleanV) {
            normalizedOverrides[cleanK] = cleanV;
          }
        }
      }
    }

    var normalizedSelectors = [];
    if (Array.isArray(raw.excludedSelectors)) {
      var seen = new Set();
      for (var s = 0; s < raw.excludedSelectors.length; s += 1) {
        if (typeof raw.excludedSelectors[s] === "string") {
          var cleanSel = raw.excludedSelectors[s].trim();
          if (cleanSel && !seen.has(cleanSel)) {
            seen.add(cleanSel);
            normalizedSelectors.push(cleanSel);
          }
        }
      }
    }

    return {
      enabled: typeof raw.enabled === "boolean" ? raw.enabled : defaults.enabled,
      installDir: typeof raw.installDir === "string" ? raw.installDir.trim() : defaults.installDir,
      translateAttributes:
        typeof raw.translateAttributes === "boolean"
          ? raw.translateAttributes
          : defaults.translateAttributes,
      enableNativeMenuZh:
        typeof raw.enableNativeMenuZh === "boolean"
          ? raw.enableNativeMenuZh
          : defaults.enableNativeMenuZh,
      enabledModules: mergedModules,
      customOverrides: normalizedOverrides,
      excludedSelectors: normalizedSelectors,
      updatedAt:
        typeof raw.updatedAt === "string" && raw.updatedAt.trim()
          ? raw.updatedAt.trim()
          : defaults.updatedAt
    };
  }

  function loadUserConfigSafe() {
    try {
      var configPath = resolveUserConfigPath();
      if (FORBIDDEN_PATH_RE.test(configPath) || !fs.existsSync(configPath)) {
        return createDefaultConfig();
      }
      var content = fs.readFileSync(configPath, "utf8");
      var parsed = JSON.parse(content);
      return normalizeConfig(parsed);
    } catch {
      return createDefaultConfig();
    }
  }

  function shouldSkipCore(core) {
    if (!core || core.length > 280) {
      return true;
    }
    if (LOWERCASE_ID_RE.test(core)) {
      return true;
    }
    if (
      core.indexOf("://") !== -1 ||
      core.indexOf("\\\\") !== -1 ||
      core.indexOf("./") === 0 ||
      core.indexOf("../") === 0
    ) {
      return true;
    }
    return false;
  }

  function stripMenuMnemonic(text) {
    if (text.indexOf("&") === -1) {
      return text;
    }
    var marker = "\\u0000AGY_AMP\\u0000";
    return text.replace(/&&/g, marker).replace(/&/g, "").split(marker).join("&");
  }

  function lookupNativeDictionary(core, cfg) {
    if (shouldSkipCore(core)) {
      return null;
    }
    var overrides = cfg.customOverrides || {};
    var enabledMods = cfg.enabledModules || {};

    if (Object.prototype.hasOwnProperty.call(overrides, core)) {
      return overrides[core];
    }
    if (enabledMods.electron !== false && Object.prototype.hasOwnProperty.call(ELECTRON_EXACT_MAP, core)) {
      return ELECTRON_EXACT_MAP[core];
    }

    if (enabledMods.patterns !== false && core.indexOf("\\n") === -1 && core.indexOf("\\r") === -1 && core.length <= 100) {
      for (var i = 0; i < compiledPatternsCache.length; i += 1) {
        var rule = compiledPatternsCache[i];
        if (rule.category && enabledMods[rule.category] === false) {
          continue;
        }
        var re = rule.regex;
        if (re.global || re.sticky) {
          re.lastIndex = 0;
        }
        if (re.test(core)) {
          if (re.global || re.sticky) {
            re.lastIndex = 0;
          }
          var replaced = core.replace(re, rule.replacement);
          if (replaced && replaced !== core) {
            return replaced;
          }
        }
      }
    }
    return null;
  }

  function translateMenuText(rawText) {
    if (typeof rawText !== "string" || !rawText) {
      return rawText;
    }
    var cfg = loadUserConfigSafe();
    if (cfg.enabled === false || cfg.enableNativeMenuZh === false) {
      return rawText;
    }

    var match = EDGE_WS_RE.exec(rawText);
    if (!match) {
      return rawText;
    }
    var lead = match[1];
    var core = match[2];
    var trail = match[3];
    if (!core) {
      return rawText;
    }

    // 优先尝试含助记符的完整精确匹配（例如 "&File" -> "文件(&F)"）
    var directHit = lookupNativeDictionary(core, cfg);
    if (typeof directHit === "string" && directHit) {
      return lead + directHit + trail;
    }

    // 若未命中且包含菜单助记符 "&"，去除助记符后再进行词表与正则匹配
    if (core.indexOf("&") !== -1) {
      var plainCore = stripMenuMnemonic(core);
      if (plainCore !== core) {
        var strippedHit = lookupNativeDictionary(plainCore, cfg);
        if (typeof strippedHit === "string" && strippedHit) {
          return lead + strippedHit + trail;
        }
      }
    }

    return rawText;
  }

  function translateMenuInstanceItems(menu, visited) {
    if (!menu || typeof menu !== "object" || !Array.isArray(menu.items)) {
      return;
    }
    var seen = visited || new Set();
    if (seen.has(menu)) {
      return;
    }
    seen.add(menu);

    for (var i = 0; i < menu.items.length; i += 1) {
      var item = menu.items[i];
      if (!item || typeof item !== "object") {
        continue;
      }
      try {
        if (typeof item.label === "string" && item.label) {
          var nextLabel = translateMenuText(item.label);
          if (nextLabel !== item.label) {
            item.label = nextLabel;
          }
        }
        if (typeof item.toolTip === "string" && item.toolTip) {
          var nextTip = translateMenuText(item.toolTip);
          if (nextTip !== item.toolTip) {
            item.toolTip = nextTip;
          }
        }
        if (typeof item.sublabel === "string" && item.sublabel) {
          var nextSub = translateMenuText(item.sublabel);
          if (nextSub !== item.sublabel) {
            item.sublabel = nextSub;
          }
        }
      } catch {
        // 部分平台下 MenuItem 属性可能只读，安全忽略
      }

      if (item.submenu && typeof item.submenu === "object" && Array.isArray(item.submenu.items)) {
        translateMenuInstanceItems(item.submenu, seen);
      }
    }
  }

  function cloneAndTranslateMenuItem(item) {
    if (!item || typeof item !== "object") {
      return item;
    }
    var cloned = Object.assign({}, item);
    if (typeof cloned.label === "string") {
      cloned.label = translateMenuText(cloned.label);
    }
    if (typeof cloned.toolTip === "string") {
      cloned.toolTip = translateMenuText(cloned.toolTip);
    }
    if (typeof cloned.sublabel === "string") {
      cloned.sublabel = translateMenuText(cloned.sublabel);
    }
    if (Array.isArray(cloned.submenu)) {
      cloned.submenu = cloned.submenu.map(cloneAndTranslateMenuItem);
    } else if (cloned.submenu && typeof cloned.submenu === "object" && Array.isArray(cloned.submenu.items)) {
      translateMenuInstanceItems(cloned.submenu);
    }
    return cloned;
  }

  // 1. 若用户启用汉化，在 app.isReady() 之前追加语言命令行开关
  try {
    var startupCfg = loadUserConfigSafe();
    if (
      startupCfg.enabled !== false &&
      electron &&
      electron.app &&
      typeof electron.app.isReady === "function" &&
      !electron.app.isReady() &&
      electron.app.commandLine &&
      typeof electron.app.commandLine.appendSwitch === "function"
    ) {
      electron.app.commandLine.appendSwitch("lang", "zh-CN");
    }
  } catch {
    // 忽略启动参数注入异常
  }

  // 2. 拦截 Menu.buildFromTemplate 与应用/弹出菜单，递归拷贝并翻译菜单项
  try {
    if (electron && electron.Menu) {
      var origBuildFromTemplate = electron.Menu.buildFromTemplate;
      if (typeof origBuildFromTemplate === "function") {
        electron.Menu.buildFromTemplate = function (template) {
          var args = Array.prototype.slice.call(arguments);
          if (Array.isArray(template)) {
            args[0] = template.map(cloneAndTranslateMenuItem);
          }
          return origBuildFromTemplate.apply(this, args);
        };
      }

      var origSetApplicationMenu = electron.Menu.setApplicationMenu;
      if (typeof origSetApplicationMenu === "function") {
        electron.Menu.setApplicationMenu = function (menu) {
          translateMenuInstanceItems(menu);
          return origSetApplicationMenu.apply(this, arguments);
        };
      }

      if (electron.Menu.prototype && typeof electron.Menu.prototype.popup === "function") {
        var origMenuPopup = electron.Menu.prototype.popup;
        electron.Menu.prototype.popup = function () {
          translateMenuInstanceItems(this);
          return origMenuPopup.apply(this, arguments);
        };
      }
    }
  } catch {
    // 忽略 Menu 钩子挂载异常
  }

  // 3. 拦截 Tray.prototype.setToolTip 与 setContextMenu，覆盖动态代理计数等托盘更新
  try {
    if (electron && electron.Tray && electron.Tray.prototype) {
      var origSetToolTip = electron.Tray.prototype.setToolTip;
      if (typeof origSetToolTip === "function") {
        electron.Tray.prototype.setToolTip = function (toolTip) {
          var args = Array.prototype.slice.call(arguments);
          if (typeof toolTip === "string") {
            args[0] = translateMenuText(toolTip);
          }
          return origSetToolTip.apply(this, args);
        };
      }

      var origSetContextMenu = electron.Tray.prototype.setContextMenu;
      if (typeof origSetContextMenu === "function") {
        electron.Tray.prototype.setContextMenu = function (menu) {
          translateMenuInstanceItems(menu);
          return origSetContextMenu.apply(this, arguments);
        };
      }
    }
  } catch {
    // 忽略 Tray 钩子挂载异常
  }

  // 4. 注册 IPC 处理器，供预加载脚本实时获取最新 user-config.json
  try {
    if (electron && electron.ipcMain && typeof electron.ipcMain.handle === "function") {
      if (typeof electron.ipcMain.removeHandler === "function") {
        try {
          electron.ipcMain.removeHandler("agy-zh:get-runtime-config");
        } catch {
          // 忽略无旧处理器时的异常
        }
      }
      electron.ipcMain.handle("agy-zh:get-runtime-config", function () {
        return loadUserConfigSafe();
      });
    }
  } catch {
    // 忽略 IPC 注册异常
  }

  // 5. 客户端退出时启动短生命周期更新盯防器：若官方升级覆盖了 app.asar，抢在重启前自动重汉化
  try {
    var WATCH_CLI_PATH = ${inlineWatchCliPathJson};
    var WATCH_NODE_PATH = ${inlineWatchNodePathJson};
    if (electron && electron.app && typeof electron.app.on === "function" && WATCH_CLI_PATH) {
      var spawnedPostUpdateWatch = false;
      electron.app.on("will-quit", function () {
        if (spawnedPostUpdateWatch) {
          return;
        }
        spawnedPostUpdateWatch = true;
        try {
          var cfg = loadUserConfigSafe();
          if (cfg.enabled === false) {
            return;
          }
          var resolvedDir = resolveConfigDir();
          if (!fs.existsSync(path.join(resolvedDir, "patch-state.json"))) {
            return;
          }
          if (!fs.existsSync(WATCH_CLI_PATH)) {
            return;
          }
          var cp = require("child_process");
          var nodeBin =
            WATCH_NODE_PATH && fs.existsSync(WATCH_NODE_PATH) ? WATCH_NODE_PATH : "node";
          var child = cp.spawn(
            nodeBin,
            [WATCH_CLI_PATH, "post-update-watch", "--data-dir=" + resolvedDir],
            {
              cwd: resolvedDir,
              detached: true,
              stdio: "ignore",
              windowsHide: true
            }
          );
          if (child && typeof child.unref === "function") {
            child.unref();
          }
        } catch {
          // 绝不阻塞客户端正常退出
        }
      });
    }
  } catch {
    // 忽略退出盯防注册异常
  }
})();`;
}

// ---- 导出的纯 JS 测试辅助评估器 ----//

/**
 * 创建可在无真实 Electron/DOM 环境下直接运行的纯 JS 测试评估器。
 * 暴露 `translateUiText(rawText, config)` 与 `isImmuneElementDescriptor(descriptor)`，
 * 行为与预加载运行时脚本的词表优先级、安全过滤规则及防误伤逻辑保持严格一致。
 * @param {object} [options={}] 评估器默认配置
 * @param {boolean} [options.enabled=true] 是否默认启用翻译
 * @param {Record<string, boolean>} [options.enabledModules] 默认模块开关
 * @param {Record<string, string>} [options.customOverrides] 默认自定义词条
 * @param {string[]} [options.excludedSelectors] 默认排除选择器列表
 * @returns {{
 *   translateUiText: (rawText: string, config?: object) => string,
 *   isImmuneElementDescriptor: (descriptor: object, extraExcludedSelectors?: string[]) => boolean
 * }} 纯 JS 评估辅助对象
 */
export function createEvaluatorForTesting(options = {}) {
  const defaultEnabled = options.enabled !== false;
  const defaultModules = normalizeEnabledModules(options.enabledModules);
  const defaultOverrides = normalizeCustomOverrides(options.customOverrides);
  const defaultExcludedSelectors = normalizeExcludedSelectors(options.excludedSelectors);
  const defaultTables = compileEvaluatorTables({
    enabledModules: defaultModules,
    customOverrides: defaultOverrides,
  });

  /**
   * 对单段 UI 文本执行安全过滤与词表翻译。
   * @param {string} rawText 原始文本
   * @param {object} [config] 可选单次覆盖配置
   * @returns {string} 翻译结果或原文本
   */
  function translateUiText(rawText, config) {
    if (typeof rawText !== "string" || !rawText) {
      return rawText;
    }

    if (!config) {
      if (!defaultEnabled) {
        return rawText;
      }
      return evaluateUiText(rawText, defaultTables.exactMap, defaultTables.compiledPatterns, true);
    }

    const effectiveEnabled =
      typeof config.enabled === "boolean" ? config.enabled : defaultEnabled;
    if (!effectiveEnabled) {
      return rawText;
    }

    const mergedModules = config.enabledModules
      ? normalizeEnabledModules({ ...defaultModules, ...config.enabledModules })
      : defaultModules;
    const mergedOverrides = config.customOverrides
      ? normalizeCustomOverrides({ ...defaultOverrides, ...config.customOverrides })
      : defaultOverrides;

    const tables = compileEvaluatorTables({
      enabledModules: mergedModules,
      customOverrides: mergedOverrides,
    });
    const allowPatterns = config.allowPatterns !== false;
    return evaluateUiText(rawText, tables.exactMap, tables.compiledPatterns, allowPatterns);
  }

  /**
   * 判断模拟元素描述器是否命中标签黑名单、可编辑区、防误伤类名/属性或自定义排除规则。
   * @param {object} descriptor 元素描述器
   * @param {string} [descriptor.tagName] 标签名
   * @param {string[] | string | Set<string>} [descriptor.classNames] 元素自身类名
   * @param {Record<string, unknown> | Map<string, unknown>} [descriptor.attributes] 元素属性映射
   * @param {string[] | string | Set<string>} [descriptor.ancestorClasses] 祖先元素类名集合
   * @param {string[]} [descriptor.ancestorTags] 可选祖先标签列表
   * @param {string[]} [descriptor.ancestorTagNames] 可选祖先标签列表别名
   * @param {boolean} [descriptor.isContentEditable] 是否处于可编辑上下文
   * @param {string[]} [descriptor.excludedSelectors] 附加排除选择器
   * @param {string[]} [extraExcludedSelectors] 外部临时追加的排除选择器
   * @returns {boolean} true 表示该元素受免疫保护，禁止翻译
   */
  function isImmuneElementDescriptor(descriptor, extraExcludedSelectors) {
    if (!descriptor || typeof descriptor !== "object") {
      return false;
    }

    const tagNameUpper =
      typeof descriptor.tagName === "string" ? descriptor.tagName.trim().toUpperCase() : "";
    if (tagNameUpper && (IMMUNE_TAG_SET.has(tagNameUpper) || tagNameUpper === "MJX-CONTAINER")) {
      return true;
    }

    const ancestorTagsRaw = descriptor.ancestorTags || descriptor.ancestorTagNames || [];
    const ancestorTagsUpper = Array.isArray(ancestorTagsRaw)
      ? ancestorTagsRaw
          .filter((item) => typeof item === "string" && item.trim())
          .map((item) => item.trim().toUpperCase())
      : [];
    for (const ancTag of ancestorTagsUpper) {
      if (IMMUNE_TAG_SET.has(ancTag) || ancTag === "MJX-CONTAINER") {
        return true;
      }
    }

    if (descriptor.isContentEditable === true) {
      return true;
    }

    const attrs = normalizeAttributesInput(descriptor.attributes);
    if (
      Object.prototype.hasOwnProperty.call(attrs, "contenteditable") &&
      isEditableAttributeValue(attrs.contenteditable)
    ) {
      return true;
    }
    if (
      Object.prototype.hasOwnProperty.call(attrs, "role") &&
      String(attrs.role || "").trim().toLowerCase() === "textbox"
    ) {
      return true;
    }
    if (
      Object.prototype.hasOwnProperty.call(attrs, "data-icon") &&
      attrs["data-icon"] !== undefined &&
      attrs["data-icon"] !== null &&
      attrs["data-icon"] !== false
    ) {
      return true;
    }
    if (
      Object.prototype.hasOwnProperty.call(attrs, "translate") &&
      String(attrs.translate || "").trim().toLowerCase() === "no"
    ) {
      return true;
    }

    const allClassTokens = [
      ...normalizeClassListInput(descriptor.classNames),
      ...normalizeClassListInput(attrs.class),
      ...normalizeClassListInput(attrs.classname),
      ...normalizeClassListInput(descriptor.ancestorClasses),
    ];

    const classSet = new Set(allClassTokens);
    for (const cls of allClassTokens) {
      if (BUILTIN_IMMUNE_CLASS_SET.has(cls) || cls.includes("language-")) {
        return true;
      }
    }

    const customSelectors = normalizeExcludedSelectors([
      ...defaultExcludedSelectors,
      ...(Array.isArray(descriptor.excludedSelectors) ? descriptor.excludedSelectors : []),
      ...(Array.isArray(extraExcludedSelectors) ? extraExcludedSelectors : []),
    ]);

    for (const selector of customSelectors) {
      if (
        matchSimpleSelectorOnDescriptor(
          selector,
          tagNameUpper,
          classSet,
          ancestorTagsUpper,
          attrs
        )
      ) {
        return true;
      }
    }

    return false;
  }

  return {
    translateUiText,
    isImmuneElementDescriptor,
  };
}
