/**
 * MCP 服务协议级测试：以子进程方式启动 server/index.mjs，通过 stdio 走真实 JSON-RPC 流程。
 * 所有数据写入临时目录，不触碰真实客户端。
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";

const SERVER_ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "server", "index.mjs");
const UI_URI = "ui://antigravity-chinese/app.html";

let tempDir;
let child;
let nextId = 1;
let stdoutBuffer = "";
const pendingRequests = new Map();

function sendRequest(method, params = {}, timeoutMs = 15000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error(`请求超时: ${method}`));
    }, timeoutMs);
    pendingRequests.set(id, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
}

function callTool(name, args = {}) {
  return sendRequest("tools/call", { name, arguments: args });
}

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-zh-mcp-"));
  child = spawn(process.execPath, [SERVER_ENTRY, `--data-dir=${path.join(tempDir, "data")}`], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, AGY_ZH_NO_UPDATE_PROMPT: "1" },
    windowsHide: true,
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk;
    let newlineIndex;
    while ((newlineIndex = stdoutBuffer.indexOf("\n")) !== -1) {
      const line = stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, "");
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      if (!line.trim()) {
        continue;
      }
      // stdout 只允许输出合法 JSON-RPC，任何杂质都会让此处抛错并使测试失败
      const message = JSON.parse(line);
      const pending = pendingRequests.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        pendingRequests.delete(message.id);
        pending.resolve(message);
      }
    }
  });
});

after(() => {
  child.kill();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("1. initialize 握手并声明 tools 与 resources 能力", async () => {
  const response = await sendRequest("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  });
  assert.equal(response.result.serverInfo.name, "antigravity-chinese");
  assert.ok(response.result.capabilities.tools);
  assert.ok(response.result.capabilities.resources);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const pong = await sendRequest("ping");
  assert.deepEqual(pong.result, {});
});

test("2. tools/list 声明 7 个工具，open_chinese_panel 带 MCP App 元数据", async () => {
  const response = await sendRequest("tools/list");
  const names = response.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "apply_localization",
    "get_localization_status",
    "open_chinese_panel",
    "restore_localization",
    "search_dictionary",
    "update_user_config",
    "verify_localization",
  ]);
  const panel = response.result.tools.find((tool) => tool.name === "open_chinese_panel");
  assert.equal(panel._meta.ui.resourceUri, UI_URI);
  const entryTypes = panel._meta["com.google.antigravity/ui"].entrypoints.map((entry) => entry.type);
  assert.deepEqual(entryTypes, ["aux_pane", "global"]);
});

test("3. resources/list 与 resources/read 返回 mcp-app MIME 的完整 HTML", async () => {
  const list = await sendRequest("resources/list");
  assert.equal(list.result.resources[0].uri, UI_URI);
  assert.equal(list.result.resources[0].mimeType, "text/html;profile=mcp-app");

  const read = await sendRequest("resources/read", { uri: UI_URI });
  const content = read.result.contents[0];
  assert.equal(content.mimeType, "text/html;profile=mcp-app");
  assert.ok(content.text.includes("</html>"));
  assert.ok(content.text.length < 10 * 1024 * 1024);
});

test("4. open_chinese_panel 空参数调用返回完整状态且体积远小于 1 MiB", async () => {
  const response = await callTool("open_chinese_panel", {});
  const result = response.result;
  assert.ok(!result.isError);
  assert.ok(result.content[0].text.length > 0);
  const data = result.structuredContent;
  assert.ok(data.detection);
  assert.ok(data.userConfig);
  assert.ok(data.dictionaryStats.moduleStats.length === 7);
  assert.equal(data.initialTab, "overview");
  assert.ok(data.sampleEntries.length > 0 && data.sampleEntries.length <= 30);
  assert.ok(JSON.stringify(result).length < 200 * 1024);
});

test("5. search_dictionary 支持英文、中文与模块过滤", async () => {
  const byEnglish = await callTool("search_dictionary", { query: "New Conversation", limit: 5 });
  assert.ok(byEnglish.result.structuredContent.totalMatches > 0);
  const byChinese = await callTool("search_dictionary", { query: "新建对话", limit: 5 });
  assert.ok(byChinese.result.structuredContent.totalMatches > 0);
  const byModule = await callTool("search_dictionary", { moduleId: "settings", limit: 3 });
  assert.ok(byModule.result.structuredContent.items.every((item) => item.moduleId === "settings"));
});

test("6. update_user_config 增删自定义词条并切换模块开关", async () => {
  const added = await callTool("update_user_config", { setOverride: { source: "Hello Panel", target: "你好面板" } });
  assert.equal(added.result.structuredContent.userConfig.customOverrides["Hello Panel"], "你好面板");

  const toggled = await callTool("update_user_config", { moduleId: "sidebar", moduleEnabled: false });
  assert.equal(toggled.result.structuredContent.userConfig.enabledModules.sidebar, false);

  const removed = await callTool("update_user_config", { removeOverrideSource: "Hello Panel" });
  assert.equal(removed.result.structuredContent.userConfig.customOverrides["Hello Panel"], undefined);

  const restored = await callTool("update_user_config", { moduleId: "sidebar", moduleEnabled: true });
  assert.equal(restored.result.structuredContent.userConfig.enabledModules.sidebar, true);
});

test("7. 在指定的模拟目录上 apply/verify/restore 完整闭环", async () => {
  const installDir = path.join(tempDir, "fake-client");
  fs.mkdirSync(path.join(installDir, "resources"), { recursive: true });
  const { writeFixtureAsar } = await import("./helpers/fixture-asar.mjs");
  writeFixtureAsar(path.join(installDir, "resources", "app.asar"));

  const dry = await callTool("apply_localization", { installDir, dryRun: true });
  assert.equal(dry.result.structuredContent.code, "DRY_RUN_OK");

  const applied = await callTool("apply_localization", { installDir });
  assert.equal(applied.result.structuredContent.code, "APPLIED");
  assert.equal(applied.result.structuredContent.detection.isPatched, true);

  const verified = await callTool("verify_localization", { installDir });
  assert.equal(verified.result.structuredContent.ok, true);

  const restored = await callTool("restore_localization", { installDir });
  assert.equal(restored.result.structuredContent.code, "RESTORED");
  assert.equal(restored.result.structuredContent.detection.isPatched, false);
});

test("8. 未知工具与未知方法返回标准错误而不是崩溃", async () => {
  const unknownTool = await callTool("no_such_tool", {});
  assert.ok(unknownTool.error || unknownTool.result?.isError);
  const unknownMethod = await sendRequest("no/such/method");
  assert.ok(unknownMethod.error);
  const stillAlive = await sendRequest("ping");
  assert.deepEqual(stillAlive.result, {});
});
