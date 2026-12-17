# Implementation plan

## Architecture impact

Spec `CONTENTCODES-0107` bao phủ ba lớp sau khi được Andy duyệt (không viết mã trong PR spec hiện tại):

1. **Sổ đăng ký & Validator dùng chung (Backend + CI — có thể làm ngay sau khi duyệt spec `0107`, trước migration việc 4):**
   - `backend/content/code_registry.json`: sổ đăng ký hợp chuẩn cho 4 kỹ năng (`RD`, `LS`, `SP`, `WT`) + `quiz_banks`, định nghĩa regex, danh mục giá trị chuẩn (`collection`, `primary_question_type`, `level`, `part`, `topic`), watermark số thứ tự và ánh xạ mã cũ/bí danh.
   - `backend/services/content_code_registry.py` (tên mô-đun dự kiến) + test CI (`backend/tests/test_content_code_registry.py`): kiểm tra nhất quán sổ mã, từ chối mã trùng/rác/`UNKNOWN`/thuộc tính biến đổi, và tôn trọng quy tắc `D-031` (con `draft` dưới đề cha `published` là hợp lệ).
   - Tích hợp vào mọi đường `--dry-run` và `--import` hiện có của 4 kỹ năng (`reading_prose_import.py`, `import_reading_drills.py`, `import_cambridge_canonical_qa.py`, `import_listening_lessons.py`, `import_skill_drills.py`, `import_speaking_bank_admin.py`, `import_writing_prompts.py`, `import_course_exercise_bank.py`, `import_course_assessment_bank.py`, `import_grammar_banks.py`).
2. **Làm sạch dữ liệu production trước migration (`D-030`, `D-031`, `D-032`):**
   - Hoàn tất trình Andy duyệt từng lô và chạy theo thứ tự `D1 -> D2 -> D4 -> D5(b) -> D6 -> D7` trên production (còn `D3` đã đóng theo `D-031`).
3. **Migration việc 4 + `K-D29-2b` (`D-034` A3, Red Zone — chỉ mở sau khi xong việc 3 và `D1–D7`):**
   - Lấy số migration từ dải `RESERVE` (`500–999`, sau `516`) trong `backend/migrations/register.tsv` theo `MIGNUM-0058`.
   - Thêm cột `code` + cột phân loại (`collection`, `primary_question_type`, `level`, `part`, `topic`, `window_start`, `window_end`, `display_order`, `parent_code`, `canonical_code`) + bảng `content_code_aliases` + ràng buộc `UNIQUE` toàn bảng (bao gồm dòng đã cất/tắt) + RPC/backfill tất định.
   - Gộp `K-D29-2b`: (c) `sessions.topic_id` UUID binding cho Speaking (thay `ilike(title) limit 1`, giữ fallback tương thích ngược cho phiên cũ) và (d) `POST /admin/topics/bulk` chuẩn hoá + chống trùng nguyên tử trong DB.

## Data and contracts

### Bảng và cột bị tác động ở migration việc 4

