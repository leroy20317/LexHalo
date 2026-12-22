import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const ROOT = resolve(import.meta.dirname, '..');
const readJson = (path) => JSON.parse(readFileSync(join(ROOT, path), 'utf8'));
const conf = readJson('src-tauri/tauri.windows.conf.json');
const scriptPath = join(ROOT, 'scripts', 'verify-windows.ps1');
const require = createRequire(import.meta.resolve('eslint'));
const Ajv = require('ajv');
const psQuote = (value) => "'" + value.replaceAll("'", "''") + "'";

function runPowerShell(code) {
  const executable = process.env.PWSH_EXECUTABLE || 'powershell.exe';
  const result = spawnSync(
    executable,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', code],
    {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 60000,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

const parsedScript = `
$ErrorActionPreference = 'Stop'
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(${psQuote(scriptPath)}, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw ($parseErrors.Message -join '; ') }
`;
const functionsOnly =
  parsedScript +
  `
$RepoRoot = ${psQuote(ROOT)}
Set-Location $RepoRoot
$definitions = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false) | ForEach-Object { $_.Extent.Text }
. ([scriptblock]::Create(($definitions -join [System.Environment]::NewLine)))
`;

describe('Windows 安装配置与更新权限契约', () => {
  it('安装配置通过当前 Tauri schema，并保持当前用户、中文和离线资源映射', () => {
    const schema = readJson('node_modules/@tauri-apps/cli/config.schema.json');
    const validate = new Ajv({ allErrors: true }).compile({
      $ref: '#/definitions/NsisConfig',
      definitions: schema.definitions,
    });
    const nsis = conf.bundle.windows.nsis;
    assert.ok(validate(nsis), JSON.stringify(validate.errors));
    assert.equal(nsis.installMode, 'currentUser');
    assert.deepEqual(nsis.languages, ['SimpChinese']);
    assert.equal(nsis.template, 'windows/installer.nsi');
    assert.ok(existsSync(join(ROOT, 'src-tauri', nsis.template)));
    assert.deepEqual(conf.bundle.targets, ['nsis']);
    assert.equal(conf.bundle.resources['binaries/windows-ocr/'], 'windows-ocr/');
    for (const icon of [nsis.installerIcon, nsis.uninstallerIcon]) {
      assert.ok(existsSync(join(ROOT, 'src-tauri', icon)));
      const bytes = readFileSync(join(ROOT, 'src-tauri', icon));
      assert.equal(bytes.readUInt32LE(0), 0x00010000);
    }
  });

  it('发布页打开与自动更新安装权限仅授予设置窗口', () => {
    for (const perm of ['allow-open-app-update-release', 'allow-download-and-install-app-update']) {
      const granting = readdirSync(join(ROOT, 'src-tauri/capabilities'))
        .filter((name) => name.endsWith('.json'))
        .map((name) => readJson('src-tauri/capabilities/' + name))
        .filter((cap) => cap.permissions.includes(perm));
      assert.equal(granting.length, 1, perm);
      assert.deepEqual(granting[0].windows, ['settings'], perm);
    }
  });
});

describe('Windows PowerShell 阶段行为', { skip: process.platform !== 'win32' }, () => {
  it('使用系统 PowerShell 解析脚本并报告语法错误', () => {
    runPowerShell(parsedScript);
  });

  it('OCR 阶段先构建再离线准备', () => {
    runPowerShell(
      functionsOnly +
        `
$global:Calls = [System.Collections.Generic.List[string]]::new()
function node { $global:Calls.Add(($args -join ' ')); $global:LASTEXITCODE = 0 }
Invoke-Ocr
if ($global:Calls.Count -ne 2) { throw 'OCR command count differs' }
if ($global:Calls[0] -ne 'scripts/build-windows-ocr.mjs') { throw 'Build must run first' }
if ($global:Calls[1] -ne 'scripts/prepare-windows-ocr.mjs') { throw 'Prepare must run second' }
`,
    );
  });

  it('前端格式检查失败时不继续执行 Rust 格式检查', () => {
    runPowerShell(
      functionsOnly +
        `
$global:CargoCalled = $false
function pnpm { $global:LASTEXITCODE = 27 }
function cargo { $global:CargoCalled = $true; $global:LASTEXITCODE = 0 }
$failed = $false
try { Invoke-Format } catch { $failed = $true }
if (-not $failed) { throw 'Format failure was ignored' }
if ($global:CargoCalled) { throw 'Cargo ran after failure' }
`,
    );
  });
});
