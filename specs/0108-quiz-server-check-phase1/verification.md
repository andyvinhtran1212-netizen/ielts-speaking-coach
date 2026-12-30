# Verification — Phase 1 (`SERVERCHECK-0108`)

## Requirement coverage

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-001 | kind=test; ref=backend/tests/test_quiz_check_endpoint.py (row stored before response, response = one qid, why_wrong of picked option only, metadata from question row; red before the route exists) | PENDING |
| FR-002 | kind=test; ref=backend/tests/test_quiz_check_endpoint.py (Course session 409 no key, session with class item 409, Advanced Vocabulary 409; replay bypass: store a single_attempt Course answer through `/progress`, then `/check` the same session with the same `client_id` and answer → 409 `check_not_for_course`, no key field, row count unchanged) | PENDING |
| FR-003 | kind=test; ref=backend/tests/test_quiz_check_endpoint.py (foreign session 404, ended 409, foreign qid 422, malformed 422, nothing stored, no key field in any error body) plus PG managed reset refusal | PENDING |
| FR-004 | kind=test; ref=backend/tests/test_quiz_check_endpoint.py (replay returns stored verdict, stored answer wins, one row; client_id of another session 409 no key; same qid new client_id = new row; replay of a stored client_id in a Course or Advanced Vocabulary session 409 no key, ended or not) | PENDING |
| FR-005 | kind=test; ref=backend/tests/test_quiz_answer_grader_parity.py plus frontend/tests/quiz-grader-parity.test.mjs (same fixture, every branch; integer branch equals grade_attempt) | PENDING |
| FR-009 | kind=test; ref=backend/tests/test_quiz_bank_student_payload.py (step A, T001: derived `answer_word_count`/`text_match_eligible` present next to the keys, eligibility equals the `accept`-based rule; step B, T006: missing/unknown contract marker → 409 quiz_client_refresh_required, no questions or key fields; server-check-v1 → 200 key-free; auth/access and Course admission unchanged; no mode has answer/accept/explain/why_wrong) plus pre-upgrade-tab journey | PENDING |
| FR-010 | kind=test; ref=frontend/tests/quiz-engine.test.mjs (credit only after verdict, no local grading, retry same client_id, identical loop given same verdicts; policy validator on a keyed step-A payload with derived fields and an explicit `text_match_by_qid` policy accepts the bank; payload without `text_match_eligible` → load error) plus rollout 1C.6a intermediate-deployment journey plus frontend/tests/react quiz-player states, API marker on initial/reset/reopen bank GET, full page reload on refresh-required | PENDING |
| FR-016 | kind=test; ref=backend/tests/test_quiz_check_endpoint.py (review: answered qid → verdict + key, nothing stored; unanswered → 409 no key; managed review session forced to review) plus quiz-player review-state test | PENDING |

## Contract evidence

- OpenAPI/type drift: `frontend/types/api.d.ts` regenerated in `T001`;
  `test_openapi_contract` green.
- Backward compatibility: before `T006` (`FR-009`), unmarked self-study bank
  GETs still work. After `T006`, missing/unknown `quiz_contract` returns 409
  `quiz_client_refresh_required`. Course admission is unchanged.
