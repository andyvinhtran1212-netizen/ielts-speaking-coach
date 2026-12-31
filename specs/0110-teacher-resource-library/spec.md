---
id: TEACHERKIT-0110
title: Kho học liệu cho giáo viên — tệp riêng tư, quyền xem riêng, trang đăng và sổ tải
status: draft
risk: high
owner: product
---

# Feature specification

Số spec 0110 và số migration là số tạm, chờ Bàn giao cấp. Nguồn: Andy 31/12/2026, "em cứ làm demo trước đi và sẵn sàng hạ tầng nhé" và "demo nội dung thôi, còn nội dung cụ thể về slide... anh sẽ đưa sau khi ready". Hai câu này duyệt hướng và việc chuẩn bị; chưa duyệt migration, bucket hay cờ ở môi trường nào.

## Problem

Andy muốn chia sẻ bộ tài liệu dạy (slide, phiếu, tờ giáo viên) cho giáo viên khác. Web chưa có chỗ chứa PDF hay PPTX riêng tư, chưa có quyền "được xem học liệu", và chưa biết ai đã tải gì. Vai `instructor` không dùng thay được, vì vai này còn tạo được mã học viên.

## Scope

- Một gói buổi dạy gồm thông tin gói và bốn tệp: slide PPTX, slide PDF, phiếu học viên PDF, tờ giáo viên PDF.
- Trang admin để thả tệp, điền thông tin, đăng, gỡ và cấp quyền xem.
- Trang xem cho người có quyền: danh sách, lọc, mở và tải tệp.
- Sổ ghi mỗi lần cấp đường mở hoặc tải tệp.
- Một cờ bật tắt, mặc định tắt.

## Non-goals

- Không bán gói, không tạo đơn, không đụng `course_products` hay `enrollment_orders`. Việc bán thuộc phương án thuê web.
- Không đổi vai `instructor`, mã truy cập hay quyền đọc bài học viên.
- Chưa làm "Tôi nên dạy gì?": cần đủ gói thật mới xếp được lộ trình.
- Chưa mở gói mẫu miễn phí cho người không có quyền.
- Không AI. Không tạo PDF từ PPTX trên máy chủ. Không đóng dấu tên lên tệp.
- Không đưa nội dung gói vào repo; test chỉ dùng tệp giả.

## Users and journeys

- Admin thả bốn tệp, điền thông tin, thấy còn thiếu gì, rồi đăng.
- Admin cấp quyền xem cho một tài khoản đã có, đặt hạn hoặc thu hồi.
- Giáo viên có quyền mở kho, lọc theo kỹ năng, xem PDF và tải tệp.
- Admin xem ai đã mở hoặc tải tệp nào, lúc nào.

## Requirements

