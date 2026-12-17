---
id: WRITINGSELF-0106
title: Học viên có mã Writing tự chọn đề trong Kho đề, tự nộp bài để AI chấm, tối đa 3 bài mỗi ngày
status: approved
risk: high
owner: product
---

# Spec · Writing tự luyện (`D-020`) `[ĐÃ DUYỆT · Andy 03/12/2026]`

[Quyết định `D-020`](../02-DECISIONS.md) · [Backlog mục 7](../03-BACKLOG.md) · [Phiếu brainstorm](2026-12-03-hanh-trinh-hoc-dot-2-3.md) · Tờ mẫu: [thiet-ke/HanhTrinhHocBuocTiep.dc.html](thiet-ke/HanhTrinhHocBuocTiep.dc.html) điểm 2.5 phương án A

> Viết ở kho tiến độ vì phiên brainstorm không sửa repo ứng dụng. Andy đã duyệt 03/12; việc đầu tiên của đội là chép nguyên văn vào `specs/<số>-writing-self-practice/spec.md` theo `specs/_templates/`, rồi mới viết `plan.md` và mã. Rủi ro `high` (gọi AI trả phí) nên PR thuộc lớp `high-risk`, Andy duyệt riêng (`D-013`, `D-015`). Đối chiếu mã ở `staging@6edf49cd`; đường dẫn tính từ gốc repo ứng dụng.

## Problem

Học viên chỉ viết được Writing khi giáo viên giao bài. Người có mã quyền Writing muốn luyện thêm thì không có lối nào: Kho đề chỉ để đọc và đang tắt, nút viết lại trên phiếu kết quả đang ẩn vì không có đích. Đồng thời hệ thống chưa có giới hạn số bài Writing mỗi ngày, nên chưa thể mở tự nộp mà không lo chi phí AI.

**Đối chiếu mã.**
- Đã có:
  - Kho đề `GET /api/writing/prompt-bank` (`backend/routers/writing_student.py:243`), tắt bằng `WRITING_PROMPT_BANK_ENABLED` (`backend/config.py:237`); đã loại đề `exam_only` và đề không còn `is_active`.
  - Đường nộp theo bài giao `POST /api/writing/my-assignments/{id}/submit` (`writing_student.py:1892`) cùng nháp, đồng hồ, chống nộp trùng theo `request_id`.
  - Tạo bài và xếp hàng chấm: `create_essay_row_only`, `schedule_grading_job`; giữ lượt `reserve_writing_credit` (`backend/services/essay_service.py:622`).
  - Kiểm quyền Writing `require_writing_permission` (`writing_student.py:199`): tài khoản hoạt động **và** (mã có quyền Writing **hoặc** có bài Writing được giao).
  - Cách tính ngày theo giờ Việt Nam ở `backend/services/trial_service.py` (`Asia/Saigon`).
- Chưa có:
  - Đường nộp không cần giáo viên giao bài.
  - Giới hạn số bài Writing mỗi ngày.
  - Đích cho nút viết lại trên phiếu (`WRITING_RETRY_HREF = null`).

## Scope

- Người đủ điều kiện mở một đề trong Kho đề và viết, nộp, nhận kết quả AI chấm mà không cần bài giao.
- Nút "Viết đề này" ở Kho đề; nút "Viết lại bài này" trên phiếu kết quả Writing.
- Giới hạn 3 bài tự luyện mỗi ngày cho mỗi học viên, có thông báo rõ khi hết.
- Một cờ bật tắt riêng cho tự luyện, tách khỏi cờ Kho đề.

## Non-goals

- Không mở cho người chỉ có quyền khoá, người chưa có hồ sơ học viên, người dùng thử (đủ `G08-T25`, để sau cùng nợ A3).
- Không làm tính năng "viết lại sau khi chấm" có so sánh hai bản (tờ `VietLaiSauCham`, chưa lên lịch). "Viết lại bài này" ở đây chỉ mở lại cùng đề để viết một bài mới.
- Không đổi cách chấm, mô hình chấm, thang band, luồng yêu cầu chấm lại.
- Không đưa bài tự luyện vào hàng duyệt của giáo viên hay báo cáo lớp.
- Không đổi luồng bài giao hiện có.
- Không bán thêm lượt lẻ.

## Users and journeys

- Học viên có mã Writing mở Writing, sang thẻ Kho đề, chọn một đề Task 2, bấm "Viết đề này", viết trong trình soạn quen thuộc, nộp, rồi đọc phiếu kết quả.
- Học viên đọc phiếu kết quả, bấm "Viết lại bài này" để viết một bài mới cho cùng đề.
- Học viên đã nộp 3 bài trong ngày thấy thông báo hết lượt hôm nay và giờ mở lại; không nộp được bài thứ 4.
- Admin xem danh sách bài Writing phân biệt được bài tự luyện với bài giao.

