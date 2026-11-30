# Rollout and rollback

## Preconditions

- Andy approves this spec on the base branch. The migration needs its own typed approval for each environment.

## Staging

- Apply the migration to staging only after approval, verify the columns and function, then deploy the backend (fields optional, no behavior change for existing clients).
- Set `LISTENING_WRITE_GUARD_ENABLED` on staging only with Andy's typed approval; it is the server-side switch for guarded mode (off = no new attempt enters guarded mode; guarded attempts stay guarded).
- Deploy the client behind `examRoomSurfaces: ['listening']`. Run the Scenario 1–4 journeys on the deployed SHA.

## Production

- Migration, promotion, turning `LISTENING_WRITE_GUARD_ENABLED` on and turning the client flag `examRoomSurfaces: ['listening']` on each need Andy's typed approval. The flag stays off until the staging journeys pass.

## Rollback and repair

- Stage 1, stop admission only: turn `LISTENING_WRITE_GUARD_ENABLED` off. Leave the client flag `examRoomSurfaces: ['listening']` on and the guard-aware room deployed until the Stage 2 count is 0. New attempts stay legacy; attempts already guarded keep full protection and, because of FR-009, reopen in the guard-aware room on reload even if the client flag were off.
- Stage 2, drain: wait until no in-progress guarded attempt remains (submitted, abandoned or past resume expiry), confirmed by a count query run with Andy's approval.
- Stage 3, only after the count is 0: turn the client flag off, revert the client, then the backend routes, and drop the functions and columns last with `rollback/512_listening_answer_write_lease.sql`. The rollback locks `listening_test_attempts` (access exclusive) from its check to its end, refuses unless the operator confirms admission is stopped (`PGOPTIONS="-c listening.lease_admission_stopped=on"`, because the database cannot see the application setting) and refuses while any in-progress guarded attempt exists, so a lease taken during the check cannot lose its protection. Saved answers are unaffected because the stored shape does not change.
- If a guarded attempt must be released early, that is a separate repair decision by Andy, never part of the setting.

## Observability

- Watch counts of `answer_conflict` and `lease_lost` per attempt after rollout; a burst on one attempt points to a client loop.
