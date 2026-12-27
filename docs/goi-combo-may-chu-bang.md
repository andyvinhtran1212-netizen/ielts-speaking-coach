# Bảng đo ma trận kỳ thi tổ hợp ở máy chủ (Mục 1258 · D-1644 — Đợt 1)

- **SHA nền:** `3d5e2e235` (`origin/staging`)
- **Phạm vi Đợt 1:** `K1`–`K8` + `K10` (kiểu `sequential`) × 4 học viên (`full`, `absent_first`, `blank_last_writing`, `retest_flagged`) × 10 chặng qua `TestClient` + ô cặp Reading `Choose TWO`.
- **Bộ test:** `backend/tests/test_combo_exam_server_matrix_1258.py`
  - CI mặc định: `K1, K4, K6, K8, K10` × (`full`, `absent_first`) + `Choose TWO` (`< 60s`, không `xfail`, không test đỏ).
  - Chạy tay đầy đủ: `AVER_1258_FULL=1 pytest -q tests/test_combo_exam_server_matrix_1258.py`.
- **Giới hạn DB giả (chưa kiểm trên Postgres thật):** 3 hàm Postgres chỉ giả ở mức trả dòng (`tests/test_mock_exam_workflow.py:224–325`):
  - `fn_create_mock_exam_with_paper_policy` (mặc định điền `NULL` cho các cột đề như bảng Postgres thật).
  - `fn_set_exam_mode`
  - `fn_void_sitting`
  - Mọi hàm Postgres khác chưa mô phỏng đều ném `AssertionError` trong `_StrictMatrixFakeSupabase.rpc()`.
- **Dữ liệu:** toàn bộ đề, câu hỏi, học viên và bài viết đều là dữ liệu bịa. AI chấm Writing thay bằng hàm giả.
- **Đợt 2 (chưa đo):** `K9`–`K13` `sequential`, toàn bộ `K1`–`K13` `retake`, và học viên `retake_missing_one` (K1, K8).

## Ma trận K1–K8 & K10 (`sequential`, 10 chặng)

Chú thích chặng: 1 tạo/phát hành/mở · 2 vào phòng · 3 bắt đầu & nộp · 4 mở phần kế & thu bài · 5 đưa bài Viết vào hàng chấm (AI giả) · 6 bảng lớp & màn duyệt · 7 chốt band · 8 trả kết quả · 9 phiếu học viên & danh sách kỳ đã thi · 10 gói xuất dữ liệu tài khoản (`_partition_sealed_mock`, trước & sau công bố).

