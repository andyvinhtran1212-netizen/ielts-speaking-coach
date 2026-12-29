# Verification (rà soát 30/12/2026 — Mục 1351)

## Requirement coverage

Spec ở `status: draft`; mọi mục chưa vào staging giữ `PENDING` hoặc dẫn chiếu sang nhánh/spec đã chứa mã.

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-120 | kind=manual; ref=staging `da48cc26f` class page + kiểm lại sau khi `712` (`e4977fc97`) merge | PENDING |
| FR-121 | kind=test; ref=planned in T026 (`AssignDrawer`) | PENDING |
| FR-122 | kind=test; ref=existing duplicate-guard in `admin_class_assignments.py` + planned T026 UI | PENDING |
| FR-123 | kind=manual; ref=planned in T026 (ẩn 2 sổ giao bài cũ ở Nội dung) | PENDING |
| FR-124 | kind=test; ref=planned in delta T027 (chốt xin số migration hay dùng lại `1346`) | PENDING |
| FR-125 | kind=test; ref=partial in `712` (`e4977fc97`: `course_lesson_report.py`, `admin-class-lesson-report.tsx`); đọc lại sau merge | PENDING |
| FR-126 | kind=test; ref=partial in `_hand_in_status` (`admin_class_assignments.py:1613`, staging) | PENDING |
| FR-127 | kind=test; ref=partial in `course_attempt_report` (`analytics.py:452`, staging) + `712` (`e4977fc97`) | PENDING |
| FR-128 | kind=test; ref=partial in `712` (`e4977fc97`: `course_lesson_report.py`) | PENDING |
| FR-129 | kind=test; ref=partial (`course_test`) in `712` (`e4977fc97`); biến thể `rubric` kiểm sau merge | PENDING |
| FR-130 | kind=test; ref=planned in delta T027/T028 (`review_items`, `"xin số"`) | PENDING |
| FR-131 | rationale=backend đã có trọn ở nhánh 752 (b678074d8, COURSETESTRELEASE-0082, chưa ở staging); đề xuất đóng phần backend trong 0085 và kiểm UI /release sau khi 752 merge | N/A |

## Release evidence

- Tái soát lại sau khi `712` và `752` vào `staging`. Không tuyên bố hoàn tất trước khi kiểm live trên staging.
