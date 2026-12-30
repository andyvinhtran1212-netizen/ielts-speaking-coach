# UI state matrix (rà soát 30/12/2026 — Mục 1351)

| Surface | Loading | Empty | Success | Error/retry | Permission | Responsive/theme/a11y |
| --- | --- | --- | --- | --- | --- | --- |
| Ngăn kéo giao bài dùng chung (`AssignDrawer`, T026) | khung chờ danh sách lớp/buổi/bài | lớp chưa có buổi → hạn trống, bắt chọn tay | hiển thị đúng số bài tạo mới; trùng `(lớp, bài)` mở cảnh báo 2 lựa chọn (giữ hạn cũ / dời hạn) | lỗi mạng/409 giữ nguyên dữ liệu đã nhập, có nút thử lại | giáo viên chỉ thấy lớp mình (`staff_scope`), ngoài phạm vi → 404 | 1280/1024/390px; sáng/tối; token `--av2-*` |
| Delta trang Kết quả một bài giao (T028, sau merge `712`) | mỗi khối một khung chờ riêng | chưa ai nộp → chỉ khối 1, không vẽ điểm | 5 khối, một bộ 5 trạng thái; phần báo cáo buổi dùng lại component của `712` | lỗi một khối không làm hỏng khối khác; có nút thử lại | giáo viên lớp khác → 404, về trang cha | 1280/1024/390px; sáng/tối |
| Bảng công bố điểm (T030, sau merge `752`) | khung chờ bảng | chưa ai nộp → không có nút công bố | bảng có khối "Theo buổi"; có dòng chọn thì tắt nút cả lớp; mọi lệnh qua hộp hỏi lại (FR-131) | lỗi giữ nguyên dòng đã chọn, có nút thử lại; đọc lại máy chủ sau mỗi lệnh | giáo viên lớp khác → 404, về trang cha | 1280/1024/390px; sáng/tối |
| Nhóm đã lưu (T025, đang đề xuất hoãn) | — | chưa có số nhu cầu thật | — | — | — | — |

Ghi chú: mọi thao tác ghi đọc lại máy chủ (không trạng thái lạc quan); dùng chữ "giáo viên".
