import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRuntimeManifest } from '../scripts/windows-ocr-runtime.mjs';

/**
 * 测试专用的标准 Windows x64 PE32+ 二进制 Buffer 构造工具。
 * 仅供测试夹具使用，不在生产代码中导出。
 */
export function createMockPEBuffer(options = {}) {
  const machine = options.machine ?? 0x8664;
  const optMagic = options.optMagic ?? 0x020b;
  const dlls = options.importedDlls ?? ['KERNEL32.dll'];
  const delayDlls = options.delayImportedDlls ?? [];

  const buf = Buffer.alloc(8192);
  buf.write('MZ', 0);
  buf.writeUInt32LE(0x80, 0x3c); // e_lfanew
  const pe = 0x80;
  buf.write('PE\0\0', pe);
  buf.writeUInt16LE(machine, pe + 4);
  buf.writeUInt16LE(1, pe + 6); // 1 section
  buf.writeUInt16LE(0xf0, pe + 20); // opt header size
  const opt = pe + 24;
  buf.writeUInt16LE(optMagic, opt);
  buf.writeUInt32LE(16, opt + 108);

  const secOffset = opt + 0xf0;
  buf.write('.rdata\0\0', secOffset);
  buf.writeUInt32LE(0x2000, secOffset + 8); // VirtualSize
  buf.writeUInt32LE(0x1000, secOffset + 12); // VirtualAddress
  buf.writeUInt32LE(0x1000, secOffset + 16); // SizeOfRawData
  buf.writeUInt32LE(0x200, secOffset + 20); // PointerToRawData

  let currentRawOffset = 0x200;
  let currentRva = 0x1000;

  // 1. 标准导入表
  if (dlls && dlls.length > 0) {
    const importRva = currentRva;
    buf.writeUInt32LE(importRva, opt + 120);
    const descSize = (dlls.length + 1) * 20;
    buf.writeUInt32LE(descSize, opt + 124);

    let strRaw = currentRawOffset + descSize;
    let strRva = currentRva + descSize;

    for (let i = 0; i < dlls.length; i++) {
      const desc = currentRawOffset + i * 20;
      buf.writeUInt32LE(strRva, desc + 12); // Name RVA
      buf.write(dlls[i] + '\0', strRaw, 'ascii');
      strRva += dlls[i].length + 1;
      strRaw += dlls[i].length + 1;
    }

    currentRawOffset = strRaw;
    currentRva = strRva;
  }

  // 2. 延迟导入表 (Delay Import Directory, 位于 Optional Header 偏移 216)
  if (delayDlls && delayDlls.length > 0) {
    const delayRva = currentRva;
    buf.writeUInt32LE(delayRva, opt + 216);
    const descSize = (delayDlls.length + 1) * 32;
    buf.writeUInt32LE(descSize, opt + 220);

    let strRaw = currentRawOffset + descSize;
    let strRva = currentRva + descSize;

    for (let i = 0; i < delayDlls.length; i++) {
      const desc = currentRawOffset + i * 32;
      buf.writeUInt32LE(strRva, desc + 4); // szName RVA
      buf.write(delayDlls[i] + '\0', strRaw, 'ascii');
      strRva += delayDlls[i].length + 1;
      strRaw += delayDlls[i].length + 1;
    }
  }

  return buf;
}

export const MOCK_MODEL_CONTENT_ENG = 'mock-model-content-for-eng-weights';
export const MOCK_MODEL_CONTENT_CHI_SIM = 'mock-model-content-for-chi_sim-weights';

export function getMockTestAssets() {
  const engHash = createHash('sha256').update(MOCK_MODEL_CONTENT_ENG).digest('hex');
  const chiSimHash = createHash('sha256').update(MOCK_MODEL_CONTENT_CHI_SIM).digest('hex');
  return {
    packages: {
      tesseract: {
        version: '5.5.3',
        archive: 'tesseract-5.5.3.tar.gz',
        sourceDirName: 'tesseract-5.5.3',
        licenseSource: 'LICENSE',
        licenseTarget: 'LICENSE-tesseract.txt',
        sha256: '9218e62793116d42a9f6d14cd9348518b27f382096eea3d0f2d1a24616bb5884',
      },
      leptonica: {
        version: '1.87.0',
        archive: 'leptonica-1.87.0.tar.gz',
        sourceDirName: 'leptonica-1.87.0',
        licenseSource: 'leptonica-license.txt',
        licenseTarget: 'LICENSE-leptonica.txt',
        sha256: 'c73363397f96eb1295602bf44d708a994ad42046c791bf03ea0505d829bdb6a7',
      },
      zlib: {
        version: '1.3.2',
        archive: 'zlib-1.3.2.tar.gz',
        sourceDirName: 'zlib-1.3.2',
        licenseSource: 'LICENSE',
        licenseTarget: 'LICENSE-zlib.txt',
        sha256: 'bb329a0a2cd0274d05519d61c667c062e06990d72e125ee2dfa8de64f0119d16',
      },
      libpng: {
        version: '1.6.58',
        archive: 'libpng-1.6.58.tar.gz',
        sourceDirName: 'libpng-1.6.58',
        licenseSource: 'LICENSE',
        licenseTarget: 'LICENSE-libpng.txt',
        sha256: '8c9b05b675ca7301a458df2c2e46f26e1d41ff36b8863f8c33530bc58c2e6225',
      },
    },
    models: {
      commit: '87416418657359cb625c412a48b6e1d6d41c29bd',
      languages: {
        eng: {
          filename: 'eng.traineddata',
          sha256: engHash,
          verified: true,
        },
        chi_sim: {
          filename: 'chi_sim.traineddata',
          sha256: chiSimHash,
          verified: true,
        },
      },
      license: {
        licenseTarget: 'LICENSE-tessdata.txt',
        sha256: 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30',
        verified: true,
      },
    },
  };
}

export function createValidOcrFixture(basePath, options = {}) {
  const ocrDir = join(basePath, 'windows-ocr');
  const tessdataDir = join(ocrDir, 'tessdata');
  const licensesDir = join(ocrDir, 'licenses');
  mkdirSync(tessdataDir, { recursive: true });
  mkdirSync(licensesDir, { recursive: true });

  const peBuf = options.exeContent ?? createMockPEBuffer(options.peOptions);
  writeFileSync(join(ocrDir, 'tesseract.exe'), peBuf);

  writeFileSync(join(licensesDir, 'LICENSE-tesseract.txt'), 'Tesseract Apache-2.0 License');
  writeFileSync(join(licensesDir, 'LICENSE-leptonica.txt'), 'Leptonica BSD License');
  writeFileSync(join(licensesDir, 'LICENSE-zlib.txt'), 'zlib License');
  writeFileSync(join(licensesDir, 'LICENSE-libpng.txt'), 'libpng License');
  writeFileSync(join(licensesDir, 'LICENSE-tessdata.txt'), 'tessdata Apache-2.0 License');

  const langs = options.langs ?? ['chi_sim', 'eng'];
  for (const lang of langs) {
    const content =
      lang === 'eng'
        ? MOCK_MODEL_CONTENT_ENG
        : lang === 'chi_sim'
          ? MOCK_MODEL_CONTENT_CHI_SIM
          : `model-content-for-${lang}`;
    writeFileSync(join(tessdataDir, `${lang}.traineddata`), content);
  }

  if (options.withManifest !== false) {
    const testAssets = options.assets || getMockTestAssets();
    createRuntimeManifest(ocrDir, {
      assetsJson: testAssets,
      ...options.manifestOptions,
    });
  }

  return ocrDir;
}