## Requirements

- **FR-001:** (ai được dùng) Chỉ tài khoản đang hoạt động, có hồ sơ học viên chưa lưu trữ, và có mã truy cập mang quyền Writing. Có bài Writing được giao mà mã không mang quyền Writing thì **chưa** đủ (hẹp hơn kiểm quyền hiện tại; Andy chốt 03/12).
- **FR-002:** (cờ) Khi cờ tự luyện tắt, mọi lối vào ẩn và máy chủ từ chối tạo hoặc nộp bài tự luyện. Mặc định tắt ở mọi môi trường.
- **FR-003:** (đề hợp lệ) Chỉ viết được đề đang có trong Kho đề: `is_active`, không `exam_only`, và qua bộ lọc dữ liệu thử. Máy chủ kiểm lại lúc mở bài và lúc nộp.
- **FR-004:** (lối vào Kho đề) Mỗi đề trong Kho đề có nút "Viết đề này" với người đủ điều kiện. Người không đủ điều kiện vẫn đọc được đề, không thấy nút.
- **FR-005:** (trình soạn) Bài tự luyện dùng cùng trình soạn, lưu nháp và đếm chữ như bài giao; đồng hồ đếm lên, không tự nộp khi hết giờ; không có hạn nộp. Hình biểu đồ Task 1 hiện như bài giao.
- **FR-006:** (nộp) Nộp tạo một bài viết gắn với học viên, chụp lại đề, hình và đáp án Task 1 đã duyệt như bài giao, rồi xếp hàng chấm ở hạng `standard`, chế độ AI chấm trả ngay. Không tạo việc duyệt cho giáo viên.
- **FR-007:** (giới hạn ngày) Mỗi học viên được nhận chấm tối đa **3** bài tự luyện trong một ngày theo giờ Việt Nam. Bài thứ 4 bị từ chối trước khi tạo việc chấm, mã lỗi riêng, không gọi AI. Áp dụng cho mọi tài khoản, kể cả admin và giáo viên thử nghiệm. Con số đổi được bằng cấu hình mà không sửa mã.
- **FR-008:** (đếm đúng khi nộp cùng lúc) Hai lần nộp cùng lúc khi còn một suất thì đúng một bài được nhận. Nộp lại cùng `request_id` trả lại biên nhận cũ, không tính thêm suất.
- **FR-009:** (bài lỗi không tính) Bài bị hệ thống chấm lỗi hẳn (hết lượt thử) không tính vào giới hạn ngày. Bài chấm xong, kể cả bị gắn cờ, vẫn tính.
- **FR-010:** (lượt AI) Khi đo lượt bật, bài tự luyện đi qua cùng hàm giữ lượt như bài giao và theo đúng thứ tự tính của kế hoạch lượt hiện hành; bị từ chối lượt thì không để lại bài mồ côi. Giới hạn ngày áp dụng cho mọi nguồn lượt, kể cả mã cũ được miễn phí.
- **FR-011:** (hiện suất còn lại) Kho đề và hộp nộp ghi "Hôm nay còn N/3 bài tự luyện". Hết suất thì nút "Viết đề này" và nút nộp bị khoá kèm dòng "Bạn đã nộp đủ 3 bài hôm nay. Mở lại lúc 00:00."
- **FR-012:** (viết lại) Phiếu kết quả Writing hiện "Viết lại bài này" khi đề của bài còn hợp lệ theo FR-003 và người xem đủ điều kiện FR-001. Bấm vào mở một bài tự luyện mới cho cùng đề; bài cũ giữ nguyên. Không đủ điều kiện thì nút ẩn như hiện tại.
- **FR-013:** (nơi xem lại) Bài tự luyện nằm trong "Bài đã viết" của học viên với nhãn "Tự luyện", mở ra đúng phiếu kết quả dùng chung.
- **FR-014:** (không lẫn vào lớp) Bài tự luyện không xuất hiện trong danh sách bài giao của học viên, hàng duyệt giáo viên, báo cáo lớp, số liệu hoàn thành bài giao.
- **FR-015:** (admin) Danh sách bài Writing của admin lọc và gắn nhãn được bài tự luyện.
- **FR-016:** (bài dở dang) Mỗi học viên có tối đa một bài tự luyện đang viết dở cho một đề; bấm "Viết đề này" lần nữa mở lại bài dở đó. Bài dở chưa nộp không tính vào giới hạn ngày.

## Acceptance scenarios

### Nộp bài tự luyện

- **Given** học viên có mã Writing, cờ bật, hôm nay chưa nộp bài tự luyện nào
- **When** chọn một đề trong Kho đề, viết và nộp
- **Then** bài được nhận, có phiếu kết quả AI chấm, Kho đề ghi "Hôm nay còn 2/3"

### Bài thứ tư

