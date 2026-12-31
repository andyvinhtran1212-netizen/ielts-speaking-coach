---
id: TEACHERKIT-0111
title: Kho học liệu cho giáo viên — tệp riêng tư, quyền xem riêng, trang đăng và sổ tải
status: approved
risk: high
owner: product
---

# Feature specification

Mục 1441 (migration 546), 1442 (máy chủ), 1443 (giao diện). Nguồn: Andy 31/12/2026, "em cứ làm demo trước đi và sẵn sàng hạ tầng nhé" và "demo nội dung thôi, còn nội dung cụ thể về slide... anh sẽ đưa sau khi ready". Andy duyệt spec này 31/12/2026: "duyệt spec 0111 (kho học liệu cho giáo viên): viết mã trên nhánh, mặc định tắt, mở PR sau bản 6/1; chưa chạy migration, chưa tạo kho tệp, chưa bật ở đâu". Migration, bucket và cờ ở mỗi môi trường còn cần dòng riêng.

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
- **FR-002:** (quyền xem) Người xem phải có ít nhất một dòng quyền chưa thu hồi, chưa hết hạn, và tài khoản không bị khoá (`suspended_at`), không đang chờ xoá. Tài khoản **chưa kích hoạt vẫn xem được** nếu có dòng quyền: hai đường người xem khai trong `ACTIVATION_EXEMPT_ROUTES` và tự kiểm các điều kiện trên. Cấp quyền không bật `users.is_active`, vì việc đó mở luôn phần học viên. Admin xem được không cần dòng quyền. Vai `instructor` tự nó **không** cho quyền xem, và quyền xem không cho bất cứ quyền instructor nào.
- **FR-003:** (đóng khi lỗi) Không đọc được dòng quyền, trạng thái khoá hay trạng thái chờ xoá thì trả 503, không cho xem.
- **FR-004:** (nguồn quyền) Mỗi dòng quyền ghi nguồn `manual` hoặc `rental`. Một người có thể có cả hai; thu hồi hay hết hạn một nguồn không ảnh hưởng nguồn kia. Bản này chỉ admin ghi `manual`; `rental` để dành cho gói thuê web.
- **FR-005:** (tệp riêng tư) Tệp nằm trong bucket riêng `teacher-resources`. Trình duyệt với vai `anon` hoặc `authenticated` không đọc, liệt kê hay ghi được, kể cả khi có policy rộng khác.
- **FR-006:** (đường mở tệp) Sau khi kiểm quyền và trạng thái đăng, máy chủ cấp một URL ký có hạn 60 giây. Hạn này là hạn của token, **không phải lời hứa đường mở chết sau 60 giây**: CDN của Supabase có thể tiếp tục trả bản đã cache của đúng URL đó. Tệp được tải lên với thời hạn cache ngắn nhất. Trước khi bật cờ ở prod phải đo trên staging theo `rollout.md`; đo trượt thì chuyển sang máy chủ chuyển byte theo dòng chảy, không đọc cả tệp vào bộ nhớ. API không trả đường dẫn trong bucket, và log không chứa URL ký. Chỉ PDF có chế độ xem trên trình duyệt; PPTX luôn là tải về. Trang mở tab ngay lúc bấm rồi mới gắn URL, vì Safari chặn tab mở sau khi chờ máy chủ.
- **FR-007:** (sổ tải) Thứ tự: ký URL, ghi sổ, rồi mới trả URL. Ký lỗi thì 503 và không có dòng sổ. Ghi sổ lỗi thì 503 và bỏ URL. Một dòng gồm người, gói, loại tệp, tên tệp, mã băm, kiểu mở, lúc nào. Sổ ghi lần **cấp đường mở**, không khẳng định tệp đã tải xong; giao diện dùng đúng nghĩa này.
- **FR-008:** (nhận tệp) Máy chủ kiểm nội dung thật, không tin đuôi tệp hay MIME trình duyệt gửi: PDF có chữ ký PDF; PPTX là gói Office có `ppt/presentation.xml`, không có `vbaProject.bin`. Kiểm PPTX chỉ đọc danh sách mục trong gói, có trần số mục, không giải nén. PDF tối đa 20 MiB, PPTX tối đa 50 MiB, tệp rỗng bị từ chối. Vượt mức bị dừng khi đang đọc, không đọc hết vào bộ nhớ trước.
- **FR-009:** (thay tệp) Tệp mới luôn lên một object mới. Một hàm SQL khoá dòng của gói, ghi object mới và **trả về object nó vừa thay**; ai nhận object nào chỉ xoá đúng object đó. Ghi hỏng thì gói vẫn dùng tệp cũ và object vừa tải lên được xoá; không rõ đã ghi hay chưa (mất phản hồi) thì đọc lại rồi mới quyết, đọc lại cũng hỏng thì để nguyên và ghi log. Dọn hỏng thì ghi log, không làm hỏng lần thay.
- **FR-010:** (khuôn gói) Gói đăng được khi có đủ bốn tệp, tên, kỹ năng, band mục tiêu, số phút, mô tả và nguồn nội dung. Máy chủ kiểm lại lúc đăng và trả danh sách mục còn thiếu. Gói đã đăng không sửa về trạng thái thiếu mục bắt buộc.
- **FR-011:** (nguồn nội dung) Nguồn là một trong `self_written`, `permitted`, `page_reference`. `permitted` và `page_reference` bắt buộc có ghi chú nguồn. Người xem thấy nguồn; ghi chú nội bộ của admin thì không.
- **FR-012:** (gỡ gói) Gỡ đăng thì gói biến khỏi danh sách và không cấp URL mới. URL đã cấp trước đó theo giới hạn nêu ở FR-006; giao diện admin không hứa đường cũ đóng ngay.
- **FR-013:** (tự nhận loại tệp) Trang admin nhận loại theo tên tệp: `.pptx` là slide; PDF bắt đầu bằng `slide`, `phieu`, `giao-vien`. Không nhận ra thì admin chọn tay. Mỗi tệp lên riêng, tệp hỏng không làm mất tệp đã lên.
- **FR-014:** (cấp quyền) Admin cấp theo email của tài khoản đã có, tìm không phân biệt hoa thường, kèm hạn tuỳ chọn; email không có tài khoản thì báo rõ, không tạo tài khoản. Đường này luôn ghi nguồn `manual` và từ chối trường nguồn do trình duyệt gửi. Cấp lại sau khi thu hồi dùng lại đúng dòng cũ.
- **FR-015:** (sổ admin) Tạo, sửa, thay tệp, đăng, gỡ, cấp và thu hồi quyền đều ghi `governance_audit`. Ghi sổ hỏng thì phản hồi nói rõ `audit_logged: false`.
- **FR-016:** (dữ liệu tài khoản) Mọi cột trỏ tới `users` nằm trong kiểm kê dữ liệu tài khoản. Xoá tài khoản thì xoá dòng quyền và sổ mở tệp của người đó; cột người tạo gói, người tải tệp, người cấp và người thu hồi quyền thì để trống, gói và quyền của người khác giữ nguyên. Khoá ngoại không được chặn việc xoá. Khi chưa áp migration, gói tải dữ liệu và xoá tài khoản vẫn chạy như trước.

