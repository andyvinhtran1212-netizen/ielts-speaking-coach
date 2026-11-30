# Rollout and rollback

## Preconditions

- Andy approves this spec on the base branch. The migration needs its own typed approval for each environment.

## Staging

- Apply the migration to staging only after approval, verify the columns and function, then deploy the backend (fields optional, no behavior change for existing clients).
- Set `LISTENING_WRITE_GUARD_ENABLED` on staging only with Andy's typed approval; it is the server-side switch for guarded mode (off = every attempt legacy).
- Deploy the client behind `examRoomSurfaces: ['listening']`. Run the Scenario 1–4 journeys on the deployed SHA.

## Production

- Migration, promotion and turning the flag on each need Andy's typed approval. The flag stays off until the staging journeys pass.

## Rollback and repair

- Turn the flag off, revert the client, then revert the backend routes. Drop the new function and columns only after nothing sends the new fields. Saved answers are unaffected because the stored shape does not change.

## Observability

- Watch counts of `answer_conflict` and `lease_lost` per attempt after rollout; a burst on one attempt points to a client loop.
