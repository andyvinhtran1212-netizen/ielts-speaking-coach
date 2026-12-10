---
id: LISTENLEASE-0105
title: A resumed Listening test keeps every recovered answer and the recording volume control
status: approved
risk: high
owner: product
---

# Safe resume for the Listening exam room

## Problem

Codex review of #2733 (29 November 2026) found two defects in the Listening exam room (EXAMLISTENT-0070).

1. **Lost recovered answers (P1).** After a connection loss or sign-out the browser keeps a local copy of unsaved answers and re-sends them on the next boot. If the learner presses Resume before those saves finish, the tab takes the write right and reloads the attempt from the server. That reload replaces the queued answers with the older server snapshot, so the recovered answers are overwritten or never sent.
2. **Missing volume control (P2).** With the exam-room flag on, the recording volume slider is gone, although 0070 FR-006 keeps volume adjustment.

The P1 root cause is on the server, not only in the browser. `PATCH /tests/attempts/{id}/answers` is last-write-wins per question (`fn_upsert_listening_answer`, migration 161), and the "only resend when the server still holds the base value" check runs in the client, where it cannot be atomic. On 29 November Andy decided (A3) not to patch this on the client alone and to specify a server-side lease and compare-and-set.

## Scope

- A per-answer compare-and-set on the Listening test save route, so a stale or replayed value cannot overwrite a newer one.
- A per-attempt write lease so that only the tab that last took the write right can save.
- Client changes that use both, so Resume keeps pending recovered answers.
- A working volume slider in the flag-on room.

## Non-goals

- Changing scoring, submit, abandon, the sealed-receipt recovery of 0070 FR-010, or the Reading and Writing rooms.
- Changing Black Eye attempts, Listening practice or the flag-off player. Requests without the new fields behave exactly as today.
- A new storage model for answers, background workers or a general locking service.

## Users and journeys

- A learner whose connection dropped reopens the test, presses Resume at once, and still sees and saves every answer they typed.
- A learner with two tabs open uses "Use this tab". Only one tab can save, and the other cannot overwrite it with older text.
- A learner at a full test lowers the recording volume without pausing or seeking.

## Requirements

