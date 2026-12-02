# Tasks

- [x] T001 (approved by Andy 30/11/2026 03:29Z) Andy reviews and approves this spec and the migration scope (Q1–Q3).
- [x] T002 (PR1, migration 512 drafted and not applied anywhere) Backend: migration draft, compare-and-set function, lease routes, save-route fields, tests (FR-001–003, FR-006 server side (token check at first submit and abandon), FR-008, and FR-009 server side: `write_guarded` on the in-progress read used by Resume). `owns: backend/routers/listening/attempts.py, backend/migrations/<new>, backend/tests/…`. `depends: T001`
- [ ] T003 Frontend: replay plan on acquisition, token and `base_value` on saves, conflict chooser (FR-004–005, FR-006 client side (token on first submit, and the embedded mock parent `mock-exam-runner.tsx` plus its `mock-flush` bridge), and FR-009 client side: choose the guard-aware room from `write_guarded` in `listening-test-session.tsx`). Rework of #2733 on a new `claude/` branch from staging. `depends: T002 on staging`
- [ ] T004 Frontend: volume slider (FR-007). Independent of T002; may ship with T003.
- [ ] T005 Journey checks for Scenarios 1–10 on staging with synthetic data, then #2738 rebased. `depends: T003, T004`
- [ ] T006 Independent verifier (14-item checklist), Codex review on the new head, then close #2557 and #2584 as superseded.
