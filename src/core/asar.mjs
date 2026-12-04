/**
 * 零依赖 ASAR 归档读写与流式重打包核心模块。
 *
 * 严格遵循 Electron / Chromium Pickle ASAR 二进制格式规范（已在 Antigravity v2.38.0 实测验证）：
 * - 16 字节 Pickle 头 + 按 4 字节 0x00 补齐的 UTF-8 JSON Header 树
 * - 文件数据区按顺序紧凑拼接，unpacked 节点仅保留元数据，不占 offset 与数据区字节
 * - 流式重打包使用固定 1 MiB 缓冲区拷贝未修改大文件，并在更新时先关闭全部文件句柄再原子替换
 *
 * 安全约束：仅使用 Node.js 内置模块；严禁访问或操作任何匹配 `*SL2*`（不区分大小写）的路径。
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/** ASAR 完整性校验分块大小（固定为 4 MiB）。 */
export const ASAR_BLOCK_SIZE = 4 * 1024 * 1024;

/** Chromium Pickle 头部固定长度（字节）。 */
const PICKLE_HEADER_SIZE = 16;

/** Chromium Pickle 第一段尺寸标记魔数（固定为 4）。 */
const PICKLE_MAGIC_SIZE = 4;

/** 流式复制与补算校验时复用的缓冲区大小（1 MiB）。 */
const COPY_CHUNK_SIZE = 1024 * 1024;

/** 禁止接触的敏感路径匹配规则（不区分大小写）。 */
const FORBIDDEN_SL2_PATTERN = /sl2/i;

/**
 * 校验外部文件系统路径是否为合法非空字符串且未命中禁止路径规则。
 *
 * @param {string} filePath - 待检查的磁盘路径
 * @param {string} paramName - 参数名称，用于报错提示
 */
function assertSafeDiskPath(filePath, paramName) {
  if (typeof filePath !== "string" || filePath.trim().length === 0) {
    throw new TypeError(`${paramName} 必须为非空字符串路径`);
  }
  if (FORBIDDEN_SL2_PATTERN.test(filePath)) {
    throw new Error(`安全约束拦截：严禁访问匹配 *SL2* 的文件或目录 (${filePath})`);
  }
}

/**
 * 规范化 ASAR 归档内部相对路径。
 * 统一将反斜杠转为正斜杠并去除前导斜杠，严格拒绝空路径、`..`、`.`、空段及 `/sl2/i`。
 *
 * @param {string} relativePath - 原始归档内部路径
 * @returns {{ cleanPath: string, segments: string[] }} 规范化后的相对路径与分段数组
 */
function normalizeArchivePath(relativePath) {
  if (typeof relativePath !== "string") {
    throw new TypeError("归档内部路径 relativePath 必须为字符串");
  }
  if (relativePath.includes("\0")) {
    throw new Error("无效的归档内部路径：包含空字符");
  }

  const unified = relativePath.replace(/\\/g, "/");
  const trimmed = unified.replace(/^\/+/, "");
  if (trimmed.length === 0) {
    throw new Error("归档内部路径不能为空");
  }

  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      throw new Error(`非法的归档内部路径 "${relativePath}"：禁止包含空段、"." 或 ".."`);
    }
    if (seg === "__proto__") {
      throw new Error(`非法的归档内部路径 "${relativePath}"：禁止使用保留字段名`);
    }
    if (FORBIDDEN_SL2_PATTERN.test(seg)) {
      throw new Error(`安全约束拦截：严禁访问匹配 *SL2* 的归档内部路径 (${relativePath})`);
    }
  }

  const cleanPath = segments.join("/");
  if (FORBIDDEN_SL2_PATTERN.test(cleanPath)) {
    throw new Error(`安全约束拦截：严禁访问匹配 *SL2* 的归档内部路径 (${relativePath})`);
  }

  return { cleanPath, segments };
}

/**
 * 安全设置对象自有属性，避免特殊键名影响原型链。
 *
 * @param {Record<string, unknown>} target - 目标对象
 * @param {string} key - 属性名
 * @param {unknown} value - 属性值
 */
