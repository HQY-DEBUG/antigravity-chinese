import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

import {
  ASAR_BLOCK_SIZE,
  computeAsarIntegrity,
  parseAsarArchive,
  readAsarFile,
  hasAsarFile,
  listAsarEntries,
  repackAsarWithChanges,
} from "../src/core/asar.mjs";
import {
  MARKER_START,
  MARKER_END,
  MAIN_HOOK_REL_PATH,
  resolveClientPaths,
  inspectElectronFuses,
  detectInstallation,
} from "../src/core/detector.mjs";
import {
  VALID_MODULE_IDS,
  resolveDataDir,
  getUserConfigPath,
  loadUserConfig,
  setCustomOverride,
  removeCustomOverride,
  setModuleEnabled,
  getPatchStatePath,
  loadPatchState,
  savePatchState,
  clearPatchState,
} from "../src/core/user-config.mjs";

const FUSE_SENTINEL = Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX", "ascii");

const tempDirs = [];

/**
 * 在系统临时目录下创建独立的测试工作目录，并在测试结束后统一清理。
 * @param {string} prefix - 目录名称前缀
 * @returns {string} 新建临时目录的绝对路径
 */
function createTempDir(prefix = "agy-zh-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 按 Chromium Pickle ASAR 规范在磁盘上构造模拟 ASAR 归档文件。
 * @param {string} targetPath - 输出 ASAR 文件路径
 * @param {Record<string, Buffer | string>} packedFiles - 需要打包进数据区的相对路径与内容映射
 * @param {Record<string, number>} [unpackedFiles={}] - 标记为 unpacked: true 的外部条目及大小映射
 * @returns {{ dataOffset: number, payloadSize: number }} 构造后的偏移与载荷长度信息
 */
function createMockAsar(targetPath, packedFiles, unpackedFiles = {}) {
  const tree = { files: {} };
  const dataBuffers = [];
  let currentOffset = 0;

  function ensureParentDir(relativePath) {
    const parts = relativePath.split("/");
    let current = tree;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const dirName = parts[i];
      if (!Object.hasOwn(current.files, dirName)) {
        current.files[dirName] = { files: {} };
      }
      current = current.files[dirName];
    }
    return {
      parentFiles: current.files,
      fileName: parts[parts.length - 1],
    };
  }

  for (const [relPath, rawContent] of Object.entries(packedFiles)) {
    const buf = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(rawContent, "utf8");
    const { parentFiles, fileName } = ensureParentDir(relPath);
    parentFiles[fileName] = {
      size: buf.length,
      offset: String(currentOffset),
      integrity: computeAsarIntegrity(buf),
    };
    dataBuffers.push(buf);
    currentOffset += buf.length;
  }

  for (const [relPath, size] of Object.entries(unpackedFiles)) {
    const { parentFiles, fileName } = ensureParentDir(relPath);
    parentFiles[fileName] = {
      size,
      unpacked: true,
    };
  }

  const jsonBuffer = Buffer.from(JSON.stringify(tree), "utf8");
  const jsonByteLength = jsonBuffer.length;
  const alignedJsonLen = Math.ceil(jsonByteLength / 4) * 4;
  const paddingLength = alignedJsonLen - jsonByteLength;

  const preHeader = Buffer.alloc(16);
  preHeader.writeUInt32LE(4, 0);
  preHeader.writeUInt32LE(alignedJsonLen + 8, 4);
  preHeader.writeUInt32LE(alignedJsonLen + 4, 8);
  preHeader.writeUInt32LE(jsonByteLength, 12);

  const paddingBuffer = Buffer.alloc(paddingLength, 0);
  const fullArchive = Buffer.concat([preHeader, jsonBuffer, paddingBuffer, ...dataBuffers]);

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, fullArchive);

  return {
    dataOffset: 16 + alignedJsonLen,
    payloadSize: currentOffset,
  };
}

