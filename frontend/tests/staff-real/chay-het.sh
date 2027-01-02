# Chạy cả bộ hành trình, mỗi lượt trên cơ sở dữ liệu dựng lại, rồi in bảng tổng.
# Dùng: CAY=<repo> KHUNG_DIR=<work> … chay-het.sh [số hành trình …]   (mặc định 1 đến 8; 1 và 3 chạy thêm khổ 390)
# Cần chạy khung/pg.sh và khung/dung-ban.sh trước, như README. Thoát mã 1 nếu có lượt nào không xanh.
set -uo pipefail
D="$(cd "$(dirname "$0")" && pwd)"
: "${CAY:?Cần đặt CAY}" "${KHUNG_DIR:?Cần đặt KHUNG_DIR}"
NODE="${NODE_BIN:-node}"
KQ="$KHUNG_DIR/chay-het"; rm -rf "$KQ"; mkdir -p "$KQ"
hong=0; bang=""
for n in "${@:-1 2 3 4 5 6 7 8}"; do for j in $n; do
  tep="$(ls "$D"/journey-"$j"-*.mjs 2>/dev/null | head -1)"
  [ -n "$tep" ] || { bang+="$j\t-\tKHÔNG CÓ TỆP\t0\t0"$'\n'; hong=1; continue; }
  khos="1280"; case "$j" in 1|3) khos="1280 390";; esac
  for k in $khos; do
    log="$KQ/$j-$k.log"
    if bash "$D/lam-moi.sh" "$CAY" "${PG_TPL:-tpl_3112}" >"$KQ/$j-$k-lam-moi.log" 2>&1 </dev/null; then
      VIEWPORT="$k" RA="$KQ/$j-$k" "$NODE" "$tep" >"$log" 2>&1 </dev/null; ma=$?
    else ma=99; echo "Không dựng lại được dữ liệu, xem $KQ/$j-$k-lam-moi.log" >"$log"; fi
    dat="$(grep -c '| đạt$' "$log")"; do_="$(grep -c '| LỖI$' "$log")"
    kq=XANH; if [ "$ma" != 0 ] || [ "$dat" = 0 ] || [ "$do_" != 0 ]; then kq="ĐỎ (mã $ma)"; hong=1; fi
    bang+="$j\t$k\t$kq\t$dat\t$do_"$'\n'
    [ "$kq" = XANH ] || grep '| LỖI$' "$log" | cut -c1-300
  done
done; done
printf 'hành trình\tkhổ\tkết quả\tđạt\tlỗi\n%b' "$bang" | tee "$KQ/bang-tong.tsv"
exit $hong
