/**
 * Antigravity 2.0 客户端安装路径探测与状态诊断模块
 *
 * 负责跨平台查找客户端安装目录、归一化内部路径、检查 Electron Fuses、
 * 计算文件 SHA-256 摘要，并读取 app.asar 诊断当前汉化补丁状态。
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { parseAsarArchive, readAsarFile, hasAsarFile } from "./asar.mjs";

// ---- 公共注入标记与 Hook 路径常量 ----//
export const MARKER_START = "/* __AGY_ZH_CN_START__ */";
export const MARKER_END = "/* __AGY_ZH_CN_END__ */";
export const MAIN_HOOK_REL_PATH = "dist/zh-cn/main-hook.js";

// ---- 内部常量 ----//
const SL2_PATTERN = /sl2/i;
const FUSE_SENTINEL = Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX", "ascii");
const SHA256_CHUNK_BYTES = 1024 * 1024;
const FUSE_SCAN_CHUNK_BYTES = 4 * 1024 * 1024;
// 哨兵串(32) + 版本(1) + 长度(1) + 最大 uint8 fuse 字符(255)
const FUSE_SCAN_OVERLAP_BYTES = 32 + 2 + 255;

/**
 * 判断路径是否命中受限关键字（严格禁止访问 *SL2* 相关路径）
 * @param {string} targetPath
 * @returns {boolean}
 */
function isForbiddenPath(targetPath) {
    return typeof targetPath === "string" && SL2_PATTERN.test(targetPath);
}

/**
 * 根据目标平台返回对应的 path 工具集，便于跨平台路径拼接与测试
 * @param {string} platform
 * @returns {path.PlatformPath}
 */
function getPathApi(platform) {
    if (platform === process.platform) {
        return path;
    }
    return platform === "win32" ? path.win32 : path.posix;
}

/**
 * 展开路径开头的波浪线 (~) 为用户主目录
 * @param {string} inputPath
 * @param {string} homeDir
 * @param {path.PlatformPath} pathApi
 * @returns {string}
 */
function expandHomeDir(inputPath, homeDir, pathApi) {
    if (!inputPath || !homeDir) {
        return inputPath;
    }
    if (inputPath === "~") {
        return homeDir;
    }
    if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
        return pathApi.join(homeDir, inputPath.slice(2));
    }
    return inputPath;
}

/**
 * 安全检查路径是否存在（遇到受限路径或权限异常返回 false）
 * @param {string} targetPath
 * @returns {boolean}
 */
function safeExists(targetPath) {
    if (!targetPath || isForbiddenPath(targetPath)) {
        return false;
    }
    try {
        return fs.existsSync(targetPath);
    } catch {
        return false;
    }
}

/**
 * 安全检查路径是否为普通文件
 * @param {string} targetPath
 * @returns {boolean}
 */
function safeIsFile(targetPath) {
    if (!targetPath || isForbiddenPath(targetPath)) {
        return false;
    }
    try {
        return fs.statSync(targetPath).isFile();
    } catch {
        return false;
    }
}

/**
 * 安全获取文件字节大小，不存在或出错时返回 0
 * @param {string} targetPath
 * @returns {number}
 */
function safeFileSize(targetPath) {
    if (!targetPath || isForbiddenPath(targetPath)) {
        return 0;
    }
    try {
        const stat = fs.statSync(targetPath);
        return stat.isFile() ? stat.size : 0;
    } catch {
        return 0;
    }
}

/**
 * 安全读取 UTF-8 文本文件
 * @param {string} targetPath
 * @returns {string | null}
 */
function safeReadTextFile(targetPath) {
    if (!safeIsFile(targetPath)) {
        return null;
    }
    try {
        return fs.readFileSync(targetPath, "utf8");
    } catch {
        return null;
    }
}

/**
 * 获取各平台的 Antigravity 候选安装根目录列表
 * @param {string} [platform=process.platform] 目标平台标识
 * @param {Record<string, string | undefined>} [env=process.env] 环境变量对象
 * @returns {string[]} 去重且过滤掉受限路径后的候选安装目录列表
 */
