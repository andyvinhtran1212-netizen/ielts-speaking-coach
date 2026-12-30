# Rollout and rollback — Phase 1 (`SERVERCHECK-0108`)

## Preconditions

- Approved via `D-913` (`approval-decision.md`, Phase 1 subset of
  `SERVERCHECK-0046`: `T001`, `T002`, `T003`, `T005`, `T006`).
- #2091 (J411R2) on `staging` (done, `c7ed31b32`).
- **`0` migration (NO step `A0`)**, `0` environment variable, `0` flag, `0` AI.
- Key removal (`FR-009` / `T006`) is ordered by deploy steps and enforced by
  the server's client-contract gate, not by a flag.
- Giới hạn hiệu lực cần ghi trong thân PR: **đợt 1 chỉ giấu đáp án, chưa chống
  việc tự sửa điểm (`T004`, đợt 2).** Tác dụng trọn khi đáp án quiz cũng ra
  khỏi repo công khai.

## Staging

1A. Merge build PRs for `T001`, `T002`, `T003` (backend `/check`, server
    grader, derived `answer_word_count`/`text_match_eligible` on every bank,
    review checks) and `T005` (frontend player on `/check`, owner: xưởng after
    `T003`). The player sends `quiz_contract=server-check-v1` on every
    self-study bank GET, including managed Grammar reset and reopen. Keys stay
    in the payload next to the derived fields at this step. Railway must serve
    the derived fields before the FR-010 frontend is used. Keep a pre-FR-010
    QA tab open for the 1C.7 compatibility probe.
1B. Merge the separate FR-009 PR (`T006`) only after the FR-010 frontend
    (`T005`) is live on Vercel for the same environment. This PR removes the
    keys and returns 409 `quiz_client_refresh_required` (no questions or key
    fields) for missing/unknown `quiz_contract`. Only `server-check-v1`
    receives the key-free bank. Block release if route guard tests or 1C.7
    fail.
1C. QA journeys (no real learners, no email):
    1. Grammar self-study: answer right, wrong, typo; DevTools shows `/check`
       before any key; GET bank has no key fields.
    2. Replay a `/check` (same body) → same verdict, one row.
    6. `/check` latency: 30 samples, p95 recorded (target ≤ 1.5 s).
    6a. Intermediate deployment (after 1A, before 1B): explicit
        `text_match_by_qid` policy loads in FR-010 player, `exact` typo grades
        wrong, `typo_tolerant` grades right via `/check`.
    7. Pre-FR-010 tab kept open across 1A and 1B: `resetProgress()`/reopen
       returns 409 `quiz_client_refresh_required` with no questions/keys;
       full page reload loads FR-010 and recovers. Repeat probe for legacy
       Grammar and Vocab and unknown marker.

## Production

No migration is applied for Phase 1. Promote `T001`, `T002`, `T003`, and `T005`
first (Railway backend and Vercel frontend from the same promotion). **Promote
`T006` (`FR-009`) in a later promotion than `T005` (`FR-010`)** — never batch
them together, or already-open tabs will be stuck. Verify deployed SHAs, 409
unmarked/unknown-marker probes, and marked 200 key-free probe on a QA account.
Health: `/health`, one Grammar session on a QA account, 24 h of Railway logs
for `/check` 5xx.

## Rollback and repair

- Code rollback: redeploy the previous Railway/Vercel release together. Rows
  written by `/check` are ordinary `quiz_attempts` rows and stay valid for the
  old code.
- Rolling back only the backend while the new frontend stays live causes
  "Chưa chấm được" (no `/check`); roll back both together.
- Repair: no DML.

## Observability

- Log `[quiz] check failed session=<id> code=<code>` for every non-2xx except
  404/422 from bad input; include `X-Request-ID`.
- Monitor Railway logs for 24 h after staging merge and after promotion; alert
  threshold: any `/check` 5xx burst > 5 in 10 minutes.
