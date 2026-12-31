# UI state matrix

| Surface | Loading | Empty | Success | Error/retry | Permission | Responsive/theme/a11y |
| --- | --- | --- | --- | --- | --- | --- |
| Kho (người xem) | Khung chờ, không nháy danh sách rỗng | "Chưa có gói nào được đăng" | Danh sách, lọc kỹ năng | Báo lỗi và nút Thử lại, không hiện như kho rỗng | 403: nói tài khoản chưa có quyền xem kho; 404: "Kho chưa mở" | 390 và 1280 px, sáng và tối, dùng được bằng bàn phím |
| Một gói trong danh sách | Khung chờ | Không áp dụng: gói đã đăng luôn đủ tệp | Thông tin, nút xem PDF và tải | Nút mở tệp báo lỗi tại chỗ, bấm lại được | Quyền hết giữa chừng: ẩn nút, nói lý do | Như trên |
| Đăng gói (admin) | Tiến độ từng tệp | Khuôn hiện các mục còn thiếu | Từng mục chuyển "Đủ", nút Đăng mở | Lỗi nằm cạnh đúng tệp, tệp khác giữ nguyên | Chỉ admin | Ô thả tệp có nút chọn tệp thay thế |
| Quyền xem và sổ (admin) | Khung chờ | "Chưa cấp cho ai" / "Chưa có lượt mở" | Bảng có hạn, nguồn, trạng thái | Báo lỗi, không hiện như rỗng | Chỉ admin | Bảng cuộn trong khung |

Sau mỗi thay đổi, trang đọc lại từ máy chủ. Tải lại trang phải thấy đúng cùng trạng thái.