- **Given** học viên đã có 3 bài tự luyện được nhận trong ngày
- **When** nộp bài thứ 4, kể cả gọi thẳng API
- **Then** bị từ chối với mã lỗi giới hạn ngày, không có việc chấm mới, không có lời gọi tới nhà cung cấp AI

### Hai bài cùng lúc

- **Given** học viên còn đúng một suất
- **When** hai bài nộp đồng thời
- **Then** một bài được nhận, một bài bị từ chối vì giới hạn ngày

### Không đủ điều kiện

- **Given** học viên chỉ có bài Writing được giao, mã không mang quyền Writing
- **When** mở Kho đề hoặc gọi API tự luyện
- **Then** đọc được đề, không có nút "Viết đề này", API trả 403

### Viết lại

- **Given** phiếu kết quả của một bài có đề còn trong Kho đề
- **When** bấm "Viết lại bài này"
- **Then** mở trình soạn với đúng đề đó; bài cũ và phiếu cũ không đổi

### Cờ tắt

- **Given** cờ tự luyện tắt
- **When** bất kỳ ai mở Writing
- **Then** giao diện và API giống hệt trước khi có tính năng

## Edge cases

- Đề bị gỡ khỏi Kho đề hoặc chuyển `exam_only` khi học viên đang viết dở: không nộp được, báo rõ, bản nháp vẫn đọc và chép ra được.
- Qua nửa đêm khi đang viết: suất tính theo lúc nộp.
- Chấm lỗi rồi hệ thống tự chấm lại thành công: tính một bài.
- Hồ sơ học viên bị lưu trữ hoặc tài khoản bị khoá giữa chừng: chặn như bài giao.
- Mã Writing hết hạn sau khi bài đã nộp: vẫn xem được phiếu, không nộp bài mới.
- Yêu cầu chấm lại một bài tự luyện: theo luồng chấm lại hiện có, không tính vào giới hạn ngày.

## Success criteria

- Kiểm tự động (bộ chấm giả, không gọi AI trả phí): đủ các kịch bản trên, gồm đếm 0 lời gọi nhà cung cấp ở bài thứ 4.
- Trên staging: một tài khoản thử nộp được 3 bài, bài thứ 4 bị chặn, phiếu kết quả có "Viết lại bài này" mở đúng đề.
- Bật cờ không làm đổi bất kỳ kiểm thử nào của luồng bài giao.

## Dependencies

- `D-019` việc 5: nhãn "Viết lại bài này" thống nhất trước.
- Kho đề phải bật (`WRITING_PROMPT_BANK_ENABLED`) ở môi trường muốn dùng.
- Phiếu kết quả dùng chung của spec `0065` (FR-050 "Làm lại").
- Nếu cần cột hoặc bảng mới để đánh dấu bài tự luyện và đếm suất: migration theo quy trình staging trước, ghi vào [04-DB-AND-FLAGS.md](../04-DB-AND-FLAGS.md).

## Decisions already made

- `D-020` (03/12): phương án A; người có mã Writing và có hồ sơ học viên; giới hạn 3 bài mỗi ngày; cần spec duyệt trước khi viết mã.
- `D-018`: hành trình học làm trước chuỗi bán khoá, nên chưa mở cho người mua khoá.
- Andy chốt 03/12 năm điểm còn để ngỏ của bản nháp:
  1. Người chỉ có bài Writing được giao, mã không mang quyền Writing: **không** được tự luyện (FR-001).
  2. Mã cũ khi đo lượt bật: vẫn miễn phí như bài giao; giới hạn 3 bài mỗi ngày là chốt chi phí (FR-010).
  3. Admin và giáo viên thử nghiệm cũng bị giới hạn 3 bài mỗi ngày; không có ngoại lệ (FR-007).
  4. Một cờ riêng cho tự luyện, tách khỏi `WRITING_PROMPT_BANK_ENABLED` (FR-002).
  5. Đồng hồ đếm lên, không tự nộp khi hết giờ (FR-005).

## Ghi chú cho `plan.md` (không ràng buộc)

- Hai hướng dựng, đội chọn và nêu lý do trong plan: (a) tạo một dòng bài giao loại "tự luyện" cho chính học viên để dùng lại trọn trình soạn, nháp, đồng hồ, nộp; cần một cột phân loại và phải loại dòng này khỏi mọi truy vấn lớp, kể cả `student_has_writing_assignment`; (b) đường nộp riêng không có bài giao như `G08-T25` mô tả; ít đụng dữ liệu lớp hơn nhưng phải dựng lại nháp và chống nộp trùng.
- Chú thích ở `_assignment_grading_tier` (`writing_student.py:1386`) ghi "Self-practice has no assignment": hướng (a) phải sửa giả định này.
- Phiên brainstorm chưa đọc hết các nơi đọc bảng `writing_assignments`; plan phải liệt kê đủ trước khi chọn hướng (a).
