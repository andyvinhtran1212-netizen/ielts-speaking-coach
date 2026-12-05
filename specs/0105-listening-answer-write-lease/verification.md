# Verification

Server-side (`PR1`, migration `512` drafted) and client-unit (`PR2` `#2776`, `#2856`, `#2864`) evidence is recorded below; live staging journey acceptance (`T005`, `LISTENING_WRITE_GUARD_ENABLED`) remains `PENDING`. Runtime acceptance is recorded on the implementation PRs.

## Requirement coverage

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-001 | kind=test; ref=pytest backend/tests/test_listening_write_lease.py backend/tests/test_migration_512_listening_answer_write_lease.py | PASS |
| FR-002 | kind=test; ref=pytest backend/tests/test_listening_write_lease.py backend/tests/test_migration_512_listening_answer_write_lease.py | PASS |
| FR-003 | Server part PASSED (`test_listening_write_lease.py`, `test_migration_512_listening_answer_write_lease.py`); client retry/404 unit tests PASSED (`listening-lease-retry-plan.test.mjs`, `listening-write-lease-integration.test.mjs`, `listening-test-room-lease.test.tsx`); live staging rollback/toggle journey `T005` PENDING. | PENDING |
| FR-004 | kind=test; ref=frontend/tests/listening-write-lease-model.test.mjs frontend/tests/react/listening-test-room-lease.test.tsx | PASS |
| FR-005 | kind=test; ref=frontend/tests/listening-write-lease-model.test.mjs frontend/tests/listening-lease-retry-plan.test.mjs frontend/tests/react/listening-test-room-lease.test.tsx | PASS |
| FR-006 | Server (`test_listening_write_lease.py`, `test_migration_512_listening_answer_write_lease.py`) and client/bridge unit tests (`listening-write-lease-model.test.mjs`, `listening-test-room-lease.test.tsx`: `FR-006` submit token + embedded mock flush) PASSED; live staging `T005` PENDING. | PENDING |
| FR-007 | Client unit test (`frontend/tests/react/listening-test-room-lease.test.tsx#L98-L104`) verified slider label lookup (`Volume`) and `audio.volume` update on `practice` fixture; `test` policy, keyboard operation, and non-pause/seek/restart playback checks (`Scenario 6` / `T005`) remain PENDING. | PENDING |
| FR-008 | Server part PASSED (`test_listening_write_lease.py`, `test_migration_512_listening_answer_write_lease.py`); frame-event & staging observability check `T005` PENDING. | PENDING |
| FR-009 | Server (`test_listening_write_lease.py`) and client unit tests (`listening-write-lease-model.test.mjs`, `listening-test-room-lease.test.tsx`: `FR-009`) PASSED; live staging journey `T005` (with `LISTENING_WRITE_GUARD_ENABLED` / client flag toggle) PENDING. | PENDING |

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
| 6 Volume | not a server behaviour | Unit slider check on `practice` (`T004`); `test` policy, keyboard & playback continuity journey (`T005`) PENDING |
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
