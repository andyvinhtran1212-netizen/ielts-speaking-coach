# Implementation plan

> **Trạng thái (`K-G12-B01-SPEC`):** Spec nháp `REWRITE-0090` đã thu gọn theo `D-058` và `71-so-loi-va-viet-lai.md` (Phần B). Chưa cài đặt mã nguồn hay migration nào; mọi PR cài đặt (`G12-B02` .. `G12-B06`) chỉ mở sau khi Andy duyệt `spec.md` (`draft -> approved`).

## Architecture impact

### 1. Bối cảnh tích hợp với codebase hiện hành

- **Nguồn dữ liệu bài viết & nhận xét (`writing_essays`, `writing_feedback`):**
  - Phiếu kết quả hiện dùng `GET /api/writing/my-essays/{essay_id}` (`backend/routers/writing_student.py:622`).
  - Các trường nhận xét trong `backend/models/writing_feedback.py`: `IdeaDevelopmentAnalysis` (`paragraph`, `originalIdea`, `issue`, `explanation`, `suggestion`), `MistakeAnalysis` (`original`, `mistakeType`, `explanation`, `suggestion`, `criterion`), `CoherenceAnalysisItem` (`location`, `issue`, `explanation`, `suggestion`), `WordToUpgradeItem` (`original`, `context`, `suggestions`, `category`), `sentenceStructureAnalysis`, `improvedEssay`, và `WritingFeedbackDeep.sentenceRewrites` (`:321`).
  - Nút `"Viết lại bài này"` trên `frontend/app/(authed-writing-result)/writing/result/writing-result-v2.tsx` đi qua `selfPracticeRetryHref(essay)` (tự luyện `WRITINGSELF-0106`), tách hoàn toàn với nút `"Viết lại đoạn này"` mới trỏ sang `/writing/essays/{essay_id}/rewrite`.
- **Cấu hình AI, ngân sách & ghi nhận chi phí:**
  - Mô hình flash hiện có: `settings.WRITING_FLASH_MODEL` mặc định `"gemini-3.8-flash"` (`backend/config.py:543`).
  - Hạch toán ngân sách và log token: `backend/services/ai_budget.py` (`ai_budget.guard(...)`, `fn_ai_budget_reserve` / `settle` / `release`) và `backend/services/ai_usage_logger.py` (`gemini_usage_tokens`, `schedule_usage_log`).
- **Phân quyền nhân sự & xoá dữ liệu tài khoản:**
  - Quyền đọc giáo viên/admin dùng `resolve_staff_scope` (`backend/services/staff_scope.py:61`) kết hợp kiểm tra sở hữu học viên/lớp (`instructor_access.py`).
  - Mọi bảng dữ liệu người dùng mới phải được liệt kê trong `backend/services/account_data_inventory.py` (`test_account_data_inventory.py` chặn migration thiếu đăng ký).

### 2. Kiến trúc module dự kiến (chặng `G12-B02`, `G12-B03`, `G12-B05`, `G12-B06`)

