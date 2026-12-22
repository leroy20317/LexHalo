import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  renameSync,
  rmSync,
  readFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { inspectOcrDir, stageWindowsOcr, runPrepare } from '../scripts/prepare-windows-ocr.mjs';
import { createValidOcrFixture, getMockTestAssets } from './windows-ocr-test-utils.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, '..');

describe('Windows OCR 离线资源准备脚本与配置单测', () => {
  let tempBaseDir;

  beforeEach(() => {
    tempBaseDir = mkdtempSync(join(tmpdir(), 'lexhalo-ocr-test-'));
  });

  afterEach(() => {
    if (tempBaseDir && existsSync(tempBaseDir)) {
      rmSync(tempBaseDir, { recursive: true, force: true });
    }
  });

  describe('inspectOcrDir 目录与文件合法性校验', () => {
    it('合法目录及模型通过校验，并返回已排序语言列表', () => {
      const dir = createValidOcrFixture(tempBaseDir, {
        langs: ['eng', 'chi_sim'],
      });
      const result = inspectOcrDir(dir);
      assert.equal(result.ok, true);
      assert.deepEqual(result.languages, ['chi_sim', 'eng']);
      assert.ok(result.exePath.endsWith('tesseract.exe'));
    });

    it('目录不存在时校验失败', () => {
      const nonExistent = join(tempBaseDir, 'no-such-dir');
      const result = inspectOcrDir(nonExistent);
      assert.equal(result.ok, false);
      assert.match(result.reason, /目录不存在/);
    });

    it('缺少 tesseract.exe 时校验失败', () => {
      const dir = createValidOcrFixture(tempBaseDir);
      rmSync(join(dir, 'tesseract.exe'));
      const result = inspectOcrDir(dir);
      assert.equal(result.ok, false);
      assert.match(result.reason, /缺少 tesseract\.exe/);
    });

    it('拒绝目录伪装成 tesseract.exe', () => {
      const dir = createValidOcrFixture(tempBaseDir);
      rmSync(join(dir, 'tesseract.exe'));
      mkdirSync(join(dir, 'tesseract.exe'));
      const result = inspectOcrDir(dir);
      assert.equal(result.ok, false);
      assert.match(result.reason, /目录不得伪装为文件/);
    });

    it('拒绝符号链接伪装成 tesseract.exe', () => {
      const dir = createValidOcrFixture(tempBaseDir);
      const realBin = join(tempBaseDir, 'real-bin.exe');
      writeFileSync(realBin, 'content');
      rmSync(join(dir, 'tesseract.exe'));
      symlinkSync(realBin, join(dir, 'tesseract.exe'));
      const result = inspectOcrDir(dir);
      assert.equal(result.ok, false);
      assert.match(result.reason, /资源目录内不得包含符号链接/);
    });

    it('拒绝深层嵌套目录中的符号链接', () => {
      const dir = createValidOcrFixture(tempBaseDir);
      const subDir = join(dir, 'tessdata', 'nested');
      mkdirSync(subDir, { recursive: true });
      const outsideFile = join(tempBaseDir, 'outside.txt');
      writeFileSync(outsideFile, 'outside-payload');
      symlinkSync(outsideFile, join(subDir, 'symlink.txt'));

      const result = inspectOcrDir(dir);
      assert.equal(result.ok, false);
      assert.match(result.reason, /资源目录内不得包含符号链接/);
    });

    it('拒绝深层嵌套目录中的目录伪装', () => {
      const dir = createValidOcrFixture(tempBaseDir);
      const nestedFake = join(dir, 'tessdata', 'deep', 'fake.traineddata');
      mkdirSync(nestedFake, { recursive: true });

      const result = inspectOcrDir(dir);
      assert.equal(result.ok, false);
      assert.match(result.reason, /目录不得伪装为文件/);
    });

    it('缺少 tessdata 目录时校验失败', () => {
      const dir = createValidOcrFixture(tempBaseDir);
      rmSync(join(dir, 'tessdata'), { recursive: true, force: true });
      const result = inspectOcrDir(dir);
      assert.equal(result.ok, false);
      assert.match(result.reason, /缺少 tessdata 语言包目录/);
    });

    it('tessdata 下无任何 .traineddata 模型时校验失败', () => {
      const dir = createValidOcrFixture(tempBaseDir, { langs: [] });
      const result = inspectOcrDir(dir);
      assert.equal(result.ok, false);
      assert.match(result.reason, /未找到任何合法 \.traineddata/);
    });

    it('拒绝目录伪装成 .traineddata 模型文件', () => {
      const dir = createValidOcrFixture(tempBaseDir, { langs: [] });
      mkdirSync(join(dir, 'tessdata', 'fake.traineddata'));
      const result = inspectOcrDir(dir);
      assert.equal(result.ok, false);
      assert.match(result.reason, /目录不得伪装为文件/);
    });

    it('拒绝符号链接作为 .traineddata 模型文件', () => {
      const dir = createValidOcrFixture(tempBaseDir, { langs: [] });
      const realModel = join(tempBaseDir, 'real.traineddata');
      writeFileSync(realModel, 'traineddata-bytes');
      symlinkSync(realModel, join(dir, 'tessdata', 'symlink.traineddata'));
      const result = inspectOcrDir(dir);
      assert.equal(result.ok, false);
      assert.match(result.reason, /资源目录内不得包含符号链接/);
    });

    it('拒绝符号链接作为 DLL 动态库文件', () => {
      const dir = createValidOcrFixture(tempBaseDir);
      const realDll = join(tempBaseDir, 'real.dll');
      writeFileSync(realDll, 'dll-bytes');
      symlinkSync(realDll, join(dir, 'malicious.dll'));
      const result = inspectOcrDir(dir);
      assert.equal(result.ok, false);
      assert.match(result.reason, /资源目录内不得包含符号链接/);
    });
  });

  describe('stageWindowsOcr 安全完整暂存与原子回滚', () => {
    it('合法离线缓存能够完整暂存至目标目录', () => {
      const source = createValidOcrFixture(join(tempBaseDir, 'cache'), {
        langs: ['chi_sim', 'eng', 'jpn'],
        exeContent: 'v1-executable-bytes',
      });
      const target = join(tempBaseDir, 'binaries', 'windows-ocr');

      const staged = stageWindowsOcr(source, target, {}, { allowUnverifiedMock: true });
      assert.equal(staged.ok, true);
      assert.deepEqual(staged.languages, ['chi_sim', 'eng', 'jpn']);

      assert.equal(readFileSync(join(target, 'tesseract.exe'), 'utf-8'), 'v1-executable-bytes');
      assert.ok(existsSync(join(target, 'tessdata', 'chi_sim.traineddata')));
      assert.ok(existsSync(join(target, 'tessdata', 'eng.traineddata')));
      assert.ok(existsSync(join(target, 'tessdata', 'jpn.traineddata')));
    });

    it('暂存失败时完整保留旧有有效目标目录（原子切换保证）', () => {
      const oldTarget = join(tempBaseDir, 'binaries', 'windows-ocr');
      createValidOcrFixture(dirname(oldTarget), {
        langs: ['eng'],
        exeContent: 'old-valid-exe-payload',
      });

      const brokenSource = join(tempBaseDir, 'broken-cache', 'windows-ocr');
      const tessdata = join(brokenSource, 'tessdata');
      mkdirSync(tessdata, { recursive: true });
      writeFileSync(join(brokenSource, 'tesseract.exe'), 'valid-exe');
      mkdirSync(join(tessdata, 'chi_sim.traineddata'));

      assert.throws(() => {
        stageWindowsOcr(brokenSource, oldTarget);
      });

      const targetCheck = inspectOcrDir(oldTarget);
      assert.equal(targetCheck.ok, true);
      assert.deepEqual(targetCheck.languages, ['eng']);
      assert.equal(
        readFileSync(join(oldTarget, 'tesseract.exe'), 'utf-8'),
        'old-valid-exe-payload',
      );
    });

    it('暂存切换过程中晋升失败时自动恢复旧目标目录', () => {
      const oldTarget = join(tempBaseDir, 'binaries', 'windows-ocr');
      createValidOcrFixture(dirname(oldTarget), {
        langs: ['eng'],
        exeContent: 'original-valid-exe',
      });

      const source = createValidOcrFixture(join(tempBaseDir, 'cache'), {
        langs: ['chi_sim'],
        exeContent: 'new-exe-payload',
      });

      let promoted = false;
      const injectedFs = {
        renameSync(src, dest) {
          if (src.includes('.staging-windows-ocr') && dest === oldTarget) {
            promoted = true;
            throw new Error('EACCES: permission denied during promote');
          }
          return renameSync(src, dest);
        },
      };

      assert.throws(() => {
        stageWindowsOcr(source, oldTarget, injectedFs, { allowUnverifiedMock: true });
      }, /permission denied during promote/);
      assert.equal(promoted, true);

      const check = inspectOcrDir(oldTarget);
      assert.equal(check.ok, true);
      assert.equal(readFileSync(join(oldTarget, 'tesseract.exe'), 'utf-8'), 'original-valid-exe');
    });

    it('事务提交后若清理备份失败，不得破坏或删除新就绪目标目录', () => {
      const oldTarget = join(tempBaseDir, 'binaries', 'windows-ocr');
      createValidOcrFixture(dirname(oldTarget), {
        langs: ['eng'],
        exeContent: 'old-exe',
      });

      const source = createValidOcrFixture(join(tempBaseDir, 'cache'), {
        langs: ['chi_sim'],
        exeContent: 'new-committed-exe',
      });

      const injectedFs = {
        rmSync(targetPath, opts) {
          if (targetPath.includes('.backup-windows-ocr')) {
            throw new Error('EBUSY: resource locked when deleting backup');
          }
          return rmSync(targetPath, opts);
        },
      };

      const finalResult = stageWindowsOcr(source, oldTarget, injectedFs, {
        allowUnverifiedMock: true,
      });
      assert.equal(finalResult.ok, true);
      assert.equal(readFileSync(join(oldTarget, 'tesseract.exe'), 'utf-8'), 'new-committed-exe');
    });

    it('禁止在暂存复制过程中包含符号链接', () => {
      const source = createValidOcrFixture(join(tempBaseDir, 'cache'));
      const outsideFile = join(tempBaseDir, 'secret.txt');
      writeFileSync(outsideFile, 'secret-data');
      symlinkSync(outsideFile, join(source, 'leak.txt'));

      const target = join(tempBaseDir, 'dest', 'windows-ocr');
      assert.throws(() => {
        stageWindowsOcr(source, target, {}, { allowUnverifiedMock: true });
      }, /符号链接/);
      assert.equal(existsSync(target), false);
    });
  });

  describe('runPrepare 执行流与回退逻辑', () => {
    it('本地缓存有效时暂存至目标目录并返回成功', () => {
      const testAssets = getMockTestAssets();
      const cacheDir = createValidOcrFixture(join(tempBaseDir, '.local'), { assets: testAssets });
      const targetDir = join(tempBaseDir, 'src-tauri', 'binaries', 'windows-ocr');

      const res = runPrepare({ localCacheDir: cacheDir, targetDir, assets: testAssets });
      assert.equal(res.ok, true);
      assert.equal(res.source, 'staged-from-local');
      assert.deepEqual(res.languages, ['chi_sim', 'eng']);
      assert.equal(inspectOcrDir(targetDir).ok, true);
    });

    it('本地缓存不存在但随包目标已就绪时返回成功', () => {
      const testAssets = getMockTestAssets();
      const targetDir = createValidOcrFixture(join(tempBaseDir, 'src-tauri', 'binaries'), {
        assets: testAssets,
      });
      const nonExistentCache = join(tempBaseDir, 'no-cache');

      const res = runPrepare({ localCacheDir: nonExistentCache, targetDir, assets: testAssets });
      assert.equal(res.ok, true);
      assert.equal(res.source, 'target-ready');
      assert.deepEqual(res.languages, ['chi_sim', 'eng']);
    });

    it('缓存暂存失败时明确返回失败并保留既有目标，不得假称成功', () => {
      const testAssets = getMockTestAssets();
      const oldTarget = createValidOcrFixture(join(tempBaseDir, 'src-tauri', 'binaries'), {
        exeContent: 'preserved-old-target',
        assets: testAssets,
      });

      const cacheDir = createValidOcrFixture(join(tempBaseDir, '.local'), { assets: testAssets });
      const injectedFs = {
        renameSync(src, dest) {
          if (src.includes('.staging-windows-ocr')) {
            throw new Error('injected promote failure');
          }
          return renameSync(src, dest);
        },
      };

      const res = runPrepare({
        localCacheDir: cacheDir,
        targetDir: oldTarget,
        fs: injectedFs,
        assets: testAssets,
      });
      assert.equal(res.ok, false);
      assert.match(res.error, /暂存失败/);

      assert.equal(readFileSync(join(oldTarget, 'tesseract.exe'), 'utf-8'), 'preserved-old-target');
    });

    it('随包目标存在嵌套符号链接时拒绝将其视为 target-ready', () => {
      const testAssets = getMockTestAssets();
      const targetDir = createValidOcrFixture(join(tempBaseDir, 'src-tauri', 'binaries'), {
        assets: testAssets,
      });
      const nestedLink = join(targetDir, 'tessdata', 'leak-link');
      const outside = join(tempBaseDir, 'outside-secret.txt');
      writeFileSync(outside, 'secret');
      symlinkSync(outside, nestedLink);

      const nonExistentCache = join(tempBaseDir, 'no-cache');
      const res = runPrepare({ localCacheDir: nonExistentCache, targetDir, assets: testAssets });
      assert.equal(res.ok, false);
    });

    it('两处皆无资源时明确返回失败，不制造空假通过', () => {
      const emptyCache = join(tempBaseDir, 'empty-cache');
      const emptyTarget = join(tempBaseDir, 'empty-target');

      const res = runPrepare({
        localCacheDir: emptyCache,
        targetDir: emptyTarget,
      });
      assert.equal(res.ok, false);
      assert.equal(res.error, '资源未就绪');
    });
  });

  describe('tauri.windows.conf.json 资源映射与构建 hook 校验', () => {
    it('配置声明了正确的前置开发与构建命令与目录映射', () => {
      const confPath = resolve(ROOT, 'src-tauri/tauri.windows.conf.json');
      assert.ok(existsSync(confPath), 'tauri.windows.conf.json 必须存在');

      const raw = readFileSync(confPath, 'utf-8');
      const conf = JSON.parse(raw);

      assert.ok(conf.build, '必须存在 build 配置块');
      assert.equal(
        conf.build.beforeDevCommand,
        'node scripts/prepare-windows-ocr.mjs && pnpm dev',
        'beforeDevCommand 必须先执行 prepare-windows-ocr.mjs',
      );
      assert.equal(
        conf.build.beforeBuildCommand,
        'node scripts/prepare-windows-ocr.mjs && pnpm build',
        'beforeBuildCommand 必须在 pnpm build 前执行 prepare-windows-ocr.mjs',
      );

      assert.ok(conf.bundle, '必须存在 bundle 配置块');
      assert.ok(Array.isArray(conf.bundle.targets), 'bundle.targets 必须为数组');
      assert.ok(conf.bundle.targets.includes('nsis'), 'bundle.targets 必须包含 nsis');

      assert.ok(conf.bundle.resources, '必须声明 bundle.resources 映射');
      assert.equal(
        conf.bundle.resources['binaries/windows-ocr/'],
        'windows-ocr/',
        '必须使用目录映射 binaries/windows-ocr/ -> windows-ocr/ 保留子目录',
      );
      assert.equal(
        conf.bundle.resources['binaries/windows-ocr/**'],
        undefined,
        '不得使用会 flatten 或产生 GlobPathNotFound 的通配符',
      );
    });
  });
});
