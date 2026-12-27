# Tắt các tiến trình của khung staff-real (dựa vào PID file trong KHUNG_DIR).
set -euo pipefail
W="${KHUNG_DIR:?Cần đặt biến môi trường KHUNG_DIR}"
CAY_PREFIX="${CAY:-}"
for f in "$W"/{pgrst,cua,ncc,api,next,cong}.pid; do
  if [ -f "$f" ]; then
    kill "$(cat "$f")" 2>/dev/null || true
    rm -f "$f"
  fi
done
if [ -n "$CAY_PREFIX" ]; then
  for p in $(pgrep -f '^next-server' 2>/dev/null || true); do
    cwd="$(readlink "/proc/$p/cwd" 2>/dev/null || true)"
    case "$cwd" in
      "$CAY_PREFIX"/*) kill "$p" 2>/dev/null || true ;;
    esac
  done
fi
if [ -n "$CAY_PREFIX" ] && [ -f "$W/runtime-config.js.orig" ]; then
  cp "$W/runtime-config.js.orig" "$CAY_PREFIX/frontend/public/js/runtime-config.js"
fi
sleep 2 || true
