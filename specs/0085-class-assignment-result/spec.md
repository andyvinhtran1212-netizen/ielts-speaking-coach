---
id: CLASSRESULT-0085
title: Class assignment result view (remaining gaps after 712/752) and shared assign drawer
status: approved
risk: high
owner: product
---

# Class assignment result view (remaining gaps after 712/752) and shared assign drawer

Status: **approved** — anh Andy duyệt ngày 30/12/2026 (`22:52`, giờ Việt Nam) theo phạm vi thu hẹp và sửa FR-122 (`approval-decision.md`, `Mục: 1417 · D-1895`). Bản rà soát ngày 30/12/2026 theo mã hiện hành (`Mục: 1351 · D-1797`) thay cho bản gốc 18/11/2026 do nhánh báo cáo theo buổi **712** (`e4977fc97dc6c4040db165f1a8e66cea55a9526d`, `feat/712-lesson-report-p4`), nhánh công bố điểm **752** (`b678074d8d54088acd4d6ea9d4e5ff59de89e1b5`, `COURSETESTRELEASE-0082`), giáo viên theo lớp (`441`), và giao bài lại (`0103`). Chưa chạy migration nào.

> **Lưu ý nền:** Tại thời điểm rà soát (staging `da48cc26f`), **712** và **752** chưa ở `staging`. Mọi dẫn chứng thuộc 712/752 gắn SHA nhánh và phải đọc lại sau khi hai nhánh vào `staging`.

## Tóm tắt tiếng Việt (tối đa 1 trang)

- **Đã có sẵn (không làm lại ở 0085):**
  - Staging `da48cc26f`: `tally` (`admin_class_assignments.py:1765`), `_hand_in_status` (`:1613`), `course_attempt_report` (`quiz_service/analytics.py:452`), `course_answer_report` (`:100`), phạm vi một giáo viên/lớp (`services/staff_scope.py`, migration `441`).
  - Nhánh `712` (`e4977fc97`, chưa ở staging): báo cáo kết quả theo buổi học (`backend/services/course_lesson_report.py`, `admin-class-lesson-report.tsx`, `instructor-lesson-reports.tsx`), phủ phần chính của FR-129 biến thể `course_test` và phần lớn lõi dữ liệu của T027/T028.
  - Nhánh `752` (`b678074d8`, chưa ở staging): toàn bộ backend & migration (`473, 522, 523, 524`) công bố điểm bài kiểm tra khoá (`services/course_result_release.py`, `specs/0082-course-test-result-release/`).
- **Thực sự còn thiếu (đề xuất thu hẹp 0085 vào 3 việc + delta nhỏ):**
  1. **T026 — Ngăn kéo giao bài dùng chung (`AssignDrawer`)** và ẩn hai sổ giao bài cũ ở Nội dung.
  2. **T025 — Nhóm học viên đã lưu:** *"chưa có số"* lần thật cần dùng (hiện 1 giáo viên, mỗi lớp 1 giáo viên). Kèm phương án **0 migration** (chỉ chọn tay / lưu tạm trên trình duyệt hoặc hoãn tới khi có số thật).
  3. **Delta nhỏ của T027/T028** sau khi `712` vào staging: bổ sung phần 5 khối giao diện, nhắc bài (`remind`), `review_items` — không viết API đọc trùng `712`.
  4. **T030, màn công bố điểm cho giáo viên:** máy chủ đã có trọn ở `752` / `0082`; **màn hình chưa có ở đâu**, `0082` trả phần này về `0085`. Làm sau khi `752` vào staging.
- **Chi phí:** 0 AI trả phí. **Migration `443`, `444`:** hiện chưa có dòng trong `register.tsv` nhưng **ghi `"xin số"`**, không tự chiếm số.
- **Câu hỏi cần anh Andy quyết (mỗi câu kèm đề xuất + 1 dòng lý do):**
  1. **Thu hẹp 0085 về T026 (`AssignDrawer`) + hoãn T025 (nhóm đã lưu)?** *Đề xuất:* Có, hoãn T025 tới khi có số lần dùng thật (phương án không migration: chọn tay trên `AssignDrawer`). *Lý do:* Hiện 1 giáo viên, 1 giáo viên/lớp; chưa có số nhu cầu nên mở bảng mới sớm làm nặng schema.
  2. (Không cần anh trả lời.) Phần máy chủ của T030 đã có ở `752`, `0085` chỉ còn làm màn hình.
  3. (Đội tự chốt, không cần anh trả lời.) **Xin số migration cho `class_assignment_reminders` / `review_items` (tạm ghi `"xin số"`, không tự lấy 443/444) hay dùng lại `notification_broadcasts` (`1346`)?** *Đề xuất:* Chờ `712` vào staging rồi đối chiếu trước khi xin số. *Lý do:* Tránh trùng bảng nhắc bài với `1346` và API của `712`.
  4. **Q27 — Nguồn tên tiếng Việt cho mã nhóm ngữ pháp (`truc_nhom`) / dạng câu?** *Đề xuất:* Dùng file JSON rỗng, hiện mã tới khi anh duyệt bảng tên một lần từ dàn bài Course 1. *Lý do:* Không chặn phát hành giao diện.