function setOwnProperty(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/**
 * 判断节点是否为目录节点。
 *
 * @param {unknown} node - ASAR 树节点
 * @returns {boolean} 是否包含子文件映射表
 */
function isDirectoryNode(node) {
  return Boolean(
    node &&
      typeof node === "object" &&
      !Array.isArray(node) &&
      node.files &&
      typeof node.files === "object" &&
      !Array.isArray(node.files),
  );
}

/**
 * 判断节点是否为解包外部文件节点（位于 `.unpacked` 目录）。
 *
 * @param {unknown} node - ASAR 树节点
 * @returns {boolean} 是否为 unpacked 节点
 */
function isUnpackedNode(node) {
  return Boolean(node && typeof node === "object" && node.unpacked === true);
}

/**
 * 判断节点是否为符号链接节点。
 *
 * @param {unknown} node - ASAR 树节点
 * @returns {boolean} 是否为符号链接节点
 */
function isLinkNode(node) {
  return Boolean(node && typeof node === "object" && typeof node.link === "string");
}

/**
 * 从文件描述符精确读取指定字节数，防止短读或意外提前遇到文件尾。
 *
 * @param {number} fd - 已打开的只读文件描述符
 * @param {Buffer} buffer - 目标缓冲区
 * @param {number} length - 需要读取的字节数
 * @param {number} position - 文件起始偏移
 */
function readExactSync(fd, buffer, length, position) {
  let totalRead = 0;
  while (totalRead < length) {
    const bytesRead = fs.readSync(
      fd,
      buffer,
      totalRead,
      length - totalRead,
      position + totalRead,
    );
    if (bytesRead === 0) {
      throw new Error(
        `读取 ASAR 数据意外提前结束：期望读取 ${length} 字节，实际仅读取 ${totalRead} 字节`,
      );
    }
    totalRead += bytesRead;
  }
}

/**
 * 将缓冲区内容完整写入文件描述符，确保不会因单次短写遗漏字节。
 *
 * @param {number} fd - 已打开的可写文件描述符
 * @param {Buffer} buffer - 待写入的缓冲区
 * @param {number} [length=buffer.length] - 写入长度
 */
function writeAllSync(fd, buffer, length = buffer.length) {
  let totalWritten = 0;
  while (totalWritten < length) {
    const bytesWritten = fs.writeSync(fd, buffer, totalWritten, length - totalWritten);
    if (bytesWritten === 0) {
      throw new Error(
        `写入 ASAR 数据失败：期望写入 ${length} 字节，已写入 ${totalWritten} 字节`,
      );
    }
    totalWritten += bytesWritten;
  }
}

/**
 * 校验并转换任意受支持二进制或字符串输入为 Buffer。
 *
 * @param {Buffer | Uint8Array | string} content - 文件内容
 * @param {string} label - 错误上下文标签
 * @returns {Buffer} 标准 Node.js Buffer
 */
function toContentBuffer(content, label) {
  if (Buffer.isBuffer(content)) {
    return content;
  }
  if (typeof content === "string") {
    return Buffer.from(content, "utf8");
  }
  if (content instanceof Uint8Array) {
    return Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  }
  throw new TypeError(`${label} 的内容必须为 Buffer、Uint8Array 或字符串`);
}

/**
 * 校验并解析文件节点相对于 dataOffset 的偏移量。
 *
 * @param {Record<string, any>} node - 打包文件节点
 * @param {string} entryPath - 节点路径（用于错误提示）
 * @returns {number} 相对偏移量（非负安全整数）
 */
function parseFileOffset(node, entryPath) {
  if (node.size === 0 && node.offset === undefined) {
    return 0;
  }
  if (typeof node.offset !== "string" || !/^\d+$/.test(node.offset)) {
    throw new Error(`ASAR 节点 "${entryPath}" 缺少合法的数字字符串 offset: ${String(node.offset)}`);
  }
  const parsed = Number(node.offset);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`ASAR 节点 "${entryPath}" 的 offset 超出安全整数范围: ${node.offset}`);
  }
  return parsed;
}

/**
 * 解析打包文件节点的文件大小。
 *
 * @param {Record<string, any>} node - 文件节点
 * @param {string} entryPath - 节点路径（用于错误提示）
 * @returns {number} 非负安全整数大小
 */
function parseFileSize(node, entryPath) {
  if (typeof node.size !== "number" || !Number.isSafeInteger(node.size) || node.size < 0) {
    throw new Error(`ASAR 节点 "${entryPath}" 缺少合法的非负整数 size: ${String(node.size)}`);
  }
  return node.size;
}

/**
 * 按路径分段在 ASAR 树中定位目标节点。
 *
 * @param {Record<string, any>} tree - ASAR 根目录树
 * @param {string[]} segments - 路径分段
 * @returns {{ found: boolean, node?: any, parentFiles?: Record<string, any>, name?: string }} 查找结果
 */
function findNodeBySegments(tree, segments) {
  let current = tree;
  for (let i = 0; i < segments.length; i += 1) {
    if (!isDirectoryNode(current)) {
      return { found: false };
    }
    const seg = segments[i];
    if (!Object.hasOwn(current.files, seg)) {
      return { found: false };
    }
    const child = current.files[seg];
    if (i === segments.length - 1) {
      return {
        found: true,
        node: child,
        parentFiles: current.files,
        name: seg,
      };
    }
    current = child;
  }
  return { found: false };
}

/**
 * 深拷贝 ASAR 目录树，并自动跳过任何匹配 `/sl2/i` 的条目。
 *
 * @param {Record<string, any>} node - 源树节点
 * @param {string} currentPath - 当前节点路径
 * @returns {Record<string, any>} 拷贝后的干净节点
 */