## Acceptance scenarios

### Người có quyền tải slide

- **Given** cờ bật, gói đã đăng, tài khoản có quyền còn hạn
- **When** bấm tải slide
- **Then** nhận tệp, và sổ có đúng một dòng mới ghi người, tệp và mã băm

### Tài khoản chưa kích hoạt nhưng có quyền xem

- **Given** tài khoản tự đăng ký, chưa nhập mã, có dòng quyền còn hạn
- **When** mở kho và mở một tệp
- **Then** xem được kho; các phần học viên khác vẫn trả "chưa kích hoạt" như trước

### Tài khoản bị khoá

- **Given** tài khoản có dòng quyền còn hạn nhưng đang bị khoá hoặc chờ xoá
- **When** mở kho hoặc mở tệp
- **Then** nhận 403, không có URL, không có dòng sổ

### Instructor không có quyền xem kho

- **Given** tài khoản vai `instructor`, không có dòng quyền
- **When** gọi thẳng API danh sách hoặc mở tệp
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

- Hai admin thay cùng loại tệp cùng lúc: bản ghi sau thắng; cuối cùng còn đúng một object, và là object đang dùng.
- Admin thay tệp khi có người đang xem PDF cũ: người xem có thể bị đứt và phải mở lại. Đo với PDF 20 MiB trên mạng chậm và Safari iPhone; nếu bị đứt cả khi không ai thay tệp thì tăng hạn URL cho kiểu xem.
- Thu hồi quyền trùng lúc cấp URL: URL vừa cấp vẫn dùng được, theo giới hạn ở FR-006.
- PDF mang đuôi `.pptx`, zip thường đổi tên thành `.pptx`, PPTX có macro: từ chối, nói lý do.
- Tên tệp có dấu tiếng Việt: giữ để hiện và làm tên tải về; đường dẫn trong bucket không dùng tên này.
- Ai có tệp trong tay vẫn chia sẻ lại được. Sổ chỉ giúp truy lại người đã mở, không ngăn được việc này.

## Success criteria

- Andy đăng được một gói từ bốn tệp có sẵn mà không cần đội kỹ thuật.
- 0 lần tài khoản không có quyền nhận được URL trong bộ kiểm thử, gồm cả vai instructor và quyền hết hạn.

## Open questions

- Hành vi cache của URL ký chưa đo trên dự án của mình (FR-006). Kết quả đo quyết định giữ URL ký hay chuyển byte.
- Andy tự gõ từng dòng cho: áp migration (gồm tạo bucket) ở staging, bật cờ staging, rồi hai việc đó trên prod.
