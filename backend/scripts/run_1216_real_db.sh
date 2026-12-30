#!/bin/bash
# Mục 1216 Commit 2 (`--db real`) — dựng một DB thử mới từ mẫu 1085 rồi chạy đo lượt đọc hỏng qua trạm trung gian HTTP.
# Adapted from kem-lo32/1216-dung-db-moi.txt. All URLs, ports, keys, and paths come from env vars.
set -eu

: "${REAL_DB_PG_URL:?REAL_DB_PG_URL required (postgresql://...@127.0.0.1:PORT)}"
# The data folder of the throwaway cluster: a loopback port alone may be a real cluster or a tunnel.
: "${REAL_DB_PG_DATA:?REAL_DB_PG_DATA required (data folder of the throwaway Postgres cluster with .aver_1216_disposable_pg)}"
: "${REAL_DB_NAME:?REAL_DB_NAME required (must match ^aver_1216_(test|tmp|probe)(_[a-z0-9_]+)?$)}"
: "${REAL_DB_PGRST_BIN:?REAL_DB_PGRST_BIN required}"
: "${REAL_DB_PY:?REAL_DB_PY required}"
: "${REAL_DB_WORKDIR:?REAL_DB_WORKDIR required}"

MAU="${REAL_DB_TEMPLATE:-aver_tpl}"
PROXY_PORT="${REAL_DB_PROXY_PORT:-4411}"
PGRST_PORT="${REAL_DB_PGRST_PORT:-4410}"
APP_PORT="${REAL_DB_APP_PORT:-4412}"
KHOA="${REAL_DB_JWT_SECRET:-khoa-bia-chi-dung-cho-may-thu-1216-khong-phai-khoa-that}"
OUTPUT_PATH="${REAL_DB_OUTPUT_PATH:-/Volumes/Kingston SSD/Code/_xuong-tmp/1216-bang.md}"
PRIVATE_PATH="${REAL_DB_PRIVATE_CASES_PATH:-/Volumes/Kingston SSD/Code/_xuong-tmp/1216-ca-rieng.md}"

# Everything below drops a database, so check the whole URL, strict DB namespace,
# and disposable-cluster marker before any psql DROP/CREATE runs.
LOCAL_URL='^postgres(ql)?://[A-Za-z0-9_]+(:[A-Za-z0-9_]+)?@(127\.0\.0\.1|localhost|\[::1\]):[0-9]+$'
SAFE_DB_RE='^aver_1216_(test|tmp|probe)(_[a-z0-9_]+)?$'
MARKER_NAME='.aver_1216_disposable_pg'
MARKER_VALUE='aver-1216-disposable-cluster'
[[ "$REAL_DB_PG_URL" =~ $LOCAL_URL ]] || { echo "refusing non-local REAL_DB_PG_URL"; exit 2; }
[[ "$MAU" =~ ^[A-Za-z0-9_]+$ ]] || { echo "unsafe template database name"; exit 2; }
[[ "$REAL_DB_NAME" =~ $SAFE_DB_RE ]] || { echo "REAL_DB_NAME must match $SAFE_DB_RE"; exit 2; }
[ "$REAL_DB_NAME" != "$MAU" ] || { echo "REAL_DB_NAME must differ from the template"; exit 2; }
# libpq lets these redirect a loopback URL to another server.
unset PGHOST PGHOSTADDR PGPORT PGDATABASE PGSERVICE PGSERVICEFILE PGOPTIONS
own=$(cd "$REAL_DB_PG_DATA" 2>/dev/null && pwd -P) || { echo "REAL_DB_PG_DATA is not a folder"; exit 2; }
marker_file="$own/$MARKER_NAME"
[ -f "$marker_file" ] && [ ! -L "$marker_file" ] || { echo "missing disposable cluster marker $marker_file"; exit 2; }
[ "$(tr -d '\r\n' < "$marker_file")" = "$MARKER_VALUE" ] || { echo "invalid disposable cluster marker in $marker_file"; exit 2; }
live=$(psql -XqAt "$REAL_DB_PG_URL/postgres" -c "SHOW data_directory") || { echo "cannot identify the Postgres cluster"; exit 2; }
live=$(cd "$live" 2>/dev/null && pwd -P) || live=""
[ "$live" = "$own" ] || { echo "the server on this port is not the throwaway cluster"; exit 2; }