- **FR-001:** (cờ) `TEACHER_RESOURCES_ENABLED` mặc định `false`. Khi tắt, mọi đường mới, kể cả của admin, trả 404 và không đọc bảng mới. Mã chạy được trên cơ sở dữ liệu chưa có migration.
- **FR-002:** (quyền xem) Người xem phải có tài khoản đang hoạt động và ít nhất một dòng quyền chưa thu hồi, chưa hết hạn. Admin xem được không cần dòng quyền. Vai `instructor` tự nó **không** cho quyền xem, và quyền xem không cho bất cứ quyền instructor nào.
- **FR-003:** (đóng khi lỗi) Không đọc được dòng quyền thì trả 503, không cho xem.
- **FR-004:** (nguồn quyền) Mỗi dòng quyền ghi nguồn `manual` hoặc `rental`. Một người có thể có cả hai; thu hồi hay hết hạn một nguồn không ảnh hưởng nguồn kia. Bản này chỉ admin ghi `manual`; `rental` để dành cho gói thuê web.
- **FR-005:** (tệp riêng tư) Tệp nằm trong bucket riêng `teacher-resources`. Trình duyệt với vai `anon` hoặc `authenticated` không đọc, liệt kê hay ghi được, kể cả khi có policy rộng khác.
- **FR-006:** (đường mở tệp) Sau khi kiểm quyền và trạng thái đăng, máy chủ cấp một URL ký dùng trong 60 giây. API không trả đường dẫn trong bucket. Chỉ PDF có chế độ xem trên trình duyệt; PPTX luôn là tải về.
- **FR-007:** (sổ tải) Ghi sổ xong mới trả URL. Ghi sổ lỗi thì trả 503 và không trả URL. Một dòng gồm người, gói, loại tệp, tên tệp, mã băm, kiểu mở, lúc nào. Sổ ghi lần **cấp đường mở**, không khẳng định tệp đã tải xong; giao diện dùng đúng nghĩa này.
- **FR-008:** (nhận tệp) Máy chủ kiểm nội dung thật, không tin đuôi tệp hay MIME trình duyệt gửi: PDF có chữ ký PDF; PPTX là gói Office có `ppt/presentation.xml`, không có macro. PDF tối đa 20 MB, PPTX tối đa 50 MB, tệp rỗng bị từ chối. Vượt mức bị dừng khi đang đọc, không đọc hết vào bộ nhớ trước.
- **FR-009:** (thay tệp) Thay tệp là đổi sang một object mới bằng một lệnh ghi; nếu bước nào hỏng thì gói vẫn dùng tệp cũ. Object cũ được dọn sau; dọn hỏng thì ghi log, không làm hỏng lần thay.
- **FR-010:** (khuôn gói) Gói đăng được khi có đủ bốn tệp, tên, kỹ năng, band mục tiêu, số phút, mô tả và nguồn nội dung. Máy chủ kiểm lại lúc đăng và trả danh sách mục còn thiếu. Gói đã đăng không sửa về trạng thái thiếu mục bắt buộc.
- **FR-011:** (nguồn nội dung) Nguồn là một trong `self_written`, `permitted`, `page_reference`. `permitted` và `page_reference` bắt buộc có ghi chú nguồn. Người xem thấy nguồn; ghi chú nội bộ của admin thì không.
- **FR-012:** (gỡ gói) Gỡ đăng thì gói biến khỏi danh sách và không cấp URL mới; URL đã cấp hết hiệu lực trong tối đa 60 giây.
- **FR-013:** (tự nhận loại tệp) Trang admin nhận loại theo tên tệp: `.pptx` là slide; PDF bắt đầu bằng `slide`, `phieu`, `giao-vien`. Không nhận ra thì admin chọn tay. Mỗi tệp lên riêng, tệp hỏng không làm mất tệp đã lên.
- **FR-014:** (cấp quyền) Admin cấp theo email của tài khoản đã có, kèm hạn tuỳ chọn; email không có tài khoản thì báo rõ, không tạo tài khoản. Cấp lại sau khi thu hồi dùng lại đúng dòng cũ.
- **FR-015:** (sổ admin) Tạo, sửa, thay tệp, đăng, gỡ, cấp và thu hồi quyền đều ghi `governance_audit`. Ghi sổ hỏng thì phản hồi nói rõ `audit_logged: false`.
- **FR-016:** (dữ liệu tài khoản) Hai bảng có mã người dùng nằm trong kiểm kê dữ liệu tài khoản; xoá tài khoản thì xoá dòng quyền và sổ mở tệp của người đó.

## Acceptance scenarios

### Người có quyền tải slide

- **Given** cờ bật, gói đã đăng, tài khoản có quyền còn hạn
- **When** bấm tải slide
- **Then** nhận tệp, và sổ có đúng một dòng mới ghi người, tệp và mã băm

### Instructor không có quyền xem kho

- **Given** tài khoản vai `instructor`, không có dòng quyền
- **When** gọi thẳng API danh sách, chi tiết hoặc mở tệp
- **Then** nhận 403, không có URL, không có dòng sổ

### Quyền hết hạn khi trang đang mở

- **Given** trang đã tải, quyền vừa hết hạn
- **When** bấm mở tệp
- **Then** nhận 403 và trang nói quyền xem đã hết

### Đăng gói thiếu tệp

- **Given** gói chưa có tờ giáo viên
- **When** admin gọi đăng, kể cả thẳng API
- **Then** bị từ chối, phản hồi nêu "tờ giáo viên", gói vẫn là nháp

### Thay tệp hỏng giữa chừng

- **Given** gói đã đăng
- **When** tệp mới lên bucket xong nhưng ghi cơ sở dữ liệu lỗi
- **Then** người xem vẫn mở được tệp cũ

## Edge cases

- Hai admin thay cùng loại tệp cùng lúc: bản ghi sau thắng; bản kia không trỏ tới object đã xoá.
- Thu hồi quyền trùng lúc cấp URL: URL có thể còn sống tối đa 60 giây.
- PDF mang đuôi `.pptx`, zip thường đổi tên thành `.pptx`, PPTX có macro: từ chối, nói lý do.
- Tên tệp có dấu tiếng Việt: giữ để hiện và làm tên tải về; đường dẫn trong bucket không dùng tên này.
- Ai có tệp trong tay vẫn chia sẻ lại được. Sổ chỉ giúp truy lại người đã mở, không ngăn được việc này.

## Success criteria

- Andy đăng được một gói từ bốn tệp có sẵn mà không cần đội kỹ thuật.
- 0 lần tài khoản không có quyền nhận được URL trong bộ kiểm thử, gồm cả vai instructor và quyền hết hạn.

## Open questions

- Phản biện và Bàn giao soát số giới hạn (60 giây, 20 MB, 50 MB); đổi được bằng hằng số trong mã và trần bucket.
- Andy tự gõ từng dòng cho: áp migration (gồm tạo bucket) ở staging, bật cờ staging, rồi hai việc đó trên prod.
