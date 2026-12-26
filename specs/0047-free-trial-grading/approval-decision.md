# Owner approval

On 2026-11-10 at 14:18 Asia/Saigon (UTC+7), the owner answered widget
t1581s5208 in the Leader chat. The questions were presented in t1581s5207 on
PR #2252 head `d6862abe5b1a988348ea36f5035e2af288979673`, after the owner
asked in the same chat (~14:16) to be shown the set for approval.

The recorded verbatim answer (`/workspace/cc-jobs/process/questions-for-vinh.md`
and `/workspace/cc-jobs/handoff/leader/20261110-approval-2252-0047.md`) is:

> Duyệt Q-0..Q-19 theo đề xuất; merge #2252 vào staging khi CI staging xanh

This approves FREETRIAL-0047 as written on that head, with Q-0..Q-19 per the
FD recommendations in t1581s5207 and Q-20/Q-21 remaining (a) as decided on
2026-11-05 (t1446u, "ok a cả hai"). Merging this PR into staging is allowed
only after staging CI is green, and is Leader's job — this commit does not
merge. This decision does not approve enabling `free_trial_enabled`, creating
API keys or provider spend limits, running migration 371, or any production
deploy. Scope, caps, and permissions are unchanged. No student data is
included here.

## Amendment, 2026-12-24

On 2026-12-24 at 22:54 Asia/Saigon (15:54:35 UTC), the owner (anh Andy) wrote in the project
chat, verbatim:

> duyệt cho dán lại chữ của chính bài Writing và dàn ý đang viết, chữ từ ngoài vẫn chặn trên 200 ký tự

FR-019 and Q-9 gain that exception for class Writing. The free-trial paste rules do not
change. Not approved by this decision: enabling `free_trial_enabled` or any production change.