Q="psql -X -q -v ON_ERROR_STOP=1"
$Q "$REAL_DB_PG_URL/postgres" \
  -c "drop database if exists \"$REAL_DB_NAME\" with (force)" \
  -c "create database \"$REAL_DB_NAME\" template \"$MAU\""
# staging keeps permissions as jsonb; DB built from migrations uses text[].
$Q "$REAL_DB_PG_URL/$REAL_DB_NAME" \
  -c "alter table access_codes alter permissions drop default, alter permissions type jsonb using to_jsonb(permissions)"

TAM=$(mktemp -d)
printf 'db-uri = "%s/%s"\ndb-schemas = "public"\ndb-anon-role = "anon"\ndb-pool = 20\njwt-secret = "%s"\nserver-host = "127.0.0.1"\nserver-port = %s\n' \
  "$REAL_DB_PG_URL" "$REAL_DB_NAME" "$KHOA" "$PGRST_PORT" > "$TAM/pgrst.conf"

VE=$("$REAL_DB_PY" -c "
import hmac,hashlib,base64,json
b=lambda x:base64.urlsafe_b64encode(x).rstrip(b'=')
m=b(b'{\"alg\":\"HS256\",\"typ\":\"JWT\"}')+b'.'+b(json.dumps({'role':'service_role','iss':'supabase','exp':4102444800}).encode())
print((m+b'.'+b(hmac.new(b'$KHOA',m,hashlib.sha256).digest())).decode())")

"$REAL_DB_PGRST_BIN" "$TAM/pgrst.conf" > "$TAM/pgrst.log" 2>&1 &
PID_PGRST=$!
trap 'kill $PID_PGRST 2>/dev/null || true; rm -rf "$TAM"' EXIT

sleep 2
cd "$REAL_DB_WORKDIR/backend"
env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 TZ=UTC PYTHONPATH="$REAL_DB_WORKDIR/backend" \
  REAL_DB_PG_URL="$REAL_DB_PG_URL" \
  REAL_DB_PG_DATA="$own" \
  REAL_DB_TEMPLATE="$MAU" \
  REAL_DB_NAME="$REAL_DB_NAME" \
  REAL_DB_PGRST_URL="http://127.0.0.1:$PGRST_PORT" \
  REAL_DB_PGRST_BIN="$REAL_DB_PGRST_BIN" \
  REAL_DB_PROXY_PORT="$PROXY_PORT" \
  REAL_DB_APP_PORT="$APP_PORT" \
  REAL_DB_JWT_SECRET="$KHOA" \
  REAL_DB_ANON_KEY="$VE" \
  REAL_DB_SERVICE_KEY="$VE" \
  REAL_DB_PLOG_PATH="$TAM/pgrst_http.log" \
  REAL_DB_OUTPUT_PATH="$OUTPUT_PATH" \
  REAL_DB_PRIVATE_CASES_PATH="$PRIVATE_PATH" \
  REAL_DB_BASELINE_NO_1191_TABLE="${REAL_DB_BASELINE_NO_1191_TABLE:-}" \
  REAL_DB_FAKE_BASELINE_TABLE="${REAL_DB_FAKE_BASELINE_TABLE:-}" \
  SUPABASE_URL="http://127.0.0.1:$PROXY_PORT" \
  SUPABASE_ANON_KEY="$VE" \
  SUPABASE_SERVICE_KEY="$VE" \
  TEST_JWT_SECRET="$KHOA" \
  ENVIRONMENT=development OPENAI_API_KEY=x GEMINI_API_KEY=x ANTHROPIC_API_KEY=x \
  "$REAL_DB_PY" tests/measure_read_fail_wrong_write_1194.py --db real
