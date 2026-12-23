---
id: SERVERCHECK-0108
title: Self-study quiz answers are graded on the server one question at a time and self-study banks ship without answer keys (Phase 1 of SERVERCHECK-0046)
status: approved
risk: high
owner: product
---

# Self-study quiz answers are graded on the server one question at a time and self-study banks ship without answer keys (Phase 1 of SERVERCHECK-0046)

Status: **approved (Phase 1 only, D-913)**. This child spec extracts the Phase 1 tasks (`T001`, `T002`, `T003`, `T005`, `T006`) approved by Andy under `D-913` from [`SERVERCHECK-0046`](../0046-quiz-server-check-key-release/spec.md) (`status: draft`). Phase 2 (`T004`, `T011`, `T007`, `T008`, migration `A0`, server grading in `/progress`, one-sitting key release, mastery verdict collection/seal, direct REST revokes, withheld session totals) remains unapproved draft in `SERVERCHECK-0046`.

Task code: `QUIZ-SERVER-CHECK-PHASE1` (mục `751` · `D-927`, `D-913`, `D-939`).
`0` migration, `0` AI, `0` env, `0` flag.
*Giới hạn hiệu lực:* đợt 1 chỉ giấu đáp án, chưa chống việc tự sửa điểm (`T004`, đợt 2). Tác dụng trọn khi đáp án quiz cũng ra khỏi repo công khai.

## Tóm tắt (tiếng Việt)

- **Quiz tự học (Grammar, Vocab Quick-Check):** học viên vẫn trả lời từng câu
  và vẫn thấy ngay đúng/sai, đáp án đúng và lời giải **sau khi** trả lời câu
  đó. Khác biệt duy nhất nhìn thấy được: sau khi bấm, nút hiện "Đang chấm…"
  trong khoảng một lượt gọi máy chủ (thường dưới 1 giây). Nếu mạng lỗi, câu
  hiện "Chưa chấm được — Thử lại", không tự chấm trên máy và không chuyển câu.
  Đáp án không còn nằm sẵn trong dữ liệu đề tải về (mở tab Network không còn
  đọc được đáp án trước khi trả lời).
- **Không có migration, không có biến môi trường, không có cờ.**

## Problem

Verbatim Phase 1 subset from `SERVERCHECK-0046`:

1. **Self-study banks ship their key.** `GET /api/quiz/banks/{id}` returns
   `answer`, `accept`, `explain` and `why_wrong` for every Grammar and Vocab
   self-study question before the learner answers (SA probe: answer 16/20,
   accept 4/20, explain 20/20 on a Grammar bank). This was a deliberate
   trade-off (QĐ-5) because the browser grades instantly.
7. **Self-study review mode needs the key.** "Ôn tập lại" sessions
   (`admission_kind='review'` for managed Grammar; client-only review for
   legacy banks) grade in the browser and never store attempts; the managed
   progress RPC refuses review writes (`grammar_review_read_only`). Without
   keys in the payload they cannot grade, and a check that reveals without
   storing would be a free key source.

## Scope

Verbatim Phase 1 subset from `SERVERCHECK-0046`:

- A new endpoint `POST /api/quiz/sessions/{session_id}/check` for self-study
  sessions that stores one attempt and only then returns that question's
  verdict and key.
- A server-side grader for every self-study input type, in parity with the
  browser grader.
- A no-store review check that reveals keys only for already-answered
  questions.
- Removing `answer`, `accept`, `explain`, `why_wrong` from the self-study
  learner payload, after the browser uses `/check`.
- `quiz-engine.js` and `quiz-player.tsx` switch to asynchronous server
  verdicts with complete UI states.

## Non-goals

- Phase 2 of `SERVERCHECK-0046`: `T004` (`FR-006`, `FR-007`, `FR-008` — server
  grading in `/progress` and time-cap `end_session`, server-counted session
  totals under closing lock), `T011` (migration `A0`, `FR-017` direct REST
  revokes, `FR-018` after-seal insert guard and lock re-sequencing), `T007`
  (`FR-011`, `FR-012`, `FR-019` — one-sitting key release and withheld totals),
  and `T008` (`FR-013`–`FR-015` — mastery verdict collection, seal and scoring
  policy).
- Expiring / signed mp3 links.
- Course mastery per-answer feedback and FINAL single_attempt enforcement:
  done in #2091 (J411R2). Course banks never use `/check`.
- Client-owned mastery snapshots (`word_stats`: status, credits, carried
  over) stay client-owned (QĐ-4).
- Rewriting historical `quiz_attempts.is_correct` rows: no data repair DML.
- Auth path changes: none.
- Changing how a self-study bank given as non-Course homework is scored
  (the session that completes the work sets the score).

## Requirements

Copied verbatim from `SERVERCHECK-0046` for `T001`, `T002`, `T003`, `T005`,
`T006` (only the parenthetical reference to `FR-006` in `FR-001` is removed
because `T004` is out of scope for Phase 1):

