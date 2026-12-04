# Implementation plan

> **Trạng thái (`K-D20b`):** Hoàn thiện kiến trúc cho `WRITINGSELF-0106` sau khi rà soát toàn bộ caller/trigger của `writing_assignments` và `_assignment_grading_tier` trên `staging@6c81ba744`. Mã cài đặt (`K-D20c`) thuộc lớp **`high-risk`** (`D-013`, `D-015`) và cần Andy duyệt riêng trước khi merge, áp migration, hoặc bật cờ.

## Architecture impact

### 1. Quyết định hướng kiến trúc: Chọn hướng `(b)` — đường tự luyện độc lập, không ghi `writing_assignments`

Đã rà soát toàn bộ codebase đọc/ghi `writing_assignments` (`backend/routers/`, `backend/services/`, `backend/migrations/`):

| Thành phần đang đọc/ràng buộc `writing_assignments` | Tác động nếu chọn hướng `(a)` (dùng dòng `writing_assignments`) | Trạng thái với hướng `(b)` |
|---|---|---|
| `services/access_code_permissions.py:665-718` (`student_has_writing_assignment`, `astudent_has_writing_assignment`) | Tồn tại 1 dòng `writing_assignments` tự động cấp quyền Writing bắc cầu cho học viên — **trái `FR-001`** (tài khoản chỉ có bài giao bị cấm tự luyện; dễ tự leo thang quyền) | Không bị ảnh hưởng |
| `services/credits.py:149-162` (`_class_cohort` -> `charge_plan`) | Mọi dòng `writing_assignments` (kể cả `cohort_id IS NULL`) đều bị tính là bài lớp (`legacy_class`), bỏ qua rule `legacy_code` vs `entitlement` | Gọi `acharge_plan(user_id, "writing_grading", assignment=None)`: mã cũ miễn phí (`legacy_code`), gói mới trừ credit (`entitlement`) |
| `routers/writing_student.py:1386` (`_assignment_grading_tier`) | Docstring đã chốt `"Self-practice has no assignment and never reaches here"`; phải đặt ngoại lệ tránh trượt vào `instructor` tier | Tự luyện luôn đi đường nộp riêng với `grading_tier='standard'`, không đi qua `_assignment_grading_tier` |
| `routers/writing_student.py:1573,1601,1850,1892,2280,2303` | Phải lọc thủ công tự luyện khỏi `GET /my-assignments`, `_resolve_active_assignment`, `_require_class_accepts_work`, timer đếm ngược | `my-assignments` giữ nguyên 100% là bài giao lớp/giáo viên |
| `routers/class_student.py:445-497`, `admin_writing_assignments.py`, `admin_writing_cohorts.py`, `admin_class_assignments.py`, `cohort_assignment_service.py`, `writing_give_status.py` | Nguy cơ lọt bài tự luyện vào `/my-class`, matrix admin, thống kê giao bài hoặc trigger backfill `auth.py:749` | Cách ly hoàn toàn (`FR-008`) |
| `migrations/037_writing_drafts.sql` & `services/student_skill_hub.py:210` | `writing_drafts.assignment_id` FK `NOT NULL` + trigger bảo vệ terminal mutation (`224`, `249`, `331`, `346`, `368`) | Phiên tự luyện & bản nháp nằm ở bảng riêng `writing_self_practice_sessions` |
| `services/writing_assignment_status_sync.py:24` | Đã thiết kế sẵn: essay không có assignment là 0-row no-op (`"an essay without an assignment (self-practice, mock exam) matches 0 rows"`) | Hoạt động nguyên trạng |
| `services/instructor_access.py:121-210`, `staff_attention.py:132-165,343-351`, `admin_search.py:120-157`, `routers/instructor.py:382-394` | Nhánh 2 của `instructor_owned_essay_ids` / `_essay_owned_by` lấy **mọi** `writing_essays` theo `students.instructor_id = me` | **Cần lọc thêm dù chọn hướng `(b)`:** loại các essay có `is_self_practice = true` khỏi nhánh 2 `instructor_access`, `essay_service.list_essays(owner_id/cohort_id)`, `staff_attention`, và `admin_search._teacher_essays` (`FR-008`) |

