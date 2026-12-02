# Verification

Server-side evidence is recorded below (PR1, migration 512 drafted and not applied anywhere); client and journey evidence stays PENDING until PR2. Runtime acceptance is recorded on the implementation PRs.

## Requirement coverage

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-001 | kind=test; ref=pytest backend/tests/test_listening_write_lease.py backend/tests/test_migration_512_listening_answer_write_lease.py | PASS |
| FR-002 | kind=test; ref=pytest backend/tests/test_listening_write_lease.py backend/tests/test_migration_512_listening_answer_write_lease.py | PASS |
| FR-003 | Server part PASSED: `backend/tests/test_listening_write_lease.py` (routes) and `backend/tests/test_migration_512_listening_answer_write_lease.py` (real PostgreSQL). Expiry decided by server time, renewal on accepted save and renew call, renew refused after takeover, take after expiry, lease ended by submit and abandon, client behavior on take-lease 404 (old path, no error), and rollback with in-progress attempts: turn `LISTENING_WRITE_GUARD_ENABLED` off, then on again, while a guarded and a legacy attempt are being edited. New take-lease on a legacy attempt returns 404 while off; the guarded attempt still rejects an old tab's save, still accepts the owner's save, renew and re-take, and keeps its saved answers and unsynced local copy across both toggles; the legacy attempt stays legacy; submit and the sealed-mock retry are unchanged. Server note: server); client PENDING. | PENDING |
| FR-004 | Client model test of the replay plan with a read-time divergence and a matching base; React test: restore a local copy, press Resume before the debounced PATCH, assert the saved answer and the submitted result and that the local copy is cleared only after acks. | PENDING |
| FR-005 | React tests for the single chooser from both entry points (divergence at Resume and 409 at save): keep stored, keep mine, explicit discard, and reload before choosing keeps both values and reopens the chooser; `lease_lost` and `lease_required` make the tab read-only while a network error, timeout or 5xx on renew or save leaves the tab the writer, retrying with backoff; a read-only tab with an open chooser keeps both values and the local copy, disables the choices and recovers through "Use this tab"; a guard-unaware client on a guarded attempt shows its save-failed state without overwriting; `lease_expired` without takeover renews and retries with the same `base_value`, and expiry followed by another tab's takeover ends read-only; final submit stays blocked while a chooser is open until each divergence is saved or explicitly discarded, and no pending answer becomes unsavable without the learner's discard. | PENDING |
| FR-006 | Server part PASSED: `backend/tests/test_listening_write_lease.py` (routes) and `backend/tests/test_migration_512_listening_answer_write_lease.py` (real PostgreSQL). Route tests: legacy submit identical to today; on a guarded attempt the first submit with no token returns 409 `lease_required`, with a replaced token 409 `lease_lost`, neither changes status; with the current token (or one only expired) it settles once; a concurrent takeover and first submit are checked in both orders (submit first: it settles once, then the takeover finds a settled attempt; takeover first: the submit is refused with `lease_lost`) and the attempt is consistent either way; a retry after the submit settled returns the sealed receipt without a token, never settles twice and keeps the sitting and attempt match of 0070 FR-010; abandon follows the same rule; existing 0070 FR-010 sealed-receipt tests unchanged and passing; client test: first submit sends the token and stays blocked while any answer is unsaved. Embedded mock: the `mock-flush` bridge reply carries the child's token and the parent sends it as `lease_token` with the first submit (parent and bridge tests); an embedded guarded attempt's first submit followed by a lost-response receipt retry settles once and the retry is read-only; with the mock section clock at zero the collect settles from stored answers without a token even when another tab holds the lease; a standalone guarded attempt has no deadline exception (no token still returns `lease_required`, and an attempt past its 24-hour resume expiry is still rejected as today, with neither the resume expiry nor the recording length treated as a deadline); an attempt whose child supplies no token is refused with `lease_required` and the parent keeps its retry state. Server note: server: the concurrent takeover versus first submit is proved by the token-bound settling UPDATE in the route test, not by a two-session PostgreSQL test); client and mock parent PENDING. | PENDING |
| FR-007 | React test with flag on: slider changes `HTMLAudioElement.volume`, `paused` and `currentTime` unchanged, test and practice policies; keyboard operation. | PENDING |
| FR-008 | Server part PASSED: `backend/tests/test_listening_write_lease.py` (routes) and `backend/tests/test_migration_512_listening_answer_write_lease.py` (real PostgreSQL). Log assertion: no answer text, base value or token in operational logs or frame events. Server note: server); frame events PENDING. | PENDING |
| FR-009 | Server part PASSED: `backend/tests/test_listening_write_lease.py` (routes) and `backend/tests/test_migration_512_listening_answer_write_lease.py` (real PostgreSQL). React test: a resume payload with `write_guarded: true` draws the guard-aware room with the page-load flag off, and a payload without it follows the flag. Browser journey on staging following the runbook: take a lease, turn the server setting off, then also turn the client flag off, reload the in-progress attempt, save and submit; saved answers and the unsynced local copy are intact. Server note: server); client PENDING. | PENDING |

## Checks behind FR-001 and FR-002