export function getCandidateInstallDirs(platform = process.platform, env = process.env) {
    const pathApi = getPathApi(platform);
    const safeEnv = env || {};
    const homeDir = safeEnv.HOME || safeEnv.USERPROFILE || os.homedir() || "";
    const rawCandidates = [];

    // 环境变量显式指定的安装目录优先级最高
    if (safeEnv.ANTIGRAVITY_INSTALL_DIR && safeEnv.ANTIGRAVITY_INSTALL_DIR.trim()) {
        rawCandidates.push(safeEnv.ANTIGRAVITY_INSTALL_DIR.trim());
    }

    if (platform === "win32") {
        const localAppData = safeEnv.LOCALAPPDATA || "";
        const programFiles = safeEnv.ProgramFiles || safeEnv.PROGRAMFILES || "";

        if (localAppData) {
            rawCandidates.push(pathApi.join(localAppData, "Programs", "antigravity"));
            rawCandidates.push(pathApi.join(localAppData, "Programs", "Antigravity"));
        }
        if (programFiles) {
            rawCandidates.push(pathApi.join(programFiles, "Antigravity"));
            rawCandidates.push(pathApi.join(programFiles, "Google", "Antigravity"));
        }
        if (localAppData) {
            rawCandidates.push(pathApi.join(localAppData, "antigravity"));
        }
    } else if (platform === "darwin") {
        rawCandidates.push("/Applications/Antigravity.app/Contents");
        if (homeDir) {
            rawCandidates.push(pathApi.join(homeDir, "Applications", "Antigravity.app", "Contents"));
        }
    } else if (platform === "linux") {
        rawCandidates.push(
            "/opt/Antigravity",
            "/opt/antigravity",
            "/usr/share/antigravity"
        );
        if (homeDir) {
            rawCandidates.push(pathApi.join(homeDir, ".local", "share", "antigravity"));
        }
    }

    const result = [];
    const seen = new Set();

    for (const candidate of rawCandidates) {
        if (typeof candidate !== "string") {
            continue;
        }
        const trimmed = candidate.trim();
        if (!trimmed) {
            continue;
        }
        const expanded = expandHomeDir(trimmed, homeDir, pathApi);
        const normalized = pathApi.normalize(expanded);
        if (!normalized || isForbiddenPath(normalized) || seen.has(normalized)) {
            continue;
        }
        seen.add(normalized);
        result.push(normalized);
    }

    return result;
}

/**
 * 从多个候选路径中选取第一个存在的文件；若都不存在则返回默认路径
 * @param {string[]} candidates
 * @param {string} fallbackPath
 * @returns {string}
 */
function pickExistingFileOrFallback(candidates, fallbackPath) {
    for (const candidate of candidates) {
        if (safeIsFile(candidate)) {
            return candidate;
        }
    }
    return fallbackPath;
}

/**
 * 将用户或候选列表传入的目录/包/asar 路径智能归一化为完整的客户端路径集合
 * @param {string} inputPath 客户端根目录、.app 包目录、resources 目录或 app.asar 文件路径
 * @param {string} [platform=process.platform] 目标平台标识
 * @returns {{
 *   installDir: string,
 *   resourcesDir: string,
 *   asarPath: string,
 *   backupAsarPath: string,
 *   unpackedDir: string,
 *   localesDir: string,
 *   exePath: string
 * } | null} 路径无效或触发受限路径限制时返回 null
 */