**Kết luận:** Chọn hướng **(b)** (đường nộp tự luyện riêng, không bao giờ chèn `writing_assignments`). Cách ly được toàn bộ bề mặt lớp học và test bài giao hiện có (`FR-007`), đồng thời giữ đúng rule tính lượt `D-020` khi đo lượt bật (`legacy_code` miễn phí, gói có credit trừ đúng 1 lượt Writing).

### 2. Bề mặt Backend & Frontend thay đổi ở `K-D20c`

- **Cờ điều khiển (`FR-002`):**
  - Giữ `WRITING_PROMPT_BANK_ENABLED` (cờ Kho đề).
  - Thêm `WRITING_SELF_PRACTICE_ENABLED: bool = False` trong `backend/config.py` (mặc định tắt ở mọi môi trường). Tự luyện chỉ mở khi **cả hai** cờ đều `True`.
- **Cổng quyền (`FR-001`, `FR-003`):**
  - Helper dùng chung `_require_self_practice_eligible(user_id, student_id)`: kiểm `WRITING_PROMPT_BANK_ENABLED and WRITING_SELF_PRACTICE_ENABLED`, `activation_gate.ensure_account_active(user_id)`, có bản ghi `students`, và `has_writing_permission(get_user_access_code_permissions(user_id))` (**tuyệt đối không** gọi `student_has_writing_assignment`).
  - Đề hợp lệ: `writing_prompts` thoả `is_active = true`, `exam_only = false`, và không bị ẩn bởi `test_data_visibility.hide_for()`. Kiểm tra lại cả khi mở phiên (`POST .../sessions`) và khi nộp (`POST .../submit`).
- **Tín dụng & Trả kết quả AI ngay (`FR-006`, `FR-012`):**
  - Dùng `credits.acharge_plan(user_id, "writing_grading", assignment=None)` (`new_feature=False`). Khi `credit_plan.metered` là `True`, gọi `essay_service.reserve_writing_credit(user_id, essay_id, f"writing_essay:{essay_id}", ...)` theo đúng mẫu SAGA tại `writing_student.py:2108-2117`.
  - Mọi bài tự luyện tạo `writing_essays` với `grading_tier="standard"`, `analysis_level=3`, `review_mode="ai_instant"`, `is_self_practice=True`, `self_practice_prompt_id=prompt_id`, kèm snapshot `prompt_image_url` và `prompt_image_analysis` (nếu đã review).
  - Cập nhật `essay_service._settle_writing_credit_after_grade(essay_id)` (`:642-657`): tách phần `deliver_writing_essay_instant(essay_id)` chạy ngay khi `essay.review_mode == "ai_instant"` kể cả khi `credit_metering` đang tắt hoặc học viên dùng `legacy_code` (phần `commit_for_resource` vẫn chỉ chạy khi `_metering_on_or_unknown()` bật). Bài lớp (`review_mode IS NULL` hoặc `'teacher_review'`) không bị tự trả.
  - Cập nhật `essay_service.current_prompt_image_for_essay` và `reviewed_prompt_facts_for_essay` (`:1740-1800`) fallback đọc `writing_essays.self_practice_prompt_id` khi essay không có dòng `writing_assignments`.