function cloneArchiveTree(node, currentPath = "") {
  if (isDirectoryNode(node)) {
    const clonedFiles = {};
    for (const name of Object.keys(node.files)) {
      if (FORBIDDEN_SL2_PATTERN.test(name)) {
        continue;
      }
      const childPath = currentPath ? `${currentPath}/${name}` : name;
      if (FORBIDDEN_SL2_PATTERN.test(childPath)) {
        continue;
      }
      setOwnProperty(clonedFiles, name, cloneArchiveTree(node.files[name], childPath));
    }
    return { files: clonedFiles };
  }

  const clonedLeaf = {};
  for (const key of Object.keys(node)) {
    const value = node[key];
    if (key === "integrity" && value && typeof value === "object") {
      setOwnProperty(clonedLeaf, key, {
        algorithm: value.algorithm,
        hash: value.hash,
        blockSize: value.blockSize,
        blocks: Array.isArray(value.blocks) ? [...value.blocks] : [],
      });
    } else if (Array.isArray(value)) {
      setOwnProperty(clonedLeaf, key, [...value]);
    } else if (value && typeof value === "object") {
      setOwnProperty(clonedLeaf, key, { ...value });
    } else {
      setOwnProperty(clonedLeaf, key, value);
    }
  }
  return clonedLeaf;
}

/**
 * 流式分块计算源归档内某文件的 ASAR 完整性信息（用于原节点缺失 integrity 时的兼容补全）。
 *
 * @param {number} fd - 源 ASAR 只读句柄
 * @param {number} startPosition - 文件在源 ASAR 中的绝对起始字节偏移
 * @param {number} size - 文件字节长度
 * @param {Buffer} chunkBuffer - 复用的读取缓冲区
 * @returns {{ algorithm: string, hash: string, blockSize: number, blocks: string[] }} 完整性对象
 */
function computeStreamIntegritySync(fd, startPosition, size, chunkBuffer) {
  const totalHasher = crypto.createHash("sha256");
  if (size === 0) {
    return {
      algorithm: "SHA256",
      hash: totalHasher.digest("hex"),
      blockSize: ASAR_BLOCK_SIZE,
      blocks: [],
    };
  }

  const blocks = [];
  let blockHasher = crypto.createHash("sha256");
  let bytesInCurrentBlock = 0;
  let remaining = size;
  let cursor = startPosition;

  while (remaining > 0) {
    const blockSpace = ASAR_BLOCK_SIZE - bytesInCurrentBlock;
    const toRead = Math.min(chunkBuffer.length, remaining, blockSpace);
    readExactSync(fd, chunkBuffer, toRead, cursor);
    const slice = chunkBuffer.subarray(0, toRead);

    totalHasher.update(slice);
    blockHasher.update(slice);

    cursor += toRead;
    remaining -= toRead;
    bytesInCurrentBlock += toRead;

    if (bytesInCurrentBlock === ASAR_BLOCK_SIZE) {
      blocks.push(blockHasher.digest("hex"));
      blockHasher = crypto.createHash("sha256");
      bytesInCurrentBlock = 0;
    }
  }

  if (bytesInCurrentBlock > 0) {
    blocks.push(blockHasher.digest("hex"));
  }

  return {
    algorithm: "SHA256",
    hash: totalHasher.digest("hex"),
    blockSize: ASAR_BLOCK_SIZE,
    blocks,
  };
}

/**
 * 序列化 ASAR 目录树并构造符合 Chromium Pickle 规范的头部缓冲区（含 4 字节 0x00 对齐）。
 *
 * @param {Record<string, any>} tree - 新 ASAR 目录树
 * @returns {{ preHeader: Buffer, jsonBuffer: Buffer, paddingLength: number, dataOffset: number, jsonByteLength: number }} 头部构造结果
 */
function buildAsarHeaderBuffers(tree) {
  const jsonString = JSON.stringify(tree);
  const jsonBuffer = Buffer.from(jsonString, "utf8");
  const jsonByteLength = jsonBuffer.length;
  const alignedJsonLen = Math.ceil(jsonByteLength / 4) * 4;
  const paddingLength = alignedJsonLen - jsonByteLength;
  const dataOffset = PICKLE_HEADER_SIZE + alignedJsonLen;

  const preHeader = Buffer.alloc(PICKLE_HEADER_SIZE);
  preHeader.writeUInt32LE(PICKLE_MAGIC_SIZE, 0);
  preHeader.writeUInt32LE(alignedJsonLen + 8, 4);
  preHeader.writeUInt32LE(alignedJsonLen + 4, 8);
  preHeader.writeUInt32LE(jsonByteLength, 12);

  return {
    preHeader,
    jsonBuffer,
    paddingLength,
    dataOffset,
    jsonByteLength,
  };
}

/**
 * 校验并获取已解析的 ASAR 归档对象；若未提供则从磁盘重新解析。
 *
 * @param {string} asarPath - ASAR 文件路径
 * @param {object | null} parsedArchive - 可选的已解析归档对象
 * @returns {{ targetPath: string, archive: ReturnType<typeof parseAsarArchive> }} 可用归档信息
 */
