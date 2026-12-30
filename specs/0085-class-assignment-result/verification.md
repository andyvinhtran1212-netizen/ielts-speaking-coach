# Verification (rà soát 30/12/2026 — Mục 1351)

## Requirement coverage

Spec ở `status: approved` (`approval-decision.md`, 30/12/2026); mọi mục chưa vào staging giữ `PENDING`, các phần hoãn ghi rõ `"hoãn"`.

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-120 | kind=manual; ref=staging `da48cc26f` class page + kiểm lại sau khi `712` (`e4977fc97`) merge | PENDING |
| FR-121 | kind=test; ref=planned in T026 (`AssignDrawer`; phần nhóm đã lưu **hoãn**) | PENDING |
| FR-122 | kind=test; ref=ngăn giao báo ngày giao và hạn cũ với 3 lựa chọn (mặc định để nguyên, dời hạn, giao lại khi `can_regive`) — planned T026 UI | PENDING |
| FR-123 | kind=manual; ref=planned in T026 (phần gỡ sổ giao Writing **hoãn**) | PENDING |
| FR-124 | kind=test; ref=**hoãn** theo quyết định duyệt 30/12/2026 | PENDING |
| FR-125 | kind=test; ref=partial in `712` (`e4977fc97`: `course_lesson_report.py`, `admin-class-lesson-report.tsx`); đọc lại sau merge | PENDING |
| FR-126 | kind=test; ref=partial in `_hand_in_status` (`admin_class_assignments.py:1613`, staging) | PENDING |
| FR-127 | kind=test; ref=partial in `course_attempt_report` (`analytics.py:452`, staging) + `712` (`e4977fc97`); nhóm ngữ pháp tạm hiện mã | PENDING |
| FR-128 | kind=test; ref=partial in `712` (`e4977fc97`: `course_lesson_report.py`) | PENDING |
| FR-129 | kind=test; ref=partial (`course_test`) in `712` (`e4977fc97`); phần tiêu chí Writing/Speaking **hoãn** | PENDING |
| FR-130 | kind=test; ref=**hoãn** theo quyết định duyệt 30/12/2026 (`review_items`, `"xin số"`) | PENDING |
| FR-131 | kind=test; ref=planned in T030 (màn công bố điểm, gọi API của `752` / `0082`) | PENDING |

## Release evidence

- Tái soát lại sau khi `712` và `752` vào `staging`. Không tuyên bố hoàn tất trước khi kiểm live trên staging.
