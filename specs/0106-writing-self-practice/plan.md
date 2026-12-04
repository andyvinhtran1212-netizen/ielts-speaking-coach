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

- **Cờ & giới hạn cấu hình (`FR-002`, `FR-007`):**
  - Giữ `WRITING_PROMPT_BANK_ENABLED` (cờ Kho đề).
  - Thêm `WRITING_SELF_PRACTICE_ENABLED: bool = False` và `WRITING_SELF_PRACTICE_DAILY_LIMIT: int = 3` (`>= 1`) trong `backend/config.py` (cờ mặc định tắt ở mọi môi trường). Tự luyện chỉ mở khi **cả hai** cờ đều `True`; đổi giới hạn ngày chỉ cần sửa cấu hình, không cần sửa mã hay migration.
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
  - `frontend/app/(authed-writing-result)/writing/result/writing-result-v2.tsx`: thay `WRITING_RETRY_HREF = null` bằng logic đọc `essay.retry_eligible` + `essay.retry_prompt_id` (được backend suy ra từ `self_practice_prompt_id` hoặc `writing_assignments.essay_id -> prompt_id`) từ `GET /api/writing/my-essays/{id}` để hiện `"Viết lại bài này"` -> `/writing/dashboard?self_practice_prompt_id=<retry_prompt_id>` mà không sửa bài cũ (`FR-012`, `FR-013`).
  - `frontend/app/(authed-admin-writing-queue)/admin/writing/`: thêm bộ lọc & nhãn `"Tự luyện"` (`FR-014`).

## Data and contracts

### 1. Migration forward (`515_writing_self_practice.sql`, cấp số từ `register.tsv` ở `K-D20c`)

1. **Mở rộng `public.writing_essays`:**
   - `ALTER TABLE public.writing_essays ADD COLUMN IF NOT EXISTS is_self_practice boolean NOT NULL DEFAULT false;`
   - `ALTER TABLE public.writing_essays ADD COLUMN IF NOT EXISTS self_practice_prompt_id uuid REFERENCES public.writing_prompts(id) ON DELETE SET NULL;`
   - Partial index `idx_writing_essays_self_practice ON public.writing_essays (student_id, created_at DESC) WHERE is_self_practice = true AND deleted_at IS NULL`.
2. **Bảng `public.writing_self_practice_sessions` (bài dở, khoá thực thi đơn & chống double submit, thay `writing_assignments` + `writing_drafts`):**
   - Cột: `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`, `student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE`, `user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE`, `prompt_id uuid NOT NULL REFERENCES public.writing_prompts(id) ON DELETE RESTRICT`, `status text NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','submitting','submitted','abandoned'))`, `draft_text text NOT NULL DEFAULT ''`, `word_count integer GENERATED ALWAYS AS (... giống 037_writing_drafts ...) STORED`, `paste_events jsonb NOT NULL DEFAULT '[]'::jsonb`, `elapsed_seconds integer NOT NULL DEFAULT 0 CHECK (elapsed_seconds >= 0)`, `started_at timestamptz NOT NULL DEFAULT now()`, `submitted_at timestamptz`, `essay_id uuid REFERENCES public.writing_essays(id) ON DELETE SET NULL`, `submit_request_id uuid`, `submit_lease_expires_at timestamptz`, `submit_text_sha256 text`, `created_at timestamptz NOT NULL DEFAULT now()`, `updated_at timestamptz NOT NULL DEFAULT now()`.
   - `CREATE UNIQUE INDEX uq_writing_self_practice_in_progress ON public.writing_self_practice_sessions (student_id, prompt_id) WHERE status IN ('in_progress','submitting');` (đảm bảo tối đa 1 bài chưa nộp mỗi đề/học viên theo `FR-016`, kể cả trong lúc đang nộp).
   - `CREATE UNIQUE INDEX uq_writing_self_practice_submit_req ON public.writing_self_practice_sessions (submit_request_id) WHERE submit_request_id IS NOT NULL;`.
   - Trigger `update_updated_at_column()`. RLS bật + `REVOKE ALL ON TABLE ... FROM PUBLIC, anon, authenticated`.
