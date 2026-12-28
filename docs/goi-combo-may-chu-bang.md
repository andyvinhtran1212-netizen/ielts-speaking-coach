# Bảng đo ma trận kỳ thi tổ hợp ở máy chủ (Mục 1258 · D-1644 — Đợt 1 & Đợt 2)

- **SHA nền:** `1563484e3` (`origin/staging`, gồm `#3909` / `1241`)
- **Phạm vi đầy đủ:**
  - **Đợt 1:** `K1`–`K8` + `K10` (`sequential`) × 4 học viên (`full`, `absent_first`, `blank_last_writing`, `retest_flagged`) × 10 chặng + cặp Reading `Choose TWO`.
  - **Đợt 2:** `K9`–`K13` (`sequential`) × 4 học viên; toàn bộ `K1`–`K13` (`retake`) × 4 học viên + em thứ 5 `retake_missing_one` trên `K1` và `K8` (tổng **106 ô ma trận + 5 ca Choose TWO + kiểm tra luật gán kỹ năng `retake`**).
- **Bộ test:** `backend/tests/test_combo_exam_server_matrix_1258.py`
  - CI mặc định: `K1, K4, K6, K8, K10` `sequential` × (`full`, `absent_first`) + `Choose TWO` (`< 60s`, không `xfail`, không test đỏ).
  - Chạy tay đầy đủ Đợt 1 + Đợt 2: `AVER_1258_FULL=1 pytest -q tests/test_combo_exam_server_matrix_1258.py`.
- **Giới hạn DB giả (chưa kiểm trên Postgres thật):** 3 hàm Postgres chỉ giả ở mức trả dòng (`tests/test_mock_exam_workflow.py:224–325`):
  - `fn_create_mock_exam_with_paper_policy` (mặc định điền `NULL` cho các cột đề như bảng Postgres thật).
  - `fn_set_exam_mode`
  - `fn_void_sitting`
  - Mọi hàm Postgres khác chưa mô phỏng đều ném `AssertionError` trong `_StrictMatrixFakeSupabase.rpc()`.
- **Dữ liệu:** toàn bộ đề, câu hỏi, học viên, bài viết và session Speaking đều là dữ liệu bịa. AI chấm Writing thay bằng hàm giả.

Chú thích chặng: 1 tạo/phát hành/mở (hoặc gán cửa sổ với `retake`) · 2 vào phòng · 3 bắt đầu & nộp · 4 mở phần kế & thu bài (hoặc `reap_expired_retake_sittings` với `retake`) · 5 đưa bài Viết vào hàng chấm (AI giả) · 6 bảng lớp & màn duyệt · 7 chốt band · 8 trả kết quả · 9 phiếu học viên & danh sách kỳ đã thi · 10 gói xuất dữ liệu tài khoản (`_partition_sealed_mock`, trước & sau công bố).

## Phần 1: `K1`–`K13` kiểu `sequential`