- **FR-001:** (check endpoint) `POST /api/quiz/sessions/{session_id}/check`
  with body `{client_id: uuid, qid: string, answer_given: string (≤ 2000
  chars), response_time_ms?: int, attempt_no?: int}`. The server reads the
  question by `qid` from the session's own bank (and, for a managed Grammar
  session, the session's bound revision), grades it with the server grader
  (FR-005), stores exactly one `quiz_attempts` row through the same writer
  `/progress` uses for that session kind, and only after the row is stored
  returns `{client_id, qid, is_correct, corrected, answer, accept, explain,
  why_wrong}` for that question only. `why_wrong` carries only the entry for
  the picked option (as in #2091 mastery feedback). `item_key`, `skill`,
  `type`, `subtype` of the stored row come from the question row, not from
  the client. The request and response have concrete OpenAPI schemas
  (`extra='forbid'`).
- **FR-002:** (check scope) `/check` serves self-study sessions only
  (Grammar legacy, managed Grammar, Vocab Quick-Check), including a
  self-study bank given as homework through a non-Course assignment item. A
  Course session (bank `skill_area='course'`, or the rule `/progress` uses:
  the session's assignment item belongs to an assignment with
  `skill='course'`) returns 409 `check_not_for_course` with no key. Advanced Vocabulary returns
  409 as on `GET /banks/{id}`. These scope refusals run right after the
  FR-003 ownership check and **before** the FR-004 replay read-back, so a
  `client_id` whose row was stored through `/progress` in a Course session
  (for example a single_attempt answer) gets 409 with no key, never its
  stored verdict.
- **FR-003:** (ownership and state) a session that does not exist or belongs
  to another user returns 404 with no key (same message as `_owned_session`).
  An ended session (`ended_at` or `ended_by` set) returns 409 with no key,
  **after** the FR-004 replay read-back (a retry of a stored `client_id`
  still gets its stored verdict when the session ended in between). This
  ended-session exception applies only to sessions that passed the FR-002
  scope check; it never lets a Course or Advanced Vocabulary session reach
  the read-back. Order: ownership (404) → FR-002 scope (409) → FR-004
  read-back → ended-session refusal (409) → qid lookup. A
  managed Grammar session gets the same refusals as `/progress`
  (reset-stale, revision mismatch, policy ACK) because it writes through the
  same managed RPC. A `qid` not in the session's bank or revision returns 422
  with no key and stores nothing. Malformed body returns 422.
- **FR-004:** (idempotency) `client_id` is the idempotency key (existing
  unique index, migration 119). A replay of a `client_id` already stored for
  the same user and session returns the verdict and key of the **stored**
  row (the stored `answer_given` wins over the replayed one) and stores
  nothing new. The read-back runs only after the FR-002 scope check passed:
  a Course or Advanced Vocabulary session returns 409 with no key even when
  the `client_id` is already stored for that user and session. A `client_id` already stored under another session or user
  returns 409 with no key. A new `client_id` for a `qid` already answered in
  the session is a new attempt (the adaptive loop legitimately re-asks).
- **FR-005:** (server grader) one Python grader
  `grade_quiz_answer(question, answer_given, text_match_mode)` reproduces
  `quiz-engine.js` `gradeQuestion`/`gradeText` for `choice`, `syllable`,
  `boolean` and `text`: normalization (JavaScript `trim`/`\s` whitespace set,
  not Python's), accepted forms, punctuation-only accepts, exact vs
  typo-tolerant mode from the bank's validated `text_match_by_qid` policy
  resolved as `quizTextMatchMode` does (GRAMMARTEXT-0015), the one-edit fuzzy
  rule with the 5-character minimum and first-character rule, orthography
  types with the long-phrase exception (15 characters, 3 words). Lengths and
  edit distance are counted in UTF-16 code units, as in the browser.
  `case_sensitive` is not a learner-visible column; the server treats it as
  false, as the browser does today. Boolean answers arrive serialized
  (`"true"`, `"false"`, `""` for no answer) and grade against a stored key of
  `1`/`true`; a blank grades false. For `choice`/`syllable` it returns the
  same value as `grade_attempt`; boolean does **not** go through
  `grade_attempt` (which would grade `"true"` against `1` as false). An
  unknown input type grades `false`, as the browser does. A shared fixture
  file is run by both `node --test` and pytest and covers each of these
  cases; any divergence fails both suites.
- **FR-009:** (self-study payload without key) once FR-010 is deployed,
  `GET /api/quiz/banks/{id}` for self-study banks no longer contains
  `answer`, `accept`, `explain` or `why_wrong` (keys absent, not null).
  `hint` stays (it is shown before answering by design). The two derived
  non-key fields that keep today's prompts, `answer_word_count` (the shared
  word count of the accepted forms, or null) and `text_match_eligible`
  (whether the question may carry a text-match policy entry), are not part
  of FR-009: they ship earlier, with FR-010, next to the keys (rollout step
  A), and FR-009 only removes the keys. No player mode receives a key
  field. FR-010 players send
  `quiz_contract=server-check-v1` on every self-study bank GET, including
  reset/reopen requests. With FR-009, the server requires that exact marker:
  missing or unknown values return 409 `quiz_client_refresh_required` with
  no questions or key fields, before building/returning the play payload.
  Existing auth, ownership and bank-access checks still apply. Old clients
  are blocked on refetch until a full page reload loads FR-010 JavaScript;
  deployment order alone does not protect already-open tabs. No legacy-key
  fallback is allowed after FR-009. Course bank admission is unchanged.
- **FR-010:** (player uses server verdicts) `quiz-engine.js` separates
  "record an answer" from "apply a verdict": the engine creates the attempt
  (with `client_id`) and applies credit, mastery, carry-over and counters only
  from the `/check` verdict for that `client_id`. `quiz-player.tsx` shows the
  pending, success, error and retry states in `ui-states.md`, never grades
  locally, never advances without a verdict, and builds the end-of-session
  review from verdicts it received. A retry re-sends the same `client_id`.
  Text-match policy eligibility and the word-count prompt come from the
  derived `text_match_eligible` and `answer_word_count` fields, never from
  `accept`; every bank GET carries them from the FR-010 deployment on, while
  the keys are still present, so a bank with an explicit `text_match_by_qid`
  policy validates and plays on the intermediate deployment. A bank payload
  without `text_match_eligible` is a load error (no fallback to `accept`).
- **FR-016:** (review mode) "Ôn tập lại" calls `/check` with `review: true`
  (managed review sessions are review whatever the body says). A review check
  stores nothing and returns the verdict and key only for a `qid` the learner
  already has a stored attempt for in the same bank; otherwise 409
  `review_needs_attempt` with no verdict and no key (a bare verdict would let
  a learner brute-force a choice question). The player shows "Câu này chưa
  có lượt làm chính nên chưa chấm trong ôn tập." and moves on. A client that
  sends `review: false` in a legacy session simply stores an attempt (the
  normal cost). The review read only ever serves self-study banks: a bank
  with `skill_area='course'` is refused by FR-002 before any read, and a
  Course assignment only takes `skill_area='course'` banks
  (`admin_class_assignments.py`), so no Course attempt can unlock a review
  key.

## Acceptance scenarios

### Scenario 1 — check stores before it reveals

- **Given** a learner in an open self-study Grammar session
- **When** the browser posts `/check` for a qid with a wrong `answer_given`
- **Then** one attempt row exists with `is_correct=false` before the response
  is sent, and the response carries the key and explanation of that qid only

### Scenario 2 — no key without a stored attempt

- **Given** a qid of another bank, a session of another learner, an ended
  session, or a Course session
- **When** the browser posts `/check`
- **Then** the response is 422/404/409/409 with no key field and nothing is
  stored

### Scenario 4 — self-study payload has no key

- **Given** any self-study bank after FR-009
- **When** an FR-010 player GETs it with `quiz_contract=server-check-v1`
- **Then** no question has `answer`, `accept`, `explain` or `why_wrong`

### Scenario 4a — a pre-upgrade tab refetches after key removal

- **Given** a pre-FR-010 managed Grammar tab kept open across the FR-010
  and FR-009 promotions
- **When** `resetProgress()` refetches its bank without the contract marker
- **Then** the server returns 409 `quiz_client_refresh_required`, no
  questions or key fields reach the old grader/policy validator, and the
  old tab enters its existing load-error state; reopening without a full
  page reload stays blocked. A full page reload loads the FR-010 player,
  which sends the marker, gets a key-free bank and grades through `/check`.

## Edge cases

Verbatim Phase 1 subset from `SERVERCHECK-0046` (clauses requiring `FR-006`,
`FR-008`, or `FR-018` are omitted because `T004`/`T011` are Phase 2):

- **Network failure after the row is stored:** the retry with the same
  `client_id` returns the stored verdict; no second row (FR-004).
- **Slow server:** the player stays in "Đang chấm…" and shows "Thử lại" after
  15 s; the answer is not re-graded locally.
- **Session ends in another tab** between answer and `/check`: 409; the
  player shows the ended-session message and reloads canonical progress.
- **Managed Grammar reset or revision cut-over during a session:** the
  managed RPC refuses as `/progress` does; no key.
- **Old browser bundle after FR-009:** the server rejects an unmarked bank
  refetch with 409 `quiz_client_refresh_required` before delivering any
  questions. The old tab displays its existing load error; a full page
  reload is required. Keys already downloaded before FR-009 cannot be
  recalled; an old tab using only its cached bank may still show local
  feedback.
- **Review of a never-answered question:** 409 `review_needs_attempt`
  (FR-016), no key.

## Success criteria

- SA retest PASS on Phase 1 items: GET self-study without key; `/check` reveals
  no key before a stored attempt and none for Course or Advanced Vocabulary
  sessions; review mode reveals no key for unanswered questions.
- Learner-perceived feedback latency on staging: p95 of `/check` ≤ 1.5 s
  under normal load (measured in `verification.md`).
- No increase in self-study 5xx rate after release (Railway logs, 24 h).
