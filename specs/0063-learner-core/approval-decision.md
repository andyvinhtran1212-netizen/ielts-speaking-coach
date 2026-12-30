# Approved intent decision — LEARNERCORE-0063

**State: base spec and amendments 1–6 APPROVED by the owner's direct replies.** Andy approved this spec as proposed in PR #2461 (base spec, after CR approval). He typed the approval himself in the project chat on 2026-11-23 at 09:16:36 UTC (16:16 Vietnam time). His message reads:

> duyệt spec 0063

The coordinator session relayed it to this thread, with the message copied verbatim by the server.

| Phần | PR | Trạng thái |
| --- | --- | --- |
| Base spec (FR-019…FR-029, FR-070…FR-078; T05, T13, T14) | #2461 | APPROVED by Andy 2026-11-23 09:16 UTC, verbatim "duyệt spec 0063" |
| Amendment 1 (G07-T15, T16) | #2481 | APPROVED by Andy 2026-11-23 09:23 UTC, verbatim "duyệt sửa đổi 0063: #2481 #2482 #2484 #2489 #2491" |
| Amendment 2 (G07-T17, T26) | #2482 | APPROVED by Andy 2026-11-23 09:23 UTC, verbatim "duyệt sửa đổi 0063: #2481 #2482 #2484 #2489 #2491" |
| Amendment 3 (G07-T30a, T30b) | #2484 | APPROVED by Andy 2026-11-23 09:23 UTC, verbatim "duyệt sửa đổi 0063: #2481 #2482 #2484 #2489 #2491" |
| Amendment 4 (G07-T31) | #2489 | APPROVED by Andy 2026-11-23 09:23 UTC, verbatim "duyệt sửa đổi 0063: #2481 #2482 #2484 #2489 #2491" |
| Amendments 5 and 6 (G07-T25, T25s, T30c) | #2491 | APPROVED by Andy 2026-11-23 09:23 UTC, verbatim "duyệt sửa đổi 0063: #2481 #2482 #2484 #2489 #2491" |

Andy approved all five amendment PRs (amendments 1–6) himself in the project chat on 2026-11-23 at 09:23:57 UTC (16:23 Vietnam time), after CR approval. His message reads:

> duyệt sửa đổi 0063: #2481 #2482 #2484 #2489 #2491

The coordinator session relayed it to this thread, with the message copied verbatim by the server. The heads he approved are #2481 `8a8f5f04`, #2482 `15caa0d0`, #2484 `0a5b08de`, #2489 `565a3d4e` and #2491 `495377b9`. The frontmatter goes back to `approved` in this commit. Each amendment takes effect on `staging` when its spec-only PR is merged.

Scope of the approvals:
- They allow the task PRs in `tasks.md` (T05, T13, T14 and the amendment tasks) to be written and opened into `staging`, as `high-risk` PRs that cite `Spec: LEARNERCORE-0063`.
- They do not authorize turning on `learner_v2` for anyone on staging or production, applying a migration, writing to any database, changing env vars, or merging. Each of those still needs Andy's own approval at the time.

## HOLD patch (approved 2026-11-23 09:51 UTC)

Seven HOLD comments on the amendment PRs had been posted before the 09:23 approval and were still unanswered. They are fixed in one consolidated spec patch, together with the open Codex review threads and one gap in the base spec (FR-078 against the ledger reconcile that `_visible_assignments` performs). Andy approved the patch himself in the project chat at 09:51:13 UTC (16:51 Vietnam time). The coordinator relayed his message, which the server copied verbatim:

> duyệt bản vá HOLD 0063

| Amendment | PR | What the patch changes |
|---|---|---|
| 1 | #2481 | FR-082: mock results show band, Overall and grading detail only once the sitting is `released`, in the JSON as well. FR-037: an expired course shows no lesson list, because 0064 returns 403 `course_access_expired`. |
| 2 | #2482 | No text change. The FR-094 HOLD was already resolved by the CR R2 fixes (suspended accounts excluded, flag-bound exemptions, field whitelist). |
| 3 | #2484 | FR-100: the self-practice route checks `student_is_active_in_cohort`. FR-078 and FR-103: "read-only" allows only the ledger reconcile done inside `_visible_assignments`. FR-096: reopened course work (`course_action`) groups as "Cần làm". |
| 4 | #2489 | FR-110: the preflight uses the index predicate (`attempt_id IS NOT NULL`). Real duplicates are repaired with an archive script that needs a separate DB-write approval; marking them `resolved` no longer counts as a fix. |
| 5, 6 | #2491 | FR-116: `credits.metering` is computed by the server with `charge_plan`. FR-124: `degraded: ['class']` hides every class-scoped block on `/course/class`. |