| Kỳ | Tổ hợp | Học viên | 1–6 | 7 (Chốt band) | 8 (Trả KQ) | 9 (Phiếu & LS) | 10 (Export) | Ghi chú / `file:dòng` |
|---|---|---|---|---|---|---|---|---|
| **K1** | L40 + R40 + W(T1, T2) | `full` | Đạt | Đạt | Đạt | Đạt | Đạt | `roster` đã có `writing_labels` (`#3909` / `1241`); còn chờ `writing_pending` (mục `1248`) |
| **K1** | L40 + R40 + W(T1, T2) | `absent_first` | Đạt | **Đúng luật** | — | — | Đạt (sealed) | HTTP 400 `final_bands missing skill(s): listening` — em vắng ở phần đủ 40 câu nên thầy phải nhập band (`backend/services/mock_review_workflow.py:175–186`) |
| **K1** | L40 + R40 + W(T1, T2) | `blank_last_writing` | Đạt | Đạt | Đạt | Đạt | Đạt | Thẻ cuối `state="missing"` |
| **K1** | L40 + R40 + W(T1, T2) | `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | Cờ thi lại kỹ năng đầu thành công |
| **K2** | L10 + R40 + W(T1, T2) | `full` | Đạt | Đạt | Đạt | Đạt | Đạt | L10: `state="no_band"`, `score=8`, `max=10`, `overall=None` |
| **K2** | L10 + R40 + W(T1, T2) | `absent_first` | Đạt | **Đạt** | **Đạt** | **Đạt** (`no_attempt`) | Đạt | Đã sửa ở `#3909` / `1241`: L10 vắng đi tới phiếu với `state="no_attempt"`, `overall=None` |
| **K2** | L10 + R40 + W(T1, T2) | `blank_last_writing` / `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | `overall=None` |
| **K3** | L40 + R13 + W(T1, T2) | `full` | Đạt | Đạt | Đạt | Đạt | Đạt | R13: `state="no_band"`, `score=11`, `max=13`, `overall=None` |
| **K3** | L40 + R13 + W(T1, T2) | `absent_first` | Đạt | **Đúng luật** | — | — | Đạt (sealed) | HTTP 400 `final_bands missing skill(s): listening` — phần Nghe đủ 40 câu nên thầy phải nhập band (`mock_review_workflow.py:175–186`) |
| **K3** | L40 + R13 + W(T1, T2) | `blank_last_writing` / `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | `overall=None` |
| **K4** | W(T2 ở ô 1) | `full` / `blank_last_writing` / `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | Nhãn `["Task 2"]` |
| **K4** | W(T2 ở ô 1) | `absent_first` | Từ chối đúng luật | — | — | — | — | HTTP 403 `Kỳ thi đã kết thúc` (`mock_exam_service.py:1354`) |
| **K5** | W(T2 ở ô 2) | `full` / `blank_last_writing` / `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | Nhãn `["Task 2"]` |
| **K5** | W(T2 ở ô 2) | `absent_first` | Từ chối đúng luật | — | — | — | — | HTTP 403 (`mock_exam_service.py:1354`) |
| **K6** | W(T1a, T1g) | `full` / `blank_last_writing` / `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | Nhãn `["Task 1A", "Task 1B"]`; `roster` đã có `writing_labels` (`#3909` / `1241`) |
| **K6** | W(T1a, T1g) | `absent_first` | Từ chối đúng luật | — | — | — | — | HTTP 403 (`mock_exam_service.py:1354`) |
| **K7** | W(T2 ở ô 1, T1 ở ô 2) | `full` / `blank_last_writing` / `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | Nhãn `["Task 2", "Task 1"]`; `roster` đã có `writing_labels` (`#3909` / `1241`) |
| **K7** | W(T2 ở ô 1, T1 ở ô 2) | `absent_first` | Từ chối đúng luật | — | — | — | — | HTTP 403 (`mock_exam_service.py:1354`) |
| **K8** | L10 + R13 + W(T2 ở ô 2) | `full` / `blank_last_writing` / `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | L10 & R13 `no_band`, `overall=None`, nhãn `["Task 2"]` |
| **K8** | L10 + R13 + W(T2 ở ô 2) | `absent_first` | Đạt | **Đạt** | **Đạt** | **Đạt** (`no_attempt`) | Đạt | Đã sửa ở `#3909` / `1241`: L10 vắng đi tới phiếu với `state="no_attempt"`, `overall=None` |
| **K9** | R13 + W(T1a) | `full` / `blank_last_writing` / `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | R13 `no_band`, `overall=None`, nhãn `["Task 1"]` |
| **K9** | R13 + W(T1a) | `absent_first` | Đạt | **Đạt** | **Đạt** | **Đạt** (`no_attempt`) | Đạt | Đã sửa ở `#3909` / `1241`: R13 vắng đi tới phiếu với `state="no_attempt"`, `overall=None` |
| **K10** | L40 + R40 (không Viết) | `full` / `blank_last_writing` / `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | Mở đúng `['listening', 'reading']`, `writing_tasks=[]` (cần cột `NULL` chuẩn Postgres) |
| **K10** | L40 + R40 (không Viết) | `absent_first` | Đạt | **Đúng luật** | — | — | Đạt (sealed) | HTTP 400 `final_bands missing skill(s): listening` — em vắng ở phần đủ 40 câu nên thầy phải nhập band (`mock_review_workflow.py:175–186`) |
| **K11** | W(T1a, T2) | `full` / `blank_last_writing` / `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | Nhãn `["Task 1", "Task 2"]` |
| **K11** | W(T1a, T2) | `absent_first` | Từ chối đúng luật | — | — | — | — | HTTP 403 (`mock_exam_service.py:1354`) |
| **K12** | W(T1g) | `full` / `blank_last_writing` / `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | Nhãn `["Task 1"]` |
| **K12** | W(T1g) | `absent_first` | Từ chối đúng luật | — | — | — | — | HTTP 403 (`mock_exam_service.py:1354`) |
| **K13** | L40 + R40 + W(T1, T2) + Speaking | `full` / `blank_last_writing` / `retest_flagged` | Đạt | Đạt | Đạt | Đạt | Đạt | Đủ 4 kỹ năng; `POST /speaking` & `POST /speaking-assessment` `200`; `overall=6.5` (khi đủ) / `None` (khi Writing trống) |
| **K13** | L40 + R40 + W(T1, T2) + Speaking | `absent_first` | Đạt | **Đúng luật** | — | — | Đạt (sealed) | HTTP 400 `final_bands missing skill(s): listening` — em vắng ở phần đủ 40 câu nên thầy phải nhập band (`mock_review_workflow.py:175–186`) |

## Phần 2: `K1`–`K13` kiểu `retake`

Ở `retake`, `speaking_topic_set` không được đòi (`mock_exam_service.py:954`). Em `absent_first` được mô phỏng bằng hết hạn `open_until` rồi chạy `reap_expired_retake_sittings(grace_seconds=0)`. Em `retake_missing_one` chỉ chạy trên `K1` và `K8` (giao `["reading", "writing"]`, bỏ `listening`).

| Kỳ | Tổ hợp | `full` / `blank_last_writing` / `retest_flagged` | `absent_first` (hết hạn) | `retake_missing_one` | Ghi chú / `file:dòng` |
|---|---|---|---|---|---|
| **K1** | L40 + R40 + W(T1, T2) | Đạt | **Đúng luật** (chặng 7) | Đạt (`R, W`) | `absent_first`: HTTP 400 `final_bands missing skill(s): listening, reading` — phần đủ 40 câu nên thầy phải nhập band (`mock_review_workflow.py:175–186`) |
| **K2** | L10 + R40 + W(T1, T2) | Đạt | **Đạt** (`no_attempt` L10) / **Đúng luật** (R40) | — | R40 (40 câu) đúng luật thầy nhập band; L10 ngắn đã sửa ở `#3909` / `1241` (dừng trước chặng 7 trong test chỉ vì R40) |
| **K3** | L40 + R13 + W(T1, T2) | Đạt | **Đúng luật** (Nghe L40) / **Đạt** (Đọc R13) | — | Nghe L40 đúng luật thầy nhập band; ô Đọc ngắn R13 đã sửa ở `#3909` / `1241` (dừng trước chặng 7 trong test chỉ vì L40) |
| **K4** | W(T2 ở ô 1) | Đạt | Đạt | — | Writing trống được phép sau khi reaper thu bài |
| **K5** | W(T2 ở ô 2) | Đạt | Đạt | — | Nt. |
| **K6** | W(T1a, T1g) | Đạt | Đạt | — | Nhãn `["Task 1A", "Task 1B"]` |
| **K7** | W(T2 ở ô 1, T1 ở ô 2) | Đạt | Đạt | — | Nhãn `["Task 2", "Task 1"]` |
| **K8** | L10 + R13 + W(T2 ở ô 2) | Đạt | **Đạt** (chặng 7–10, `no_attempt`) | Đạt (`R, W`) | Đã sửa ở `#3909` / `1241`: L10 & R13 vắng đi tới phiếu với `state="no_attempt"`, `overall=None` |
| **K9** | R13 + W(T1a) | Đạt | **Đạt** (chặng 7–10, `no_attempt`) | — | Đã sửa ở `#3909` / `1241`: R13 vắng đi tới phiếu với `state="no_attempt"`, `overall=None` |
| **K10** | L40 + R40 (không Viết) | Đạt | **Đúng luật** (chặng 7) | — | HTTP 400 `listening, reading` — phần đủ 40 câu nên thầy phải nhập band (`mock_review_workflow.py:175–186`) |
| **K11** | W(T1a, T2) | Đạt | Đạt | — | Writing trống được phép sau khi reaper thu bài |
| **K12** | W(T1g) | Đạt | Đạt | — | Nt. |
| **K13** | L40 + R40 + W + Speaking | Đạt (bỏ qua Speaking) | **Đúng luật** (chặng 7) | — | `retake` bỏ qua Speaking (`mock_exam_service.py:954`); `absent_first` HTTP 400 `listening, reading` — phần đủ 40 câu nên thầy phải nhập band |

