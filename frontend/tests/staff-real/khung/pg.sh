# Postgres tạm (mọi đường dẫn và cổng lấy từ biến môi trường).
set -euo pipefail
PG_BIN="${PG_BIN:-/usr/lib/postgresql/16/bin}"
PG_DIR="${PG_DIR:?Cần đặt biến môi trường PG_DIR cho thư mục dữ liệu Postgres tạm}"
PG_PORT="${PG_PORT:-5989}"
PG_USER="${PG_USER:-postgres}"
id "$PG_USER" >/dev/null 2>&1 || useradd "$PG_USER"
if [ ! -d "$PG_DIR/d" ]; then
  mkdir -p "$PG_DIR"
  chown "$PG_USER" "$PG_DIR"
  su "$PG_USER" -s /bin/sh -c "$PG_BIN/initdb -D '$PG_DIR/d' -A trust -U '$PG_USER' -E UTF8 --locale=C.UTF-8 >/dev/null"
fi
su "$PG_USER" -s /bin/sh -c "$PG_BIN/pg_ctl -D '$PG_DIR/d' -s -w -l '$PG_DIR/log' -o '-p $PG_PORT -k $PG_DIR -c max_connections=200 -c fsync=off' start"
PSQL_BIN="${PSQL_BIN:-$PG_BIN/psql}"
source "$(dirname "$0")/chan.sh" '^$'   # tạo vai chỉ trên đúng cụm vừa mở
"$PSQL_BIN" -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -XqAt -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticator') THEN CREATE ROLE authenticator LOGIN NOINHERIT; END IF; END \$\$"