- **Frontend:**
  - `frontend/app/(authed-writing)/writing/dashboard/`: `page-shell.tsx` + `writing-behavior.tsx` (và `writing-exam-room.tsx` / `writing-exam-room-controller.ts` nếu chạy dưới `examRoomEnabled('writing')`) bổ sung chỉ số `"Hôm nay còn N/3 bài tự luyện"`, nút `"Viết đề này"` trên Kho đề, khóa ở `0/3` kèm `"Bạn đã nộp đủ 3 bài hôm nay. Mở lại lúc 00:00."`, trình soạn đếm lên (không tự nộp, không hạn nộp), mở lại bài dở (`FR-016`), hỗ trợ query `?self_practice_prompt_id=<uuid>`, và gắn nhãn `"Tự luyện"` trong `"Bài đã viết"`.
  - `frontend/app/(authed-writing-result)/writing/result/writing-result-v2.tsx`: thay `WRITING_RETRY_HREF = null` bằng logic đọc `essay.retry_eligible` + `essay.self_practice_prompt_id` từ `GET /api/writing/my-essays/{id}` để hiện `"Viết lại bài này"` -> `/writing/dashboard?self_practice_prompt_id=<id>` (`FR-013`).
  - `frontend/app/(authed-admin-writing-queue)/admin/writing/`: thêm bộ lọc & nhãn `"Tự luyện"` (`FR-014`).

## Data and contracts

### 1. Migration forward (`515_writing_self_practice.sql`, cấp số từ `register.tsv` ở `K-D20c`)

1. **Mở rộng `public.writing_essays`:**
   - `ALTER TABLE public.writing_essays ADD COLUMN IF NOT EXISTS is_self_practice boolean NOT NULL DEFAULT false;`
   - `ALTER TABLE public.writing_essays ADD COLUMN IF NOT EXISTS self_practice_prompt_id uuid REFERENCES public.writing_prompts(id) ON DELETE SET NULL;`
   - Partial index `idx_writing_essays_self_practice ON public.writing_essays (student_id, created_at DESC) WHERE is_self_practice = true AND deleted_at IS NULL`.
2. **Bảng `public.writing_self_practice_sessions` (bài dở & chống double submit, thay `writing_assignments` + `writing_drafts`):**
   - Cột: `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`, `student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE`, `user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE`, `prompt_id uuid NOT NULL REFERENCES public.writing_prompts(id) ON DELETE RESTRICT`, `status text NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','submitted','abandoned'))`, `draft_text text NOT NULL DEFAULT ''`, `word_count integer GENERATED ALWAYS AS (... giống 037_writing_drafts ...) STORED`, `paste_events jsonb NOT NULL DEFAULT '[]'::jsonb`, `elapsed_seconds integer NOT NULL DEFAULT 0 CHECK (elapsed_seconds >= 0)`, `started_at timestamptz NOT NULL DEFAULT now()`, `submitted_at timestamptz`, `essay_id uuid REFERENCES public.writing_essays(id) ON DELETE SET NULL`, `submit_request_id uuid`, `submit_text_sha256 text`, `created_at timestamptz NOT NULL DEFAULT now()`, `updated_at timestamptz NOT NULL DEFAULT now()`.
   - `CREATE UNIQUE INDEX uq_writing_self_practice_in_progress ON public.writing_self_practice_sessions (student_id, prompt_id) WHERE status = 'in_progress';` (đảm bảo tối đa 1 bài dở mỗi đề/học viên theo `FR-016`).
   - `CREATE UNIQUE INDEX uq_writing_self_practice_submit_req ON public.writing_self_practice_sessions (submit_request_id) WHERE submit_request_id IS NOT NULL;`.
   - Trigger `update_updated_at_column()`. RLS bật + `REVOKE ALL ON TABLE ... FROM PUBLIC, anon, authenticated`.
