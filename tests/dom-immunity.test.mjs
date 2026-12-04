/**
 * Antigravity 2.0 简体中文汉化套件：DOM 翻译与代码/终端/图标防误伤专项测试
 *
 * 覆盖源码注入幂等性与无损剥离、标签/选择器/可编辑区免疫、
 * 连字图标与路径/URL/超长文本跳过、空白保留与动态模板翻译、
 * 以及生成的预加载脚本与主进程钩子在 vm 沙盒中的编译和模拟执行验证。
 */

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { createRequire } from "node:module";

import {
  MARKER_START,
  MARKER_END,
  IMMUNE_TAG_NAMES,
  BUILTIN_IMMUNE_SELECTORS,
  stripInjectedBlock,
  injectIntoPreloadSource,
  injectIntoMainSource,
  buildPreloadRuntimeScript,
  buildMainHookScript,
  createEvaluatorForTesting,
} from "../src/core/runtime-builder.mjs";

const requireFromHere = createRequire(import.meta.url);

/**
 * 统计字符串中指定子串的非重叠出现次数。
 * @param {string} haystack 目标文本
 * @param {string} needle 待统计子串
 * @returns {number} 出现次数
 */
function countOccurrences(haystack, needle) {
  let count = 0;
  let offset = 0;
  while (true) {
    const idx = haystack.indexOf(needle, offset);
    if (idx === -1) {
      break;
    }
    count += 1;
    offset = idx + needle.length;
  }
  return count;
}

/**
 * 构建用于主进程钩子 vm 模拟执行的轻量级 Electron 与运行环境 Mock。
 * @param {object} [options] 可选配置
 * @param {boolean} [options.appReady=false] 模拟 app.isReady() 返回值
 * @param {string|null} [options.userConfigJson=null] 模拟磁盘 user-config.json 内容
 * @returns {object} 包含 vm 上下文与观测记录的对象
 */
function createMainHookVmEnvironment(options = {}) {
  const realPath = requireFromHere("path");
  const realOs = requireFromHere("os");

  const appendedSwitches = [];
  const ipcHandlers = new Map();
  const capturedMenuTemplates = [];
  const capturedTooltips = [];
  let applicationMenuArg = null;
  let trayContextMenuArg = null;

  const mockFs = {
    existsSync(targetPath) {
      if (options.userConfigJson !== null && String(targetPath).endsWith("user-config.json")) {
        return true;
      }
      return false;
    },
    readFileSync() {
      if (options.userConfigJson !== null) {
        return options.userConfigJson;
      }
      throw new Error("ENOENT");
    },
  };

  function MockTray() {}
  MockTray.prototype.setToolTip = function setToolTip(text) {
    capturedTooltips.push(text);
  };
  MockTray.prototype.setContextMenu = function setContextMenu(menu) {
    trayContextMenuArg = menu;
  };

  function convertTemplateToMenuItems(template) {
    return template.map((entry) => {
      const cloned = { ...entry };
      if (Array.isArray(cloned.submenu)) {
        cloned.submenu = { items: convertTemplateToMenuItems(cloned.submenu) };
      }
      return cloned;
    });
  }

  function MockMenu() {}
  MockMenu.buildFromTemplate = function buildFromTemplate(template) {
    capturedMenuTemplates.push(template);
    return {
      items: convertTemplateToMenuItems(template),
    };
  };
  MockMenu.setApplicationMenu = function setApplicationMenu(menu) {
    applicationMenuArg = menu;
  };
  MockMenu.prototype.popup = function popup() {};

  const mockElectron = {
    app: {
      isReady: () => Boolean(options.appReady),
      commandLine: {
        appendSwitch(name, value) {
          appendedSwitches.push([name, value]);
        },
      },
    },
    Menu: MockMenu,
    Tray: MockTray,
    ipcMain: {
      removeHandler(channel) {
        ipcHandlers.delete(channel);
      },
      handle(channel, handler) {
        ipcHandlers.set(channel, handler);
      },
    },
  };

  const sandboxRequire = (moduleId) => {
    if (moduleId === "electron") {
      return mockElectron;
    }
    if (moduleId === "fs") {
      return mockFs;
    }
    if (moduleId === "path") {
      return realPath;
    }
    if (moduleId === "os") {
      return realOs;
    }
    throw new Error(`未预期的模块依赖请求: ${moduleId}`);
  };

  const contextGlobal = {
    console,
    process: { env: {} },
    require: sandboxRequire,
    Set,
    Map,
    RegExp,
    Date,
    Object,
    Array,
    String,
    JSON,
  };
  contextGlobal.global = contextGlobal;
  contextGlobal.globalThis = contextGlobal;

  return {
    context: vm.createContext(contextGlobal),
    electron: mockElectron,
    appendedSwitches,
    ipcHandlers,
    capturedMenuTemplates,
    capturedTooltips,
    getApplicationMenu: () => applicationMenuArg,
    getTrayContextMenu: () => trayContextMenuArg,
  };
}