export function resolveClientPaths(inputPath, platform = process.platform) {
    if (typeof inputPath !== "string" || !inputPath.trim()) {
        return null;
    }

    const pathApi = getPathApi(platform);
    const expanded = expandHomeDir(inputPath.trim(), os.homedir() || "", pathApi);
    let resolved = platform === process.platform
        ? pathApi.resolve(expanded)
        : pathApi.normalize(expanded);

    // 去除非根目录末尾多余的路径分隔符，确保跨平台归一化结果一致
    if (resolved.length > 1 && !/^[A-Za-z]:[\\/]$/.test(resolved)) {
        resolved = resolved.replace(/[\\/]+$/, "");
    }

    if (!resolved || isForbiddenPath(resolved)) {
        return null;
    }

    let installDir = "";
    let resourcesDir = "";
    const baseNameLower = pathApi.basename(resolved).toLowerCase();

    if (baseNameLower === "app.asar") {
        // 传入的是 app.asar 文件本身
        resourcesDir = pathApi.dirname(resolved);
        installDir = pathApi.dirname(resourcesDir);
    } else if (baseNameLower === "resources") {
        // 传入的是 resources / Resources 目录
        resourcesDir = resolved;
        installDir = pathApi.dirname(resourcesDir);
    } else if (baseNameLower.endsWith(".app")) {
        // 传入的是 macOS .app 包目录，优先识别 Contents/Resources，其次兼容直接挂载 resources
        const contentsDir = pathApi.join(resolved, "Contents");
        const contentsResourcesDir = pathApi.join(contentsDir, "Resources");
        const directResourcesLower = pathApi.join(resolved, "resources");
        const directResourcesUpper = pathApi.join(resolved, "Resources");

        if (
            safeExists(pathApi.join(contentsResourcesDir, "app.asar")) ||
            safeExists(contentsResourcesDir) ||
            safeExists(contentsDir)
        ) {
            installDir = contentsDir;
            resourcesDir = contentsResourcesDir;
        } else if (safeExists(directResourcesUpper)) {
            installDir = resolved;
            resourcesDir = directResourcesUpper;
        } else if (safeExists(directResourcesLower)) {
            installDir = resolved;
            resourcesDir = directResourcesLower;
        } else {
            installDir = contentsDir;
            resourcesDir = contentsResourcesDir;
        }
    } else {
        // 传入的是客户端主目录（如 Programs\antigravity、Contents 或 /opt/Antigravity）
        installDir = resolved;
        const candidates = platform === "darwin"
            ? [
                pathApi.join(installDir, "Resources"),
                pathApi.join(installDir, "Contents", "Resources"),
                pathApi.join(installDir, "resources"),
            ]
            : [
                pathApi.join(installDir, "resources"),
                pathApi.join(installDir, "Resources"),
                pathApi.join(installDir, "Contents", "Resources"),
            ];

        resourcesDir = candidates[0];
        let matched = false;
        for (const dir of candidates) {
            if (safeIsFile(pathApi.join(dir, "app.asar"))) {
                resourcesDir = dir;
                matched = true;
                break;
            }
        }
        if (!matched) {
            for (const dir of candidates) {
                if (safeExists(dir)) {
                    resourcesDir = dir;
                    break;
                }
            }
        }
    }

    const asarPath = pathApi.join(resourcesDir, "app.asar");
    const backupAsarPath = pathApi.join(resourcesDir, "app.asar.bak");
    const unpackedDir = pathApi.join(resourcesDir, "app.asar.unpacked");
    const localesDir = pathApi.join(installDir, "locales");

    let exePath = "";
    if (platform === "win32") {
        const exeUpper = pathApi.join(installDir, "Antigravity.exe");
        const exeLower = pathApi.join(installDir, "antigravity.exe");
        exePath = pickExistingFileOrFallback([exeUpper, exeLower], exeUpper);
    } else if (platform === "darwin") {
        const relativeFromResources = pathApi.normalize(
            pathApi.join(resourcesDir, "..", "MacOS", "Antigravity")
        );
        const directMacOs = pathApi.join(installDir, "MacOS", "Antigravity");
        const contentsMacOs = pathApi.join(installDir, "Contents", "MacOS", "Antigravity");
        exePath = pickExistingFileOrFallback(
            [relativeFromResources, directMacOs, contentsMacOs],
            relativeFromResources
        );
    } else {
        const exeLower = pathApi.join(installDir, "antigravity");
        const exeUpper = pathApi.join(installDir, "Antigravity");
        exePath = pickExistingFileOrFallback([exeLower, exeUpper], exeLower);
    }

    const allPaths = [
        installDir,
        resourcesDir,
        asarPath,
        backupAsarPath,
        unpackedDir,
        localesDir,
        exePath,
    ];
    if (allPaths.some(isForbiddenPath)) {
        return null;
    }

    return {
        installDir,
        resourcesDir,
        asarPath,
        backupAsarPath,
        unpackedDir,
        localesDir,
        exePath,
    };
}

/**
 * 只读扫描客户端可执行文件中的 Electron Fuses 状态
 * @param {string} exePath 可执行文件路径
 * @returns {{
 *   found: boolean,
 *   asarIntegrityEnabled: boolean,
 *   onlyLoadAppFromAsar: boolean,
 *   version?: number,
 *   fuses?: string
 * }}
 */