### Kiểm tra quy tắc gán kỹ năng ở `retake`

| Trường hợp | Kết quả | Trạng thái / `file:dòng` |
|---|---|---|
| Gán `["listening"]` vào `K4` (chỉ Writing) | HTTP 400 `UnservableSkillError` | Từ chối đúng luật (`mock_exam_assignment_service.py:114`) |
| Gán `["listening", "reading", "writing", "speaking"]` vào `K13` | HTTP 200; lưu `['listening', 'reading', 'writing']` | Đạt (`retake` lọc bỏ `speaking`, `mock_exam_service.py:954`) |
| Gán `["listening", "reading", "writing"]` vào `K10` (không prompt Writing) | HTTP 200 (vẫn chấp nhận `writing`) | Chưa có luật (`servable_skills` luôn thêm `"writing"`, `mock_exam_assignment_service.py:68–84`) |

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
| `backend/services/mock_correction_service.py:480` | **Đúng dự kiến** | Đòi đúng 40 explanation objects (theo thư `0960` / `1010`). |
| `backend/services/mock_correction_service.py:973` | **Đúng dự kiến** | Đòi đúng 40 explanation objects (theo thư `0960` / `1010`). |
| `backend/services/exam_content_service.py:270` | **Đúng dự kiến** | Đánh dấu `incomplete` nếu `total != 40` (theo thư `0960` / `1010`). |
| `backend/services/exam_content_service.py:114` | Đạt | Phân nhánh đúng `test_type == "mini"` (1–3 passage) vs `full` (3 passage, 40 câu). |
| `backend/routers/mock_exams.py:534` | Đạt | Chỉ log cảnh báo khi `writing_tasks_set` rỗng ở kỳ có Writing; kỳ K10 không bị ảnh hưởng. |

