#!/usr/bin/env node

import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const stableSemver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const versionFiles = [
  'package.json',
  'extension/package.json',
  'extension/manifest.json',
  'packages/browser-contract/package.json',
  'src-tauri/Cargo.toml',
  'src-tauri/Cargo.lock',
];

function fail(message) {
  throw new Error(message);
}

export function bumpVersion(current, kind) {
  const match = current.match(stableSemver);
  if (!match) fail(`当前版本不是稳定 SemVer，无法自动递增：${current}`);
  let [major, minor, patch] = match.slice(1).map(Number);
  if (kind === 'major') {
    major += 1;
    minor = 0;
    patch = 0;
  } else if (kind === 'minor') {
    minor += 1;
    patch = 0;
  } else {
    patch += 1;
  }
  return `${major}.${minor}.${patch}`;
}

export function parseArgs(argv) {
  let kind = null;
  let version = null;
  let dryRun = false;
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') return { help: true, kind, version, dryRun };
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--patch' || arg === '--minor' || arg === '--major') {
      if (kind) fail('只能指定一种递增：--patch、--minor 或 --major');
      kind = arg.slice(2);
    } else if (arg.startsWith('-')) {
      fail(`未知参数：${arg}`);
    } else if (version) {
      fail(`多余参数：${arg}`);
    } else {
      version = arg;
    }
  }
  if (version && kind) fail('指定版本与递增参数不能同时使用');
  return { help: false, kind, version, dryRun };
}

function assertVersion(version) {
  if (!stableSemver.test(version)) fail(`版本必须是稳定 SemVer：${version}`);
  if (version.split('.').some((part) => Number(part) > 65535)) {
    fail(`插件版本段不能超过 65535：${version}`);
  }
  if (version === '0.0.0') fail('插件版本必须大于 0.0.0');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readVersionFiles() {
  return versionFiles.map((relativePath) => ({
    relativePath,
    path: join(rootDir, relativePath),
    content: readFileSync(join(rootDir, relativePath), 'utf8'),
  }));
}

function replaceVersion(relativePath, content, current, next) {
  if (relativePath.endsWith('.json')) {
    const data = JSON.parse(content);
    if (data.version !== current) fail(`${relativePath} 的版本不一致：${data.version}`);
    const versionPattern = new RegExp(`("version"\\s*:\\s*")${escapeRegExp(current)}(")`);
    const updated = content.replace(versionPattern, `$1${next}$2`);
    if (updated === content) fail(`${relativePath} 缺少当前版本 ${current} 的版本字段`);
    return updated;
  }
  const escapedCurrent = escapeRegExp(current);
  const pattern =
    relativePath === 'src-tauri/Cargo.toml'
      ? new RegExp(`(name = "lexhalo"\\r?\\n(?:#.*\\r?\\n)*version = ")${escapedCurrent}(")`, 'm')
      : new RegExp(`(name = "lexhalo"\\r?\\nversion = ")${escapedCurrent}(")`, 'm');
  const updated = content.replace(pattern, `$1${next}$2`);
  if (updated === content) fail(`${relativePath} 缺少当前版本 ${current} 的本项目版本字段`);
  return updated;
}

export async function updateVersion(next, { dryRun = false } = {}) {
  const files = readVersionFiles();
  const current = JSON.parse(files[0].content).version;
  if (typeof current !== 'string') fail('package.json 的 version 为空');
  assertVersion(current);
  assertVersion(next);
  if (next === current) fail(`版本未变化：${current}`);
  const updates = files.map((file) => ({
    ...file,
    originalContent: file.content,
    content: replaceVersion(file.relativePath, file.content, current, next),
  }));
  if (!dryRun) {
    const written = [];
    try {
      for (const file of updates) {
        written.push(file);
        writeFileSync(file.path, file.content);
      }
    } catch (error) {
      let restoreError;
      for (const file of written.reverse()) {
        try {
          if (readFileSync(file.path, 'utf8') !== file.originalContent) {
            writeFileSync(file.path, file.originalContent);
          }
        } catch (rollbackError) {
          restoreError ??= rollbackError;
        }
      }
      if (restoreError) {
        throw new Error(`版本写入失败且无法完整回滚：${restoreError.message}`, { cause: error });
      }
      throw error;
    }
  }
  return { current, next, updates };
}

function printHelp() {
  console.log(`用法：
  pnpm bump-version                  交互确认，默认中间位 +1
  pnpm bump-version 1.0.0            写入指定稳定版本
  pnpm bump-version --patch          修订号 +1
  pnpm bump-version --minor          中间位 +1，修订号归零
  pnpm bump-version --major          主版本 +1，其余归零
  pnpm bump-version --dry-run ...    只检查并打印，不写文件`);
}

async function promptVersion(current) {
  if (!input.isTTY) fail('非交互环境请直接传入版本');
  const rl = createInterface({ input, output });
  try {
    const suggested = bumpVersion(current, 'minor');
    return (await rl.question(`当前 ${current}，新版本 [${suggested}]：`)).trim() || suggested;
  } finally {
    rl.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(resolve(process.argv[1]))) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
  } else {
    const current = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')).version;
    const next =
      args.version || (args.kind ? bumpVersion(current, args.kind) : await promptVersion(current));
    const result = await updateVersion(next, { dryRun: args.dryRun });
    console.log(`${result.current} -> ${result.next}${args.dryRun ? '（dry-run，未写入）' : ''}`);
  }
}
