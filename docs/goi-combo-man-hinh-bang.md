# Gói Combo — Bảng đo màn học viên (Mục 1259 · D-1645 · Đợt 1)

- **SHA nền:** `3d5e2e235` (`origin/staging`)
- **Nhánh:** `feat/1259-combo-exam-screens-matrix`
- **Môi trường đo:** Next.js `16.4.6` (Turbopack, `http://127.0.0.1:3126`) + Chromium headless (`chromium_headless_shell-1223`), máy chủ giả theo đúng khuôn `frontend/types/api.d.ts` + `backend/routers/mock_exams.py` + `backend/services/mock_exam_service.py` + `backend/services/student_tests.py`. `0` AI, `0` migration, `0` cờ, `0` Postgres, `0` sửa mã sản phẩm.
- **Ảnh lỗi (ngoài git):** `/Volumes/Kingston SSD/Code/_xuong-tmp/1259-screenshots/` (chỉ dữ liệu giả, tên `Học viên Giả 1259`).
- **Hành trình CI duy nhất (Đợt 1):** `frontend/tooling/verify-combo-exam-k8-learner.mjs` gắn vào `.github/workflows/next-native-browser.yml` — **PASS trong `5.57s`** (`0` console error, `0` 404).
- **Tổng số ô sweep tự động:** `534` ô (`verify-combo-exam-screens-1259.mjs`, `K1–K13` × `sequential`/`retake` × `legacy`/`v2` × `390`/`768`/`1280`) + `7` probe biên (`probe-1259.mjs`).
- **An ninh:** `0` ca học viên lợi dụng được phát hiện trong Đợt 1.

## Tóm tắt lỗi & phát hiện Đợt 1

| # | Mức | Màn / Kịch bản | Hiện tượng thực tế (đã chạy Chromium) | `file:dòng` nghi ngờ | Ảnh / bằng chứng |
|---|---|---|---|---|---|
| 1 | **Lỗi** | `/mock-exam` phòng Writing khi `writing_tasks_set: []` và `active_section: 'writing'` (biên K10) | Hiện hai ô giả **`Task 1 (No question available for Task 1) · Words: 0 · minimum 150`** và **`Task 2 · Words: 0 · minimum 250`** dù kỳ không giao Writing. | `frontend/lib/mock-exam-model.mjs:284-285, :297` | Probe `EDGE-empty-writing_tasks_set-mock-room` (`1280/1280`, `errs=0`) |
| 2 | **Lỗi (nhỏ, chữ cứng)** | `/mock-exam?sitting=<id>` ở `390px` (mọi kỳ) | Cổng chặn điện thoại `FullTestPhoneBlock` chỉ kích hoạt khi `!params.value.sittingId && !state`; mở trực tiếp `?sitting=` ở `390px` vào thẳng phòng chờ không qua màn chặn điện thoại. Mở `?code=` ở `390px` vẫn chặn đúng và không nhắc phần kỳ không có. | `frontend/app/(authed-mock-exam)/mock-exam/mock-exam-runner.tsx:1718` | Probe `K10-390px-with-sitting-id` (`390/390`, `errs=0`) |
| 3 | **Lỗi (nhỏ, chữ cứng)** | `/home` (legacy) & `/tests` (legacy header) | Thẻ mở đầu `/home` và eyebrow `/tests` ghi cứng `"Thi thử Full Test 4 kỹ năng"` kể cả khi học viên chỉ được giao kỳ 1–3 kỹ năng; tile `/home` khi `overall_ready: true` ghi cứng `"Xem điểm 4 kỹ năng + chữa bài →"`. | `frontend/app/(authed-home)/home/home-behavior.tsx:599`; `frontend/app/(authed-home)/home/page-shell.tsx:165`; `frontend/app/(authed-full-test)/tests/page.tsx:24` | Sweep `legacy|home` & `v2|home` (`1280/390`) |
| 4 | Lưu ý (chờ đối chiếu nếu có Speaking thiếu phần) | `K13` màn `speaking_pending` | Ghi `"Complete the three-part Speaking section to finish the test."` — đúng cho K13 đủ 3 Part; cần rà nếu sau này có kỳ Speaking ít hơn 3 Part. | `frontend/app/(authed-mock-exam)/mock-exam/mock-exam-room.tsx:150` | Probe `K13-speaking-pending-submitted` |
| 5 | Lưu ý (chờ Đợt 2 — màn thầy) | `/admin/mock-reviews` | Các ô duyệt bài thuộc Đợt 2 đang chờ mục đã có: **`1241`**, **`1248`**, **`1057`** (chưa có trong `3d5e2e235`). | `backend/services/mock_review_workflow.py` | Xem `1241.md`, `1248.md`, `1057.md` |

> Ghi chú kỹ thuật ngoài `1259`: `frontend/components/ui/result/result-sheet.module.css:53` có selector `:global(.top-fixes__item) :global(.top-fixes__learn) a` không thuần CSS Modules (webpack `next dev --webpack` từ chối, Turbopack chấp nhận). Không sửa trong PR này.

## Bảng kết quả từng kỳ (K1–K13 · Đợt 1 — màn học viên)

Cỡ màn: `/tests`, `/tests/mock/result`, `/home`, `/progress` đo `390` & `1280`; `/mock-exam` phòng chờ/viết/nộp đo `768` & `1280`; cột `390 chặn ĐT` đo `/mock-exam?code=...` ở `390px`.

