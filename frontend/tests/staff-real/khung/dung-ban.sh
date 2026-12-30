# Dựng bản Next của cây $1 (mọi đường dẫn lấy từ biến môi trường).
# Lưu và khôi phục lại frontend/public/js/runtime-config.js để không làm bẩn git.
set -euo pipefail
REPO="${1:-${CAY:?Cần đặt biến môi trường CAY trỏ tới cây mã}}"
LOG_DIR="${KHUNG_DIR:-$PWD}"
mkdir -p "$LOG_DIR"
API_PORT="${API_PORT:-8100}"
CUA_PORT="${CUA_PORT:-3300}"
RC_FILE="$REPO/frontend/public/js/runtime-config.js"
RC_ORIG="$LOG_DIR/runtime-config.js.orig"
RC_BUILT="$LOG_DIR/runtime-config.js.built"
HAD_RC=0
if [ -f "$RC_FILE" ]; then
  cp "$RC_FILE" "$RC_ORIG"
  HAD_RC=1
fi
restore_rc() {
  if [ "$HAD_RC" -eq 1 ] && [ -f "$RC_ORIG" ]; then
    cp "$RC_ORIG" "$RC_FILE"
  fi
}
trap restore_rc EXIT
cd "$REPO/frontend"
export AVER_API_BASE="http://127.0.0.1:${API_PORT}"
export AVER_ENVIRONMENT="test"
export AVER_SUPABASE_URL="http://127.0.0.1:${CUA_PORT}"
export AVER_SUPABASE_ANON_KEY="${AVER_SUPABASE_ANON_KEY:-test-anon-key}"
export NEXT_TELEMETRY_DISABLED="1"
export AVER_EXAM_ROOM_SURFACES="${PHONG:-drill,listening-practice}"
npm run build > "$LOG_DIR/fr-build.log" 2>&1
BUILD_RC=$?
if [ -f "$RC_FILE" ]; then
  cp "$RC_FILE" "$RC_BUILT"
fi
echo "build exit $BUILD_RC"
exit "$BUILD_RC"
