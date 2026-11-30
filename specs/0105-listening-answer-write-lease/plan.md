# Implementation plan after approval

## Architecture impact

- `backend/routers/listening/attempts.py`: extend the save route with optional `base_value` and `lease_token`; add lease take and renew routes; end the lease in submit and abandon.
- One new database function for compare-and-set (same single-statement shape as `fn_upsert_listening_answer`, migration 161) and nullable lease columns on `listening_test_attempts`.
- Frontend: `mock-exam-runner.tsx` and its `mock-flush` bridge (parent sends the child's token with the first embedded submit); `listening-test-session.tsx` (boot replay, writer acquisition, save with `base_value` and token), `frontend/lib/exam-room/tab-guard.mjs` hook-up only, `listening-test-room.tsx` (volume slider); the attempt read gains `write_guarded` for FR-009.

## Data and contracts

- Submit and abandon requests of a guarded attempt carry the lease token in an optional JSON body `{lease_token}` (409 `lease_required` / `lease_lost` when missing or replaced, bound into the settling UPDATE); receipt retries after a settled submit stay read-only and tokenless. Legacy attempts are unchanged and write no lease column. Deadline exception (FR-006, timed mock attempts only): when `sitting_id` is set and the mock section clock for Listening is at zero (`mock_exam_service`), the first submit settles without a token and without binding one; a standalone attempt, an unreadable sitting or a running clock fails closed and keeps the token requirement, and `require_resume_active` is unchanged.
- Save request gains optional `base_value` and `lease_token`; 200 body is unchanged. The in-progress read used by Resume (`GET /tests/{test_id}/attempts/in-progress`) gains `write_guarded` (boolean; false when the column is absent so a database without migration 512 keeps working), and `listening-test-session.tsx` uses it to pick the room at page load. New 409 bodies `{reason: "answer_conflict", stored_value}` and `{reason: "lease_lost"}`. Both routes get concrete OpenAPI schemas and the frontend types are regenerated from them.
- New migration `512_listening_answer_write_lease.sql` (number assigned by the coordinator, not applied without Andy's typed approval): nullable `write_guard_at` (marks guarded mode), `write_lease_token_sha256` (hex SHA-256 of the token: the owner can read their own attempt row through policy 068 and the SELECT grant kept by 320, so the raw token is never stored; it exists only in the take-lease response and the tab compares by digest), `write_lease_expires_at`; new functions `fn_listening_take_write_lease`, `fn_listening_renew_write_lease`, `fn_upsert_listening_answer_cas(attempt_id, user_id, q_num, user_answer, base_value, token, ttl_seconds) -> jsonb` (every check and the write under one `FOR UPDATE` row lock; ownership checked inside the function); the legacy `fn_upsert_listening_answer` keeps its signature and result but refuses a guarded attempt, so a guard-unaware writer cannot slip in between the router's read and the write. Server settings: `LISTENING_WRITE_GUARD_ENABLED` (admission only, default off) and `LISTENING_WRITE_LEASE_SECONDS` (default 60). Rollback: stop admission of new guarded attempts, let guarded attempts drain, then drop the function and columns (see rollout).

## UI and interaction

- Conflict chooser and notices as in [UI states](ui-states.md). No new screens.

## Rollout and rollback

- See [rollout](rollout.md).

## Verification strategy

- Backend route tests for each FR with real concurrent writes; client model tests for the replay plan; React tests for Resume and conflict flows; flag-on browser journey (T003 of 0070 / #2738) extended with Resume-before-replay and two tabs. See [verification](verification.md).

## Caller audit (all callers of the shared Listening save/submit routes)

- Start-over: `POST /tests/{test_id}/attempts` closes a user's earlier open attempts of the same scope in one bulk UPDATE. If any open attempt in that scope is guarded it answers 409 `attempt_guarded` and abandons nothing (only attempts still inside `resume_expires_at` count: an expired guarded attempt cannot be saved, submitted or abandoned, so it does not block a new start and is left untouched) (the owner submits or abandons it with the token); the bulk UPDATE is bound to `write_guard_at IS NULL` and re-probed after, so a lease taken in between is never closed. A database without 512 is unchanged.
- Server routes: `POST /tests/attempts/{id}/write-lease`, `POST /tests/attempts/{id}/write-lease/renew`, the `PATCH .../answers` guarded branch, and the token on `submit` and `abandon`. Take-lease and renew deny Black Eye and practice (Luyện nhanh) attempts. Server-side mock collection (`mock_exam_service._grade_and_finalize_listening`) settles with the service role and never needs a token.
- Guarded attempts can only be created by the exam-room Listening test child (`listening-test-session.tsx`) taking a lease. Its first-submit callers are the child itself and, for an embedded mock, the parent `mock-exam-runner.tsx` (in scope, FR-006).
- Other callers never take a lease, so their attempts stay legacy and unchanged: `programme-form-runner.tsx`, `practice-run-player.tsx`, `listening-practice-run.js`, `exercise-book/http-api.ts`, Black Eye, and the flag-off `listening-test-player.js`. A cached flag-off page used on a guarded attempt is the guard-unaware case of FR-005.
