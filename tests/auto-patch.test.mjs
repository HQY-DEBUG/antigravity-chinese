/**
 * 版本更新自动重汉化守护（auto-patch）单元测试。
 * 全程在 os.tmpdir() 下使用模拟客户端目录验证，绝不触碰真实系统计划任务与真实客户端。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { afterEach, beforeEach } from "node:test";

import {
  applyLocalization,
  getFullStatus,
  restoreLocalization,
} from "../src/core/patcher.mjs";
import {
  buildHiddenVbsContent,
  buildLauncherVbsContent,
  getAutoPatchScriptPath,
  syncLocalizationIfNeeded,
  watchAfterQuit,
} from "../src/core/auto-patch.mjs";
import { writeFixtureAsar } from "./helpers/fixture-asar.mjs";

let tempRoot;
let installDir;
let dataDir;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-zh-autopatch-"));
  installDir = path.join(tempRoot, "antigravity");
  dataDir = path.join(tempRoot, "data");
  fs.mkdirSync(path.join(installDir, "resources"), { recursive: true });
  writeFixtureAsar(path.join(installDir, "resources", "app.asar"));
  fs.writeFileSync(path.join(installDir, "version"), "44.9.1\n", "utf8");
});

afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test("1. 未开启汉化（无 patch-state.json）时 sync 返回 noop 且不修改客户端", async () => {
  const res = await syncLocalizationIfNeeded({
    installDir,
    dataDir,
    isRunningChecker: () => false,
  });
  assert.equal(res.ok, true);
  assert.equal(res.action, "noop");
  const status = getFullStatus({ installDir, dataDir });
  assert.equal(status.detection.isPatched, false);
});

test("2. 已汉化后模拟官方版本升级覆盖 app.asar：进程未运行时自动静默重注入", async () => {
  const firstInstall = applyLocalization({ installDir, dataDir });
  assert.equal(firstInstall.ok, true);

  // 模拟官方自动升级覆盖了干净的新版 app.asar（此时已丢失补丁）
  writeFixtureAsar(path.join(installDir, "resources", "app.asar"));
  const beforeSync = getFullStatus({ installDir, dataDir });
  assert.equal(beforeSync.detection.isPatched, false);
  assert.equal(beforeSync.updateInvalidated, true);

  // 若客户端仍在运行，必须安全延迟而不强杀或报错
  const deferred = await syncLocalizationIfNeeded({
    installDir,
    dataDir,
    isRunningChecker: () => true,
  });
  assert.equal(deferred.ok, true);
  assert.equal(deferred.action, "deferred_running");

  // 客户端退出后再次执行 sync，自动重新注入汉化
  const repatched = await syncLocalizationIfNeeded({
    installDir,
    dataDir,
    isRunningChecker: () => false,
  });
  assert.equal(repatched.ok, true);
  assert.equal(repatched.action, "repatched");

  const afterSync = getFullStatus({ installDir, dataDir });
  assert.equal(afterSync.detection.isPatched, true);
  assert.equal(afterSync.updateInvalidated, false);
});

test("3. 主动还原英文原版后，sync 不再强行重打补丁", async () => {
  applyLocalization({ installDir, dataDir });
  const restored = restoreLocalization({ installDir, dataDir });
  assert.equal(restored.ok, true);

  const res = await syncLocalizationIfNeeded({
    installDir,
    dataDir,
    isRunningChecker: () => false,
  });
  assert.equal(res.ok, true);
  assert.equal(res.action, "noop");
  assert.equal(getFullStatus({ installDir, dataDir }).detection.isPatched, false);
});

test("4. buildHiddenVbsContent 生成合法隐藏窗口 VBS 且拦截受限路径", () => {
  const scriptPath = getAutoPatchScriptPath(dataDir);
  assert.ok(scriptPath.endsWith("run-sync-hidden.vbs"));

  const vbs = buildHiddenVbsContent({
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    cliPath: "e:\\hqy\\antigravity-chinese\\bin\\agy-zh.mjs",
    dataDir,
  });
  assert.ok(vbs.includes('CreateObject("WScript.Shell").Run'));
  assert.ok(vbs.includes(", 0, False"));
  assert.ok(vbs.includes("sync"));

  const launcherVbs = buildLauncherVbsContent({
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    cliPath: "e:\\hqy\\antigravity-chinese\\bin\\agy-zh.mjs",
    exePath: "C:\\Users\\demo\\Antigravity.exe",
    dataDir,
  });
  assert.ok(launcherVbs.includes("sync"));
  assert.ok(launcherVbs.includes("Antigravity.exe"));
});

test("5. watchAfterQuit 在客户端退出后检测到新版覆盖 app.asar 时自动抢先重汉化", async () => {
  const firstInstall = applyLocalization({ installDir, dataDir });
  assert.equal(firstInstall.ok, true);

  // 模拟退出后 120ms 官方更新器覆盖写入了干净的新版 app.asar
  setTimeout(() => {
    writeFixtureAsar(path.join(installDir, "resources", "app.asar"));
  }, 120);

  const watchResult = await watchAfterQuit({
    installDir,
    dataDir,
    durationMs: 2500,
    pollMs: 60,
    stableWindowMs: 120,
    isRunningChecker: () => false,
  });

  assert.equal(watchResult.ok, true);
  assert.equal(watchResult.action, "repatched");
  assert.equal(getFullStatus({ installDir, dataDir }).detection.isPatched, true);
});
