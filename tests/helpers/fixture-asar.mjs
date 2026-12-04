/**
 * 测试辅助：生成一个最小可用的模拟 app.asar，包含补丁引擎所需的 package.json、dist/main.js、dist/preload.js。
 */

import fs from "node:fs";

import { computeAsarIntegrity } from "../../src/core/asar.mjs";

const FILES = {
  "package.json": JSON.stringify({ name: "antigravity", productName: "Antigravity", version: "9.9.9" }),
  "dist/main.js": '"use strict";\nconst electron_1 = require("electron");\nconsole.log("main");\n',
  "dist/preload.js": '"use strict";\nconst electron_1 = require("electron");\nconsole.log("preload");\n',
};

/**
 * 写出模拟 ASAR 文件。
 * @param {string} targetPath 输出路径
 */
export function writeFixtureAsar(targetPath) {
  const tree = { files: {} };
  const payloads = [];
  let offset = 0;

  for (const [relativePath, text] of Object.entries(FILES)) {
    const buffer = Buffer.from(text, "utf8");
    const segments = relativePath.split("/");
    let node = tree;
    for (const segment of segments.slice(0, -1)) {
      node.files[segment] = node.files[segment] || { files: {} };
      node = node.files[segment];
    }
    node.files[segments.at(-1)] = {
      size: buffer.length,
      offset: String(offset),
      integrity: computeAsarIntegrity(buffer),
    };
    payloads.push(buffer);
    offset += buffer.length;
  }

  const json = Buffer.from(JSON.stringify(tree), "utf8");
  const alignedLength = Math.ceil(json.length / 4) * 4;
  const header = Buffer.alloc(16 + alignedLength);
  header.writeUInt32LE(4, 0);
  header.writeUInt32LE(alignedLength + 8, 4);
  header.writeUInt32LE(alignedLength + 4, 8);
  header.writeUInt32LE(json.length, 12);
  json.copy(header, 16);

  fs.writeFileSync(targetPath, Buffer.concat([header, ...payloads]));
}