- **Backend services (`backend/services/`):**
  - `writing_paragraph_aligner.py` (thuần Python, deterministic): chia `essay_text` thành đoạn đánh số `1..N`, gán từng mục nhận xét (`ideaDevelopmentAnalysis`, `mistakeAnalysis`, `lexicalAnalysis`, `coherenceAnalysis`, `sentenceStructureAnalysis`) bằng chỉ số đoạn hợp lệ và khớp trích dẫn chuẩn hoá; phần còn dư / cấp toàn bài gom vào `"nhận xét chung"`.
  - `writing_rewrite_verifier.py` (thuần Python, deterministic):
    1. Kiểm trích dẫn (`FR-007`): chuẩn hoá văn bản (Unicode NFC, hạ chữ thường, gom khoảng trắng, bỏ dấu câu biên); nếu item nhãn `đã xử lý` không có `quote` khớp trong `rewrite_text`, ép nhãn xuống `còn`.
    2. Kiểm trùng 8 từ (`FR-008`): sinh tập 8-gram từ của `rewrite_text`, đối chiếu với `improvedEssay` và tất cả câu viết lại trong `sentenceRewrites` (nếu có); trả `overlap_flagged: bool` và `overlap_matches: list[str]` để gắn `"trùng bản sửa"`.
  - `writing_rewrite_service.py`:
    1. Kiểm điều kiện `WRITING_REWRITE_ENABLED` + quyền sở hữu `delivered` essay (gồm `is_self_practice`, loại trừ `sitting_id IS NOT NULL`) và giới hạn `140` từ.
    2. **Cổng dự toán cận trên trước mọi lời gọi (`FR-010`):** dựng đầy đủ `input_text` (system prompt + đoạn gốc + nhận xét gắn đoạn + `rewrite_text`), ấn định `max_output_tokens`, `thinking_tokens`, và `max_attempts_per_turn = 1` (không retry/fallback ngầm sau dispatch); gọi `ai_budget.estimate_or_none(...)` rồi nhân `max_attempts_per_turn`. Nếu kết quả là `None` hoặc `> WRITING_REWRITE_MAX_USD_PER_TURN` (`0.03`), từ chối fail-closed ngay (`0` lời gọi nhà cung cấp).
    3. **Khóa đồng bộ theo học viên giữ chỗ cả `in_flight` trên mọi đoạn + bảo vệ fencing (`FR-009`):** dưới `pg_advisory_xact_lock` theo `user_id`, (a) chuyển mọi `in_flight` đã hết `lease_expires_at` của `user_id` sang `timed_out` (giải phóng suất giữ nhưng giữ nguyên `fencing_token` đơn điệu, cộng vào `billable_attempts`, cấm auto-retry); (b) kiểm tra ngân sách hoàn tất cộng gộp cả `succeeded` lẫn `in_flight` còn hạn **trên mọi đoạn và mọi bài của `user_id`** (`(completed_daily + active_in_flight_daily) < 5` và `(completed_paragraph + active_in_flight_paragraph) < 3`) cùng trần `billable_attempts` (`5/đoạn`, `8/ngày` — giá trị đề xuất trình Andy duyệt); và (c) **commit bản ghi `writing_paragraph_rewrite_attempts` (`request_id`, `status = 'in_flight'`, `lease_expires_at`, `fencing_token`) trước khi mở HTTP/SDK tới Gemini**. Khi học viên còn `1/5` lượt ngày mà gửi hai đoạn khác nhau song song, chỉ 1 lượt vượt qua khóa để gọi AI.
    4. **Bọc AI + kiểm tra lease/fencing khi chốt kết quả:** Bọc gọi AI trong `ai_budget.guard(...)` dùng `settings.WRITING_FLASH_MODEL` (`temperature <= 0.2`), cấm auto-retry khi timeout; nếu lỗi non-timeout chắc chắn chưa tạo kết quả, cập nhật `in_flight -> failed` (nhả suất đang giữ khỏi `3/5`); nếu timeout/không rõ trạng thái, chuyển `in_flight -> timed_out` (nhả suất khỏi `3/5` nhưng giữ trong `billable_attempts`). Khi AI trả về hợp lệ, bước chốt kết quả tái khóa `user_id` trong DB và **chỉ insert `writing_paragraph_rewrites` khi `attempt` vẫn là `in_flight`, khớp `request_id` + `fencing_token`, chưa quá `lease_expires_at`, và tổng `succeeded` chưa vượt `3/đoạn` hay `5/ngày`** — nếu tiến trình về muộn sau khi hết lease/`timed_out`, từ chối ghi (không bao giờ ghi lần thứ 6 trong ngày hay thứ 4 của đoạn) và chỉ ghi `ai_usage_logger`. Trạng thái API phân tách rõ: đoạn hết vĩnh viễn `3/3` (không hẹn `00:00`), ngày hết `5/5` (`00:00` `Asia/Saigon`), và chạm cả hai trần cùng lúc.
- **Backend routers:**
  - `backend/routers/writing_student.py` (hoặc router tách nhỏ `writing_rewrite.py` gắn tiền tố `/api/writing`): `GET /api/writing/my-essays/{essay_id}/rewrites` (trả danh sách đoạn đã tách, nhận xét gắn từng đoạn, `"nhận xét chung"`, lịch sử viết lại, số suất đoạn & ngày còn lại) và `POST /api/writing/my-essays/{essay_id}/rewrites` (nộp `paragraph_index`, `rewrite_text`, `request_id`).
  - Đường đọc cho giáo viên/staff (`resolve_staff_scope`): `GET /api/instructor/essays/{essay_id}/rewrites` (hoặc endpoint tương đương trong router `instructor`/`admin_writing`) trả thống kê số lượt, nhãn đã xử lý / còn / lỗi mới và cờ `"trùng bản sửa"` ở mức chỉ đọc.
