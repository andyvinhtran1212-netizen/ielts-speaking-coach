---
name: takeover-orchestrator
description: End-to-end runbook for taking over repository development as Orchestrator with shared memory, SOW/DoD packets, Advisor escalation, and Codex gpt-6.2-sol verification.
---

# Takeover Orchestrator Runbook

Use this skill when taking over a queue, PR chain, or feature area in `ielts-speaking-coach` (Aver Learning) or handing work off across teams.

## Phase 1: Cold-Start Shared Memory & Live Audit
1. Read in order: `HANDOFF.md` -> `DECISIONS.md` -> `TASKS.md` -> `CONTEXT.md` -> `AGENTS.md` -> `docs/AGENT_WORKFLOW.md`.
2. Open `/Volumes/Kingston SSD/Code/AVER-TIEN-DO/README.md` and the relevant domain page under `mang/`.
3. Verify live truth before acting:
   ```bash
   git worktree list --porcelain
   gh pr list -R andyvinhtran1212-netizen/ielts-speaking-coach --state open
   gh pr view <num> -R andyvinhtran1212-netizen/ielts-speaking-coach --json state,headRefOid,baseRefName,isDraft,mergeStateStatus
   gh pr checks <num> -R andyvinhtran1212-netizen/ielts-speaking-coach --required
   ```
4. Check `DECISIONS.md` for standing `HOLD`s, SHA-pinned approvals, and release boundaries.

## Phase 2: SOW & DoD Packet Authoring
Before invoking any worker, draft a concrete SOW + DoD packet (or delegate read-only drafting to `planner`):
- **Owner & Worktree:** isolated directory under `/Volumes/Kingston SSD/Code/Aver-worktrees/<task>` on `codex/<task>` from `origin/staging` (base `staging`).
- **In-Scope / Out-of-Scope:** exact files, contracts, and exclusions.
- **Dependencies / HOLDs:** parent PRs or migrations.
- **DoD:** exact local test commands, `verifier` audit (Codex `gpt-6.2-sol` medium effort), CI check expectations, and shared memory files to update.

## Phase 3: Dispatch & Advisor Loop
1. Assign implementation to `implementer` (or `motion-designer` for Next UI/animation work) with the SOW + DoD packet. Never let two workers edit the same file concurrently.
2. When a subagent sends an **Advisor Request**:
   - Resolve technical questions using `AGENTS.md`, `specs/`, and live code if clearly within existing Andy authorization.
   - If user authority is needed (merge, HOLD, migration, flag, scope growth, production), use the `decision-brief` skill to ask Andy via `ask_question`.

## Phase 4: Independent Verification (`verifier`)
1. Invoke `verifier` on the clean candidate `HEAD` SHA to run affected local suites and `codex exec -m gpt-6.2-sol -c model_reasoning_effort="medium" -s read-only`.
2. Reconcile all Critical/Medium findings in one consolidated patch (respecting the 3-round reset and 5-round hard limit).

## Phase 5: Handover & Shared Memory Sync
1. Update `HANDOFF.md`, `TASKS.md`, `DECISIONS.md` (if new decision), and `AVER-TIEN-DO/mang/<domain>.md` + `README.md` with date, exact SHA, environment, evidence, and next action.
2. Report **Patch**, **Staging Integration**, **Production**, and **Product/Spec Acceptance** states separately.
