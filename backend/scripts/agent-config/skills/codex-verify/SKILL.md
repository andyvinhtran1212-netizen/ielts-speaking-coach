---
name: codex-verify
description: Run independent read-only verification using Codex CLI (gpt-6.2-sol at medium reasoning effort) alongside Aver Learning local test suites.
---

# Codex `gpt-6.2-sol` (Medium Effort) Verification Skill

Use this skill when performing independent verification (`verifier` role) on a worktree, branch, or PR head before commit, review reply, or merge.

## 1. Pin Target State
```bash
git -C "<worktree>" status --short --branch
git -C "<worktree>" rev-parse HEAD
git -C "<worktree>" diff --stat origin/staging...HEAD
```

## 2. Build Read-Only Codex Audit Prompt
Include in the prompt (or pass via stdin `-`):
- Worktree path, branch, base (`staging`), and exact `HEAD` SHA.
- Task SOW/DoD and applicable `specs/` ID.
- Instruction to read `AGENTS.md` and `docs/AGENT_WORKFLOW.md` and audit the complete diff for:
  - Auth/ownership/RLS boundaries & canonical backend truth
  - Backend/frontend OpenAPI shape parity & reload consistency
  - Forward-only migrations (`backend/migrations/register.tsv`)
  - Next.js App Router + `--av-*` token/primitive rules
  - Test coverage of failure/race paths & evidence gaps
- Request Aver's 5-field finding format (`Root cause`, `Severity`, `File/Line/Function`, `Minimal fix`, `Verification`) plus overall verdict (`PASS`, `PASS_WITH_GAPS`, `BLOCKED`).

## 3. Invoke Codex CLI (`gpt-6.2-sol`, `medium` effort)
For general branch/worktree audit:
```bash
codex exec \
  -m gpt-6.2-sol \
  -c model_reasoning_effort="medium" \
  -s read-only \
  -C "<worktree>" \
  --ephemeral \
  -o "<report_path>" \
  "<audit_prompt>"
```
Or for PR-base diff review:
```bash
codex review --base staging -c model="gpt-6.2-sol" -c model_reasoning_effort="medium"
```

## 4. Reconcile & Report Honestly
- Combine Codex findings with observed local test counts (`pytest`, `node --import ... --test`, `test:react`, `tsc`, `validate_specs.py`, `git diff --check`).
- If Codex CLI fails due to sandbox, auth, or network restrictions, report the exact exit code and error (`Codex audit NOT RUN`) and never claim a Codex pass.
- Do not exceed 3 rounds without a full root-cause reset or 5 rounds total (`AGENTS.md`).