The approval covers spec text only. It does not authorize applying a migration, running the archive script, writing to a database or merging.

## OQ17 patch after mig 441 (APPROVED by Andy 2026-11-23 11:18 UTC)

Mig 441 (ADMINIA-0074 G09-T24) is applied on staging. It adds `cohorts.instructor_id`, `weekly_schedule` (`dow` 1–7, `start` "HH:MM"), `start_date` and `class_lessons.starts_at`, so open question 17 was out of date. This patch to amendment 6 (#2491) changes the spec text only:

- FR-120: the `/course/class` card shows the teacher and the weekly start times from 441 ("Thứ Hai và Thứ Tư, 18:30"), next to "Đã học n buổi". End time, room and the planned number of sessions stay hidden.
- `GET /api/class/me` gains two read fields per class, `instructor: {name} | null` and `weekly_schedule: [{dow, start}]`. If reading the 441 columns or `users` fails, both are empty and `degraded` gains `class_meta` (CR). No other field changes. T30c now depends on G09-T24 (mig 441 applied).
- Open question 17 is reduced to the three missing columns (end time, room, planned sessions). The default is still to add none, until the class edit screen of G09.
- T25 lists G04-T03 (#2485, `charge_plan` of 0055) in its depends (CR nit on the HOLD patch).

**Approved.** Andy approved this patch himself in the project on 2026-11-23 at 11:18:48 UTC (18:18 Vietnam time), on PR #2491 head `2cb16bdc` (the OQ17 text is unchanged since `4f62e0f6`, which the CR approved). His message reads:

> duyệt bản vá OQ17 0063

The coordinator session relayed it to this thread, with the message copied verbatim by the server. Approved text: `specs/0063-learner-core/spec.md` at `2cb16bdc`, sha256 `f4ae18d3f251e8eec75d95916e49e0d09a3f34c82dfda5787a83074c7f034488` (taken before this commit changed only the status sentence). As with the amendments, the approval covers spec text only: it does not authorize applying a migration, writing to a database or merging.

## OQ17 decided at its default (APPROVED by Andy 2026-11-23 17:00 UTC)

Open question 17 (after the OQ17 patch above) asked whether to add the three columns mig 441 does not have: end time of a session, room, and planned number of sessions. Andy decided it at the default written in the spec. He typed it himself in the project chat on 2026-11-23 at 17:00:27 UTC (00:00 Vietnam time, 24/11). His message reads:

> duyệt OQ17 0063 theo mặc định

The takeover thread relayed it to this thread; the message was read back by its id from the project chat. Decision: **none of the three columns is added in this wave**. The `/course/class` card shows the teacher, the weekly start times and "Đã học n buổi" (FR-120, unchanged); the three columns come with the class edit screen of G09. Decided text: `specs/0063-learner-core/spec.md` at PR #2491 head `08123316`, sha256 `d1069b1590668cf9031ac346546d0a5aeaa7a0a20e5d9214eaa93779f5c02279`; this commit only marks question 17 as decided and adds the line under "Quyết định đã có", with no other change to the spec. As before, the approval covers spec text only: it does not authorize applying a migration, writing to a database or merging.

## Writing given to one learner is shown and counted (APPROVED by Andy 2026-12-24 09:55 UTC)

Item WRITING-PERSONAL-GIVE-HIDDEN-V2-1. Writing work a teacher gives to one learner has no class (`writing_assignments.cohort_id` is empty), so the approved text, which reads "các lớp đang hoạt động", left it out of Hôm nay, Bài được giao and the count on Lộ trình. Four requirements change:

- FR-027 and FR-028: with such work, the "Bài được giao" block stands above the invitation block (no course) or the order block (order pending).
- FR-030: the count n includes it.
- FR-103: the list includes it, read by the wrapper with the same Writing function, for learners with or without a class.

**Approved.** Andy typed this himself in the project chat on 2026-12-24 at 09:55:15 UTC (16:55 Vietnam time). His message reads:

> duyệt sửa spec 0063 (FR-027, FR-028, FR-030, FR-103): bài Writing giao riêng cũng hiện và được đếm ở Hôm nay và Bài được giao; học viên chưa có khoá hoặc đang chờ đơn thì khối bài được giao đứng trên khối mời hoặc khối đơn

The coordinator session relayed it to this thread, with the message copied verbatim by the server. `spec.md` before this change: sha256 `82279e730338bba0f7f33dba93cab2dc3a00accf8c33b770aa0eb6770734c248`; after: sha256 `4587c4cd46f3deb7cd444114e69b500173b16c8e1eab4489b7c77ce4feb1bfb3`. The approval covers spec text only: it does not authorize applying a migration, writing to a database, or any flag or production change.

## The weekly goal is study days, and Tiến độ shows them (APPROVED by Andy 2026-12-25 15:04 UTC)

Item WEEKLY-GOAL-SHOWS-PROGRESS-1. The new Hồ sơ let a learner set "buổi mỗi tuần", and no page used that number. One requirement changes:

- FR-090: the goal is the number of study days per week, 1 to 7 (a stored number above 7 is shown as 7), and `/progress` shows the study days of the current week, from Monday in Vietnam time, against it. A study day is a day with at least one item opened or submitted, the same rule as the streak. When the count cannot be read, the line is hidden.

**Approved.** Andy approved this on 2026-12-25 at 22:04 Vietnam time (15:04 UTC), decision D-1313. The approved line reads:

> duyệt sửa spec 0063 FR-090: mục tiêu là số ngày học mỗi tuần (1 đến 7), trang Tiến độ hiện số ngày đã học trong tuần

This thread took the line from the item sheet 1020, where the handoff thread copied it word for word; the coordinator session confirmed the approval. `spec.md` before this change: sha256 `3aacec7730e9597c0ffedb6e2c43388e9e032e9e29bbf2f999961b741ea8a419`; after: sha256 `f2a0f967524d6acea878fdafabf836126e688ac876ecfaec6c088ff889068ddc`. The approval covers spec text only: it does not authorize applying a migration, writing to a database, or any flag or production change.

## Work without a deadline is named in the line under "Bài được giao" (APPROVED by Andy 2026-12-26 14:41 UTC)

Item TODAY-NO-DEADLINE-HOMEWORK-1 (1145, D-1493). `assigned_due_later` already counts open work without a deadline, but the line under the block only spoke of work due after tomorrow. One requirement changes, with the same words in `plan.md`:

- FR-022: the line reads "Còn n bài hạn sau ngày mai hoặc không có hạn, không tính vào việc hôm nay." The number and the server do not change.

**Approved.** Andy typed this himself in the project chat on 2026-12-26 at 14:41:49 UTC (21:41 Vietnam time). The line reads:

> duyệt sửa spec 0063 FR-022: dòng cuối khối bài được giao ghi "Còn n bài hạn sau ngày mai hoặc không có hạn, không tính vào việc hôm nay."

The coordinator session relayed it to the item sheet; this thread read the message back by its id from the project chat. `spec.md` before this change: sha256 `f2a0f967524d6acea878fdafabf836126e688ac876ecfaec6c088ff889068ddc`; after: sha256 `e378dfa113747c230e58043580d19eaec36676036cf8967513e93978d2cae332`. The approval covers spec text only: it does not authorize applying a migration, writing to a database, or any flag or production change.

## The "Các khoá và bài học" tab opens for class learners (APPROVED by Andy 2026-12-26 14:41 UTC)

Item COURSE-TAB-BOUNCE-1 (1029, D-1331). A class learner without an online course who pressed the tab "Các khoá và bài học" was sent straight back to Bài được giao, because `/course` always moved them there. Three requirements change:

- FR-030: the tab goes to `/course?view=all`.
- FR-032: a class that has been granted no course says so in one sentence.
- FR-035: `?view=all` is a second exception that does not move the learner. Opening Lộ trình from the bottom bar is still `/course`, so it still leads to Bài được giao.

**Approved.** Andy typed this himself in the project chat on 2026-12-26 at 14:41:49 UTC (21:41 Vietnam time), decision D-1484. The line reads:

> duyệt sửa spec 0063 FR-030, FR-032, FR-035: học viên lớp bấm thẻ "Các khoá và bài học" thì mở trang khoá, lớp chưa có khoá thì ghi rõ một câu, vào Lộ trình từ thanh dưới vẫn tới Bài được giao

The coordinator session relayed it to the item sheet; this thread read the message back by its id from the project chat. `spec.md` before this change: sha256 `e378dfa113747c230e58043580d19eaec36676036cf8967513e93978d2cae332`; after: sha256 `4bfa92b4468dc03769f2be5b79a95f05b5daea9f281b34dfcd6ed103c5b8fc7c`. The approval covers spec text only: it does not authorize applying a migration, writing to a database, or any flag or production change.

## Returned results also show without a course or with an order pending (APPROVED by Andy 2026-12-27 14:25 UTC)

Item 1180 (D-1539). A learner without a course, or waiting for an order, can still get work returned, but Hôm nay did not draw the "Vừa có kết quả" block in those two states. Two requirements change, with the same words in Scenario 4, `ui-states.md` and `verification.md`:

- FR-027 and FR-028: when work has just been returned, the "Vừa có kết quả" block (FR-025) also shows, below the "Bài được giao" block and above the invitation block (no course) or the order block (order pending). FR-025 and FR-026 do not change.

**Approved.** Andy typed this himself in the project chat on 2026-12-27 at 14:25:33 UTC (21:25 Vietnam time). The line reads:

> duyệt sửa spec 0063 FR-027 và FR-028: học viên chưa có khoá hoặc đang chờ đơn vẫn thấy khối "Vừa có kết quả" khi có bài vừa được trả, đứng dưới khối bài được giao và trên khối mời hoặc khối đơn

The coordinator session relayed it to this thread, which read the message back by its id from the project chat. `spec.md` before this change: sha256 `4bfa92b4468dc03769f2be5b79a95f05b5daea9f281b34dfcd6ed103c5b8fc7c`; after: sha256 `9717bd72a93fb6d4dc09ce27c905c0f86c6f65b9fb665eba1d1cd97a09c3dba4`. The approval covers spec text only: it does not authorize applying a migration, writing to a database, or any flag or production change.

## A flag read that fails keeps the last value for up to 10 minutes (APPROVED by Andy 2026-12-29 14:14 UTC)

Item 1306 (D-1765). The server remembers the new-interface flags for 15 seconds. When the next read failed, it dropped the value and answered "off", so learners fell back to the old interface during a short database fault. One requirement changes, with the matching sentences in `rollout.md` and the test row in `verification.md`:

- FR-093: when the server cannot read `learner_v2` or `learner_v2_all`, it uses the last value it read, for at most 10 minutes. After that, or when it has never read one, the flag counts as off. A flag that is really off, or a missing `learner_v2_enabled` field, behaves as before.
- Consequence, written in `rollout.md`: turning the flag off by SQL while the database is failing to answer can take up to 10 minutes instead of 15 seconds.

**Approved.** Andy typed this himself in the project chat on 2026-12-29 at 14:14:36 UTC (21:14 Vietnam time). The line reads:

> duyệt sửa spec 0063 FR-093: không đọc được cờ giao diện mới thì dùng giá trị đọc được lần cuối trong tối đa 10 phút, chưa từng đọc được thì vẫn coi là tắt

The message was copied to this thread, which read it back by its id from the project chat. `spec.md` before this change: sha256 `df2482dd11a89e6de49242ae8e4399763522198890f8483664e245e29bc442f4`; after: sha256 `e2a65252bb909e306aaa76c73242c026d0643bf3e7164df2795b1af8ce793a31`. The approval covers spec text only: it does not authorize applying a migration, writing to a database, or any flag or production change.