/**
 * 校验 ASAR 文件的 Pickle 头格式、4 字节对齐及 0x00 填充字节是否合规。
 * @param {string} asarPath - ASAR 文件路径
 */
function assertValidPickleAlignment(asarPath) {
  const raw = fs.readFileSync(asarPath);
  assert.ok(raw.length >= 16, "ASAR 文件长度至少应包含 16 字节 Pickle 头");

  const magic = raw.readUInt32LE(0);
  const headerSize = raw.readUInt32LE(4);
  const innerPayloadSize = raw.readUInt32LE(8);
  const jsonByteLength = raw.readUInt32LE(12);
  const dataOffset = 8 + headerSize;

  assert.equal(magic, 4, "Pickle 魔数应固定为 4");
  assert.equal(headerSize, innerPayloadSize + 4, "headerSize 应等于 innerPayloadSize + 4");
  assert.equal(dataOffset % 4, 0, "dataOffset 必须满足 4 字节对齐");

  const alignedJsonLen = Math.ceil(jsonByteLength / 4) * 4;
  assert.equal(dataOffset, 16 + alignedJsonLen, "dataOffset 应与 4 字节对齐后的 JSON 长度一致");

  for (let i = 16 + jsonByteLength; i < dataOffset; i += 1) {
    assert.equal(raw[i], 0, `Pickle 头部填充字节偏移 ${i} 应为 0x00`);
  }
}

/**
 * 构造包含 Electron Fuses 哨兵串与位图数据的模拟可执行文件。
 * @param {string} exePath - 输出模拟二进制路径
 * @param {string} fuseBitmap - ASCII 位图字符串（例如 "000011"）
 * @param {number} [version=1] - Fuses 格式版本号
 */
function createMockExecutableWithFuses(exePath, fuseBitmap, version = 1) {
  const prefix = Buffer.from("MOCK_PE_HEADER_PADDING_", "ascii");
  const versionAndLen = Buffer.from([version, fuseBitmap.length]);
  const bitmapBuf = Buffer.from(fuseBitmap, "ascii");
  const suffix = Buffer.from("_MOCK_BINARY_TAIL", "ascii");

  fs.mkdirSync(path.dirname(exePath), { recursive: true });
  fs.writeFileSync(exePath, Buffer.concat([prefix, FUSE_SENTINEL, versionAndLen, bitmapBuf, suffix]));
}

test("computeAsarIntegrity 应正确计算空 Buffer 与普通文本 Buffer 的 SHA-256 与分块哈希", () => {
  const emptyBuf = Buffer.alloc(0);
  const emptyIntegrity = computeAsarIntegrity(emptyBuf);
  const expectedEmptyHash = crypto.createHash("sha256").update(emptyBuf).digest("hex");

  assert.equal(emptyIntegrity.algorithm, "SHA256");
  assert.equal(emptyIntegrity.blockSize, ASAR_BLOCK_SIZE);
  assert.equal(emptyIntegrity.hash, expectedEmptyHash);
  assert.deepEqual(emptyIntegrity.blocks, []);

  const textBuf = Buffer.from("Antigravity 简体中文汉化核心测试文本", "utf8");
  const textIntegrity = computeAsarIntegrity(textBuf);
  const expectedTextHash = crypto.createHash("sha256").update(textBuf).digest("hex");

  assert.equal(textIntegrity.algorithm, "SHA256");
  assert.equal(textIntegrity.blockSize, ASAR_BLOCK_SIZE);
  assert.equal(textIntegrity.hash, expectedTextHash);
  assert.deepEqual(textIntegrity.blocks, [expectedTextHash]);

  // 构造略大于单块上限 (4 MiB + 16 字节) 的数据，验证多分块哈希切分
  const multiBlockBuf = Buffer.alloc(ASAR_BLOCK_SIZE + 16, 0x61);
  const multiIntegrity = computeAsarIntegrity(multiBlockBuf);
  const expectedWholeHash = crypto.createHash("sha256").update(multiBlockBuf).digest("hex");
  const expectedBlock0 = crypto
    .createHash("sha256")
    .update(multiBlockBuf.subarray(0, ASAR_BLOCK_SIZE))
    .digest("hex");
  const expectedBlock1 = crypto
    .createHash("sha256")
    .update(multiBlockBuf.subarray(ASAR_BLOCK_SIZE))
    .digest("hex");

  assert.equal(multiIntegrity.hash, expectedWholeHash);
  assert.deepEqual(multiIntegrity.blocks, [expectedBlock0, expectedBlock1]);
});