function ensureParsedArchive(asarPath, parsedArchive) {
  if (parsedArchive !== null && parsedArchive !== undefined) {
    if (
      typeof parsedArchive !== "object" ||
      !isDirectoryNode(parsedArchive.tree) ||
      typeof parsedArchive.dataOffset !== "number" ||
      typeof parsedArchive.fileSize !== "number"
    ) {
      throw new TypeError("传入的 parsedArchive 对象无效，缺少必要的 ASAR 解析元数据");
    }
    const targetPath = asarPath || parsedArchive.asarPath;
    assertSafeDiskPath(targetPath, "asarPath");
    return { targetPath, archive: parsedArchive };
  }

  const archive = parseAsarArchive(asarPath);
  return { targetPath: archive.asarPath, archive };
}

/**
 * 计算 Buffer 的 ASAR 完整性校验信息（SHA-256 整体哈希与按 4 MiB 分块的哈希数组）。
 *
 * @param {Buffer} buffer - 文件完整字节内容
 * @returns {{ algorithm: "SHA256", hash: string, blockSize: number, blocks: string[] }} ASAR integrity 对象
 */
export function computeAsarIntegrity(buffer) {
  if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) {
    throw new TypeError("computeAsarIntegrity 的参数必须为 Buffer 或 Uint8Array");
  }
  const buf = Buffer.isBuffer(buffer)
    ? buffer
    : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const hash = crypto.createHash("sha256").update(buf).digest("hex");

  if (buf.length === 0) {
    return {
      algorithm: "SHA256",
      hash,
      blockSize: ASAR_BLOCK_SIZE,
      blocks: [],
    };
  }

  // 单块文件与整体哈希完全一致，直接复用以减少重复计算
  if (buf.length <= ASAR_BLOCK_SIZE) {
    return {
      algorithm: "SHA256",
      hash,
      blockSize: ASAR_BLOCK_SIZE,
      blocks: [hash],
    };
  }

  const blocks = [];
  for (let offset = 0; offset < buf.length; offset += ASAR_BLOCK_SIZE) {
    const end = Math.min(offset + ASAR_BLOCK_SIZE, buf.length);
    const blockHash = crypto
      .createHash("sha256")
      .update(buf.subarray(offset, end))
      .digest("hex");
    blocks.push(blockHash);
  }

  return {
    algorithm: "SHA256",
    hash,
    blockSize: ASAR_BLOCK_SIZE,
    blocks,
  };
}

/**
 * 只读打开并校验 ASAR 文件的 Chromium Pickle 头部，解析出文件树及偏移元数据。
 *
 * @param {string} asarPath - ASAR 文件磁盘路径
 * @returns {{ asarPath: string, fileSize: number, headerSize: number, dataOffset: number, jsonByteLength: number, tree: Record<string, any> }} 解析结果
 */
export function parseAsarArchive(asarPath) {
  assertSafeDiskPath(asarPath, "asarPath");

  let fd = null;
  try {
    fd = fs.openSync(asarPath, "r");
    const stats = fs.fstatSync(fd);
    if (!stats.isFile()) {
      throw new Error(`指定路径不是有效的常规文件: ${asarPath}`);
    }

    const fileSize = stats.size;
    if (fileSize < PICKLE_HEADER_SIZE) {
      throw new Error(
        `无效的 ASAR 文件 "${asarPath}"：文件大小为 ${fileSize} 字节，小于 16 字节 Pickle 头`,
      );
    }

    const pre = Buffer.allocUnsafe(PICKLE_HEADER_SIZE);
    readExactSync(fd, pre, PICKLE_HEADER_SIZE, 0);

    const magic = pre.readUInt32LE(0);
    if (magic !== PICKLE_MAGIC_SIZE) {
      throw new Error(
        `无效的 ASAR 文件 "${asarPath}"：Pickle 头魔数应为 ${PICKLE_MAGIC_SIZE}，实际为 ${magic}`,
      );
    }

    const headerSize = pre.readUInt32LE(4);
    const dataOffset = 8 + headerSize;
    if (headerSize < 8 || dataOffset > fileSize) {
      throw new Error(
        `无效的 ASAR 文件 "${asarPath}"：Pickle headerSize (${headerSize}) 越界或大于文件总长度 (${fileSize})`,
      );
    }

    const innerPayloadSize = pre.readUInt32LE(8);
    if (innerPayloadSize < 4 || innerPayloadSize > headerSize - 4) {
      throw new Error(
        `无效的 ASAR 文件 "${asarPath}"：Pickle 内层载荷长度 (${innerPayloadSize}) 与 headerSize (${headerSize}) 不匹配`,
      );
    }

    const jsonByteLength = pre.readUInt32LE(12);
    if (jsonByteLength > innerPayloadSize - 4 || PICKLE_HEADER_SIZE + jsonByteLength > dataOffset) {
      throw new Error(
        `无效的 ASAR 文件 "${asarPath}"：JSON 字节长度 (${jsonByteLength}) 超出头部边界`,
      );
    }

    const jsonBuffer = Buffer.allocUnsafe(jsonByteLength);
    readExactSync(fd, jsonBuffer, jsonByteLength, PICKLE_HEADER_SIZE);

    let tree;
    try {
      tree = JSON.parse(jsonBuffer.toString("utf8"));
    } catch (err) {
      throw new Error(`解析 ASAR JSON Header 失败 (${asarPath}): ${err.message}`);
    }

    if (!isDirectoryNode(tree)) {
      throw new Error(`无效的 ASAR 索引树 "${asarPath}"：根节点缺少 files 目录映射表`);
    }

    return {
      asarPath,
      fileSize,
      headerSize,
      dataOffset,
      jsonByteLength,
      tree,
    };
  } finally {
    if (fd !== null) {
      fs.closeSync(fd);
    }
  }
}