| Bảng | Thay đổi chính dự kiến | Ràng buộc duy nhất mục tiêu |
|---|---|---|
| `reading_tests` | Chuẩn hoá `test_id` / `code`, thêm `collection`, `primary_question_type`, `level`, `topic`, `display_order`, `canonical_code` | `UNIQUE(code)` toàn bảng (gồm `archived`), tương thích `test_id` cũ qua `content_code_aliases` |
| `reading_passages` | Bổ sung `code` (`<parent>#P<n>` với `l3_test`, `RD-DR/VC-...` khi chuẩn hoá), giữ `slug` hiển thị | `UNIQUE(code)` (nullable tới khi backfill xong, sau đó `NOT NULL`) |
| `listening_tests` | Thêm `collection`, `primary_question_type`, `level`, `part`, `topic`, `display_order`, `canonical_code`; bản trùng `D1`/`D2` mang hậu tố phiên bản | Thay partial unique bằng `UNIQUE(test_id)`/`UNIQUE(code)` toàn bảng (gồm `archived`) |
| `listening_content` | Thêm `code` (`LS-LB-NNNN` hoặc `<parent>#S<n>`), `part`, `collection`, `display_order` | `UNIQUE(code)` toàn bảng |
| `topics` (Speaking) | Thêm `code` (`SP-P1/P2/P3-NNNN`), `parent_code` (Part 3 -> Part 2), `collection`, `level`, `topic`, `window_start`, `window_end`, `display_order`; giữ `category` tương thích tới khi UI chuyển xong | `UNIQUE(code)` toàn bảng; chống trùng tên trong cùng `(part, window)` theo quyết định dọn `D4` |
| `topic_questions` | Thêm `code` (`<topic_code>#Q<NN>`), chuẩn hoá `question_type` & `level` | `UNIQUE(code)` toàn bảng và `UNIQUE(topic_id, part, order_num)` sau khi xử lý 49 vị trí trùng |
| `writing_prompts` | Thêm `code` (`WT-1A/1G/T2-NNNN`), `collection`, `primary_question_type`, `level`, `topic`, `display_order`; đồng bộ `course_level` thay `course:N` tag; chuẩn hoá ảnh Task 1 về `prompts/<WT-CODE>/<sha>.<ext>` | `UNIQUE(code)` toàn bảng |
| `quiz_banks` | Sửa bẫy `UNIQUE` khi `topic_id IS NULL` (`UNIQUE(skill_area, code)`); đồng bộ cùng bộ phân loại kho | Không còn bank trùng `(skill_area, code)` khi `topic_id IS NULL` |
| `content_code_aliases` | Bảng mới: `alias_code TEXT PRIMARY KEY`, `canonical_code TEXT NOT NULL`, `entity_kind TEXT NOT NULL`, `entity_id UUID NOT NULL`, `is_historical_version BOOLEAN DEFAULT FALSE`, `note TEXT`, `created_at TIMESTAMPTZ` | Không cho phép `alias_code` chuẩn hoá đụng `code` của thực thể khác |
| `sessions` (Speaking `K-D29-2b`) | Thêm `topic_id UUID NULL REFERENCES public.topics(id)` + index; RPC/query ưu tiên `topic_id` khi tạo và tiếp tục sinh câu hỏi | Bảo đảm phiên chọn đúng `topics.id` kể cả khi tiêu đề trùng |

### Chuẩn hoá `D-031` trong validator và contract đọc

- `reading_tests` (`published`) với `reading_passages` (`draft`), và `listening_tests` (`published`) với `listening_content` (`draft`/`archived`) luôn hợp lệ trong mọi bước validate nhập và kiểm kho (`D-031`).
- Hợp đồng ghi lô và bảng `content_import_batches` / `content_import_batch_items` / `content_review_items` dùng `item_kind` và `item_id` theo `code` được định nghĩa đồng bộ trong [`CONTENTBATCH-0087`](../0087-content-import-batches/plan.md).

## UI and interaction

PR spec này không sửa giao diện. Các màn admin & học viên tương lai áp dụng đúng ranh giới ở [`ui-states.md`](ui-states.md):

- **Admin (`03-BACKLOG.md` mục 10 việc 6 + `ADMINIA-0074`):** hiện cột Mã (`code`), tìm theo mã/tên phía server, lọc theo 4 kỹ năng (gồm Speaking), loại, bộ sưu tập, lô, trạng thái chuẩn (`Nháp · Chờ duyệt · Chưa đăng · Đã đăng · Đã gỡ`), cảnh báo trùng khi tạo/sửa, tách trường `window_start`/`window_end` cho đợt forecast Speaking thay cho chuỗi `category` đọc cứng ở `admin-speaking-topics.tsx:425-431`.
- **Học viên (`03-BACKLOG.md` mục 10 việc 7):** chọn chủ đề Speaking gửi `topic_id` (UUID) thay tiêu đề (`speaking-behavior.tsx:349`); danh sách Reading, Listening, Speaking, Writing nhóm/lọc theo `collection`, `level`, `primary_question_type`, `topic` và sắp xếp theo `display_order`, **tuyệt đối ẩn `code` và UUID nội bộ**.

## Work decomposition

Thứ tự phụ thuộc cứng (bám `03-BACKLOG.md` mục 10 + `D-030` điểm 8 + `D-034` A3):

