# Bàn giao hiện hành · Aver Learning · 03/12/2026

**Bản này phản ánh trạng thái ngày 03/12/2026 lúc 09:50 giờ Việt Nam (02:50Z).** Production là `main@7adb4217` (promote [#2750](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2750) ngày 30/11 cộng hotfix [#2781](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2781) ngày 01/12; chưa đổi). Staging là `87b857aa` (sau [#2851](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2851)): staging đi trước `main` 110 merge theo first-parent từ bản cắt `3e0e2d73`, tức **108 PR chưa lên production** (trừ [#2767](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2767) và [#2794](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2794) đã lên `main` qua [#2781](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2781)). Đọc theo thứ tự [HANDOFF.md](HANDOFF.md) → [DECISIONS.md](DECISIONS.md) → [TASKS.md](TASKS.md) → [CONTEXT.md](CONTEXT.md) → [AGENTS.md](AGENTS.md), cùng kho tiến độ [aver-tien-do](https://github.com/andyvinhtran1212-netizen/aver-tien-do). Mọi số trong tài liệu là ảnh chụp ở mốc này; luôn đối chiếu lại với GitHub trước khi đổi trạng thái.

**⏸ ĐANG TẠM NGƯNG (lệnh anh Andy 03/12 02:44Z):** cả đội dừng ở trạng thái sạch; lịch planner mỗi giờ (`trig_01Cp5sWvF27bGPmXhTRwbAbQ`) đã tắt (bật lại bằng `update_trigger enabled=true`), CI watcher dừng, bảy thread worker dừng và huỷ lịch tự kiểm lại. **Chỉ bắt đầu lại khi anh Andy ra lệnh.** Chi tiết bàn giao của planner: `/mnt/project-files/HANDOFF-20261203.md`.

**Trọng tâm từ 02/12 (Andy):** chuyển từ "merge thêm" sang "nghiệm thu được trên staging". Quy tắc ở [DECISIONS.md](DECISIONS.md) dòng 02/12.

Bốn lớp trạng thái luôn tách riêng: **đã merge**, **đã áp migration**, **đã nghiệm thu trên staging**, **đã lên production**. Một dòng chỉ được ghi "xong" khi nói rõ lớp nào.

---

## 1. Git và môi trường

| Môi trường | Commit | Ghi chú |
|---|---|---|
| **Production (`main`)** | `7adb42177f5f600950e094b806cbeeed9d33c644` | Gồm `612ba080d9a4` ([#2750](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2750), 30/11) và hotfix MOCKLRONLY-0104 [#2781](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2781) (01/12). Đã áp trên Supabase prod: B1–B6 (`401, 442, 451, 420, 502, 509`) và `510` (01/12). Rollback gần nhất: `b488d4ef7e59` ([#2672](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2672)). |
| **Staging (`staging`)** | `87b857aaba6df1319bc53392464e21a5834505dc` | Tiến tới liên tục theo PR (nay tạm ngưng). Speaking trên staging chạy chế độ mock. Trạng thái áp migration: mục 2, tách ba mức xác nhận / đội báo / không có dữ liệu. |

Production chưa có: 108 PR đã merge staging kể từ bản cắt `3e0e2d73` (110 merge first-parent trừ hai PR đã lên qua [#2781](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2781)). Số đếm lúc 02:55Z bằng `git rev-list --first-parent --count 3e0e2d73b712..origin/staging` (cùng kết quả 110 với `origin/main..origin/staging` vì `3e0e2d73` đã nằm trong `main`). Đếm cả commit squash lẫn merge commit của PR, nên không thêm `--merges` (cờ đó chỉ đếm 18 merge commit và bỏ sót 92 PR squash). Hai PR đã lên `main` qua hotfix là #2767 và #2794, trừ tay: 110 − 2 = 108.

## 2. Migration: file có trong repo và trạng thái áp

| Nhóm | File | Staging | Production |
|---|---|---|---|
| Đã áp trên production | `401, 442, 451, 420, 502, 509` (B1–B6, biên nhận `_schema_migrations` ngày 30/11); `510` (ghi nhận của đội 01/12 05:07Z) | staging: ghi nhận của đội là đã áp (`510` từ 30/11; `442` và `451` có trong sổ W1 (đọc chỉ đọc) 30/11; `509`, `401`, `420`, `502`, `510` là ghi nhận của đội); chưa đọc lại hôm nay | đã áp |
| Chặng 3 đo lượt (gói Go [go-package-credit-metering-stage-3.md](docs/runbooks/go-package-credit-metering-stage-3.md), [#2777](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2777)) | `383, 384, 385, 387, 503, 511` | **đội báo đã áp một phần.** `385`, `387`, `503`, `511` thuộc chặng A, đội/coordinator báo đã áp staging 02/12 11:28–11:33Z (SHA `1907362d`, log trên Mac mini, chưa đọc lại từ DB); `383` và `384` đã có từ 22/11 (ghi nhận 30/11, runbook §3). Cần đọc lại bằng Q1 (chỉ đọc) trước khi chốt `DRY_RUN` | chưa có số liệu (runbook §3: không khẳng định gì cho production) |
| Chặng B, đội báo đã áp staging | `371` (chấm thử miễn phí), `390` (/contact), `480` (cặp điểm Writing), `506` (bài giảng), `507` (lý do chấm lại), `513`, `514` (erasure tin liên hệ) | chặng B (`390`, `500`, `504`, `513`, `514`, `371`, `480`, `506`, `507`): đội/coordinator báo đã áp staging 02/12 ~11:30Z; chưa đọc lại từ DB | chưa áp (không nằm trong B1–B6 và `510`) |
| Chặng C, đội báo đã áp staging | `512` ([#2769](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2769), Listening lease, file có trong `register.tsv`) | đội/coordinator báo đã áp staging 02/12 ~11:33Z (chặng C); chưa đọc lại từ DB; Listening chưa nghiệm thu | chưa áp |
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

## 5. PR đang mở (03/12 02:55Z, 18 PR; nguồn là GitHub và `HANDOFF-20261203.md`)

| Nhóm | PR | Bước kế tiếp |
|---|---|---|
| Phòng thi Reading, đang chờ cổng | [#2874](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2874) (H80 dark mode), [#2873](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2873) (H115 padding đáy; merge xong thì H74 bật lại 3 ca), [#2872](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2872) (H113 deflake Writing 1024px), [#2871](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2871) (H74 reading-native hai nhánh cờ, 27 ca), [#2870](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2870) (H112 0076 T010 PR2 quiz_service) | CI, verifier, `/ui-review` (2874, 2873); [#2870](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2870) cần advisor và Codex, merge khi không PR nào khác đụng `quiz_service` |
| Giữ, không merge | [#2868](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2868) (H29 anthropic 0.39 → 1.17.0) | Không merge trước lô promote kế (đường chấm Speaking); nối tiếp H110 |
| Đứng | [#2852](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2852) (H99 giữ chữ Writing sau khi nộp, G05-T20) | CI đỏ chỉ do test kokoro cũ (đã sửa ở H105): gộp staging, push, verifier, kiểm HOLD của Andy. Đang chặn H96, H98, H90b |
| Cổng cũ, theo PR | [#2822](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2822) (H62), [#2595](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2595) (H86 migration 446 file), [#2765](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2765), [#2738](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2738), [#2733](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2733) | [#2733](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2733) đóng sau nghiệm thu [#2776](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2776) (sau áp 512); [#2738](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2738) gộp nghiệm thu Listening; [#2595](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2595) vào gói Go cùng 445 |
| Dependabot | [#2849](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2849) (đỏ: numpy 2.5.5 không có bản, thiếu dòng Change class), [#2815](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2815)–[#2818](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2818), [#2801](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2801) | Đề xuất đóng [#2849](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2849), nâng từng gói qua phiếu requirements; các PR còn lại chưa xử lý |

Phiếu dở khi dừng: H114 (deflake `test_handled_5xx_error_logs`), chưa có PR. [#2486](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2486) nháp đóng được vì [#2746](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2746) đã đóng (thay bằng [#2843](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2843)). Hàng chờ khi chạy lại: H90b → H96 và H98 → H110 → G07-T23 → H77 (migration 515, lấy số trong dải block của gói) → H76; H71 hoãn. Chi tiết: [HANG-PHIEU.md](https://github.com/andyvinhtran1212-netizen/aver-tien-do/blob/main/HANG-PHIEU.md).

## 6. Bước tiếp theo theo thứ tự (khi anh Andy ra lệnh chạy lại)

1. Bật lại lịch planner và CI watcher; đọc `HANG-VIEC.md` và `TEST-CHAP-CHON.md`.
2. Merge các PR mục 5 khi đủ cổng, mỗi PR một dòng `merge #N` do Andy gõ.
3. Migration staging: chặng A/B/C đội báo đã áp tối 02/12 (mục 2); việc còn lại là đọc lại sổ `_schema_migrations` staging (chỉ đọc), rồi gói Go riêng cho `445`/`446` (G09) khi anh duyệt. Nghiệm thu theo thứ tự: đo lượt → bài giảng và phiếu kết quả → phòng thi Reading, Writing → trang công khai; Listening cần C2 (bật tạm cờ, dòng trong `GO-STAGING-LINES-20261202.md`).
4. Spec nháp còn lại: 0085, 0087, 0088 (Andy đã duyệt 0079, 0081–0084 lúc 07:09Z; C2/C3 của 0082 đã quyết 02/12 08:08Z, 0082 M5 chờ duyệt lại).
5. Gói promote kế (dự kiến thứ Sáu 04/12 20:00 (lịch Thứ Ba và Thứ Sáu; ngày chưa được anh Andy chốt lại sau 02/12) giờ Việt Nam): cắt `release/<S>`, gói migration, đọc log 5xx staging, checklist `/mnt/project-files/team/release/CHECKLIST-PROMOTE-KE.md` (mục 3a: thấy log `[lemmatizer] loaded en_core_web_sm` trên staging); các bản nâng thư viện lớn giữ tới đúng lô.
6. Cuối mỗi ngày làm việc: cập nhật kho tiến độ (cái gì đổi cho người dùng trên staging, cái gì chờ Andy, cái gì đang chặn).