/**
 * 从 ASAR 归档中读取指定内部路径的打包文件内容。
 *
 * @param {string} asarPath - ASAR 文件路径
 * @param {string} relativePath - 归档内部相对路径（支持有无前导 `/`）
 * @param {ReturnType<typeof parseAsarArchive> | null} [parsedArchive=null] - 可选的已解析归档对象，避免重复读取头部
 * @returns {Buffer} 文件内容 Buffer
 */
export function readAsarFile(asarPath, relativePath, parsedArchive = null) {
  const { cleanPath, segments } = normalizeArchivePath(relativePath);
  const { targetPath, archive } = ensureParsedArchive(asarPath, parsedArchive);

  const lookup = findNodeBySegments(archive.tree, segments);
  if (!lookup.found) {
    throw new Error(`ASAR 归档中不存在文件: ${cleanPath}`);
  }

  const { node } = lookup;
  if (isDirectoryNode(node)) {
    throw new Error(`无法读取目录节点作为文件: ${cleanPath}`);
  }
  if (isUnpackedNode(node)) {
    throw new Error(`文件 "${cleanPath}" 标记为外部解包 (unpacked: true)，不在 ASAR 数据区内`);
  }
  if (isLinkNode(node)) {
    throw new Error(`路径 "${cleanPath}" 为符号链接 (${node.link})，不支持直接读取字节`);
  }

  const size = parseFileSize(node, cleanPath);
  const relOffset = parseFileOffset(node, cleanPath);
  const absOffset = archive.dataOffset + relOffset;

  if (!Number.isSafeInteger(absOffset) || absOffset + size > archive.fileSize) {
    throw new Error(
      `ASAR 文件 "${cleanPath}" 数据区间越界：偏移 ${absOffset} + 大小 ${size} 超过文件总长 ${archive.fileSize}`,
    );
  }

  if (size === 0) {
    return Buffer.alloc(0);
  }

  const outBuffer = Buffer.allocUnsafe(size);
  let fd = null;
  try {
    fd = fs.openSync(targetPath, "r");
    readExactSync(fd, outBuffer, size, absOffset);
    return outBuffer;
  } finally {
    if (fd !== null) {
      fs.closeSync(fd);
    }
  }
}

/**
 * 判断指定内部路径的打包文件是否存在于 ASAR 归档中（不包含目录与 `unpacked: true` 文件）。
 *
 * @param {string} asarPath - ASAR 文件路径
 * @param {string} relativePath - 归档内部相对路径
 * @param {ReturnType<typeof parseAsarArchive> | null} [parsedArchive=null] - 可选的已解析归档对象
 * @returns {boolean} 是否为归档内已打包的常规文件
 */
export function hasAsarFile(asarPath, relativePath, parsedArchive = null) {
  const { segments } = normalizeArchivePath(relativePath);

  let tree;
  if (parsedArchive !== null && parsedArchive !== undefined) {
    if (typeof parsedArchive !== "object" || !isDirectoryNode(parsedArchive.tree)) {
      throw new TypeError("传入的 parsedArchive 对象无效，缺少有效的 tree 结构");
    }
    if (asarPath) {
      assertSafeDiskPath(asarPath, "asarPath");
    }
    tree = parsedArchive.tree;
  } else {
    tree = parseAsarArchive(asarPath).tree;
  }

  const lookup = findNodeBySegments(tree, segments);
  if (!lookup.found) {
    return false;
  }

  const { node } = lookup;
  if (isDirectoryNode(node) || isUnpackedNode(node) || isLinkNode(node)) {
    return false;
  }

  return typeof node.size === "number";
}

/**
 * 列出 ASAR 归档中的所有文件条目（自动跳过匹配 `/sl2/i` 的条目）。
 *
 * @param {string} asarPath - ASAR 文件路径
 * @param {ReturnType<typeof parseAsarArchive> | null} [parsedArchive=null] - 可选的已解析归档对象
 * @returns {Array<{ path: string, size: number, unpacked: boolean, offset: string | null }>} 文件条目列表
 */
