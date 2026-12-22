#!/usr/bin/env node
import {
  existsSync,
  readdirSync,
  statSync,
  lstatSync,
  mkdirSync,
  copyFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { verifyProductionRuntime } from './windows-ocr-runtime.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, '..');

export const DEFAULT_TARGET_DIR = resolve(ROOT, 'src-tauri/binaries/windows-ocr');
export const DEFAULT_LOCAL_CACHE_DIR = resolve(ROOT, '.local/windows-ocr');

/**
 * 递归校验指定目录内部所有条目。
 * 严格拒绝符号链接、特殊文件以及目录伪装文件。
 */
function validateDirEntriesRecursively(baseDir, currentDir, relativePath = '') {
  let entries;
  try {
    entries = readdirSync(currentDir, { withFileTypes: false });
  } catch (err) {
    return { ok: false, reason: `无法读取目录条目: ${relativePath || '.'} (${err.message})` };
  }

  for (const name of entries) {
    if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
      return { ok: false, reason: `检测到非法路径穿越名称: ${name}` };
    }
    const fullPath = join(currentDir, name);
    const rel = relativePath ? `${relativePath}/${name}` : name;

    let lstat;
    try {
      lstat = lstatSync(fullPath);
    } catch (err) {
      return { ok: false, reason: `无法读取文件状态: ${rel} (${err.message})` };
    }

    if (lstat.isSymbolicLink()) {
      return { ok: false, reason: `资源目录内不得包含符号链接: ${rel}` };
    }

    if (!lstat.isFile() && !lstat.isDirectory()) {
      return { ok: false, reason: `资源目录内不得包含特殊文件: ${rel}` };
    }

    if (lstat.isDirectory()) {
      const lower = name.toLowerCase();
      if (lower.endsWith('.exe') || lower.endsWith('.traineddata') || lower.endsWith('.dll')) {
        return { ok: false, reason: `目录不得伪装为文件: ${rel}` };
      }
      const subCheck = validateDirEntriesRecursively(baseDir, fullPath, rel);
      if (!subCheck.ok) {
        return subCheck;
      }
    } else if (lstat.isFile()) {
      if (lstat.size === 0) {
        return { ok: false, reason: `资源文件大小不得为 0: ${rel}` };
      }
    }
  }

  return { ok: true };
}

/**
 * 校验 OCR 引擎目录结构与完整合法性。
 * 递归拒绝符号链接、目录伪装与特殊文件。
 */
export function inspectOcrDir(dirPath) {
  if (!existsSync(dirPath)) {
    return { ok: false, reason: '目录不存在' };
  }
  let stat;
  try {
    stat = statSync(dirPath);
  } catch (err) {
    return { ok: false, reason: `无法读取目录状态: ${err.message}` };
  }
  if (!stat.isDirectory()) {
    return { ok: false, reason: '路径不是目录' };
  }

  // 校验根路径本身是否为受控普通目录
  try {
    const rootLstat = lstatSync(dirPath);
    if (rootLstat.isSymbolicLink()) {
      return { ok: false, reason: '目标路径本身不得为符号链接' };
    }
  } catch (err) {
    return { ok: false, reason: `无法读取根路径状态: ${err.message}` };
  }

  // 递归校验内部所有文件与子目录
  const treeCheck = validateDirEntriesRecursively(dirPath, dirPath);
  if (!treeCheck.ok) {
    return treeCheck;
  }

  const exePath = resolve(dirPath, 'tesseract.exe');
  if (!existsSync(exePath)) {
    return { ok: false, reason: '缺少 tesseract.exe' };
  }

  const tessdataDir = resolve(dirPath, 'tessdata');
  if (!existsSync(tessdataDir)) {
    return { ok: false, reason: '缺少 tessdata 语言包目录' };
  }
  if (!statSync(tessdataDir).isDirectory()) {
    return { ok: false, reason: 'tessdata 必须为目录' };
  }

  const entries = readdirSync(tessdataDir);
  const traineddataFiles = entries.filter((name) => name.endsWith('.traineddata'));
  if (traineddataFiles.length === 0) {
    return { ok: false, reason: 'tessdata 目录下未找到任何合法 .traineddata 语言模型文件' };
  }

  return {
    ok: true,
    exePath,
    tessdataDir,
    languages: traineddataFiles.map((name) => name.replace(/\.traineddata$/, '')).sort(),
  };
}