| Kỳ | Tổ hợp | Học viên | 1–6 | 7 (Chốt band) | 8 (Trả KQ) | 9 (Phiếu & LS) | 10 (Export) | Ghi chú / `file:dòng` |
|---|---|---|---|---|---|---|---|---|
| **K1** | L40 + R40 + W(T1, T2) | `full` | Đạt | Đạt | Đạt | Đạt | Đạt | `roster` thiếu `writing_labels` (chờ mục 1241) và `writing_pending` (chờ mục 1248) |
| **K1** | L40 + R40 + W(T1, T2) | `absent_first` | Đạt | **Lỗi** | — | — | Đạt (sealed) | HTTP 400 `final_bands missing skill(s): listening` (`backend/services/mock_review_workflow.py:175–186`) |
| **K1** | L40 + R40 + W(T1, T2) | `blank_last_writing` | Đạt | Đạt | Đạt | Đạt | Đạt | Thẻ cuối `state="missing"` |
| **K1** | L40 + R40 + W(T1, T2) | `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | Đánh dấu cờ thi lại kỹ năng đầu thành công |
| **K2** | L10 + R40 + W(T1, T2) | `full` | Đạt | Đạt | Đạt | Đạt | Đạt | L10: `state="no_band"`, `score=8`, `max=10`, `overall=None` |
| **K2** | L10 + R40 + W(T1, T2) | `absent_first` | Đạt | **Lỗi** | — | — | Đạt (sealed) | HTTP 400 `final_bands missing skill(s): listening` dù L10 vốn không có band (`mock_review_workflow.py:175–186`) |
| **K2** | L10 + R40 + W(T1, T2) | `blank_last_writing` | Đạt | Đạt | Đạt | Đạt | Đạt | `overall=None` |
| **K2** | L10 + R40 + W(T1, T2) | `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | `overall=None` |
| **K3** | L40 + R13 + W(T1, T2) | `full` | Đạt | Đạt | Đạt | Đạt | Đạt | R13: `state="no_band"`, `score=11`, `max=13`, `overall=None` |
| **K3** | L40 + R13 + W(T1, T2) | `absent_first` | Đạt | **Lỗi** | — | — | Đạt (sealed) | HTTP 400 `final_bands missing skill(s): listening` (`mock_review_workflow.py:175–186`) |
| **K3** | L40 + R13 + W(T1, T2) | `blank_last_writing` | Đạt | Đạt | Đạt | Đạt | Đạt | `overall=None` |
| **K3** | L40 + R13 + W(T1, T2) | `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | `overall=None` |
| **K4** | W(T2 ở ô 1) | `full` | Đạt | Đạt | Đạt | Đạt | Đạt | Nhãn `["Task 2"]` |
| **K4** | W(T2 ở ô 1) | `absent_first` | Từ chối đúng luật | — | — | — | — | HTTP 403 `Kỳ thi đã kết thúc` sau khi thu phần duy nhất (`mock_exam_service.py:1354`) |
| **K4** | W(T2 ở ô 1) | `blank_last_writing` | Đạt | Đạt | Đạt | Đạt | Đạt | `state="missing"` |
| **K4** | W(T2 ở ô 1) | `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | Cờ `writing` thành công |
| **K5** | W(T2 ở ô 2) | `full` | Đạt | Đạt | Đạt | Đạt | Đạt | Nhãn `["Task 2"]` |
| **K5** | W(T2 ở ô 2) | `absent_first` | Từ chối đúng luật | — | — | — | — | HTTP 403 (`mock_exam_service.py:1354`) |
| **K5** | W(T2 ở ô 2) | `blank_last_writing` | Đạt | Đạt | Đạt | Đạt | Đạt | `state="missing"` |
| **K5** | W(T2 ở ô 2) | `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | Cờ `writing` thành công |
| **K6** | W(T1a, T1g) | `full` | Đạt | Đạt | Đạt | Đạt | Đạt | Nhãn `["Task 1A", "Task 1B"]`; `roster` chờ mục 1241 |
| **K6** | W(T1a, T1g) | `absent_first` | Từ chối đúng luật | — | — | — | — | HTTP 403 (`mock_exam_service.py:1354`) |
| **K6** | W(T1a, T1g) | `blank_last_writing` | Đạt | Đạt | Đạt | Đạt | Đạt | Thẻ `Task 1B` `state="missing"` |
| **K6** | W(T1a, T1g) | `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | Cờ `writing` thành công |
| **K7** | W(T2 ở ô 1, T1 ở ô 2) | `full` | Đạt | Đạt | Đạt | Đạt | Đạt | Nhãn `["Task 2", "Task 1"]`; `roster` chờ mục 1241 |
| **K7** | W(T2 ở ô 1, T1 ở ô 2) | `absent_first` | Từ chối đúng luật | — | — | — | — | HTTP 403 (`mock_exam_service.py:1354`) |
| **K7** | W(T2 ở ô 1, T1 ở ô 2) | `blank_last_writing` | Đạt | Đạt | Đạt | Đạt | Đạt | Thẻ `Task 1` `state="missing"` |
| **K7** | W(T2 ở ô 1, T1 ở ô 2) | `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | Cờ `writing` thành công |
| **K8** | L10 + R13 + W(T2 ở ô 2) | `full` | Đạt | Đạt | Đạt | Đạt | Đạt | L10 & R13 `no_band`, `overall=None`, nhãn `["Task 2"]` |
| **K8** | L10 + R13 + W(T2 ở ô 2) | `absent_first` | Đạt | **Lỗi** | — | — | Đạt (sealed) | HTTP 400 `final_bands missing skill(s): listening` (`mock_review_workflow.py:175–186`) |
| **K8** | L10 + R13 + W(T2 ở ô 2) | `blank_last_writing` | Đạt | Đạt | Đạt | Đạt | Đạt | `overall=None`, `state="missing"` |
| **K8** | L10 + R13 + W(T2 ở ô 2) | `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | `overall=None` |
| **K10** | L40 + R40 (không Viết) | `full` | Đạt | Đạt | Đạt | Đạt | Đạt | Mở đúng `['listening', 'reading']`, `writing_tasks=[]` (cần cột `NULL` chuẩn Postgres) |
| **K10** | L40 + R40 (không Viết) | `absent_first` | Đạt | **Lỗi** | — | — | Đạt (sealed) | HTTP 400 `final_bands missing skill(s): listening` (`mock_review_workflow.py:175–186`) |
| **K10** | L40 + R40 (không Viết) | `blank_last_writing` | Đạt | Đạt | Đạt | Đạt | Đạt | Không có Writing nên giữ đủ L+R |
| **K10** | L40 + R40 (không Viết) | `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | Cờ `listening` thành công |

## Ô bổ sung: Reading `Choose TWO`

| Ca | Đáp án học viên | Kết quả | `max_score` | `band_estimate` | Trạng thái |
|---|---|---|---|---|---|
| Đúng cả hai | `1:A, 2:C` | `2` | `2` | `None` | Đạt (`reading_test_grader.py:288–389`) |
| Đúng cả hai đảo thứ tự | `1:C, 2:A` | `2` | `2` | `None` | Đạt |
| Đúng 1 sai 1 | `1:A, 2:B` | `1` | `2` | `None` | Đạt |
| Trùng 1 đáp án đúng | `1:A, 2:A` | `1` | `2` | `None` | Đạt (không cộng trùng) |
| Sai cả hai | `1:B, 2:D` | `0` | `2` | `None` | Đạt |

## Kiểm các chỗ nghi nêu trong tờ 1258

| Vị trí | Kết luận | Ghi chú |
|---|---|---|
| `backend/services/mock_exam_service.py:2097–2099` | Chưa có luật | Khi đề ngắn có `answered=0`, Listening trả `state="no_band"` (thiếu `and answered`) trong khi Reading trả `state="no_answers"`. Khi `answered > 0`, cả hai đều trả `no_band` đúng. |
| `backend/services/mock_exam_service.py:6307` | Đạt | `sum(int((ws.get(t) or {}).get("word_count") or 0) for t in ("task1", "task2"))` an toàn khi chỉ có 1 task. |
| `backend/services/mock_correction_service.py:480` | Chưa có luật | Đòi đúng 40 explanation objects (theo yêu cầu 1258, không ghi Lỗi, không sửa). |
| `backend/services/mock_correction_service.py:973` | Chưa có luật | Đòi đúng 40 explanation objects (không ghi Lỗi, không sửa). |
| `backend/services/exam_content_service.py:270` | Chưa có luật | Đánh dấu `incomplete` nếu `total != 40` (không ghi Lỗi, không sửa). |
| `backend/services/exam_content_service.py:114` | Đạt | Phân nhánh đúng `test_type == "mini"` (1–3 passage) vs `full` (3 passage, 40 câu). |
| `backend/routers/mock_exams.py:534` | Đạt | Chỉ log cảnh báo khi `writing_tasks_set` rỗng ở kỳ có Writing; kỳ K10 không bị ảnh hưởng. |

## Phát hiện cần Xưởng xử lý / quyết định

1. **Lỗi (`mock_review_workflow.py:175–186`):** `_unconvertible_skills()` bỏ qua kỹ năng có `attempt_id=None`, nên khi học viên `absent_first` vào sau lúc thu phần đầu (trên `K1, K2, K3, K8, K10`), thầy bấm chốt band để trống phần vắng sẽ bị **HTTP 400 `final_bands missing skill(s): listening`** (kể cả `K2/K8` vốn là Listening ngắn không có band). Cần chốt luật phân biệt "vắng phần thi đã thu" với "mất liên kết dữ liệu".
2. **Chờ mục đã có:** `GET /admin/mock-exams/{id}/roster` trên `3d5e2e235` chưa trả `writing_labels` (chờ **1241**) và chưa trả `writing_pending` (chờ **1248**).
3. **Chưa có luật (`mock_exam_service.py:2097–2099`):** xác nhận trạng thái hiển thị cho đề ngắn nộp giấy trắng (`answered=0`): `no_band` hay `no_answers`.
4. **An ninh / lỗ hổng lợi dụng được:** Không ghi nhận ca nào trong Đợt 1 (`absent_first` trên K4–K7 bị từ chối `403`, trên K1/K2/K3/K8/K10 không được cộng điểm và còn bị chặn `400` ở bước chốt band).