## Problem

Bản nháp 18/11 dẫn số dòng cũ và đặt cả 5 nhiệm vụ (T025–T028, T030) vào cùng một spec trong khi phần báo cáo theo buổi (712) và công bố điểm (752 / 0082) đã được triển khai riêng. Spec này chỉ giữ lại đối chiếu FR/T hiện hành và phần còn thiếu thật.

## Scope

Giữ nguyên toàn bộ mã FR-120…FR-131 và T025…T030 (không dùng lại số cũ). Phần đã có được dẫn chiếu tới staging / nhánh `712` / nhánh `752` và ghi rõ phải đọc lại sau khi merge.

## Non-goals

- Không viết lại báo cáo theo buổi của `712` (`LESSONREPORT-0043`).
- Không viết lại backend công bố điểm của `752` (`COURSETESTRELEASE-0082`).
- Các phần **hoãn** theo quyết định duyệt 30/12/2026 (`approval-decision.md`): nhóm học viên đã lưu (`T025`), nhắc bài (`FR-124`), lưu câu vào buổi (`FR-130`), phần tiêu chí của bài Writing và Speaking (`FR-129` biến thể rubric), và gỡ sổ giao Writing (`FR-123` phần Writing "Gán bài tập").
- Chưa chạy migration nào.

## Users and journeys

- Admin và giáo viên của lớp (một lớp một giáo viên, `cohorts.instructor_id` qua `services/staff_scope.py`).
- Học viên nhận kết quả và nhắc bài qua các luồng `0079`, `0082`, `0103`.

## Requirements

- **FR-120:** Trang lớp có thẻ trên URL (`tab=tong-quan|hoc-vien|buoi-hoc|bai-nop|kiem-tra|nhat-ky`). Thẻ Học viên mặc định là bảng học viên × bài.
  - *Hiện trạng 30/12:* Đã có một phần — `frontend/app/(authed-admin)/(classes)/admin/classes/[cohortId]/` (staging `da48cc26f`); kiểm lại tab URL sau khi `712` (`e4977fc97`) vào staging.
- **FR-121:** **Một** thành phần giao bài (ngăn kéo phải ~480px) mở từ: thẻ Buổi học / Bài nộp của lớp, Việc cần làm, khu giáo viên, hồ sơ học viên (chọn sẵn người đó), trang một đề ở Nội dung ("Giao bài này…"). Trường theo thứ tự: Lớp · Buổi (mặc định buổi kế tiếp chưa có bài) · Bài · Giao cho (Cả lớp / Chọn tay / Nhóm đã lưu — **hoãn** phần nhóm đã lưu, `T025`) · Hạn nộp (mặc định 23:59 ngày học của buổi) · Chế độ trả điểm (chỉ khi bài là bài kiểm tra; lớp offline mặc định "Giáo viên công bố") · dòng xem lại + "Giao bài".
  - *Hiện trạng 30/12:* Còn thiếu (T026) — `admin-class-homework.tsx` (staging) chưa có ngăn kéo giao bài dùng chung (`AssignDrawer`); đây là phần trọng tâm còn lại của `0085`. Phần nhóm học viên đã lưu đã **hoãn**.
- **FR-122:** Lớp đã có bài này thì ngăn giao báo ngày giao và hạn cũ, cho ba lựa chọn: để nguyên bài cũ, dời hạn bài cũ, hoặc giao lại thành bài mới. Lựa chọn mặc định là để nguyên. Chỉ hiện "giao lại" khi máy chủ báo `can_regive`.
  - *Hiện trạng 30/12:* Đã có sửa FR-122 được anh Andy duyệt ngày 30/12/2026 (`approval-decision.md`); nối cảnh báo ba lựa chọn vào `AssignDrawer` (T026).
