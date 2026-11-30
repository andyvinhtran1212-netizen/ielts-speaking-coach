---
id: LISTENLEASE-0105
title: A resumed Listening test keeps every recovered answer and the recording volume control
status: draft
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

- **FR-001:** (compare-and-set) `PATCH /tests/attempts/{attempt_id}/answers` accepts an optional expected value for the question (`base_value`, string or null for "no answer"). When present, the write happens only if the stored answer for that `q_num` equals it, decided inside the same database statement as the write. On mismatch the route returns 409 `answer_conflict` with the stored value and writes nothing. Without the field, behavior is unchanged.
- **FR-002:** (write lease) An authenticated owner can take a write lease for one in-progress Listening test attempt. Taking it returns an opaque token and replaces any earlier holder's token. A save that carries a lease token is accepted only if it is the current token, otherwise it returns 409 `lease_lost` and writes nothing. A save without a token is accepted as today, so the flag-off player and older tabs keep working. Tokens are random, unrelated to the user's identity, never logged and never shown.
- **FR-003:** (lease lifetime) The lease expires after a bounded idle time and is refreshed by every accepted save and by an explicit renew call. An expired lease can be taken again by any tab of the owner. Submit, abandon and attempt completion end it.
- **FR-004:** (Resume keeps recovered answers) When a tab takes the write right it reads the canonical answers, then keeps every pending local answer whose base still matches the canonical value, and sends it with the canonical value as `base_value`. A pending answer whose canonical value differs is not sent. The learner sees the canonical answer and a visible notice that one or more answers were kept as on the server. No answer typed in this tab is silently replaced. The local copy is deleted only after every pending answer has been acked or deliberately dropped with that notice.
- **FR-005:** (conflict handling) On 409 `answer_conflict` the tab shows the stored value for that question and the learner's pending text, and lets the learner choose which to keep; the choice is saved with the stored value as `base_value`. On 409 `lease_lost` the tab becomes read-only and shows the existing other-tab notice. Neither case blocks submit of the other answers.
- **FR-006:** (submit and sealed mock) Submit keeps its current rules and recovery. A lease token is not required to submit, and a lost lease never blocks the sealed-receipt retry of 0070 FR-010.
- **FR-007:** (volume) With the flag on, a volume slider is connected to the surface's audio element next to the shared player. Changing it sets `HTMLAudioElement.volume` and does not pause, seek or restart the recording, and it works in test and practice policies. It has a visible label and keyboard operation.
- **FR-008:** (observability and privacy) Logs record attempt ID, question number, outcome (`ok`, `answer_conflict`, `lease_lost`, `lease_taken`) and nothing about the answer text, `base_value` or token. The frame's events carry no answer content.

## Acceptance scenarios

### Scenario 1: Resume before replay finishes

- **Given** a stored local copy with a changed answer for question 7 and the server still holding the older value
- **When** the learner presses Resume before the debounced save completes
- **Then** question 7 shows the new answer, it is saved once, and the submitted result uses it.

### Scenario 2: Stale replay is refused

- **Given** the same question was saved from another device after the local copy was written
- **When** the old local copy is replayed
- **Then** the server returns 409 `answer_conflict`, nothing is overwritten and the learner is asked which value to keep.

### Scenario 3: Two tabs

- **Given** tab A holds the lease and tab B takes it with "Use this tab"
- **When** tab A sends a save with its old token
- **Then** it gets 409 `lease_lost`, writes nothing and shows the read-only notice.

### Scenario 4: Volume

- **Given** the flag-on room is playing a recording
- **When** the learner moves the volume slider
- **Then** the audio element volume changes and playback continues from the same position.

## Edge cases

- A save for a question with no stored answer uses `base_value: null`.
- A retry of a save the server already applied (lost response): the stored value equals the new value, so the route treats it as already applied (200) rather than a conflict.
- Lease taken twice by the same tab (double click): the second token replaces the first and the tab uses the latest.
- Clock skew: lease expiry is decided only on the server.
- A request with a lease token for a submitted or abandoned attempt keeps the current 422.
- A request with an unknown or malformed token or `base_value` returns 422 and writes nothing.

## Success criteria

- Across the verification matrix no answer typed by the learner is lost or replaced by an older value, with and without a lost response.
- Flag-off and token-less requests have identical responses to today's.
- The volume slider changes volume without interrupting playback in both policies.

## Open questions

- **Q1.** Schema: a new migration adds nullable lease columns on `listening_test_attempts` and a compare-and-set variant of the upsert function. Proposal: yes, one migration, separately authorized by Andy before any apply, nullable columns so older code is unaffected. Alternative with no schema change is not possible for an atomic compare.
- **Q2.** Lease idle expiry. Proposal: 60 seconds idle, renewed on every save and every 20 seconds while the room is open.
- **Q3.** Rollout. Proposal: ship the backend dark (fields optional), then the client behind the existing `examRoomSurfaces: ['listening']` flag. Turning the flag on in any environment needs Andy's own typed approval.