- **FR-001:** (per-attempt guarded mode) The server decides, per attempt, whether the attempt is in guarded mode. An attempt enters guarded mode the first time its owner takes a write lease (FR-002); the change is stored on the attempt, is one-way for that attempt and ends with submit or abandon. An attempt that never took a lease keeps today's last-write-wins behavior byte for byte: the new request fields `base_value` and `lease_token`, if sent, are ignored for such an attempt (no validation, no 422, no effect), and the response is the same as today's. The client cannot turn guarded mode off for an attempt.
- **FR-002:** (lease and save in one transaction) In guarded mode every save must carry the current lease token and the expected stored value for the question (`base_value`, string or null for no answer). The server checks the token, its expiry, the attempt status and the stored value and performs the write inside the same database statement, so a lease change, an expiry or a competing save that happens at the same moment is serialized by the attempt row, each order of the two operations is a valid outcome, and the outcome never loses an acked answer. A save with no token returns 409 `lease_required`, a stale or taken-over token returns 409 `lease_lost`, an expired token returns 409 `lease_expired`, and a stored value that differs from `base_value` returns 409 `answer_conflict` with the stored value. None of these writes anything. The server checks in this order: attempt status (422 as today), token present and current (`lease_required` or `lease_lost`), token not expired (`lease_expired`), then the stored value: if it already equals the new value the save is acknowledged 200 as already applied (a retry after a lost response), else if it differs from `base_value` the save is refused as `answer_conflict`. Format validation of `base_value` and the token (422) applies in guarded mode only. An old tab that stays open, or a lease that expires, therefore cannot write on a guarded attempt. Taking the lease returns an opaque random token and replaces any earlier token; tokens are unrelated to the user's identity and are never logged.
- **FR-003:** (lease lifetime, switch and rollback) The lease is valid for a bounded idle time and every accepted save or renew call extends it. Renew succeeds only while the caller's token is still the stored one, even if expired; once another tab took the lease, the old token can never renew. After `lease_expired` the client renews and retries with the same `base_value`. Submit, abandon and completion end the lease. Switch: an attempt enters guarded mode only through the take-lease call, which is allowed only for the owner's in-progress Listening test attempt. Server setting `LISTENING_WRITE_GUARD_ENABLED` only controls admission of new attempts: when off, take-lease on an attempt that is not yet guarded returns 404 and that attempt stays legacy and the client keeps saving on the old path without a token and without an error notice. The client calls take-lease only after the tab guard has made this tab the writer. Turning the setting off never removes protection from an attempt already in guarded mode: its saves, renew and re-take by the owner keep working with every FR-002 check, so a tab that stays open, a lease that expires or a tab that reconnects cannot overwrite a kept answer. A guarded attempt leaves guarded mode only by submit or abandon. Turning the setting on again changes no attempt state. Unsynced local copies are never deleted by a setting change. Backend code that implements guarded mode is reverted only after the client no longer takes leases and no in-progress guarded attempt remains (all submitted, abandoned or past their resume expiry, checked by count).
- **FR-004:** (Resume keeps recovered answers) When a tab takes the write right it reads the canonical answers, then compares each pending local answer with the canonical value. A pending answer whose base still equals the canonical value is kept and sent with the canonical value as `base_value`. A pending answer whose base differs is a divergence and goes to the chooser of FR-005 before anything is sent. No answer typed in this tab is replaced or deleted silently, and the local copy is removed only when every pending answer has been acked or the learner has explicitly discarded their own version.
- **FR-005:** (one chooser for every divergence) The same chooser handles a divergence found when reading at Resume and a 409 `answer_conflict` found when saving. It shows the stored value and the learner's pending text for each affected question. Both values are kept, on screen and in the local copy, until the learner's choice has been saved with the stored value as `base_value` or the learner explicitly discards their own text. Reloading or closing the tab before choosing keeps the local copy, and the chooser appears again at the next boot. On 409 `lease_lost` or `lease_required` the tab becomes read-only and shows the existing other-tab notice. A network error, timeout or 5xx on renew or save is not a lost lease: the tab stays the writer, shows the existing offline or saving-paused state, keeps its answers and local copy and retries with backoff, never becoming read-only on its own. A read-only tab with a chooser open keeps both values and the local copy, disables the choice buttons and offers "Use this tab"; the choice is saved only after the tab holds the lease again, and submit stays unavailable in a read-only tab. A guard-unaware client (flag-off player or a cached old page) that receives `lease_required` on a guarded attempt shows its existing save-failed state, keeps its answers and local copy and never overwrites; this is expected only for a tab that was already open before another tab took the lease. Final submit stays blocked, as 0070 FR-010 already blocks submit while any answer is unsaved, until every open divergence is either saved with the learner's choice or explicitly discarded by the learner. Submit ends the lease and later edits are refused, so no pending answer may become unsavable without the learner's explicit discard.
- **FR-006:** (submit and sealed mock) Legacy attempts submit exactly as today. For a guarded attempt, the first transition from in progress to submitted requires the current lease token and checks it in the same statement that settles the status: a missing token returns 409 `lease_required`, a token that another tab replaced returns 409 `lease_lost`, and neither changes the attempt. A token that has only expired and was not replaced is accepted at submit, because expiry is not takeover. The client sends its token with the first submit and keeps the 0070 FR-010 block while any answer is unsaved. A retry of a submit that the server already settled (lost response, sealed mock) only reads back the settled receipt, needs no token, matches the sitting and attempt as 0070 FR-010 requires, and never settles a second time. A tab that still has an open chooser is read-only or blocked as FR-005 says, so it cannot end the attempt, and an old or cached tab that does not send a token cannot end a guarded attempt. This protects answers that another tab still has pending. Embedded mock: the parent page (`mock-exam-runner.tsx`) sends the first Listening submit after flushing the iframe, and it never takes a lease itself. The `mock-flush` bridge reply of the lease-holding child therefore carries the child's current lease token (an additive field, absent for a legacy attempt), and the parent sends that token as `lease_token` with the first submit. If the child cannot supply a token for a guarded attempt, the parent keeps its existing retry state and the server refuses with `lease_required`. The receipt retry after a lost response stays tokenless as above. Deadline (timed mock attempts only): when an attempt belongs to a mock sitting and the sitting's authoritative section deadline has passed (the mock section clock at zero), the submit that collects the section settles from the stored answers without a token, because later edits are refused at that point, so a tab that lost the lease cannot block the section from being collected. A standalone guarded Listening test has no server-side test timer (0070 FR-004 and FR-010), so this exception never applies to it: it keeps the existing `require_resume_active` behavior, an attempt past its resume expiry is still rejected at submit as today, and the 24-hour resume expiry or the recording length is never treated as a deadline.
- **FR-007:** (volume) With the flag on, a volume slider is connected to the surface's audio element next to the shared player. Changing it sets `HTMLAudioElement.volume` and does not pause, seek or restart the recording, and it works in test and practice policies. It has a visible label and keyboard operation.
- **FR-008:** (observability and privacy) Logs record attempt ID, question number, outcome (`ok`, `answer_conflict`, `lease_lost`, `lease_taken`) and nothing about the answer text, `base_value` or token. The frame's events carry no answer content.
- **FR-009:** (guarded attempts always open in the guard-aware room) The attempt read used by Resume reports `write_guarded: true` for a guarded attempt. For such an attempt the client always draws the guard-aware flag-on room, whatever the page-load room flag says, so a reload after the flag is turned off never falls back to the old player, which cannot hold a lease. Attempts that are not guarded follow the flag as today.

## Acceptance scenarios

### Scenario 1: Resume before replay finishes

- **Given** a stored local copy with a changed answer for question 7 and the server still holding the older value
- **When** the learner presses Resume before the debounced save completes
- **Then** question 7 shows the new answer, it is saved once, and the submitted result uses it.