3. **Bảng & RPC giữ/hoàn suất ngày nguyên tử theo `Asia/Saigon` (`FR-004`, `FR-005`, `FR-015`):**
   - `public.writing_self_practice_daily_quota (user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE, quota_date date NOT NULL, used_count integer NOT NULL DEFAULT 0 CHECK (used_count BETWEEN 0 AND 3), updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, quota_date))`
   - `public.writing_self_practice_quota_events (request_id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE, quota_date date NOT NULL, essay_id uuid REFERENCES public.writing_essays(id) ON DELETE SET NULL, state text NOT NULL CHECK (state IN ('reserved','refunded')), created_at timestamptz NOT NULL DEFAULT now(), refunded_at timestamptz)`
   - **RPC `fn_writing_self_practice_reserve(p_user_id uuid, p_request_id uuid, p_daily_limit integer DEFAULT 3) -> jsonb`:**
     - `v_date := (pg_catalog.now() AT TIME ZONE 'Asia/Saigon')::date;`
     - Kiểm trước nếu `p_request_id` đã có trong `writing_self_practice_quota_events`:
       - Nếu cùng `p_user_id`: trả `{"status":"replay","quota_date":..., "used_count":...}` không cộng thêm suất.
       - Nếu khác `p_user_id`: trả `{"status":"request_key_conflict"}`.
     - `INSERT INTO writing_self_practice_daily_quota(user_id, quota_date, used_count) VALUES (p_user_id, v_date, 0) ON CONFLICT DO NOTHING;`
     - `SELECT used_count INTO v_used FROM writing_self_practice_daily_quota WHERE user_id = p_user_id AND quota_date = v_date FOR UPDATE;`
     - Nếu `v_used >= p_daily_limit`: trả `{"status":"limit_reached","used_count":v_used,"quota_date":v_date}`.
     - Ngược lại: `UPDATE ... SET used_count = v_used + 1` và `INSERT INTO writing_self_practice_quota_events(..., state='reserved')`, trả `{"status":"reserved","used_count":v_used+1,"quota_date":v_date}`.
   - **RPC `fn_writing_self_practice_release(p_request_id uuid, p_essay_id uuid DEFAULT NULL) -> jsonb`:**
     - Dùng khi SAGA rollback hoặc khi `_bg_grade_essay` chuyển `essay.status = 'failed'` sau khi hết retry (`FR-004`).
     - Atomic `UPDATE writing_self_practice_quota_events SET state = 'refunded', refunded_at = now() WHERE request_id = p_request_id AND state = 'reserved' RETURNING user_id, quota_date`; chỉ khi có dòng chuyển trạng thái mới giảm `used_count = greatest(used_count - 1, 0)` (không bao giờ hoàn 2 lần cho cùng `request_id`).
   - RLS bật + `REVOKE ALL` trên cả 2 bảng & `REVOKE ALL / GRANT EXECUTE TO service_role` trên 2 RPC.
   - **Cập nhật `fn_admin_writing_queue_page` (từ mig 300):** thêm `p_self_practice boolean DEFAULT NULL` (lọc `AND (p_self_practice IS NULL OR essay.is_self_practice = p_self_practice)`) và trả `essay.is_self_practice` trong `page_rows`; nhớ `DROP FUNCTION` bản 7 tham số cũ trong cùng giao dịch trước khi `CREATE FUNCTION` bản 8 tham số.
   - **Bảo toàn dữ liệu & xoá tài khoản (`ACCOUNTDATA-0100`):** bổ sung hai bảng mới vào `account_data_inventory.py` / `trial_evidence.py` theo quy chuẩn repo (FK `ON DELETE CASCADE` đã dọn theo `users`/`students`).

### 2. Hợp đồng API

