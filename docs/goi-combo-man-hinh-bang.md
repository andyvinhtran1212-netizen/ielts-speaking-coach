# Gói Combo — Bảng đo màn học viên & màn thầy (Mục 1259 · D-1645 · Sau khi gộp 1241)

- **SHA nền:** `1563484e3614442b307db9570f26fcf6b14932e5` (`origin/staging`, đã có `#3909` / `1241` và `#3910` / `use-ai-credits`)
- **Nhánh:** `feat/1259-combo-exam-screens-matrix` (gộp `staging@1563484e3` tại `72d08e4f9`, Bước 2 `1259-2-sau-khi-gop-1241.diff` tại `3b801d914`, tree `473a798629c3b5e4f58eaf0a0fdc733edc0d6471`)
- **Môi trường đo:** Next.js `16.4.6` (`next dev`, Turbopack, `http://localhost:3129`) với đúng bộ biến môi trường CI của `.github/workflows/next-native-browser.yml` (`TEST_PORT`, `AVER_API_BASE=http://127.0.0.1:3999`, `NEXT_NATIVE_FIXTURE_PORT=3999`, `AVER_SUPABASE_URL=https://example.supabase.co`, `AVER_SUPABASE_ANON_KEY=test-anon-key`, `AVER_ENVIRONMENT=test`, `SUPABASE_URL=https://example.supabase.co`, `AVER_ENABLE_UI_LIBRARY=1`) + Chromium headless (`chromium_headless_shell-1223`). `0` AI, `0` migration, `0` cờ, `0` Postgres, `0` sửa mã sản phẩm.
  - *Ghi chú sandbox:* `npm run build` trong sandbox không tải được Google Fonts (`fonts.googleapis.com`), nên bản đo chạy trên `next dev` với `runtime-config.js` sinh từ đúng biến CI (`environment=test`) và cùng origin `http://localhost:3129` như CI.
- **Ảnh & JSON bằng chứng (ngoài git):** `/Volumes/Kingston SSD/Code/_xuong-tmp/1259-v2-learner-merged.json`, `1259-admin-post1241-final.json`, `1259-post1241-reviews-2.json`, `1259-v2-shots-learner/`, `1259-v2-shots-admin/` (dữ liệu giả `Học viên Giả 1259`).
- **Kiểm tra 2 hành trình CI trên nền `1563484e3` (3 lượt liên tiếp + negative proof):**
  - `frontend/tooling/verify-combo-exam-k8-learner.mjs` (đã thêm stub `/sessions/full-test-credits` `{ metered: false }` và `/api/me/credits/summary` `{ status: 'unmetered' }` do `#3910`): **3/3 PASS** (`6.50s`, `4.21s`, `4.88s`). Negative proof (`max=40` giả): **RED `exit=1`** tại dòng 231, đã khôi phục SHA-256 `00e652de33997714...`.
  - `frontend/tooling/verify-combo-exam-k6-admin.mjs` (sau `1259-2-sau-khi-gop-1241.diff`, kiểm `T1A 170`, `T1B 185`, không `T2`): **3/3 PASS** (`1.62s`, `0.87s`, `0.86s`). Negative proof (`writing_labels` trả `Task 1`/`Task 2` thay vì `Task 1A`/`Task 1B`): **RED `exit=1`** (`T1 170 · T2 185 từ`), đã khôi phục SHA-256 `a2b4fa0011b268eb...`.
