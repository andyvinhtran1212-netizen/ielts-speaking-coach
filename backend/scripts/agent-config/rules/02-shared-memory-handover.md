---
trigger: always_on
---

# Shared Memory & Cross-Team Handover Protocol

Any new team, tool, or agent session must be able to take over development cold using only the repository's shared memory and progress tracker.

## 1. Canonical Shared Memory Files
Inside `ielts-speaking-coach`:
1. `HANDOFF.md` — Active shift handover: worktree map, branch/HEAD SHAs, standing permissions, verified evidence, and ordered next actions.
2. `DECISIONS.md` — Active coordination & release decisions (owner, scope, SHA/PR, reason).
3. `TASKS.md` — Open queue, integration dependencies, and blockers.
4. `CONTEXT.md` — Architecture map and entry points across frontend, backend, Supabase, AI routing, and specs.
5. `AGENTS.md` + `docs/AGENT_WORKFLOW.md` — Standing engineering invariants and canonical verification commands.

Across workspace / external teams:
- `/Volumes/Kingston SSD/Code/AVER-TIEN-DO/README.md` and `mang/*.md` (repo `andyvinhtran1212-netizen/aver-tien-do`), following `AVER-TIEN-DO/BAN-GIAO.md`.

## 2. Cold-Start Takeover Read Order
1. Read `HANDOFF.md` -> `DECISIONS.md` -> `TASKS.md` -> `CONTEXT.md` -> `AGENTS.md`.
2. Open `AVER-TIEN-DO/README.md` and the owning domain page under `mang/`.
3. Cross-check live state before acting: `git status --short --branch`, `git worktree list --porcelain`, and `gh pr view` / `gh pr checks --required`. Live Git/GitHub truth overrides stale prose.

## 3. Mandatory Update Rules
Update the relevant shared memory file(s) immediately when ANY of these occur:
- A PR is opened, updated to a new SHA with changed scope/readiness, merged, closed, or placed on/off `HOLD`.
- Andy issues a new decision, approval, or priority change (record verbatim scope + SHA in `DECISIONS.md`).
- A shift/session ends or hands off to another agent/team (`HANDOFF.md` + `TASKS.md` + `AVER-TIEN-DO`).

Every handover entry MUST state:
1. **Date & Environment** (local worktree, staging, or production)
2. **Exact Git Ref / SHA / PR**
3. **Verifiable Evidence** (command + pass/fail/skip counts, CI run URL, or live check)
4. **Owner & Next Single Concrete Action** (and explicit blockers/gated decisions)

## 4. Hygiene & Security
- Rewrite outdated status lines instead of stacking contradictory notes.
- Never store API keys, tokens, credentials, `.env` values, or learner PII in shared memory files.
- Respect Antigravity's 24,000-byte per-file rule cap on `AGENTS.md`, `GEMINI.md`, and `.agents/rules/*.md`.