export function listAsarEntries(asarPath, parsedArchive = null) {
  let tree;
  if (parsedArchive !== null && parsedArchive !== undefined) {
    if (typeof parsedArchive !== "object" || !isDirectoryNode(parsedArchive.tree)) {
      throw new TypeError("传入的 parsedArchive 对象无效，缺少有效的 tree 结构");
    }
    if (asarPath) {
      assertSafeDiskPath(asarPath, "asarPath");
    }
    tree = parsedArchive.tree;
  } else {
    tree = parseAsarArchive(asarPath).tree;
  }

  const entries = [];

  /**
   * 深度优先收集归档树中的文件条目。
   * @param {Record<string, any>} dirNode - 当前目录节点
   * @param {string} prefix - 当前目录前缀
   */
  function walk(dirNode, prefix) {
    for (const name of Object.keys(dirNode.files)) {
      if (FORBIDDEN_SL2_PATTERN.test(name)) {
        continue;
      }
      const entryPath = prefix ? `${prefix}/${name}` : name;
      if (FORBIDDEN_SL2_PATTERN.test(entryPath)) {
        continue;
      }

      const child = dirNode.files[name];
      if (isDirectoryNode(child)) {
        walk(child, entryPath);
        continue;
      }
      if (isLinkNode(child)) {
        continue;
      }

      const unpacked = isUnpackedNode(child);
      entries.push({
        path: entryPath,
        size: typeof child.size === "number" ? child.size : 0,
        unpacked,
        offset: unpacked ? null : (typeof child.offset === "string" ? child.offset : "0"),
      });
    }
  }

  walk(tree, "");
  return entries;
}

/**
 * 在新目录树中执行文件删除并自底向上清理因此变空的父目录。
 *
 * @param {Record<string, any>} rootTree - 克隆后的新 ASAR 树
 * @param {Array<{ cleanPath: string, segments: string[] }>} normalizedDeletes - 已规范化的待删除路径列表
 * @returns {number} 实际移除的文件数量
 */
function applyDeleteChanges(rootTree, normalizedDeletes) {
  let deletedCount = 0;

  for (const { cleanPath, segments } of normalizedDeletes) {
    const ancestorStack = [];
    let current = rootTree;
    let missing = false;

    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      if (!isDirectoryNode(current) || !Object.hasOwn(current.files, seg)) {
        missing = true;
        break;
      }
      const nextDir = current.files[seg];
      if (!isDirectoryNode(nextDir)) {
        missing = true;
        break;
      }
      ancestorStack.push({ parentFiles: current.files, dirName: seg, dirNode: nextDir });
      current = nextDir;
    }

    if (missing || !isDirectoryNode(current)) {
      continue;
    }

    const targetName = segments[segments.length - 1];
    if (!Object.hasOwn(current.files, targetName)) {
      continue;
    }

    const targetNode = current.files[targetName];
    if (isDirectoryNode(targetNode) && Object.keys(targetNode.files).length > 0) {
      throw new Error(`无法通过 deleteFiles 直接删除非空目录: ${cleanPath}`);
    }

    delete current.files[targetName];
    deletedCount += 1;

    // 清理因删除而变空的父级目录，但不删除根节点本身
    for (let i = ancestorStack.length - 1; i >= 0; i -= 1) {
      const { parentFiles, dirName, dirNode } = ancestorStack[i];
      if (Object.keys(dirNode.files).length === 0) {
        delete parentFiles[dirName];
      } else {
        break;
      }
    }
  }

  return deletedCount;
}

/**
 * 在新目录树中执行新增或覆盖文件操作，并记录对应的内容缓冲区映射。
 *
 * @param {Record<string, any>} rootTree - 新 ASAR 树
 * @param {Array<{ cleanPath: string, segments: string[], buffer: Buffer }>} normalizedUpserts - 规范化后的更新列表
 * @returns {Map<object, Buffer>} 文件节点引用到待写入 Buffer 的映射
 */
function applyUpsertChanges(rootTree, normalizedUpserts) {
  const upsertedNodeBuffers = new Map();

  for (const { cleanPath, segments, buffer } of normalizedUpserts) {
    let current = rootTree;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      if (!Object.hasOwn(current.files, seg)) {
        const createdDir = { files: {} };
        setOwnProperty(current.files, seg, createdDir);
        current = createdDir;
        continue;
      }

      const existing = current.files[seg];
      if (!isDirectoryNode(existing)) {
        throw new Error(
          `无法创建目录 "${segments.slice(0, i + 1).join("/")}"：同名位置已存在非目录节点 (${cleanPath})`,
        );
      }
      current = existing;
    }

    const fileName = segments[segments.length - 1];
    let fileNode;

    if (Object.hasOwn(current.files, fileName)) {
      const existing = current.files[fileName];
      if (isDirectoryNode(existing)) {
        throw new Error(`无法将文件写入同名已存在目录路径: ${cleanPath}`);
      }
      // 保留原有的可执行位，但重建打包文件元数据（即使原节点为 unpacked，覆盖后也转为打包内文件）
      fileNode = {};
      if (existing && typeof existing === "object" && existing.executable === true) {
        fileNode.executable = true;
      }
    } else {
      fileNode = {};
    }

    setOwnProperty(current.files, fileName, fileNode);
    upsertedNodeBuffers.set(fileNode, buffer);
  }

  return upsertedNodeBuffers;
}