export function inspectElectronFuses(exePath) {
    const emptyResult = {
        found: false,
        asarIntegrityEnabled: false,
        onlyLoadAppFromAsar: false,
    };

    if (!safeIsFile(exePath)) {
        return emptyResult;
    }

    let fd = -1;
    try {
        fd = fs.openSync(exePath, "r");
        const readBuf = Buffer.allocUnsafe(FUSE_SCAN_CHUNK_BYTES);
        let tail = Buffer.alloc(0);

        while (true) {
            const bytesRead = fs.readSync(fd, readBuf, 0, FUSE_SCAN_CHUNK_BYTES, null);
            if (bytesRead <= 0) {
                break;
            }

            const chunk = readBuf.subarray(0, bytesRead);
            const windowBuf = tail.length > 0 ? Buffer.concat([tail, chunk]) : chunk;

            let searchFrom = 0;
            while (searchFrom < windowBuf.length) {
                const idx = windowBuf.indexOf(FUSE_SENTINEL, searchFrom);
                if (idx === -1) {
                    break;
                }

                // 哨兵串后至少需要 version(1) + len(1) 两个字节
                if (idx + 34 <= windowBuf.length) {
                    const version = windowBuf[idx + 32];
                    const len = windowBuf[idx + 33];

                    if (idx + 34 + len <= windowBuf.length) {
                        const fuses = windowBuf
                            .subarray(idx + 34, idx + 34 + len)
                            .toString("ascii");
                        return {
                            found: true,
                            version,
                            fuses,
                            asarIntegrityEnabled: fuses.length > 4 && fuses[4] === "1",
                            onlyLoadAppFromAsar: fuses.length > 5 && fuses[5] === "1",
                        };
                    }
                }

                // 当前窗口末尾不足以读取完整 fuse 字段时，交给下一个带重叠区的窗口处理
                searchFrom = idx + 1;
            }

            const keepLength = Math.min(windowBuf.length, FUSE_SCAN_OVERLAP_BYTES);
            tail = Buffer.from(windowBuf.subarray(windowBuf.length - keepLength));
        }
    } catch {
        return emptyResult;
    } finally {
        if (fd !== -1) {
            try {
                fs.closeSync(fd);
            } catch {
                // 忽略关闭句柄时的次要异常
            }
        }
    }

    return emptyResult;
}

/**
 * 使用 1MB 分块同步读取计算文件 SHA-256 十六进制摘要
 * @param {string} filePath 文件路径
 * @returns {string} 小写 SHA-256 hex 字符串
 */
export function computeFileSha256(filePath) {
    if (!filePath || isForbiddenPath(filePath)) {
        throw new Error("文件路径无效或属于受限路径");
    }

    const hash = crypto.createHash("sha256");
    const buffer = Buffer.allocUnsafe(SHA256_CHUNK_BYTES);
    const fd = fs.openSync(filePath, "r");

    try {
        let bytesRead = 0;
        while ((bytesRead = fs.readSync(fd, buffer, 0, SHA256_CHUNK_BYTES, null)) > 0) {
            hash.update(buffer.subarray(0, bytesRead));
        }
    } finally {
        fs.closeSync(fd);
    }

    return hash.digest("hex");
}

/**
 * 兼容从 ASAR 归档对象或文件路径读取 UTF-8 文本
 * @param {unknown} archive
 * @param {string} asarPath
 * @param {string} relPath
 * @returns {string | null}
 */
function readAsarTextSafe(archive, asarPath, relPath) {
    if (!hasAsarFile(asarPath, relPath)) {
        return null;
    }

    const extractText = (raw) => {
        if (Buffer.isBuffer(raw)) {
            return raw.toString("utf8");
        }
        if (typeof raw === "string") {
            return raw;
        }
        return null;
    };

    try {
        // 兼容 readAsarFile(asarPath, relPath) 与 readAsarFile(archive, relPath) 两种可能签名
        const raw = typeof readAsarFile === "function"
            ? readAsarFile(asarPath, relPath)
            : null;
        const text = extractText(raw);
        if (text !== null) {
            return text;
        }
    } catch {
        // 忽略首轮调用失败，继续尝试传入已解析的 archive 对象
    }

    if (archive && typeof archive === "object") {
        try {
            return extractText(readAsarFile(archive, relPath));
        } catch {
            return null;
        }
    }

    return null;
}

