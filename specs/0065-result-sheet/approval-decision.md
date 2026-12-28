# Approved intent decision — RESULTSHEET-0065

**State: APPROVED by the owner's direct reply.** Andy approved this spec in full, as proposed in PR #2469. He typed the approval himself in the project on 2026-11-26 at 02:03:25 UTC (09:03 Vietnam time). His message reads:

> duyệt toàn bộ spec 0064 và 0065

The coordinator relayed it to this thread, with the message copied verbatim by the server.

Approved text: `specs/0065-result-sheet/spec.md` at PR #2469 head `62a1ef07`, sha256 `8bce18a22cdb605830145b843651d404c303a9f2dbc4a8d2ae6c4f0d45518ab5` (taken before this commit, which changes only the two status lines).

Open questions: Andy accepted Q1–Q4 at the spec's recommendations on 2026-11-23. Writing those answers into the spec is done separately in #2618, which is stacked on this PR. That commit must not change the intent approved here; if it does, it needs its own approval.

Scope of the approval:
- It allows the task PRs of this spec (G07-T20, T21, T22, T27) to be written and opened into `staging`, as `high`-risk PRs that cite `Spec: RESULTSHEET-0065`.
- It does not authorize applying the regrade migration (`reason_code`, `essay_regrade_reason_shape`) or its read-only pre-apply count on any database, writing to a database, turning on a flag, changing env vars, or merging. Each of those still needs Andy's own approval at the time.

## The waiting line of a Writing sheet no longer promises a notification (27/12/2026)

Item WRITING-PENDING-NOTICE-PROMISE-1 (1179, D-1538). FR-052 made the sheet say "Bạn sẽ nhận thông báo khi có kết quả.", but nothing sends a notice or a mail when a teacher returns an essay. The learner finds the returned essay in the block "Vừa có kết quả" on Hôm nay (`specs/0063-learner-core/spec.md`, FR-025). One requirement changes:

- FR-052: the line for an essay a teacher holds reads: Kết quả sẽ hiện ở mục "Vừa có kết quả" trên trang Hôm nay. The four steps and the line for an essay the AI is still marking do not change.

**State: APPROVED by the owner's direct reply.** Andy typed it in the project chat on 2026-12-27 at 14:25:33 UTC (21:25 Vietnam time), message `cmsg_01V3V4PemhJXRSRVmmsUbXUCCFLWWLH7xQArzi8pcjjJ4v`. The line for this item reads:

> duyệt sửa spec 0065 FR-052: phiếu Writing đang chờ giáo viên duyệt ghi "Kết quả sẽ hiện ở mục "Vừa có kết quả" trên trang Hôm nay." thay cho câu hứa gửi thông báo

The coordinator relayed it to this thread, with the message copied verbatim by the server.

`spec.md` before this change: sha256 `0eb30f3611e71d7dbeef411ba46bbe489301d53b10c1f59d080c37782414ca2c`; after: sha256 `bc4c0e5b167a8b11c04ed8338b6792440fe8124deecbdee171d72837f28b4e19`. The approval covers spec text only: it does not authorize applying a migration, writing to a database, or any flag or production change.

## A mock essay that will not be marked any more says so (27/12/2026)

Item MOCK-WRITING-NO-MORE-GRADING-1 (1181, D-1540). After a mock exam is released, an essay the admin chose not to mark, or one from a sitting marked for retest, kept saying "AI đang chấm bài, thường xong trong vài phút." with no end. One requirement changes, with one new scenario and the FR-052 row in `verification.md`:

- FR-052: such an essay shows no steps. It says "Bài thi thử này chưa có phần chữa" and opens the mock result sheet. A mock essay that was returned and is being marked again keeps its steps, without the line about "Vừa có kết quả".

**State: APPROVED by the owner's direct reply.** Andy typed it in the project chat on 2026-12-27 at 14:25:33 UTC (21:25 Vietnam time), message `cmsg_01V3V4PemhJXRSRVmmsUbXUCCFLWWLH7xQArzi8pcjjJ4v`. The line for this item reads:

> duyệt sửa spec 0065 FR-052: bài Writing của kỳ thi thử đã công bố mà chưa có phần chữa thì phiếu không ghi đang chấm hay đang duyệt, mà ghi "Bài thi thử này chưa có phần chữa" kèm nút mở phiếu kết quả thi thử

The coordinator relayed it to this thread, with the message copied verbatim by the server. Details the message does not name, written by the item's design and review: the essay list and Tiến độ follow the same rule, and an essay returned before and being marked again keeps its steps.

`spec.md` before this change (item 1179): sha256 `bc4c0e5b167a8b11c04ed8338b6792440fe8124deecbdee171d72837f28b4e19`; after: sha256 `40bbb8cde46ced5cb323667cfec210b9ab64ecf563cc67fc1a69cf6a267f2d02`. The approval covers spec text only: it does not authorize applying a migration, writing to a database, or any flag or production change.