/**
 * 打开或创建独占临时文件。正常命名严格使用 `${targetAsarPath}.tmp.${process.pid}.${Date.now()}`，
 * 仅在同毫秒极低概率命名碰撞时附加计数器后缀。
 *
 * @param {string} targetAsarPath - 目标 ASAR 路径
 * @returns {{ tmpPath: string, fd: number }} 临时文件路径与可写文件描述符
 */
function openExclusiveTempFile(targetAsarPath) {
  const baseTmp = `${targetAsarPath}.tmp.${process.pid}.${Date.now()}`;
  let candidate = baseTmp;
  let attempt = 0;

  while (true) {
    try {
      const fd = fs.openSync(candidate, "wx");
      return { tmpPath: candidate, fd };
    } catch (err) {
      if (err && err.code === "EEXIST" && attempt < 32) {
        attempt += 1;
        candidate = `${baseTmp}.${attempt}`;
        continue;
      }
      throw err;
    }
  }
}

/**
 * 基于源 ASAR 与增量变更流式重打包生成新的 ASAR 文件（支持 `sourceAsarPath === targetAsarPath` 原地原子替换）。
 * 未改动文件采用固定 1 MiB 缓冲区从源文件流式复制，不将整包读入内存。
 *
 * @param {string} sourceAsarPath - 源 ASAR 路径
 * @param {string} targetAsarPath - 目标 ASAR 路径（允许与源路径相同）
 * @param {{ upsertFiles?: Record<string, Buffer | Uint8Array | string>, deleteFiles?: string[] }} [changes={}] - 增量变更集合
 * @returns {{
 *   sourceAsarPath: string,
 *   targetAsarPath: string,
 *   dataOffset: number,
 *   jsonByteLength: number,
 *   payloadSize: number,
 *   totalSize: number,
 *   fileCount: number,
 *   unpackedCount: number,
 *   upsertedCount: number,
 *   deletedCount: number
 * }} 重打包摘要信息
 */
