#!/usr/bin/env node
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  copyFileSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

import {
  DEFAULT_ASSETS_PATH,
  computeBuildFingerprint,
  createRuntimeManifest,
  verifyProductionRuntime,
} from './windows-ocr-runtime.mjs';
import { stageWindowsOcr } from './prepare-windows-ocr.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, '..');

export const DEFAULT_BASE_CACHE_DIR = resolve(ROOT, '.local/windows-ocr');
export const DEFAULT_STAGE_TARGET_DIR = resolve(ROOT, 'src-tauri/binaries/windows-ocr');

/**
 * 校验指定文件的 SHA-256 哈希值
 */
export function verifyDownloadedAsset(filePath, expectedSha256) {
  if (!existsSync(filePath)) {
    return { ok: false, reason: `文件不存在: ${filePath}` };
  }
  if (
    !expectedSha256 ||
    typeof expectedSha256 !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(expectedSha256)
  ) {
    return { ok: false, reason: '未提供合法的 64 位 SHA-256 预期校验值' };
  }
  const content = readFileSync(filePath);
  const actualHash = createHash('sha256').update(content).digest('hex');
  if (actualHash.toLowerCase() !== expectedSha256.toLowerCase()) {
    return {
      ok: false,
      reason: `哈希校验不符: 实际 ${actualHash}，预期 ${expectedSha256}`,
      actualHash,
      expectedSha256,
    };
  }
  return { ok: true, hash: actualHash };
}

/**
 * 下载远端官方资源至 .part 临时文件，核验 SHA-256 后原子晋升。
 * 设定超时限制与体积约束，核验失败或网络中断时立即清除 .part 临时文件。
 */