// ---- 1. 注入标记幂等性与无损剥离测试 ---- //

test("1.1 injectIntoPreloadSource 连续注入 3 次幂等且 stripInjectedBlock 100% 恢复原字节", () => {
  const sampleVariants = [
    '"use strict";\nconst { contextBridge } = require("electron");\nconsole.log("preload ready");\n',
    '"use strict";\n// 无末尾换行符的 preload 源码\nwindow.__PRELOAD__ = true;',
  ];

  for (const originalPreload of sampleVariants) {
    const firstInject = injectIntoPreloadSource(originalPreload, "(function(){/* payload */})();");
    const secondInject = injectIntoPreloadSource(firstInject, "(function(){/* payload */})();");
    const thirdInject = injectIntoPreloadSource(secondInject, "(function(){/* payload */})();");

    assert.equal(secondInject, firstInject, "第 2 次注入产物应与第 1 次完全一致");
    assert.equal(thirdInject, firstInject, "第 3 次注入产物应与第 1 次完全一致");
    assert.equal(countOccurrences(thirdInject, MARKER_START), 1, "起始注入标记只能出现 1 次");
    assert.equal(countOccurrences(thirdInject, MARKER_END), 1, "结束注入标记只能出现 1 次");

    const stripped = stripInjectedBlock(thirdInject);
    assert.equal(stripped, originalPreload, "剥离注入块后应与原始 preload 源码逐字符一致");
    assert.deepEqual(
      Buffer.from(stripped, "utf8"),
      Buffer.from(originalPreload, "utf8"),
      "剥离注入块后的 UTF-8 字节流应 100% 还原"
    );
  }
});

test("1.2 injectIntoMainSource 连续注入 3 次幂等且 stripInjectedBlock 100% 恢复原字节", () => {
  const mainWithElectronAnchor = [
    '"use strict";',
    'Object.defineProperty(exports, "__esModule", { value: true });',
    'const electron_1 = require("electron");',
    'electron_1.app.whenReady().then(() => { console.log("ready"); });',
    "",
  ].join("\n");

  const mainWithStrictFallback = [
    "'use strict';",
    'const core = require("./bootstrap");',
    "core.start();",
  ].join("\n");

  for (const originalMain of [mainWithElectronAnchor, mainWithStrictFallback]) {
    const firstInject = injectIntoMainSource(originalMain);
    const secondInject = injectIntoMainSource(firstInject);
    const thirdInject = injectIntoMainSource(secondInject);

    assert.equal(secondInject, firstInject, "main.js 第 2 次注入应与第 1 次完全一致");
    assert.equal(thirdInject, firstInject, "main.js 第 3 次注入应与第 1 次完全一致");
    assert.equal(countOccurrences(thirdInject, MARKER_START), 1, "main.js 起始标记只能出现 1 次");
    assert.equal(countOccurrences(thirdInject, MARKER_END), 1, "main.js 结束标记只能出现 1 次");

    const stripped = stripInjectedBlock(thirdInject);
    assert.equal(stripped, originalMain, "剥离注入块后应 100% 恢复原始 main.js 文本");
    assert.deepEqual(
      Buffer.from(stripped, "utf8"),
      Buffer.from(originalMain, "utf8"),
      "剥离注入块后的 UTF-8 字节流应 100% 还原"
    );
  }

  // 验证优先级：存在 electron_1 锚点时注入块必须紧跟其后
  const injectedMain = injectIntoMainSource(mainWithElectronAnchor);
  const anchorPos = injectedMain.indexOf('const electron_1 = require("electron");');
  const markerPos = injectedMain.indexOf(MARKER_START);
  assert.ok(anchorPos !== -1 && markerPos > anchorPos, "注入块应位于 electron_1 导入语句之后");
});