## Phát hiện tổng hợp (Đợt 1 + Đợt 2) cần Xưởng xử lý / quyết định

1. **Phân loại `absent_first` (`mock_review_workflow.py:175–186`, trên nền `1563484e3` gồm `#3909` / `1241`):**
   - **Đúng luật (thầy phải nhập band):** em vắng ở phần đủ 40 câu (`K1, K10, K13`, phần Nghe L40 của `K3`, và R40 của `K2` ở `retake`).
   - **Đã sửa ở `#3909` / `1241` (chặng 7–10 xanh, `state="no_attempt"`):** `K2, K8, K9` (`sequential`), `K8, K9` (`retake`), và ô đề ngắn của `K2` (`L10`), `K3` (`R13`).
   - Ở Writing-only (`K4–K7, K11, K12`), chốt được bình thường vì `_writing_band_derivable()` cho để trống.
2. **Chờ mục đã có:** `GET /admin/mock-exams/{id}/roster` trên `1563484e3` đã có `writing_labels` (`#3909` / `1241`), còn chưa trả `writing_pending` (chờ **1248**).
3. **Chưa có luật (`mock_exam_service.py:2097–2099`):** xác nhận trạng thái hiển thị cho đề ngắn nộp giấy trắng (`answered=0`): `no_band` hay `no_answers`.
4. **Chưa có luật (`mock_exam_assignment_service.py:68–84`):** xác nhận có cần chặn gán `"writing"` trên kỳ `retake` không có prompt Writing (`K10`) hay giữ hành vi hiện tại (`"(Không có đề Task N)"`).
5. **An ninh / lỗ hổng lợi dụng được:** Không ghi nhận ca nào trong cả Đợt 1 lẫn Đợt 2.
