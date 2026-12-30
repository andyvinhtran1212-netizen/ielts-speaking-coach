# Tasks — Phase 1 (`SERVERCHECK-0108`)

Tasks are dependency ordered and test-first (`D-913`, mục `751` / `D-927`,
`D-939`). `0` migration, `0` AI, `0` env, `0` flag. Build begins after `30/12`.
Cite `Spec: SERVERCHECK-0108` and `Change class: high-risk` in every Phase 1 PR
body, and note that Phase 1 only hides answers (does not yet prevent score
tampering — `T004` in `SERVERCHECK-0046` Phase 2).

- [ ] T001 Contracts (Phase 1 subset): `QuizCheckBody`, `QuizCheckResponse`,
  optional bank GET `quiz_contract` query and its 409 refresh-required
  response; derived `answer_word_count` and `text_match_eligible` on
  `StudentQuizQuestion`, computed in `get_bank_for_play` for every bank
  while the keys are still present (rollout step A, required before T005
  deploys). Tests: derived fields next to the keys for Grammar
  current/legacy and Vocab; eligibility equals today's `accept`-based rule
  for every question of a bank with an explicit `text_match_by_qid` policy.
  Regenerate `frontend/types/api.d.ts`.
  `owns: backend/models/grammar_quiz_revisions.py, backend/routers/quiz.py,
  backend/services/quiz_service.py (get_bank_for_play derived fields),
  backend/tests/test_quiz_bank_student_payload.py (derived fields),
  frontend/types/api.d.ts`
- [ ] T002 Server grader and parity fixture (FR-005): shared fixture, node
  and pytest parity tests (red first), `quiz_answer_grader.py`.
  `owns: backend/services/quiz_answer_grader.py,
  backend/tests/fixtures/quiz_grader_parity.json,
  backend/tests/test_quiz_answer_grader_parity.py,
  frontend/tests/quiz-grader-parity.test.mjs` `depends: T001`
- [ ] T003 `/check` (FR-001..FR-004, FR-016): route + service, legacy and
  managed write paths, Course/Advanced Vocabulary refusal before the replay
  read-back, replay read-back before the ended check, refusals, review
  checks. Tests: key only after the stored row; no key for foreign qid,
  foreign session, ended session, Course session, client_id conflict;
  single_attempt Course answer stored through `/progress` then replayed
  through `/check` with the same `client_id` → 409, no key; replay returns
  stored verdict also after the session ended; managed reset refusal;
  review: key for an answered qid, 409 and no key for an unanswered one,
  nothing stored.
  `owns: backend/routers/quiz.py, backend/services/quiz_service.py
  (check_answer), backend/tests/test_quiz_check_endpoint.py` `depends: T002`
- [ ] T005 Player on server verdicts (FR-010, owner: xưởng, sau `T003`):
  engine record/apply split, player states, retry with the same `client_id`,
  review from verdicts, policy eligibility from `text_match_eligible`. Send
  `quiz_contract=server-check-v1` through `quiz-player-api.ts` on every
  self-study bank GET (initial load, managed reset, reopen); add a full page
  reload action for `quiz_client_refresh_required`, without local grading.
  `owns: frontend/lib/quiz-player-api.ts, frontend/public/js/quiz-engine.js,
  frontend/public/js/quiz-text-match-policy.js,
  frontend/app/(authed-quiz-player)/quiz/quiz-player.tsx,
  frontend/tests/quiz-engine*.test.mjs, frontend/tests/react/quiz-player*`
  `depends: T001, T003`
- [ ] T006 Key-free self-study payload (FR-009, **PR riêng — promote SAU lần
  có `T005`**): projection without keys, `test_quiz_bank_student_payload.py`
  tightened to "no mode has a key field". First add red route tests: missing
  or unknown `quiz_contract` returns 409 `quiz_client_refresh_required` with
  no questions or key fields; `server-check-v1` returns 200 key-free;
  existing auth/access refusals and Course admission remain unchanged.
  Enforce the server gate before building/returning the self-study play
  payload. Keep a pre-FR-010 tab open across both promotions and verify
  reset/reopen is blocked, then a full page reload recovers.
  `owns: backend/routers/quiz.py, backend/services/quiz_service.py
  (get_bank_for_play), backend/tests/test_quiz_bank_student_payload.py`
  `depends: T005`
