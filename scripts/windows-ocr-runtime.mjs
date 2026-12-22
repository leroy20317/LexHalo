import { existsSync, statSync, lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export const DEFAULT_ASSETS_PATH = resolve(__dirname, 'windows-ocr-assets.json');

/**
 * 允许的 Windows 操作系统基础系统级 DLL。
 * 严格限定为 Windows 操作系统内置系统库与 API-MS 虚拟包。
 * 静态编译 (/MT) 产物禁止导入 vcruntime140、msvcp140 等 VC++ 动态运行时依赖。
 * 第三方库 (Leptonica、zlib、libpng 等) 必须静态编入，不得作为动态库导入。
 */
export const ALLOWED_SYSTEM_DLL_REGEX =
  /^(kernel32|kernelbase|ntdll|advapi32|user32|gdi32|gdi32full|shell32|shlwapi|ole32|oleaut32|comctl32|comdlg32|ws2_32|wsock32|bcrypt|crypt32|rpcrt4|sechost|api-ms-win-.*|ext-ms-win-.*)\.dll$/i;

export const REQUIRED_LICENSES = [
  'licenses/LICENSE-tesseract.txt',
  'licenses/LICENSE-leptonica.txt',
  'licenses/LICENSE-zlib.txt',
  'licenses/LICENSE-libpng.txt',
  'licenses/LICENSE-tessdata.txt',
];

/**
 * 校验 PE 二进制文件结构、x64 (AMD64) 架构以及导入依赖。
 * 严格拒绝 32 位、ARM 架构、VC++ 动态 CRT 依赖及任何第三方动态库。
 * 支持标准导入表及延迟导入表 (Delay Import) 的全量白名单核验。
 * @param {string|Buffer} input - 文件路径或二进制 Buffer
 */
export function inspectPE(input) {
  let buf;
  if (typeof input === 'string') {
    if (!existsSync(input)) {
      return { ok: false, reason: `文件不存在: ${input}` };
    }
    try {
      buf = readFileSync(input);
    } catch (err) {
      return { ok: false, reason: `无法读取可执行文件: ${err.message}` };
    }
  } else if (Buffer.isBuffer(input)) {
    buf = input;
  } else {
    return { ok: false, reason: 'inspectPE 参数必须为文件路径或 Buffer' };
  }

  if (buf.length < 64) {
    return { ok: false, reason: '文件过小，不是有效的 PE 二进制文件 (小于 64 字节)' };
  }

  // 1. DOS 头检查 (MZ)
  if (buf.readUInt16LE(0) !== 0x5a4d) {
    return { ok: false, reason: '缺少 DOS 头部魔数 (MZ)' };
  }

  // 2. PE 头偏移 e_lfanew 边界校验
  const e_lfanew = buf.readUInt32LE(0x3c);
  if (e_lfanew < 64 || e_lfanew + 24 > buf.length) {
    return { ok: false, reason: 'PE 头部偏移超出文件范围' };
  }

  // 3. PE 签名 "PE\0\0"
  if (buf.subarray(e_lfanew, e_lfanew + 4).toString('ascii') !== 'PE\0\0') {
    return { ok: false, reason: '缺少有效的 PE 签名 (PE\\0\\0)' };
  }

  // 4. COFF 头检查机器架构
  const machine = buf.readUInt16LE(e_lfanew + 4);
  if (machine !== 0x8664) {
    if (machine === 0x014c) {
      return { ok: false, reason: '非 x64 架构 (检测到 32 位 i386 可执行文件)' };
    }
    if (machine === 0xaa64) {
      return { ok: false, reason: '非 x64 架构 (检测到 ARM64 可执行文件)' };
    }
    return {
      ok: false,
      reason: `非 Windows x64 (AMD64) 架构，Machine ID: 0x${machine.toString(16)}`,
    };
  }

  const numberOfSections = buf.readUInt16LE(e_lfanew + 6);
  const sizeOfOptionalHeader = buf.readUInt16LE(e_lfanew + 20);

  // 5. Optional Header 边界与魔数检查 (PE32+ 64位格式)
  const optOffset = e_lfanew + 24;
  if (optOffset + sizeOfOptionalHeader > buf.length) {
    return { ok: false, reason: 'Optional Header 截断' };
  }

  if (sizeOfOptionalHeader < 112) {
    return { ok: false, reason: 'Optional Header 过小，缺少必要数据目录' };
  }

  const optMagic = buf.readUInt16LE(optOffset);
  if (optMagic !== 0x020b) {
    return { ok: false, reason: `非 64 位 PE32+ 格式 (Magic: 0x${optMagic.toString(16)})` };
  }

  // 6. Section 节区表边界解析
  const secOffset = optOffset + sizeOfOptionalHeader;
  if (secOffset + numberOfSections * 40 > buf.length) {
    return { ok: false, reason: '节区表 (Section Table) 截断，超出文件范围' };
  }

  const sections = [];
  for (let i = 0; i < numberOfSections; i++) {
    const s = secOffset + i * 40;
    const name = buf
      .subarray(s, s + 8)
      .toString('utf-8')
      .replace(/\0.*$/, '');
    const virtualSize = buf.readUInt32LE(s + 8);
    const virtualAddress = buf.readUInt32LE(s + 12);
    const sizeOfRawData = buf.readUInt32LE(s + 16);
    const pointerToRawData = buf.readUInt32LE(s + 20);

    if (pointerToRawData + sizeOfRawData > buf.length) {
      return { ok: false, reason: `节区 ${name || i} 数据范围超出文件末尾` };
    }

    sections.push({ name, virtualSize, virtualAddress, sizeOfRawData, pointerToRawData });
  }

  function rvaToOffset(rva) {
    for (const sec of sections) {
      const sz = Math.max(sec.virtualSize, sec.sizeOfRawData);
      if (rva >= sec.virtualAddress && rva < sec.virtualAddress + sz) {
        const offset = sec.pointerToRawData + (rva - sec.virtualAddress);
        if (offset < buf.length) {
          return offset;
        }
      }
    }
    return null;
  }

  const importedDlls = [];

  // 7. 标准导入表 (Import Directory Table)
  const numberOfRvaAndSizes = buf.readUInt32LE(optOffset + 108);
  if (numberOfRvaAndSizes > 1) {
    const importRva = buf.readUInt32LE(optOffset + 120);
    const importSize = buf.readUInt32LE(optOffset + 124);

    if (importRva !== 0 && importSize !== 0) {
      let descOffset = rvaToOffset(importRva);
      if (descOffset === null) {
        return { ok: false, reason: `无法解析导入表 RVA: 0x${importRva.toString(16)}` };
      }

      let descriptorIndex = 0;
      while (descOffset + 20 <= buf.length && descriptorIndex * 20 < importSize) {
        const isNull = buf.subarray(descOffset, descOffset + 20).every((b) => b === 0);
        if (isNull) break;

        const nameRva = buf.readUInt32LE(descOffset + 12);
        if (nameRva === 0) {
          return { ok: false, reason: '导入表描述符中缺少有效的名称 RVA' };
        }

        const nameOffset = rvaToOffset(nameRva);
        if (nameOffset === null || nameOffset >= buf.length) {
          return { ok: false, reason: `无效的导入库名称 RVA: 0x${nameRva.toString(16)}` };
        }

        let end = nameOffset;
        while (end < buf.length && buf[end] !== 0) end++;
        if (end >= buf.length) {
          return { ok: false, reason: '导入库名称未找到空字符终止符' };
        }

        const dllName = buf.subarray(nameOffset, end).toString('ascii').trim().toLowerCase();
        if (dllName) {
          importedDlls.push(dllName);
        }
        descOffset += 20;
        descriptorIndex += 1;
      }
    }
  }

  // 8. 延迟导入表 (Delay Import Directory Table, 索引 13，偏移 216)
  if (numberOfRvaAndSizes > 13) {
    const delayRva = buf.readUInt32LE(optOffset + 216);
    const delaySize = buf.readUInt32LE(optOffset + 220);

    if (delayRva !== 0 && delaySize !== 0) {
      let descOffset = rvaToOffset(delayRva);
      if (descOffset === null) {
        return { ok: false, reason: `无法解析延迟导入表 RVA: 0x${delayRva.toString(16)}` };
      }

      while (descOffset + 32 <= buf.length) {
        const isNull = buf.subarray(descOffset, descOffset + 32).every((b) => b === 0);
        if (isNull) break;

        const szNameRva = buf.readUInt32LE(descOffset + 4);
        if (szNameRva === 0) {
          return { ok: false, reason: '延迟导入表描述符中缺少有效名称 RVA' };
        }

        const nameOffset = rvaToOffset(szNameRva);
        if (nameOffset === null || nameOffset >= buf.length) {
          return { ok: false, reason: `无效的延迟导入库名称 RVA: 0x${szNameRva.toString(16)}` };
        }

        let end = nameOffset;
        while (end < buf.length && buf[end] !== 0) end++;
        if (end >= buf.length) {
          return { ok: false, reason: '延迟导入库名称未找到空字符终止符' };
        }

        const dllName = buf.subarray(nameOffset, end).toString('ascii').trim().toLowerCase();
        if (dllName) {
          importedDlls.push(dllName);
        }
        descOffset += 32;
      }
    }
  }

  // 9. 校验所有导入 DLL 必须在系统库白名单内
  for (const dll of importedDlls) {
    if (!ALLOWED_SYSTEM_DLL_REGEX.test(dll)) {
      return {
        ok: false,
        reason: `检测到非系统 DLL 依赖: ${dll} (要求全静态 /MT 链接，禁止依赖第三方动态库或动态 VC++ 运行时)`,
        importedDlls,
      };
    }
  }

  return {
    ok: true,
    machine: 'AMD64',
    peType: 'PE32+',
    importedDlls,
  };
}

/**
 * 计算构建指纹 (Build Fingerprint)。
 * 综合资产清单、运行校验逻辑、构建规则及 MSVC 静态参数，确保构建缓存变更可被严格识别。
 */
export function computeBuildFingerprint(options = {}) {
  const hasher = createHash('sha256');

  const assetsFile = options.assetsFile || DEFAULT_ASSETS_PATH;
  if (options.assetsJson) {
    hasher.update(JSON.stringify(options.assetsJson || options.assets));
  } else if (Object.hasOwn(options, 'assetsFile') && existsSync(assetsFile)) {
    hasher.update(readFileSync(assetsFile));
  } else if (options.assets) {
    hasher.update(JSON.stringify(options.assets));
  } else if (existsSync(assetsFile)) {
    hasher.update(readFileSync(assetsFile));
  }

  // 固化工具链策略与编译目标参数
  const toolchainFlags = {
    target: 'x86_64-pc-windows-msvc',
    crt: 'MultiThreaded (/MT)',
    tesseract: '5.5.3-static',
    leptonica: '1.87.0-static',
    zlib: '1.3.2-static',
    libpng: '1.6.58-static',
    extra: options.extraFingerprint || '',
  };
  hasher.update(JSON.stringify(toolchainFlags));

  // 结合核心脚本代码内容
  for (const scriptName of [
    'windows-ocr-runtime.mjs',
    'build-windows-ocr.mjs',
    'prepare-windows-ocr.mjs',
  ]) {
    const scriptPath = resolve(__dirname, scriptName);
    if (existsSync(scriptPath)) {
      hasher.update(readFileSync(scriptPath));
    }
  }

  return hasher.digest('hex');
}

/**
 * 计算单个文件的 SHA-256 哈希值
 */
export function calculateFileHash(filePath) {
  const content = readFileSync(filePath);
  return createHash('sha256').update(content).digest('hex');
}

/**
 * 递归安全校验目录中所有条目（拒绝符号链接与特殊文件）
 */
function validateDirectoryRecursively(currentDir, relativePath = '') {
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
      const subCheck = validateDirectoryRecursively(fullPath, rel);
      if (!subCheck.ok) return subCheck;
    } else if (lstat.isFile() && lstat.size === 0) {
      return { ok: false, reason: `资源文件大小不得为 0: ${rel}` };
    }
  }

  return { ok: true };
}

