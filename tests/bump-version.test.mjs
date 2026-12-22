import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { it } from 'node:test';
import { bumpVersion, parseArgs } from '../scripts/bump-version.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const productVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const script = join(root, 'scripts/bump-version.mjs');
const metadata = [
  'package.json',
  'extension/package.json',
  'extension/manifest.json',
  'packages/browser-contract/package.json',
  'src-tauri/Cargo.toml',
  'src-tauri/Cargo.lock',
];

function createFixture(context) {
  const fixture = mkdtempSync(join(tmpdir(), 'lexhalo-bump-version-'));
  context.after(() => rmSync(fixture, { recursive: true, force: true }));
  mkdirSync(join(fixture, 'scripts'));
  for (const relativePath of metadata) {
    const target = join(fixture, relativePath);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(root, relativePath), target);
    const content = readFileSync(target, 'utf8');
    const current = productVersion.replaceAll('.', '\\.');
    const pattern = relativePath.endsWith('.json')
      ? new RegExp(`("version"\\s*:\\s*")${current}(")`)
      : new RegExp(`(name = "lexhalo"\\r?\\n(?:#.*\\r?\\n)*version = ")${current}(")`, 'm');
    writeFileSync(target, content.replace(pattern, '$10.1.0$2'));
  }
  cpSync(script, join(fixture, 'scripts/bump-version.mjs'));
  return fixture;
}

function runCli(fixture, ...args) {
  return execFileSync(process.execPath, [join(fixture, 'scripts/bump-version.mjs'), ...args], {
    stdio: 'pipe',
    encoding: 'utf8',
  });
}

function snapshot(fixture) {
  return metadata.map((relativePath) => [
    relativePath,
    readFileSync(join(fixture, relativePath), 'utf8'),
  ]);
}

function assertVersion(fixture, version) {
  for (const relativePath of metadata.slice(0, 4)) {
    assert.equal(JSON.parse(readFileSync(join(fixture, relativePath), 'utf8')).version, version);
  }
  assert.match(
    readFileSync(join(fixture, 'src-tauri/Cargo.toml'), 'utf8'),
    new RegExp(`name = "lexhalo"\\r?\\n(?:#.*\\r?\\n)*version = "${version}"`),
  );
  assert.match(
    readFileSync(join(fixture, 'src-tauri/Cargo.lock'), 'utf8'),
    new RegExp(`name = "lexhalo"\\r?\\nversion = "${version}"`),
  );
}

function assertJsonFieldsPreserved(before, after, current, next) {
  const normalize = (content, version) =>
    content.replace(
      new RegExp(`("version"\\s*:\\s*")${version}(")`),
      (_match, prefix, suffix) => `${prefix}<version>${suffix}`,
    );
  assert.equal(normalize(before, current), normalize(after, next));
}

it('按稳定 SemVer 递增版本', () => {
  assert.equal(bumpVersion('0.1.0', 'patch'), '0.1.1');
  assert.equal(bumpVersion('0.1.0', 'minor'), '0.2.0');
  assert.equal(bumpVersion('0.1.0', 'major'), '1.0.0');
});

it('解析显式版本、递增选项和 dry-run', () => {
  assert.deepEqual(parseArgs(['--dry-run', '1.0.0']), {
    help: false,
    kind: null,
    version: '1.0.0',
    dryRun: true,
  });
  assert.deepEqual(parseArgs(['--minor']), {
    help: false,
    kind: 'minor',
    version: null,
    dryRun: false,
  });
  assert.throws(() => parseArgs(['1.0.0', '--patch']), /不能同时使用/);
  assert.throws(() => parseArgs(['--patch', '--minor']), /只能指定一种/);
});

it('通过 CLI 同步六个版本入口并支持指定版本和三种递增方式', (context) => {
  for (const [option, version] of [
    ['1.0.0', '1.0.0'],
    ['--patch', '0.1.1'],
    ['--minor', '0.2.0'],
    ['--major', '1.0.0'],
  ]) {
    const fixture = createFixture(context);
    const before = snapshot(fixture);
    runCli(fixture, option);
    assertVersion(fixture, version);
    const after = snapshot(fixture);
    for (let index = 0; index < 4; index += 1) {
      assertJsonFieldsPreserved(before[index][1], after[index][1], '0.1.0', version);
    }
  }
});

it('dry-run 和校验失败均保持临时 fixture 原文件', (context) => {
  const dryRunFixture = createFixture(context);
  const beforeDryRun = snapshot(dryRunFixture);
  runCli(dryRunFixture, '--dry-run', '1.0.0');
  assert.deepEqual(snapshot(dryRunFixture), beforeDryRun);

  const invalidFixture = createFixture(context);
  const beforeInvalid = snapshot(invalidFixture);
  assert.throws(() => runCli(invalidFixture, '1.0'), /稳定 SemVer/);
  assert.deepEqual(snapshot(invalidFixture), beforeInvalid);

  const inconsistentFixture = createFixture(context);
  const inconsistentManifest = join(inconsistentFixture, 'extension/manifest.json');
  const manifest = JSON.parse(readFileSync(inconsistentManifest, 'utf8'));
  manifest.version = '9.9.9';
  writeFileSync(inconsistentManifest, `${JSON.stringify(manifest, null, 2)}\n`);
  const beforeInconsistent = snapshot(inconsistentFixture);
  assert.throws(() => runCli(inconsistentFixture, '1.0.0'), /版本不一致/);
  assert.deepEqual(snapshot(inconsistentFixture), beforeInconsistent);
});

it('写入中途失败后恢复所有版本入口', (context) => {
  const fixture = createFixture(context);
  const before = snapshot(fixture);
  const preload = join(fixture, 'fail-write.mjs');
  writeFileSync(
    preload,
    `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const write = fs.writeFileSync;
let writes = 0;
fs.writeFileSync = (path, content, ...options) => {
  writes += 1;
  if (writes === 3) {
    write(path, content.slice(0, 10), ...options);
    throw new Error('受控写入失败');
  }
  return write(path, content, ...options);
};
syncBuiltinESMExports();
`,
  );
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          '--import',
          pathToFileURL(preload).href,
          join(fixture, 'scripts/bump-version.mjs'),
          '1.0.0',
        ],
        { stdio: 'pipe' },
      ),
    /受控写入失败/,
  );
  assert.deepEqual(snapshot(fixture), before);
});