### Scenario 2: Stale replay is refused

- **Given** the same question was saved from another device after the local copy was written
- **When** the old local copy meets the server, at Resume (read) or at save (409 `answer_conflict`)
- **Then** nothing is overwritten and the same chooser asks which value to keep, with both values retained until the choice is saved.

### Scenario 3: Two tabs

- **Given** a guarded attempt, tab A holds the lease and tab B takes it with "Use this tab", or the lease has expired
- **When** tab A, still open, sends a save with its old token or with none
- **Then** it gets 409 `lease_lost` or `lease_required` (taken over, or no token), writes nothing and shows the read-only notice. If the token has only expired and nobody took the lease, the 409 is `lease_expired`: the tab renews automatically and retries with the same `base_value`, and shows the read-only notice only if renewal fails. A save and a lease takeover sent at the same moment are serialized by the attempt row and both orders are valid: save first, the answer is stored and the takeover then transfers the lease; takeover first, the old token's save is refused with `lease_lost`. Either way the stored answer is never lost or overwritten by a refused save.

### Scenario 4: Reload before choosing

- **Given** the chooser is open for question 7
- **When** the learner reloads the page before choosing
- **Then** the local copy and the stored value are both still present and the chooser opens again.

### Scenario 5: Legacy attempt

- **Given** an attempt that never took a lease
- **When** a save arrives with or without the new fields
- **Then** it behaves exactly as today.

### Scenario 6: Volume

- **Given** the flag-on room is playing a recording
- **When** the learner moves the volume slider
- **Then** the audio element volume changes and playback continues from the same position.

### Scenario 7: Submit with an open choice

- **Given** the chooser is open for question 7
- **When** the learner tries to submit
- **Then** submit stays blocked until question 7 is saved with their choice or explicitly discarded.

### Scenario 8: Setting turned off while attempts are in progress

- **Given** a guarded attempt in progress and the server setting turned off, then the client flag turned off
- **When** the learner reloads, saves and submits
- **Then** the attempt reopens in the guard-aware room, an old tab is still refused, and saved answers and the local copy are intact.

### Scenario 9: Another tab tries to end the attempt

- **Given** a guarded attempt where tab B holds the lease and tab A, still open, has answers it has not saved
- **When** tab A sends the first submit with an old token or none
- **Then** the server returns 409 `lease_lost` or `lease_required`, the attempt stays in progress and tab B can still save; a retry of a submit already settled by tab B only reads the receipt.

### Scenario 10: Embedded mock first submit

- **Given** an embedded guarded Listening attempt whose iframe holds the lease
- **When** the mock parent flushes the iframe and sends the first submit, and the response is then lost
- **Then** the first submit carries the iframe's token and settles once, and the retry reads back the sealed receipt without a token and does not settle again; when the mock section clock has reached zero the collect settles from stored answers even if another tab holds the lease; a standalone guarded attempt past its resume expiry is still rejected at submit.

## Edge cases

- A save for a question with no stored answer uses `base_value: null`.
- A retry of a save the server already applied (lost response): the stored value equals the new value, so the route treats it as already applied (200) rather than a conflict.
- Lease taken twice by the same tab (double click): the second token replaces the first and the tab uses the latest.
- Setting turned off, then on again, while attempts are in progress: guarded attempts stay guarded throughout, attempts that were legacy stay legacy, and saved answers and local copies are unchanged.
- Clock skew: lease expiry is decided only on the server.
- A request with a lease token for a submitted or abandoned attempt keeps the current 422. Abandon of a guarded attempt is the owner's explicit act and follows the same token rule as the first submit.
- On a guarded attempt a request with a malformed token or `base_value` returns 422 and writes nothing; on a legacy attempt the fields are ignored. In guarded mode the retry of a save the server already applied is 200 only when the token is current.

## Success criteria

- Across the verification matrix no answer typed by the learner is lost or replaced by an older value, with and without a lost response.
- Legacy attempts (never guarded) and flag-off requests have identical responses to today's, and toggling the setting never lowers protection on a guarded attempt.
- The volume slider changes volume without interrupting playback in both policies.

## Open questions

- **Q1.** Schema: a new migration adds nullable lease columns on `listening_test_attempts` and a compare-and-set variant of the upsert function. Approved by Andy 30/11/2026 03:29Z as proposed: yes, one migration (number 512), separately authorized by Andy before any apply, nullable columns so older code is unaffected. Alternative with no schema change is not possible for an atomic compare.
- **Q2.** Lease idle expiry. Approved by Andy 30/11/2026 03:29Z as proposed: 60 seconds idle, renewed on every save and every 20 seconds while the room is open.
- **Q3.** Rollout. Approved by Andy 30/11/2026 03:29Z as proposed: ship the backend dark with `LISTENING_WRITE_GUARD_ENABLED` off, then the client behind the existing `examRoomSurfaces: ['listening']` flag. Turning either the setting or the flag on in any environment needs Andy's own typed approval.
