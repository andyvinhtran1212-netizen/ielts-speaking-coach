# UI state matrix

| Surface | Loading | Empty | Success | Error/retry | Permission | Responsive/theme/a11y |
| --- | --- | --- | --- | --- | --- | --- |
| Màn học viên KiemTraKhoa 1–8 theo trạng thái × mức | khung chờ | chưa mở → "Chưa mở" | `released` theo mức `score` / `score_correctness` / `full` | `awaiting_release` → "Chờ giáo viên công bố", không số; lỗi API → thử lại, không suy điểm | mọi đường học viên đi qua `result_gate`; giáo viên luôn thấy điểm | 1280/390px; sáng/tối; bàn phím |

| Danh sách bài `/course/assigned` (trạng thái × mức) | khung chờ | không có bài | nhãn theo `course_test.state`; không bao giờ hiện đậu/trượt hay điểm khi chưa công bố | lỗi API → thử lại; bài chưa nộp không bị đánh dấu "chờ công bố" | chỉ bài của chính học viên | 390px; nhãn không chỉ dựa vào màu |
| Thông báo "kết quả đã công bố" (chuông, 0079) | — | không có thông báo | một thông báo cho mỗi lần công bố hoặc nâng mức; chỉ nêu tên bài và mức, không nêu điểm | thử lại tải danh sách | chỉ chủ thông báo | đọc được bằng trình đọc màn hình |
| Dòng "Đáp án mở sau …" (`answers_release_at`) | — | không hiện khi mức < 3 | hiện giờ mở khi mức 3 mà luật mở đáp án chưa thoả | — | — | giờ theo múi giờ người dùng |
| Lỗi `result_not_released` của làm lại toàn bài | — | — | — | câu lỗi **một** nội dung cho đậu lẫn trượt, không gợi ý kết quả | — | — |
| Xem như học viên thấy (preview của G09-T30) | khung chờ | — | dựng lại màn học viên bằng prop `preview` và dữ liệu công bố giả | lỗi → thử lại | chỉ giáo viên của lớp và admin | như màn học viên |

Sau mỗi thao tác ghi, màn đọc lại API. Câu chữ theo 00 mục 3.
