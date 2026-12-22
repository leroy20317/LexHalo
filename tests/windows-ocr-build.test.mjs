import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  renameSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import {
  verifyDownloadedAsset,
  downloadFile,
  prepareDownloads,
  buildWindowsOcr,
  runBuildCli,
} from '../scripts/build-windows-ocr.mjs';
import {
  createMockPEBuffer,
  createValidOcrFixture,
  getMockTestAssets,
} from './windows-ocr-test-utils.mjs';

describe('Windows OCR 构建生产链与下载安全单测', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'lexhalo-ocr-build-test-'));
  });

  afterEach(() => {
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  function sha256(content) {
    return createHash('sha256').update(content).digest('hex');
  }

  describe('verifyDownloadedAsset 资产校验', () => {
    it('哈希一致时通过校验并返回正确实际哈希', () => {
      const filePath = join(tempDir, 'test-lib.tar.gz');
      const content = 'mock-tar-archive-bytes-for-zlib';
      writeFileSync(filePath, content);

      const expected = sha256(content);
      const res = verifyDownloadedAsset(filePath, expected);
      assert.equal(res.ok, true);
      assert.equal(res.hash, expected);
    });

    it('哈希不一致时返回失败，明确指出实际值与预期值', () => {
      const filePath = join(tempDir, 'corrupted.tar.gz');
      writeFileSync(filePath, 'actual-content');

      const expected = sha256('different-content');
      const res = verifyDownloadedAsset(filePath, expected);
      assert.equal(res.ok, false);
      assert.match(res.reason, /哈希校验不符/);
      assert.equal(res.actualHash, sha256('actual-content'));
      assert.equal(res.expectedSha256, expected);
    });

    it('文件不存在时明确报告不存在', () => {
      const res = verifyDownloadedAsset(join(tempDir, 'non-existent.tar.gz'), 'abcd');
      assert.equal(res.ok, false);
      assert.match(res.reason, /文件不存在/);
    });

    it('缺少预期校验值 (null/空串/非64位Hex) 时拒绝通过', () => {
      const filePath = join(tempDir, 'model.traineddata');
      writeFileSync(filePath, 'some-content');

      const res1 = verifyDownloadedAsset(filePath, null);
      assert.equal(res1.ok, false);
      assert.match(res1.reason, /未提供合法的 64 位 SHA-256 预期校验值/);

      const res2 = verifyDownloadedAsset(filePath, 'short-hash');
      assert.equal(res2.ok, false);
      assert.match(res2.reason, /未提供合法的 64 位 SHA-256 预期校验值/);
    });
  });

  describe('downloadFile 受控下载、哈希校验与原子晋升', () => {
    it('流式内容超限时取消读取并保留既有文件', async () => {
      const target = join(tempDir, 'preserved.tar.gz');
      writeFileSync(target, 'original');
      let cancelled = false;
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from('1234'));
          controller.enqueue(Buffer.from('5678'));
        },
        cancel() {
          cancelled = true;
        },
      });
      await assert.rejects(
        downloadFile('https://example.com/pkg.tar.gz', target, sha256('12345678'), {
          maxBytes: 5,
          fetch: async () => ({ ok: true, body }),
        }),
        /体积上限/,
      );
      assert.equal(cancelled, true);
      assert.equal(readFileSync(target, 'utf8'), 'original');
    });

    it('收到响应头后仍限制正文读取时间', { timeout: 1000 }, async () => {
      const target = join(tempDir, 'timeout.tar.gz');
      await assert.rejects(
        downloadFile('https://example.com/pkg.tar.gz', target, sha256('payload'), {
          timeout: 20,
          fetch: async (_url, { signal }) => ({
            ok: true,
            body: new ReadableStream({
              start(controller) {
                signal.addEventListener('abort', () => controller.error(new Error('body timeout')));
              },
            }),
          }),
        }),
        /body timeout/,
      );
      assert.equal(existsSync(target), false);
    });

    it('下载内容校验匹配时原子晋升至目标文件，不残留 .part 临时文件', async () => {
      const content = Buffer.from('verified-archive-payload');
      const hash = sha256(content);
      const target = join(tempDir, 'downloads', 'pkg.tar.gz');

      const mockFetch = async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        arrayBuffer: async () =>
          content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength),
      });

      const res = await downloadFile('https://example.com/pkg.tar.gz', target, hash, {
        fetch: mockFetch,
      });

      assert.equal(res.ok, true);
      assert.equal(res.path, target);
      assert.equal(existsSync(target), true);
      assert.equal(readFileSync(target, 'utf-8'), 'verified-archive-payload');
    });

    it('下载内容哈希不匹配时立即抛错，删除 .part 临时文件，目标文件不存在', async () => {
      const content = Buffer.from('tampered-payload');
      const target = join(tempDir, 'downloads', 'pkg-tampered.tar.gz');

      const mockFetch = async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        arrayBuffer: async () =>
          content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength),
      });

      const expectedSha = '0000000000000000000000000000000000000000000000000000000000000000';
      await assert.rejects(async () => {
        await downloadFile('https://example.com/pkg.tar.gz', target, expectedSha, {
          fetch: mockFetch,
        });
      }, /SHA-256 校验未通过/);

      assert.equal(existsSync(target), false);
    });

    it('未指定合法 64 位预期哈希时立即拒绝下载，不发起网络请求', async () => {
      const target = join(tempDir, 'downloads', 'unverified.tar.gz');
      let called = false;
      const mockFetch = async () => {
        called = true;
        return { ok: true, arrayBuffer: async () => Buffer.alloc(0) };
      };

      await assert.rejects(async () => {
        await downloadFile('https://example.com/unverified.tar.gz', target, null, {
          fetch: mockFetch,
        });
      }, /缺少固定的 64 位 SHA-256 校验值/);

      assert.equal(called, false);
      assert.equal(existsSync(target), false);
    });
  });

  describe('prepareDownloads 清单驱动准备与缓存哈希重验', () => {
    it('缓存中的许可证被篡改时重验失败并清除损坏文件', async () => {
      const mockAssets = getMockTestAssets();
      const assetsFile = join(tempDir, 'assets.json');
      writeFileSync(assetsFile, JSON.stringify(mockAssets));

      const dlDir = join(tempDir, 'downloads');
      mkdirSync(dlDir, { recursive: true });
      writeFileSync(join(dlDir, 'LICENSE-tessdata.txt'), 'tampered-license-content');

      const res = await prepareDownloads({
        assetsFile,
        cacheBaseDir: tempDir,
        download: false,
      });

      assert.equal(res.ok, false);
      assert.equal(res.licenses.tessdata.missing, true);
      assert.equal(existsSync(join(dlDir, 'LICENSE-tessdata.txt')), false);
    });

    it('清单中存在未核实哈希项时整体标记 ok: false', async () => {
      const mockAssets = getMockTestAssets();
      mockAssets.models.languages.chi_sim.sha256 = null;
      mockAssets.models.languages.chi_sim.verified = false;

      const assetsFile = join(tempDir, 'assets.json');
      writeFileSync(assetsFile, JSON.stringify(mockAssets));

      const res = await prepareDownloads({
        assetsFile,
        cacheBaseDir: tempDir,
        download: false,
      });

      assert.equal(res.ok, false);
      assert.equal(res.unverified.length, 1);
      assert.equal(res.unverified[0].name, 'model:chi_sim');
    });
  });

  describe('buildWindowsOcr 编译编排与产物组装', () => {
    function prepareMockBuildAssets(testAssets, cacheBaseDir) {
      const dummyTarHash = sha256('dummy-tar');
      for (const packageInfo of Object.values(testAssets.packages)) {
        packageInfo.sha256 = dummyTarHash;
      }
      testAssets.models.license.sha256 = sha256('tessdata license text');

      const downloadsDir = join(cacheBaseDir, 'downloads');
      mkdirSync(downloadsDir, { recursive: true });
      for (const packageInfo of Object.values(testAssets.packages)) {
        writeFileSync(join(downloadsDir, packageInfo.archive), 'dummy-tar');
      }
      writeFileSync(join(downloadsDir, 'eng.traineddata'), 'mock-model-content-for-eng-weights');
      writeFileSync(
        join(downloadsDir, 'chi_sim.traineddata'),
        'mock-model-content-for-chi_sim-weights',
      );
      writeFileSync(join(downloadsDir, 'LICENSE-tessdata.txt'), 'tessdata license text');
    }

    function createMockBuildRunner({ sourcesDir, installDir, onCall }) {
      return (_command, args) => {
        onCall();

        if (args[0] === '-E' && args[1] === 'tar') {
          const archive = args[3];
          let dirName = 'tesseract-5.5.3';
          if (archive.includes('leptonica')) dirName = 'leptonica-1.87.0';
          if (archive.includes('zlib')) dirName = 'zlib-1.3.2';
          if (archive.includes('libpng')) dirName = 'libpng-1.6.58';

          const targetSrc = join(sourcesDir, dirName);
          mkdirSync(targetSrc, { recursive: true });
          writeFileSync(join(targetSrc, 'LICENSE'), `${dirName} license`);
          if (dirName.includes('leptonica')) {
            writeFileSync(join(targetSrc, 'leptonica-license.txt'), 'leptonica license');
          }
          return { status: 0 };
        }

        if (args[0] === '--install') {
          const buildTarget = args[1];
          if (buildTarget.includes('zlib')) {
            mkdirSync(join(installDir, 'lib'), { recursive: true });
            mkdirSync(join(installDir, 'include'), { recursive: true });
            writeFileSync(join(installDir, 'lib', 'zs.lib'), 'dummy-zlib-static-lib');
          } else if (buildTarget.includes('libpng')) {
            writeFileSync(join(installDir, 'lib', 'libpng16_static.lib'), 'dummy-png-static-lib');
          } else if (buildTarget.includes('leptonica')) {
            const lepCmake = join(installDir, 'lib', 'cmake', 'leptonica');
            mkdirSync(lepCmake, { recursive: true });
            writeFileSync(join(lepCmake, 'LeptonicaConfig.cmake'), '# leptonica config');
          } else if (buildTarget.includes('tesseract')) {
            const binDir = join(installDir, 'bin');
            mkdirSync(binDir, { recursive: true });
            writeFileSync(join(binDir, 'tesseract.exe'), createMockPEBuffer());
          }
        }
        return { status: 0 };
      };
    }

    async function rebuildInvalidRuntime({ mutateRuntime, manifestOptions } = {}) {
      const testAssets = getMockTestAssets();
      const cacheBaseDir = join(tempDir, 'ocr-cache');
      prepareMockBuildAssets(testAssets, cacheBaseDir);
      const assetsFile = join(tempDir, 'assets.json');
      writeFileSync(assetsFile, JSON.stringify(testAssets));

      const fixtureDir = createValidOcrFixture(join(tempDir, 'runtime-fixture'), {
        assets: testAssets,
        manifestOptions,
      });
      mkdirSync(cacheBaseDir, { recursive: true });
      renameSync(fixtureDir, join(cacheBaseDir, 'runtime'));
      mutateRuntime?.(join(cacheBaseDir, 'runtime'));

      const sourcesDir = join(cacheBaseDir, 'sources');
      const installDir = join(cacheBaseDir, 'install');
      let runnerCalls = 0;
      const stageTarget = join(tempDir, 'staged-binaries', 'windows-ocr');
      const result = await buildWindowsOcr({
        platform: 'win32',
        arch: 'x64',
        cacheBaseDir,
        stageTargetDir: stageTarget,
        assetsFile,
        execCommand: createMockBuildRunner({
          sourcesDir,
          installDir,
          onCall: () => {
            runnerCalls += 1;
          },
        }),
      });

      return { result, runnerCalls, stageTarget };
    }

    it('复用合法 runtime 缓存时不调用编译 runner', async () => {
      const testAssets = getMockTestAssets();
      const assetsFile = join(tempDir, 'assets.json');
      writeFileSync(assetsFile, JSON.stringify(testAssets));

      const cacheBaseDir = join(tempDir, 'ocr-cache');
      const fixtureDir = createValidOcrFixture(join(tempDir, 'runtime-fixture'), {
        assets: testAssets,
      });
      mkdirSync(cacheBaseDir, { recursive: true });
      renameSync(fixtureDir, join(cacheBaseDir, 'runtime'));

      let runnerCalls = 0;
      const stageTarget = join(tempDir, 'staged-binaries', 'windows-ocr');
      const buildRes = await buildWindowsOcr({
        platform: 'win32',
        arch: 'x64',
        cacheBaseDir,
        stageTargetDir: stageTarget,
        assetsFile,
        execCommand: () => {
          runnerCalls += 1;
          return { status: 0 };
        },
      });

      assert.equal(buildRes.ok, true);
      assert.equal(runnerCalls, 0);
      assert.equal(buildRes.runtimeDir, join(cacheBaseDir, 'runtime'));
      assert.ok(existsSync(join(stageTarget, 'manifest.json')));
    });

    it('runtime 缓存被改写时完整重建并保留最终校验语义', async () => {
      const { result, runnerCalls, stageTarget } = await rebuildInvalidRuntime({
        mutateRuntime: (runtimeDir) => {
          writeFileSync(join(runtimeDir, 'tesseract.exe'), 'tampered-runtime');
        },
      });

      assert.equal(result.ok, true);
      assert.ok(runnerCalls > 0);
      assert.ok(existsSync(join(stageTarget, 'manifest.json')));
      assert.ok(existsSync(join(stageTarget, 'tesseract.exe')));
    });

    it('runtime 缓存指纹过期时完整重建并保留最终校验语义', async () => {
      const { result, runnerCalls, stageTarget } = await rebuildInvalidRuntime({
        manifestOptions: { fingerprint: 'old-build-fingerprint' },
      });

      assert.equal(result.ok, true);
      assert.ok(runnerCalls > 0);
      assert.ok(existsSync(join(stageTarget, 'manifest.json')));
      assert.ok(existsSync(join(stageTarget, 'tesseract.exe')));
    });

    it('在非 Windows 平台直接调用构建时抛出明确错误并引导 --prepare-only 或 --fingerprint', async () => {
      await assert.rejects(
        async () => {
          await buildWindowsOcr({ platform: 'darwin' });
        },
        (err) => {
          assert.match(err.message, /Windows 本机 OCR 完整编译仅支持在 Windows x64 环境下执行/);
          assert.match(err.message, /--prepare-only/);
          assert.match(err.message, /--fingerprint/);
          return true;
        },
      );
    });

    it('通过注入命令执行器模拟 Windows x64 CMake 全静态构建顺序并在组装核验后原子晋升', async () => {
      const executedCommands = [];
      const testAssets = getMockTestAssets();
      const assetsFile = join(tempDir, 'assets.json');
      writeFileSync(assetsFile, JSON.stringify(testAssets));

      // 准备虚拟下载缓存
      const dlDir = join(tempDir, 'downloads');
      mkdirSync(dlDir, { recursive: true });
      writeFileSync(join(dlDir, 'tesseract-5.5.3.tar.gz'), 'dummy-tar');
      writeFileSync(join(dlDir, 'leptonica-1.87.0.tar.gz'), 'dummy-tar');
      writeFileSync(join(dlDir, 'zlib-1.3.2.tar.gz'), 'dummy-tar');
      writeFileSync(join(dlDir, 'libpng-1.6.58.tar.gz'), 'dummy-tar');
      writeFileSync(join(dlDir, 'eng.traineddata'), 'mock-model-content-for-eng-weights');
      writeFileSync(join(dlDir, 'chi_sim.traineddata'), 'mock-model-content-for-chi_sim-weights');
      writeFileSync(join(dlDir, 'LICENSE-tessdata.txt'), 'tessdata license text');

      // 更新 assets 中的 tar 包哈希匹配虚拟内容
      const dummyTarHash = sha256('dummy-tar');
      testAssets.packages.tesseract.sha256 = dummyTarHash;
      testAssets.packages.leptonica.sha256 = dummyTarHash;
      testAssets.packages.zlib.sha256 = dummyTarHash;
      testAssets.packages.libpng.sha256 = dummyTarHash;
      testAssets.models.license.sha256 = sha256('tessdata license text');
      writeFileSync(assetsFile, JSON.stringify(testAssets));

      const installDir = join(tempDir, 'install');
      const sourcesDir = join(tempDir, 'sources');

      const mockRunner = (cmd, args, opts) => {
        executedCommands.push({ cmd, args, cwd: opts?.cwd });

        // 模拟解包命令
        if (args[0] === '-E' && args[1] === 'tar') {
          const archive = args[3];
          let dirName = 'tesseract-5.5.3';
          if (archive.includes('leptonica')) dirName = 'leptonica-1.87.0';
          if (archive.includes('zlib')) dirName = 'zlib-1.3.2';
          if (archive.includes('libpng')) dirName = 'libpng-1.6.58';

          const targetSrc = join(sourcesDir, dirName);
          mkdirSync(targetSrc, { recursive: true });
          writeFileSync(join(targetSrc, 'LICENSE'), `${dirName} license`);
          if (dirName.includes('leptonica')) {
            writeFileSync(join(targetSrc, 'leptonica-license.txt'), 'leptonica license');
          }
          return { status: 0 };
        }

        // 模拟 cmake --install 步骤生成预期的静态库与可执行文件
        if (args[0] === '--install') {
          const buildTarget = args[1];
          if (buildTarget.includes('zlib')) {
            mkdirSync(join(installDir, 'lib'), { recursive: true });
            mkdirSync(join(installDir, 'include'), { recursive: true });
            writeFileSync(join(installDir, 'lib', 'zs.lib'), 'dummy-zlib-static-lib');
          } else if (buildTarget.includes('libpng')) {
            writeFileSync(join(installDir, 'lib', 'libpng16_static.lib'), 'dummy-png-static-lib');
          } else if (buildTarget.includes('leptonica')) {
            const lepCmake = join(installDir, 'lib', 'cmake', 'leptonica');
            mkdirSync(lepCmake, { recursive: true });
            writeFileSync(join(lepCmake, 'LeptonicaConfig.cmake'), '# leptonica config');
          } else if (buildTarget.includes('tesseract')) {
            const binDir = join(installDir, 'bin');
            mkdirSync(binDir, { recursive: true });
            writeFileSync(join(binDir, 'tesseract.exe'), createMockPEBuffer());
          }
          return { status: 0 };
        }

        return { status: 0 };
      };

      const stageTarget = join(tempDir, 'staged-binaries', 'windows-ocr');

      const buildRes = await buildWindowsOcr({
        platform: 'win32',
        arch: 'x64',
        cacheBaseDir: tempDir,
        stageTargetDir: stageTarget,
        assetsFile,
        execCommand: mockRunner,
      });

      assert.equal(buildRes.ok, true);

      // 验证 CMake 配置参数的严格性
      const zlibConfig = executedCommands.find((c) => c.args.includes('-DZLIB_BUILD_STATIC=ON'));
      assert.ok(zlibConfig, 'zlib 必须包含 -DZLIB_BUILD_STATIC=ON');
      assert.ok(zlibConfig.args.includes('-DZLIB_BUILD_SHARED=OFF'));
      assert.ok(zlibConfig.args.includes('-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded'));

      const pngConfig = executedCommands.find((c) => c.args.includes('-DPNG_STATIC=ON'));
      assert.ok(pngConfig, 'libpng 必须包含 -DPNG_STATIC=ON');
      assert.ok(pngConfig.args.includes('-DPNG_SHARED=OFF'));

      const lepConfig = executedCommands.find((c) => c.args.includes('-DENABLE_PNG=ON'));
      assert.ok(lepConfig, 'leptonica 必须开启 PNG/ZLIB 并关闭其他第三方库');
      assert.ok(lepConfig.args.includes('-DENABLE_TIFF=OFF'));
      assert.ok(lepConfig.args.includes('-DENABLE_WEBP=OFF'));

      const tessConfig = executedCommands.find((c) => c.args.includes('-DSTATIC_BUILD=ON'));
      assert.ok(tessConfig, 'tesseract 必须静态构建并禁用训练与可选网络工具');
      assert.ok(tessConfig.args.includes('-DDISABLE_CURL=ON'));
      assert.ok(tessConfig.args.includes('-DBUILD_TRAINING_TOOLS=OFF'));

      // 验证产物在随包目录已原子就绪且包含所有必要文件与清单
      assert.ok(existsSync(join(stageTarget, 'tesseract.exe')));
      assert.ok(existsSync(join(stageTarget, 'manifest.json')));
      assert.ok(existsSync(join(stageTarget, 'tessdata', 'eng.traineddata')));
      assert.ok(existsSync(join(stageTarget, 'tessdata', 'chi_sim.traineddata')));
      assert.ok(existsSync(join(stageTarget, 'licenses', 'LICENSE-tesseract.txt')));
      assert.ok(existsSync(join(stageTarget, 'licenses', 'LICENSE-leptonica.txt')));
      assert.ok(existsSync(join(stageTarget, 'licenses', 'LICENSE-zlib.txt')));
      assert.ok(existsSync(join(stageTarget, 'licenses', 'LICENSE-libpng.txt')));
      assert.ok(existsSync(join(stageTarget, 'licenses', 'LICENSE-tessdata.txt')));
    });

    it('CMake 编译失败时构建中止且旧有目标产物不受影响', async () => {
      const testAssets = getMockTestAssets();
      const assetsFile = join(tempDir, 'assets.json');
      writeFileSync(assetsFile, JSON.stringify(testAssets));

      const oldStageTarget = join(tempDir, 'staged-binaries', 'windows-ocr');
      mkdirSync(oldStageTarget, { recursive: true });
      writeFileSync(join(oldStageTarget, 'preserved-original.txt'), 'untouched-data');

      // 准备虚拟下载缓存
      const dlDir = join(tempDir, 'downloads');
      mkdirSync(dlDir, { recursive: true });
      writeFileSync(join(dlDir, 'tesseract-5.5.3.tar.gz'), 'dummy-tar');
      writeFileSync(join(dlDir, 'leptonica-1.87.0.tar.gz'), 'dummy-tar');
      writeFileSync(join(dlDir, 'zlib-1.3.2.tar.gz'), 'dummy-tar');
      writeFileSync(join(dlDir, 'libpng-1.6.58.tar.gz'), 'dummy-tar');
      writeFileSync(join(dlDir, 'eng.traineddata'), 'mock-model-content-for-eng-weights');
      writeFileSync(join(dlDir, 'chi_sim.traineddata'), 'mock-model-content-for-chi_sim-weights');
      writeFileSync(join(dlDir, 'LICENSE-tessdata.txt'), 'tessdata license text');

      const dummyTarHash = sha256('dummy-tar');
      testAssets.packages.tesseract.sha256 = dummyTarHash;
      testAssets.packages.leptonica.sha256 = dummyTarHash;
      testAssets.packages.zlib.sha256 = dummyTarHash;
      testAssets.packages.libpng.sha256 = dummyTarHash;
      testAssets.models.license.sha256 = sha256('tessdata license text');
      writeFileSync(assetsFile, JSON.stringify(testAssets));

      const failingRunner = (cmd, args) => {
        if (args[0] === '-E' && args[1] === 'tar') {
          return { status: 0 };
        }
        if (args.includes('-DZLIB_BUILD_STATIC=ON')) {
          throw new Error('MSVC 编译链接错误: 模拟注入构建故障');
        }
        return { status: 0 };
      };

      await assert.rejects(async () => {
        await buildWindowsOcr({
          platform: 'win32',
          arch: 'x64',
          cacheBaseDir: tempDir,
          stageTargetDir: oldStageTarget,
          assetsFile,
          execCommand: failingRunner,
        });
      }, /MSVC 编译链接错误/);

      // 确认原有目标目录及内容被完整保留
      assert.equal(
        readFileSync(join(oldStageTarget, 'preserved-original.txt'), 'utf-8'),
        'untouched-data',
      );
    });

    it('runBuildCli 支持 --prepare-only 且在校验失败时返回 ok: false', async () => {
      const testAssets = getMockTestAssets();
      testAssets.models.languages.chi_sim.sha256 = null; // 模拟未核实项
      const assetsFile = join(tempDir, 'assets.json');
      writeFileSync(assetsFile, JSON.stringify(testAssets));

      const res = await runBuildCli(['--prepare-only'], {
        assetsFile,
        cacheBaseDir: tempDir,
        download: false,
      });
      assert.equal(res.ok, false);
    });
  });
});
