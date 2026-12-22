#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CERTIFICATE_SHA1="$(tr -d '[:space:]' < "$ROOT/src-tauri/macos-signing-certificate.sha1")"
BUNDLE="$ROOT/src-tauri/target/release/bundle/macos/LexHalo.app"
OUTPUT="$ROOT/artifacts/macos-ci"
PRIVATE_DIR=""
KEYCHAIN=""
KEYCHAIN_CREATED=0
SEARCH_LIST_CHANGED=0
ORIGINAL_KEYCHAINS=()

fail() {
  echo "pack fail: $*" >&2
  exit 1
}

cleanup() {
  local result=$?
  trap - EXIT
  if [[ "$SEARCH_LIST_CHANGED" == 1 ]]; then
    if ! security list-keychains -d user -s "${ORIGINAL_KEYCHAINS[@]}" >/dev/null 2>&1; then
      echo "pack fail: signing keychain search list restore failed" >&2
      result=1
    fi
  fi
  if [[ "$KEYCHAIN_CREATED" == 1 ]]; then
    if ! security delete-keychain "$KEYCHAIN" >/dev/null 2>&1; then
      echo "pack fail: temporary signing keychain cleanup failed" >&2
      result=1
    fi
  fi
  if [[ -n "$PRIVATE_DIR" ]]; then
    rm -rf -- "$PRIVATE_DIR"
  fi
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

[[ "$CERTIFICATE_SHA1" =~ ^[0-9A-Fa-f]{40}$ ]] || fail "invalid pinned signing certificate"
[[ -n "${MACOS_SIGNING_CERTIFICATE:-}" ]] || fail "MACOS_SIGNING_CERTIFICATE is required"
[[ -n "${MACOS_SIGNING_PASSWORD:-}" ]] || fail "MACOS_SIGNING_PASSWORD is required"
[[ -d "${RUNNER_TEMP:-}" ]] || fail "RUNNER_TEMP must name the runner temporary directory"
[[ "${RUNNER_ENVIRONMENT:-}" == "github-hosted" ]] || fail "GitHub-hosted runner required"
[[ "$(rustc -vV | sed -n 's/^host: //p')" == "aarch64-apple-darwin" ]] || fail "macOS arm64 runner required"

certificate_base64="$MACOS_SIGNING_CERTIFICATE"
certificate_password="$MACOS_SIGNING_PASSWORD"
unset MACOS_SIGNING_CERTIFICATE MACOS_SIGNING_PASSWORD

keychain_list="$(security list-keychains -d user)"
while IFS= read -r keychain_path; do
  ORIGINAL_KEYCHAINS+=("$keychain_path")
done < <(printf '%s\n' "$keychain_list" | sed -e 's/^[[:space:]]*"//' -e 's/"[[:space:]]*$//' -e '/^[[:space:]]*$/d')
SEARCH_LIST_CHANGED=1
PRIVATE_DIR="$(mktemp -d "$RUNNER_TEMP/lexhalo-signing.XXXXXX")"
KEYCHAIN="$PRIVATE_DIR/signing.keychain-db"
printf '%s' "$certificate_base64" | base64 --decode > "$PRIVATE_DIR/signing.p12"
unset certificate_base64
keychain_password="$(openssl rand -hex 32)"
security create-keychain -p "$keychain_password" "$KEYCHAIN" >/dev/null
KEYCHAIN_CREATED=1
security set-keychain-settings -lut 21600 "$KEYCHAIN"
security unlock-keychain -p "$keychain_password" "$KEYCHAIN"
security import "$PRIVATE_DIR/signing.p12" -k "$KEYCHAIN" -P "$certificate_password" \
  -t cert -f pkcs12 -T /usr/bin/codesign >/dev/null
unset certificate_password
rm -f -- "$PRIVATE_DIR/signing.p12"
security find-certificate -p "$KEYCHAIN" > "$PRIVATE_DIR/certificate.pem"
actual_sha1="$(openssl x509 -in "$PRIVATE_DIR/certificate.pem" -noout -fingerprint -sha1 | sed 's/.*=//' | tr -d ':' | tr '[:lower:]' '[:upper:]')"
[[ "$actual_sha1" == "$(printf '%s' "$CERTIFICATE_SHA1" | tr '[:lower:]' '[:upper:]')" ]] || fail "imported certificate does not match the pinned signing identity"
security list-keychains -d user -s "$KEYCHAIN" "${ORIGINAL_KEYCHAINS[@]}"
perl -e 'alarm 15; exec @ARGV' sudo -n security add-trusted-cert -d -r trustRoot -p codeSign \
  -k "$KEYCHAIN" "$PRIVATE_DIR/certificate.pem"
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$keychain_password" "$KEYCHAIN" >/dev/null
identities="$(security find-identity -p codesigning "$KEYCHAIN")"
printf '%s\n' "$identities" | grep -qiF "$CERTIFICATE_SHA1" || fail "imported certificate does not match the pinned signing identity"
printf '%s\n' "$identities"

echo "pack: signing preflight"
probe="$PRIVATE_DIR/signing-probe"
cp /usr/bin/true "$probe"
probe_identifier="app.lexhalo.desktop.signing-probe"
probe_requirement="=designated => identifier \"$probe_identifier\" and certificate leaf = H\"$CERTIFICATE_SHA1\""
codesign --force --sign "$CERTIFICATE_SHA1" --keychain "$KEYCHAIN" --identifier "$probe_identifier" \
  --requirements "$probe_requirement" "$probe"
codesign --verify --strict --test-requirement "=identifier \"$probe_identifier\" and certificate leaf = H\"$CERTIFICATE_SHA1\"" "$probe"
rm -f -- "$probe"
echo "pack: signing preflight ok"
security lock-keychain "$KEYCHAIN"

echo "pack: building application bundle"
(
  cd "$ROOT"
  APPLE_SIGNING_IDENTITY='-' CI=true \
    "$ROOT/node_modules/.bin/tauri" build --features desktop --bundles app --ci \
      --config '{"build":{"beforeBuildCommand":"pnpm exec vite build"}}'
)
[[ -d "$BUNDLE" ]] || fail "Tauri application bundle missing"
security unlock-keychain -p "$keychain_password" "$KEYCHAIN"
unset keychain_password

for binary in ocr-helper reading-helper media-helper lexhalo-engine; do
  binary_path="$BUNDLE/Contents/MacOS/$binary"
  [[ -x "$binary_path" ]] || fail "required executable missing: $binary"
  identifier="app.lexhalo.desktop.$binary"
  if [[ "$binary" == "lexhalo-engine" ]]; then
    identifier="lexhalo-engine"
  fi
  codesign --force --sign "$CERTIFICATE_SHA1" --keychain "$KEYCHAIN" --identifier "$identifier" \
    --requirements "=designated => identifier \"$identifier\" and certificate leaf = H\"$CERTIFICATE_SHA1\"" "$binary_path"
done
codesign --force --sign "$CERTIFICATE_SHA1" --keychain "$KEYCHAIN" --identifier app.lexhalo.desktop \
  --requirements "=designated => identifier \"app.lexhalo.desktop\" and certificate leaf = H\"$CERTIFICATE_SHA1\"" "$BUNDLE"

"$ROOT/scripts/verify-macos-desktop.sh" "$BUNDLE"
mkdir -p "$OUTPUT"
dmg_stage="$PRIVATE_DIR/dmg-stage"
mkdir -p "$dmg_stage"
ditto "$BUNDLE" "$dmg_stage/LexHalo.app"
ln -s /Applications "$dmg_stage/Applications"
dmg="$PRIVATE_DIR/LexHalo-macOS-arm64.dmg"
hdiutil create -volname "LexHalo" -srcfolder "$dmg_stage" -ov -format UDZO "$dmg" >/dev/null
hdiutil verify "$dmg" >/dev/null
codesign --force --sign "$CERTIFICATE_SHA1" --keychain "$KEYCHAIN" "$dmg"
codesign --verify --strict "$dmg"
mv "$dmg" "$OUTPUT/LexHalo-macOS-arm64.dmg"
(cd "$OUTPUT" && shasum -a 256 LexHalo-macOS-arm64.dmg > SHA256SUMS)
echo "pack ok: artifacts/macos-ci/LexHalo-macOS-arm64.dmg"