- **Frontend (`frontend/`):**
  - Phiếu kết quả (`writing-result-v2.tsx` và nhánh tương ứng nếu cần): thêm nút `"Viết lại đoạn này"` chỉ khi `WRITING_REWRITE_ENABLED` và bài đủ điều kiện, giữ nguyên `"Viết lại bài này"`.
  - Trang mới `/writing/essays/[id]/rewrite`: bố cục 2 cột `1280px` / xếp dọc `390px` theo token `--av-*` (`UIBASE-0056`), đồng hồ/đếm từ <= 140 từ, lưu nháp trình duyệt per `(essay_id, paragraph_index)`, hiển thị `"Đây không phải điểm"`, 3 nhãn màu phân biệt kèm icon/text (không chỉ dựa vào màu), cờ `"trùng bản sửa"`, lịch sử 3 phiên bản của từng đoạn và banner `0/5` mở lại `00:00` giờ VN.

## Data and contracts

### 1. Migration `482` (`backend/migrations/482_writing_paragraph_rewrites.sql`, block `G12`)

- Đăng ký số `482` trong `backend/migrations/register.tsv` (`480` đã dùng cho `SCOREPAIR-0102`, `481` dành cho `G12-C03b`).
- Hai bảng tách bạch (hoặc bảng hoàn tất + bảng đặt chỗ attempt trong `482_writing_paragraph_rewrites.sql`) để tách **hạn mức hoàn tất** (`3`/đoạn, `5`/ngày `Asia/Saigon`) khỏi **đặt chỗ lượt có thể tính phí** (`in_flight` / `succeeded` / `failed` / `timed_out` theo `request_id`):
  1. `public.writing_paragraph_rewrite_attempts`:
     - `request_id uuid PRIMARY KEY`
     - `essay_id uuid NOT NULL REFERENCES public.writing_essays(id) ON DELETE CASCADE`
     - `user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE`
     - `paragraph_index integer NOT NULL CHECK (paragraph_index >= 1)`
     - `status text NOT NULL CHECK (status IN ('in_flight','succeeded','failed','timed_out'))`
     - `quota_date date NOT NULL`
     - `estimated_upper_bound_usd numeric(14,6) NOT NULL`
     - `lease_expires_at timestamptz NOT NULL`
     - `fencing_token bigint NOT NULL CHECK (fencing_token >= 1)`
     - `rewrite_id uuid` (liên kết `writing_paragraph_rewrites.id` khi `succeeded`)
     - `created_at timestamptz NOT NULL DEFAULT now()`, `updated_at timestamptz NOT NULL DEFAULT now()`
     - Partial unique index `uq_writing_rewrite_in_flight ON public.writing_paragraph_rewrite_attempts (user_id, essay_id, paragraph_index) WHERE status = 'in_flight'` (cấm hai lượt gọi AI song song trên cùng đoạn) và index `(user_id, quota_date, status)` để đếm nguyên tử `completed_daily + active_in_flight_daily` trên **mọi đoạn** dưới `pg_advisory_xact_lock(user_id)`.
  2. `public.writing_paragraph_rewrites`:
  - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
  - `essay_id uuid NOT NULL REFERENCES public.writing_essays(id) ON DELETE CASCADE`
  - `student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE`
  - `user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE`
  - `paragraph_index integer NOT NULL CHECK (paragraph_index >= 1)`
  - `attempt_number integer NOT NULL CHECK (attempt_number >= 1)`
  - `request_id uuid NOT NULL UNIQUE REFERENCES public.writing_paragraph_rewrite_attempts(request_id)`
  - `source_paragraph_text text NOT NULL`
  - `rewrite_text text NOT NULL`
  - `word_count integer NOT NULL CHECK (word_count BETWEEN 1 AND 140)`
  - `ai_comparison_json jsonb NOT NULL` (lưu các mục sau khi đã chạy quote verification: nhãn `đã xử lý` / `còn` / `lỗi mới`, `quote`, `verified`, ghi chú ngắn)
  - `overlap_flagged boolean NOT NULL DEFAULT false`
  - `overlap_phrases jsonb NOT NULL DEFAULT '[]'::jsonb`
  - `model_name text NOT NULL`
  - `quota_date date NOT NULL` (ngày `Asia/Saigon` tại lúc gửi)
  - `created_at timestamptz NOT NULL DEFAULT now()`