test("ASAR 解析、文件读取、存在性判断与条目枚举应正确处理打包文件与 unpacked 外部条目", () => {
  const tmpDir = createTempDir();
  const asarPath = path.join(tmpDir, "app.asar");

  const pkgText = JSON.stringify({ name: "antigravity", version: "2.38.0" });
  const mainJsText = "console.log('main entry');";
  const preloadJsText = "console.log('preload entry');";

  createMockAsar(
    asarPath,
    {
      "package.json": pkgText,
      "dist/main.js": mainJsText,
      "dist/preload.js": preloadJsText,
    },
    {
      "dist/native-addon.node": 4096,
    },
  );

  const parsed = parseAsarArchive(asarPath);
  assert.equal(parsed.asarPath, asarPath);
  assert.equal(parsed.dataOffset % 4, 0);
  assertValidPickleAlignment(asarPath);

  assert.equal(hasAsarFile(asarPath, "package.json", parsed), true);
  assert.equal(hasAsarFile(asarPath, "/dist/main.js", parsed), true);
  assert.equal(hasAsarFile(asarPath, "dist/preload.js", parsed), true);
  assert.equal(hasAsarFile(asarPath, "dist", parsed), false);
  assert.equal(hasAsarFile(asarPath, "dist/native-addon.node", parsed), false);
  assert.equal(hasAsarFile(asarPath, "dist/missing.js", parsed), false);

  assert.equal(readAsarFile(asarPath, "package.json", parsed).toString("utf8"), pkgText);
  assert.equal(readAsarFile(asarPath, "dist/main.js", parsed).toString("utf8"), mainJsText);
  assert.equal(readAsarFile(asarPath, "dist/preload.js", parsed).toString("utf8"), preloadJsText);

  assert.throws(
    () => readAsarFile(asarPath, "dist/native-addon.node", parsed),
    /unpacked: true/,
  );

  const entries = listAsarEntries(asarPath, parsed);
  assert.deepEqual(entries, [
    {
      path: "package.json",
      size: Buffer.byteLength(pkgText, "utf8"),
      unpacked: false,
      offset: "0",
    },
    {
      path: "dist/main.js",
      size: Buffer.byteLength(mainJsText, "utf8"),
      unpacked: false,
      offset: String(Buffer.byteLength(pkgText, "utf8")),
    },
    {
      path: "dist/preload.js",
      size: Buffer.byteLength(preloadJsText, "utf8"),
      unpacked: false,
      offset: String(Buffer.byteLength(pkgText, "utf8") + Buffer.byteLength(mainJsText, "utf8")),
    },
    {
      path: "dist/native-addon.node",
      size: 4096,
      unpacked: true,
      offset: null,
    },
  ]);
});

