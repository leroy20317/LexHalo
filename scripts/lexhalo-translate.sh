#!/bin/sh
# 本机接口示例：只访问 127.0.0.1:60830，必须带设置页中的访问令牌。
# 用法：LEXHALO_TOKEN=... ./scripts/lexhalo-translate.sh "Hello"

set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$ROOT"

TOKEN="${LEXHALO_TOKEN:-}"
TEXT="${1:-}"
HOST="${LEXHALO_HOST:-127.0.0.1}"
PORT="${LEXHALO_PORT:-60830}"
SOURCE="${LEXHALO_SOURCE_LANG:-auto}"
TARGET="${LEXHALO_TARGET_LANG:-zh-CN}"

if [ -z "$TOKEN" ] || [ -z "$TEXT" ]; then
  echo "用法：LEXHALO_TOKEN=<设置页令牌> $0 <原文>" >&2
  exit 2
fi

curl -sS -X POST "http://${HOST}:${PORT}/v1/translation" \
  -H "Authorization: Bearer ${TOKEN}" \
  -H "Content-Type: application/json" \
  -H "Origin: http://127.0.0.1" \
  --data "$(printf '{"text":%s,"sourceLang":%s,"targetLang":%s}' \
    "$(printf '%s' "$TEXT" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')" \
    "$(printf '%s' "$SOURCE" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read().strip()))')" \
    "$(printf '%s' "$TARGET" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read().strip()))')" )"
echo
