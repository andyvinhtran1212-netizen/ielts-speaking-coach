# Owner approval

On 2026-12-02 at 14:09:14 Asia/Saigon (07:09:14 UTC), the owner (anh Andy) wrote in
the project chat of the Averlearning Claude Code project, verbatim:

> duyệt spec 0082

The spec approved is `spec.md` on `staging` at `8882ba85e`,
`spec.md` sha256 `fd7a66cffe8de114aafa4ec7ffa2a26237924c9530374de42557d5e704c46785` before this status change.

Scope of this approval:

- COURSETESTRELEASE-0082 as written (status draft → approved). Requirements, plan and tasks are not changed.
- Open questions in the spec keep their stated temporary defaults unless the owner answered them elsewhere in writing.
- Tasks may start in the order of `tasks.md`. Each one goes into `staging` as its own PR.

Not approved by this decision:

- Turning on any feature flag for this work on staging or production: each needs anh Andy's own typed approval.
- Any backend, database, migration, environment or production change.
- Applying any migration.
- Merging any PR. Each merge needs anh Andy's own "merge #N".
- Any other spec.

No learner data is included here.

## Follow-up answers (amendment 1, phiếu H95)

On 2026-12-02 at 15:08:26 Asia/Saigon (08:08:26 UTC), the owner (anh Andy) wrote in the project chat, verbatim:

> 0082 C2: giữ ON DELETE RESTRICT, hàm xoá tài khoản xoá có thứ tự qua lối hẹp của service_role

> 0082 C3: hẹn giờ công bố chạy bằng job riêng không phụ thuộc cờ thông báo, API từ chối lịch hẹn khi job ngừng quá 15 phút

These answer open questions #19 and #20 in `spec.md`. Question #21 (KP evidence) and #22 stayed open at that time; they were answered at 11:30 UTC (see the next section). The rest of amendment 1 (FR-097 to FR-102 and the plan, tasks and rollout changes) still needs anh Andy's own approval; the two answers above are not that approval. Nothing here approves any migration apply, flag, environment or cron change, or merge.

## Approval of amendment 1 (phiếu H95)

On 2026-12-02 at 18:30:24 Asia/Saigon (11:30:24 UTC), the owner (anh Andy) wrote in the project chat, verbatim:

> duyệt spec 0082 sửa đổi: #21 chọn (a), #22 như đề nghị

This approves amendment 1 of spec COURSETESTRELEASE-0082 (FR-097 to FR-102 and the plan, tasks and rollout changes in PR #2848), answers #21 with option (a) (no KP evidence is written after release for single-attempt items) and #22 as proposed (archived classes may release; learners who left the class are skipped as `skipped_not_in_class`). It is not approval of any migration apply, flag, environment or cron change, or of merging the PR.