test("repackAsarWithChanges 原地重打包应准确新增与修改文件、保持对齐并保留 unpacked 元数据", () => {
  const tmpDir = createTempDir();
  const asarPath = path.join(tmpDir, "app.asar");

  const pkgText = JSON.stringify({ name: "antigravity", productName: "Antigravity", version: "2.38.0" });
  const mainJsText = "const mainFlag = 'original-main';\n";
  const oldPreloadText = "const preloadFlag = 'old';";

  createMockAsar(
    asarPath,
    {
      "package.json": pkgText,
      "dist/main.js": mainJsText,
      "dist/preload.js": oldPreloadText,
    },
    {
      "dist/external-worker.node": 8192,
    },
  );

  const newPreloadText = `${MARKER_START}\nrequire('./zh-cn/main-hook.js');\n${MARKER_END}\n`;
  const hookText = "module.exports = { locale: 'zh-CN' };\n";

  const summary = repackAsarWithChanges(asarPath, asarPath, {
    upsertFiles: {
      "dist/zh-cn/main-hook.js": hookText,
      "dist/preload.js": newPreloadText,
    },
  });

  assert.equal(summary.sourceAsarPath, asarPath);
  assert.equal(summary.targetAsarPath, asarPath);
  assert.equal(summary.fileCount, 4);
  assert.equal(summary.unpackedCount, 1);
  assert.equal(summary.upsertedCount, 2);
  assert.equal(summary.deletedCount, 0);

  assertValidPickleAlignment(asarPath);

  const reparsed = parseAsarArchive(asarPath);
  assert.equal(reparsed.fileSize, summary.totalSize);
  assert.equal(reparsed.dataOffset, summary.dataOffset);

  // 验证未改动文件、修改文件与新增文件的内容完整一致
  assert.equal(readAsarFile(asarPath, "package.json", reparsed).toString("utf8"), pkgText);
  assert.equal(readAsarFile(asarPath, "dist/main.js", reparsed).toString("utf8"), mainJsText);
  assert.equal(readAsarFile(asarPath, "dist/preload.js", reparsed).toString("utf8"), newPreloadText);
  assert.equal(readAsarFile(asarPath, "dist/zh-cn/main-hook.js", reparsed).toString("utf8"), hookText);

  // 验证重打包后所有打包文件偏移连续紧凑且 unpacked 节点无 offset
  const entries = listAsarEntries(asarPath, reparsed);
  let expectedOffset = 0;
  for (const entry of entries) {
    if (entry.unpacked) {
      assert.equal(entry.offset, null);
      continue;
    }
    assert.equal(entry.offset, String(expectedOffset), `条目 ${entry.path} 的偏移量应连续`);
    expectedOffset += entry.size;
  }
  assert.equal(expectedOffset, summary.payloadSize);
  assert.equal(reparsed.dataOffset + expectedOffset, reparsed.fileSize);

  const unpackedNode = reparsed.tree.files.dist.files["external-worker.node"];
  assert.equal(unpackedNode.unpacked, true);
  assert.equal(unpackedNode.size, 8192);
  assert.equal(Object.hasOwn(unpackedNode, "offset"), false);

  // 验证新增文件的 integrity 与直接计算结果完全匹配
  const hookNode = reparsed.tree.files.dist.files["zh-cn"].files["main-hook.js"];
  assert.deepEqual(hookNode.integrity, computeAsarIntegrity(Buffer.from(hookText, "utf8")));
});

test("repackAsarWithChanges 删除 dist/zh-cn/main-hook.js 后应自动清理空的父级目录 dist/zh-cn", () => {
  const tmpDir = createTempDir();
  const asarPath = path.join(tmpDir, "app.asar");

  createMockAsar(asarPath, {
    "package.json": "{\"name\":\"antigravity\"}",
    "dist/main.js": "console.log('main');",
    "dist/preload.js": "console.log('preload');",
    "dist/zh-cn/main-hook.js": "console.log('zh-cn');",
  });

  const summary = repackAsarWithChanges(asarPath, asarPath, {
    deleteFiles: ["dist/zh-cn/main-hook.js"],
  });

  assert.equal(summary.deletedCount, 1);
  assert.equal(summary.fileCount, 3);
  assertValidPickleAlignment(asarPath);

  const reparsed = parseAsarArchive(asarPath);
  assert.equal(hasAsarFile(asarPath, "dist/zh-cn/main-hook.js", reparsed), false);
  assert.equal(Object.hasOwn(reparsed.tree.files.dist.files, "zh-cn"), false);
  assert.equal(hasAsarFile(asarPath, "dist/main.js", reparsed), true);
  assert.equal(hasAsarFile(asarPath, "dist/preload.js", reparsed), true);
});

