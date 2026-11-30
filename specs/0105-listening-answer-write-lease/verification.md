# Verification

All checks are planned for implementation. Runtime acceptance will be recorded on the implementation PRs.

## Requirement coverage

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-001 | Route tests: matching base writes; mismatched base returns 409 with the stored value and writes nothing; null base on an unanswered question; two concurrent writes with the same base yield exactly one success; token-less and base-less request identical to today's. | PENDING |
| FR-002 | Route tests: take lease, second take invalidates the first, save with old token returns 409 `lease_lost` and writes nothing, save without token still succeeds, token never present in logs or responses beyond the take call. | PENDING |
| FR-003 | Expiry decided by server time, renewal on accepted save and renew call, take after expiry, lease ended by submit and abandon. | PENDING |
| FR-004 | Client model test of the replay plan; React test: restore a local copy, press Resume before the debounced PATCH, assert the saved answer and the submitted result and that the local copy is cleared only after acks. | PENDING |
| FR-005 | React tests for `answer_conflict` chooser (both choices) and `lease_lost` read-only; submit of other answers still works. | PENDING |
| FR-006 | Existing 0070 FR-010 sealed-receipt tests unchanged and passing; submit with a lost lease succeeds. | PENDING |
| FR-007 | React test with flag on: slider changes `HTMLAudioElement.volume`, `paused` and `currentTime` unchanged, test and practice policies; keyboard operation. | PENDING |
| FR-008 | Log assertion: no answer text, base value or token in operational logs or frame events. | PENDING |

## Contract evidence

- Generated OpenAPI and `frontend/types/api.d.ts` match the new request fields and 409 bodies. Old clients (no new fields) get the previous responses.

## Data evidence

- Staging schema check of the new columns and function before readers deploy; concurrent-write test against staging with synthetic attempts.

## UI evidence

- Flag-on journeys on the Mac mini in Browser 1 for Scenarios 1–4, including 360 px, keyboard and both themes.

## Release evidence

- Record the deployed staging SHA, the migration state per environment and the journey outcome. Production verification only after separate authorization.