// ---- 2. 代码、终端、数学公式与连字图标防误伤测试 ---- //

test("2.1 源码/终端/公式标签黑名单及后代元素均被判定为免疫", () => {
  const evaluator = createEvaluatorForTesting();
  const requiredImmuneTags = ["CODE", "PRE", "KBD", "TEXTAREA", "SCRIPT", "STYLE", "SVG"];

  for (const tag of requiredImmuneTags) {
    assert.ok(IMMUNE_TAG_NAMES.includes(tag), `IMMUNE_TAG_NAMES 应包含 ${tag}`);
    assert.equal(
      evaluator.isImmuneElementDescriptor({ tagName: tag }),
      true,
      `标签 <${tag}> 自身应被判定为免疫`
    );
    assert.equal(
      evaluator.isImmuneElementDescriptor({ tagName: tag.toLowerCase() }),
      true,
      `小写标签 <${tag.toLowerCase()}> 也应被判定为免疫`
    );
    assert.equal(
      evaluator.isImmuneElementDescriptor({
        tagName: "SPAN",
        ancestorTags: ["DIV", tag],
      }),
      true,
      `嵌套在 <${tag}> 内部的 <span> 后代元素应继承免疫`
    );
  }
});

test("2.2 编辑器、高亮、终端、公式、图标字体、禁译标记、可编辑区与自定义选择器严格免疫", () => {
  const evaluator = createEvaluatorForTesting({
    excludedSelectors: [".custom-raw-region", "#debug-console-output"],
  });

  // 校验内置选择器常量中覆盖关键防误伤条目
  assert.ok(BUILTIN_IMMUNE_SELECTORS.includes(".monaco-editor"));
  assert.ok(BUILTIN_IMMUNE_SELECTORS.includes(".xterm-rows"));
  assert.ok(BUILTIN_IMMUNE_SELECTORS.includes(".google-symbols"));

  const immuneCases = [
    { desc: { tagName: "DIV", classNames: ["monaco-editor"] }, label: ".monaco-editor 自身" },
    { desc: { tagName: "SPAN", ancestorClasses: ["monaco-editor"] }, label: ".monaco-editor 后代" },
    { desc: { tagName: "DIV", classNames: ["prismjs"] }, label: ".prismjs" },
    { desc: { tagName: "CODE", classNames: ["language-ts"] }, label: "code.language-ts" },
    { desc: { tagName: "SPAN", classNames: ["language-ts"] }, label: ".language-ts 类名" },
    { desc: { tagName: "SPAN", classNames: ["token", "keyword"] }, label: ".token" },
    { desc: { tagName: "DIV", classNames: ["xterm-rows"] }, label: ".xterm-rows" },
    { desc: { tagName: "SPAN", ancestorClasses: ["xterm-rows"] }, label: ".xterm-rows 后代" },
    { desc: { tagName: "SPAN", classNames: ["katex"] }, label: ".katex" },
    { desc: { tagName: "SPAN", classNames: ["google-symbols"] }, label: ".google-symbols" },
    { desc: { tagName: "SPAN", classNames: ["material-symbols-outlined"] }, label: ".material-symbols-outlined" },
    { desc: { tagName: "I", classNames: ["codicon", "codicon-gear"] }, label: ".codicon" },
    { desc: { tagName: "SPAN", attributes: { translate: "no" } }, label: '[translate="no"]' },
    { desc: { tagName: "DIV", classNames: ["notranslate"] }, label: ".notranslate" },
    { desc: { tagName: "DIV", isContentEditable: true }, label: "isContentEditable: true" },
    { desc: { tagName: "DIV", attributes: { contenteditable: "true" } }, label: 'contenteditable="true"' },
    { desc: { tagName: "DIV", attributes: { role: "textbox" } }, label: 'role="textbox"' },
    { desc: { tagName: "DIV", classNames: ["custom-raw-region"] }, label: "全局自定义 excludedSelectors 类选择器" },
    { desc: { tagName: "DIV", attributes: { id: "debug-console-output" } }, label: "全局自定义 excludedSelectors ID 选择器" },
  ];

  for (const item of immuneCases) {
    assert.equal(
      evaluator.isImmuneElementDescriptor(item.desc),
      true,
      `${item.label} 必须被严格免疫保护`
    );
  }

  // 验证单次附加 excludedSelectors 与元素级 excludedSelectors 生效
  assert.equal(
    evaluator.isImmuneElementDescriptor(
      { tagName: "SPAN", attributes: { "data-raw": "1" } },
      ['[data-raw="1"]']
    ),
    true,
    "extraExcludedSelectors 属性选择器应触发免疫"
  );
  assert.equal(
    evaluator.isImmuneElementDescriptor({
      tagName: "AGY-RAW-WIDGET",
      excludedSelectors: ["agy-raw-widget"],
    }),
    true,
    "descriptor.excludedSelectors 标签选择器应触发免疫"
  );

  // 对照组：普通 UI 按钮元素不应误判为免疫
  assert.equal(
    evaluator.isImmuneElementDescriptor({
      tagName: "BUTTON",
      classNames: ["agy-btn", "primary"],
      attributes: { role: "button", type: "button" },
      ancestorTags: ["DIV", "MAIN"],
    }),
    false,
    "普通界面按钮元素不应被判定为免疫"
  );
});