test("ASAR 操作应安全拦截 ../secret.txt 等非法归档相对路径", () => {
  const tmpDir = createTempDir();
  const asarPath = path.join(tmpDir, "app.asar");
  createMockAsar(asarPath, { "package.json": "{}" });

  const invalidPaths = ["../secret.txt", "dist/../../secret.txt", "./package.json", "", "dist//main.js"];

  for (const badPath of invalidPaths) {
    assert.throws(
      () => readAsarFile(asarPath, badPath),
      /非法的归档内部路径|归档内部路径不能为空/,
      `readAsarFile 应拦截非法路径: ${badPath}`,
    );
    assert.throws(
      () => hasAsarFile(asarPath, badPath),
      /非法的归档内部路径|归档内部路径不能为空/,
      `hasAsarFile 应拦截非法路径: ${badPath}`,
    );
    assert.throws(
      () =>
        repackAsarWithChanges(asarPath, asarPath, {
          upsertFiles: { [badPath]: "blocked" },
        }),
      /非法的归档内部路径|归档内部路径不能为空/,
      `repackAsarWithChanges(upsertFiles) 应拦截非法路径: ${badPath}`,
    );
    assert.throws(
      () =>
        repackAsarWithChanges(asarPath, asarPath, {
          deleteFiles: [badPath],
        }),
      /非法的归档内部路径|归档内部路径不能为空/,
      `repackAsarWithChanges(deleteFiles) 应拦截非法路径: ${badPath}`,
    );
  }
});

test("resolveClientPaths 与 inspectElectronFuses 应正确解析客户端路径并识别 Fuses 位图开关", () => {
  const tmpDir = createTempDir();
  const winInstallDir = path.join(tmpDir, "win-client");
  const winAsarPath = path.join(winInstallDir, "resources", "app.asar");
  const winExePath = path.join(winInstallDir, "Antigravity.exe");

  createMockAsar(winAsarPath, { "package.json": "{}" });
  createMockExecutableWithFuses(winExePath, "000001");

  // 从安装根目录、resources 目录或 app.asar 文件三种入口都能解析出统一结构
  const fromRoot = resolveClientPaths(winInstallDir, "win32");
  const fromResources = resolveClientPaths(path.join(winInstallDir, "resources"), "win32");
  const fromAsar = resolveClientPaths(winAsarPath, "win32");

  for (const resolved of [fromRoot, fromResources, fromAsar]) {
    assert.ok(resolved);
    assert.equal(resolved.installDir, winInstallDir);
    assert.equal(resolved.resourcesDir, path.join(winInstallDir, "resources"));
    assert.equal(resolved.asarPath, winAsarPath);
    assert.equal(resolved.backupAsarPath, path.join(winInstallDir, "resources", "app.asar.bak"));
    assert.equal(resolved.unpackedDir, path.join(winInstallDir, "resources", "app.asar.unpacked"));
    assert.equal(resolved.localesDir, path.join(winInstallDir, "locales"));
    assert.equal(resolved.exePath, winExePath);
  }

  assert.equal(resolveClientPaths(""), null);

  // 验证 asarIntegrityEnabled 为 false 的位图（第 5 位索引 4 为 '0'）
  const fusesDisabled = inspectElectronFuses(winExePath);
  assert.deepEqual(fusesDisabled, {
    found: true,
    version: 1,
    fuses: "000001",
    asarIntegrityEnabled: false,
    onlyLoadAppFromAsar: true,
  });

  // 验证 asarIntegrityEnabled 为 true 的位图（第 5 位索引 4 为 '1'）
  const integrityOnExe = path.join(tmpDir, "Antigravity-integrity-on.exe");
  createMockExecutableWithFuses(integrityOnExe, "000011");
  const fusesEnabled = inspectElectronFuses(integrityOnExe);
  assert.deepEqual(fusesEnabled, {
    found: true,
    version: 1,
    fuses: "000011",
    asarIntegrityEnabled: true,
    onlyLoadAppFromAsar: true,
  });

  // 验证不含哨兵串的二进制与不存在路径
  const plainExe = path.join(tmpDir, "plain.exe");
  fs.writeFileSync(plainExe, Buffer.from("PLAIN_BINARY_WITHOUT_FUSES", "ascii"));
  assert.deepEqual(inspectElectronFuses(plainExe), {
    found: false,
    asarIntegrityEnabled: false,
    onlyLoadAppFromAsar: false,
  });
  assert.deepEqual(inspectElectronFuses(path.join(tmpDir, "non-existent.exe")), {
    found: false,
    asarIntegrityEnabled: false,
    onlyLoadAppFromAsar: false,
  });
});