- **FR-123:** Hai sổ giao bài ở Nội dung (Writing "Gán bài tập" — **hoãn** gỡ sổ giao Writing theo quyết định 30/12/2026, ngữ pháp "assign") bị bỏ khỏi giao diện.
  - *Hiện trạng 30/12:* Phần gỡ sổ giao Writing đã **hoãn**. Đối chiếu thực tế trên `origin/staging`:
    1. **Writing `"Gán bài tập"` (**hoãn**):** còn sống ở `frontend/app/(authed-admin-writing-assignments)/admin/writing/assignments/admin-writing-assignments.tsx:40` (mở từ thẻ `frontend/app/(authed-admin)/(writing)/admin/writing/page.tsx:43` và menu `frontend/public/js/components/aver-admin-chrome.js:496`; API giữ nguyên tại `backend/routers/admin_writing_assignments.py`).
    2. **Ngữ pháp `"assign"`:** không còn tab `assign` ngữ pháp riêng trong cây admin trên `origin/staging` (`frontend/app/(authed-admin)/(grammar)/` chỉ còn trang hub + báo cáo `admin/grammar-lessons/report.tsx:96`; `admin/vocab/topics` không có tab `assign`). Chỗ duy nhất còn tab `'assign'` là khu giáo viên `frontend/app/(authed-instructor)/instructor/instructor-dashboard.tsx:45,588,632` (và bản cũ `frontend/public/js/instructor-app.js:110`).
- **FR-124:** (**hoãn**) Gửi nhắc: chỉ người chưa nộp và đã qua hạn (không tính người chưa có tài khoản); mỗi bài mỗi người tối đa một lần một ngày; gửi xong dòng ghi "Đã nhắc HH:MM".
  - *Hiện trạng 30/12:* **Hoãn** theo quyết định duyệt 30/12/2026 (`approval-decision.md`). Chưa có `class_assignment_reminders`; luồng gửi thông báo của mục `1346` (`notification_broadcasts`, migration `470`) đang được viết trên nhánh, chưa ở staging, chưa chạy migration.
- **FR-125:** Trang "Kết quả một bài giao" là một trang cuộn 5 khối: (1) Ai đã nộp; (2) Lớp làm thế nào; (3) Lớp vướng ở đâu; (4) Ai cần chú ý; (5) Nên chữa ở buổi tới. Thay ba tab cũ.
  - *Hiện trạng 30/12:* Đã có một phần (`712`) — `712` @ `e4977fc97`: `backend/services/course_lesson_report.py`, `admin-class-lesson-report.tsx`; phần khung 5 khối chung còn thiếu (delta T028), đọc lại sau merge `712`.
- **FR-126:** Cả trang dùng **một bộ 5 trạng thái**: Đã nộp đúng hạn · Nộp trễ · Đang làm · Chưa mở · Chưa có tài khoản.
  - *Hiện trạng 30/12:* Đã có một phần — `_hand_in_status` (`admin_class_assignments.py:1613`, staging); thống nhất nhãn 5 trạng thái khi dựng delta T028.
- **FR-127:** Khối 3 gom theo **nhóm ngữ pháp** (`quiz_questions.skill` = `truc_nhom`), hiện đủ mọi nhóm, không cắt top 15, không gom theo `item_key`; có nút đổi cách gom sang dạng câu (`subtype`); tính lượt đầu; câu tự luận E1–E3 loại khỏi bảng. Mở một nhóm: ba câu sai nhiều nhất, mỗi câu có đề, đáp án đúng, phương án sai được chọn nhiều nhất kèm số người và lời giải thích (`why_wrong`). Giao diện không hiện mã ngộ nhận. (Tạm hiện mã nhóm ngữ pháp tới khi anh Andy duyệt bảng tên.)
  - *Hiện trạng 30/12:* Còn thiếu phần gom theo nhóm ngữ pháp và dạng câu. `course_attempt_report` (`quiz_service/analytics.py:452`, staging) là nền; báo cáo của `712` @ `e4977fc97` gom theo buổi B01–B20 và không đọc `subtype`, nên không phủ yêu cầu này.
- **FR-128:** Khối 2 chỉ tính người đã nộp (người chưa nộp không bị tính 0); ngưỡng đạt lấy từ `pass_pct` của bài; không có bài trước thì bỏ dòng so sánh.
  - *Hiện trạng 30/12:* Đã có một phần (`712`) — `course_lesson_report.py` (`712` @ `e4977fc97`); không tính người chưa nộp là 0.
- **FR-129:** Biến thể Writing/Speaking (**hoãn** phần tiêu chí của bài Writing và Speaking theo quyết định 30/12/2026): khối 3 thành "Tiêu chí thấp nhất của lớp" (trung vị từng tiêu chí trên bài đã trả) và "Loại chú thích xuất hiện nhiều nhất"; chưa có bài nào được trả → "chưa có điểm". Biến thể giữa kỳ/cuối kỳ: khối 3 gom theo buổi B01–B20; ma trận học viên × buổi lấy mẫu số là số câu của buổi; có nút "Mở bảng công bố điểm"; trang này không công bố điểm.
  - *Hiện trạng 30/12:* Đã có phần `course_test` (`712`) — `712` @ `e4977fc97`: `backend/services/course_lesson_report.py`, `instructor-lesson-reports.tsx`; phần tiêu chí của bài Writing/Speaking đã **hoãn**.
