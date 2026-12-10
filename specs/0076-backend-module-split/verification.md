# Verification

## Requirement coverage

Mọi dòng ở trạng thái `PENDING`: spec đang ở `draft`, chưa có dòng mã nào. Cột bằng chứng ghi
bằng chứng **dự kiến** theo task sẽ làm; khi mã merge, dòng đổi sang `PASS`/`MANUAL`/`N/A`
theo mẫu ở `specs/_templates/verification.md`.

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-001 | kind=test; ref=backend/tests/test_listening_package_seams.py re-export identity + full backend suite (T002–T008) | PENDING |
| FR-002 | kind=test; ref=test_listening_package_seams.py seam/undo/nested/missing-re-export cases; scenarios 2–5, 9 negative control (T002–T008) | PENDING |
| FR-003 | kind=command; ref=plan.md route + app.openapi() snapshot diff empty per PR; CI apitype-drift (T001–T010); scenario 1 | PENDING |
| FR-004 | kind=check; ref=sync_in_async_allowlist.tsv line count and test_no_raw_input_echo.py key count before = after, recorded in each PR (T001–T010) | PENDING |
| FR-005 | kind=test; ref=same checks for routers.admin and services.quiz_service; quiz_service._bank_content_cache identity (T009–T010) | PENDING |
| FR-006 | kind=check; ref=plan.md back-dependency scan prints nothing; review of import lines (T003–T008) | PENDING |
| FR-007 | kind=test; ref=test_listening_package_seams.py LOAD_GLOBAL resolution over every package function; scenario 6 negative control (T002–T008) | PENDING |
| FR-008 | kind=test; ref=test_listening_package_seams.py BaseModel model_rebuild/__pydantic_complete__; OpenAPI diff (T002–T008); scenario 7 | PENDING |
| FR-009 | kind=test; ref=test_listening_blackeye_guard_identity.py package-wide first-await guard + endpoint __globals__ identity; negative control (T002–T008); scenario 8 | PENDING |
| FR-010 | kind=test; ref=backend/tests/test_listening_package_seams.py::test_router_guard_and_logger_are_single_shared_objects (verified on staging@2afa5b762217: logger identity and name routers.listening across _SUBMODULES, 604 passed / 0 skipped across seam+guard+allowlist suites) | PASS |

## Ghi chú coverage sau merge

`validate_specs.py` không có cơ chế sửa coverage cho PR đã merge, nên các cặp commit/đường dẫn
còn thiếu được ghi ở đây. Các bảng ở trên không đổi.

- **#2413 (T001, head `dbf68271`)** merge vào staging ngày 21/11 khi gate Spec governance chưa
  được chạy lại sau #2398. Chạy lại `validate_specs.py --github-event` trên base sau #2398
  (`4b397732`) báo thiếu ownership cho các cặp sau. Mỗi cặp thuộc **FR-003** (đổi tên
  `routers/listening.py` thành package, route và OpenAPI giữ nguyên):
  - `d710df69:backend/routers/listening.py` (đường dẫn cũ bị xoá khi `git mv` sang
    `backend/routers/listening/__init__.py`).
  - `dbf68271:frontend/tests/admin-listening-content-editor-next-behavior.test.mjs`
  - `dbf68271:frontend/tests/admin-listening-gist-next-behavior.test.mjs`
  - `dbf68271:frontend/tests/admin-listening-mcq-next-behavior.test.mjs`
  - `dbf68271:frontend/tests/admin-listening-segments-next-behavior.test.mjs`
  - `dbf68271:frontend/tests/admin-listening-tests-detail.test.mjs`
  - `dbf68271:frontend/tests/admin-listening-true-false-next-behavior.test.mjs`
  - `dbf68271:frontend/tests/listening-landing-counts.test.mjs`
  - `dbf68271:frontend/tests/listening-test-player.test.mjs`

  Commit `dbf68271` chỉ đổi đường dẫn mà 8 test frontend đọc (một dòng mỗi file, sang
  `backend/routers/listening/__init__.py`). Không có mã chạy nào khác đổi. CI của #2413 trên head
  này xanh ở mọi job trừ gate metadata.
- **#2416 (T002, head `93dd30f6`)** cũng merge khi gate đỏ, nhưng khi chạy lại trên base sau #2413
  (`b6d1ce6f`) thì gate qua. Không thiếu cặp nào.

## Scenario 10 trên staging (sau T008, #2450 hold 4)