test("detectInstallation 应准确探测模拟客户端目录的未汉化与已汉化状态", () => {
  const tmpDir = createTempDir();
  const mockInstallDir = path.join(tmpDir, "Antigravity");
  const initialPaths = resolveClientPaths(mockInstallDir);
  assert.ok(initialPaths);

  fs.mkdirSync(initialPaths.localesDir, { recursive: true });
  fs.writeFileSync(path.join(initialPaths.installDir, "version"), "v35.1.0\n", "utf8");
  fs.writeFileSync(path.join(initialPaths.localesDir, "zh-CN.pak"), Buffer.from("MOCK_PAK"));
  createMockExecutableWithFuses(initialPaths.exePath, "000001");

  createMockAsar(initialPaths.asarPath, {
    "package.json": JSON.stringify({
      name: "antigravity",
      productName: "Antigravity",
      version: "2.38.0",
    }),
    "dist/main.js": "console.log('original main');",
    "dist/preload.js": "console.log('original preload');",
  });

  const unpatchedStatus = detectInstallation(mockInstallDir);
  assert.equal(unpatchedStatus.found, true);
  assert.equal(unpatchedStatus.installDir, initialPaths.installDir);
  assert.equal(unpatchedStatus.asarPath, initialPaths.asarPath);
  assert.equal(unpatchedStatus.appVersion, "2.38.0");
  assert.equal(unpatchedStatus.productName, "Antigravity");
  assert.equal(unpatchedStatus.electronVersion, "v35.1.0");
  assert.equal(unpatchedStatus.isPatched, false);
  assert.equal(unpatchedStatus.mainPatched, false);
  assert.equal(unpatchedStatus.preloadPatched, false);
  assert.equal(unpatchedStatus.hookFilePresent, false);
  assert.equal(unpatchedStatus.hasBackup, false);
  assert.equal(unpatchedStatus.backupSize, 0);
  assert.ok(unpatchedStatus.asarSize > 0);
  assert.equal(unpatchedStatus.hasZhCnPak, true);
  assert.equal(unpatchedStatus.fuses.found, true);
  assert.equal(unpatchedStatus.fuses.asarIntegrityEnabled, false);
  assert.equal(unpatchedStatus.fuses.onlyLoadAppFromAsar, true);

  // 写入备份并注入汉化标记与 Hook 文件后再次探测
  fs.copyFileSync(initialPaths.asarPath, initialPaths.backupAsarPath);
  repackAsarWithChanges(initialPaths.asarPath, initialPaths.asarPath, {
    upsertFiles: {
      "dist/main.js": `${MARKER_START}\nrequire('./zh-cn/main-hook.js');\n${MARKER_END}\n`,
      "dist/preload.js": `${MARKER_START}\nconsole.log('zh-cn preload');\n${MARKER_END}\n`,
      [MAIN_HOOK_REL_PATH]: "module.exports = {};\n",
    },
  });

  const patchedStatus = detectInstallation(mockInstallDir);
  assert.equal(patchedStatus.found, true);
  assert.equal(patchedStatus.isPatched, true);
  assert.equal(patchedStatus.mainPatched, true);
  assert.equal(patchedStatus.preloadPatched, true);
  assert.equal(patchedStatus.hookFilePresent, true);
  assert.equal(patchedStatus.hasBackup, true);
  assert.equal(patchedStatus.backupSize, unpatchedStatus.asarSize);

  const missingStatus = detectInstallation(path.join(tmpDir, "missing-client"));
  assert.equal(missingStatus.found, false);
});