- **FR-130:** (**hoãn**) Khối 5: máy đề xuất câu (câu sai nhiều nhất trong nhóm có tỉ lệ sai cao nhất, ưu tiên câu có từ 40% người sai chọn cùng một phương án); giáo viên bỏ chọn hoặc thêm; "Lưu vào buổi N" lưu danh sách câu vào buổi học. Bản "Chữa trên lớp" không hiện tên học viên.
  - *Hiện trạng 30/12:* **Hoãn** theo quyết định duyệt 30/12/2026 (`approval-decision.md`). Chưa có `class_lessons.review_items` (`"xin số"`, không tự lấy `444`).
- **FR-131:** Bảng công bố điểm (chỉ với bài chế độ "giáo viên công bố"): khối "Theo buổi" trên bảng; có dòng được chọn thì nút "Công bố cho cả lớp" tắt, chỉ còn "Công bố cho N bạn đã chọn" và "Bỏ chọn"; mọi lệnh công bố qua hộp hỏi lại nêu số người, tên, mức hiển thị, học viên thấy gì, kèm "Xem như học viên thấy"; chỉ nâng mức, không hạ, không thu hồi; hẹn giờ huỷ được tới trước giờ. Không band; người không làm ghi "vắng". Không có điều khiển nộp trễ, làm bù, làm lại.
  - *Hiện trạng 30/12:* Còn thiếu phần giao diện (T030). Máy chủ và migration đã có ở `752` @ `b678074d8` (`backend/services/course_result_release.py`, `473/522/523/524`); `752` không có tệp giao diện quản trị nào cho bảng công bố, và `specs/0082-course-test-result-release/spec.md` trả phần giao diện về đây (G09-T30).

## Success criteria

- Sau khi `712` và `752` vào `staging`, mọi dẫn chiếu nhánh được đối chiếu lại trên `staging`.
- Phần còn thiếu (T026 và các delta được duyệt) có bằng chứng kiểm thử và nghiệm thu trực tiếp trên `staging`.

## Acceptance scenarios

Giữ nguyên đánh số gốc (10–14):

10. Given bài giao Course 1 có bài nộp, When mở "Kết quả một bài giao", Then thấy 5 khối, một bộ 5 trạng thái, khối 3 liệt kê đủ mọi nhóm ngữ pháp của bank (không cắt 15), không có chữ "trục"; mở một nhóm thấy câu sai nhiều nhất và phương án sai phổ biến kèm lời giải thích.
11. Given bài giao chưa ai nộp, When mở trang kết quả, Then chỉ có khối 1, không vẽ điểm.
12. Given giáo viên A, When giao bài bằng thành phần giao bài cho "Chọn tay" 2 học viên lớp 1 rồi mở lại giao cùng bài, Then lần một tạo đúng 2 mục; lần hai báo ngày giao và hạn cũ với ba lựa chọn (mặc định "để nguyên bài cũ", "dời hạn bài cũ", và "giao lại thành bài mới" chỉ hiện khi máy chủ báo `can_regive`).
13. Given giáo viên A, When mở URL trang lớp hoặc kết quả bài giao của lớp 2, Then về trang cha kèm một dòng giải thích; gọi thẳng API → 404; tìm nhanh không ra học viên lớp 2. When admin đổi giáo viên của lớp 1 từ A sang B ở trang Lớp, Then trang lớp ghi B là giáo viên (đúng một người), A mất quyền với lớp 1 ở lần mở kế tiếp, B thấy lớp 1; trang lớp không có nút thêm giáo viên thứ hai.
14. Given đề giữa kỳ chế độ "giáo viên công bố" đã có bài nộp (sau GOI-11 E), When giáo viên chọn 1 học viên và công bố mức điểm, Then nút "cả lớp" tắt khi có dòng chọn; học viên đó thấy điểm, học viên khác chưa thấy; không có nút thu hồi.

Hiện trạng và chỗ chạy:

- Kịch bản 10, 11: chạy trên staging sau khi `712` và delta T027/T028 vào staging.
- Kịch bản 12 (`AssignDrawer` + chống trùng): nghiệm thu cho T026.
- Kịch bản 13 (phạm vi giáo viên): đã có nền `staff_scope.py` (`441`); kiểm lại trên route `AssignDrawer` và kết quả sau merge `712`.
- Kịch bản 14 (công bố điểm): máy chủ kiểm ở `COURSETESTRELEASE-0082` (`752`); phần màn hình kiểm ở đây (T030).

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
