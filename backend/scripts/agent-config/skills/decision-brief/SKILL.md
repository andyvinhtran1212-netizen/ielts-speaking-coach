---
name: decision-brief
description: Prepare structured Advisor Requests (subagent to orchestrator) and Decision Briefs (orchestrator to Andy via ask_question), and record approved decisions into DECISIONS.md.
---

# Decision Brief & Advisor Mode Runbook

Use this skill whenever a subagent escalates a blocker or when a task needs an explicit user decision from Andy.

## 1. Subagent -> Orchestrator (Advisor Request)
When stuck on ambiguity, conflicting contracts, or scope expansion, stop guessing and emit:
```markdown
### Advisor Request
- **Task / PR / Worktree / HEAD SHA:** ...
- **Blocker:** exact mismatch or missing authorization (with file/line + command evidence)
- **Options:**
  1. **(Recommended)** <action> — <1-line rationale & impact>
  2. <alternative> — <1-line trade-off>
  3. `HOLD – để nguyên`
```

## 2. Orchestrator -> Andy (Decision Brief via `ask_question`)
Before calling `ask_question`, verify you are not re-asking an already-granted permission in `DECISIONS.md` or `HANDOFF.md`.
- **Context (1–3 sentences):** Task/PR/Spec ID, what needs deciding, why Andy's decision is needed, and consequence of the recommended option.
- **Options (2–4, 1 line each):**
  - First option: `(Recommended) <clear action + short reason>`
  - Middle option(s): concrete alternative(s)
  - Final option: `HOLD – để nguyên`
- **Batching:** Group up to 4 independent decisions into one `ask_question` call. Do not treat chat comments, questions, or silence as approval.

## 3. Recording Approved Decisions
Immediately after Andy approves or updates a rule/scope:
1. Update `DECISIONS.md` with a row stating:
   - Exact decision, PR/Spec/migration numbers, and exact pinned SHA (if merge/HOLD/release)
   - Owner, scope boundary, and short rationale
   - Source/link (PR comment or session record)
2. Mirror any queue-level impact in `HANDOFF.md` / `TASKS.md` and `AVER-TIEN-DO`.