| Method · path | Response / Quy tắc | Lỗi |
|---|---|---|
| `GET /api/writing/self-practice/eligibility` | `{enabled, eligible, reason, limit: 3, used, remaining, timezone: "Asia/Saigon", reset_at, active_sessions: [{session_id, prompt_id, word_count, updated_at}]}` (chỉ hiện suất/phiên dở khi `enabled && eligible`) | 401 chưa đăng nhập |
| `POST /api/writing/self-practice/sessions` body `{prompt_id}` | Tìm phiên `in_progress` sẵn có của `(student_id, prompt_id)` hoặc tạo mới; **không trừ suất ngày**; trả `{session_id, reused, prompt, draft_text, word_count, elapsed_seconds, quota}` | 403 tắt cờ / không đủ `FR-001`; 404/409 đề không hợp lệ (`FR-003`) |
| `GET /api/writing/self-practice/sessions/{session_id}` | Đọc phiên sở hữu bởi `student_id`, trả trạng thái + `prompt` (kèm signed URL nếu hợp lệ) + `draft_text` + `elapsed_seconds` + `quota` | 403/404 |
| `PATCH /api/writing/self-practice/sessions/{session_id}/draft` body `{draft_text, elapsed_seconds?, paste_events?}` | Lưu nháp khi `status == 'in_progress'`; không đụng `writing_assignments` | 403/404; 409 đã nộp |
| `POST /api/writing/self-practice/sessions/{session_id}/submit` body `{essay_text?, request_id}` | Thứ tự: (1) replay `submit_request_id` -> receipt (`replayed: true`) hoặc 409; (2) kiểm cờ + `FR-001` + đề `FR-003` + `detect_flags` (nếu flagged: lưu `essay` terminal `delivered` không giữ suất AI và không gọi AI); (3) `fn_writing_self_practice_reserve` (`>=3` -> 429, **0 AI call**); (4) `acharge_plan` + `reserve_writing_credit` nếu metered (lỗi -> hoàn suất, giữ nháp); (5) SAGA `create_essay_row_only(review_mode='ai_instant', is_self_practice=True, self_practice_prompt_id=...)` -> atomic UPDATE `sessions` -> `schedule_grading_job` + BG task | 402 hết credit; 403 quyền/cờ; 409 đề ngừng mở / race; 429 `daily_limit_reached` kèm `reset_at` (`00:00` ngày mai); 503 giữ nháp |
| `GET /api/writing/my-essays` & `GET /api/writing/my-essays/{essay_id}` | Bổ sung `is_self_practice: bool`, `self_practice_prompt_id: uuid|null`, `retry_eligible: bool` (chỉ `true` khi hai cờ bật + đủ `FR-001` + đề `self_practice_prompt_id` còn `is_active` và `not exam_only`) | Giữ nguyên |
| `GET /api/admin/writing/essays` & `/essays/page` | Bổ sung query `self_practice?: bool` và trường `is_self_practice: bool` mỗi dòng | Giữ nguyên |

## UI and interaction

- Xem bảng đầy đủ trạng thái tại [`ui-states.md`](ui-states.md).
- Chỉ dùng token màu `--av-*` / `.av2-root`, hỗ trợ light/dark và viewport `390px` / `1280px`.
- Mở bài tự luyện từ Kho đề (`"Viết đề này"`) hoặc từ phiếu kết quả (`"Viết lại bài này"` -> `/writing/dashboard?self_practice_prompt_id=<id>`): khôi phục bản nháp dở dang cùng đề (`FR-016`), giữ đồng hồ đếm lên (`elapsed_seconds`), tuyệt đối không hiện đếm ngược hay tự nộp (`FR-010`).
- Khi đạt `3/3` hoặc mất kết nối / đề chuyển `exam_only` giữa chừng: vô hiệu hoá thao tác nộp, hiển thị rõ lý do (`"Bạn đã nộp đủ 3 bài hôm nay. Mở lại lúc 00:00."`), giữ nguyên văn bản đã gõ để học viên đọc và sao chép (`FR-005`, `FR-016`).

## Work decomposition