- Ràng buộc & chỉ mục:
  - `UNIQUE (essay_id, paragraph_index, attempt_number)` và index `(user_id, quota_date)` để đếm nguyên tử dưới lock hàng/advisory xact lock (`pg_advisory_xact_lock` theo `user_id`).
- Bảo mật & xoá tài khoản:
  - `ALTER TABLE public.writing_paragraph_rewrite_attempts ENABLE ROW LEVEL SECURITY;` và `ALTER TABLE public.writing_paragraph_rewrites ENABLE ROW LEVEL SECURITY;`
  - `REVOKE ALL ON TABLE public.writing_paragraph_rewrite_attempts, public.writing_paragraph_rewrites FROM PUBLIC, anon, authenticated;` (backend dùng `service_role` qua RPC/FastAPI).
  - Cập nhật `backend/services/account_data_inventory.py` để phản ánh cả hai bảng mới trong luồng export và xoá tài khoản (`ACCOUNTDATA-0100`).

### 2. Hợp đồng cấu hình & API

- Biến cấu hình mới trong `backend/config.py`:
  - `WRITING_REWRITE_ENABLED: bool = False`
  - `WRITING_REWRITE_MAX_WORDS: int = 140`
  - `WRITING_REWRITE_MAX_PER_PARAGRAPH: int = 3`
  - `WRITING_REWRITE_DAILY_LIMIT: int = 5`
  - `WRITING_REWRITE_MAX_USD_PER_TURN: float = 0.03`
  - `WRITING_REWRITE_MAX_BILLABLE_PER_PARAGRAPH: int = 5`
  - `WRITING_REWRITE_MAX_BILLABLE_PER_DAY: int = 8`
- Hợp đồng API sinh tự động sang `frontend/types/api.d.ts` qua OpenAPI typegen trong `G12-B03`.
- Source of truth: kết quả đối chiếu, trạng thái `overlap_flagged`, đếm lượt đoạn/ngày đều tính và lưu tại backend/Postgres; nháp đang gõ trước khi bấm gửi giữ ở trình duyệt (`localStorage` theo `essay_id` + `paragraph_index`), không ghi đè dữ liệu đã gửi.

## UI and interaction

- Tuân thủ design system Bàn in (`--av-*` tokens, `.av-button`, light/dark mode, `prefers-reduced-motion: reduce`), giữ `1280px` 2 cột (`bên trái`: đoạn gốc + nhận xét đoạn, có tab/accordion xem `"nhận xét chung"`; `bên phải`: khung sửa 140 từ + nút Gửi + kết quả 3 nhãn + `"Đây không phải điểm"` + cảnh báo `"trùng bản sửa"`) và `390px` xếp dọc không tràn ngang.
- Các trạng thái đầy đủ (`Loading`, `Empty`, `Success`, `Error/retry`, `Permission`, `Responsive/theme/a11y`) được chi tiết hoá trong `ui-states.md`.

## Work decomposition

- **T001 (`G12-B01`, PR này):** Hoàn tất spec `REWRITE-0090` -> chờ Andy phê duyệt (`draft -> approved`). `owns: specs/0090-writing-rewrite/**, specs/README.md`
- **T002 (`G12-B02`, sau khi spec được duyệt):** Migration `482` (`writing_paragraph_rewrites`, `register.tsv`, `account_data_inventory.py`), dịch vụ chia/gắn đoạn (`writing_paragraph_aligner.py`), lớp hậu kiểm deterministic quote + 8-word overlap (`writing_rewrite_verifier.py`), và dịch vụ AI + trần 3/5 + `ai_budget`/`ai_usage_logger` (`writing_rewrite_service.py`). `depends: T001`
- **T003 (`G12-B03`):** Endpoints FastAPI viết lại đoạn + cờ `WRITING_REWRITE_ENABLED` + sinh lại `frontend/types/api.d.ts`. `depends: T002`
- **T004 (`G12-B05`):** Giao diện `/writing/essays/{id}/rewrite` (2 cột `1280px` / dọc `390px`, tối đa 140 từ, lưu nháp khi lỗi) và nút `"Viết lại đoạn này"` tách khỏi `"Viết lại bài này"`. `depends: T003`
- **T005 (`G12-B06`):** Đường xem chỉ đọc cho giáo viên/staff (`resolve_staff_scope`), chạy đánh giá 10 bài thật trên staging (`< $0.03/lượt`), Dual Audit Tier 2 và xin Andy bật cờ. `depends: T002, T004`