1. **T001 (`K-D29-3`, PR hiện tại):** Hoàn tất spec `CONTENTCODES-0107` + cập nhật `CONTENTBATCH-0087` -> trình Andy duyệt (`Spec, Andy duyệt`).
2. **T002 (Backend/CI, sau khi Andy duyệt `0107`):** Tạo `backend/content/code_registry.json`, module validator dùng chung (kèm `D-031`), bộ test CI, và nối validator vào chế độ `--dry-run` các script nhập của cả 4 kỹ năng.
3. **T003 (Red Zone từng lô dữ liệu `D-030`):** Hoàn tất soạn & trình Andy duyệt các lô sửa dữ liệu production `D1` (8 mã Listening), `D2` (69 Cambridge + 14 mock copy), `D4` (Speaking "Shoes" + 2 topic P3 rỗng + 49 vị trí `order_num`), khép `D5(b)`/`D-032`, `D6` (137 bộ Grammar cũ), `D7` (cất 3 mục thử). (`D3` đã đóng theo `D-031`.)
4. **T004 (Red Zone migration việc 4 + `K-D29-2b`):** Viết migration forward + rollback (lấy số trong dải `RESERVE` sau `516`), backfill `code`/`content_code_aliases`/cột phân loại, áp `UNIQUE` toàn bảng, và gộp `(c)` Speaking `sessions.topic_id` + `(d)` bulk `admin/topics` nguyên tử.
5. **T005 (`CONTENTBATCH-0087` việc 5 & việc 6–7 sau việc 4):** Chuyển toàn bộ importer sang hợp đồng chung ghi lô (`449`, `450`), sau đó triển khai giao diện Admin Kho đề (việc 6) và Chia mục học viên (việc 7).

## Rollout and rollback

Xem chi tiết điều kiện từng bước trong [`rollout.md`](rollout.md):

- **Thử staging trước toàn bộ:** Toàn bộ validator, backfill `code`, bảng `content_code_aliases`, migration việc 4 (`+ K-D29-2b`) chạy và kiểm trên Staging DB (`pg_advisory_lock(173204, 1)`) trước khi chạm Production.
- **Tương thích ngược khi triển khai từng chặng:** Giữ nguyên cột cũ (`test_id`, `category`, `topics.title`, `course_level`) và bảng `content_code_aliases` trong suốt cửa sổ chuyển tiếp để mọi endpoint đang chạy không gãy giữa chặng deploy backend/frontend.
- **Rollback:** Migration chỉ thêm cột/bảng mới và bí danh trước khi siết `NOT NULL`/`UNIQUE` (chỉ siết sau khi đã có backfill + clean `D1–D7`); rollback schema có file `rollback/NNN_*.sql` đi kèm được test trên PG17.

## Verification strategy

- **Trong PR spec này (`T001`):** `validate_specs.py` PASS toàn bộ repo specs, `git diff --check` sạch, không chạm mã ứng dụng/migration (`K-03` fastpath).
- **Trong các PR thực thi sau khi duyệt (`T002–T005`):**
  - `pytest` đơn vị + tích hợp Postgres (PG16/PG17 `REQUIRE_PG=1`) kiểm tra regex mã cấp mới tách biệt miễn trừ mã cũ đã đăng ký (gồm ca hồi quy bank Grammar `G-sentence-structures-simple-sentence` / `~hash16` PASS vs mã cấp mới sai định dạng chưa đăng ký FAIL), tách tra cứu nhập lại (`canonical`) khỏi mở đúng bản lịch sử (`REV01` / bài làm / lời giải / phản hồi) và đưa tham chiếu mơ hồ vào đối soát, chống trùng `code`/`alias_code`, quy tắc `D-031`, rollback migration, Speaking `topic_id` + concurrent `POST /admin/topics/bulk`, và dry-run toàn bộ danh mục script ở 4 kỹ năng.
  - `tsc --noEmit`, `vitest`, `node --test`, và bấm thử trực tiếp trên `https://staging.averlearning.com` (`D-021`) khi đụng UI Admin / Học viên ở việc 6–7.
