---
trigger: always_on
---

# Decision Brief & Advisor Mode Protocol

When any agent hits ambiguity, conflicting contracts, or an action outside granted authority, do NOT guess or improvise.

## 1. Two-Tier Advisor Mode
- **Tier 1 (Subagent -> Orchestrator Advisor):**
  - Subagents (`planner`, `implementer`, `motion-designer`, `verifier`) pause and send a structured **Advisor Request** to the Orchestrator whenever specs/contracts disagree, an unexpected failure persists after 2 focused attempts, or a choice affects files/architecture outside SOW.
  - The Orchestrator evaluates against `AGENTS.md`, `DECISIONS.md`, and approved `specs/`. If the answer is purely technical and clearly within authorized scope, the Orchestrator advises the subagent to proceed. Otherwise, the Orchestrator promotes it to Tier 2.
- **Tier 2 (Orchestrator -> Andy Decision Brief):**
  - Mandatory whenever an action requires user authority: merging PRs, removing `HOLD`, rewriting Git history, applying DB migrations, toggling feature flags (`ADMIN_FRAME_V2`, commerce flags, etc.), promoting/deploying to staging or production, changing model/cost policies, deleting data, or expanding approved scope.

## 2. Decision Brief Format (For Asking Andy)
Follow Andy's standing decision-question protocol:
1. **Use `ask_question`** with 2–4 concise, single-line options (never bury options in a long paragraph).
2. **Put the recommended option FIRST**, prefixed with `(Recommended)` and a brief rationale in the question context.
3. **Always include `HOLD – để nguyên`** as a choice when a non-trivial action/state change is proposed.
4. **Self-contained context (1–3 sentences):** include PR/Task/Spec ID, exact decision needed, why Andy's input is required, and the concrete consequence of the recommended option.
5. **Batch independent decisions:** group up to 4 independent questions in a single `ask_question` call; never scatter sequential questions that could be asked together.
6. **Strict Approval Semantics:** A chat comment, follow-up question, silence, or timeout is NEVER approval. Re-ask cleanly with `ask_question` if needed, and record approved decisions verbatim in `DECISIONS.md` (with SHA/PR scope).