export function repackAsarWithChanges(sourceAsarPath, targetAsarPath, changes = {}) {
  assertSafeDiskPath(sourceAsarPath, "sourceAsarPath");
  assertSafeDiskPath(targetAsarPath, "targetAsarPath");

  if (changes === null || typeof changes !== "object" || Array.isArray(changes)) {
    throw new TypeError("changes 参数必须为普通对象");
  }

  const rawUpserts = changes.upsertFiles ?? {};
  const rawDeletes = changes.deleteFiles ?? [];

  if (rawUpserts === null || typeof rawUpserts !== "object" || Array.isArray(rawUpserts)) {
    throw new TypeError("changes.upsertFiles 必须为普通对象映射");
  }
  if (!Array.isArray(rawDeletes)) {
    throw new TypeError("changes.deleteFiles 必须为字符串数组");
  }

  const normalizedDeletes = rawDeletes.map((item) => normalizeArchivePath(item));

  // 使用 Map 按规范化路径去重，确保同路径写法差异不会重复插入
  const upsertDedupMap = new Map();
  for (const rawKey of Object.keys(rawUpserts)) {
    const { cleanPath, segments } = normalizeArchivePath(rawKey);
    const buffer = toContentBuffer(rawUpserts[rawKey], `upsertFiles["${rawKey}"]`);
    upsertDedupMap.set(cleanPath, { cleanPath, segments, buffer });
  }
  const normalizedUpserts = Array.from(upsertDedupMap.values());

  const sourceArchive = parseAsarArchive(sourceAsarPath);
  const newTree = cloneArchiveTree(sourceArchive.tree);

  const deletedCount = applyDeleteChanges(newTree, normalizedDeletes);
  const upsertedNodeBuffers = applyUpsertChanges(newTree, normalizedUpserts);

  const targetDir = path.dirname(path.resolve(targetAsarPath));
  fs.mkdirSync(targetDir, { recursive: true });

  const copyChunkBuffer = Buffer.allocUnsafe(COPY_CHUNK_SIZE);
  let sourceFd = null;
  let targetFd = null;
  let tmpPath = null;
  let renamed = false;

  try {
    sourceFd = fs.openSync(sourceAsarPath, "r");

    let currentOffset = 0;
    let fileCount = 0;
    let unpackedCount = 0;
    const writeQueue = [];

    /**
     * 递归遍历新树，重新分配顺序 offset 并构造写入调度队列。
     * @param {Record<string, any>} dirNode - 当前目录节点
     * @param {string} prefix - 当前相对路径前缀
     */
    function planNode(dirNode, prefix) {
      for (const name of Object.keys(dirNode.files)) {
        if (FORBIDDEN_SL2_PATTERN.test(name)) {
          delete dirNode.files[name];
          continue;
        }

        const entryPath = prefix ? `${prefix}/${name}` : name;
        if (FORBIDDEN_SL2_PATTERN.test(entryPath)) {
          delete dirNode.files[name];
          continue;
        }

        const node = dirNode.files[name];
        if (isDirectoryNode(node)) {
          planNode(node, entryPath);
          continue;
        }

        if (isLinkNode(node)) {
          continue;
        }

        // 解包外部文件仅保留原元数据，不占用数据区 offset，不读写其字节
        if (isUnpackedNode(node)) {
          delete node.offset;
          unpackedCount += 1;
          continue;
        }

        fileCount += 1;

        if (upsertedNodeBuffers.has(node)) {
          const buf = upsertedNodeBuffers.get(node);
          node.size = buf.length;
          node.offset = String(currentOffset);
          node.integrity = computeAsarIntegrity(buf);
          currentOffset += buf.length;
          if (!Number.isSafeInteger(currentOffset)) {
            throw new Error("ASAR 数据区总大小超出安全整数上限");
          }
          writeQueue.push({
            kind: "buffer",
            path: entryPath,
            buffer: buf,
          });
          continue;
        }

        // 未修改的原归档打包文件：校验旧偏移并安排流式拷贝
        const oldSize = parseFileSize(node, entryPath);
        const oldRelOffset = parseFileOffset(node, entryPath);
        const absSourceOffset = sourceArchive.dataOffset + oldRelOffset;
        if (
          !Number.isSafeInteger(absSourceOffset) ||
          absSourceOffset + oldSize > sourceArchive.fileSize
        ) {
          throw new Error(
            `源 ASAR 文件 "${entryPath}" 数据区间越界：偏移 ${absSourceOffset} + 大小 ${oldSize} > 文件大小 ${sourceArchive.fileSize}`,
          );
        }

        if (!node.integrity || typeof node.integrity !== "object") {
          node.integrity = computeStreamIntegritySync(
            sourceFd,
            absSourceOffset,
            oldSize,
            copyChunkBuffer,
          );
        }

        node.offset = String(currentOffset);
        currentOffset += oldSize;
        if (!Number.isSafeInteger(currentOffset)) {
          throw new Error("ASAR 数据区总大小超出安全整数上限");
        }

        writeQueue.push({
          kind: "copy",
          path: entryPath,
          sourceOffset: absSourceOffset,
          size: oldSize,
        });
      }
    }

    planNode(newTree, "");

    const header = buildAsarHeaderBuffers(newTree);
    const tempResult = openExclusiveTempFile(targetAsarPath);
    tmpPath = tempResult.tmpPath;
    targetFd = tempResult.fd;

    writeAllSync(targetFd, header.preHeader);
    writeAllSync(targetFd, header.jsonBuffer);
    if (header.paddingLength > 0) {
      writeAllSync(targetFd, Buffer.alloc(header.paddingLength));
    }

    for (const item of writeQueue) {
      if (item.kind === "buffer") {
        if (item.buffer.length > 0) {
          writeAllSync(targetFd, item.buffer);
        }
        continue;
      }

      let remaining = item.size;
      let cursor = item.sourceOffset;
      while (remaining > 0) {
        const toCopy = Math.min(COPY_CHUNK_SIZE, remaining);
        readExactSync(sourceFd, copyChunkBuffer, toCopy, cursor);
        writeAllSync(targetFd, copyChunkBuffer, toCopy);
        cursor += toCopy;
        remaining -= toCopy;
      }
    }

    fs.fsyncSync(targetFd);

    // 在 Windows 下执行覆盖 renameSync 前必须先释放源文件和临时文件的全部句柄，防止 EPERM
    fs.closeSync(targetFd);
    targetFd = null;
    fs.closeSync(sourceFd);
    sourceFd = null;

    fs.renameSync(tmpPath, targetAsarPath);
    renamed = true;

    return {
      sourceAsarPath,
      targetAsarPath,
      dataOffset: header.dataOffset,
      jsonByteLength: header.jsonByteLength,
      payloadSize: currentOffset,
      totalSize: header.dataOffset + currentOffset,
      fileCount,
      unpackedCount,
      upsertedCount: normalizedUpserts.length,
      deletedCount,
    };
  } finally {
    if (targetFd !== null) {
      try {
        fs.closeSync(targetFd);
      } catch (closeErr) {
        // 清理阶段尽量释放句柄，避免掩盖主流程抛出的异常
        void closeErr;
      }
    }
    if (sourceFd !== null) {
      try {
        fs.closeSync(sourceFd);
      } catch (closeErr) {
        // 清理阶段尽量释放句柄，避免掩盖主流程抛出的异常
        void closeErr;
      }
    }
    if (tmpPath !== null && !renamed) {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch (unlinkErr) {
        // 重打包失败后的临时文件清理失败不覆盖原始错误
        void unlinkErr;
      }
    }
  }
}