## Rollout and rollback

- `WRITING_REWRITE_ENABLED` luôn tắt mặc định khi merge code lên `staging` và `main`.
- Áp migration `482` trên staging trước production, chạy kiểm tra `test_account_data_inventory.py` và 10 ca đánh giá AI trên staging trước khi xin Andy bật cờ (`D-013`, `D-015`).
- Rollback sự cố trong vài giây bằng cách tắt `WRITING_REWRITE_ENABLED=false`; bảng `writing_paragraph_rewrites` tách rời hoàn toàn nên không ảnh hưởng `writing_essays`, `writing_feedback`, hay luồng tự luyện `WRITINGSELF-0106`.

## Verification strategy

### Bảng chi phí chi tiết (ngày xem `2026-12-30`, nguồn `backend/services/ai_pricing.py`)

- **`ANTHROPIC_MODEL_FAST` = `claude-haiku-5-5`** (`https://platform.claude.com/docs/en/models/haiku-5-5/overview`): `$0,10` input / `$0,50` output mỗi 1M token.
- **`WRITING_FLASH_MODEL` = `gemini-3.8-flash`** (`https://ai.google.dev/gemini-api/docs/pricing`): `$0,75/$3,75` tới `2026-12-31`; **`$1,50/$7,50` từ `2027-01-01`**.
- **Trần `$0,03/lượt` tính trên TỔNG cả lượt chính + dự phòng** (hỏng ở nhà đầu rồi gọi nhà thứ hai = trả hai lần).

| Cỡ đoạn (token ước: input / output) | `claude-haiku-5-5` | `gemini-3.8-flash` (2026) | `gemini-3.8-flash` (từ `2027-01-01`) | Tổng xấu nhất (`haiku` + `gemini 2027`) |
| --- | ---: | ---: | ---: | ---: |
| Ngắn ~60 từ (`1.200 / 400`) | `$0,000320` | `$0,002400` | `$0,004800` | `$0,005120` |
| Vừa ~100 từ (`1.600 / 600`) | `$0,000460` | `$0,003450` | `$0,006900` | `$0,007360` |
| Dài ~140 từ (`2.200 / 800`) | `$0,000620` | `$0,004650` | `$0,009300` | `$0,009920` |

**Ước chi phí tháng so với nền `~$175/tháng`** (số học viên thật: **`chưa có số`** — minh hoạ ở `N = 50` và `3N = 150`, đoạn vừa; xanh `<= 30%`, vàng `> 30%..100%`, đỏ `> 100%`):

| Kịch bản | Quy mô | `haiku-5-5` (% nền `$175`) | `gemini-3.8-flash` 2027 (% nền `$175`) | Tổng xấu nhất `haiku + gemini` (% nền `$175`) |
| --- | --- | ---: | ---: | ---: |
| Ước thường (`20 ngày × 2 = 40 lượt/HS/tháng`) | `N = 50` | `$0,92` (`0,5%` · xanh) | `$13,80` (`7,9%` · xanh) | `$14,72` (`8,4%` · xanh) |
| Ước thường (`40 lượt/HS/tháng`) | `3N = 150` | `$2,76` (`1,6%` · xanh) | `$41,40` (`23,7%` · xanh) | `$44,16` (`25,2%` · xanh) |
| Kịch trần hoàn tất (`30 ngày × 5 = 150 lượt/HS/tháng`) | `N = 50` | `$3,45` (`2,0%` · xanh) | `$51,75` (`29,6%` · xanh) | `$55,20` (`31,5%` · vàng) |
| Kịch trần hoàn tất (`150 lượt/HS/tháng`) | `3N = 150` | `$10,35` (`5,9%` · xanh) | `$155,25` (`88,7%` · vàng) | `$165,60` (`94,6%` · vàng) |
| Kịch trần billable (`30 ngày × 8 = 240 lượt/HS/tháng`) | `N = 50` | `$5,52` (`3,2%` · xanh) | `$82,80` (`47,3%` · vàng) | `$88,32` (`50,5%` · vàng) |
| Kịch trần billable (`240 lượt/HS/tháng`) | `3N = 150` | `$16,56` (`9,5%` · xanh) | `$248,40` (`141,9%` · đỏ) | `$264,96` (`151,4%` · đỏ) |

