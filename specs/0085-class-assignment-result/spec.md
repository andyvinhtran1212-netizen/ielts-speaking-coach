---
id: CLASSRESULT-0085
title: Class assignment result view (remaining gaps after 712/752) and shared assign drawer
status: draft
risk: high
owner: product
---

# Class assignment result view (remaining gaps after 712/752) and shared assign drawer

Status: **draft** — rà soát lại ngày 30/12/2026 theo mã hiện hành (`Mục: 1351 · D-1797`), **giữ nguyên `status: draft`**, không tạo `approval-decision.md`. Bản gốc lập 18/11/2026 đã lỗi thời do nhánh báo cáo theo buổi **712** (`e4977fc97dc6c4040db165f1a8e66cea55a9526d`, `feat/712-lesson-report-p4`), nhánh công bố điểm **752** (`b678074d8d54088acd4d6ea9d4e5ff59de89e1b5`, `COURSETESTRELEASE-0082`), giáo viên theo lớp (`441`), và giao bài lại (`0103`).

> **Lưu ý nền:** Tại thời điểm rà soát (staging `da48cc26f`), **712** và **752** chưa ở `staging`. Mọi dẫn chứng thuộc 712/752 gắn SHA nhánh và phải đọc lại sau khi hai nhánh vào `staging`.

## Tóm tắt tiếng Việt (tối đa 1 trang)

- **Đã có sẵn (không làm lại ở 0085):**
  - Staging `da48cc26f`: `tally` (`admin_class_assignments.py:1765`), `_hand_in_status` (`:1613`), `course_attempt_report` (`quiz_service/analytics.py:452`), `course_answer_report` (`:100`), phạm vi một giáo viên/lớp (`services/staff_scope.py`, migration `441`).
  - Nhánh `712` (`e4977fc97`, chưa ở staging): báo cáo kết quả theo buổi học (`backend/services/course_lesson_report.py`, `admin-class-lesson-report.tsx`, `instructor-lesson-reports.tsx`), phủ phần chính của FR-129 biến thể `course_test` và phần lớn lõi dữ liệu của T027/T028.
  - Nhánh `752` (`b678074d8`, chưa ở staging): toàn bộ backend & migration (`473, 522, 523, 524`) công bố điểm bài kiểm tra khoá (`services/course_result_release.py`, `specs/0082-course-test-result-release/`).
- **Thực sự còn thiếu (đề xuất thu hẹp 0085 vào 2 việc + delta nhỏ):**
  1. **T026 — Ngăn kéo giao bài dùng chung (`AssignDrawer`)** và ẩn hai sổ giao bài cũ ở Nội dung.
  2. **T025 — Nhóm học viên đã lưu:** *"chưa có số"* lần thật cần dùng (hiện 1 giáo viên, mỗi lớp 1 giáo viên). Kèm phương án **0 migration** (chỉ chọn tay / lưu tạm trên trình duyệt hoặc hoãn tới khi có số thật).
  3. **Delta nhỏ của T027/T028** sau khi `712` vào staging: bổ sung phần 5 khối giao diện, nhắc bài (`remind`), `review_items` — không viết API đọc trùng `712`.
  4. **Đề xuất đóng phần T030 backend** (đã có trọn ở `752` / `0082`), chỉ còn kiểm UI `/release` sau khi `752` merge.
- **Chi phí:** 0 AI trả phí. **Migration `443`, `444`:** hiện chưa có dòng trong `register.tsv` nhưng **ghi `"xin số"`**, không tự chiếm số.
- **Câu hỏi cần anh Andy quyết (mỗi câu kèm đề xuất + 1 dòng lý do):**
  1. **Thu hẹp 0085 về T026 (`AssignDrawer`) + hoãn T025 (nhóm đã lưu)?** *Đề xuất:* Có, hoãn T025 tới khi có số lần dùng thật (phương án không migration: chọn tay trên `AssignDrawer`). *Lý do:* Hiện 1 giáo viên, 1 giáo viên/lớp; chưa có số nhu cầu nên mở bảng mới sớm làm nặng schema.
  2. **Đóng phần backend T030 trong 0085 (dẫn sang `0082` / `752`)?** *Đề xuất:* Có. *Lý do:* `752` đã cài đầy đủ backend & migration `473/522/523/524`.
  3. **Xin số migration cho `class_assignment_reminders` / `review_items` (tạm ghi `"xin số"`, không tự lấy 443/444) hay dùng lại `notification_broadcasts` (`1346`)?** *Đề xuất:* Chờ `712` vào staging rồi đối chiếu trước khi xin số. *Lý do:* Tránh trùng bảng nhắc bài với `1346` và API của `712`.
  4. **Q27 — Nguồn tên tiếng Việt cho mã nhóm ngữ pháp (`truc_nhom`) / dạng câu?** *Đề xuất:* Dùng file JSON rỗng, hiện mã tới khi anh duyệt bảng tên một lần từ dàn bài Course 1. *Lý do:* Không chặn phát hành giao diện.

## Problem

Bản nháp 18/11 dẫn số dòng cũ và đặt cả 5 nhiệm vụ (T025–T028, T030) vào cùng một spec trong khi phần báo cáo theo buổi (712) và công bố điểm (752 / 0082) đã được triển khai riêng. Spec này chỉ giữ lại đối chiếu FR/T hiện hành và phần còn thiếu thật.

## Scope