3. **Bảng & RPC giữ/hoàn suất ngày nguyên tử + một chủ thể thực thi theo `Asia/Saigon` (`FR-004`, `FR-005`, `FR-007`, `FR-008`, `FR-015`):**
   - `public.writing_self_practice_daily_quota (user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE, quota_date date NOT NULL, used_count integer NOT NULL DEFAULT 0 CHECK (used_count >= 0), updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, quota_date))` *(không đặt trần cứng `<= 3` ở DB constraint để `p_daily_limit` cấu hình vượt `3` vẫn hợp lệ dưới row lock RPC, `FR-007`)*.
   - `public.writing_self_practice_quota_events (request_id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE, session_id uuid NOT NULL REFERENCES public.writing_self_practice_sessions(id) ON DELETE CASCADE, quota_date date NOT NULL, essay_id uuid REFERENCES public.writing_essays(id) ON DELETE SET NULL, state text NOT NULL CHECK (state IN ('reserved','committed','refunded')), created_at timestamptz NOT NULL DEFAULT now(), refunded_at timestamptz)`
   - **RPC `fn_writing_self_practice_reserve(p_user_id uuid, p_session_id uuid, p_request_id uuid, p_daily_limit integer DEFAULT 3, p_lease_seconds integer DEFAULT 30) -> jsonb`:**
     - **Khóa đồng bộ trước khi tra biên nhận & khoá thực thi đơn (`one-executor lease`):** lấy `pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user_id::text, 20261204))` ngay đầu giao dịch và khóa phiên `SELECT id, user_id, status, essay_id, submit_request_id, submit_lease_expires_at FROM public.writing_self_practice_sessions WHERE id = p_session_id FOR UPDATE;` -> xác thực quyền sở hữu (`row.user_id = p_user_id`, sai trả `not_owner`). Mọi yêu cầu song song của cùng `user_id` hoặc cùng phiên đều tuần tự hóa hoàn toàn tại đây.
     - Nếu `row.status = 'submitted'`: kiểm tra `row.submit_request_id = p_request_id` -> trả `{"status":"already_committed","essay_id":row.essay_id}` (chỉ biên nhận, không giữ credit hay tạo bài mới); khác -> trả `{"status":"session_already_submitted"}` (`409`).
     - Nếu `row.status = 'submitting'` và `row.submit_lease_expires_at > pg_catalog.now()` (đang có **đúng 1** yêu cầu khác chạy phần SAGA bên ngoài transaction):
       - Nếu `row.submit_request_id = p_request_id` (retry trùng lúc đang xử lý): trả ngay `{"status":"submission_in_progress","same_request":true,"session_id":p_session_id}` — **tuyệt đối không** trả `reserved` hay chạy tiếp sang giữ credit/tạo essay/enqueue job; API trả trạng thái chờ `202` (không tạo thêm tài nguyên).
       - Nếu `row.submit_request_id <> p_request_id` (request khác nhưng cùng phiên): trả `{"status":"session_submitting_conflict","same_request":false}` (`409`, không trừ suất và không chạy song song).
     - Nếu `row.status = 'submitting'` nhưng lease đã hết hạn (`<= now()`, tiến trình trước treo trước khi commit): thu hồi lease cũ (`release` bản ghi `quota_events` còn `'reserved'` của `row.submit_request_id` nếu chưa commit, đưa phiên về `'in_progress'`) trước khi xử lý yêu cầu hiện tại để không kẹt nháp vĩnh viễn.
     - `v_date := (pg_catalog.now() AT TIME ZONE 'Asia/Saigon')::date;`
     - Đảm bảo & khóa dòng hạn mức hôm nay: `INSERT INTO public.writing_self_practice_daily_quota(user_id, quota_date, used_count) VALUES (p_user_id, v_date, 0) ON CONFLICT DO NOTHING;` rồi `SELECT used_count INTO v_used FROM public.writing_self_practice_daily_quota WHERE user_id = p_user_id AND quota_date = v_date FOR UPDATE;`.
     - Tra `SELECT * INTO v_evt FROM public.writing_self_practice_quota_events WHERE request_id = p_request_id FOR UPDATE;` **sau khi đã giữ khóa**:
       - Chưa có bản ghi: nếu `v_used >= GREATEST(COALESCE(p_daily_limit, 3), 1)` trả `{"status":"limit_reached","used_count":v_used,"quota_date":v_date}`; ngược lại tăng `used_count = v_used + 1`, chèn `writing_self_practice_quota_events(..., state='reserved')`, và chuyển `writing_self_practice_sessions` sang `status = 'submitting', submit_request_id = p_request_id, submit_lease_expires_at = pg_catalog.now() + make_interval(secs => GREATEST(COALESCE(p_lease_seconds, 30), 5))`, trả `{"status":"reserved","lease_owner":true,"used_count":v_used + 1,"quota_date":v_date}`.
       - Đã có, `v_evt.user_id <> p_user_id` hoặc `v_evt.session_id <> p_session_id`: trả `{"status":"request_key_conflict"}`.
       - Đã có, `v_evt.state = 'committed'`: trả `{"status":"replay","essay_id":v_evt.essay_id,"quota_date":v_evt.quota_date}`.
       - Đã có, `v_evt.state = 'refunded'` (lần thử trước lỗi tín dụng / rollback trước khi commit, nháp vẫn giữ nguyên): **cấp lại nguyên tử (`reacquire`)** — kiểm lại `v_used >= p_daily_limit` (`limit_reached` nếu người dùng đã hết suất từ yêu cầu khác), ngược lại tăng `used_count = v_used + 1` trên `(p_user_id, v_date)`, cập nhật `writing_self_practice_quota_events SET quota_date = v_date, state = 'reserved', refunded_at = NULL, essay_id = NULL WHERE request_id = p_request_id AND state = 'refunded'`, và chiếm lease `'submitting'` trên phiên, trả `{"status":"reserved","lease_owner":true,"used_count":v_used + 1,"quota_date":v_date,"reacquired":true}`.
   - **RPC `fn_writing_self_practice_commit(p_session_id uuid, p_request_id uuid, p_essay_id uuid, p_text_sha256 text) -> jsonb` & `fn_writing_self_practice_release(p_request_id uuid, p_essay_id uuid DEFAULT NULL) -> jsonb`:**
     - `commit` chạy khi SAGA tạo xong `essay_id`: khoá user & phiên `FOR UPDATE`, kiểm `session.submit_request_id = p_request_id`, chuyển `writing_self_practice_sessions` (`status = 'submitted', submitted_at = now(), essay_id = p_essay_id, submit_text_sha256 = p_text_sha256, submit_lease_expires_at = NULL`) và `quota_events` (`state = 'committed', essay_id = p_essay_id`) trong cùng 1 transaction.
     - `release` lấy cùng `pg_advisory_xact_lock` theo `user_id` của bản ghi sự kiện; dùng khi rollback SAGA (`state = 'reserved'`, đồng thời trả phiên về `'in_progress'`, xoá `submit_request_id` / `submit_lease_expires_at` nếu đang giữ bởi `p_request_id` để học viên sửa/nộp lại được) hoặc khi `_bg_grade_essay` chuyển essay sang `'failed'` sau khi hết retry (`state IN ('reserved','committed')`, giữ nguyên phiên `'submitted'`). Chuyển `state -> 'refunded'` đúng 1 lần (`AND state <> 'refunded'`) rồi giảm `used_count = greatest(used_count - 1, 0)` theo đúng `v_evt.quota_date` đã trừ ban đầu (an toàn qua mốc nửa đêm `00:00` GMT+7, không bao giờ hoàn 2 lần).
   - **Nhánh bài bị gắn cờ (`detect_flags`):** cập nhật phiên `status = 'in_progress' -> 'submitted'` dưới khoá phiên tương tự (không tiêu suất AI, không gọi AI) để hai request flagged song song cùng phiên cũng chỉ sinh đúng 1 essay terminal.
   - RLS bật + `REVOKE ALL` trên cả 2 bảng & `REVOKE ALL / GRANT EXECUTE TO service_role` trên 3 RPC.
   - **Cập nhật `fn_admin_writing_queue_page` (từ mig 300):** thêm `p_self_practice boolean DEFAULT NULL` (lọc `AND (p_self_practice IS NULL OR essay.is_self_practice = p_self_practice)`) và trả `essay.is_self_practice` trong `page_rows`; nhớ `DROP FUNCTION` bản 7 tham số cũ trong cùng giao dịch trước khi `CREATE FUNCTION` bản 8 tham số.
   - **Bảo toàn dữ liệu & xoá tài khoản (`ACCOUNTDATA-0100`):** bổ sung hai bảng mới vào `account_data_inventory.py` / `trial_evidence.py` theo quy chuẩn repo (FK `ON DELETE CASCADE` đã dọn theo `users`/`students`).