/**
 * 为已构建就绪的运行时目录生成清单文件 manifest.json
 */
export function createRuntimeManifest(runtimeDir, options = {}) {
  const manifestPath = join(runtimeDir, 'manifest.json');
  const files = {};

  function scanDir(dir, relPrefix = '') {
    const entries = readdirSync(dir);
    for (const name of entries) {
      if (name === 'manifest.json') continue;
      const full = join(dir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = statSync(full);
      if (st.isDirectory()) {
        scanDir(full, rel);
      } else if (st.isFile()) {
        files[rel] = {
          sha256: calculateFileHash(full),
          size: st.size,
        };
      }
    }
  }

  scanDir(runtimeDir);

  const manifest = {
    schemaVersion: '1.0.0',
    fingerprint: options.fingerprint || computeBuildFingerprint(options),
    generatedAt: options.generatedAt || new Date().toISOString(),
    platform: 'x86_64-pc-windows-msvc',
    files,
  };

  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
  return manifest;
}

/**
 * 对生产 OCR 运行时目录执行严格的完整性、指纹、官方模型哈希、架构与依赖校验。
 * 必须包含合法格式的 manifest.json、通过构建指纹校验、每个文件均受清单登记且哈希/大小一致。
 * 语言模型必须与固定官方 assets 清单中的 SHA-256 核对一致，且必须包含全部必要组件许可证。
 */
export function verifyProductionRuntime(runtimeDir, options = {}) {
  if (!existsSync(runtimeDir)) {
    return { ok: false, reason: '运行时目录不存在' };
  }

  // 1. 根路径本身不得为符号链接
  try {
    const rootLstat = lstatSync(runtimeDir);
    if (rootLstat.isSymbolicLink()) {
      return { ok: false, reason: '运行时根路径本身不得为符号链接' };
    }
  } catch (err) {
    return { ok: false, reason: `无法读取运行时根路径状态: ${err.message}` };
  }

  let stat;
  try {
    stat = statSync(runtimeDir);
  } catch (err) {
    return { ok: false, reason: `无法获取目录状态: ${err.message}` };
  }
  if (!stat.isDirectory()) {
    return { ok: false, reason: '运行时路径不是有效目录' };
  }

  for (const licRel of REQUIRED_LICENSES) {
    const licPath = join(runtimeDir, licRel);
    if (!existsSync(licPath)) {
      return { ok: false, reason: `缺少随包第三方组件开源许可证: ${licRel}` };
    }
    try {
      if (statSync(licPath).size === 0) {
        return { ok: false, reason: `随包第三方组件开源许可证文件内容不得为空: ${licRel}` };
      }
    } catch (err) {
      return { ok: false, reason: `无法读取许可证文件状态: ${licRel} (${err.message})` };
    }
  }

  // 2. 递归拒绝内部符号链接与特殊文件
  const treeCheck = validateDirectoryRecursively(runtimeDir);
  if (!treeCheck.ok) {
    return treeCheck;
  }

  // 3. 读取并解析 manifest.json
  const manifestPath = join(runtimeDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    return { ok: false, reason: '缺少生产运行时清单文件 manifest.json' };
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  } catch (err) {
    return { ok: false, reason: `解析 manifest.json 失败: ${err.message}` };
  }

  if (
    !manifest ||
    typeof manifest !== 'object' ||
    !manifest.files ||
    typeof manifest.files !== 'object' ||
    Object.keys(manifest.files).length === 0
  ) {
    return { ok: false, reason: 'manifest.json 格式非法或 files 字典为空' };
  }

  // 4. 构建指纹校验
  if (options.ignoreFingerprint !== true) {
    const expectedFingerprint = options.expectedFingerprint || computeBuildFingerprint(options);
    if (manifest.fingerprint !== expectedFingerprint) {
      return {
        ok: false,
        reason: `构建指纹不匹配: 清单指纹 [${manifest.fingerprint || 'none'}] 与当前环境预期 [${expectedFingerprint}] 不一致，需重新构建`,
        manifestFingerprint: manifest.fingerprint,
        expectedFingerprint,
      };
    }
  }

  // 5. 核验清单内每一项条目格式及实际文件一致性
  const manifestFilesSet = new Set();
  for (const [relPath, info] of Object.entries(manifest.files)) {
    if (relPath.includes('..') || relPath.startsWith('/') || relPath.startsWith('\\')) {
      return { ok: false, reason: `清单中包含非法相对路径: ${relPath}` };
    }

    if (
      !info ||
      typeof info !== 'object' ||
      typeof info.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(info.sha256) ||
      !Number.isSafeInteger(info.size) ||
      info.size <= 0
    ) {
      return { ok: false, reason: `清单中文件条目缺少合法 SHA-256 或有效文件大小: ${relPath}` };
    }

    manifestFilesSet.add(relPath);

    const fullPath = join(runtimeDir, relPath);
    if (!existsSync(fullPath)) {
      return { ok: false, reason: `清单声明的文件缺失: ${relPath}` };
    }

    const st = statSync(fullPath);
    if (st.size !== info.size) {
      return {
        ok: false,
        reason: `文件大小与清单不符: ${relPath} (实际: ${st.size}, 预期: ${info.size})`,
      };
    }

    const actualHash = calculateFileHash(fullPath);
    if (actualHash.toLowerCase() !== info.sha256.toLowerCase()) {
      return {
        ok: false,
        reason: `文件 SHA-256 校验失败 (被篡改或损坏): ${relPath} (实际: ${actualHash}, 预期: ${info.sha256})`,
      };
    }
  }

  // 6. 枚举磁盘上所有实际文件，必须全部在 manifest.files 中登记，禁止未登记文件混入
  function scanDiskFiles(dir, relPrefix = '') {
    const entries = readdirSync(dir);
    for (const name of entries) {
      if (name === 'manifest.json') continue;
      const full = join(dir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = statSync(full);
      if (st.isDirectory()) {
        const sub = scanDiskFiles(full, rel);
        if (!sub.ok) return sub;
      } else if (st.isFile()) {
        if (!manifestFilesSet.has(rel)) {
          return { ok: false, reason: `检测到未在清单中登记的文件: ${rel}` };
        }
        const lower = name.toLowerCase();
        if (lower.endsWith('.dll')) {
          return { ok: false, reason: `全静态 /MT 构建产物中不得包含任何动态链接库: ${rel}` };
        }
        if (lower.endsWith('.exe') && rel !== 'tesseract.exe') {
          return { ok: false, reason: `检测到未经授权的可执行文件: ${rel}` };
        }
      }
    }
    return { ok: true };
  }

  const diskScan = scanDiskFiles(runtimeDir);
  if (!diskScan.ok) return diskScan;

  // 7. tesseract.exe 必须存在并执行 PE 架构与依赖严格校验
  const exePath = join(runtimeDir, 'tesseract.exe');
  if (!existsSync(exePath)) {
    return { ok: false, reason: '缺少 tesseract.exe 主程序' };
  }

  const peCheck = inspectPE(exePath);
  if (!peCheck.ok) {
    return { ok: false, reason: `tesseract.exe PE 校验失败: ${peCheck.reason}` };
  }

  // 8. 语言模型目录及与固定官方 assets 清单的哈希比对
  const tessdataDir = join(runtimeDir, 'tessdata');
  if (!existsSync(tessdataDir) || !statSync(tessdataDir).isDirectory()) {
    return { ok: false, reason: '缺少 tessdata 语言模型目录' };
  }

  const traineddataEntries = readdirSync(tessdataDir).filter((n) => n.endsWith('.traineddata'));
  if (traineddataEntries.length === 0) {
    return { ok: false, reason: 'tessdata 目录下未包含任何 .traineddata 语言模型' };
  }

  const languages = traineddataEntries.map((n) => n.replace(/\.traineddata$/, '')).sort();

  // 读取 assets 官方清单进行强一致性校验
  let assets = options.assets || options.assetsJson;
  if (!assets) {
    const assetsFile = options.assetsFile || DEFAULT_ASSETS_PATH;
    if (existsSync(assetsFile)) {
      try {
        assets = JSON.parse(readFileSync(assetsFile, 'utf-8'));
      } catch {
        return { ok: false, reason: '固定资源清单无法解析' };
      }
    }
  }

  const requiredLangs = options.requiredLanguages || ['eng', 'chi_sim'];
  for (const reqLang of requiredLangs) {
    if (!languages.includes(reqLang)) {
      return { ok: false, reason: `缺少必须包含的语言模型: ${reqLang}.traineddata` };
    }

    // 强制与固定官方 assets 声明的哈希核对，防止模型被改写后通过重新生成 manifest 绕过
    const expectedModelHash = assets?.models?.languages?.[reqLang]?.sha256;
    if (typeof expectedModelHash !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedModelHash)) {
      return { ok: false, reason: `语言模型 ${reqLang} 缺少有效的固定 SHA-256` };
    }
    const modelFile = join(tessdataDir, `${reqLang}.traineddata`);
    const actualModelHash = calculateFileHash(modelFile);
    if (actualModelHash.toLowerCase() !== expectedModelHash.toLowerCase()) {
      return {
        ok: false,
        reason: `语言模型 ${reqLang}.traineddata 与官方清单固定哈希不符 (实际: ${actualModelHash}, 官方: ${expectedModelHash})`,
      };
    }
  }

  // 拒绝未在 assets 清单中声明的未知模型
  if (assets?.models?.languages) {
    for (const lang of languages) {
      if (!assets.models.languages[lang]) {
        return { ok: false, reason: `检测到未经清单许可的语言模型: ${lang}.traineddata` };
      }
    }
  }

  // 9. 强制检查所有必须随包的第三方组件开源许可证
  for (const licRel of REQUIRED_LICENSES) {
    const licPath = join(runtimeDir, licRel);
    if (!existsSync(licPath)) {
      return { ok: false, reason: `缺少随包第三方组件开源许可证: ${licRel}` };
    }
    const licStat = statSync(licPath);
    if (licStat.size === 0) {
      return { ok: false, reason: `随包第三方组件开源许可证文件内容不得为空: ${licRel}` };
    }
    if (!manifestFilesSet.has(licRel)) {
      return { ok: false, reason: `随包许可证文件未在 manifest.json 中登记: ${licRel}` };
    }
  }

  return {
    ok: true,
    languages,
    manifest,
    exePath,
    peInfo: peCheck,
  };
}