test("2.3 全小写连字图标单词、文件路径、URL 与超长段落原样保留不翻译", () => {
  // 故意加入针对图标连字词与路径的覆盖词条，验证安全过滤器仍能硬性拦截防误伤
  const evaluator = createEvaluatorForTesting({
    customOverrides: {
      settings: "不应该被翻译的设置图标",
      close: "不应该被翻译的关闭图标",
      search: "不应该被翻译的搜索图标",
      chat_add_on: "不应该被翻译的对话图标",
      "C:\\Users\\demo\\file.ts": "不应该被翻译的路径",
      "https://github.com/HQY-DEBUG/antigravity-chinese": "不应该被翻译的链接",
    },
  });

  const protectedLiterals = [
    "settings",
    "close",
    "search",
    "chat_add_on",
    "  settings  ",
    "C:\\Users\\demo\\file.ts",
    "/usr/local/bin/node",
    "./src/core/runtime-builder.mjs",
    "../dist/main.js",
    "https://github.com/HQY-DEBUG/antigravity-chinese",
    "http://127.0.0.1:8080/health",
  ];

  for (const text of protectedLiterals) {
    assert.equal(
      evaluator.translateUiText(text),
      text,
      `受保护的标识/路径/URL 文本 "${text}" 应原样保留`
    );
  }

  // 超长段落（> 160 字符）即使由常见词构成也必须跳过，避免破坏长段正文或代码说明
  const longParagraph =
    "New Conversation ".repeat(11).trim() + " - detailed documentation paragraph exceeding limit.";
  assert.ok(longParagraph.length > 160, "测试用超长段落长度应大于 160 字符");
  assert.equal(
    evaluator.translateUiText(longParagraph),
    longParagraph,
    "超过 160 字符的超长段落应原样保留不翻译"
  );
});