- **FR-001:** Server: `backend/tests/test_listening_write_lease.py` (routes) and `backend/tests/test_migration_512_listening_answer_write_lease.py` (real PostgreSQL). Route tests: the first take-lease switches an attempt to guarded mode and it stays guarded until submit or abandon; a client cannot switch it off; a legacy attempt ignores `base_value` and `lease_token` (including malformed ones, no 422) and answers identically to today.
- **FR-002:** Server: `backend/tests/test_listening_write_lease.py` (routes) and `backend/tests/test_migration_512_listening_answer_write_lease.py` (real PostgreSQL). Route tests on a guarded attempt: matching base writes; mismatched base returns 409 `answer_conflict` with the stored value and writes nothing; null base on an unanswered question; two concurrent writes with the same base yield exactly one success; check order (status, token, expiry, already-applied 200, conflict) including a retry after a lost response whose `base_value` is old; old token, expired token or no token return 409 `lease_lost`, `lease_expired`, `lease_required` and write nothing even with the old tab open; a save and a takeover fired concurrently are checked in both orders (save first: the answer is stored, then the takeover succeeds; takeover first: the save is refused with `lease_lost`) and the stored value is consistent either way; malformed fields return 422; no token or answer text in logs.

## Scenario-to-evidence map

| Scenario | Server evidence (PR1) | Client and journey evidence (PR2, T005) |
| --- | --- | --- |
| 1 Resume before replay | CAS keeps a matching base and writes once (`test_guarded_save_with_the_right_base_writes_and_a_retry_is_acknowledged`) | React test and journey |
| 2 Stale replay | 409 `answer_conflict` with the stored value, nothing written (`test_guarded_save_conflict_returns_the_stored_value`, PG `test_cas_check_order_and_outcomes`) | Chooser tests and journey |
| 3 Two tabs / expiry | `lease_lost`, `lease_required`, `lease_expired`, renew refused after takeover, both serial orders of save and takeover (PG `test_save_and_takeover_are_serialized_in_both_orders`, `test_save_extends_the_lease_and_renew_semantics`) | Read-only notice, auto-renew tests and journey |
| 4 Reload before choosing | not a server behaviour | Local copy tests and journey |
| 5 Legacy attempt | `test_legacy_attempt_ignores_base_value_and_token_and_answers_as_before`, legacy submit and abandon tests | Flag-off journey |
| 6 Volume | not a server behaviour | Slider tests (T004) |
| 7 Submit with open choice | server needs the token only (`test_guarded_first_submit_needs_the_current_token`) | Submit-blocked React test |
| 8 Setting off while in progress | `test_admission_off_never_removes_protection_from_a_guarded_attempt`, PG `test_admission_setting_and_ownership` | Rollback journey (Mac mini, Browser 1) |
| 9 Another tab tries to end the attempt | submit and abandon refused with `lease_required` or `lease_lost` and the attempt stays open (`test_guarded_first_submit_needs_the_current_token`, `test_abandoning_a_guarded_attempt_needs_the_token_and_ends_the_lease`, `test_a_takeover_between_the_check_and_the_settle_is_lease_lost`) | Journey |
| 10 Embedded mock first submit | receipt retry tokenless (`test_receipt_retry_after_a_settled_sealed_submit_needs_no_token`), deadline exception timed mock only (`test_timed_mock_deadline_collect_settles_without_a_token`, `test_the_deadline_exception_never_applies_to_a_standalone_test_or_open_clock`) | Parent and bridge tests, journey |

## Time and legacy-settle evidence

- Expiry and the new lease deadline are judged from `clock_timestamp()` read after the row lock, not from the transaction start (PostgreSQL tests: a save that waited on the lock past the expiry is refused as `lease_expired`; take and renew promise the full TTL after a wait).
- Token read boundary: the lease token is stored only as a SHA-256 digest (route test `test_take_lease_with_admission_on_guards_the_attempt_and_returns_an_opaque_token`, real-PostgreSQL `test_admission_setting_and_ownership`); submit, abandon and save compare by digest.
- Start-over (`POST /tests/{test_id}/attempts`) refuses with 409 `attempt_guarded` while an open attempt in its scope is guarded and abandons nothing; a lease taken between probe and UPDATE is not closed (atomic `write_guard_at IS NULL` bound and re-probe); legacy start-over and a database without 512 are unchanged (an expired guarded attempt does not block a new start and keeps its answers; 5 tests in `backend/tests/test_listening_write_lease.py`, existing start-over tests).
- The settling UPDATE of a first submit or abandon on an attempt read as unguarded is bound to `write_guard_at IS NULL` on a database with migration 512; a takeover between the read and the write answers 409 `lease_required` and changes nothing (route tests). The timed-mock deadline collect and the settled-receipt retry stay outside this binding.

## Contract evidence

- Generated OpenAPI and `frontend/types/api.d.ts` match the new request fields and 409 bodies (regenerated in PR1 with the pinned generator; CI drift check). Old clients (no new fields) get the previous responses.

## Data evidence

- Staging schema check of the new columns and function before readers deploy; concurrent-write test against staging with synthetic attempts.

## UI evidence

- Flag-on journeys on the Mac mini in Browser 1 for every scenario with a client column in the map above (1–4 and 6–10), including 360 px, keyboard and both themes.

## Rollback evidence

- PostgreSQL tests (`test_migration_512_listening_answer_write_lease.py`): the rollback refuses without the admission confirmation and while a guarded attempt is in progress, waits for an in-flight lease take on the table lock and then refuses, and restores the legacy function once drained.

- Browser acceptance (Mac mini, Browser 1): switch the setting off per the rollout runbook, reload the attempt in progress, save and submit; saved answers and the local copy remain.
- Before any backend revert, record the count of in-progress guarded attempts (target 0) and that the client no longer takes leases.

## Release evidence

- Record the deployed staging SHA, the migration state per environment and the journey outcome. Production verification only after separate authorization.