/**
 * 递归安全复制目录。
 * 严格禁止符号链接、路径穿越与目录伪装。
 */
function safeCopyDir(src, dest, fsOps) {
  fsOps.mkdirSync(dest, { recursive: true });
  const entries = readdirSync(src, { withFileTypes: false });
  for (const name of entries) {
    if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
      throw new Error(`检测到非法路径穿越名称: ${name}`);
    }
    const srcPath = join(src, name);
    const destPath = join(dest, name);
    const lstat = fsOps.lstatSync(srcPath);

    if (lstat.isSymbolicLink()) {
      throw new Error(`禁止复制符号链接: ${name}`);
    }

    if (lstat.isDirectory()) {
      const lower = name.toLowerCase();
      if (lower.endsWith('.exe') || lower.endsWith('.traineddata') || lower.endsWith('.dll')) {
        throw new Error(`禁止目录伪装文件: ${name}`);
      }
      safeCopyDir(srcPath, destPath, fsOps);
    } else if (lstat.isFile()) {
      fsOps.copyFileSync(srcPath, destPath);
    } else {
      throw new Error(`不支持的文件类型: ${name}`);
    }
  }
}

/**
 * 暂存源 OCR 目录至目标随包目录。
 * 明确划分事务阶段：切换失败回滚旧目录，旧有效目录绝不被误删。
 */
export function stageWindowsOcr(sourceDir, targetDir, customFs = {}, options = {}) {
  const fsOps = {
    existsSync,
    mkdirSync,
    copyFileSync,
    renameSync,
    rmSync,
    lstatSync,
    ...customFs,
  };

  const sourceCheck = inspectOcrDir(sourceDir);
  if (!sourceCheck.ok) {
    throw new Error(`源 OCR 目录校验未通过: ${sourceCheck.reason}`);
  }

  const parentDir = dirname(targetDir);
  fsOps.mkdirSync(parentDir, { recursive: true });

  const nonce = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const tempDir = join(parentDir, `.staging-windows-ocr-${nonce}`);
  const backupDir = join(parentDir, `.backup-windows-ocr-${nonce}`);

  // 1. 复制至临时目录
  try {
    safeCopyDir(sourceDir, tempDir, fsOps);
  } catch (copyErr) {
    if (fsOps.existsSync(tempDir)) {
      try {
        fsOps.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // 忽略尽力清理临时目录失败
      }
    }
    throw copyErr;
  }

  // 2. 校验临时目录结构与生产完整性
  const tempCheck = inspectOcrDir(tempDir);
  if (!tempCheck.ok) {
    if (fsOps.existsSync(tempDir)) {
      try {
        fsOps.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // 忽略尽力清理临时目录失败
      }
    }
    throw new Error(`暂存校验失败: ${tempCheck.reason}`);
  }

  // 生产环境在暂存切换前严格校验内容完整性与清单一致性，防止复制后内容异常
  if (!options.allowUnverifiedMock && existsSync(join(sourceDir, 'manifest.json'))) {
    const prodCheck = verifyProductionRuntime(tempDir, options);
    if (!prodCheck.ok) {
      if (fsOps.existsSync(tempDir)) {
        try {
          fsOps.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // 忽略尽力清理临时目录失败
        }
      }
      throw new Error(`暂存运行时安全校验未通过: ${prodCheck.reason}`);
    }
  }

  // 3. 事务切换阶段
  const targetExisted = fsOps.existsSync(targetDir);
  if (targetExisted) {
    try {
      fsOps.renameSync(targetDir, backupDir);
    } catch (renameErr) {
      if (fsOps.existsSync(tempDir)) {
        try {
          fsOps.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // 忽略尽力清理临时目录失败
        }
      }
      throw new Error(`备份旧有目标目录失败: ${renameErr.message}`, { cause: renameErr });
    }
  }

  try {
    fsOps.renameSync(tempDir, targetDir);
  } catch (swapErr) {
    // 晋升失败：必须回滚旧目录
    if (targetExisted && fsOps.existsSync(backupDir)) {
      try {
        fsOps.renameSync(backupDir, targetDir);
      } catch (rollbackErr) {
        throw new Error(`切换失败 (${swapErr.message})，且恢复旧目录失败: ${rollbackErr.message}`, {
          cause: rollbackErr,
        });
      }
    }
    if (fsOps.existsSync(tempDir)) {
      try {
        fsOps.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // 忽略尽力清理临时目录失败
      }
    }
    throw swapErr;
  }

  // 4. 清理旧备份：若清理失败，绝不破坏已切换就绪的 targetDir
  if (targetExisted && fsOps.existsSync(backupDir)) {
    try {
      fsOps.rmSync(backupDir, { recursive: true, force: true });
    } catch (cleanErr) {
      console.warn(`[LexHalo] 警告：清理临时备份失败: ${cleanErr.message}`);
    }
  }

  const finalCheck = inspectOcrDir(targetDir);
  if (!finalCheck.ok) {
    throw new Error(`最终目标目录校验未通过: ${finalCheck.reason}`);
  }
  return finalCheck;
}

