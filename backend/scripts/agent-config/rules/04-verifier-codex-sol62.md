---
trigger: model_decision
description: Rules for independent verification and invoking Codex CLI (gpt-6.2-sol, medium reasoning effort) before commit, review reply, or merge.
---

# Verifier & Codex `gpt-6.2-sol` (Medium Effort) Gate

Use the `verifier` subagent (or `codex-verify` skill) before finalizing non-trivial code, schema, auth, grading, or UI changes.

## 1. Standard Codex Verifier Invocation
- **Model slug:** `gpt-6.2-sol`
- **Reasoning effort:** `medium` (`-c model_reasoning_effort="medium"`)
- **Sandbox:** `read-only` (`-s read-only`)
- **Canonical command:**
  ```bash
  codex exec -m gpt-6.2-sol -c model_reasoning_effort="medium" -s read-only -C "<worktree>" --ephemeral -o "<report_path>" "<audit_prompt>"
  ```
  Or for branch diff review against `staging`:
  ```bash
  codex review --base staging -c model="gpt-6.2-sol" -c model_reasoning_effort="medium"
  ```

## 2. Gate Discipline
- Bind every verification report to the exact `HEAD` SHA and base branch.
- Run deterministic local checks (`pytest`, `node --import ... --test`, `test:react`, `tsc`, `validate_specs.py`, `git diff --check`) alongside Codex audit; Codex audit complements tests and never replaces them.
- **No fabricated passes:** If `codex` cannot run due to sandbox, auth, or network limits, report `Codex audit NOT RUN (<exact reason>)` and surface it honestly.
- Respect the **3-round mandatory reset** and **5-round hard limit** in `AGENTS.md`: after round 3, stop pushing and do a full root-cause audit; never enter round 6 without Andy's explicit redesign/scope decision.