Xem [`tasks.md`](tasks.md):
- **T001 (`K-D20b`, PR hiện tại):** Khoá hướng `(b)`, hợp đồng DB/RPC, hợp đồng API và phạm vi cách ly `writing_assignments` / `instructor_access` / `credits`.
- **T002–T004 (`K-D20c`, 1 hoặc 2 PR sau khi `K-D20b` vào `staging`, lớp `high-risk`):**
  1. Forward migration `515_writing_self_practice.sql` + rollback + PG17 test.
  2. Backend router/service tự luyện + vá `essay_service` / `instructor_access` / `staff_attention` / `admin_search` + regenerate `frontend/types/api.d.ts`.
  3. Frontend Kho đề, trình soạn, "Bài đã viết", `/writing/result`, và admin queue + test giả lập không gọi AI trả phí.
- **T005 (`K-D20c` DoD):** Dual Audit (Claude `opus` + Codex `gpt-6.2-sol`), trình Andy duyệt merge/áp migration/bật cờ staging, rồi nghiệm thu trực tiếp 3 bài thành công + bài 4 bị chặn + `"Viết lại bài này"`.

## Rollout and rollback

Xem [`rollout.md`](rollout.md):
- `WRITING_SELF_PRACTICE_ENABLED` mặc định `False` ở mọi môi trường.
- Áp migration `515` trên staging trước (hoặc theo đúng lệnh Andy duyệt ở `K-D20c`).
- Rollback tức thì bằng cách tắt cờ `WRITING_SELF_PRACTICE_ENABLED=False`; rollback migration chỉ dùng script rollback đi kèm khi cần.

## Verification strategy

- **Migration & Race PG17 (`K-D20c`):** test Postgres thật (`tests/test_migration_515_writing_self_practice.py`) xác nhận idempotency, rollback, RLS chặn `anon`/`authenticated`, và **hai coroutine song song gọi `fn_writing_self_practice_reserve` khi còn 1 suất (`used_count = 2`) chỉ cho đúng 1 `reserved` và 1 `limit_reached`**.
- **Backend pytest (`K-D20c`, bộ chấm giả):**
  - Tài khoản có mã Writing + student: nộp 3 bài thành công -> tạo 3 essay `review_mode='ai_instant'`, tự chuyển `delivered`; bài thứ 4 trả `429 daily_limit_reached`, **khẳng định số lần gọi provider chấm AI = `0`**.
  - Bài lỗi AI hoàn toàn (`failed`) hoàn trả đúng 1 suất (`used_count` giảm 1); retry cùng `request_id` replay idempotent.
  - Tính suất theo ngày `Asia/Saigon` (23:59 GMT+7 vs 00:00 GMT+7).
  - Tài khoản chỉ có quyền khoá hoặc chỉ có bài giao (`student_has_writing_assignment=True`) bị chặn `403`, không hiện tự luyện.
  - Học viên thuộc lớp có giáo viên (`students.instructor_id = me`): bài tự luyện **không** hiện ở `/my-assignments`, `/my-class`, `/instructor/essays`, `staff_attention`, `admin_search`; khi `credit_metering=True`, tài khoản mã cũ không bị trừ credit, tài khoản gói mới trừ đúng 1 credit.
  - Khi `WRITING_SELF_PRACTICE_ENABLED=False`: 100% test Kho đề và bài giao hiện có giữ nguyên không đổi.
- **Frontend (`Vitest` + `node --test` + `Playwright`):** test Kho đề ẩn/hiện nút theo quyền/cờ, bộ đếm `N/3`, khóa ở `0/3`, đồng hồ đếm lên không tự nộp, giữ nháp khi lỗi, nhãn `"Tự luyện"` ở `"Bài đã viết"` và admin filter, nút `"Viết lại bài này"` ở `/writing/result` (bật khi đề hợp lệ, ẩn khi đề `exam_only`/`is_active=false` hoặc thiếu quyền).
- **Lệnh chuẩn mọi PR (`K-D20b` & `K-D20c`):** `python3 backend/scripts/validate_specs.py`, `validate_specs.py --github-event`, `git diff --check`, và khi sửa backend API phải chạy sinh lại `frontend/types/api.d.ts` (`git diff --exit-code frontend/types/api.d.ts`).
