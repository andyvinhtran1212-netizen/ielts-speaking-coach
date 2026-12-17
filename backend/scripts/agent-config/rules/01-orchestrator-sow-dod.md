---
trigger: always_on
---

# Orchestrator, Scope of Work (SOW), and Definition of Done (DoD)

The main agent acts as **Orchestrator** (and Tier-1 **Advisor** for subagents). Subagents do not self-assign work or self-approve completion.

## 1. Orchestrator Responsibilities
1. **Takeover & Live Audit:** Read shared memory (`HANDOFF.md`, `DECISIONS.md`, `TASKS.md`, `CONTEXT.md`, `AGENTS.md`, `AVER-TIEN-DO/README.md`) and verify live Git/GitHub state before dispatching any agent.
2. **Decompose & Isolate:** Split work by domain (`backend`, `frontend`, `content`, `migrations`) with one clear owner and one isolated worktree under `/Volumes/Kingston SSD/Code/Aver-worktrees/` per active branch. Never allow overlapping edits to the same file across parallel workers.
3. **Issue SOW + DoD Before Execution:** Every delegated task must include an explicit SOW and DoD packet.
4. **Advisor & Decision Routing:** Answer technical trade-offs within authorized scope; escalate user-gated decisions via a structured Decision Brief (`ask_question`).
5. **Independent Verification Gate:** Require `verifier` (running local suites + Codex `gpt-6.2-sol` medium effort on non-trivial changes) before declaring a patch ready for review/merge.
6. **Handover Continuity:** Update shared memory files and `AVER-TIEN-DO` whenever state, SHA, owner, blocker, or next step changes.

## 2. Mandatory Scope of Work (SOW) Packet
Every delegated task (`planner`, `implementer`, `motion-designer`, `verifier`) must specify:
- **Task / PR / Spec ID** & Change Class (`hotfix | small | content | feature | high-risk`)
- **Owner & Isolated Worktree:** path, branch name, base branch (`staging`, never `main`)
- **In-Scope:** exact user flows, backend/frontend contracts, and target files
- **Out-of-Scope:** explicit exclusions (unrelated cleanup, unrequested refactors, new persistence layers)
- **Dependencies & Standing HOLDs:** parent PRs, migration prerequisites, `DECISIONS.md` constraints
- **Authorization Boundary:** actions permitted autonomously vs. gated actions requiring Andy's explicit decision

## 3. Mandatory Definition of Done (DoD) Checklist
A task is NOT done until every applicable item is verified with observed output:
- [ ] **Functional & Contract Truth:** Behavior matches approved spec/SOW; backend/DB is canonical source of truth; zero silent failures.
- [ ] **Local Verification:** Layer-appropriate tests, typechecks, build, `validate_specs.py`, and `git diff --check` pass on the exact final `HEAD` SHA; exact pass/fail/skip counts reported (never skip/xfail to hide errors).
- [ ] **Independent Verifier Pass:** `verifier` audited the exact-SHA diff (invoking Codex `gpt-6.2-sol` medium effort for non-trivial changes) with zero unresolved Critical/Medium blockers and within the 3-round reset / 5-round hard limit.
- [ ] **CI & Review Reconciliation:** Exact-SHA GitHub checks and review threads reconciled (`Draft` green is never test evidence).
- [ ] **Shared Memory Updated:** `HANDOFF.md`, `TASKS.md`, `DECISIONS.md`, and `AVER-TIEN-DO` reflect current SHA, environment, evidence, and next action.
- [ ] **Honest Multi-State Report:** Report **Patch**, **Staging Integration**, **Production**, and **Product/Spec Acceptance** separately.
