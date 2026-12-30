# Chặn trước mọi lệnh xoá: chỉ đi tiếp khi tên kho là kho thử và máy Postgres đang trả lời đúng là cụm do pg.sh dựng.
# Dùng: source chan.sh <mẫu tên cho phép> <tên kho>…   Sai thì in lý do và thoát mã 2.
: "${PG_DIR:?Cần đặt PG_DIR, đúng thư mục đã dùng khi gọi pg.sh}"
# psql đọc các biến này và có thể sang máy khác dù đã ghi 127.0.0.1.
unset PGHOST PGHOSTADDR PGPORT PGDATABASE PGSERVICE PGSERVICEFILE PGOPTIONS
mau="$1"; shift
for ten in "$@"; do
  [[ "$ten" =~ $mau ]] || { echo "Tên kho '$ten' không phải kho thử, dừng." >&2; exit 2; }
done
that="$("${PSQL_BIN:-psql}" -h 127.0.0.1 -p "${PG_PORT:-5989}" -U "${PG_USER:-postgres}" -d postgres -XqAt -c 'SHOW data_directory')" || exit 2
can="$(cd "$PG_DIR/d" 2>/dev/null && pwd -P)" || can=""
[ -n "$can" ] && [ "$(cd "$that" 2>/dev/null && pwd -P)" = "$can" ] || {
  echo "Cổng ${PG_PORT:-5989} không phải cụm Postgres tạm ở $PG_DIR/d, dừng." >&2; exit 2; }