Giữ nguyên toàn bộ mã FR-120…FR-131 và T025…T030 (không dùng lại số cũ). Phần đã có được dẫn chiếu tới staging / nhánh `712` / nhánh `752` và ghi rõ phải đọc lại sau khi merge.

## Non-goals

- Không viết lại báo cáo theo buổi của `712` (`LESSONREPORT-0043`).
- Không viết lại backend công bố điểm của `752` (`COURSETESTRELEASE-0082`).
- Không sửa mã, không tạo migration SQL, không tạo `approval-decision.md`, không đổi `status: draft`.

## Users and journeys

- Admin và giáo viên của lớp (một lớp một giáo viên, `cohorts.instructor_id` qua `services/staff_scope.py`).
- Học viên nhận kết quả và nhắc bài qua các luồng `0079`, `0082`, `0103`.

## Requirements

- **FR-120:** Đã có một phần — `frontend/app/(authed-admin)/(classes)/admin/classes/[cohortId]/` (staging `da48cc26f`); kiểm lại tab URL sau khi `712` (`e4977fc97`) vào staging.
- **FR-121:** Còn thiếu (T026) — `admin-class-homework.tsx` (staging) chưa có ngăn kéo giao bài dùng chung (`AssignDrawer`); đây là phần trọng tâm còn lại của `0085`.
- **FR-122:** Đã có chặn trùng API — `backend/routers/admin_class_assignments.py` (staging); nối cảnh báo hai lựa chọn vào `AssignDrawer` (T026).
- **FR-123:** Còn thiếu (T026) — hai sổ giao bài cũ ở Nội dung chưa gỡ khỏi giao diện.
- **FR-124:** Còn thiếu (delta T027) — chưa có `class_assignment_reminders`; luồng gửi thông báo đã có ở `1346` (`notification_broadcasts`), chờ chốt xin số migration hay dùng lại `1346`.
- **FR-125:** Đã có một phần (`712`) — `712` @ `e4977fc97`: `backend/services/course_lesson_report.py`, `admin-class-lesson-report.tsx`; phần khung 5 khối chung còn thiếu (delta T028), đọc lại sau merge `712`.
- **FR-126:** Đã có một phần — `_hand_in_status` (`admin_class_assignments.py:1613`, staging); thống nhất nhãn 5 trạng thái khi dựng delta T028.
- **FR-127:** Đã có một phần (`712` / staging) — `course_attempt_report` (`quiz_service/analytics.py:452`, staging) và `712` @ `e4977fc97`; kiểm lại gom `skill`/`subtype` sau merge `712`.
- **FR-128:** Đã có một phần (`712`) — `course_lesson_report.py` (`712` @ `e4977fc97`); không tính người chưa nộp là 0.
- **FR-129:** Đã có phần `course_test` (`712`) — `712` @ `e4977fc97`: `backend/services/course_lesson_report.py`, `instructor-lesson-reports.tsx`; biến thể `rubric` (Writing/Speaking) đọc lại sau merge `712`.
- **FR-130:** Còn thiếu (delta T027/T028) — chưa có `class_lessons.review_items` (`"xin số"`, không tự lấy `444`); hoãn tới sau merge `712`.
- **FR-131:** Bỏ backend (đã có ở `752` / `0082`) — `752` @ `b678074d8`: `backend/services/course_result_release.py`, migrations `473/522/523/524`; backend đóng sang `0082`, chỉ kiểm giao diện `/release` sau khi `752` merge.

## Success criteria

- Sau khi `712` và `752` vào `staging`, mọi dẫn chiếu nhánh được đối chiếu lại trên `staging`.
- Phần còn thiếu (T026 và các delta được duyệt) có bằng chứng kiểm thử và nghiệm thu trực tiếp trên `staging`.

## Acceptance scenarios

Giữ nguyên đánh số gốc (10–14):
- Kịch bản 10, 11: chạy trên staging sau khi `712` và delta T027/T028 vào staging.
- Kịch bản 12 (`AssignDrawer` + chống trùng): nghiệm thu cho T026.
- Kịch bản 13 (phạm vi giáo viên): đã có nền `staff_scope.py` (`441`); kiểm lại trên route `AssignDrawer` và kết quả sau merge `712`.
- Kịch bản 14 (công bố điểm): chuyển về `COURSETESTRELEASE-0082` (`752`) sau khi merge.

## Related specifications

- `ADMINIA-0074` (khung admin, `staff_scope.py` / `441`).
- `LESSONREPORT-0043` (nhánh `712` @ `e4977fc97`).
- `COURSETESTRELEASE-0082` (nhánh `752` @ `b678074d8`).
- `NOTIFY-0079` (gửi nhắc qua `1346`).
- `0103` (giao bài lại).

## Open questions

| # | Câu hỏi | Đề xuất | Lý do ngắn |
| --- | --- | --- | --- |
| Q25 | Duyệt thu hẹp 0085 về T026 + hoãn T025 (dùng phương án 0 migration)? | Duyệt | Chưa có số nhu cầu nhóm đã lưu; 1 giáo viên/lớp |
| Q26 | Gửi nhắc tối đa 1 lần/ngày/bài/người — dùng lại `1346` hay xin số migration mới? | Chốt sau khi `712` vào staging | Tránh trùng bảng với `notification_broadcasts` |
| Q27 | Nguồn tên tiếng Việt cho `truc_nhom` / `subtype`? | Giữ file JSON rỗng, hiện mã tới khi duyệt | Không chặn phát hành giao diện |
