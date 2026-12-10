# Verification

## Requirement coverage

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-001 | kind=command; ref=pytest -q tests/test_writing_self_practice.py; note=local FastAPI test_writing_self_practice + test_react | PASS |
| FR-002 | kind=command; ref=pytest -q tests/test_writing_self_practice.py; note=local flag-off default + frontend UI hidden | PASS |
| FR-003 | kind=command; ref=pytest -q tests/test_writing_self_practice.py; note=local is_active & non-exam_only enforced on start and submit | PASS |
| FR-004 | kind=command; ref=npm run test:react; note=local React suite writing-self-practice.test.tsx (247 files / 2834 passed) | PASS |
| FR-005 | kind=command; ref=npm run test:react; note=local writing-self-practice.test.tsx + formatElapsedCountUp contract | PASS |
| FR-006 | kind=command; ref=pytest -q tests/test_writing_self_practice.py; note=local ai_instant snapshot + standard job without teacher review | PASS |
| FR-007 | kind=command; ref=pytest -q tests/test_migration_515_writing_self_practice.py; note=local PG16 + FastAPI 4th attempt DAILY_LIMIT_REACHED, 0 AI calls | PASS |
| FR-008 | kind=command; ref=pytest -q tests/test_migration_515_writing_self_practice.py; note=local PG16 concurrent last-slot race + request_id replay | PASS |
| FR-009 | kind=command; ref=pytest -q tests/test_migration_515_writing_self_practice.py; note=local PG16 fn_writing_self_practice_release + _mark_failed | PASS |
| FR-010 | kind=command; ref=pytest -q tests/test_writing_self_practice.py; note=local AI credit reserve rollback without orphan essay | PASS |
| FR-011 | kind=command; ref=npm run test:react; note=local writing-self-practice.test.tsx quota banner & 0/3 lock + 00:00 notice | PASS |
| FR-012 | kind=command; ref=npm run test:react; note=local V2 & legacy result retry CTA + writing-self-practice-model.test.mjs | PASS |
| FR-013 | kind=command; ref=npm run test:react; note=local /my-essays Tu luyen badge in writing-self-practice.test.tsx | PASS |
| FR-014 | kind=command; ref=pytest -q tests/test_writing_self_practice.py; note=local isolation from my-assignments, instructor_access, staff_attention, admin_search | PASS |
| FR-015 | kind=command; ref=node tooling/run-contract-tests.mjs tests/writing-self-practice-model.test.mjs; note=local admin queue Nguon bai filter & Tu luyen badge + Vitest | PASS |
| FR-016 | kind=command; ref=pytest -q tests/test_migration_515_writing_self_practice.py; note=local PG16 unique in-progress draft resume without consuming daily quota | PASS |

## Contract evidence

- OpenAPI/type drift: PASS local (`frontend/types/api.d.ts` tái sinh từ `openapi-typescript`, `tsc --noEmit` & `tsc -p tsconfig.legacy.json --noEmit` đều `0` lỗi).
- Backward compatibility: PASS local (`test_writing_student.py`, `test_admin_writing.py`, `test_writing_credit_metering.py`, `test_admin_writing_queue_response_model.py`, `test_account_data_inventory.py`, `test_migration_forward_policy.py`, `test_migration_register.py`, `test_migration_function_search_path_guard.py`, `test_migration_trigger_pg_coverage.py`, `test_no_sync_io_in_async.py`, `test_rls_no_inline_admin_role_policy.py`: `631 passed, 1 skipped` trong đó `test_writing_self_practice.py` `8 passed, 0 skipped`; `WRITING_SELF_PRACTICE_ENABLED=False` mặc định giữ nguyên hành vi cũ).

## Data evidence

- Migration/schema query: PASS local PG16 (`test_migration_515_writing_self_practice.py`: `8 passed`, gồm ledger `register.tsv`/`forward-policy.tsv`/`README.md`, RLS/grants chặn `anon`/`authenticated`, trigger word count & partial unique index, race còn 1 suất, lease `FOR UPDATE` + nhả suất hoàn trả, rollback `515` kiểm tra bảng rỗng/có dữ liệu). Migration `515` CHƯA áp trên Staging/Prod.
- Immediate state versus full reload: PASS local JSDOM (`npm run test:react`: `247` file / `2834 passed`) và contract tests Writing (`12` suite: `229 passed`).

## UI evidence

- Viewports/themes/input methods: JSDOM + token CSS (`--av-*`, `prefers-reduced-motion: reduce`) PASS local; nghiệm thu trình duyệt live (`D-021`, light/dark + mobile/desktop + click thử 3 bài thành công / bài 4 bị chặn / viết lại trên `https://staging.averlearning.com`) **PENDING (`T005`)**.

## Release evidence

- Staging SHA and checks: PENDING (`T005` — chờ Tier 2 Dual Audit, CI PR xanh, Andy duyệt áp `515` / merge / bật cờ trên staging và bấm thử live `D-021`).
- Production verification: PENDING (cần Andy duyệt riêng theo `D-013`/`D-015`).
