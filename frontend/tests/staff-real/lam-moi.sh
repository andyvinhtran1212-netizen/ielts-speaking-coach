# Dựng lại từ đầu: cơ sở dữ liệu sạch, máy chủ, dữ liệu giả.
# Dùng: CAY=<repo> KHUNG_DIR=<work> lam-moi.sh [cây] [khuôn]
set -euo pipefail
D="$(cd "$(dirname "$0")" && pwd)"
REPO="${1:-${CAY:?Cần đặt biến môi trường CAY trỏ tới cây mã}}"
TPL="${2:-${PG_TPL:-tpl_3112}}"
PY="${PYTHON_BIN:-${VENV_BIN:+${VENV_BIN}/python}}"
PY="${PY:-python3}"
bash "$D/khung/khoi.sh" "$REPO" "$TPL"
"$PY" "$D/gieo.py"
