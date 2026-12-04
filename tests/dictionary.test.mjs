/**
 * Antigravity 2.0 简体中文汉化套件：词库完整性与防误伤规则单元测试
 *
 * 校验词库模块注册、词条质量、Google Material Symbols 图标连字防误伤、
 * JS/TS 代码保留字防误伤、动态正则规则安全性，以及编译与检索接口行为。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  DICTIONARY_MODULES,
  PATTERN_RULES,
  getDictionaryStats,
  buildCompiledDictionary,
  searchDictionary,
} from "../src/dictionaries/index.mjs";

const EXPECTED_MODULE_IDS = [
  "sidebar",
  "chat",
  "settings",
  "permissions",
  "models",
  "customizations",
  "electron",
];

// Google Material Symbols 常见图标连字名及通用全小写标识符规则
const LOWERCASE_LIGATURE_PATTERN = /^[a-z0-9_]+$/;
const FORBIDDEN_ICON_LIGATURES = [
  "close",
  "settings",
  "search",
  "add",
  "delete",
  "check",
  "menu",
];

// JS/TS 常见保留字与内置类型名（首字母大写形态），防止代码高亮或编辑器文本被误翻
const FORBIDDEN_CODE_KEYWORDS = [
  "Function",
  "Class",
  "Return",
  "Const",
  "Async",
  "Await",
  "Boolean",
  "String",
  "Number",
  "Undefined",
  "Null",
];

const VALID_PATTERN_CATEGORIES = new Set([
  "electron",
  "git",
  "editor",
  "agent",
  "time",
  "updater",
  "remote",
  "general",
]);

// 允许原文与译文保持一致的专有品牌词条白名单
const IDENTITY_EXEMPT_KEYS = new Set(["Google Workspace"]);

test("1. 词库模块注册与词条数量规模校验", () => {
  assert.equal(DICTIONARY_MODULES.length, 7, "应注册 7 个独立词库模块");

  const registeredIds = DICTIONARY_MODULES.map((mod) => mod.id);
  for (const expectedId of EXPECTED_MODULE_IDS) {
    assert.ok(
      registeredIds.includes(expectedId),
      `缺少预期的词库模块：${expectedId}`,
    );
  }

  const stats = getDictionaryStats();
  assert.equal(stats.moduleStats.length, 7, "统计结果应包含全部 7 个模块");
  assert.ok(
    stats.totalRawEntries >= 1400,
    `原始总词条数应不少于 1400，当前为 ${stats.totalRawEntries}`,
  );
  assert.ok(
    stats.totalUniqueEntries >= 1400,
    `去重总词条数应不少于 1400，当前为 ${stats.totalUniqueEntries}`,
  );

  for (const modStat of stats.moduleStats) {
    assert.ok(
      modStat.count >= 120,
      `模块 ${modStat.id} (${modStat.name}) 词条数应不少于 120，当前为 ${modStat.count}`,
    );
  }
});

test("2. 所有模块词条键值格式与翻译有效性校验", () => {
  for (const mod of DICTIONARY_MODULES) {
    assert.ok(mod.id && typeof mod.id === "string", "模块 id 必须为非空字符串");
    assert.ok(mod.name && typeof mod.name === "string", `模块 ${mod.id} 名称不能为空`);

    const entries = Object.entries(mod.entries);
    assert.ok(entries.length > 0, `模块 ${mod.id} 词条映射不能为空`);

    for (const [key, value] of entries) {
      assert.equal(typeof key, "string", `模块 ${mod.id} 存在非字符串键`);
      assert.equal(typeof value, "string", `模块 ${mod.id} 键 "${key}" 的译文不是字符串`);
      assert.ok(key.trim().length > 0, `模块 ${mod.id} 存在空白键名`);
      assert.ok(value.trim().length > 0, `模块 ${mod.id} 键 "${key}" 的译文为空`);

      // 首尾不允许存在多余换行符
      assert.equal(
        key,
        key.replace(/^[\r\n]+|[\r\n]+$/g, ""),
        `模块 ${mod.id} 键 "${key}" 首尾包含多余换行`,
      );
      assert.equal(
        value,
        value.replace(/^[\r\n]+|[\r\n]+$/g, ""),
        `模块 ${mod.id} 键 "${key}" 的译文 "${value}" 首尾包含多余换行`,
      );

      // 英文原键与译文不应完全相同（专有品牌白名单豁免除外）
      if (!IDENTITY_EXEMPT_KEYS.has(key)) {
        assert.notEqual(
          key,
          value,
          `模块 ${mod.id} 存在未翻译词条（原文与译文完全一致）："${key}"`,
        );
      }
    }
  }
});

test("3. Google Material Symbols 图标连字防误伤校验", () => {
  const offendingKeys = [];

  for (const mod of DICTIONARY_MODULES) {
    for (const key of Object.keys(mod.entries)) {
      if (LOWERCASE_LIGATURE_PATTERN.test(key)) {
        offendingKeys.push(`${mod.id}:${key}`);
      }
    }
  }

  assert.equal(
    offendingKeys.length,
    0,
    `严禁出现全小写字母/数字/下划线单词键（防止误伤 Material Symbols 图标连字），命中：${offendingKeys.join(", ")}`,
  );

  // 显式抽检高频危险图标连字词
  const compiled = buildCompiledDictionary();
  for (const iconName of FORBIDDEN_ICON_LIGATURES) {
    assert.equal(
      Object.hasOwn(compiled.exactMap, iconName),
      false,
      `高危图标连字 "${iconName}" 绝不能出现在 EXACT_MAP 中`,
    );
  }
});

test("4. JS/TS 代码保留字防误伤校验", () => {
  const offendingKeywords = [];

  for (const mod of DICTIONARY_MODULES) {
    for (const keyword of FORBIDDEN_CODE_KEYWORDS) {
      if (Object.hasOwn(mod.entries, keyword)) {
        offendingKeywords.push(`${mod.id}:${keyword}`);
      }
    }
  }

  assert.equal(
    offendingKeywords.length,
    0,
    `严禁收录 JS/TS 常见保留字（防止误伤代码块或变量标签），命中：${offendingKeywords.join(", ")}`,
  );
});

test("5. 动态正则规则安全性、全串锚定与替换效果校验", () => {
  assert.ok(
    PATTERN_RULES.length >= 25,
    `PATTERN_RULES 规则数量应不少于 25，当前为 ${PATTERN_RULES.length}`,
  );

  const seenIds = new Set();

  for (const rule of PATTERN_RULES) {
    assert.ok(rule.id && typeof rule.id === "string", "规则 id 必须为非空字符串");
    assert.equal(seenIds.has(rule.id), false, `发现重复的正则规则 id：${rule.id}`);
    seenIds.add(rule.id);

    assert.ok(
      VALID_PATTERN_CATEGORIES.has(rule.category),
      `规则 ${rule.id} 的 category "${rule.category}" 不在合法分类集合内`,
    );

    assert.equal(typeof rule.regexSource, "string", `规则 ${rule.id} 缺少 regexSource`);
    assert.ok(
      rule.regexSource.startsWith("^"),
      `规则 ${rule.id} 的 regexSource 必须以 ^ 开头以保证全串锚定：${rule.regexSource}`,
    );
    assert.ok(
      rule.regexSource.endsWith("$"),
      `规则 ${rule.id} 的 regexSource 必须以 $ 结尾以保证全串锚定：${rule.regexSource}`,
    );

    assert.equal(typeof rule.flags, "string", `规则 ${rule.id} 的 flags 必须为字符串`);
    assert.ok(
      typeof rule.replacement === "string" && rule.replacement.length > 0,
      `规则 ${rule.id} 的 replacement 不能为空`,
    );

    // 验证正则可正常编译，无语法异常
    assert.doesNotThrow(
      () => new RegExp(rule.regexSource, rule.flags),
      `规则 ${rule.id} 正则编译失败`,
    );
  }

  // 辅助函数：对单条 UI 文本依次应用动态规则，仅完整匹配时替换
  const applyPatternRules = (inputText) => {
    for (const rule of PATTERN_RULES) {
      const regex = new RegExp(rule.regexSource, rule.flags);
      if (regex.test(inputText)) {
        return inputText.replace(regex, rule.replacement);
      }
    }
    return inputText;
  };

  // 验证典型动态文本替换
  assert.equal(applyPatternRules("3 agents running"), "3 个代理运行中");
  assert.equal(applyPatternRules("1 file changed"), "1 个文件已变更");
  assert.equal(applyPatternRules("5m ago"), "5 分钟前");
  assert.equal(applyPatternRules("Ln 12, Col 8"), "第 12 行，第 8 列");

  // 验证全串锚定保护：包含在长句或正文中的子串不应被误替换
  const embeddedSentence = "Status check: 3 agents running in background";
  assert.equal(
    applyPatternRules(embeddedSentence),
    embeddedSentence,
    "全串锚定规则不应匹配仅作为长句一部分的子串",
  );
});

test("6. buildCompiledDictionary 编译开关与自定义覆盖优先级校验", () => {
  const defaultCompiled = buildCompiledDictionary();
  assert.equal(defaultCompiled.activeModuleCount, 7, "默认应启用全部 7 个词库模块");
  assert.equal(
    defaultCompiled.patternCount,
    PATTERN_RULES.length,
    "默认应启用全部动态正则规则",
  );
  assert.equal(defaultCompiled.customCount, 0, "未传自定义词条时 customCount 应为 0");

  // 找出仅存在于 sidebar 模块、不与其他模块重叠的专属词条
  const sidebarModule = DICTIONARY_MODULES.find((mod) => mod.id === "sidebar");
  assert.ok(sidebarModule, "应存在 sidebar 模块");
  const otherKeys = new Set();
  for (const mod of DICTIONARY_MODULES) {
    if (mod.id !== "sidebar") {
      for (const key of Object.keys(mod.entries)) {
        otherKeys.add(key);
      }
    }
  }
  const sidebarExclusiveKeys = Object.keys(sidebarModule.entries).filter(
    (key) => !otherKeys.has(key),
  );
  assert.ok(
    sidebarExclusiveKeys.length > 0,
    "sidebar 模块应至少包含一条仅属于自身的专属词条",
  );

  // 关闭 sidebar 模块后，验证其专属词条被排除，而其他模块不受影响
  const withoutSidebar = buildCompiledDictionary({
    enabledModules: { sidebar: false },
  });
  assert.equal(withoutSidebar.activeModuleCount, 6, "关闭 sidebar 后启用模块数应为 6");
  for (const exclusiveKey of sidebarExclusiveKeys.slice(0, 10)) {
    assert.equal(
      Object.hasOwn(withoutSidebar.exactMap, exclusiveKey),
      false,
      `关闭 sidebar 后不应包含专属词条 "${exclusiveKey}"`,
    );
  }

  // 验证用户自定义译文优先级高于内置词库
  assert.ok(
    Object.hasOwn(defaultCompiled.exactMap, "New Conversation"),
    '内置词库应包含 "New Conversation"',
  );
  const customTranslation = "开启新会话";
  const withCustomOverride = buildCompiledDictionary({
    customOverrides: {
      "New Conversation": customTranslation,
    },
  });
  assert.equal(withCustomOverride.customCount, 1, "customCount 应准确统计 1 条覆盖");
  assert.equal(
    withCustomOverride.exactMap["New Conversation"],
    customTranslation,
    "自定义译文优先级必须高于内置词库",
  );
});

test("7. searchDictionary 检索、过滤、自定义词条与 limit 裁剪校验", () => {
  // 英文检索（不区分大小写）
  const enResult = searchDictionary({ query: "new conversation" });
  assert.ok(enResult.totalMatches >= 1, "英文检索应至少命中 1 条");
  assert.ok(
    enResult.items.some((item) => item.key === "New Conversation"),
    '英文检索结果应包含 "New Conversation"',
  );

  // 中文译文检索
  const zhResult = searchDictionary({ query: "侧边栏" });
  assert.ok(zhResult.totalMatches >= 1, "中文译文检索应至少命中 1 条");
  assert.ok(
    zhResult.items.every(
      (item) =>
        item.key.toLowerCase().includes("侧边栏") ||
        item.translation.includes("侧边栏"),
    ),
    "中文检索返回的每条结果都应包含查询词",
  );

  // 按 moduleId 过滤
  const sidebarOnlyResult = searchDictionary({
    query: "Sidebar",
    moduleId: "sidebar",
  });
  assert.ok(sidebarOnlyResult.totalMatches >= 1, "限定 sidebar 模块应能命中词条");
  assert.ok(
    sidebarOnlyResult.items.every((item) => item.moduleId === "sidebar"),
    "按 moduleId 过滤时所有结果的 moduleId 必须匹配",
  );

  // 自定义词条模块（custom）检索
  const customOnlyResult = searchDictionary({
    query: "开启新会话",
    moduleId: "custom",
    customOverrides: {
      "New Conversation": "开启新会话",
      "Toggle Sidebar": "切换侧边栏覆盖",
    },
  });
  assert.equal(customOnlyResult.moduleId, "custom");
  assert.equal(customOnlyResult.totalMatches, 1);
  assert.deepEqual(customOnlyResult.items[0], {
    key: "New Conversation",
    translation: "开启新会话",
    moduleId: "custom",
    moduleName: "用户自定义词条",
  });

  // limit 上限裁剪与返回条数限制
  const limitedResult = searchDictionary({ query: "a", limit: 5 });
  assert.ok(
    limitedResult.totalMatches > 5,
    "测试 limit 裁剪前总命中数应大于 5",
  );
  assert.equal(limitedResult.returnedCount, 5, "returnedCount 应受 limit=5 限制");
  assert.equal(limitedResult.items.length, 5, "items 长度应受 limit=5 限制");

  // 验证最大上限 200 裁剪保护
  const cappedResult = searchDictionary({ query: "", limit: 999 });
  assert.ok(cappedResult.totalMatches > 200, "全库词条数应超过 200");
  assert.equal(cappedResult.returnedCount, 200, "limit 超过 200 时应被裁剪为 200");
  assert.equal(cappedResult.items.length, 200, "items 长度上限应为 200");
});
