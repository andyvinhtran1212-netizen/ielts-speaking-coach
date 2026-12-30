# Approval decision — CONTENTBATCH-0087

- **Approved by:** Andy
- **Date / time:** `05/12/2026` — `16:23+07` (anh Andy chọn trên thẻ hỏi `ask_question`)
- **Decision record:** `AVER-TIEN-DO/02-DECISIONS.md` — **`D-035`** (phần A2)

## Verbatim entry from `D-035` (phần A2)

> | **D-035** | 05/12 | **Duyệt mở khoá Red Zone `D-020` & `#2912` (`ask_question` `16:23+07`):** (A1) Bật `WRITING_SELF_PRACTICE_ENABLED=true` & `WRITING_PROMPT_BANK_ENABLED=true` trên **Staging** (`ielts-speaking-coach`, giữ tắt trên Production) để chạy nghiệm thu live E2E (`<= 3` bài thật) cho `D-020` (`#2907` + `#2913`); (A2) Duyệt spec `CONTENTCODES-0107` (4 kỹ năng) & `CONTENTBATCH-0087` và merge **`#2912`** (`fb207eae68ed052f286fcbd6f39a33262950abf9`, Tier 0 spec-only) vào `staging` (giữ nhánh `D-002`). | Xác nhận trực tiếp bởi Andy qua `ask_question` `16:23+07`; `#2912` giữ nguyên nhánh theo `D-002`. |

## Open questions note

- **Q22** (trong `spec.md`) **giữ mặc định tạm** như spec gốc (mục mới tạo lần đầu bởi script giữ mặc định hiện hành tới khi anh Andy chốt; không ghi thành lời duyệt mới).
- Đợt thi công `1354` (`D-1800`): dùng biến môi trường `IMPORT_BATCH_LOG=1` (mặc định tắt, không tạo công tắc thứ hai `content_import_batches`), chưa nối vào script nhập và chưa chờ migration Bước 4 của `0107`.

## Sửa đổi FR-164 (30/12/2026, `Mục: 1417 · D-1895`)

- **Approved by:** Andy
- **Date / time:** `30/12/2026` — `22:52` (giờ Việt Nam)
- **Channel:** chat dự án (`Mục: 1417 · D-1895`)

> duyệt sửa spec 0087 FR-164: bộ quiz trong sổ lô nhập và hàng chờ soát ghi theo số định danh trong kho thay cho mã, vì mã có thể trùng giữa các chủ đề; màn hình và tệp CSV hiện mã kèm kỹ năng và chủ đề
