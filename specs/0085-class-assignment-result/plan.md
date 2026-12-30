# Implementation plan (rà soát 30/12/2026 — Mục 1351)

> **Trạng thái:** Đã duyệt (`status: approved` — `D-1884`, `1417`). Không thiết kế lại các phần đã có ở **712** (`e4977fc97dc6c4040db165f1a8e66cea55a9526d`) và **752** (`b678074d8d54088acd4d6ea9d4e5ff59de89e1b5`). Hai nhánh này chưa vào `staging` (`da48cc26f`), nên mọi đường dẫn nhánh phải đối chiếu lại sau khi merge.

## Architecture impact

- **Dùng lại từ staging (`da48cc26f`):**
  - `backend/routers/admin_class_assignments.py`: `_hand_in_status` (`:1613`), `assignment_tally` (`:1765`).
  - `backend/services/quiz_service/analytics.py`: `course_answer_report` (`:100`), `course_attempt_report` (`:452`).
  - `backend/services/staff_scope.py`: phạm vi một giáo viên mỗi lớp (`441`).
- **Dùng lại từ nhánh `712` (`e4977fc97`):**
  - `backend/models/course_lesson_report.py`, `backend/services/course_lesson_report.py`.
  - `frontend/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-lesson-report.tsx`.
  - `frontend/app/(authed-v2-instructor)/instructor/lesson-reports/instructor-lesson-reports.tsx`.
  - **Không** thêm API đọc thứ tư trùng với báo cáo theo buổi của `712`.
- **Dùng lại từ nhánh `752` (`b678074d8`):**
  - `backend/services/course_result_release.py` và migrations `473, 522, 523, 524` (`COURSETESTRELEASE-0082`).

## Data and contracts

### Migration (kiểm tra sổ `register.tsv` ngày 30/12/2026)

| Số cũ | Tình trạng sổ | Quy tắc mới |
| --- | --- | --- |
| 443 (`saved_learner_groups`) | Chưa có dòng giữa `442` và `445` | **Ghi `"xin số"`** — không tự lấy số; xem thêm phương án 0 migration ở T025 |
| 444 (`class_lessons.review_items`, `class_assignment_reminders`) | Chưa có dòng giữa `442` và `445` | **Ghi `"xin số"`** — không tự lấy số; chỉ xin sau khi `712` vào staging |

### Phương án không cần migration cho T025 (nhóm đã lưu)

- Nhu cầu thực tế: **chưa có số** (hiện chỉ có một giáo viên, mỗi lớp một giáo viên).
- Phương án 0 migration: cho phép chọn tay danh sách học viên trong `AssignDrawer` (dùng sẵn `recipient_scope='subset'`) và tuỳ chọn lưu bộ lọc gần nhất ở `localStorage` của trình duyệt (không PII nhạy cảm, chỉ UUID nội bộ) cho tới khi có số lần dùng thật cần chia sẻ đa thiết bị.

### API theo mã hiện tại

- **T026 (`AssignDrawer`):** gọi `POST /admin/cohorts/{c}/assignments` và `PATCH /admin/cohorts/{c}/assignments/{a}/due` hiện có trong `backend/routers/admin_class_assignments.py`.
- **T027/T028 delta:** chỉ ghép dữ liệu từ `assignment_tally` (`:1765`), `course_attempt_report` (`analytics.py:452`), và `course_lesson_report.py` (`712` @ `e4977fc97`); không tạo API đọc trùng với `712`.
- **T030 (công bố điểm):** dùng nguyên hợp đồng của `752` (`b678074d8`) / `COURSETESTRELEASE-0082`.

## UI and interaction

Xem `ui-states.md`.

## Rollout and rollback

Xem `rollout.md`.

## Verification strategy

Khi spec được duyệt và bắt đầu triển khai phần còn thiếu (T026 và delta T027/T028), chạy test theo từng tầng và kiểm chứng trực tiếp trên `staging` sau khi `712` và `752` đã merge.