- **Tổng hợp số ô đo lại (có khóa `SCREEN_MARKER` — chỉ ghi `Đạt` khi màn thật sự hiện):**
  - **Phía học viên (`534` ô):** **`532 Đạt` · `1 LỖI` · `1 CHƯA ĐO`**
    - `1 CHƯA ĐO`: `K3 sequential v2 home 390` (1 khung tải chậm chưa kịp render trước timeout vòng lặp `waitSettle`).
    - `1 LỖI`: `K8 retake legacy tests 1280` (1 khung tải chậm hiện header legacy `"4 kỹ năng"` chưa kịp mount thẻ `K8 Short Combo`).
    - Các màn `/progress` (đủ fixture 6 kỹ năng + `/auth/me` `profileBase`), `/home` (v2 `/api/student/today` + `/api/class/me`), `/mock-exam` (`mock-waiting` siết dấu hiệu theo chế độ `sequential`/`retake`, `mock-writing`, `mock-submitted`, `phone-block`), `/tests/mock/result`: đã mở và hiện đúng nội dung.
  - **Phía thầy (`182` ô — sau `1241`):** **`162 Đạt` · `20 LỖI` · `0 CHƯA ĐO`**
    - `/admin/mock-exams`: **`26/26 Đạt`**
    - `/admin/mock-tests`: **`26/26 Đạt`**
    - `/admin/mock-live`: **`26/26 Đạt`**
    - `/admin/mock-reviews` (bảng lớp, có `writing_labels` từ `1241`): **`26/26 Đạt`**
    - `/admin/mock-reviews` (chi tiết, có `blankable_reasons` từ `1241`): **`26/26 Đạt`**
    - `/admin/mock-pacing?sitting=`: **`20 Đạt` · `6 LỖI` (A2)**
    - `/admin/mock-reviews/report` (phiếu in): **`12 Đạt` · `14 LỖI` (A7 — phát hiện mới)**
- **An ninh:** `0` ca học viên lợi dụng được phát hiện.

---

## Tóm tắt lỗi & lưu ý Đợt 1 (màn học viên)

| # | Mức | Màn / Kịch bản | Hiện tượng thực tế (đã chạy Chromium) | `file:dòng` nghi ngờ | Ảnh / bằng chứng |
|---|---|---|---|---|---|
| 1 | **Lưu ý** (hạ theo thư `0980`: máy chủ không mở phần Viết cho kỳ không có Writing) | `/mock-exam` phòng Writing khi biên `writing_tasks_set: []` và `active_section: 'writing'` | Hiện hai ô giả `Task 1 (No question available for Task 1) · minimum 150` và `Task 2 · minimum 250` nếu gặp trạng thái biên giả lập không xảy ra từ máy chủ thật. | `frontend/lib/mock-exam-model.mjs:284-285, :297` | Probe biên Đợt 1 (`EDGE-empty-writing_tasks_set-mock-room`) |
| 2 | **Lỗi (nhỏ, chữ cứng)** | `/mock-exam?sitting=<id>` ở `390px` (mọi kỳ) | Cổng chặn điện thoại `FullTestPhoneBlock` chỉ kích hoạt khi `!params.value.sittingId && !state`; mở trực tiếp `?sitting=` ở `390px` vào thẳng phòng chờ. Mở `?code=` ở `390px` vẫn chặn đúng. | `frontend/app/(authed-mock-exam)/mock-exam/mock-exam-runner.tsx:1718` | Probe `K10-390px-with-sitting-id` |
| 3 | **Lỗi (nhỏ, chữ cứng)** | `/home` (legacy) & `/tests` (legacy header) | Thẻ mở đầu `/home` và eyebrow `/tests` ghi cứng `"Thi thử Full Test 4 kỹ năng"` kể cả khi chỉ giao 1–3 kỹ năng; tile `/home` khi `overall_ready: true` ghi cứng `"Xem điểm 4 kỹ năng + chữa bài →"`. | `frontend/app/(authed-home)/home/home-behavior.tsx:599`; `frontend/app/(authed-home)/home/page-shell.tsx:165`; `frontend/app/(authed-full-test)/tests/page.tsx:24` | Sweep `home` & `tests` |
| 4 | Lưu ý | `K13` màn `speaking_pending` | Ghi `"Complete the three-part Speaking section to finish the test."` — đúng cho K13 đủ 3 Part; cần rà nếu có kỳ Speaking ít hơn 3 Part. | `frontend/app/(authed-mock-exam)/mock-exam/mock-exam-room.tsx:150` | Probe `K13-speaking-pending-submitted` |

> Ghi chú kỹ thuật ngoài `1259`: `frontend/components/ui/result/result-sheet.module.css:53` có selector `:global(.top-fixes__item) :global(.top-fixes__learn) a` không thuần CSS Modules (`next dev --webpack` từ chối, Turbopack chấp nhận). Không sửa trong PR này.

## Bảng kết quả từng kỳ (K1–K13 · Đợt 1 — màn học viên)

