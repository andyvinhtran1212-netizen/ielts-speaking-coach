# Dựng bản Next của cây $1 (mọi đường dẫn lấy từ biến môi trường).
set -euo pipefail
REPO="${1:-${CAY:?Cần đặt biến môi trường CAY trỏ tới cây mã}}"
LOG_DIR="${KHUNG_DIR:-$PWD}"
mkdir -p "$LOG_DIR"
API_PORT="${API_PORT:-8100}"
CUA_PORT="${CUA_PORT:-3300}"
cd "$REPO/frontend"
export AVER_API_BASE="http://127.0.0.1:${API_PORT}"
export AVER_ENVIRONMENT="test"
export AVER_SUPABASE_URL="http://127.0.0.1:${CUA_PORT}"
export AVER_SUPABASE_ANON_KEY="${AVER_SUPABASE_ANON_KEY:-test-anon-key}"
export NEXT_TELEMETRY_DISABLED="1"
export AVER_EXAM_ROOM_SURFACES="${PHONG:-drill,listening-practice}"
npm run build > "$LOG_DIR/fr-build.log" 2>&1
echo "build exit $?"