test("用户配置与补丁状态应在临时 dataDir 下保持原子读写与清理一致", () => {
  const dataDir = createTempDir();

  // 未写入配置文件前应返回完整默认配置
  const initialConfig = loadUserConfig(dataDir);
  assert.equal(initialConfig.enabled, true);
  assert.equal(initialConfig.installDir, "");
  assert.equal(initialConfig.translateAttributes, true);
  assert.equal(initialConfig.enableNativeMenuZh, true);
  assert.deepEqual(initialConfig.customOverrides, {});
  assert.deepEqual(initialConfig.excludedSelectors, []);
  for (const moduleId of VALID_MODULE_IDS) {
    assert.equal(initialConfig.enabledModules[moduleId], true);
  }
  assert.equal(fs.existsSync(getUserConfigPath(dataDir)), false);

  // 过滤未展开的模板占位符目录
  assert.equal(resolveDataDir(dataDir), path.resolve(dataDir));
  assert.notEqual(resolveDataDir("${PLUGIN_DATA}"), path.resolve("${PLUGIN_DATA}"));

  // 新增、覆盖与移除自定义词条
  setCustomOverride("Settings", "设置", dataDir);
  const afterAdd = setCustomOverride("  New Chat  ", "  新对话  ", dataDir);
  assert.deepEqual(afterAdd.customOverrides, {
    Settings: "设置",
    "New Chat": "新对话",
  });
  assert.deepEqual(loadUserConfig(dataDir).customOverrides, {
    Settings: "设置",
    "New Chat": "新对话",
  });

  const afterRemove = removeCustomOverride("Settings", dataDir);
  assert.deepEqual(afterRemove.customOverrides, {
    "New Chat": "新对话",
  });
  assert.deepEqual(loadUserConfig(dataDir).customOverrides, {
    "New Chat": "新对话",
  });

  // 切换模块开关并校验持久化结果
  const afterToggle = setModuleEnabled("sidebar", false, dataDir);
  assert.equal(afterToggle.enabledModules.sidebar, false);
  assert.equal(afterToggle.enabledModules.chat, true);
  assert.equal(loadUserConfig(dataDir).enabledModules.sidebar, false);

  assert.throws(() => setModuleEnabled("unknown-module", false, dataDir), /无效的模块标识/);

  // 补丁状态保存、读取与清理
  assert.equal(loadPatchState(dataDir), null);
  assert.equal(clearPatchState(dataDir), false);

  const savedState = savePatchState(
    {
      patchedAt: "2026-12-04T12:00:00.000Z",
      appVersion: "2.38.0",
      installDir: "C:\\Mock\\Antigravity",
      asarPath: "C:\\Mock\\Antigravity\\resources\\app.asar",
      backupAsarPath: "C:\\Mock\\Antigravity\\resources\\app.asar.bak",
      originalSha256: "1111aaaa",
      patchedSha256: "2222bbbb",
      dictionaryCount: 512,
    },
    dataDir,
  );

  assert.equal(fs.existsSync(getPatchStatePath(dataDir)), true);
  assert.deepEqual(loadPatchState(dataDir), savedState);
  assert.equal(savedState.dictionaryCount, 512);

  assert.equal(clearPatchState(dataDir), true);
  assert.equal(fs.existsSync(getPatchStatePath(dataDir)), false);
  assert.equal(loadPatchState(dataDir), null);
  assert.equal(clearPatchState(dataDir), false);
});