### 2. Hợp đồng API

| Method · path | Response / Quy tắc | Lỗi |
|---|---|---|
| `GET /api/writing/self-practice/eligibility` | `{enabled, eligible, reason, limit, used, remaining, timezone: "Asia/Saigon", reset_at, active_sessions: [{session_id, prompt_id, word_count, updated_at}]}` (`limit` lấy từ `WRITING_SELF_PRACTICE_DAILY_LIMIT` mặc định `3`; chỉ hiện suất/phiên dở khi `enabled && eligible`) | 401 chưa đăng nhập |
| `POST /api/writing/self-practice/sessions` body `{prompt_id}` | Tìm phiên `in_progress` sẵn có của `(student_id, prompt_id)` hoặc tạo mới; **không trừ suất ngày**; trả `{session_id, reused, prompt, draft_text, word_count, elapsed_seconds, quota}` | 403 tắt cờ / không đủ `FR-001`; 404/409 đề không hợp lệ (`FR-003`) |
| `GET /api/writing/self-practice/sessions/{session_id}` | Đọc phiên sở hữu bởi `student_id`, trả trạng thái + `prompt` (kèm signed URL nếu hợp lệ) + `draft_text` + `elapsed_seconds` + `quota` | 403/404 |
| `PATCH /api/writing/self-practice/sessions/{session_id}/draft` body `{draft_text, elapsed_seconds?, paste_events?}` | Lưu nháp khi `status == 'in_progress'`; không đụng `writing_assignments` | 403/404; 409 đã nộp |
| `POST /api/writing/self-practice/sessions/{session_id}/submit` body `{essay_text?, request_id}` | **Chỉ 1 chủ thể duy nhất thực thi SAGA:** (1) kiểm quyền + đọc replay `status == 'submitted'` -> receipt (`replayed: true`) hoặc `409`; (2) kiểm cờ + `FR-001` + đề `FR-003` + `detect_flags` (nếu flagged: khoá phiên `'in_progress' -> 'submitted'` tạo đúng 1 essay terminal `delivered`, 0 suất AI); (3) `fn_writing_self_practice_reserve(user_id, session_id, request_id, limit)`: **chỉ** kết quả `status == 'reserved'` (`lease_owner == true`) mới đi tiếp sang bước (4)–(5)! Nếu `already_committed`/`replay` -> trả receipt (`200`); nếu `submission_in_progress` (retry trùng lúc chủ thể đầu đang chạy) -> trả `202` trạng thái chờ `{status: "submitting", session_id, request_id}` **không giữ credit / không tạo essay / không enqueue job**; nếu `session_submitting_conflict`/`session_already_submitted` -> `409`; nếu `limit_reached` -> `429` (**0 AI call**); (4) `acharge_plan` + `reserve_writing_credit` nếu metered (lỗi -> `fn_writing_self_practice_release`, trả phiên về `'in_progress'` giữ nháp); (5) SAGA `create_essay_row_only(review_mode='ai_instant', is_self_practice=True, self_practice_prompt_id=...)` -> `fn_writing_self_practice_commit` -> `schedule_grading_job` + BG task (kèm `GET /api/writing/self-practice/sessions/{session_id}/submission?request_id=...` đối chiếu biên nhận sau `202`/timeout giống `/my-assignments/{id}/submission`) | 202 đang xử lý (trùng request); 402 hết credit; 403 quyền/cờ; 409 đề ngừng mở / xung đột phiên; 429 `daily_limit_reached` kèm `reset_at` (`00:00` ngày mai); 503 giữ nháp |
| `GET /api/writing/my-essays` & `GET /api/writing/my-essays/{essay_id}` | Bổ sung `is_self_practice: bool`, `self_practice_prompt_id: uuid|null`, `retry_prompt_id: uuid|null`, `retry_eligible: bool`: tìm đề gốc từ `essay.self_practice_prompt_id` (bài tự luyện) hoặc fallback qua `writing_assignments.essay_id -> prompt_id` (bài đã giao; giữ nguyên bài cũ không ghi đè). `retry_eligible` chỉ `true` khi hai cờ bật + người xem đủ `FR-001` + đề gốc thoả điều kiện Kho đề `FR-003` (`is_active=true`, `not exam_only`, không bị ẩn test); ngược lại `retry_eligible: false, retry_prompt_id: null` | Giữ nguyên |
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