/**
 * 检查脚本源码是否同时包含汉化注入的起止标记
 * @param {string | null} source
 * @returns {boolean}
 */
function hasPatchMarkers(source) {
    if (typeof source !== "string" || !source) {
        return false;
    }
    return source.includes(MARKER_START) && source.includes(MARKER_END);
}

/**
 * 探测 Antigravity 客户端安装目录并诊断当前汉化与完整性状态
 * @param {string} [customInstallDir=""] 可选手动指定的客户端目录或 asar 路径
 * @returns {object} 包含探测结果与详细状态信息的诊断对象
 */
export function detectInstallation(customInstallDir = "") {
    const searchedDirs = [];
    let resolvedPaths = null;

    if (typeof customInstallDir === "string" && customInstallDir.trim()) {
        const trimmed = customInstallDir.trim();
        if (!isForbiddenPath(trimmed)) {
            const candidatePaths = resolveClientPaths(trimmed);
            if (candidatePaths) {
                searchedDirs.push(candidatePaths.installDir);
                if (safeIsFile(candidatePaths.asarPath)) {
                    resolvedPaths = candidatePaths;
                }
            } else {
                searchedDirs.push(trimmed);
            }
        }
    } else {
        const candidates = getCandidateInstallDirs();
        for (const dir of candidates) {
            if (isForbiddenPath(dir)) {
                continue;
            }
            searchedDirs.push(dir);
            const candidatePaths = resolveClientPaths(dir);
            if (candidatePaths && safeIsFile(candidatePaths.asarPath)) {
                resolvedPaths = candidatePaths;
                break;
            }
        }
    }

    if (!resolvedPaths) {
        return {
            found: false,
            searchedDirs,
            reason: "未检测到 Antigravity 安装目录，请手动指定客户端路径。",
        };
    }

    const archive = parseAsarArchive(resolvedPaths.asarPath);

    // 读取应用版本与产品名称
    let appVersion = null;
    let productName = null;
    const pkgText = readAsarTextSafe(archive, resolvedPaths.asarPath, "package.json");
    if (pkgText) {
        try {
            const pkg = JSON.parse(pkgText);
            appVersion = typeof pkg.version === "string" ? pkg.version : null;
            productName = typeof pkg.productName === "string"
                ? pkg.productName
                : (typeof pkg.name === "string" ? pkg.name : null);
        } catch {
            // package.json 解析异常时保留空值，避免中断整体诊断
        }
    }

    // 读取 Electron 版本文件
    const versionText = safeReadTextFile(path.join(resolvedPaths.installDir, "version"));
    const electronVersion = versionText ? versionText.trim() : null;

    // 诊断入口脚本注入标记与 Hook 文件
    const mainSource = readAsarTextSafe(archive, resolvedPaths.asarPath, "dist/main.js");
    const preloadSource = readAsarTextSafe(archive, resolvedPaths.asarPath, "dist/preload.js");
    const mainPatched = hasPatchMarkers(mainSource);
    const preloadPatched = hasPatchMarkers(preloadSource);
    const hookFilePresent = Boolean(hasAsarFile(resolvedPaths.asarPath, MAIN_HOOK_REL_PATH));
    const isPatched = mainPatched && preloadPatched && hookFilePresent;

    // 诊断备份与原生语言包状态
    const asarSize = safeFileSize(resolvedPaths.asarPath);
    const hasBackup = safeIsFile(resolvedPaths.backupAsarPath);
    const backupSize = hasBackup ? safeFileSize(resolvedPaths.backupAsarPath) : 0;
    const hasZhCnPak = safeIsFile(path.join(resolvedPaths.localesDir, "zh-CN.pak"));

    // 诊断 Electron Fuses 安全开关
    const fuses = inspectElectronFuses(resolvedPaths.exePath);

    return {
        found: true,
        ...resolvedPaths,
        appVersion,
        electronVersion,
        productName,
        isPatched,
        preloadPatched,
        mainPatched,
        hookFilePresent,
        hasBackup,
        backupSize,
        asarSize,
        hasZhCnPak,
        fuses,
    };
}
