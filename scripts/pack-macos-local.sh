#!/usr/bin/env bash
# Build, sign, verify, and publish one current macOS experience package.
# Package outputs are restricted to the project build and artifacts/macos directories.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC_TAURI="$ROOT/src-tauri"
PRODUCT_NAME="LexHalo"
EXPECTED_BUNDLE_ID="app.lexhalo.desktop"
EXPECTED_IDENTITY_NAME="LexHalo Local Codesign"
CERTIFICATE_SHA1="$(tr -d '[:space:]' < "$SRC_TAURI/macos-signing-certificate.sha1")"
PUBLISH_DIR="$ROOT/artifacts/macos"
PUBLISH_APP="$PUBLISH_DIR/${PRODUCT_NAME}.app"
PUBLISH_DMG="$PUBLISH_DIR/${PRODUCT_NAME}-macOS-arm64.dmg"
PUBLISH_SUMS="$PUBLISH_DIR/SHA256SUMS"
BUNDLE="$SRC_TAURI/target/debug/bundle/macos/${PRODUCT_NAME}.app"
TAURI="$ROOT/node_modules/.bin/tauri"
VERIFY="$ROOT/scripts/verify-macos-desktop.sh"
HOST="$(rustc -vV | sed -n 's/^host: //p')"
STAGE=""
PUBLISH_BACKUP=""
PUBLISH_BACKUP_READY=0
PUBLISH_COMMITTED=0

fail() {
  echo "pack fail: $*" >&2
  exit 1
}

cleanup() {
  if [[ "$PUBLISH_BACKUP_READY" == 1 && "$PUBLISH_COMMITTED" != 1 ]]; then
    rm -rf -- "$PUBLISH_APP" "$PUBLISH_DMG" "$PUBLISH_SUMS"
    if [[ -d "$PUBLISH_BACKUP/${PRODUCT_NAME}.app" ]]; then
      ditto "$PUBLISH_BACKUP/${PRODUCT_NAME}.app" "$PUBLISH_APP"
    fi
    if [[ -f "$PUBLISH_BACKUP/${PRODUCT_NAME}-macOS-arm64.dmg" ]]; then
      ditto "$PUBLISH_BACKUP/${PRODUCT_NAME}-macOS-arm64.dmg" "$PUBLISH_DMG"
    fi
    if [[ -f "$PUBLISH_BACKUP/SHA256SUMS" ]]; then
      ditto "$PUBLISH_BACKUP/SHA256SUMS" "$PUBLISH_SUMS"
    fi
  fi
  if [[ -n "$STAGE" && -d "$STAGE" ]]; then
    rm -rf -- "$STAGE"
  fi
  if [[ -n "$PUBLISH_BACKUP" && -d "$PUBLISH_BACKUP" ]]; then
    rm -rf -- "$PUBLISH_BACKUP"
  fi
}
trap cleanup EXIT

[[ -x "$TAURI" ]] || fail "Tauri CLI missing at $TAURI (install repo node_modules)"
[[ -x "$VERIFY" ]] || fail "verify script missing or not executable: $VERIFY"
[[ "$CERTIFICATE_SHA1" =~ ^[0-9A-Fa-f]{40}$ ]] || fail "invalid pinned signing certificate"
[[ "$HOST" == "aarch64-apple-darwin" ]] || fail "fixed archive is macOS arm64 only; rust host is '$HOST'"

PUBLISH_MAIN="$PUBLISH_APP/Contents/MacOS/lexhalo"
PUBLISH_PATTERN="$(printf '%s' "$PUBLISH_MAIN" | sed 's/[][\\.^$*+?(){}|]/\\&/g')"
if pgrep -f "$PUBLISH_PATTERN" >/dev/null 2>&1; then
  fail "the fixed package is running; quit $PUBLISH_APP before packing"
fi

echo "repo=$ROOT"
echo "fixed publish directory=$PUBLISH_DIR"
echo "publish app=$PUBLISH_APP"
echo "publish archive=$PUBLISH_DMG"
echo "tauri bundle output=$BUNDLE"
echo

