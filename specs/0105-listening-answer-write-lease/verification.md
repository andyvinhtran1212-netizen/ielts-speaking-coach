# Verification

All checks are planned for implementation. Runtime acceptance will be recorded on the implementation PRs.

## Requirement coverage

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-001 | Route tests: matching base writes; mismatched base returns 409 with the stored value and writes nothing; null base on an unanswered question; two concurrent writes with the same base yield exactly one success; a legacy attempt (never took a lease) answers token-less and base-less requests identically to today. | PENDING |
| FR-002 | Route tests: take lease, second take invalidates the first, on a guarded attempt a save with an old token, an expired token or no token returns 409 `lease_lost`, `lease_expired` or `lease_required` and writes nothing, and renew then retry succeeds for an expired but still-current token, even with the old tab still open; a save and a takeover fired concurrently give exactly one winner and a consistent stored value; a legacy attempt is untouched; token never present in logs or responses beyond the take call. | PENDING |
| FR-003 | Expiry decided by server time, renewal on accepted save and renew call, renew refused after takeover, take after expiry, lease ended by submit and abandon, one-way switch to guarded mode, and rollback with in-progress attempts: turn `LISTENING_WRITE_GUARD_ENABLED` off, then on again, while a guarded and a legacy attempt are being edited. New take-lease on a legacy attempt returns 404 while off; the guarded attempt still rejects an old tab's save, still accepts the owner's save, renew and re-take, and keeps its saved answers and unsynced local copy across both toggles; the legacy attempt stays legacy; submit and the sealed-mock retry are unchanged. | PENDING |
| FR-004 | Client model test of the replay plan with a read-time divergence and a matching base; React test: restore a local copy, press Resume before the debounced PATCH, assert the saved answer and the submitted result and that the local copy is cleared only after acks. | PENDING |
| FR-005 | React tests for the single chooser from both entry points (divergence at Resume and 409 at save): keep stored, keep mine, explicit discard, and reload before choosing keeps both values and reopens the chooser; `lease_lost`, `lease_required` and failed renew make the tab read-only; `lease_expired` without takeover renews and retries with the same `base_value`, and expiry followed by another tab's takeover ends read-only; final submit stays blocked while a chooser is open until each divergence is saved or explicitly discarded, and no pending answer becomes unsavable without the learner's discard. | PENDING |
| FR-006 | Existing 0070 FR-010 sealed-receipt tests unchanged and passing; submit with a lost lease succeeds. | PENDING |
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