**Tỉ trọng của tài khoản dùng nhiều nhất** (`1` tài khoản chạm trần `240` lượt/tháng, phần còn lại `40` lượt/tháng; `> 25%` = **đỏ**):
- `N = 5`: `240 / 400` = **`60,0%` (đỏ)**
- `N = 10`: `240 / 600` = **`40,0%` (đỏ)**
- `N = 50`: `240 / 2.200` = **`10,9%` (xanh)**

**Chi phí lượt thử trước khi bật (10 đoạn tự viết dài ~140 từ):** `haiku-5-5` = **`$0,00620`**; xấu nhất 2 nhà = **`$0,09920`**.

> **Lưu ý:** Trần ngân sách `0033` đang tắt và `1098` chưa vào `staging`, nên không dựa vào đó để giữ chi phí. Migration `482` ghi **`"xin số"`**. Mọi lượt gọi phải đi qua `services/ai_router.py` và ghi `ai_usage_logger`.

- **Unit & deterministic contract tests (`G12-B02`):**
  - kiểm chứng chia đoạn, gắn nhận xét & rơi về `"nhận xét chung"`, hạ nhãn `đã xử lý -> còn` khi câu trích không có trong `rewrite_text`, bắt trùng >= 8 từ liên tiếp với cả `improvedEssay` và `sentenceRewrites`, chặn > 140 từ, không trừ credit;
  - **kiểm tra cổng dự toán `$0.03/lượt` trước khi gọi AI (`FR-010`):** cả hai nhánh (a) thiếu/lỗi dự toán (`estimate_or_none -> None`) và (b) dự toán cận trên toàn bộ đầu vào + `max_output_tokens`/`thinking_tokens` nhân số lần thử vượt `0.03` USD đều bị từ chối với **`0` provider calls**;
  - **kiểm tra giữ chỗ song song đa đoạn, fencing & hết hạn lease (`FR-009`):**
    - test **hai đoạn khác nhau gửi song song khi còn `1/5` suất ngày**: chỉ `1` lượt giữ chỗ & gọi AI thành công, lượt thứ 2 bị từ chối với `0` AI call;
    - test request timeout / quá lease & tiến trình trả về muộn: chuyển `timed_out` với `0` auto-retry, không ghi được bản thứ 6 trong ngày (hay thứ 4 của đoạn), giải phóng đúng suất giữ khi lỗi non-timeout (`failed`), và retry lặp chạm trần `billable_attempts` (`5/đoạn`, `8/ngày`) với `0` provider calls;
    - test phân tách thông báo & trạng thái: đoạn hết vĩnh viễn `3/3` (không có `00:00`), ngày hết `5/5` (có `00:00` `Asia/Saigon`), và chạm cả hai trần đồng thời; không lẫn với `WRITING_SELF_PRACTICE_DAILY_LIMIT = 3`.
- **DB & Security tests (`G12-B02` / `G12-B03`):** kiểm tra migration `482` trên PostgreSQL thật (`register.tsv`, RLS chặn `anon`/`authenticated`, `test_account_data_inventory.py`, race song song `request_id`, IDOR `403/404`, `resolve_staff_scope`).
- **Frontend tests (`G12-B05`):** React/contract tests kiểm tra nút `"Viết lại đoạn này"` vs `"Viết lại bài này"`, giới hạn 140 từ, giữ nháp khi AI lỗi, hiển thị `"Đây không phải điểm"` và `"trùng bản sửa"`, `1280px`/`390px` và light/dark.
- **Staging & Golden Evaluation (`G12-B06`, `D-021`):** đánh giá 10 bài có nhận xét giáo viên thật trên staging (đo token/USD trong `ai_usage_logger` < `$0.03`/lượt) + bấm thử live trên `https://staging.averlearning.com` trước khi xin Andy mở cờ production.