echo "=== signing identities (codesigning) ==="
IDENTITY_TEXT="$(security find-identity -v -p codesigning)"
printf '%s\n' "$IDENTITY_TEXT"

SIGNING_IDENTITY="${LEXHALO_CODESIGN_IDENTITY:-}"
IDENTITY_SOURCE="env LEXHALO_CODESIGN_IDENTITY"
if [[ -z "$SIGNING_IDENTITY" && -f "$SRC_TAURI/.codesign-identity" ]]; then
  SIGNING_IDENTITY="$(tr -d '\r\n' < "$SRC_TAURI/.codesign-identity")"
  IDENTITY_SOURCE="src-tauri/.codesign-identity"
fi
if [[ -z "$SIGNING_IDENTITY" ]] && printf '%s\n' "$IDENTITY_TEXT" | grep -F "$EXPECTED_IDENTITY_NAME" >/dev/null; then
  SIGNING_IDENTITY="$EXPECTED_IDENTITY_NAME"
  IDENTITY_SOURCE="find-identity exact name"
fi
if [[ -z "$SIGNING_IDENTITY" || "$SIGNING_IDENTITY" == "-" ]]; then
  fail "set LEXHALO_CODESIGN_IDENTITY or $SRC_TAURI/.codesign-identity to a reusable local code-signing identity; refusing ad-hoc signing"
fi
printf '%s\n' "$IDENTITY_TEXT" | grep -F "$SIGNING_IDENTITY" >/dev/null || fail "identity not found among codesigning identities: $SIGNING_IDENTITY"
printf '%s\n' "$IDENTITY_TEXT" | grep -F "$SIGNING_IDENTITY" | grep -qiF "$CERTIFICATE_SHA1" || fail "selected identity does not match the pinned signing certificate"

SIGNING_MODE="explicit local identity"
echo "selected_signing_identity=$SIGNING_IDENTITY"
echo "signing_identity_source=$IDENTITY_SOURCE"
echo "signing_mode=$SIGNING_MODE"
echo

echo "=== cargo build (debug, helper sidecar) ==="
(
  cd "$SRC_TAURI"
  cargo build --features desktop --bin lexhalo
)
for helper in ocr-helper reading-helper media-helper; do
  sidecar="$SRC_TAURI/binaries/${helper}-${HOST}"
  [[ -x "$sidecar" ]] || fail "$sidecar missing after cargo build"
  chmod +x "$sidecar"
  codesign --remove-signature "$sidecar" >/dev/null 2>&1 || true
done

echo
echo "=== tauri build --debug --bundles app --features desktop ==="
(
  cd "$ROOT"
  CI=true APPLE_SIGNING_IDENTITY="$SIGNING_IDENTITY" \
    "$TAURI" build --debug --bundles app --features desktop --ci \
      --config "{\"bundle\":{\"macOS\":{\"signingIdentity\":\"${SIGNING_IDENTITY}\"}}}"
)
[[ -d "$BUNDLE" ]] || fail "Tauri did not write $BUNDLE"

for helper in ocr-helper reading-helper media-helper lexhalo-engine; do
  helper_bin="$BUNDLE/Contents/MacOS/$helper"
  [[ -x "$helper_bin" ]] || fail "Required helper missing in bundle: $helper_bin"
  identifier="${EXPECTED_BUNDLE_ID}.${helper}"
  if [[ "$helper" == "lexhalo-engine" ]]; then
    identifier="lexhalo-engine"
  fi
  codesign --force --sign "$CERTIFICATE_SHA1" --identifier "$identifier" \
    --requirements "=designated => identifier \"$identifier\" and certificate leaf = H\"$CERTIFICATE_SHA1\"" "$helper_bin"
done
codesign --force --sign "$CERTIFICATE_SHA1" --identifier "$EXPECTED_BUNDLE_ID" \
  --requirements "=designated => identifier \"$EXPECTED_BUNDLE_ID\" and certificate leaf = H\"$CERTIFICATE_SHA1\"" "$BUNDLE"