- **Migration & Race PG17 (`K-D20c`):** test Postgres thật (`tests/test_migration_515_writing_self_practice.py`) xác nhận idempotency, rollback, RLS chặn `anon`/`authenticated`, cấu hình `p_daily_limit = 4` cho phép đúng 4 request khác nhau và chặn request thứ 5, và kiểm concurrency cho:
  1. Hai coroutine song song gọi `fn_writing_self_practice_reserve` với **hai `request_id` khác nhau** khi còn 1 suất cuối (`used_count = 2`, limit `3`): chỉ cho đúng `1` `reserved` và `1` `limit_reached`.
  2. Hai coroutine song song gọi `fn_writing_self_practice_reserve` với **cùng `request_id`** ở suất cuối: chỉ **1** lần trả `reserved` (`lease_owner=true`), lần còn lại trả `submission_in_progress` (khi đang xử lý) hoặc `already_committed`/`replay` (sau khi commit); không lỗi unique, không trừ trùng suất, và không trả sai `limit_reached`.
  3. Lỗi giữ credit (`fn_writing_self_practice_release` -> `state='refunded'`, phiên về `'in_progress'`) rồi nộp lại với **cùng `request_id`**: reacquire hợp lệ dưới row lock (kiểm lại limit ngày) và sau khi thành công chỉ tiêu tổng cộng đúng `1` suất.
