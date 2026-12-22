#!/usr/bin/env bash
# 核验 LexHalo 应用包、固定证书及稳定签名要求。
# Does not modify the app, delete leftovers, or reset TCC.
set -euo pipefail

APP="${1:?usage: verify-macos-desktop.sh /path/to/App.app}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
EXPECTED_BUNDLE_ID="app.lexhalo.desktop"
MAIN_BIN_NAME="lexhalo"
HELPERS=("ocr-helper" "reading-helper" "media-helper" "lexhalo-engine")
CERTIFICATE_SHA1="$(tr -d '[:space:]' < "$ROOT/src-tauri/macos-signing-certificate.sha1" | tr '[:upper:]' '[:lower:]')"

if [[ ! -d "$APP" ]]; then
  echo "verify fail: app missing: $APP" >&2
  exit 1
fi

plist="$APP/Contents/Info.plist"
main_bin="$APP/Contents/MacOS/$MAIN_BIN_NAME"

fail() {
  echo "verify fail: $*" >&2
  exit 1
}

[[ "$CERTIFICATE_SHA1" =~ ^[0-9a-f]{40}$ ]] || fail "invalid pinned signing certificate"

verify_identity() {
  local code_path="$1"
  local identifier="$2"
  local requirement="identifier \"$identifier\" and certificate leaf = H\"$CERTIFICATE_SHA1\""
  codesign --verify --strict --test-requirement "=$requirement" "$code_path"
  local requirement_dump
  requirement_dump="$(codesign -d -r- "$code_path" 2>&1)"
  local designated
  designated="$(printf '%s\n' "$requirement_dump" | sed -n 's/^designated => //p')"
  [[ "$designated" == "$requirement" ]] || fail "stable signing requirement mismatch: $identifier"
}

[[ -f "$plist" ]] || fail "Info.plist missing"
cmp -s "$ROOT/LICENSE" "$APP/Contents/Resources/LICENSE" || fail "LICENSE missing or differs from repository"
[[ -x "$main_bin" ]] || fail "main binary missing or not executable: $MAIN_BIN_NAME"

for h_name in "${HELPERS[@]}"; do
  h_path="$APP/Contents/MacOS/$h_name"
  [[ -x "$h_path" ]] || fail "required helper missing or not executable: $h_name"
done

bundle_id="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist" 2>/dev/null || true)"
[[ "$bundle_id" == "$EXPECTED_BUNDLE_ID" ]] || fail "CFBundleIdentifier='$bundle_id' expected '$EXPECTED_BUNDLE_ID'"

ax_desc="$(/usr/libexec/PlistBuddy -c 'Print :NSAccessibilityUsageDescription' "$plist" 2>/dev/null || true)"
[[ -n "$ax_desc" ]] || fail "NSAccessibilityUsageDescription missing"
screen_desc="$(/usr/libexec/PlistBuddy -c 'Print :NSScreenCaptureUsageDescription' "$plist" 2>/dev/null || true)"
[[ -n "$screen_desc" ]] || fail "NSScreenCaptureUsageDescription missing"

codesign --verify --deep --strict --verbose=2 "$APP"

for h_name in "${HELPERS[@]}"; do
  h_path="$APP/Contents/MacOS/$h_name"
  codesign --verify --strict --verbose=2 "$h_path"
done

# 完整捕获命令输出，再通过 awk 读取字段。
sign_dump="$(codesign -dv --verbose=4 "$APP" 2>&1 || true)"
main_id="$(printf '%s\n' "$sign_dump" | awk -F= '/^Identifier=/{print $2; exit}')"
main_flags="$(printf '%s\n' "$sign_dump" | awk '/^CodeDirectory/{print; exit}')"

[[ -n "$main_id" ]] || fail "codesign Identifier missing on app"
[[ "$main_id" == "$EXPECTED_BUNDLE_ID" ]] || fail "codesign Identifier='$main_id' expected '$EXPECTED_BUNDLE_ID'"

if [[ "$main_flags" == *linker-signed* ]]; then
  fail "main Identifier='$main_id' is linker-signed; this is not a sealed desktop app bundle"
fi

if printf '%s\n' "$sign_dump" | grep -qiE 'Signature=adhoc|^Authority=adhoc|flags=.*\(adhoc\)'; then
  fail "ad-hoc signature rejected; fixed certificate required"
fi
verify_identity "$APP" "$EXPECTED_BUNDLE_ID"

for h_name in "${HELPERS[@]}"; do
  h_path="$APP/Contents/MacOS/$h_name"
  h_dump="$(codesign -dv --verbose=4 "$h_path" 2>&1 || true)"
  h_id="$(printf '%s\n' "$h_dump" | awk -F= '/^Identifier=/{print $2; exit}')"
  h_flags="$(printf '%s\n' "$h_dump" | awk '/^CodeDirectory/{print; exit}')"

  expected_id="${EXPECTED_BUNDLE_ID}.${h_name}"
  if [[ "$h_name" == "lexhalo-engine" ]]; then
    expected_id="lexhalo-engine"
  fi
  [[ "$h_id" == "$expected_id" ]] || fail "helper Identifier='$h_id' for $h_name expected '$expected_id'"
  if [[ "$h_flags" == *linker-signed* ]]; then
    fail "helper Identifier='$h_id' for $h_name is linker-signed"
  fi
  if printf '%s\n' "$h_dump" | grep -qiE 'Signature=adhoc|^Authority=adhoc|flags=.*\(adhoc\)'; then
    fail "helper ad-hoc signature rejected for $h_name"
  fi
  verify_identity "$h_path" "$expected_id"
done

echo "verify ok"
echo "app=$APP"
echo "CFBundleIdentifier=$bundle_id"
echo "codesign_identifier=$main_id"
for h_name in "${HELPERS[@]}"; do
  echo "helper_verified=$h_name"
done
echo "main_codedirectory=$main_flags"
echo "NSAccessibilityUsageDescription=present"
echo "NSScreenCaptureUsageDescription=present"
echo "certificate_sha1=$CERTIFICATE_SHA1"
echo "adhoc=no"
