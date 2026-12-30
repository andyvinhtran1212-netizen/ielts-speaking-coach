# `frontend/tests/staff-real` — Mục `1212` (`D-1578`, `STAFF-JOURNEYS-REAL-1`)

Khung chạy trình duyệt thật (Chromium) nối với **Next.js + FastAPI + PostgREST + Postgres 16 thật** (đăng nhập đa người dùng giả, kho tệp giả, AI giả, chặn mạng ra ngoài). Chép từ `AVER-TIEN-DO/muc-cho-antigravity/kem-lo31/1024-khung/` (bỏ `.bundle`, mọi đường dẫn lấy từ biến môi trường).

> **Trạng thái:** Khung + **Hành trình #1** (`journey-1-reading-assign.mjs`, đã vá qua `1212-va.diff`) + **Hành trình #2** (`journey-2-delete-assignment.mjs`) + **Hành trình #3** (`journey-3-writing-review-cycle.mjs`) + **Hành trình #4** (`journey-4-return-class-work.mjs`, đỏ cho tới khi mục 1226 vào nhánh gốc) + **Hành trình #5** (`journey-5-approve-order.mjs`) + **#6** (`journey-6-code-roster-archive.mjs`) + **#7** (`journey-7-mock-exam-live.mjs`) + **#8** (`journey-8-mock-review-release.mjs`). Xưởng chạy cả tám trên Postgres 16 / PostgREST 14.1 / Chromium thật; bảng kết quả do xưởng ghi, đội không tự ghi `"Đạt"`.
> - `khung/khuon_924.py` chép từ `AVER-TIEN-DO/muc-cho-antigravity/kem-lo31/1024-khung/c24/khung/khuon_924.py.txt` (chỉ dựng lược đồ migration, dùng qua `khung/khuon.py`).
> - `khung/dung-ban.sh` lưu/khôi phục `frontend/public/js/runtime-config.js` sau khi build (`runtime-config.js.built` được `khoi.sh` gắn lại và `tat.sh` trả về bản git gốc).
> - Đã bỏ `gia_app.py` và `nha_cung_cap.py` (tệp dư từ mục `1004`; khung `staff-real` dùng `main_gia.py` + `cua.py`).

## Biến môi trường

| Biến | Bắt buộc | Mặc định | Ý nghĩa |
|---|---|---|---|
| `CAY` | Có | — | Đường dẫn tới root repo `ielts-speaking-coach` |
| `KHUNG_DIR` | Có | — | Thư mục làm việc tạm (logs, pids, `gieo.json`, `tep/`) |
| `PG_DIR` | Có | — | Thư mục dữ liệu Postgres 16 tạm. `khoi.sh` và `khuon.py` xoá rồi dựng lại kho, nên dừng khi cổng đang mở không phải cụm này |
| `PGRST_BIN` | Khi gọi `khoi.sh` | — | Đường dẫn nhị phân `postgrest` 14.1 |
| `PG_TPL` | Không | `tpl_3112` | Tên DB template đã chạy đủ migration |
| `PG_PORT` / `PG_DB` / `PG_USER` | Không | `5989` / `g1` / `postgres` | Kết nối Postgres tạm. `PG_DB` phải có dạng `g1`, khuôn phải có dạng `tpl_…` |
| `API_PORT` / `NEXT_PORT` / `GATEWAY_PORT` / `CUA_PORT` / `PGRST_PORT` | Không | `8100` / `3001` / `3000` / `3300` / `3301` | Cổng nội bộ |
| `VENV_BIN` / `PYTHON_BIN` / `NODE_BIN` / `PSQL_BIN` / `PW_CHROMIUM` | Không | từ `PATH` | Đường dẫn công cụ |
| `VIEWPORT` | Không | `1280` | `1280` hoặc `390` |
| `LOI` | Không | rỗng | Lỗi gài: `doi-ten`, `mat-ghi`, `mat-xoa`, `mat-nut`, `mat-tra-bai`, `mat-tra-ve-lam-tiep`, `mat-duyet-don`, `mat-luu-tru` (#6), `mat-publish`, `mat-thu-phan` (#7), `mat-cong-bo-mock` (#8), `lo-diem`, `sai-duong`, `sai-so` |
| `RA` | Không | `$KHUNG_DIR/ra` | Thư mục lưu `bang.tsv` và ảnh chụp |

## Cách chạy (trên máy xưởng có Postgres 16 + PostgREST 14.1 + Chromium)

```bash
export CAY=/path/to/repo KHUNG_DIR=/path/to/work PG_DIR=/path/to/pg PGRST_BIN=/path/to/postgrest
bash frontend/tests/staff-real/khung/pg.sh
python3 frontend/tests/staff-real/khung/khuon.py "$CAY" tpl_3112   # một lần, hoặc khi có migration mới
bash frontend/tests/staff-real/khung/dung-ban.sh "$CAY"
bash frontend/tests/staff-real/lam-moi.sh "$CAY" tpl_3112
VIEWPORT=1280 node frontend/tests/staff-real/journey-1-reading-assign.mjs
VIEWPORT=390  node frontend/tests/staff-real/journey-1-reading-assign.mjs
```

Cả bộ, mỗi lượt trên dữ liệu dựng lại, in bảng và thoát mã 1 khi có lượt không xanh (khoảng 8 phút):

```bash
PG_TPL=tpl_3112 bash frontend/tests/staff-real/chay-het.sh        # hoặc: chay-het.sh 6 7 8
```

Hành trình 7 và 8 chạy phòng thi cũ và trang kết quả mới, đúng cấu hình mặc định của khung.

Lưu ý: không đưa vào CI (`1212.md`: Andy 22/12, không tăng máy CI).
