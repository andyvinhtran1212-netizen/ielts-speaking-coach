# Verification

All checks are planned for implementation. Runtime acceptance will be recorded on the implementation PRs.

## Requirement coverage

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-001 | Route tests: the first take-lease switches an attempt to guarded mode and it stays guarded until submit or abandon; a client cannot switch it off; a legacy attempt ignores `base_value` and `lease_token` (including malformed ones, no 422) and answers identically to today. | PENDING |
| FR-002 | Route tests on a guarded attempt: matching base writes; mismatched base returns 409 `answer_conflict` with the stored value and writes nothing; null base on an unanswered question; two concurrent writes with the same base yield exactly one success; check order (status, token, expiry, already-applied 200, conflict) including a retry after a lost response whose `base_value` is old; old token, expired token or no token return 409 `lease_lost`, `lease_expired`, `lease_required` and write nothing even with the old tab open; a save and a takeover fired concurrently are checked in both orders (save first: the answer is stored, then the takeover succeeds; takeover first: the save is refused with `lease_lost`) and the stored value is consistent either way; malformed fields return 422; no token or answer text in logs. | PENDING |
| FR-003 | Expiry decided by server time, renewal on accepted save and renew call, renew refused after takeover, take after expiry, lease ended by submit and abandon, client behavior on take-lease 404 (old path, no error), and rollback with in-progress attempts: turn `LISTENING_WRITE_GUARD_ENABLED` off, then on again, while a guarded and a legacy attempt are being edited. New take-lease on a legacy attempt returns 404 while off; the guarded attempt still rejects an old tab's save, still accepts the owner's save, renew and re-take, and keeps its saved answers and unsynced local copy across both toggles; the legacy attempt stays legacy; submit and the sealed-mock retry are unchanged. | PENDING |
| FR-004 | Client model test of the replay plan with a read-time divergence and a matching base; React test: restore a local copy, press Resume before the debounced PATCH, assert the saved answer and the submitted result and that the local copy is cleared only after acks. | PENDING |
| FR-005 | React tests for the single chooser from both entry points (divergence at Resume and 409 at save): keep stored, keep mine, explicit discard, and reload before choosing keeps both values and reopens the chooser; `lease_lost` and `lease_required` make the tab read-only while a network error, timeout or 5xx on renew or save leaves the tab the writer, retrying with backoff; a read-only tab with an open chooser keeps both values and the local copy, disables the choices and recovers through "Use this tab"; a guard-unaware client on a guarded attempt shows its save-failed state without overwriting; `lease_expired` without takeover renews and retries with the same `base_value`, and expiry followed by another tab's takeover ends read-only; final submit stays blocked while a chooser is open until each divergence is saved or explicitly discarded, and no pending answer becomes unsavable without the learner's discard. | PENDING |
| FR-006 | Route tests: legacy submit identical to today; on a guarded attempt the first submit with no token returns 409 `lease_required`, with a replaced token 409 `lease_lost`, neither changes status; with the current token (or one only expired) it settles once; a concurrent takeover and first submit are checked in both orders (submit first: it settles once, then the takeover finds a settled attempt; takeover first: the submit is refused with `lease_lost`) and the attempt is consistent either way; a retry after the submit settled returns the sealed receipt without a token, never settles twice and keeps the sitting and attempt match of 0070 FR-010; abandon follows the same rule; existing 0070 FR-010 sealed-receipt tests unchanged and passing; client test: first submit sends the token and stays blocked while any answer is unsaved. Embedded mock: the `mock-flush` bridge reply carries the child's token and the parent sends it as `lease_token` with the first submit (parent and bridge tests); an embedded guarded attempt's first submit followed by a lost-response receipt retry settles once and the retry is read-only; with the mock section clock at zero the collect settles from stored answers without a token even when another tab holds the lease; a standalone guarded attempt has no deadline exception (no token still returns `lease_required`, and an attempt past its 24-hour resume expiry is still rejected as today, with neither the resume expiry nor the recording length treated as a deadline); an attempt whose child supplies no token is refused with `lease_required` and the parent keeps its retry state. | PENDING |
| FR-007 | React test with flag on: slider changes `HTMLAudioElement.volume`, `paused` and `currentTime` unchanged, test and practice policies; keyboard operation. | PENDING |
| FR-008 | Log assertion: no answer text, base value or token in operational logs or frame events. | PENDING |
| FR-009 | React test: a resume payload with `write_guarded: true` draws the guard-aware room with the page-load flag off, and a payload without it follows the flag. Browser journey on staging following the runbook: take a lease, turn the server setting off, then also turn the client flag off, reload the in-progress attempt, save and submit; saved answers and the unsynced local copy are intact. | PENDING |

## Contract evidence

- Generated OpenAPI and `frontend/types/api.d.ts` match the new request fields and 409 bodies. Old clients (no new fields) get the previous responses.

## Data evidence

- Staging schema check of the new columns and function before readers deploy; concurrent-write test against staging with synthetic attempts.

## UI evidence

- Flag-on journeys on the Mac mini in Browser 1 for Scenarios 1–4, including 360 px, keyboard and both themes.

## Rollback evidence

- Browser acceptance (Mac mini, Browser 1): switch the setting off per the rollout runbook, reload the attempt in progress, save and submit; saved answers and the local copy remain.
- Before any backend revert, record the count of in-progress guarded attempts (target 0) and that the client no longer takes leases.

## Release evidence

- Record the deployed staging SHA, the migration state per environment and the journey outcome. Production verification only after separate authorization.
