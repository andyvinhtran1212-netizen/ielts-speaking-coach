# GEMINI.md — Antigravity / Gemini Notes for `ielts-speaking-coach`

This file supplements `AGENTS.md` and `docs/AGENT_WORKFLOW.md` with Gemini / Antigravity-specific orchestration notes. It never replaces `AGENTS.md`, `DECISIONS.md`, or approved `specs/`.

## Worktree Activation
`.agents/` is intentionally gitignored so personal settings survive branch switches. In any fresh worktree, install the shared team config once:

```bash
python3 backend/scripts/agent-config/install.py
```

This links `.agents/{agents,rules,skills,hooks}` and `.claude/skills` to `backend/scripts/agent-config/` and copies `hooks.json`, `mcp_config.json`, `.claude/launch.json`, and `frontend/CLAUDE.md` while backing up displaced local files into `.agent-config-backups/`.

## Orchestrator & Custom Subagents
- **Main Gemini session = Orchestrator & Tier-1 Advisor:** Decompose work into isolated worktrees under `/Volumes/Kingston SSD/Code/Aver-worktrees/`, issue a clear Scope of Work (SOW) + Definition of Done (DoD) packet, and update `HANDOFF.md`, `TASKS.md`, `DECISIONS.md`, and `AVER-TIEN-DO` when state changes.
- **Custom Subagents (`.agents/agents/*.md`):**
  - `planner`: Read-only auditor & SOW/DoD drafter (outputs Vietnamese user-visible summary first).
  - `implementer`: Scoped builder in one assigned worktree; escalates blockers via **Advisor Mode**.
  - `verifier`: Independent read-only auditor; runs deterministic local suites and invokes Codex CLI (`gpt-6.2-sol`, `medium` reasoning effort, `-s read-only`) before commit/merge.
  - `motion-designer`: Next.js UI & motion specialist enforcing `--av-*` tokens, `.av-button`/`.av-modal`, and `prefers-reduced-motion: reduce`.

## Advisor & Decision Brief Protocol
- Subagents must not guess past ambiguous specs, contract mismatches, or scope growth — return an **Advisor Request** to the Orchestrator.
- Decisions requiring Andy's approval (PR merge, `HOLD` removal, DB migration apply, feature flags, production promote, history rewrite, paid smoke runs) must be raised via `ask_question` using a concise **Decision Brief** (1–3 sentences context, 2–4 options with `(Recommended)` first, plus `HOLD – để nguyên`).

## Rule Budget
- Antigravity enforces a 24,000-byte per-file cap on `AGENTS.md`, `GEMINI.md`, and `.agents/rules/*.md`. Keep `GEMINI.md` and rule files concise and place detailed runbooks in `.agents/skills/<name>/SKILL.md` or `docs/`.
