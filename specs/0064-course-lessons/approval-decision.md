# Approved intent decision — COURSELESSON-0064

**State: APPROVED by the owner's direct reply.** Andy approved this spec in full, as proposed in PR #2468. He typed the approval himself in the project on 2026-11-26 at 02:03:25 UTC (09:03 Vietnam time). His message reads:

> duyệt toàn bộ spec 0064 và 0065

The coordinator relayed it to this thread, with the message copied verbatim by the server.

Approved text: `specs/0064-course-lessons/spec.md` at PR #2468 head `8fdac6a6`, sha256 `898f98fd9c7e119d2ed7091f4faaf6345a80f784b6e73ea07ccfdebdf705165c` (taken before this commit, which changes only the two status lines).

Open questions: Andy accepted Q1–Q6 at the spec's recommendations on 2026-11-23. Writing those answers into the spec is done separately in #2617, which is stacked on this PR. That commit must not change the intent approved here; if it does, it needs its own approval.

Scope of the approval:
- It allows the task PRs of this spec (G07-T18, T19, T28, T29) to be written and opened into `staging`, as `high`-risk PRs that cite `Spec: COURSELESSON-0064`.
- It does not authorize applying a migration, writing to a database, turning on a flag, changing env vars, changing the production CSP, or merging. Each of those still needs Andy's own approval at the time.

## Clarification approved

The approved text describes a `lesson_code` with odd characters in the URL as "so khớp chính xác, không phân biệt hoa thường thì không trả, và 404". That wording can be read as case-insensitive. #2617 states the edge case as case-sensitive. Because the two readings differ, Andy was asked to confirm. He typed this in the project on 2026-11-26 at 02:25:50 UTC (09:25 Vietnam time):

> duyệt làm rõ lesson_code phân biệt hoa thường #2617

The thread that took over the team process relayed the message and recorded it on #2617 (comment 7180801216).

The canonical rule, as `spec.md` now reads:

> `lesson_code` có ký tự lạ trong URL: so khớp chính xác và phân biệt hoa thường (CHECK `^[A-Z0-9][A-Z0-9-]{0,15}$`). Mã viết thường hoặc có ký tự ngoài mẫu trả 404, không tự đổi sang chữ hoa.

This approval covers only that clarification. It does not authorize merging #2617; that still needs Andy's own "merge #2617".

## D-022 Amendment approved (03/12/2026)

Ngày 03/12/2026, Andy duyệt **`D-022`** (thay quyết định 23/11 ẩn nút `"Bắt đầu luyện"`, nối tiếp `D-019` việc 2; ghi tại `02-DECISIONS.md` mục `D-022` và `03-BACKLOG.md` mục 8):

> **Bài giảng có chỗ luyện (phương án B):** bài có bộ câu mở được (đã xuất bản, không phải loại bài giao) hiện khối "Luyện tập · N câu" với "Bắt đầu luyện" mở trình quiz có sẵn, có đường "Về bài giảng", điểm lần gần nhất và "Luyện lại"; bài **không có video** thì luyện xong được ghi "Đã học"; Hôm nay hiện "N câu luyện" theo cùng điều kiện. Không migration, không gọi AI.

Phạm vi sửa spec `0064`:
- Mở khối `"Luyện tập · N câu"` (`FR-040`, Non-goals, Open questions #2, `tasks.md`) khi bộ câu đã xuất bản và không phải loại `course`; giữ `practice = null` (ẩn khối) ở các trường hợp khác.
- Mở trình quiz có sẵn từ bài giảng kèm nút nội bộ `"Về bài giảng"`, ghi `"Đã học"` khi hoàn thành một lượt luyện cho bài không có video, cập nhật đếm `"N câu luyện"` ở Hôm nay, và giữ việc kiểm quyền khoá bên trong quiz (phương án C) ngoài phạm vi đợt này.

## D-1936 & D-1937 Amendments approved (31/12/2026)

Ngày 31/12/2026 lúc 15:40 VN, anh Andy gõ trực tiếp hai dòng duyệt sửa spec `0064` (ghi tại `02-DECISIONS.md` mục `D-1936` và `D-1937`, cho lô `1448`, `1449`, `1450`):

> duyệt sửa spec 0064 FR-048: trang Khoá học của admin có thêm xem trước bài, xuất bản nhiều bài một lần và bảng kiểm trước khi mở bán; khoá online chưa có bài nào được xuất bản thì chưa mở đăng ký được

> duyệt sửa spec 0064 FR-047: ngoài script, admin nạp được bài học của khoá bằng tệp nén trên trang Khoá học, luôn xem trước rồi mới ghi, bài mới vẫn là bản nháp; nạp lên web thật vẫn cần anh duyệt từng lô

Phạm vi sửa spec `0064`:
- **`FR-048` (`D-1936`):** bổ sung xem trước bài (kể cả bản nháp, `private_host` không lộ đường dẫn), xuất bản nhiều bài một lần (một giao dịch, mỗi bài thật sự đổi ghi một dòng `governance_audit`), bảng kiểm trước khi mở bán (`sell-check`), và chặn mở đăng ký khoá online chưa có bài xuất bản (`409 course_has_no_lessons`).
- **`FR-047` (`D-1937`) & `ui-states.md`:** bổ sung nạp bài học bằng tệp nén `.zip` trên trang Khoá học (luôn xem trước rồi mới ghi kèm mã kế hoạch, bài mới luôn là bản nháp, không đổi cờ bài cũ, không xoá bài thiếu); bỏ câu chỉ nạp bằng script ở `ui-states.md`.
- Giữ nguyên giới hạn: nạp bài thật lên web thật vẫn cần anh Andy duyệt từng lô. Không uỷ quyền migration, ghi DB thật, bật cờ, hay đổi biến môi trường.