Chạy ngày 23/11/2026 trên staging, FE và BE cùng ở `cc6dd4c8f` (merge #2457, sau PR `attempts.py`
#2433). Railway deployment `c7b888df-9cef-4afd-8fb0-6f92aa95f51e`, app khởi động 05:09:09Z.
FE SHA đọc từ `data-release`, BE SHA từ `/health/runtime`.

- **Tài khoản:** tài khoản staging của anh Andy (`andyvinhtran1212`), theo lựa chọn của anh ngày
  23/11 ("dùng tài khoản anh cho Listening"). Không dùng tài khoản production.
- **Máy:** Chrome trên Mac mini (Browser 1).
- **Bài:** Listening IELTS, Bài 2 "Photosynthesis process completion" (form player, 2 câu điền
  từ, chế độ luyện "Không tính điểm"). Attempt `cc51432c-a035-44bc-9118-19a684b466f0`.

| Bước | Kết quả |
| --- | --- |
| Bắt đầu bài | `POST /api/listening/tests/{id}/attempts?standalone=true` 200 |
| Nghe audio | phát đủ 0:21 / 0:21 |
| Lưu đáp án | 2 lần `PATCH /api/listening/tests/attempts/{id}/answers` 200 |
| Tải lại trang (resume) | cùng attempt id; `GET …?attempt_id=…` và `guided-state` 200; hai ô vẫn còn `dioxide`, `chlorophyll`; "2/2 câu đã thử" |
| Đối chiếu câu 1 | thành công (log: reveal 200) |
| Nộp | chuyển sang `/listening/programmes/result/{id}`; log: `submit` 200 |
| Xem lại (tải lại trang kết quả) | `GET /api/listening/tests/attempts/{id}/review` 200; hiện cả 2 câu, đáp án và transcript |
| Admin `/admin/listening/attempts` | danh sách hiện attempt (Đã nộp, Không tính điểm, 2 câu, 2 phút 45 giây); "Xem từng câu" hiện 2 câu trả lời |
| Console trình duyệt | không có lỗi trên trang player và trang kết quả |

**Log Railway staging** (chỉ đọc, `railway logs` cho deployment trên, 05:09:08Z đến 05:17:16Z,
180 dòng): 0 dòng status 5xx, 0 `Traceback`, 0 `ResponseValidationError`, 0 `extra_forbidden`.
Có 14 WARNING chứa `listening` và không có ERROR. 12 trong số đó là cảnh báo request chậm
(khoảng 1–2,5 giây, đều 200). 2 là `staff_guard admin_aal2_would_block` (tài khoản admin chưa bật
MFA; chế độ chỉ cảnh báo, không chặn).

Lần đọc lại lúc 05:20:16Z (203 dòng, cùng deployment `c7b888df`, chưa có deployment staging nào
mới hơn), theo các nhóm lỗi trong `rollout.md`: `NameError` 0, `AttributeError` 0,
`PydanticUserError` 0, `Traceback` 0, 5xx trên `/api/listening/*` hoặc `/admin/listening/*` 0,
5xx bất kỳ 0. Đây là kết quả giữa cửa sổ, chưa phải kết quả 48 giờ.

**Cửa sổ theo dõi 48 giờ: `48h: pending`.** Mục này chỉ là biên nhận Scenario 10, chưa phải
kết quả theo dõi 48 giờ. Cửa sổ bắt đầu 2026-11-23 05:09Z trên deployment `c7b888df` /
`cc6dd4c8f`, đủ 48 giờ lúc 2026-11-25 05:09Z. Khi đủ cửa sổ, kết quả đối chiếu đủ các nhóm lỗi
trong `rollout.md`: `NameError`, `AttributeError`, `PydanticUserError`, và 500 mới trên
`/api/listening/*`, `/admin/listening/*`. Nếu staging đổi deployment trong lúc theo dõi, mốc và
log ghi riêng theo từng deployment, và chỉ log của deployment chạy SHA đem promote mới được dùng
làm bằng chứng cho SHA đó.

## T010 PR3 — `services/quiz_service/read_play.py` (K-32)

- Moved shared mastery/archive/assignment/completion closure (`39` definitions including `_bank_has_writing_for_play`, `_student_question`, `bank_has_writing`, `_ensure_timed_course_session`, `course_hand_in_score`, `_COURSE_SECTION_LABELS`, `COURSE_WEIGHT_POLICY_HYBRID_QUESTION_COUNT_V1`, `course_required_sections`, `refresh_course_completion`) into `backend/services/quiz_service/_common.py` so `read_play.py` imports solely from `._common` with zero back-dependency on `__init__.py`.
- Split read/play + course-section read helpers (`31` definitions, former lines `216-1887`) verbatim into `backend/services/quiz_service/read_play.py` and re-exported into `backend/services/quiz_service/__init__.py` (`_SUBMODULES = (_common, read_play)`).
- Updated submodule path references without adding allowlist entries in `backend/tests/test_no_raw_input_echo.py`, `backend/tests/test_class_archive_learner_reads.py`, `backend/tests/test_tally_writing_hint.py`, and `backend/tests/sync_in_async_allowlist.tsv`.
- Local verification: `pytest` (`724 passed` across package seams, raw-input echo, class archive learner reads, tally writing hint, no-sync-io-in-async, reconcile course items, quiz bank cache, activation gate, quiz_service, and quiz routes nonblocking), OpenAPI schema generation (`684` paths, `802` schemas), and `git diff --check`.

## T010 PR4 — `services/quiz_service/sessions.py` (K-54)

- Extracted session, progress, grading, reconciliation, and course writing state helpers (`36` definitions from `# ── Sessions / progress` `_owned_session` through `course_writing_state` + `class ReconcileIncomplete`, plus `_ATTEMPT_FIELDS`..`_log_backend_error` and `_lab_assignment_open`/`_sentence_lab_state`) verbatim into `backend/services/quiz_service/sessions.py`.
- Moved pure shared helpers (`_lab_revision_done`, `_lab_segments`, `_LAB_SERVER_ONLY`, `_lab_public_items`, `_writing_row_is_broken`, `_REPORT_PAGE`, `_REPORT_IDS`, `_report_pages`) into `backend/services/quiz_service/_common.py` so `sessions.py` imports exclusively from `._common` and `.read_play` with zero back-dependency on `services/quiz_service/__init__.py`.
- Re-exported all moved symbols and updated `_SUBMODULES = (_common, read_play, sessions)` in `backend/services/quiz_service/__init__.py`, keeping monkeypatch seams, cache/logger identities, and OpenAPI/route contracts unchanged (`684` paths, `802` schemas).
- Updated `backend/tests/sync_in_async_allowlist.tsv` module paths (`__init__.py` -> `_common.py` / `sessions.py`, zero new entries) and updated package-wide AST/source scans (`test_tally_writing_hint.py`, `test_reconcile_course_items.py`, `test_sentence_lab.py`) to inspect `(qs, *qs._SUBMODULES)`.
- Local verification: `pytest` (`test_quiz_service_package_seams`, `test_no_sync_io_in_async`, `test_no_raw_input_echo`, `test_class_archive_learner_reads`, `test_course_answer_report`, `test_sentence_lab`, `test_tally_writing_hint`, `test_reconcile_course_items`, `test_quiz*.py`: **`945 passed, 7 skipped`**), `app.openapi()` (`684` paths, `802` schemas), and `git diff --check` (`0`).

## T010 PR5 — `services/quiz_service/sentence_lab.py` (K-52c)

- Extracted Course 5 sentence lab, course verdict, and expired timed course assessment reaper (`13` definitions from `# ── Kho viết câu Course 5 (sentence lab)`: `_lab_revise_prepare` through `reap_expired_course_assessments`, former lines `154–1724`) verbatim into `backend/services/quiz_service/sentence_lab.py`, importing strictly from `._common`, `.read_play`, `.sessions`, and external modules with zero back-dependency on `services/quiz_service/__init__.py`.
- Re-exported all moved symbols and updated `_SUBMODULES = (_common, read_play, sessions, sentence_lab)` in `backend/services/quiz_service/__init__.py`, keeping monkeypatch seams, cache/logger identities, and OpenAPI/route contracts unchanged (`690` paths, `814` schemas, `98` routes).
- Updated module paths in `backend/tests/sync_in_async_allowlist.tsv` (lines `981–984`, `0` new entries) and `backend/tests/test_no_raw_input_echo.py` (`3` entries from `__init__.py` -> `sentence_lab.py`, `0` new keys).
- Local verification: `pytest` (`test_quiz_service_package_seams`, `test_no_sync_io_in_async`, `test_no_raw_input_echo`, `test_class_archive_learner_reads`, `test_course_answer_report`, `test_sentence_lab`, `test_tally_writing_hint`, `test_reconcile_course_items`, `test_quiz*.py`, `test_course*.py`: **`1526 passed, 23 skipped`** [local PostgreSQL / live Supabase unavailable]), `app.openapi()` (`690` paths, `814` schemas), `validate_specs.py` (`98` specs), and `git diff --check` (`0`).

## T010 PR6 — `services/quiz_service/analytics.py` (K-60)

- Extracted Quiz/Course analytics, student rollups, student mistakes, and student progress helpers (`20` definitions from `# ── Analytics (Pha 5a)`: `IDLE_CUTOFF_SEC`, `_course_review_gate`, `course_answer_report`, `_course_stage_count`, `course_attempt_report`, `bank_analytics`, `admin_student_rollup`, `admin_student_detail`, `mastered_item_keys`, `_bank_ids_for_skill`, `_display_answer`, `_correct_answer_text`, `_display_prompt`, `student_mistakes`, `_sealed_course_session_ids`, `student_progress`, plus module constants `_WORD_STAT_PAGE`, `_MISTAKE_ATTEMPT_CAP`, `_MISTAKE_ITEM_CAP`, `_AUDIO_TOKEN_RE`, former lines `159–1543`) verbatim into `backend/services/quiz_service/analytics.py`, importing strictly from `._common`, `.read_play`, `.sessions`, and external modules with zero back-dependency on `services/quiz_service/__init__.py`.
- Re-exported all moved symbols and updated `_SUBMODULES = (_common, read_play, sessions, sentence_lab, analytics)` in `backend/services/quiz_service/__init__.py`, keeping monkeypatch seams, `_bank_content_cache` / `logger` identities, and OpenAPI/route contracts identical to `staging@b848c764fdaa` (`690` paths, `814` schemas, `98` routes).
- Updated module paths in `backend/tests/sync_in_async_allowlist.tsv` (lines `244–245, 250–252`, `992` lines total before = after, `0` new entries) with `0` edits needed in `backend/tests/test_no_raw_input_echo.py` (`0` new keys).
- Local verification: `pytest` across `18` affected seam, allowlist, report, sentence-lab, and quiz suites (`957 passed, 1 skipped` [live Supabase probe in `test_quiz_write_health.py:57`]), `app.openapi()` equality (`690` paths, `814` schemas, `98` routes), `validate_specs.py` (`98` specs), and `git diff --check` (`0`).
- Merged in `#2921` (`staging@2afa5b762217`, `20/20` CI checks green): Railway `4ac247d7` `SUCCESS`, Vercel `7HNLAjAz...` `success`, `Staging release smoke` (`47543907585`: `41 passed, 1 skipped`), `/health/runtime` `200`, `0` console/4xx/5xx in live `D-021` browser verification (`/progress`, `/course/learn/TMP-ONL-1/L01` -> `/quiz`).

## Package-wide verification snapshot (`staging@2afa5b762217`, K-72)

- All three module splits are present on `staging@2afa5b762217`: `backend/routers/listening/` (`__init__.py` `1,889` lines + `_common`, `admin_import`, `admin_audit`, `student_fulltest`, `dictation`, `attempts`), `backend/routers/admin/` (`__init__.py` `320` lines + `_common`, `access_code_admin`, `access_codes`, `ai_usage`, `grammar`, `sessions`, `topics`, `users_stats`, `vocab`), and `backend/services/quiz_service/` (`__init__.py` `189` lines + `_common`, `read_play`, `sessions`, `sentence_lab`, `analytics`).
- Back-import AST scan across submodules: `routers.listening` (`0` back-imports), `services.quiz_service` (`0` back-imports); `routers.admin` retains deliberate `from routers.admin import ...` per T009 (`require_admin`, `require_instructor`, `_actor_id`, `_require_db_engine` in `__init__.py`).
- `pytest` (`test_listening_package_seams.py`, `test_admin_package_seams.py`, `test_quiz_service_package_seams.py`, `test_listening_blackeye_guard_identity.py`, `test_staff_guard_inventory.py`, `test_no_sync_io_in_async.py`, `test_no_raw_input_echo.py`): **`604 passed, 0 skipped`**; `app.openapi()` (`690` paths, `814` schemas, `98` routes); `validate_specs.py` (`98` specs); `git diff --check` (`0`).
- Rows `FR-001`–`FR-009` remain `PENDING` where individual negative-control reruns (`scenarios 2–9`), per-PR `T001–T009` allowlist totals, local PostgreSQL suite parity, or the `48h` staging log window (`T008`, `verification.md:83`) have not been separately closed here.
