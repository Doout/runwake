#!/bin/sh
set -eu

ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
BIN=${RUNWAKE_BIN:-$ROOT/bin/runwake}
EXPECTED_VERSION=${RUNWAKE_VERSION:-0.1.0}
if [ ! -x "$BIN" ]; then
  make -C "$ROOT" build >/dev/null
fi
DATA=$(mktemp -d)
LOG=$(mktemp)
PORT=$(python3 - <<'PY'
import socket
s = socket.socket()
s.bind(('127.0.0.1', 0))
print(s.getsockname()[1])
s.close()
PY
)
cleanup() {
  if [ "${PID:-}" ]; then kill "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; fi
  rm -rf "$DATA" "$LOG"
}
trap cleanup EXIT INT TERM

(
  unset RUNWAKE_ADMIN_PASSWORD_FILE
  RUNWAKE_ADMIN_USERNAME=smoke-admin RUNWAKE_ADMIN_PASSWORD=smoke-test-password \
    exec "$BIN" serve --listen "127.0.0.1:$PORT" --data-dir "$DATA"
) >"$LOG" 2>&1 &
PID=$!
BASE="http://127.0.0.1:$PORT"
for _ in $(seq 1 80); do
  if curl -fsS "$BASE/api/v1/health" >/dev/null 2>&1; then break; fi
  if ! kill -0 "$PID" 2>/dev/null; then cat "$LOG" >&2; exit 1; fi
  sleep 0.1
done
curl -fsS "$BASE/api/v1/health" | grep -q '"status":"ok"'
curl -fsS "$BASE/api/v1/auth/status" | grep -q '"setup_required":false'
test "$(curl -sS -o /dev/null -w '%{http_code}' "$BASE/api/v1/settings")" = "401"
test "$(curl -fsS -o /dev/null -w '%{http_code}' -c "$DATA/cookies" \
  -H 'Content-Type: application/json' \
  -d '{"username":"smoke-admin","password":"smoke-test-password"}' \
  "$BASE/api/v1/auth/login")" = "204"
META=$(curl -fsS -b "$DATA/cookies" "$BASE/api/v1/meta")
printf '%s' "$META" | grep -q '"name":"Runwake"'
printf '%s' "$META" | grep -q "\"version\":\"$EXPECTED_VERSION\""
printf '%s' "$META" | grep -q '"remote_agents":false'
curl -fsS -b "$DATA/cookies" "$BASE/api/v1/settings" | grep -q '"default_tail_lines"'
test "$(curl -sS -o /dev/null -w '%{http_code}' -b "$DATA/cookies" -X POST "$BASE/api/v1/agents/enroll")" = "404"
curl -fsS "$BASE/" | grep -q '<title>Runwake</title>'
curl -fsS "$BASE/app.js" -o "$DATA/app.js"
curl -fsS "$BASE/styles.css" -o "$DATA/styles.css"
grep -q 'renderWorkloads' "$DATA/app.js"
grep -q ':root' "$DATA/styles.css"
curl -fsS "$BASE/manifest.webmanifest" | grep -q '"name": "Runwake"'
echo "smoke test passed on 127.0.0.1:$PORT"