// ---- 3. 精确词条、前后空白保留与动态模板翻译测试 ---- //

test("3.1 精确词条翻译与前后空白完整保留", () => {
  const evaluator = createEvaluatorForTesting();

  assert.equal(evaluator.translateUiText("New Conversation"), "新建对话");
  assert.equal(
    evaluator.translateUiText("  New Conversation  "),
    "  新建对话  ",
    "前置与后置空格应完整保留"
  );
  assert.equal(
    evaluator.translateUiText("\n\tNew Conversation\r\n"),
    "\n\t新建对话\r\n",
    "前后换行与制表符应完整保留"
  );
});

test("3.2 动态模板正则翻译生效", () => {
  const evaluator = createEvaluatorForTesting();

  assert.equal(evaluator.translateUiText("3 agents running"), "3 个代理运行中");
  assert.equal(evaluator.translateUiText("1 agent running"), "1 个代理运行中");
  assert.equal(evaluator.translateUiText(" 5 files changed "), " 5 个文件已变更 ");
  assert.equal(evaluator.translateUiText("Step 2 of 5"), "第 2 / 5 步");
});

test("3.3 用户 customOverrides 覆盖与 enabledModules 模块级关闭生效", () => {
  const customEvaluator = createEvaluatorForTesting({
    customOverrides: {
      "New Conversation": "开启自定义对话",
    },
  });
  assert.equal(
    customEvaluator.translateUiText("  New Conversation  "),
    "  开启自定义对话  ",
    "customOverrides 应优先覆盖内置词库并保留前后空白"
  );

  // 关闭 settings 模块后，专属 settings 词条不再翻译，但未关闭的 sidebar 模块继续生效
  const partialEvaluator = createEvaluatorForTesting({
    enabledModules: {
      settings: false,
    },
  });
  assert.equal(
    partialEvaluator.translateUiText("General Settings"),
    "General Settings",
    "settings 模块关闭后其专属词条应保持原文"
  );
  assert.equal(
    partialEvaluator.translateUiText("Project Overrides"),
    "Project Overrides",
    "settings 模块关闭后 Project Overrides 应保持原文"
  );
  assert.equal(
    partialEvaluator.translateUiText("New Conversation"),
    "新建对话",
    "未关闭的 sidebar 模块词条仍应正常翻译"
  );

  // 单次调用关闭总开关
  assert.equal(
    partialEvaluator.translateUiText("New Conversation", { enabled: false }),
    "New Conversation",
    "enabled: false 时应跳过翻译"
  );
});

// ---- 4. 预加载脚本与主进程钩子 VM 编译及模拟执行测试 ---- //

test("4.1 buildPreloadRuntimeScript 与 buildMainHookScript 可通过 vm.Script 合法编译", () => {
  const preloadScript = buildPreloadRuntimeScript();
  const mainHookScript = buildMainHookScript();

  assert.equal(typeof preloadScript, "string");
  assert.ok(preloadScript.length > 1000, "预加载脚本内容不应为空");
  assert.equal(typeof mainHookScript, "string");
  assert.ok(mainHookScript.length > 1000, "主进程钩子脚本内容不应为空");

  assert.doesNotThrow(() => {
    new vm.Script(preloadScript, { filename: "preload-runtime.js" });
  }, "buildPreloadRuntimeScript() 生成的脚本应 100% 语法合法");

  assert.doesNotThrow(() => {
    new vm.Script(mainHookScript, { filename: "main-hook.js" });
  }, "buildMainHookScript() 生成的脚本应 100% 语法合法");
});

