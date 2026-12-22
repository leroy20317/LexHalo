import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const LOCAL_SCRIPT = join(process.cwd(), 'scripts/pack-macos-local.sh');
const CI_SCRIPT = join(process.cwd(), 'scripts/pack-macos-ci.sh');
const LOCAL_PIN = 'EA0286C0445F38EC4669F75746FF4AE798B532A8';
const CI_PIN = '0123456789ABCDEF0123456789ABCDEF01234567';
const CERTIFICATE = Buffer.from('fixture-pkcs12').toString('base64');
const fixtures = [];

function executable(path, lines) {
  writeFileSync(path, `${lines.join('\n')}\n`);
  chmodSync(path, 0o755);
}

function createFixtureBase(prefix, dirs) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  fixtures.push(root);
  const bin = join(root, 'mock-bin');
  const temp = join(root, 'tmp');
  for (const path of [
    bin,
    temp,
    join(root, 'scripts'),
    join(root, 'node_modules/.bin'),
    ...dirs(root),
  ]) {
    mkdirSync(path, { recursive: true });
  }
  return { root, bin, temp };
}

afterEach(() => {
  for (const root of fixtures.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('macOS local package script', { skip: process.platform !== 'darwin' }, () => {
  function localFixture() {
    const { root, bin, temp } = createFixtureBase('lexhalo-pack-script-', (r) => [
      join(r, 'src-tauri/binaries'),
      join(r, 'src-tauri/target/debug/bundle/macos'),
    ]);
    const output = join(root, 'artifacts/macos');
    cpSync(LOCAL_SCRIPT, join(root, 'scripts/pack-macos-local.sh'));
    executable(join(root, 'scripts/verify-macos-desktop.sh'), [
      '#!/bin/sh',
      'test -x "$1/Contents/MacOS/lexhalo" && test -x "$1/Contents/MacOS/ocr-helper"',
      'if [ "${MOCK_VERIFY_FAIL_FINAL:-0}" = 1 ] && echo "$1" | grep -q /artifacts/macos/; then exit 1; fi',
    ]);
    executable(join(bin, 'rustc'), ['#!/bin/sh', 'echo host: aarch64-apple-darwin']);
    executable(join(bin, 'security'), [
      '#!/bin/sh',
      `echo '  1) ${LOCAL_PIN} "LexHalo Local Codesign"'`,
    ]);
    executable(join(bin, 'cargo'), [
      '#!/bin/sh',
      'if [ "${MOCK_CARGO_FAIL:-0}" = 1 ]; then exit 1; fi',
      'mkdir -p binaries',
      'for helper in ocr-helper reading-helper media-helper; do',
      '  test "${MOCK_SIDECAR_MISSING:-}" = "$helper" && continue',
      '  printf helper > "binaries/$helper-aarch64-apple-darwin"',
      '  chmod +x "binaries/$helper-aarch64-apple-darwin"',
      'done',
      'exit 0',
    ]);
    executable(join(root, 'node_modules/.bin/tauri'), [
      '#!/bin/sh',
      'if [ "${MOCK_TAURI_FAIL:-0}" = 1 ]; then exit 1; fi',
      'root="$(cd "$(dirname "$0")/../.." && pwd)"',
      'app="$root/src-tauri/target/debug/bundle/macos/LexHalo.app"',
      'mkdir -p "$app/Contents/MacOS"',
      'touch "${TMPDIR}/build-complete"',
      'printf plist > "$app/Contents/Info.plist"',
      'printf main > "$app/Contents/MacOS/lexhalo"',
      'for helper in ocr-helper reading-helper media-helper; do',
      '  test "${MOCK_BUNDLE_MISSING:-}" = "$helper" && continue',
      '  printf helper > "$app/Contents/MacOS/$helper"',
      '  chmod +x "$app/Contents/MacOS/$helper"',
      'done',
      'printf engine > "$app/Contents/MacOS/lexhalo-engine"',
      'chmod +x "$app/Contents/MacOS/lexhalo" "$app/Contents/MacOS/ocr-helper" "$app/Contents/MacOS/lexhalo-engine"',
    ]);
    executable(join(bin, 'codesign'), ['#!/bin/sh', 'exit 0']);
    executable(join(bin, 'pgrep'), [
      '#!/bin/sh',
      'case "${MOCK_PGREP_MODE:-none}" in',
      'fixed) case "$*" in *artifacts/macos/*/Contents/MacOS/lexhalo*) exit 0;; esac;;',
      'old) case "$*" in *artifacts/macos/*/Contents/MacOS/lexhalo*) exit 1;; *lexhalo*) exit 0;; esac;;',
      'second) test -f "$TMPDIR/build-complete"; exit $?;;',
      'esac',
      'test "${MOCK_FIXED_RUNNING:-0}" = 1',
    ]);
    executable(join(bin, 'shasum'), ['#!/bin/sh', 'exec /usr/bin/shasum "$@"']);
    executable(join(bin, 'ditto'), [
      '#!/bin/bash',
      'args=("$@")',
      'dest="${args[$#-1]}"; case "$dest" in "$MOCK_ROOT"/*) ;; *) echo "outside fixture: $dest" >&2; exit 97;; esac',
      'if [ "${MOCK_DITTO_FAIL:-0}" = copy ]; then exit 1; fi',
      'rm -rf "$2"; cp -R "$1" "$2"',
    ]);
    executable(join(bin, 'hdiutil'), [
      '#!/bin/bash',
      'cmd="$1"; shift',
      'case "$cmd" in',
      'create)',
      '  if [ "${MOCK_HDIUTIL_FAIL:-}" = create ]; then exit 32; fi',
      '  src=""',
      '  args=("$@")',
      '  for ((i=0; i<${#args[@]}; i++)); do',
      '    if [ "${args[$i]}" = "-srcfolder" ]; then src="${args[$((i+1))]}"; fi',
      '  done',
      '  test -d "$src/LexHalo.app" && [ "$(readlink "$src/Applications")" = "/Applications" ] || exit 33',
      '  dest="${args[$#-1]}"',
      '  case "$dest" in "$MOCK_ROOT"/*) ;; *) echo "outside fixture: $dest" >&2; exit 97;; esac',
      '  printf "dmg:%s\\n" "$src" > "$dest"',
      '  ;;',
      'verify)',
      '  if [ "${MOCK_HDIUTIL_FAIL:-}" = verify ]; then exit 34; fi',
      '  test -f "${@: -1}" || exit 35',
      '  ;;',
      'esac',
    ]);
    writeFileSync(join(root, 'src-tauri/.codesign-identity'), 'LexHalo Local Codesign\n');
    writeFileSync(join(root, 'src-tauri/macos-signing-certificate.sha1'), `${LOCAL_PIN}\n`);
    return { root, bin, output, temp };
  }

  function runLocal(f, extra = {}) {
    rmSync(join(f.temp, 'build-complete'), { force: true });
    return spawnSync(join(f.root, 'scripts/pack-macos-local.sh'), {
      cwd: f.root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${f.bin}:${process.env.PATH}`,
        TMPDIR: f.temp,
        MOCK_ROOT: f.root,
        ...extra,
      },
    });
  }

  function seedLocal(f) {
    const app = join(f.output, 'LexHalo.app/Contents/MacOS');
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, 'lexhalo'), 'old-app');
    chmodSync(join(app, 'lexhalo'), 0o755);
    writeFileSync(join(app, 'ocr-helper'), 'old-helper');
    chmodSync(join(app, 'ocr-helper'), 0o755);
    writeFileSync(join(f.output, 'LexHalo-macOS-arm64.dmg'), 'old-dmg');
    writeFileSync(join(f.output, 'SHA256SUMS'), 'old-sums');
  }

  it('publishes only the fixed outputs and never writes an install or registry config', () => {
    const f = localFixture();
    assert.equal(runLocal(f).status, 0);
    assert.deepEqual(readdirSync(f.output).sort(), [
      'LexHalo-macOS-arm64.dmg',
      'LexHalo.app',
      'SHA256SUMS',
    ]);
    assert.equal(
      readFileSync(join(f.output, 'LexHalo.app/Contents/MacOS/lexhalo'), 'utf8'),
      'main',
    );
    assert.equal(existsSync(join(f.root, 'Applications')), false);
    assert.equal(existsSync(join(f.root, 'src-tauri/.cargo')), false);
    const sums = readFileSync(join(f.output, 'SHA256SUMS'), 'utf8').trim().split('\n');
    assert.deepEqual(
      sums.map((line) => line.split('  ')[1]),
      [
        'LexHalo-macOS-arm64.dmg',
        'LexHalo.app/Contents/MacOS/lexhalo',
        'LexHalo.app/Contents/MacOS/ocr-helper',
        'LexHalo.app/Contents/MacOS/reading-helper',
        'LexHalo.app/Contents/MacOS/media-helper',
        'LexHalo.app/Contents/MacOS/lexhalo-engine',
      ],
    );
    assert.equal(
      spawnSync('/usr/bin/shasum', ['-a', '256', '-c', 'SHA256SUMS'], { cwd: f.output }).status,
      0,
    );
    assert.equal(
      existsSync(join(f.root, 'src-tauri/target/debug/bundle/macos/LexHalo.app')),
      false,
    );
    assert.deepEqual(
      readdirSync(f.temp).filter((name) => name.startsWith('lexhalo-')),
      [],
    );
  });

  it('refuses a running fixed package without overwriting the existing bundle', () => {
    const f = localFixture();
    seedLocal(f);
    const result = runLocal(f, { MOCK_PGREP_MODE: 'fixed' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /fixed package is running/);
    assert.equal(
      readFileSync(join(f.output, 'LexHalo.app/Contents/MacOS/lexhalo'), 'utf8'),
      'old-app',
    );
  });

  for (const { name, failure } of [
    { name: 'missing sidecar reading-helper', failure: { MOCK_SIDECAR_MISSING: 'reading-helper' } },
    { name: 'final verification failure', failure: { MOCK_VERIFY_FAIL_FINAL: '1' } },
  ]) {
    it(`preserves the current fixed package and cleans staging on failure: ${name}`, () => {
      const f = localFixture();
      seedLocal(f);
      const tracked = [
        'LexHalo.app/Contents/MacOS/lexhalo',
        'LexHalo-macOS-arm64.dmg',
        'SHA256SUMS',
      ];
      const before = tracked.map((path) => readFileSync(join(f.output, path)));
      assert.notEqual(runLocal(f, failure).status, 0);
      assert.deepEqual(
        tracked.map((path) => readFileSync(join(f.output, path))),
        before,
      );
      assert.deepEqual(
        readdirSync(f.temp).filter((name) => name.startsWith('lexhalo-')),
        [],
      );
    });
  }
});

describe('macOS CI certificate signing contract', { skip: process.platform === 'win32' }, () => {
  function ciFixture() {
    const { root, bin, temp } = createFixtureBase('lexhalo-ci-signing-', (r) => [
      join(r, 'runner-temp'),
      join(r, 'src-tauri/binaries'),
      join(r, 'src-tauri/target/release/bundle/macos'),
    ]);
    const runnerTemp = join(root, 'runner-temp');
    const logPath = join(root, 'mock.log');

    cpSync(CI_SCRIPT, join(root, 'scripts/pack-macos-ci.sh'));
    writeFileSync(join(root, 'src-tauri/macos-signing-certificate.sha1'), `${CI_PIN}\n`);

    executable(join(root, 'scripts/verify-macos-desktop.sh'), [
      '#!/bin/sh',
      'app="$1"',
      'for binary in lexhalo ocr-helper reading-helper media-helper lexhalo-engine; do',
      '  test -x "$app/Contents/MacOS/$binary" || exit 1',
      'done',
      'if [ "${MOCK_VERIFY_CERT_MISMATCH:-0}" = 1 ]; then exit 42; fi',
      'echo "verify pin=$(tr -d "\\r\\n" < "$MOCK_ROOT/src-tauri/macos-signing-certificate.sha1")" >> "$MOCK_LOG"',
    ]);
    executable(join(bin, 'rustc'), ['#!/bin/sh', 'echo host: aarch64-apple-darwin']);
    executable(join(bin, 'sudo'), ['#!/bin/sh', 'test "$1" = -n && shift', 'exec "$@"']);
    executable(join(bin, 'security'), [
      '#!/usr/bin/env bash',
      'printf "security %s\\n" "$*" >> "$MOCK_LOG"',
      'case "$1" in',
      'create-keychain) keychain="${@: -1}"; : > "$keychain" ;;',
      'delete-keychain) keychain="$2"; rm -f "$keychain" ;;',
      'import) if [ "${MOCK_SECURITY_IMPORT_FAIL:-0}" = 1 ]; then exit 31; fi ;;',
      'find-certificate) printf "%s\\n" "-----BEGIN CERTIFICATE-----" fixture "-----END CERTIFICATE-----" ;;',
      'find-identity) identity_pin="${MOCK_SECURITY_IDENTITY_PIN:-$MOCK_CERT_PIN}"; echo "  1) $identity_pin \\"LexHalo CI Codesign\\"" ;;',
      'list-keychains) if [[ " $* " != *" -s "* ]]; then printf \'    "%s"\\n\' "/fixture/login.keychain-db"; fi ;;',
      'esac',
    ]);
    executable(join(bin, 'openssl'), [
      '#!/bin/sh',
      'if [ "$1" = x509 ]; then echo "sha1 Fingerprint=${MOCK_CERT_FINGERPRINT:-$MOCK_CERT_PIN}"; else exec /usr/bin/openssl "$@"; fi',
    ]);
    executable(join(bin, 'codesign'), [
      '#!/usr/bin/env bash',
      'printf "codesign %q " "$@" >> "$MOCK_LOG"; printf "\\n" >> "$MOCK_LOG"',
      'if [[ " $* " == *" --remove-signature "* ]]; then rm -f "${@: -1}.mock-signature"; exit 0; fi',
      'if [[ " $* " == *" --sign "* || " $* " == *" --sign="* ]]; then',
      '  [[ "${MOCK_CODESIGN_FAIL:-0}" != 1 ]] || exit 23',
      '  target="${@: -1}"',
      '  printf "%s\\n" "$*" > "$target.mock-signature"',
      '  exit 0',
      'fi',
      'if [[ "${MOCK_CODESIGN_VERIFY_FAIL:-0}" = 1 ]]; then exit 24; fi',
      'exit 0',
    ]);
    executable(join(root, 'node_modules/.bin/tauri'), [
      '#!/bin/sh',
      'printf "tauri build\\n" >> "$MOCK_LOG"',
      'test "${MOCK_TAURI_FAIL:-0}" = 1 && exit 26',
      'test -z "${MACOS_SIGNING_CERTIFICATE:-}" && test -z "${MACOS_SIGNING_PASSWORD:-}" || exit 27',
      'root="$(cd "$(dirname "$0")/../.." && pwd)"',
      'app="$root/src-tauri/target/release/bundle/macos/LexHalo.app"',
      'mkdir -p "$app/Contents/MacOS"',
      'printf plist > "$app/Contents/Info.plist"',
      'for binary in lexhalo ocr-helper reading-helper media-helper lexhalo-engine; do',
      '  printf binary > "$app/Contents/MacOS/$binary"',
      '  chmod +x "$app/Contents/MacOS/$binary"',
      'done',
    ]);
    executable(join(bin, 'ditto'), [
      '#!/usr/bin/env bash',
      'args=("$@")',
      'rm -rf -- "${args[1]}"; cp -R "${args[0]}" "${args[1]}"',
    ]);
    executable(join(bin, 'hdiutil'), [
      '#!/usr/bin/env bash',
      'printf "hdiutil %s\\n" "$*" >> "$MOCK_LOG"',
      'cmd="$1"; shift',
      'case "$cmd" in',
      'create)',
      '  test "${MOCK_HDIUTIL_FAIL:-}" != "create" || exit 32',
      '  src=""',
      '  args=("$@")',
      '  for ((i=0; i<${#args[@]}; i++)); do',
      '    if [[ "${args[$i]}" = "-srcfolder" ]]; then src="${args[$((i+1))]}"; fi',
      '  done',
      '  test -d "$src/LexHalo.app" && test "$(readlink "$src/Applications")" = "/Applications" || exit 33',
      '  dest="${args[$#-1]}"',
      '  printf "dmg:%s\\n" "$src" > "$dest"',
      '  ;;',
      'verify)',
      '  test "${MOCK_HDIUTIL_FAIL:-}" != "verify" || exit 34',
      '  test -f "${@: -1}" || exit 35',
      '  ;;',
      'esac',
    ]);
    executable(join(bin, 'shasum'), ['#!/bin/sh', 'exec /usr/bin/shasum "$@"']);

    return { root, bin, logPath, runnerTemp, temp, output: join(root, 'artifacts/macos-ci') };
  }

  function runCi(f, extra = {}) {
    return spawnSync('bash', [join(f.root, 'scripts/pack-macos-ci.sh')], {
      cwd: f.root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${f.bin}:${process.env.PATH}`,
        TMPDIR: f.temp,
        RUNNER_TEMP: f.runnerTemp,
        RUNNER_ENVIRONMENT: 'github-hosted',
        MOCK_ROOT: f.root,
        MOCK_LOG: f.logPath,
        MOCK_CERT_PIN: CI_PIN,
        MACOS_SIGNING_CERTIFICATE: CERTIFICATE,
        MACOS_SIGNING_PASSWORD: 'fixture-password',
        ...extra,
      },
    });
  }

  function readLog(f) {
    return existsSync(f.logPath) ? readFileSync(f.logPath, 'utf8') : '';
  }

  function assertTemporaryKeychainLifecycle(f) {
    const output = readLog(f);
    assert.ok(output.includes('security create-keychain'));
    assert.ok(output.includes('security delete-keychain'));
    assert.ok(output.includes('security list-keychains -d user -s'));
    assert.ok(output.includes('security list-keychains -d user -s /fixture/login.keychain-db'));
    assert.ok(output.includes('security add-trusted-cert -d -r trustRoot -p codeSign -k'));
    assert.ok(!output.includes('remove-trusted-cert'));
    assert.ok(!output.includes('authorizationdb'));
    assert.ok(!output.includes('default-keychain'));
    assert.ok(!output.includes('/Library/Keychains/System'));
    const keychainIndex = output.indexOf('security create-keychain');
    const preflightIndex = output.indexOf('codesign --force');
    const buildIndex = output.indexOf('tauri build');
    assert.ok(preflightIndex > keychainIndex);
    assert.ok(output.indexOf('security list-keychains -d user -s') < preflightIndex);
    assert.ok(
      output.lastIndexOf('security list-keychains -d user -s') <
        output.indexOf('security delete-keychain'),
    );
    if (buildIndex >= 0) {
      assert.ok(preflightIndex < buildIndex);
      assert.ok(output.indexOf('security lock-keychain') < buildIndex);
      assert.ok(output.lastIndexOf('security unlock-keychain') > buildIndex);
    }
  }

  it('signs every shipped executable with the pinned certificate and publishes the fixed outputs', () => {
    const f = ciFixture();
    const result = runCi(f);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(readdirSync(f.output).sort(), ['LexHalo-macOS-arm64.dmg', 'SHA256SUMS']);
    assert.equal(
      spawnSync('/usr/bin/shasum', ['-a', '256', '-c', 'SHA256SUMS'], { cwd: f.output }).status,
      0,
    );
    const sums = readFileSync(join(f.output, 'SHA256SUMS'), 'utf8').trim().split('\n');
    assert.deepEqual(
      sums.map((line) => line.split('  ')[1]),
      ['LexHalo-macOS-arm64.dmg'],
    );
    const codesignLog = readLog(f);
    for (const binary of [
      'lexhalo',
      'ocr-helper',
      'reading-helper',
      'media-helper',
      'lexhalo-engine',
    ]) {
      assert.ok(codesignLog.includes(`/Contents/MacOS/${binary}`));
    }
    assert.ok(codesignLog.includes('/LexHalo.app '));
    assert.ok(codesignLog.includes('hdiutil create'));
    assert.ok(codesignLog.includes('hdiutil verify'));
    assert.ok(codesignLog.includes('/LexHalo-macOS-arm64.dmg'));
    assert.ok(codesignLog.includes(CI_PIN));
    assert.ok(codesignLog.includes('--requirements'));
    assert.ok(codesignLog.includes('certificate'));
    assert.ok(!(result.stdout + result.stderr).includes(CERTIFICATE));
    assert.ok(!(result.stdout + result.stderr).includes('fixture-password'));
    assertTemporaryKeychainLifecycle(f);
    assert.equal(
      readFileSync(join(f.root, 'src-tauri/macos-signing-certificate.sha1'), 'utf8'),
      `${CI_PIN}\n`,
    );
    assert.deepEqual(readdirSync(f.runnerTemp), []);
  });

  it('rejects a certificate that does not satisfy the pinned test requirement', () => {
    const f = ciFixture();
    const result = runCi(f, {
      MOCK_CERT_FINGERPRINT: 'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF',
    });
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(f.output), false);
    assert.deepEqual(readdirSync(f.runnerTemp), []);
  });

  it('removes the temporary keychain and private certificate material after signing failure', () => {
    const f = ciFixture();
    const result = runCi(f, { MOCK_CODESIGN_FAIL: '1' });
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(f.output), false);
    assert.deepEqual(readdirSync(f.runnerTemp), []);
    assert.ok(readLog(f).includes('delete-keychain'));
    assertTemporaryKeychainLifecycle(f);
    const privateNames = readdirSync(f.runnerTemp, { recursive: true }).map(String);
    assert.equal(
      privateNames.some((name) => /pkcs|p12|keychain|private/i.test(name)),
      false,
    );
  });
});
