# Verification

Code, migration `510`, and unit/component contract checks landed in `#2767` (`00d1e31ec`), `#2794` (`344eca377`), and `#2781` (production hotfix); re-verified on `staging@462a5bef2` on `2026-12-03` (`test_mock_writing_not_applicable.py`: **31 passed**; local `test_migration_510_mock_writing_not_applicable.py`: **2 passed, 24 skipped [Local PostgreSQL unavailable]**; CI PostgreSQL 17 `REQUIRE_PG=1` green on exact revision `462a5bef` in [Tests #47084225695](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/47084225695); `admin-mock-reviews-next-{behavior,model}.test.mjs`: **20 passed, 0 failed**). `FR-005` and Data/UI/Release sections remain `PENDING` awaiting live staging `NT`.

## Requirement coverage

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-001 | kind=test; ref=backend/tests/test_mock_writing_not_applicable.py::test_route_requires_admin; also `test_blank_reason_is_refused_without_change`, `test_retry_preserves_first_audit_and_does_not_duplicate_review`, `backend/tests/test_migration_510_mock_writing_not_applicable.py::test_static_shape_and_ledgers`, `backend/routers/admin_mock_exams.py` (line 1058), `backend/services/mock_exam_service.py` (line 3091) (#2767/#2781; 31 + 2 passed locally on 2026-12-03; 24 PG tests skipped locally, passed on PG17 in CI [Tests #47084225695](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/47084225695)) | PASS |
| FR-002 | kind=test; ref=backend/tests/test_mock_writing_not_applicable.py::test_refusals_leave_sitting_and_reviews_unchanged; 13 refusal cases + `test_exam_with_speaking_is_refused_before_any_mark_and_roster_hides_action` (#2794) + `test_only_listening_configured_is_enough` + `test_non_uuid_sitting_id_is_not_echoed_and_not_sent_to_the_database` + `test_unknown_sitting_is_not_found` + `test_unknown_database_answer_is_never_treated_as_success` (#2767/#2794/#2781; 31 passed locally on 2026-12-03; 24 live PG RPC tests incl. `test_room_cannot_reopen_while_a_mark_is_deciding` & `test_writing_submit_committed_first_wins_and_blocks_the_mark` skipped locally without PG, passed on PostgreSQL 17 `REQUIRE_PG=1` on `462a5bef` in CI [Tests #47084225695](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/47084225695)) | PASS |
| FR-003 | kind=test; ref=backend/tests/test_mock_writing_not_applicable.py::test_marking_queues_one_review_with_only_lr_required; also `test_retry_recovers_interrupted_reconcile`, `test_sibling_without_mark_still_requires_writing`, `backend/services/mock_review_workflow.py` (line 261) (#2767/#2781; 31 passed locally on 2026-12-03; 24 live PG locking tests incl. `test_two_simultaneous_marks_yield_one_original_decision` skipped locally without PG, passed on PostgreSQL 17 `REQUIRE_PG=1` on `462a5bef` in CI [Tests #47084225695](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/47084225695)) | PASS |
| FR-004 | kind=test; ref=frontend/tests/admin-mock-reviews-next-behavior.test.mjs; lines 74-94 (`MOCKLRONLY-0104: Writing not applicable action`), `frontend/tests/admin-mock-reviews-next-model.test.mjs` lines 133-141 (`MOCKLRONLY-0104 roster fields`), `backend/tests/test_mock_writing_not_applicable.py::test_roster_exposes_marker_and_eligibility`, `test_marked_sitting_keeps_lr_only_after_review_and_release` (#2767/#2781; 20 Node + 31 pytest passed on 2026-12-03) | PASS |
| FR-005 | PENDING: unit/component checks (`test_marking_queues_one_review_with_only_lr_required` asserts `row["sealed"] is True and row["status"] != "released"`; `admin-mock-reviews-next-behavior.test.mjs` verifies explicit-release copy; `backend/services/mock_exam_service.py` line 3137 logs only `sitting=%s` and `admin=%s`) passed on 2026-12-03; awaiting live staging `NT` synthetic learner access & operational log check. | PENDING |

## Contract evidence

- **Verified against merged code (`#2767`/`#2781`):** `backend/routers/admin_mock_exams.py` (`writing_not_applicable`, `writing_not_applicable_at` at lines 343-344, route `/sittings/{sitting_id}/writing-not-applicable` at line 1058) matches `frontend/tests/admin-mock-reviews-next-model.test.mjs` lines 133-141 (canonical boolean fields, defaulting `false` on older backend).

## Data evidence

- **PENDING staging `NT`:** Migration `510_mock_sitting_writing_not_applicable.sql` is recorded in staging `_schema_migrations` (`2026-11-30`) and production (`#2781`); live staging first-write + retry audit reload verification remains `PENDING` staging `NT`.

## UI evidence

- **PENDING staging `NT`:** Admin/learner journeys on staging, keyboard focus, narrow viewports, and supported themes remain `PENDING` staging `NT` (static Next component assertions verified in `admin-mock-reviews-next-behavior.test.mjs`).

## Release evidence

- **PENDING staging `NT`:** Record the deployed staging SHA and the outcome of the synthetic journeys (`#2767`/`#2794` on `staging`; `#2781` hotfix already on `main@7adb4217`). Record production verification only after separate authorization.