export async function downloadFile(url, targetPath, expectedSha256, options = {}) {
  const fetchFn = options.fetch || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('未提供可用的 fetch 网络请求函数');
  }

  if (
    !expectedSha256 ||
    typeof expectedSha256 !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(expectedSha256)
  ) {
    throw new Error(`缺少固定的 64 位 SHA-256 校验值，拒绝下载未固定资产: ${url}`);
  }

  const parentDir = dirname(targetPath);
  mkdirSync(parentDir, { recursive: true });

  const partPath = `${targetPath}.part-${Date.now()}-${process.pid}`;
  const timeoutMs = options.timeout || 60000;
  const maxBytes = options.maxBytes || 150 * 1024 * 1024; // 单文件上限 150MB

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchFn(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'LexHalo-OCR-Build/1.0' },
      ...options.fetchOptions,
    });
    if (!res.ok) {
      throw new Error(`下载失败 HTTP ${res.status}: ${res.statusText} (${url})`);
    }

    const declaredSize = Number(res.headers?.get('content-length'));
    if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
      throw new Error(`下载文件超过体积上限: ${maxBytes}`);
    }
    const chunks = [];
    let size = 0;
    const reader = res.body?.getReader();
    if (reader) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > maxBytes) throw new Error(`下载文件超过体积上限: ${maxBytes}`);
          chunks.push(Buffer.from(value));
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    } else {
      const value = Buffer.from(await res.arrayBuffer());
      size = value.length;
      if (size > maxBytes) throw new Error(`下载文件超过体积上限: ${maxBytes}`);
      chunks.push(value);
    }
    const buffer = Buffer.concat(chunks, size);
    writeFileSync(partPath, buffer);

    const hashCheck = verifyDownloadedAsset(partPath, expectedSha256);
    if (!hashCheck.ok) {
      if (existsSync(partPath)) {
        try {
          rmSync(partPath, { force: true });
        } catch {
          // 清理失败不覆盖哈希校验错误。
        }
      }
      throw new Error(`下载内容 SHA-256 校验未通过 (${hashCheck.reason})，拒绝使用: ${url}`);
    }

    renameSync(partPath, targetPath);
    return { ok: true, path: targetPath, hash: hashCheck.hash };
  } catch (err) {
    if (existsSync(partPath)) {
      try {
        rmSync(partPath, { force: true });
      } catch {
        // 清理失败不覆盖下载错误。
      }
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 准备并下载所有固定的官方公共源码包与语言模型资源。
 * 强制重验已有缓存哈希；清单中存在未核实项或下载/校验失败时返回 ok: false。
 */
export async function prepareDownloads(options = {}) {
  const assetsFile = options.assetsFile || DEFAULT_ASSETS_PATH;
  if (!existsSync(assetsFile)) {
    throw new Error(`资产清单不存在: ${assetsFile}`);
  }

  const assets = JSON.parse(readFileSync(assetsFile, 'utf-8'));
  const cacheBase = options.cacheBaseDir || DEFAULT_BASE_CACHE_DIR;
  const downloadsDir = join(cacheBase, 'downloads');
  mkdirSync(downloadsDir, { recursive: true });

  const results = {
    ok: true,
    packages: {},
    models: {},
    licenses: {},
    unverified: [],
    errors: [],
  };

  console.log(`[LexHalo] 检查官方构建资产 (下载目录: ${downloadsDir})...`);

  // 1. 处理第三方 C/C++ 库源码归档
  for (const [pkgName, pkgInfo] of Object.entries(assets.packages || {})) {
    const archiveName = pkgInfo.archive || `${pkgName}-${pkgInfo.version}.tar.gz`;
    const targetPath = join(downloadsDir, archiveName);

    if (!pkgInfo.sha256 || !/^[0-9a-f]{64}$/i.test(pkgInfo.sha256)) {
      results.unverified.push({ name: pkgName, url: pkgInfo.url });
      results.ok = false;
      continue;
    }

    if (existsSync(targetPath)) {
      const verify = verifyDownloadedAsset(targetPath, pkgInfo.sha256);
      if (verify.ok) {
        console.log(`[LexHalo] 已存在有效源码归档: ${archiveName}`);
        results.packages[pkgName] = { path: targetPath, cached: true, hash: verify.hash };
        continue;
      }
      console.log(`[LexHalo] 本地已有文件哈希失效，准备重新下载: ${archiveName}`);
      rmSync(targetPath, { force: true });
    }

    if (options.download !== false) {
      try {
        console.log(`[LexHalo] 正在下载官方源码: ${pkgName} (${pkgInfo.url})...`);
        const dl = await downloadFile(pkgInfo.url, targetPath, pkgInfo.sha256, options);
        results.packages[pkgName] = { path: targetPath, cached: false, hash: dl.hash };
      } catch (err) {
        results.errors.push({ name: pkgName, error: err.message });
        results.ok = false;
      }
    } else {
      results.packages[pkgName] = { path: targetPath, missing: true };
      results.ok = false;
    }
  }

  // 2. 处理 Tesseract LSTM 语言模型
  for (const [lang, modelInfo] of Object.entries(assets.models?.languages || {})) {
    const targetPath = join(downloadsDir, modelInfo.filename);

    if (
      !modelInfo.sha256 ||
      modelInfo.verified !== true ||
      !/^[0-9a-f]{64}$/i.test(modelInfo.sha256)
    ) {
      results.unverified.push({ name: `model:${lang}`, url: modelInfo.url, note: modelInfo.note });
      results.ok = false;
      continue;
    }

    if (existsSync(targetPath)) {
      const verify = verifyDownloadedAsset(targetPath, modelInfo.sha256);
      if (verify.ok) {
        console.log(`[LexHalo] 已存在有效语言模型: ${modelInfo.filename}`);
        results.models[lang] = { path: targetPath, cached: true, hash: verify.hash };
        continue;
      }
      console.log(`[LexHalo] 本地模型文件哈希失效，准备重新下载: ${modelInfo.filename}`);
      rmSync(targetPath, { force: true });
    }

    if (options.download !== false) {
      try {
        console.log(`[LexHalo] 正在下载官方模型: ${lang} (${modelInfo.url})...`);
        const dl = await downloadFile(modelInfo.url, targetPath, modelInfo.sha256, options);
        results.models[lang] = { path: targetPath, cached: false, hash: dl.hash };
      } catch (err) {
        results.errors.push({ name: `model:${lang}`, error: err.message });
        results.ok = false;
      }
    } else {
      results.models[lang] = { path: targetPath, missing: true };
      results.ok = false;
    }
  }

  // 3. 处理模型仓库许可证
  if (assets.models?.license) {
    const licTarget = join(
      downloadsDir,
      assets.models.license.licenseTarget || 'LICENSE-tessdata.txt',
    );
    const expectedLicHash = assets.models.license.sha256;

    if (!expectedLicHash || !/^[0-9a-f]{64}$/i.test(expectedLicHash)) {
      results.unverified.push({ name: 'license:tessdata', url: assets.models.license.url });
      results.ok = false;
    } else if (existsSync(licTarget)) {
      const verify = verifyDownloadedAsset(licTarget, expectedLicHash);
      if (verify.ok) {
        results.licenses.tessdata = { path: licTarget, cached: true, hash: verify.hash };
      } else {
        rmSync(licTarget, { force: true });
        if (options.download !== false && assets.models.license.url) {
          try {
            const dl = await downloadFile(
              assets.models.license.url,
              licTarget,
              expectedLicHash,
              options,
            );
            results.licenses.tessdata = { path: licTarget, cached: false, hash: dl.hash };
          } catch (err) {
            results.errors.push({ name: 'license:tessdata', error: err.message });
            results.ok = false;
          }
        } else {
          results.licenses.tessdata = { path: licTarget, missing: true };
          results.ok = false;
        }
      }
    } else if (options.download !== false && assets.models.license.url) {
      try {
        const dl = await downloadFile(
          assets.models.license.url,
          licTarget,
          expectedLicHash,
          options,
        );
        results.licenses.tessdata = { path: licTarget, cached: false, hash: dl.hash };
      } catch (err) {
        results.errors.push({ name: 'license:tessdata', error: err.message });
        results.ok = false;
      }
    } else {
      results.licenses.tessdata = { path: licTarget, missing: true };
      results.ok = false;
    }
  }

  if (results.unverified.length > 0 || results.errors.length > 0) {
    results.ok = false;
  }

  return results;
}

/**
 * 默认命令执行器，封装 spawnSync 并严格校验退出状态
 */
function defaultExecCommand(command, args, options = {}) {
  const res = spawnSync(command, args, {
    stdio: 'inherit',
    encoding: 'utf-8',
    timeout: options.timeout || 600000,
    ...options,
  });

  if (res.error) {
    throw new Error(`执行命令失败 (${command} ${args.join(' ')}): ${res.error.message}`, {
      cause: res.error,
    });
  }

  if (res.status !== 0) {
    throw new Error(`命令退出码非零 (${res.status}): ${command} ${args.join(' ')}`);
  }

  return res;
}

/**
 * 查找指定目录下匹配候选名称的静态库文件
 */
function findStaticLibrary(libDir, candidates) {
  if (!existsSync(libDir)) return null;
  for (const name of candidates) {
    const full = join(libDir, name);
    if (existsSync(full)) {
      return full;
    }
  }
  // 遍历匹配
  const files = readdirSync(libDir);
  for (const candidate of candidates) {
    const found = files.find((f) => f.toLowerCase() === candidate.toLowerCase());
    if (found) return join(libDir, found);
  }
  return null;
}

/**
 * 递归查找包含指定配置文件的目录
 */
function findConfigDir(baseDir, configFilename) {
  if (!existsSync(baseDir)) return null;
  const entries = readdirSync(baseDir);
  if (entries.includes(configFilename)) {
    return baseDir;
  }
  for (const entry of entries) {
    const full = join(baseDir, entry);
    if (statSync(full).isDirectory()) {
      const found = findConfigDir(full, configFilename);
      if (found) return found;
    }
  }
  return null;
}

/**
 * 解包源码归档，校验归档哈希后在目标目录创建哈希标记，避免重复解包或误复用
 */
function unpackSourceArchive(archivePath, targetDir, expectedSha256, execRunner) {
  const markerFile = join(targetDir, `.unpacked-${expectedSha256}`);
  if (existsSync(targetDir) && existsSync(markerFile)) {
    return;
  }

  mkdirSync(targetDir, { recursive: true });
  execRunner('cmake', ['-E', 'tar', 'xzf', archivePath], { cwd: dirname(targetDir) });

  if (!existsSync(targetDir)) {
    throw new Error(`解包源码失败，目标目录未生成: ${targetDir}`);
  }
  writeFileSync(
    markerFile,
    `sha256=${expectedSha256}\nunpackedAt=${new Date().toISOString()}\n`,
    'utf-8',
  );
}

/**
 * 执行 Windows MSVC x64 离线 OCR 引擎及系统库全静态构建。
 * 限制仅允许在 Windows x64 平台下执行真实 CMake / MSVC 编译。
 * 构建流程严格按顺序执行 zlib -> libpng -> leptonica -> tesseract，
 * 并使用独立临时目录组装运行时、核验清单与 PE 依赖后原子晋升。
 */
export async function buildWindowsOcr(options = {}) {
  const isWindows = options.platform ? options.platform === 'win32' : process.platform === 'win32';
  const arch = options.arch || process.arch;

  if (!isWindows) {
    throw new Error(
      `Windows 本机 OCR 完整编译仅支持在 Windows x64 环境下执行。\n` +
        `当前宿主系统为: ${process.platform} (${arch})。\n` +
        `如需下载并核验公共源码与模型，请指定参数: --prepare-only\n` +
        `如需获取当前构建指纹，请指定参数: --fingerprint`,
    );
  }

  if (arch !== 'x64') {
    throw new Error(`目标构建架构必须为 x64 (当前架构: ${arch})`);
  }

  const execRunner = options.execCommand || defaultExecCommand;
  const assetsFile = options.assetsFile || DEFAULT_ASSETS_PATH;
  const assets = JSON.parse(readFileSync(assetsFile, 'utf-8'));

  const cacheBase = options.cacheBaseDir || DEFAULT_BASE_CACHE_DIR;
  const downloadsDir = join(cacheBase, 'downloads');
  const sourcesDir = join(cacheBase, 'sources');
  const buildDir = join(cacheBase, 'build');
  const installDir = join(cacheBase, 'install');
  const finalRuntimeDir = join(cacheBase, 'runtime');
  const validationOptions = { assets, assetsFile };

  const cachedRuntimeCheck = verifyProductionRuntime(finalRuntimeDir, validationOptions);
  if (cachedRuntimeCheck.ok) {
    const stageTarget = options.stageTargetDir || DEFAULT_STAGE_TARGET_DIR;
    stageWindowsOcr(finalRuntimeDir, stageTarget, {}, validationOptions);
    console.log(`[LexHalo] 复用已核验的 Windows OCR 运行时缓存: ${stageTarget}`);
    return { ok: true, runtimeDir: finalRuntimeDir, stageTarget };
  }

  mkdirSync(downloadsDir, { recursive: true });
  mkdirSync(sourcesDir, { recursive: true });
  mkdirSync(buildDir, { recursive: true });
  mkdirSync(installDir, { recursive: true });

  console.log('[LexHalo] 开始 Windows x64 MSVC 全静态 OCR 构建流程...');

  // 1. 确保所有依赖已下载且校验通过
  const prep = await prepareDownloads({
    ...options,
    cacheBaseDir: cacheBase,
  });

  if (!prep.ok) {
    const errorDetails = prep.errors.map((e) => `${e.name}: ${e.error}`).join('; ');
    const unverifiedNames = prep.unverified.map((u) => u.name).join(', ');
    throw new Error(
      `构建前置资源检查未通过: ${[errorDetails, unverifiedNames].filter(Boolean).join(' | ')}`,
    );
  }

  // 2. 解包官方源码包并核对标记
  console.log('[LexHalo] 解包官方源码包至 sources 目录...');
  for (const pkgInfo of Object.values(assets.packages)) {
    const archivePath = join(downloadsDir, pkgInfo.archive);
    const targetSourceDir = join(sourcesDir, pkgInfo.sourceDirName);
    unpackSourceArchive(archivePath, targetSourceDir, pkgInfo.sha256, execRunner);
  }

  const commonCmakeFlags = [
    '-A',
    'x64',
    '-DCMAKE_POLICY_DEFAULT_CMP0091=NEW',
    '-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded',
    '-DCMAKE_BUILD_TYPE=Release',
    `-DCMAKE_INSTALL_PREFIX=${installDir}`,
  ];

  // 3. 构建 zlib 1.3.2 静态库
  console.log('[LexHalo] [1/4] 配置并构建 zlib 静态库...');
  const zlibSrc = join(sourcesDir, assets.packages.zlib.sourceDirName);
  const zlibBuild = join(buildDir, 'zlib');
  execRunner('cmake', [
    '-S',
    zlibSrc,
    '-B',
    zlibBuild,
    ...commonCmakeFlags,
    '-DZLIB_BUILD_SHARED=OFF',
    '-DZLIB_BUILD_STATIC=ON',
    '-DZLIB_BUILD_TESTING=OFF',
  ]);
  execRunner('cmake', ['--build', zlibBuild, '--config', 'Release']);
  execRunner('cmake', ['--install', zlibBuild, '--config', 'Release']);

  const zlibLib = findStaticLibrary(join(installDir, 'lib'), [
    'zs.lib',
    'zlibstatic.lib',
    'zlib.lib',
    'z.lib',
  ]);
  if (!zlibLib) {
    throw new Error(`未在 ${installDir}/lib 中找到 zlib 静态库`);
  }

  // 4. 构建 libpng 1.6.58 静态库
  console.log('[LexHalo] [2/4] 配置并构建 libpng 静态库...');
  const pngSrc = join(sourcesDir, assets.packages.libpng.sourceDirName);
  const pngBuild = join(buildDir, 'libpng');
  execRunner('cmake', [
    '-S',
    pngSrc,
    '-B',
    pngBuild,
    ...commonCmakeFlags,
    '-DPNG_SHARED=OFF',
    '-DPNG_STATIC=ON',
    '-DPNG_TESTS=OFF',
    '-DPNG_TOOLS=OFF',
    `-DZLIB_ROOT=${installDir}`,
    `-DZLIB_INCLUDE_DIR=${join(installDir, 'include')}`,
    `-DZLIB_LIBRARY=${zlibLib}`,
  ]);
  execRunner('cmake', ['--build', pngBuild, '--config', 'Release']);
  execRunner('cmake', ['--install', pngBuild, '--config', 'Release']);

  const pngLib = findStaticLibrary(join(installDir, 'lib'), [
    'libpng16_static.lib',
    'libpng16.lib',
    'libpng.lib',
    'png.lib',
  ]);
  if (!pngLib) {
    throw new Error(`未在 ${installDir}/lib 中找到 libpng 静态库`);
  }

  // 5. 构建 Leptonica 1.87.0 静态库
  console.log('[LexHalo] [3/4] 配置并构建 Leptonica 静态库...');
  const lepSrc = join(sourcesDir, assets.packages.leptonica.sourceDirName);
  const lepBuild = join(buildDir, 'leptonica');
  execRunner('cmake', [
    '-S',
    lepSrc,
    '-B',
    lepBuild,
    ...commonCmakeFlags,
    '-DBUILD_SHARED_LIBS=OFF',
    '-DSW_BUILD=OFF',
    '-DBUILD_PROG=OFF',
    '-DENABLE_ZLIB=ON',
    '-DENABLE_PNG=ON',
    '-DENABLE_GIF=OFF',
    '-DENABLE_JPEG=OFF',
    '-DENABLE_TIFF=OFF',
    '-DENABLE_WEBP=OFF',
    '-DENABLE_OPENJPEG=OFF',
    `-DCMAKE_PREFIX_PATH=${installDir}`,
    `-DZLIB_ROOT=${installDir}`,
    `-DZLIB_LIBRARY=${zlibLib}`,
    `-DPNG_LIBRARY=${pngLib}`,
    `-DPNG_PNG_INCLUDE_DIR=${join(installDir, 'include')}`,
  ]);
  execRunner('cmake', ['--build', lepBuild, '--config', 'Release']);
  execRunner('cmake', ['--install', lepBuild, '--config', 'Release']);

  const leptonicaConfigDir = findConfigDir(installDir, 'LeptonicaConfig.cmake');
  if (!leptonicaConfigDir) {
    throw new Error(`未在 ${installDir} 下找到 LeptonicaConfig.cmake 配置文件`);
  }

  // 6. 构建 Tesseract 5.5.3 静态可执行程序
  console.log('[LexHalo] [4/4] 配置并构建 Tesseract 静态主程序...');
  const tessSrc = join(sourcesDir, assets.packages.tesseract.sourceDirName);
  const tessBuild = join(buildDir, 'tesseract');
  execRunner('cmake', [
    '-S',
    tessSrc,
    '-B',
    tessBuild,
    ...commonCmakeFlags,
    '-DBUILD_SHARED_LIBS=OFF',
    '-DSTATIC_BUILD=ON',
    '-DOPENMP_BUILD=OFF',
    '-DGRAPHICS_DISABLED=ON',
    '-DDISABLED_LEGACY_ENGINE=ON',
    '-DBUILD_TRAINING_TOOLS=OFF',
    '-DBUILD_TESTS=OFF',
    '-DDISABLE_TIFF=ON',
    '-DDISABLE_ARCHIVE=ON',
    '-DDISABLE_CURL=ON',
    '-DENABLE_NATIVE=OFF',
    `-DCMAKE_PREFIX_PATH=${installDir}`,
    `-DLeptonica_DIR=${leptonicaConfigDir}`,
  ]);
  execRunner('cmake', ['--build', tessBuild, '--config', 'Release']);
  execRunner('cmake', ['--install', tessBuild, '--config', 'Release']);

  // 7. 使用独立临时目录组装运行时并执行完整核验
  const nonce = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const tempRuntime = join(cacheBase, `.runtime-staging-${nonce}`);
  mkdirSync(tempRuntime, { recursive: true });
  mkdirSync(join(tempRuntime, 'tessdata'), { recursive: true });
  mkdirSync(join(tempRuntime, 'licenses'), { recursive: true });

  try {
    const installedExe = join(installDir, 'bin', 'tesseract.exe');
    if (!existsSync(installedExe)) {
      throw new Error(`构建未生成预期的可执行文件: ${installedExe}`);
    }
    copyFileSync(installedExe, join(tempRuntime, 'tesseract.exe'));

    // 复制语言模型
    copyFileSync(
      join(downloadsDir, 'eng.traineddata'),
      join(tempRuntime, 'tessdata', 'eng.traineddata'),
    );
    copyFileSync(
      join(downloadsDir, 'chi_sim.traineddata'),
      join(tempRuntime, 'tessdata', 'chi_sim.traineddata'),
    );

    // 复制各组件开源许可证
    copyFileSync(
      join(
        sourcesDir,
        assets.packages.tesseract.sourceDirName,
        assets.packages.tesseract.licenseSource,
      ),
      join(tempRuntime, 'licenses', assets.packages.tesseract.licenseTarget),
    );
    copyFileSync(
      join(
        sourcesDir,
        assets.packages.leptonica.sourceDirName,
        assets.packages.leptonica.licenseSource,
      ),
      join(tempRuntime, 'licenses', assets.packages.leptonica.licenseTarget),
    );
    copyFileSync(
      join(sourcesDir, assets.packages.zlib.sourceDirName, assets.packages.zlib.licenseSource),
      join(tempRuntime, 'licenses', assets.packages.zlib.licenseTarget),
    );
    copyFileSync(
      join(sourcesDir, assets.packages.libpng.sourceDirName, assets.packages.libpng.licenseSource),
      join(tempRuntime, 'licenses', assets.packages.libpng.licenseTarget),
    );
    copyFileSync(
      join(downloadsDir, assets.models.license.licenseTarget),
      join(tempRuntime, 'licenses', assets.models.license.licenseTarget),
    );

    // 生成 manifest 并进行完整生产核验
    createRuntimeManifest(tempRuntime, validationOptions);
    const verify = verifyProductionRuntime(tempRuntime, validationOptions);
    if (!verify.ok) {
      throw new Error(`暂存运行时目录核验失败: ${verify.reason}`);
    }

    // 8. 原子晋升至 cache/runtime
    stageWindowsOcr(tempRuntime, finalRuntimeDir, {}, validationOptions);

    // 9. 原子晋升至随包目录
    const stageTarget = options.stageTargetDir || DEFAULT_STAGE_TARGET_DIR;
    stageWindowsOcr(finalRuntimeDir, stageTarget, {}, validationOptions);

    console.log(`[LexHalo] Windows 本机 OCR 构建及暂存已成功完成: ${stageTarget}`);
    return { ok: true, runtimeDir: finalRuntimeDir, stageTarget };
  } finally {
    if (existsSync(tempRuntime)) {
      try {
        rmSync(tempRuntime, { recursive: true, force: true });
      } catch (error) {
        console.warn(`[LexHalo] 临时运行时目录清理失败: ${error.message}`);
      }
    }
  }
}

/**
 * 命令行入口
 */
export async function runBuildCli(argv = process.argv.slice(2), options = {}) {
  if (argv.includes('--fingerprint')) {
    const fp = computeBuildFingerprint(options);
    console.log(fp);
    return { ok: true, fingerprint: fp };
  }

  if (argv.includes('--prepare-only')) {
    console.log('[LexHalo] 模式: 下载并校验官方依赖资源 (--prepare-only)');
    try {
      const result = await prepareDownloads(options);
      if (!result.ok) {
        console.error(
          `[LexHalo] 错误：部分官方资源未就绪或未通过校验 (待核实: ${result.unverified.length}, 错误: ${result.errors.length})`,
        );
        return { ok: false, error: '资源校验未通过', result };
      }
      console.log('[LexHalo] 官方依赖资源与模型校验全部通过。');
      return { ok: true, result };
    } catch (err) {
      console.error(`[LexHalo] 下载准备失败: ${err.message}`);
      return { ok: false, error: err.message };
    }
  }

  try {
    const res = await buildWindowsOcr(options);
    return res;
  } catch (err) {
    console.error(`[LexHalo] 构建失败: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runBuildCli().then((res) => {
    if (!res.ok) {
      process.exit(1);
    }
    process.exit(0);
  });
}
