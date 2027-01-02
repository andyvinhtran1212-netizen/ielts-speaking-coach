# Đối chiếu gói đề nguồn với bản web (`check_paper_readback.py`)

Công cụ chỉ chạy **ngoại tuyến** (không nối DB, không gọi web, không gọi AI), dành cho đề **Đọc** và **Nghe**. Đề Viết và Nói ngoài phạm vi.

## 1. Bảng các đường đọc admin sẵn có

Không dùng `/preview` (dạng cho học viên, đã đổi hình/cắt khoá) và không dùng `/audit` (thiếu trường và trả `409` với đề có khuôn riêng). Không thêm API mới.

| Kỹ năng | Đường dẫn (mount thật) | Bộ định tuyến | Tệp lưu gợi ý | Các trường trả về chính | Trường **không so được** / lưu ý |
|---|---|---|---|---|---|
| Đọc | `GET /admin/reading/content/tests/{test_id}` | `backend/routers/admin_reading.py` (`prefix="/admin/reading/content"`) | `test.json` | Đề: `id`, `test_id`, `title`, `module`, `time_limit_minutes`, `passage_count`, `total_questions`, `band_target`, `status`, `created_at`, `updated_at`.<br>`passages[]`: `id`, `slug`, `title`, `body_markdown`, `passage_order`, `word_count`, `estimated_minutes`, `topic_tags`, `status`, `img_prompts`.<br>`questions[]`: `id`, `q_num`, `question_type`, `prompt`, `payload` (trường hướng dẫn, `options`, `template`, `paragraph_labels`, `solution`, `image_url` đã ký nếu có hình), `answer` (`answer`, `alternatives`, `response_policy?`), `explanation`, `skill_tag`, `sub_skill`, `order_num`, `passage_id`, `passage_order`. | `reading_passages.metadata.translation_vi` bị lược bỏ ở máy chủ nên ghi `không so được`. Không so được nội dung byte của ảnh (chỉ so có hình hay không). Các bài đọc `status = "archived"` (và câu thuộc bài đó) được bỏ qua trước khi so. |
| Nghe (1/3) | `GET /admin/listening/tests/{test_id}` | `backend/routers/listening/admin_import.py` (`prefix="/admin/listening"`) | `test.json` | `listening_tests.*` (gồm `id`, `test_id`, `status`, `test_type`, `metadata`, `full_audio_storage_path`, `assembled_audio_storage_path`, `full_audio_duration_seconds`, `assembled_audio_duration_seconds`), `sections[]` (`id`, `section_num`, `title`, `status`, `audio_storage_path`, `transcript`, `exercise_count`, `audio_ready`), `content_ids[]`, `plan_label_exercises[]` (gồm `has_map_image`, `map_description`, `letter_options`). | Cố ý **không trả khoá đáp án**; cần ghép thêm hai đường bên dưới. |
| Nghe (2/3) | `GET /admin/listening/exercises?content_id={id}` | `backend/routers/listening/__init__.py` (`prefix="/admin/listening"`) | `exercises_s{N}.json` (hoặc `exercises_{content_id}.json`) | `{"exercises": [...]}` gồm `id`, `content_id`, `exercise_type`, `order_num`, `status`, `updated_at`, `payload` (`template_kind`, `variant`, `questions`, `answers`, `audio_windows`, `solutions`, `transcript_anchors`, `metadata`, `map_image_storage_path`, `map_svg`). | Thiếu tệp của phần nào thì phần đó ghi `không so được` kèm tên tệp thiếu. Các dòng `status = "archived"` được bỏ qua trước khi so. Không so byte ảnh bản đồ (chỉ so có hình hay không). |
| Nghe (3/3) | `GET /admin/listening/content/{content_id}` | `backend/routers/listening/__init__.py` (`prefix="/admin/listening"`) | `content_s{N}.json` (hoặc `content_{content_id}.json`) | `listening_content.*` (`id`, `section_num`, `title`, `status`, `transcript`, `audio_storage_path`, `audio_duration_seconds`, `audio_size_bytes`, `metadata` gồm `dictation_segments`, `source_format`, `transcript_source`, `section_offset`) + `audio_signed_url` (~1 giờ). | `audio_duration_seconds` = `0`/trống ở cả nguồn và web thì ghi `không so được`. Thiếu tệp của phần nào ghi `không so được` kèm tên tệp thiếu. |

Một đề Nghe đủ 4 phần cần tải tổng cộng **9 tệp JSON** (`1` chi tiết đề + `4` `exercises` + `4` `content`).

## 2. Hướng dẫn chạy ngắn

1. Tạo ba thư mục **nằm ngoài mọi kho git** (không dùng thư mục con hoặc symlink trỏ vào repo):
   - `<thu-muc-ngoai-git>/goi-nguon`
   - `<thu-muc-ngoai-git>/ban-web`
   - `<thu-muc-ngoai-git>/ket-qua`
2. Tải JSON từ các đường admin trong bảng trên vào `<thu-muc-ngoai-git>/ban-web`:
   - Đề Đọc: `test.json`.
   - Đề Nghe: `test.json`, cùng `content_s1.json`…`content_s4.json` và `exercises_s1.json`…`exercises_s4.json` (tên theo `content_id` cũng được nhận).
3. Chạy lệnh so:
   ```bash
   python3 backend/scripts/check_paper_readback.py \
     --source "<thu-muc-ngoai-git>/goi-nguon" \
     --web "<thu-muc-ngoai-git>/ban-web" \
     --out "<thu-muc-ngoai-git>/ket-qua"
   ```
   - Màn hình (`stdout`/`stderr`) chỉ in số đếm, tên trường lệch và tên tệp thiếu — **không bao giờ** in chữ đề hay khoá đáp án.
   - Giá trị đối chiếu đầy đủ nằm trong `readback-report.json` và `readback-report.html` ở `<thu-muc-ngoai-git>/ket-qua`.
4. **Xoá ngay thư mục `<thu-muc-ngoai-git>/ban-web` sau khi so xong** vì tệp tải về chứa khoá đáp án và đường dẫn đã ký (có hiệu lực khoảng 1 giờ).

## 3. Ranh giới an toàn dùng chung

Hàm `assert_outside_git_repo` trong `backend/services/paper_check/safety.py` (dùng chung với `check_paper.py` của mục 1414) từ chối mọi đường dẫn nguồn, bản web hoặc thư mục xuất nằm trong bất kỳ kho git nào (kể cả kho bare, symlink trỏ vào/từ kho git, symlink treo và thư mục con chưa tồn tại). Lệnh thoát khác `0` và không tạo tệp nào.
