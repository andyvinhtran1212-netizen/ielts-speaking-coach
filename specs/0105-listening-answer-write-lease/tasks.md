# Tasks

- [ ] T001 Andy reviews and approves this spec and the migration scope (Q1–Q3).
- [ ] T002 Backend: migration draft, compare-and-set function, lease routes, save-route fields, tests (FR-001–003, FR-006, FR-008). `owns: backend/routers/listening/attempts.py, backend/migrations/<new>, backend/tests/…`. `depends: T001`
- [ ] T003 Frontend: replay plan on acquisition, token and `base_value` on saves, conflict chooser (FR-004–005). Rework of #2733 on a new `claude/` branch from staging. `depends: T002 on staging`
- [ ] T004 Frontend: volume slider (FR-007). Independent of T002; may ship with T003.
- [ ] T005 Journey checks for Scenarios 1–4 on staging with synthetic data, then #2738 rebased. `depends: T003, T004`
- [ ] T006 Independent verifier (14-item checklist), Codex review on the new head, then close #2557 and #2584 as superseded.
