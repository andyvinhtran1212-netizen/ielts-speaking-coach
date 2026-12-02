# Bàn giao hiện hành · Aver Learning · 02/12/2026

**Bản này phản ánh trạng thái ngày 02/12/2026 lúc 16:25 giờ Việt Nam (09:25Z).** Production là `main@7adb4217` (promote [#2750](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2750) ngày 30/11 cộng hotfix [#2781](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2781) ngày 01/12). Staging là `9cb02668`: 64 PR merge staging từ 30/11; tính từ bản cắt `3e0e2d73` thì staging đi trước `main` 82 merge, tức **80 PR chưa lên production** (trừ [#2767](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2767) và [#2794](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2794) đã lên `main` qua [#2781](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2781)). Đọc theo thứ tự [HANDOFF.md](HANDOFF.md) → [DECISIONS.md](DECISIONS.md) → [TASKS.md](TASKS.md) → [CONTEXT.md](CONTEXT.md) → [AGENTS.md](AGENTS.md), cùng kho tiến độ [aver-tien-do](https://github.com/andyvinhtran1212-netizen/aver-tien-do). Mọi số trong tài liệu là ảnh chụp ở mốc này; luôn đối chiếu lại với GitHub trước khi đổi trạng thái.

**Trọng tâm từ 02/12 (Andy):** chuyển từ "merge thêm" sang "nghiệm thu được trên staging". Quy tắc ở [DECISIONS.md](DECISIONS.md) dòng 02/12.

Bốn lớp trạng thái luôn tách riêng: **đã merge**, **đã áp migration**, **đã nghiệm thu trên staging**, **đã lên production**. Một dòng chỉ được ghi "xong" khi nói rõ lớp nào.

---

## 1. Git và môi trường

| Môi trường | Commit | Ghi chú |
|---|---|---|
| **Production (`main`)** | `7adb42177f5f600950e094b806cbeeed9d33c644` | Gồm `612ba080d9a4` ([#2750](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2750), 30/11) và hotfix MOCKLRONLY-0104 [#2781](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2781) (01/12). Đã áp trên Supabase prod: B1–B6 (`401, 442, 451, 420, 502, 509`) và `510` (01/12). Rollback gần nhất: `b488d4ef7e59` ([#2672](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2672)). |
| **Staging (`staging`)** | `9cb02668498dd79d0c8a2a89d7de5c3da3cdc2cb` | Tiến tới liên tục theo PR. Speaking trên staging chạy chế độ mock. Trạng thái áp migration: mục 2, tách rõ xác nhận, ghi nhận của đội (chưa đọc lại từ DB) và chưa có số liệu. |

Production chưa có: 80 PR đã merge staging kể từ bản cắt `3e0e2d73` (64 PR từ 30/11 và 18 PR ngày 29/11 sau bản cắt, trừ hai PR đã lên qua [#2781](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2781)). Danh sách 30/11 trở đi theo nhóm ở [TASKS.md](TASKS.md); bản đầy đủ bằng `git log --first-parent origin/main..origin/staging`. Lần promote kế do thread "Chuẩn bị gói promote lên production" soạn theo cổng ở [#2765](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2765); không promote khi chưa có một dòng Go của Andy.

## 2. Migration: file có trong repo và trạng thái áp

| Nhóm | File | Staging | Production |
|---|---|---|---|
| Đã áp trên production | `401, 442, 451, 420, 502, 509` (B1–B6, biên nhận `_schema_migrations` ngày 30/11); `510` (ghi nhận của đội 01/12 05:07Z) | staging: ghi nhận của đội là đã áp (`510` từ 30/11; `442` và `451` có trong sổ W1 (đọc chỉ đọc) 30/11; `509`, `401`, `420`, `502`, `510` là ghi nhận của đội); chưa đọc lại hôm nay | đã áp |
| Chặng 3 đo lượt (gói Go [go-package-credit-metering-stage-3.md](docs/runbooks/go-package-credit-metering-stage-3.md), [#2777](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2777)) | `383, 384, 385, 387, 503, 511` | **chưa xác nhận.** Ghi nhận của đội 30/11 (chưa đọc lại từ DB; runbook §3): `383` và `384` đã áp; `385` và `503` chưa áp; `387` và `511` chưa được nêu là đã áp. Phải đọc lại bằng Q1 (chỉ đọc) trước khi chốt `DRY_RUN` | chưa có số liệu (runbook §3: không khẳng định gì cho production) |
| Chỉ có file, chưa có bằng chứng áp | `371` (chấm thử miễn phí), `390` (/contact), `480` (cặp điểm Writing), `506` (bài giảng), `507` (lý do chấm lại), `513`, `514` (erasure tin liên hệ) | file có trong repo; chưa có bằng chứng đã áp (chưa đọc sổ staging) | chưa áp (không nằm trong B1–B6 và `510`) |
| Đã vào staging, chưa có bằng chứng áp | `512` ([#2769](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2769), Listening lease, file có trong `register.tsv`) | file có trong repo; chưa có bằng chứng đã áp | chưa áp |
| Dự kiến | `515` (H77, chưa viết, chưa ghi vào `register.tsv`) | chưa có | chưa có |
| Chuỗi G09 | `445, 446, 447, 448` | `445`: có file; sổ W1 (30/11) không có 445–448, tức chưa áp; `446`–`448`: file nằm trong PR #2595 và #2612 | chưa áp |

Số migration: `515` dự kiến cho H77 nhưng chưa ghi vào sổ; kiểm `backend/migrations/register.tsv` trước khi dùng và ghi dòng `reserved` khi giữ số. Số spec tự do kế tiếp: `0106`. Migration nào tạo bảng có khoá ngoại tới người dùng phải thêm mục vào `backend/services/account_data_inventory.py` và chạy `backend/tests/test_account_data_inventory.py` trước khi đẩy.

Quy tắc áp: chỉ qua runner khoá advisory `pg_advisory_lock(173204, 1)`, đối chiếu `public._schema_migrations`, kiểm `pg_locks = 0` riêng; không dùng `supabase_mcp:apply_migration`. File "chỉ file" không được nằm quá ba ngày mà không có gói Go gửi Andy.

## 3. Cách đội làm việc (process v2, Andy duyệt 29/11)

- Vai trò: điều phối (coordinator), planner giữ hàng phiếu, worker code, verifier độc lập cho mỗi PR (14 mục), RM merge theo dòng Andy gõ, SA/QA. Bản đầy đủ: `QUY-TRINH-V2-20261129.md` trong thư mục dự án chung.
- **Hàng phiếu H đọc ở kho tiến độ:** [HANG-PHIEU.md](https://github.com/andyvinhtran1212-netizen/aver-tien-do/blob/main/HANG-PHIEU.md) (đang làm, chờ cổng, chờ Andy, đã đóng). Nguồn gốc là `HANG-VIEC.md` do planner giữ, cập nhật mỗi giờ.
- Trần: 4 worker đang code, 16 PR mở. Việc chỉ chờ cổng không tính vào trần.
- Tiêu đề PR ghi mã kế hoạch `Gnn-Tnn`, mã phiếu H và mã task của spec; PR ngoài kế hoạch ghi "ngoài kế hoạch" và lý do.
- Giới hạn việc dở: còn nhóm đã merge chưa nghiệm thu staging thì không mở quá hai nhóm tính năng mới.
- Gói 11 không viết mã khi spec chưa duyệt; gói 12 chỉ C01–C03; gói 13 chưa mở.
- Test chập chờn: ghi mỗi ca sửa (tên test, nguyên nhân, PR sửa) vào `TEST-CHAP-CHON.md`; không nới điều kiện kiểm.
- Thiết bị: chỉ dùng Mac mini (thư mục `/Volumes/Kingston SSD/Code`), không dùng MacBook Pro cá nhân của Andy. Shell trên Mac mini là zsh.

## 4. Quyền hạn của Andy

Merge, gỡ HOLD, áp migration và bật cờ trên môi trường dùng chung, đưa lên production, và xem dữ liệu production đều chờ lời của Andy gõ trực tiếp. Mọi câu hỏi gửi Andy kèm đề xuất và lý do ngắn; lời nhắc việc chờ phải lặp lại dòng cần copy (khối mã), bước bấm cụ thể và lý do.

## 5. PR đang mở (02/12 09:25Z, 26 PR; nguồn là GitHub)

| Nhóm | PR | Bước kế tiếp |
|---|---|---|
| Đang làm trong đội | [#2848](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2848) (H95, sửa spec 0082), [#2847](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2847) (H84), [#2846](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2846) (H93), [#2845](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2845) (H89, thay #2729), [#2844](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2844) (H81), [#2843](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2843) (H87, thay #2746), [#2841](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2841) (H40), [#2840](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2840) (H14, trang bài học thử), [#2822](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2822) (H62), [#2776](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2776) (H78, Listening lease phần client) | Verifier và cổng CI; [#2822](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2822) có HOLD Repo Guard chưa xác nhận đã gỡ |
| Bộ nhớ chung và luật phát hành | [#2764](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2764) (PR này), [#2765](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2765) | Cả hai còn Repo Guard HOLD chưa có lệnh gỡ của Andy: [#2764](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2764) HOLD `7267180082` (nội dung đã sửa trong PR này), [#2765](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2765) HOLD `7267503549` |
| PR cũ đang giữ, cần kết luận trong tuần này | [#2595](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2595) (nay H86, migration 446), [#2612](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2612), [#2631](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2631), [#2661](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2661), [#2729](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2729) (HOLD đã gỡ 08:39Z, bản thay thế [#2845](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2845)), [#2733](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2733), [#2738](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2738), [#2746](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2746) (bản thay thế [#2843](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2843)) | Thread "Chốt hướng đi cho các PR cũ": [PR-CU-KET-LUAN-20261202.md](https://github.com/andyvinhtran1212-netizen/aver-tien-do/blob/main/PR-CU-KET-LUAN-20261202.md) |
| Dependabot | [#2839](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2839), [#2818](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2818), [#2817](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2817), [#2816](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2816), [#2815](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2815) (nhắm `staging`), [#2801](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2801) (nhắm `main`, trái luồng) | Planner phân loại; [#2801](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2801) cần retarget hoặc đóng |

## 6. Bước tiếp theo theo thứ tự

1. Andy gỡ HOLD (`7267180082` trên #2764, `7267503549` trên #2765) rồi duyệt merge [#2764](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2764) và [#2765](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2765).
2. Gói Go một lần cho staging, gộp mọi migration đang chờ ở mục 2 (thread "Lập bảng nghiệm thu và gói Go staging"). Sau khi áp: nghiệm thu theo thứ tự đo lượt → bài giảng và phiếu kết quả → phòng thi Reading, Writing → trang công khai.
3. Spec: Andy đã duyệt 0079, 0081, 0082, 0083, 0084 lúc 07:09Z ([#2842](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2842); [#2848](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2848) đang sửa 0082 theo verifier). Còn nháp chờ Andy: `0085, 0087, 0088` (staging còn 0045, 0046, 0048 cũng nháp, ngoài danh sách chờ này).
4. Gói promote kế (80 PR chưa lên production, xem đầu trang): cắt `release/<S>`, gói migration, đọc log 5xx staging kể từ lần cắt trước; các bản nâng thư viện lớn (fastapi 0.165, starlette, sqlalchemy 2.1, sentry-sdk 3, pytest 9) phải có smoke staging xanh và log sạch, ghi riêng trong gói.
5. Cuối mỗi ngày làm việc: cập nhật kho tiến độ (cái gì đổi cho người dùng trên staging, cái gì chờ Andy, cái gì đang chặn).