echo
echo "=== verify staged Tauri bundle ==="
"$VERIFY" "$BUNDLE"

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/lexhalo-package.XXXXXX")"
ditto "$BUNDLE" "$STAGE/${PRODUCT_NAME}.app"
"$VERIFY" "$STAGE/${PRODUCT_NAME}.app"
DMG_STAGE="$STAGE/dmg-stage"
mkdir -p "$DMG_STAGE"
ditto "$STAGE/${PRODUCT_NAME}.app" "$DMG_STAGE/${PRODUCT_NAME}.app"
ln -s /Applications "$DMG_STAGE/Applications"
archive="$STAGE/${PRODUCT_NAME}-macOS-arm64.dmg"
hdiutil create -volname "${PRODUCT_NAME}" -srcfolder "$DMG_STAGE" -ov -format UDZO "$archive" >/dev/null
hdiutil verify "$archive" >/dev/null
codesign --force --sign "$CERTIFICATE_SHA1" "$archive"
codesign --verify --strict "$archive"

BINARIES=("lexhalo" "ocr-helper" "reading-helper" "media-helper" "lexhalo-engine")

archive_sha="$(shasum -a 256 "$archive" | awk '{print $1}')"
app_sha="$(shasum -a 256 "$STAGE/${PRODUCT_NAME}.app/Contents/MacOS/lexhalo" | awk '{print $1}')"
printf '%s  %s\n' "$archive_sha" "$(basename "$PUBLISH_DMG")" > "$STAGE/SHA256SUMS"
for binary in "${BINARIES[@]}"; do
  binary_sha="$(shasum -a 256 "$STAGE/${PRODUCT_NAME}.app/Contents/MacOS/$binary" | awk '{print $1}')"
  printf '%s  %s\n' "$binary_sha" "${PRODUCT_NAME}.app/Contents/MacOS/$binary" >> "$STAGE/SHA256SUMS"
done

echo
echo "=== publish fixed package ==="
mkdir -p "$PUBLISH_DIR"
PUBLISH_BACKUP="$(mktemp -d "${TMPDIR:-/tmp}/lexhalo-publish-backup.XXXXXX")"
if [[ -d "$PUBLISH_APP" ]]; then
  ditto "$PUBLISH_APP" "$PUBLISH_BACKUP/${PRODUCT_NAME}.app"
fi
if [[ -f "$PUBLISH_DMG" ]]; then
  ditto "$PUBLISH_DMG" "$PUBLISH_BACKUP/${PRODUCT_NAME}-macOS-arm64.dmg"
fi
if [[ -f "$PUBLISH_SUMS" ]]; then
  ditto "$PUBLISH_SUMS" "$PUBLISH_BACKUP/SHA256SUMS"
fi
if pgrep -f "$PUBLISH_PATTERN" >/dev/null 2>&1; then
  fail "the fixed package started while building; quit $PUBLISH_APP before publishing"
fi
PUBLISH_BACKUP_READY=1
rm -rf -- "$PUBLISH_APP"
rm -f -- "$PUBLISH_DMG" "$PUBLISH_SUMS"
ditto "$STAGE/${PRODUCT_NAME}.app" "$PUBLISH_APP"
ditto "$STAGE/${PRODUCT_NAME}-macOS-arm64.dmg" "$PUBLISH_DMG"
ditto "$STAGE/SHA256SUMS" "$PUBLISH_SUMS"
"$VERIFY" "$PUBLISH_APP"
rm -f -- "$PUBLISH_DIR/${PRODUCT_NAME}-macOS-arm64.zip"
PUBLISH_COMMITTED=1
rm -rf -- "$BUNDLE"

echo
echo "pack ok"
echo "bundle_id=$EXPECTED_BUNDLE_ID"
echo "publish_dir=$PUBLISH_DIR"
echo "app=$PUBLISH_APP"
echo "archive=$PUBLISH_DMG"
echo "sha256sums=$PUBLISH_SUMS"
echo "archive_sha256=$archive_sha"
echo "app_main_sha256=$app_sha"
echo "signing_mode=$SIGNING_MODE"
echo "selected_signing_identity=$SIGNING_IDENTITY"
