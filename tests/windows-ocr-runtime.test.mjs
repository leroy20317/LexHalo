import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  rmSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  inspectPE,
  computeBuildFingerprint,
  createRuntimeManifest,
  verifyProductionRuntime,
} from '../scripts/windows-ocr-runtime.mjs';
import {
  createMockPEBuffer,
  getMockTestAssets,
  createValidOcrFixture,
} from './windows-ocr-test-utils.mjs';

describe('Windows OCR 运行时与 PE 依赖安全校验单测', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'lexhalo-ocr-rt-test-'));
  });

  afterEach(() => {
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe('inspectPE: Windows x64 二进制及依赖严格校验', () => {
    it('标准合法 AMD64 PE32+ 且仅依赖操作系统系统 DLL 时通过校验', () => {
      const pe = createMockPEBuffer({
        importedDlls: [
          'KERNEL32.dll',
          'USER32.dll',
          'ADVAPI32.dll',
          'api-ms-win-core-synch-l1-2-0.dll',
        ],
      });
      const res = inspectPE(pe);
      assert.equal(res.ok, true);
      assert.equal(res.machine, 'AMD64');
      assert.equal(res.peType, 'PE32+');
      assert.ok(res.importedDlls.includes('kernel32.dll'));
      assert.ok(res.importedDlls.includes('user32.dll'));
    });

    it('无外部导入依赖的纯静态 AMD64 PE32+ 通过校验', () => {
      const pe = createMockPEBuffer({ importedDlls: [] });
      const res = inspectPE(pe);
      assert.equal(res.ok, true);
      assert.equal(res.importedDlls.length, 0);
    });

    it('拒绝依赖 vcruntime140 动态库 (全静态 /MT 构建禁止 VC++ 动态依赖)', () => {
      const pe = createMockPEBuffer({
        importedDlls: ['KERNEL32.dll', 'vcruntime140.dll'],
      });
      const res = inspectPE(pe);
      assert.equal(res.ok, false);
      assert.match(res.reason, /检测到非系统 DLL 依赖: vcruntime140\.dll/);
    });

    it('拒绝依赖 msvcp140 或 vcomp140 动态库', () => {
      const pe1 = createMockPEBuffer({
        importedDlls: ['KERNEL32.dll', 'msvcp140.dll'],
      });
      const res1 = inspectPE(pe1);
      assert.equal(res1.ok, false);
      assert.match(res1.reason, /检测到非系统 DLL 依赖: msvcp140\.dll/);

      const pe2 = createMockPEBuffer({
        importedDlls: ['KERNEL32.dll', 'vcomp140.dll'],
      });
      const res2 = inspectPE(pe2);
      assert.equal(res2.ok, false);
      assert.match(res2.reason, /检测到非系统 DLL 依赖: vcomp140\.dll/);
    });

    it('拒绝依赖第三方图像库/处理库等动态 DLL', () => {
      const pe = createMockPEBuffer({
        importedDlls: ['KERNEL32.dll', 'leptonica-1.87.0.dll'],
      });
      const res = inspectPE(pe);
      assert.equal(res.ok, false);
      assert.match(res.reason, /检测到非系统 DLL 依赖: leptonica-1\.87\.0\.dll/);
    });

    it('延迟导入表 (Delay Import) 中若包含非系统库时拒绝通过', () => {
      const pe = createMockPEBuffer({
        importedDlls: ['KERNEL32.dll'],
        delayImportedDlls: ['zlib1.dll'],
      });
      const res = inspectPE(pe);
      assert.equal(res.ok, false);
      assert.match(res.reason, /检测到非系统 DLL 依赖: zlib1\.dll/);
    });

    it('拒绝节区表或 OptionalHeader 截断的畸形二进制', () => {
      const pe = createMockPEBuffer();
      // 故意修改 OptionalHeader 大小使其超出 buffer 边界
      pe.writeUInt16LE(0x2000, 0x80 + 20);
      const res = inspectPE(pe);
      assert.equal(res.ok, false);
      assert.match(res.reason, /Optional Header 截断/);
    });

    it('接受以首个全零描述符终止的空导入表', () => {
      const pe = createMockPEBuffer();
      pe.fill(0, 0x200, 0x200 + 20);
      const res = inspectPE(pe);
      assert.equal(res.ok, true);
      assert.deepEqual(res.importedDlls, []);
    });

    it('拒绝无效导入表名称 RVA 的畸形文件', () => {
      const pe = createMockPEBuffer();
      // 非空描述符保留 FirstThunk，仅清除 Name RVA。
      pe.writeUInt32LE(0x1080, 0x200 + 16);
      pe.writeUInt32LE(0, 0x200 + 12);
      const res = inspectPE(pe);
      assert.equal(res.ok, false);
      assert.match(res.reason, /导入表描述符中缺少有效的名称 RVA/);
    });

    it('拒绝非 PE 文本伪造文件', () => {
      const fake = Buffer.alloc(128, 'x');
      const res = inspectPE(fake);
      assert.equal(res.ok, false);
      assert.match(res.reason, /缺少 DOS 头部魔数/);
    });

    it('拒绝小于 64 字节的残缺文件', () => {
      const truncated = Buffer.from('MZ123');
      const res = inspectPE(truncated);
      assert.equal(res.ok, false);
      assert.match(res.reason, /文件过小/);
    });

    it('拒绝 32 位 i386 (0x014c) 与 ARM64 (0xaa64) 架构', () => {
      const i386Pe = createMockPEBuffer({ machine: 0x014c });
      assert.match(inspectPE(i386Pe).reason, /非 x64 架构 \(检测到 32 位 i386/);

      const armPe = createMockPEBuffer({ machine: 0xaa64 });
      assert.match(inspectPE(armPe).reason, /非 x64 架构 \(检测到 ARM64/);
    });

    it('拒绝 32 位 PE (0x010b) 可执行格式', () => {
      const pe32 = createMockPEBuffer({ optMagic: 0x010b });
      assert.match(inspectPE(pe32).reason, /非 64 位 PE32\+ 格式/);
    });
  });

  describe('computeBuildFingerprint: 构建指纹一致性与敏感性', () => {
    it('相同资产清单下输出确定性 64 位十六进制 SHA-256', () => {
      const testAssets = getMockTestAssets();
      const fp1 = computeBuildFingerprint({ assetsJson: testAssets });
      const fp2 = computeBuildFingerprint({ assetsJson: testAssets });
      assert.equal(fp1, fp2);
      assert.equal(fp1.length, 64);
      assert.match(fp1, /^[0-9a-f]{64}$/);
    });

    it('清单或工具链配置变更时指纹发生对应更新', () => {
      const testAssets = getMockTestAssets();
      const fp1 = computeBuildFingerprint({ assetsJson: testAssets });
      const fp2 = computeBuildFingerprint({
        assetsJson: testAssets,
        extraFingerprint: 'modified-toolchain-v2',
      });
      assert.notEqual(fp1, fp2);
    });

    it('构建阶段显式资产文件时与独立准备阶段使用同一指纹来源', () => {
      const testAssets = getMockTestAssets();
      const assetsFile = join(tempDir, 'assets.json');
      writeFileSync(assetsFile, JSON.stringify(testAssets, null, 2));
      assert.equal(
        computeBuildFingerprint({ assets: testAssets, assetsFile }),
        computeBuildFingerprint({ assetsFile }),
      );
    });
  });

  describe('verifyProductionRuntime: 生产运行时严格清单、模型哈希与依赖核验', () => {
    it('合法完整的运行时目录通过严格校验', () => {
      const testAssets = getMockTestAssets();
      const rtDir = createValidOcrFixture(tempDir, { assets: testAssets });
      const res = verifyProductionRuntime(rtDir, { assets: testAssets });
      assert.equal(res.ok, true);
      assert.deepEqual(res.languages, ['chi_sim', 'eng']);
      assert.equal(res.peInfo.machine, 'AMD64');
    });

    it('根路径本身为符号链接时拒绝通过', () => {
      const testAssets = getMockTestAssets();
      const realDir = createValidOcrFixture(tempDir, { assets: testAssets });
      const linkPath = join(tempDir, 'runtime-symlink');
      symlinkSync(realDir, linkPath);

      const res = verifyProductionRuntime(linkPath, { assets: testAssets });
      assert.equal(res.ok, false);
      assert.match(res.reason, /运行时根路径本身不得为符号链接/);
    });

    it('语言模型被改写后即使重新生成 manifest 仍被拒绝 (强核验官方清单哈希)', () => {
      const testAssets = getMockTestAssets();
      const rtDir = createValidOcrFixture(tempDir, { assets: testAssets });

      // 篡改模型内容
      writeFileSync(join(rtDir, 'tessdata', 'eng.traineddata'), 'tampered-eng-model-weights');
      // 试图通过重签 manifest 掩盖篡改
      createRuntimeManifest(rtDir, { assetsJson: testAssets });

      const res = verifyProductionRuntime(rtDir, { assets: testAssets });
      assert.equal(res.ok, false);
      assert.match(res.reason, /与官方清单固定哈希不符/);
    });

    it('缺少必要许可证文件或许可证文件为空时拒绝通过', () => {
      const testAssets = getMockTestAssets();
      const rtDir = createValidOcrFixture(tempDir, { assets: testAssets });

      // 删除一个必要许可证
      rmSync(join(rtDir, 'licenses', 'LICENSE-tessdata.txt'));
      createRuntimeManifest(rtDir, { assetsJson: testAssets });

      const res1 = verifyProductionRuntime(rtDir, { assets: testAssets });
      assert.equal(res1.ok, false);
      assert.match(res1.reason, /缺少随包第三方组件开源许可证: licenses\/LICENSE-tessdata\.txt/);

      // 创建空许可证
      writeFileSync(join(rtDir, 'licenses', 'LICENSE-tessdata.txt'), '');
      createRuntimeManifest(rtDir, { assetsJson: testAssets });

      const res2 = verifyProductionRuntime(rtDir, { assets: testAssets });
      assert.equal(res2.ok, false);
      assert.match(res2.reason, /随包第三方组件开源许可证文件内容不得为空/);
    });

    it('manifest 条目缺少合法 SHA-256 或大小为 0 时拒绝通过', () => {
      const testAssets = getMockTestAssets();
      const rtDir = createValidOcrFixture(tempDir, { assets: testAssets });

      const manifestPath = join(rtDir, 'manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
      manifest.files['tesseract.exe'].sha256 = ''; // 非法空哈希
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

      const res = verifyProductionRuntime(rtDir, { assets: testAssets });
      assert.equal(res.ok, false);
      assert.match(res.reason, /清单中文件条目缺少合法 SHA-256 或有效文件大小/);
    });

    it('检测到未在 manifest 中登记的文件时拒绝通过', () => {
      const testAssets = getMockTestAssets();
      const rtDir = createValidOcrFixture(tempDir, { assets: testAssets });

      writeFileSync(join(rtDir, 'untracked-doc.txt'), 'extra file');
      const res = verifyProductionRuntime(rtDir, { assets: testAssets });
      assert.equal(res.ok, false);
      assert.match(res.reason, /检测到未在清单中登记的文件: untracked-doc\.txt/);
    });

    it('全静态 /MT 构建产物中混入任何 DLL 时拒绝通过', () => {
      const testAssets = getMockTestAssets();
      const rtDir = createValidOcrFixture(tempDir, { assets: testAssets });

      writeFileSync(join(rtDir, 'leptonica.dll'), 'fake-dll');
      createRuntimeManifest(rtDir, { assetsJson: testAssets });

      const res = verifyProductionRuntime(rtDir, { assets: testAssets });
      assert.equal(res.ok, false);
      assert.match(res.reason, /全静态 \/MT 构建产物中不得包含任何动态链接库/);
    });

    it('存在除 tesseract.exe 以外的未经授权子目录可执行程序时拒绝通过', () => {
      const testAssets = getMockTestAssets();
      const rtDir = createValidOcrFixture(tempDir, { assets: testAssets });

      const sub = join(rtDir, 'tools');
      mkdirSync(sub, { recursive: true });
      writeFileSync(join(sub, 'helper.exe'), 'other exe');
      createRuntimeManifest(rtDir, { assetsJson: testAssets });

      const res = verifyProductionRuntime(rtDir, { assets: testAssets });
      assert.equal(res.ok, false);
      assert.match(res.reason, /检测到未经授权的可执行文件: tools\/helper\.exe/);
    });

    it('缺少必要语言模型 (chi_sim 或 eng) 时拒绝通过', () => {
      const testAssets = getMockTestAssets();
      const rtDir = createValidOcrFixture(tempDir, {
        langs: ['eng'], // 缺少 chi_sim
        assets: testAssets,
      });

      const res = verifyProductionRuntime(rtDir, {
        assets: testAssets,
        requiredLanguages: ['eng', 'chi_sim'],
      });
      assert.equal(res.ok, false);
      assert.match(res.reason, /缺少必须包含的语言模型: chi_sim\.traineddata/);
    });

    it('内部包含符号链接时拒绝通过', () => {
      const testAssets = getMockTestAssets();
      const rtDir = createValidOcrFixture(tempDir, { assets: testAssets });

      const outside = join(tempDir, 'outside.txt');
      writeFileSync(outside, 'outside');
      symlinkSync(outside, join(rtDir, 'link.txt'));

      const res = verifyProductionRuntime(rtDir, { assets: testAssets });
      assert.equal(res.ok, false);
      assert.match(res.reason, /资源目录内不得包含符号链接/);
    });
  });
});
