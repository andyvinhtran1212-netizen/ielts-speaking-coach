# Implementation plan — Phase 1 (`SERVERCHECK-0108`)

Extracted from `SERVERCHECK-0046` `plan.md` for Phase 1 only (`T001`, `T002`,
`T003`, `T005`, `T006`). Zero database migration, zero env/flag changes.

## Architecture impact

- `backend/routers/quiz.py`: new `POST /sessions/{session_id}/check`
  (`asyncio.to_thread`, never `aexecute`, as every route in this router).
  Bank GET accepts the optional `quiz_contract` query parameter; FR-009
  (`T006`) enforces `server-check-v1` for self-study before returning any
  questions.
- `backend/services/quiz_service.py`:
  - new `check_answer(user_id, session_id, body)`;
  - new module `backend/services/quiz_answer_grader.py` with
    `grade_quiz_answer()` (FR-005), imported by `quiz_service`; `grade_attempt`
    stays and is the integer branch;
  - `get_bank_for_play`: `answer_word_count` and `text_match_eligible`
    on every bank from rollout step A (`T001`, keys still present);
    self-study projection without key fields only in step B (`T006` / FR-009,
    after `T005` is live, see `rollout.md`).
- `backend/models/grammar_quiz_revisions.py`: `QuizCheckBody`,
  `QuizCheckResponse` (`extra='forbid'`); `StudentQuizQuestion` gains the two
  derived fields in step A (`T001`, with the keys still optional) and drops
  the key fields only when FR-009 lands (`T006`, step B).
- Frontend (owner: xưởng, `T005` after `T003`):
  `public/js/quiz-engine.js`,
  `app/(authed-quiz-player)/quiz/quiz-player.tsx`,
  `lib/quiz-player-api.ts` (send `quiz_contract=server-check-v1` on every
  self-study bank fetch), `public/js/quiz-text-match-policy.js` (eligibility
  from `text_match_eligible` instead of `accept`).
  `frontend/types/api.d.ts` regenerated in `T001`.

## Data and contracts

### `POST /api/quiz/sessions/{session_id}/check`

Request (`QuizCheckBody`, `extra='forbid'`):

| field | type | rule |
| --- | --- | --- |
| `client_id` | UUID string | required; idempotency key |
| `qid` | string, 1–200 | required; must be in the session's bank/revision |
| `answer_given` | string, ≤ 2000 | required; serialized exactly as `serializeAnswer` does today |
| `response_time_ms` | int ≥ 0 | optional, coerced as in `/progress` |
| `attempt_no` | int ≥ 1 | optional |
| `review` | bool | default false; forced true for a managed review session (FR-016) |

Success 200 (`QuizCheckResponse`, `extra='forbid'`):

| field | type | note |
| --- | --- | --- |
| `client_id`, `qid` | string | echo of the **stored** row |
| `is_correct` | bool | server verdict of the stored `answer_given` |
| `corrected` | string \| null | canonical accepted form when a typo-tolerant match passed |
| `answer` | int \| bool \| null | key of this question |
| `accept` | list[string] \| null | accepted forms (text) |
| `explain` | string \| null | explanation |
| `why_wrong` | string \| null | entry for the picked option only |
| `replayed` | bool | true when the row already existed |

Errors (no key field in any error body): 404 not owned / missing; 409
`session_ended`, `check_not_for_course`, `client_id_conflict`, managed
Grammar refusals as in `/progress`; 422 unknown qid, malformed body,
ungradable question; 500 storage error (row not stored, no key).

Order inside `check_answer`: ownership (404) → Course/Advanced Vocabulary
refusal (FR-002; before any read of `quiz_attempts`) → replay read-back by
`client_id` (FR-004; returns the stored verdict even if the session has since
ended — eligible self-study sessions only) → ended-session refusal → qid
lookup → grade → store → respond. Review (FR-016): after the qid lookup, one
read `quiz_attempts` (user, bank, qid, limit 1); none → 409
`review_needs_attempt`; else grade and respond with `replayed=false`, no
write, no KP evidence.

Write path per session kind:

- legacy self-study: `quiz_attempts.upsert(on_conflict='client_id',
  ignore_duplicates=True)`; inserted row from `RETURNING`; on an empty
  return, read back by `client_id` + `user_id` + `session_id` (as #2091's
  `_course_attempt_feedback`); not found under this session → 409.
- managed Grammar: `grammar_quiz_session.progress(..., attempts=[row],
  stats=[])` (same serialized boundary, reset and revision checks); key
  returned only when the row is in `newly_inserted_attempts` or read back.
- KP evidence: `_record_quiz_kp_evidence` for newly inserted rows only, as
  in `/progress`.

### Server grader parity

`backend/tests/fixtures/quiz_grader_parity.json`: shared fixture executed by
both `frontend/tests/quiz-grader-parity.test.mjs` and
`backend/tests/test_quiz_answer_grader_parity.py`, covering every branch of
`gradeQuestion`/`gradeText`/`textFuzzyAllowed`/`withinEditDistance1`/`normalizeText`.

### Payload (FR-009)

Derived fields, step A (T001, before T005 deploys): `answer_word_count:
int | None` and `text_match_eligible: bool` are added for every bank,
computed in `get_bank_for_play` from the row the server read, while the
self-study keys are still in the payload. `text_match_eligible` is computed
with the same rule `quiz-text-match-policy.js` applies to `accept` today
(`input` is `text`, `type` in `TEXT_TYPES`, a valid `accept` list), so
on the intermediate deployment the FR-010 validator accepts exactly the
policy entries the old one did. The FR-010 validator then reads only the
derived field.

Key removal, step B (T006, separate PR after `T005` is live): remove key
fields from self-study play projection and require
`quiz_contract=server-check-v1`. With FR-009, after existing auth/access
checks and before building the play payload, the server rejects a missing or
unknown marker with 409 and `{detail: {code: 'quiz_client_refresh_required',
message: 'Bài luyện tập đã cập nhật. Hãy tải lại trang để tiếp tục.'}}`.
The error contains no questions or key fields. Course requests and admission
remain unchanged.

### Compatibility

- No database migration is required or applied in Phase 1.
- New backend (`T001`–`T003`) + old frontend: GET still carries keys until
  `T006` lands.
- New frontend (`T005`) + old backend: `/check` 404/405 and missing
  `text_match_eligible` → load error state, no local grading. Avoided by
  deploying backend first.
- After `T006`: unmarked refetches return 409 `quiz_client_refresh_required`
  until a full page reload loads `T005` JavaScript. Keys downloaded prior to
  `T006` cannot be recalled.

## Rollout and rollback

See `rollout.md`: Step A (`T001`–`T003`, then `T005`), then separate PR and
subsequent promotion for Step B (`T006`). Roll back backend and frontend
together if `/check` breaks.

## Verification strategy

- Parity fixture run by both `node --test` and pytest (`FR-005`).
- Route/service tests for `/check` ordering, scope refusals, idempotency,
  review mode, and key-free payload / contract gate (`FR-001`–`FR-004`,
  `FR-009`, `FR-016`).
- Engine and React/API tests for `T005` (`FR-010`).
- Staging QA journeys (`rollout.md` Step 1C) including `/check` latency p95
  and pre-FR-010 tab compatibility probe (`1C.7`).