| Kỳ | Tổ hợp | Kiểu | `/tests` (cũ/mới) | `390 chặn ĐT` | `/mock-exam` chờ | `/mock-exam` Writing | `/mock-exam` xong | `/tests/mock/result` (cũ/mới) | `/home` & `/progress` |
|---|---|---|---|---|---|---|---|---|---|
| K1 | L40 + R40 + W(T1+T2) | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt | Đạt | Đạt | Đạt (lưu ý #3 legacy `/home`) |
| K2 | Nghe ngắn (10 câu) | `sequential` / `retake` | Đạt | Đạt | Đạt | — | Đạt | Đạt (`8/10`, không `/40`) | Đạt |
| K3 | Đọc ngắn (13 câu) | `sequential` / `retake` | Đạt | Đạt | Đạt | — | Đạt | Đạt (`9/13`, không `/40`) | `seq v2 home 390`: **Chưa đo** (1 khung chậm); còn lại Đạt |
| K4 | Chỉ Task 2 ở ô 1 | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt (`Section 1 of 1`, Task 2) | Đạt | Đạt | Đạt |
| K5 | Chỉ Task 2 ở ô 2 | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt (`Section 1 of 1`, Task 2) | Đạt | Đạt | Đạt |
| K6 | Hai Task 1 | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt (`Task 1A`/`Task 1B`) | Đạt | Đạt | Đạt |
| K7 | Task 2 ô 1 + Task 1 ô 2 | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt (`Task 2` + `Task 1`) | Đạt | Đạt | Đạt |
| K8 | L10 + R13 + Task 2 (**CI**) | `sequential` / `retake` | `retake legacy 1280`: **Lỗi** tải chậm; CI **3/3 PASS** (`6.50s/4.21s/4.88s`) | Đạt | Đạt (CI 3/3) | Đạt (CI 3/3) | Đạt (CI 3/3) | Đạt (`8/10`, `9/13`, không `/40`, không Task 1, không Overall; CI 3/3) | Đạt |
| K9 | R13 + Task 1 | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt | Đạt | Đạt | Đạt |
| K10 | L40 + R40, không Writing | `sequential` / `retake` | Đạt | Đạt | Đạt (lưu ý #2 `?sitting=` `390px`) | — (xem Lưu ý #1) | Đạt | Đạt | Đạt |
| K11 | Chỉ Writing (T1+T2) | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt | Đạt | Đạt | Đạt |
| K12 | Chỉ Task 1 General | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt | Đạt | Đạt | Đạt |
| K13 | Đủ LRW + Speaking | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt | Đạt (lưu ý #4) | Đạt (`Overall 6.5`) | Đạt |

---

## Tóm tắt lỗi & phát hiện Đợt 2 (màn thầy — `1280px`)

| # | Trạng thái / Mức | Số ô | Màn / Kỳ | Hiện tượng thực tế (đã chạy Chromium) | `file:dòng` | Ảnh / bằng chứng |
|---|---|---|---|---|---|---|
| A1 | **ĐÃ SỬA bởi `1241` (`#3909`)** | `0` ô lỗi (`52/52 Đạt`) | `/admin/mock-reviews` (`K4–K9, K12`) | Với `writing_labels` & `blankable_reasons` (`short_paper`/`custom_writing`) từ `1241`, bảng lớp hiển thị đúng nhãn thật (`T1A`/`T1B`, `T2`) và chi tiết hiển thị đúng lý do để trống band. | `1241` (`1563484e3`) | `1259-post1241-reviews-2.json` |
| A2 | **Lỗi** (đã mở rộng & xác nhận thực trên `?sitting=`) | `6` ô | `/admin/mock-pacing?sitting=` (`K4, K6, K7` × `sequential/retake`) | Nhãn Writing dựng cứng theo tên slot (`task.task === 'task1' ? 'Task 1' : 'Task 2'`), nên `K4` (chỉ Task 2 ở ô 1) hiện `Task 1 · SỐ TỪ: 180`, `K6` hiện `Task 1`/`Task 2`, `K7` bị đảo chỗ. | `frontend/app/(authed-admin)/(mock-live)/admin/mock-pacing/admin-mock-pacing.tsx:39` | `K4-sequential-pacing.png`, `K6-sequential-pacing.png`, `K7-sequential-pacing.png` |
| A3 | **Lỗi** (cùng gốc A2) | Rà mã | `/admin/mock-reviews` toast đưa bài vào hàng chấm | Toast ghi cứng `` `Đã đưa ${task === 'task1' ? 'Task 1' : 'Task 2'} vào hàng chấm.` `` theo tên slot. | `frontend/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews.tsx:377` | Rà mã xác nhận |
| A4 | **chờ mục `1248`** | — | `/admin/mock-reviews` | Trên `3d5e2e235` chưa có `writing_pending`. | `backend/services/mock_review_workflow.py` | Xem `1248.md` |
| A5 | **chờ mục `1057`** | — | `/admin/mock-reviews` | Trên `3d5e2e235` chưa có `band_mismatches`. | `backend/services/mock_review_workflow.py` | Xem `1057.md` |
| A6 | Lưu ý hợp đồng | — | `GET /admin/mock-exams/{id}/roster` | `normalizeReviewRoster` bắt buộc đủ 4 object snapshot (`listening`, `reading`, `writing`, `speaking`); trả `null` sẽ làm rơi cả dòng học viên. | `frontend/lib/admin-mock-reviews-model.mjs:48-99` | Gặp khi chạy `K6` CI lần đầu |
| A7 | **Lỗi MỚI** (phát hiện nhờ siết `SCREEN_MARKER` + `?review_id=`) | `14` ô | `/admin/mock-reviews/report` (`K2, K3, K4, K5, K8, K9, K12` × `sequential/retake`) | Phiếu báo điểm in ra dấu **`—`** trơ trọi cho kỹ năng đề ngắn hoặc 1 bài Writing (`LISTENING — · READING — · WRITING —`), **không hiện điểm thô (`8/10`, `9/13`) và không hiện lý do** (`không quy đổi` / `chưa có band`). | `frontend/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/report/admin-mock-review-report.tsx:55` | `K8-retake-report.png` |

## Bảng kết quả từng kỳ (K1–K13 · Đợt 2 — màn thầy `1280px`)

| Kỳ | Tổ hợp | Kiểu | `/admin/mock-exams` | `/admin/mock-tests` | `/admin/mock-live` | `/admin/mock-pacing?sitting=` | `/admin/mock-reviews` (lớp + chi tiết) | `/admin/mock-reviews/report` |
|---|---|---|---|---|---|---|---|---|
| K1 | L40 + R40 + W(T1+T2) | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt | Đạt (chờ `1248`, `1057`) | Đạt |
| K2 | Nghe ngắn (10 câu) | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt | Đạt | **Lỗi A7** (`LISTENING —`) |
| K3 | Đọc ngắn (13 câu) | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt | Đạt | **Lỗi A7** (`READING —`) |
| K4 | Chỉ Task 2 ở ô 1 | `sequential` / `retake` | Đạt | Đạt | Đạt | **Lỗi A2** (`Task 1`) | Đạt (`1241`) | **Lỗi A7** (`WRITING —`) |
| K5 | Chỉ Task 2 ở ô 2 | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt | Đạt (`1241`) | **Lỗi A7** (`WRITING —`) |
| K6 | Hai Task 1 (**CI**) | `sequential` / `retake` | Đạt | Đạt | Đạt | **Lỗi A2** (`Task 1`/`Task 2`) | Đạt (`1241`); CI **3/3 PASS** (`T1A/T1B`, `1.62s/0.87s/0.86s`) | Đạt |
| K7 | Task 2 ô 1 + Task 1 ô 2 | `sequential` / `retake` | Đạt | Đạt | Đạt | **Lỗi A2** (đảo `Task 1`/`Task 2`) | Đạt (`1241`) | Đạt |
| K8 | L10 + R13 + Task 2 | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt | Đạt (`1241`) | **Lỗi A7** (`L/R/W —`) |
| K9 | R13 + Task 1 | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt | Đạt (`1241`) | **Lỗi A7** (`R/W —`) |
| K10 | L40 + R40, không Writing | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt | Đạt | Đạt |
| K11 | Chỉ Writing (T1+T2) | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt | Đạt | Đạt |
| K12 | Chỉ Task 1 General | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt | Đạt (`1241`) | **Lỗi A7** (`WRITING —`) |
| K13 | Đủ LRW + Speaking | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt | Đạt | Đạt |