test("4.2 主进程钩子在 vm + Mock Electron 中正确汉化菜单/托盘且不污染原始模板", async () => {
  const mainHookScript = buildMainHookScript({
    dataDir: "e:\\non-existent-test-dir-for-agy-zh",
  });
  const env = createMainHookVmEnvironment({ appReady: false });

  const compiled = new vm.Script(mainHookScript, { filename: "main-hook.js" });
  compiled.runInContext(env.context);

  // 验证启动语言参数注入
  assert.deepEqual(
    env.appendedSwitches,
    [["lang", "zh-CN"]],
    "在 app.isReady() === false 时应注入 lang=zh-CN 开关"
  );

  // 构造原始菜单模板（故意不冻结，以严密检测是否发生原地修改污染）
  const originalTemplate = [
    {
      label: "&File",
      submenu: [
        { label: "New Window" },
        { label: "Toggle Developer Tools" },
        { label: "3 agents running" },
      ],
    },
    {
      label: "settings",
      toolTip: "3 agents running",
    },
  ];
  const snapshotBeforeBuild = structuredClone(originalTemplate);

  const builtMenu = env.electron.Menu.buildFromTemplate(originalTemplate);

  // 验证原模板对象未被原地污染
  assert.deepEqual(
    originalTemplate,
    snapshotBeforeBuild,
    "Menu.buildFromTemplate 必须深拷贝菜单项，禁止原地修改原始模板对象"
  );

  // 验证翻译结果
  assert.equal(builtMenu.items[0].label, "文件(&F)", '菜单项 "&File" 应汉化为 "文件(&F)"');
  assert.equal(
    builtMenu.items[0].submenu.items[0].label,
    "新建窗口",
    '子菜单项 "New Window" 应汉化为 "新建窗口"'
  );
  assert.equal(
    builtMenu.items[0].submenu.items[1].label,
    "切换开发人员工具",
    '子菜单项 "Toggle Developer Tools" 应汉化为 "切换开发人员工具"'
  );
  assert.equal(
    builtMenu.items[0].submenu.items[2].label,
    "3 个代理运行中",
    '动态菜单项 "3 agents running" 应汉化为 "3 个代理运行中"'
  );
  assert.equal(
    builtMenu.items[1].label,
    "settings",
    '全小写图标/标识 "settings" 不得在菜单中被误伤翻译'
  );
  assert.equal(
    builtMenu.items[1].toolTip,
    "3 个代理运行中",
    '菜单项 toolTip "3 agents running" 应汉化为 "3 个代理运行中"'
  );

  // 验证 Tray.prototype.setToolTip 拦截
  const tray = new env.electron.Tray();
  tray.setToolTip("3 agents running");
  assert.deepEqual(
    env.capturedTooltips,
    ["3 个代理运行中"],
    "Tray.prototype.setToolTip 应翻译动态代理运行计数"
  );

  // 验证 ipcMain.handle 注册的配置获取通道
  assert.ok(
    env.ipcHandlers.has("agy-zh:get-runtime-config"),
    '应注册 "agy-zh:get-runtime-config" IPC 处理器'
  );
  const configHandler = env.ipcHandlers.get("agy-zh:get-runtime-config");
  const returnedConfig = await configHandler();
  assert.equal(returnedConfig.enabled, true);
  assert.equal(returnedConfig.enableNativeMenuZh, true);
  assert.equal(returnedConfig.enabledModules.electron, true);
});

// ---- 回归：注入脚本异常隔离（Codex 评审发现）----//

test("注入脚本同步抛错时不会中断原 preload 后续逻辑，且幂等剥离仍然无损", () => {
  const originalPreload = '"use strict";\nglobalThis.__before = true;\n';
  const brokenPayload = '(() => { throw new Error("模拟初始化失败"); })();';
  const injected = injectIntoPreloadSource(originalPreload, brokenPayload);

  // 在注入块之后追加一句，模拟 preload 里排在后面的原有逻辑
  const sandbox = { console: { error() {} }, __after: false };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(`${injected}\n__after = true;`, sandbox);

  assert.equal(sandbox.__before, true);
  assert.equal(sandbox.__after, true, "注入块抛错后，后续代码必须仍然执行");

  assert.equal(stripInjectedBlock(injected), originalPreload);
  assert.equal(injectIntoPreloadSource(injected, brokenPayload), injected);
});
