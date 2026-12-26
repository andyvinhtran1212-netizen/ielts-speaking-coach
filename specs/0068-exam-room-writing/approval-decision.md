# Owner approval

On 2026-11-30 at 14:12:55 Asia/Saigon (07:12:55 UTC), the owner (anh Andy) wrote in
the project chat of the Averlearning Claude Code project, verbatim:

> duyệt spec 0067 0068

The spec approved is `spec.md` on `staging` at `361035cd`,
`spec.md` sha256 `e0a6fdb9d7d636cec4c6752af917132411c0c1c0c5f28616077c9b69169b2089` before this status change.

Scope of this approval:

- EXAMWRITE-0068 as written (status draft → approved). Requirements, plan and tasks are not changed.
- Open questions: A1 (câu 5) and A3 (câu 6) were already settled by anh Andy on 2026-11-23 13:21 UTC (commit `f0933acb`). The 30/11 message did not answer the others (câu 1–4, and A2, the staging flag env step); each keeps its stated temporary default ("Mặc định tạm").
- Tasks may start in the order of `tasks.md`. Each one goes into `staging` as its own PR.

Not approved by this decision:

- Turning on the feature flag for this work on staging or production: the staging flag
  task needs anh Andy's own typed approval, and production needs his explicit go.
- Any backend, database, migration, environment or production change.
- Applying any migration.
- Merging any PR. Each merge needs anh Andy's own "merge #N".
- Any other spec (for example 0079, 0081, 0082): they stay as they are.

No learner data is included here.

## Amendment 1

On 2026-12-24 at 22:54 Asia/Saigon (15:54:35 UTC), the owner (anh Andy) wrote in the project
chat, verbatim:

> duyệt Q-WR-MO-LAI: sửa spec 0068 FR-006 và FR-009 theo Bản 1.1, mở lại bài Writing thì hỏi khi hai bản khác nhau

> duyệt cho dán lại chữ của chính bài Writing và dàn ý đang viết, chữ từ ngoài vẫn chặn trên 200 ký tự

> duyệt sửa spec 0068 FR-001: bài Writing có giờ hỏi trước khi bắt đầu, đồng hồ chạy khi học viên bấm bắt đầu

This commit applies them to FR-001, FR-006, FR-009 and two Edge cases. Not approved by this
decision: turning on any surface on staging or production.