- **Backend pytest ở ranh giới API + hàng đợi (`K-D20c`, bộ chấm giả):**
  - Test đồng thời 2 request `POST /api/writing/self-practice/sessions/{id}/submit` (**cùng `request_id`** khi yêu cầu đầu đang giữ credit / tạo essay, và **2 `request_id` khác nhau trên cùng phiên**): khẳng định đúng **`1` `writing_essays` row, `1` credit hold (`reserve_writing_credit` call), `1` `writing_jobs` row, và `1` biên nhận commit** (yêu cầu thứ hai chỉ nhận `202` chờ / `replay` hoặc `409`, tuyệt đối không tạo bài/job thứ hai).
  - Tài khoản có mã Writing + student: nộp 3 bài thành công -> tạo 3 essay `review_mode='ai_instant'`, tự chuyển `delivered`; bài thứ 4 trả `429 daily_limit_reached`, **khẳng định số lần gọi provider chấm AI = `0`**; tăng `WRITING_SELF_PRACTICE_DAILY_LIMIT = 4` cho phép 4 bài và chặn bài 5 không cần sửa DB.
  - Bài lỗi AI hoàn toàn (`failed`) hoàn trả đúng 1 suất (`used_count` giảm 1); replay cùng `request_id` cho bài đã commit trả idempotent receipt; lỗi giữ credit rồi retry cùng `request_id` reacquire đúng 1 suất.
  - Tính suất theo ngày `Asia/Saigon` (23:59 GMT+7 vs 00:00 GMT+7).
  - Phiếu kết quả `GET /api/writing/my-essays/{id}` (`FR-012`): bài **đã giao** (`writing_assignments.essay_id -> prompt_id`) có đề còn hiệu lực trong Kho đề (`is_active=true`, `exam_only=false`) trả `retry_eligible=true` + `retry_prompt_id` và mở được phiên tự luyện mới mà không sửa bài gốc; bài (giao hoặc tự luyện) có đề đã tắt/`exam_only` trả `retry_eligible=false, retry_prompt_id=null`.
  - Tài khoản chỉ có quyền khoá hoặc chỉ có bài giao (`student_has_writing_assignment=True`) bị chặn `403`, không hiện tự luyện.
  - Học viên thuộc lớp có giáo viên (`students.instructor_id = me`): bài tự luyện **không** hiện ở `/my-assignments`, `/my-class`, `/instructor/essays`, `staff_attention`, `admin_search`; khi `credit_metering=True`, tài khoản mã cũ không bị trừ credit, tài khoản gói mới trừ đúng 1 credit.
  - Khi `WRITING_SELF_PRACTICE_ENABLED=False`: 100% test Kho đề và bài giao hiện có giữ nguyên không đổi.
- **Frontend (`Vitest` + `node --test` + `Playwright`):** test Kho đề ẩn/hiện nút theo quyền/cờ, bộ đếm `N/3`, khóa ở `0/3`, đồng hồ đếm lên không tự nộp, giữ nháp khi lỗi, nhãn `"Tự luyện"` ở `"Bài đã viết"` và admin filter, nút `"Viết lại bài này"` ở `/writing/result` (bật cho cả bài tự luyện lẫn bài đã giao có đề hợp lệ trong Kho đề; ẩn khi đề bị rút/`exam_only` hoặc thiếu quyền).
- **Lệnh chuẩn mọi PR (`K-D20b` & `K-D20c`):** `python3 backend/scripts/validate_specs.py`, `validate_specs.py --github-event`, `git diff --check`, và khi sửa backend API phải chạy sinh lại `frontend/types/api.d.ts` (`git diff --exit-code frontend/types/api.d.ts`).