| Kỳ | Tổ hợp | Kiểu | `/tests` (cũ/mới) | `390 chặn ĐT` | `/mock-exam` chờ | `/mock-exam` Writing | `/mock-exam` xong | `/tests/mock/result` (cũ/mới) | `/home` & `/progress` |
|---|---|---|---|---|---|---|---|---|---|
| K1 | L40 + R40 + W(T1+T2) | `sequential` / `retake` | Đạt (0 tràn; lưu ý #3 legacy header) | Đạt | Đạt | Đạt (`Section 3 of 3`, T1+T2) | Đạt | Đạt | Đạt (lưu ý #3 legacy `/home`) |
| K2 | Nghe ngắn (10 câu) | `sequential` / `retake` | Đạt | Đạt | Đạt (chỉ Listening) | — (không có Writing) | Đạt | Đạt (`8/10`, không `/40`, lý do rõ) | Đạt (lưu ý #3) |
| K3 | Đọc ngắn (13 câu) | `sequential` / `retake` | Đạt | Đạt | Đạt (chỉ Reading) | — (không có Writing) | Đạt | Đạt (`9/13`, không `/40`, lý do rõ) | Đạt (lưu ý #3) |
| K4 | Chỉ Task 2 ở ô 1 | `sequential` / `retake` | Đạt | Đạt | Đạt (chỉ Writing) | Đạt (`Section 1 of 1`, nhãn Task 2, không Task 1) | Đạt | Đạt (nhãn Task 2, không Task 1) | Đạt (lưu ý #3) |
| K5 | Chỉ Task 2 ở ô 2 | `sequential` / `retake` | Đạt | Đạt | Đạt (chỉ Writing) | Đạt (`Section 1 of 1`, nhãn Task 2, không Task 1) | Đạt | Đạt (nhãn Task 2, không Task 1) | Đạt (lưu ý #3) |
| K6 | Hai Task 1 | `sequential` / `retake` | Đạt | Đạt | Đạt (chỉ Writing) | Đạt (`Task 1A`/`Task 1B`, không Task 2) | Đạt | Đạt (`Task 1A` thiếu + `Task 1B` có phiếu, probe `K6-result-v2-task1A-task1B`) | Đạt (lưu ý #3) |
| K7 | Task 2 ở ô 1 + Task 1 ở ô 2 | `sequential` / `retake` | Đạt | Đạt | Đạt (chỉ Writing) | Đạt (`Task 2` + `Task 1`) | Đạt | Đạt | Đạt (lưu ý #3) |
| K8 | L10 + R13 + Task 2 (**CI**) | `sequential` / `retake` | Đạt (CI `5.57s`) | Đạt | Đạt (CI `5.57s`) | Đạt (`Section 3 of 3`, chỉ Task 2, không Task 1; `retake` giao riêng `['reading']` chỉ hiện Reading) | Đạt | Đạt (`8/10`, `9/13`, không `/40`, không Task 1, không Overall; CI `5.57s`) | Đạt (lưu ý #3) |
| K9 | R13 + Task 1 | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt (`Section 2 of 2`, chỉ Task 1, không Task 2) | Đạt | Đạt (`9/13`, không `/40`, không Task 2) | Đạt (lưu ý #3) |
| K10 | L40 + R40, không Writing | `sequential` / `retake` | Đạt | Đạt | Đạt (chỉ L+R; lưu ý Lỗi #2 nếu mở `?sitting=` ở `390px`) | **Lỗi #1** (khi biên `active_section='writing'` + `writing_tasks_set=[]`) | Đạt | Đạt (không nhắc Task 1/2) | Đạt (lưu ý #3) |
| K11 | Chỉ Writing (T1+T2) | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt (`Section 1 of 1`, T1+T2) | Đạt | Đạt | Đạt (lưu ý #3) |
| K12 | Chỉ Task 1 General | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt (`Section 1 of 1`, nhãn Task 1) | Đạt | Đạt (probe `K12-result-v2-blank-band`: lý do 80/150 từ rõ) | Đạt (lưu ý #3) |
| K13 | Đủ LRW + Speaking | `sequential` / `retake` | Đạt | Đạt | Đạt | Đạt | Đạt (lưu ý #4 `speaking_pending`) | Đạt (`Overall 6.5` khi đủ 4 band) | Đạt |

## Phạm vi đã kiểm / chưa kiểm ở Đợt 1

- **Đã kiểm live trên Chromium:** `/tests` (cũ & mới), `/mock-exam?code=` (`390` phone block), `/mock-exam?sitting=` (chờ / Writing / xong / biên `writing_tasks_set: []` / `assigned_skills: ['reading']` / `speaking_pending`), `/tests/mock/result` (cũ & mới, đề ngắn, `Task 1A`/`1B`, band trống, `too_short`, `missing`), `/home` (cũ & mới), `/progress` (mới).
- **Chưa kiểm đầy đủ ở Đợt 1:** Iframe Nghe/Đọc `mock_embed=1` với fixture nhiều section audio/bài đọc đầy đủ (đã rà mã `listening-test-session.tsx` & `reading-exam-session.tsx`: không ghi cứng `/40`). Các API phụ của `/home` & `/progress` (`/api/class/me`, `/sessions/*`, `/api/quiz/progress`) trả rỗng trong probe biên; kết quả sweep đầy đủ lần 1 (`1259-results.json`, `534` ô) và lần 2 (`1259-results-2.json`, `286` ô) lưu tại `/Volumes/Kingston SSD/Code/_xuong-tmp/`.
- **Đợt 2 (chưa làm):** màn thầy (`/admin/mock-tests`, `/admin/mock-live`, `/admin/mock-reviews`, phiếu in, bảng giờ làm bài) + hành trình CI K6 phía thầy.
