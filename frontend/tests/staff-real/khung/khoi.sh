# Tạo cơ sở dữ liệu sạch từ khuôn rồi chạy đủ bốn máy chủ.
# Dùng: KHUNG_DIR=<work> PGRST_BIN=<postgrest> khoi.sh <cây> <khuôn>
set -euo pipefail
T="${1:-${CAY:?Cần đặt biến môi trường CAY trỏ tới cây mã}}"
TPL="${2:-${PG_TPL:-tpl_3112}}"
K="$(cd "$(dirname "$0")" && pwd)"
W="${KHUNG_DIR:?Cần đặt biến môi trường KHUNG_DIR}"
PGRST_BIN="${PGRST_BIN:?Cần đặt biến môi trường PGRST_BIN}"
PGRST_DIR="${PGRST_DIR:-$W/pgrst}"
PG_PORT="${PG_PORT:-5989}"
PG_DB="${PG_DB:-g1}"
PG_USER="${PG_USER:-postgres}"
API_PORT="${API_PORT:-8100}"
NEXT_PORT="${NEXT_PORT:-3001}"
GATEWAY_PORT="${GATEWAY_PORT:-3000}"
CUA_PORT="${CUA_PORT:-3300}"
PGRST_PORT="${PGRST_PORT:-3301}"
PY="${PYTHON_BIN:-${VENV_BIN:+${VENV_BIN}/python}}"
PY="${PY:-python3}"
NODE="${NODE_BIN:-node}"
PSQL="${PSQL_BIN:-psql}"

if [ -n "${VENV_BIN:-}" ]; then export PATH="${VENV_BIN}:$PATH"; fi
if [ -n "${NODE_DIR:-}" ]; then export PATH="${NODE_DIR}:$PATH"; fi

case "$W" in /?*) ;; *) echo "KHUNG_DIR phải là đường dẫn đầy đủ, dừng." >&2; exit 2;; esac
source "$K/chan.sh" '^g[0-9]+$' "$PG_DB"
source "$K/chan.sh" '^tpl_[a-z0-9_]+$' "$TPL"

mkdir -p "$W/tep" "$PGRST_DIR"
bash "$K/tat.sh"
cp "$K/cua.py" "$K/san.sql" "$W/"
cp "$K/c.conf" "$PGRST_DIR/c.conf"
sed -i.bak \
  -e "s|127.0.0.1:5989/g1|127.0.0.1:${PG_PORT}/${PG_DB}|g" \
  -e "s|server-port=3301|server-port=${PGRST_PORT}|g" \
  "$PGRST_DIR/c.conf"
rm -f "$PGRST_DIR/c.conf.bak"

Q="$PSQL -h 127.0.0.1 -p $PG_PORT -U $PG_USER -XqAt -v ON_ERROR_STOP=1"
$Q -c "DROP DATABASE IF EXISTS $PG_DB" \
   -c "CREATE DATABASE $PG_DB TEMPLATE $TPL" \
   -c "ALTER DATABASE $PG_DB SET search_path = public, extensions" \
   -c "GRANT anon, authenticated, service_role TO authenticator"
$Q -d "$PG_DB" -f "$W/san.sql"

rm -rf "$W/tep"
mkdir -p "$W/tep"
cd "$W"
SK="$("$PY" -c "import cua;print(cua.jwt({'role':'service_role','exp':1999999999}))")"
AK="$("$PY" -c "import cua;print(cua.jwt({'role':'anon','exp':1999999999}))")"
nohup "$PGRST_BIN" "$PGRST_DIR/c.conf" </dev/null >"$W/pg.log" 2>&1 & echo $! >"$W/pgrst.pid"
nohup "$PY" "$W/cua.py" "$CUA_PORT" "$PGRST_PORT" "$W/tep" </dev/null >"$W/cua.log" 2>&1 & echo $! >"$W/cua.pid"
cd "$T/backend"
nohup env -u HTTPS_PROXY -u HTTP_PROXY -u https_proxy -u http_proxy \
  SUPABASE_URL="http://127.0.0.1:${CUA_PORT}" \
  SUPABASE_SERVICE_KEY="$SK" \
  SUPABASE_ANON_KEY="$AK" \
  NO_PROXY="127.0.0.1" \
  ENVIRONMENT="development" \
  OPENAI_API_KEY="" GEMINI_API_KEY="" ANTHROPIC_API_KEY="" \
  PYTHONPATH="$K" \
  WRITING_SELF_PRACTICE_ENABLED="true" \
  ENROLLMENT_PAY_HOURS="48" ENROLL_BANK_BIN="970000" ENROLL_BANK_NAME="Ngân hàng giả" ENROLL_BANK_ACCOUNT_NO="0000000000" ENROLL_BANK_ACCOUNT_NAME="TAI KHOAN GIA" \
  ${THEM_BIEN:-} \
  "$PY" -m uvicorn main_gia:app --port "$API_PORT" </dev/null >"$W/api.log" 2>&1 & echo $! >"$W/api.pid"
if [ -f "$W/runtime-config.js.built" ]; then
  cp "$W/runtime-config.js.built" "$T/frontend/public/js/runtime-config.js"
fi
grep -q "127.0.0.1:${CUA_PORT}" "$T/frontend/public/js/runtime-config.js" || { echo "Bản dựng mất cấu hình (runtime-config.js trống): chạy lại dung-ban.sh"; exit 1; }
cd "$T/frontend"
nohup "$NODE" node_modules/next/dist/bin/next start -p "$NEXT_PORT" </dev/null >"$W/next.log" 2>&1 & echo $! >"$W/next.pid"
nohup "$NODE" "$K/cong.mjs" </dev/null >"$W/cong.log" 2>&1 & echo $! >"$W/cong.pid"
for _ in $(seq 60); do
  curl -s -o /dev/null "http://127.0.0.1:${API_PORT}/health" && curl -s -o /dev/null "http://localhost:${GATEWAY_PORT}/login" && break
  sleep 1
done
curl -s "http://127.0.0.1:${API_PORT}/health" | head -c 300; echo; tail -3 "$W/pg.log"