export function verifyCandidate(dirPath, options = {}) {
  if (!existsSync(dirPath)) {
    return { ok: false, reason: '目录不存在' };
  }
  // 如果显式允许受控未校验夹具（用于单测中的文件系统受控测试）
  if (options.allowUnverifiedMock) {
    return inspectOcrDir(dirPath);
  }

  // 生产环境优先并严格要求 verifyProductionRuntime
  const manifestPath = join(dirPath, 'manifest.json');
  if (existsSync(manifestPath)) {
    return verifyProductionRuntime(dirPath, options);
  }

  return {
    ok: false,
    reason: '缺少生产运行时清单 manifest.json (未通过生产安全校验)',
  };
}

export function runPrepare(options = {}) {
  const targetDir = options.targetDir || process.env.LEXHALO_OCR_TARGET_DIR || DEFAULT_TARGET_DIR;
  const rawCacheDir =
    options.localCacheDir || process.env.LEXHALO_OCR_LOCAL_CACHE_DIR || DEFAULT_LOCAL_CACHE_DIR;

  // 优先检查 .local/windows-ocr/runtime 子目录
  const runtimeSubDir = join(rawCacheDir, 'runtime');
  const localCacheDir =
    existsSync(runtimeSubDir) && statSync(runtimeSubDir).isDirectory()
      ? runtimeSubDir
      : rawCacheDir;

  console.log('[LexHalo] 开始检查 Windows 本机 OCR 离线资源...');

  const localCheck = verifyCandidate(localCacheDir, options);
  if (localCheck.ok) {
    console.log(`[LexHalo] 发现有效本地缓存资源: ${localCacheDir}`);
    console.log(`[LexHalo] 正在完整暂存至随包目录: ${targetDir}...`);
    try {
      const stagedCheck = stageWindowsOcr(localCacheDir, targetDir, options.fs, options);
      console.log(`[LexHalo] 已成功暂存至随包目录: ${targetDir}`);
      console.log(`[LexHalo] 包含语言模型: ${stagedCheck.languages.join(', ')}`);
      return { ok: true, source: 'staged-from-local', languages: stagedCheck.languages };
    } catch (err) {
      console.error(`[LexHalo] 暂存失败: ${err.message}`);
      return { ok: false, error: `暂存失败: ${err.message}` };
    }
  }

  const targetCheck = verifyCandidate(targetDir, options);
  if (targetCheck.ok) {
    console.log(`[LexHalo] 已在随包目录就绪: ${targetDir}`);
    console.log(`[LexHalo] 包含语言模型: ${targetCheck.languages.join(', ')}`);
    return { ok: true, source: 'target-ready', languages: targetCheck.languages };
  }

  console.error(
    `[LexHalo] 错误：Windows 本机 OCR 离线资源未就绪或未通过安全校验。\n` +
      `目标路径: ${targetDir}\n` +
      `本地缓存: ${localCacheDir}\n` +
      `失败原因: 目标路径(${targetCheck.reason})，本地缓存(${localCheck.reason})\n` +
      `说明：LexHalo 随包离线文字识别方案在开发与打包阶段执行本地离线验证，不进行静默网络下载。\n` +
      `如需在构建前准备官方源码与模型，请显式运行: node scripts/build-windows-ocr.mjs --prepare-only\n` +
      `如需在 Windows x64 下编译离线运行时，请运行: node scripts/build-windows-ocr.mjs`,
  );
  return { ok: false, error: '资源未就绪' };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const result = runPrepare();
  if (!result.ok) {
    process.exit(1);
  }
  process.exit(0);
}
