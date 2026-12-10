#!/usr/bin/env bash
# Validate signed task steering directives at .claude/console/steering.json.
#
# Usage:
#   validate-steering.sh hook
#   validate-steering.sh schema [steering.json]
#   validate-steering.sh guard  [steering.json] [console.pub] [--repo-root <dir>]
#
# Fail-closed (exit 2) on schema violations, symlinked files, missing console.pub,
# repo_key mismatch, expired directive, or invalid Ed25519 signature.

set -euo pipefail
umask 077

MODE="${1:-schema}"
[ "$#" -gt 0 ] && shift

fail() {
  echo "[steering] ⛔ $1" >&2
  exit 2
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_FILE=".claude/console/steering.json"
DEFAULT_PUB="$SCRIPT_DIR/console.pub"
TMP_DIR=""
trap '[ -n "${TMP_DIR:-}" ] && rm -rf "$TMP_DIR"' EXIT

validate_file_structure() {
  local target="$1"
  [ -L "$target" ] && fail "拒绝符号链接：$target"
  [ -e "$target" ] || fail "steering 文件不存在：$target"
  [ -f "$target" ] || fail "steering 路径不是普通文件：$target"
  command -v python3 >/dev/null 2>&1 || fail "python3 不可用"

  python3 - "$target" <<'PY'
from __future__ import annotations
import base64
import datetime
import json
import sys

def reject(msg: str) -> None:
    print(msg, file=sys.stderr)
    sys.exit(2)

path = sys.argv[1]
try:
    with open(path, encoding="utf-8") as fh:
        data = json.load(fh)
except Exception as exc:
    reject(f"[steering] ⛔ steering.json 不是合法 JSON：{exc}")

if not isinstance(data, dict):
    reject("[steering] ⛔ 顶层必须是 JSON object")

expected_keys = {
    "schema_version",
    "directive_id",
    "project_id",
    "repo_key",
    "kind",
    "target_batch",
    "reason",
    "issuer",
    "issued_at",
    "expires_at",
    "nonce",
    "sig",
}
actual_keys = set(data.keys())
missing = sorted(expected_keys - actual_keys)
extra = sorted(actual_keys - expected_keys)
if missing:
    reject(f"[steering] ⛔ 缺少必填字段：{missing}")
if extra:
    reject(f"[steering] ⛔ 存在白名单外字段：{extra}")

if type(data["schema_version"]) is not int or data["schema_version"] != 1:
    reject("[steering] ⛔ schema_version 必须为整数 1")

for field in ("directive_id", "project_id", "repo_key", "issuer"):
    val = data[field]
    if not isinstance(val, str) or not val.strip():
        reject(f"[steering] ⛔ {field} 必须是非空字符串")

if data["kind"] not in ("pause", "cancel", "note"):
    reject(f"[steering] ⛔ 非法 kind：{data['kind']!r}")

target_batch = data["target_batch"]
if target_batch is not None and (not isinstance(target_batch, str) or not target_batch.strip()):
    reject("[steering] ⛔ target_batch 必须为 null 或非空字符串")

reason = data["reason"]
if not isinstance(reason, str) or not reason.strip() or len(reason) > 500:
    reject("[steering] ⛔ reason 必须为 1..500 字符的非空字符串")

nonce = data["nonce"]
if not isinstance(nonce, str) or len(nonce) < 8:
    reject("[steering] ⛔ nonce 必须是长度 >= 8 的字符串")

def parse_utc(raw: object, label: str) -> datetime.datetime:
    if not isinstance(raw, str) or not raw.strip():
        reject(f"[steering] ⛔ {label} 必须是 ISO-8601 时间戳")
    normalized = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
    try:
        dt = datetime.datetime.fromisoformat(normalized)
    except ValueError as exc:
        reject(f"[steering] ⛔ {label} 非法 ISO-8601 时间戳：{exc}")
    if dt.tzinfo is None:
        reject(f"[steering] ⛔ {label} 必须带时区（推荐 UTC Z）")
    return dt.astimezone(datetime.timezone.utc)

issued_at = parse_utc(data["issued_at"], "issued_at")
expires_at = parse_utc(data["expires_at"], "expires_at")
if expires_at <= issued_at:
    reject("[steering] ⛔ expires_at 必须晚于 issued_at")

sig = data["sig"]
if not isinstance(sig, str) or not sig.strip():
    reject("[steering] ⛔ sig 必须是非空 base64 字符串")
try:
    sig_bytes = base64.b64decode(sig, validate=True)
except Exception as exc:
    reject(f"[steering] ⛔ sig 不是合法 base64：{exc}")
if len(sig_bytes) != 64:
    reject("[steering] ⛔ sig 解码后必须是 64-byte Ed25519 签名")
PY
}

find_openssl() {
  local candidate=""
  for candidate in "${HARNESS_OPENSSL:-}" "$(command -v openssl 2>/dev/null || true)" \
      /opt/homebrew/bin/openssl /opt/homebrew/opt/openssl@3/bin/openssl \
      /usr/local/bin/openssl /usr/local/opt/openssl@3/bin/openssl; do
    [ -n "$candidate" ] && [ -x "$candidate" ] || continue
    if "$candidate" list -public-key-algorithms 2>/dev/null | grep -qi 'ED25519'; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

run_guard() {
  local target="$1"
  local pub="$2"
  local repo_root="$3"

  validate_file_structure "$target" || exit 2

  [ -n "$pub" ] && [ ! -L "$pub" ] && [ -f "$pub" ] || fail "console.pub 不存在或非普通文件：$pub"
  [ -d "$repo_root" ] || fail "项目根目录不存在：$repo_root"
  command -v git >/dev/null 2>&1 || fail "git 不可用，无法验证 repo_key"

  local origin=""
  origin="$(git -C "$repo_root" remote get-url origin 2>/dev/null || true)"
  [ -n "$origin" ] || fail "无法读取 git origin remote，不能验证 repo_key"

  TMP_DIR="$(mktemp -d)"
  local pay_path="$TMP_DIR/payload.bin"
  local sig_path="$TMP_DIR/sig.bin"

  python3 - "$target" "$origin" "$pay_path" "$sig_path" <<'PY'
from __future__ import annotations
import base64
import datetime
import json
import re
import sys

def reject(msg: str) -> None:
    print(msg, file=sys.stderr)
    sys.exit(2)

target_path, origin, pay_path, sig_path = sys.argv[1:5]
with open(target_path, encoding="utf-8") as fh:
    data = json.load(fh)

def normalize_remote(raw: str) -> str | None:
    value = raw.strip()
    if not value:
        return None
    ssh_match = re.match(r"^(?:ssh://)?[^@]+@([^:/]+)[:/](.+)$", value)
    if ssh_match:
        value = f"{ssh_match.group(1)}/{ssh_match.group(2)}"
    value = re.sub(r"^https?://", "", value, flags=re.I)
    value = re.sub(r"^git://", "", value, flags=re.I)
    value = re.sub(r"\.git$", "", value, flags=re.I)
    return value.lower() or None

actual_repo_key = normalize_remote(origin)
signed_repo_key = data["repo_key"]
if not actual_repo_key:
    reject("[steering] ⛔ 无法规范化 origin remote")
if normalize_remote(signed_repo_key) != signed_repo_key:
    reject("[steering] ⛔ repo_key 不是规范化格式")
if signed_repo_key != actual_repo_key:
    reject(
        f"[steering] ⛔ repo_key 与当前仓库不匹配（期望 {actual_repo_key!r}，实际 {signed_repo_key!r}）"
    )

exp_raw = data["expires_at"]
exp_norm = exp_raw[:-1] + "+00:00" if exp_raw.endswith("Z") else exp_raw
expires_at = datetime.datetime.fromisoformat(exp_norm).astimezone(datetime.timezone.utc)
now = datetime.datetime.now(datetime.timezone.utc)
if now >= expires_at:
    reject(f"[steering] ⛔ 指令已于 {exp_raw} 过期")

payload = {k: v for k, v in data.items() if k != "sig"}
canonical = json.dumps(
    payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False
).encode("utf-8")
with open(pay_path, "wb") as fh:
    fh.write(canonical)
with open(sig_path, "wb") as fh:
    fh.write(base64.b64decode(data["sig"], validate=True))
PY

  local openssl_bin=""
  openssl_bin="$(find_openssl || true)"
  [ -n "$openssl_bin" ] || fail "需要支持 Ed25519 的 OpenSSL 3（可用 HARNESS_OPENSSL 指定）"

  if ! "$openssl_bin" pkeyutl -verify -pubin -inkey "$pub" -rawin \
      -in "$pay_path" -sigfile "$sig_path" >/dev/null 2>&1; then
    fail "Ed25519 签名无效；steering 指令可能被篡改或非控制台私钥签发"
  fi

  local kind=""
  local did=""
  kind="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1], encoding="utf-8")); print(d["kind"]); print(d["directive_id"])' "$target")"
  did="${kind#*$'\n'}"
  kind="${kind%%$'\n'*}"
  echo "[steering] ✓ guard：steering 签名有效（kind=${kind}，directive_id=${did}）"
}

case "$MODE" in
  schema)
    [ "$#" -le 1 ] || fail "用法: validate-steering.sh schema [steering.json]"
    TARGET="${1:-$DEFAULT_FILE}"
    validate_file_structure "$TARGET"
    echo "[steering] ✓ schema：结构合法（${TARGET}）"
    ;;

  guard)
    REPO_ROOT=""
    POSITIONALS=()
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --repo-root)
          [ "$#" -ge 2 ] || fail "--repo-root 缺值"
          REPO_ROOT="$2"
          shift 2
          ;;
        -*)
          fail "未知参数：$1"
          ;;
        *)
          POSITIONALS+=("$1")
          shift
          ;;
      esac
    done
    [ "${#POSITIONALS[@]}" -le 2 ] || fail "用法: validate-steering.sh guard [steering.json] [console.pub] [--repo-root <dir>]"
    TARGET="${POSITIONALS[0]:-$DEFAULT_FILE}"
    PUB="${POSITIONALS[1]:-$DEFAULT_PUB}"
    if [ -z "$REPO_ROOT" ]; then
      REPO_ROOT="$PWD"
    fi
    run_guard "$TARGET" "$PUB" "$REPO_ROOT"
    ;;

  hook)
    INPUT=""
    if [ ! -t 0 ]; then
      INPUT="$(cat || true)"
    fi
    TARGET="$DEFAULT_FILE"
    if [ -n "$INPUT" ]; then
      FP="$(printf '%s' "$INPUT" | python3 -c "
import json, sys
try:
    print(json.load(sys.stdin).get('tool_input', {}).get('file_path', '') or '')
except Exception:
    pass
")"
      if [ -n "$FP" ]; then
        if [ "$(basename "$FP" 2>/dev/null || true)" != "steering.json" ]; then
          exit 0
        fi
        TARGET="$FP"
      fi
    fi
    if [ ! -e "$TARGET" ] && [ ! -L "$TARGET" ]; then
      echo "[steering] ✓ hook：无活动 steering.json"
      exit 0
    fi
    run_guard "$TARGET" "$DEFAULT_PUB" "$PWD"
    ;;

  *)
    fail "用法: validate-steering.sh {hook|schema|guard} ..."
    ;;
esac
