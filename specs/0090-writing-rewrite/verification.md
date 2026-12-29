# Verification

## Requirement coverage

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-001 | Đợi cài đặt `G12-B03` (cờ `WRITING_REWRITE_ENABLED=false` mặc định & chặn endpoint khi tắt) | PENDING |
| FR-002 | Đợi cài đặt `G12-B02`/`G12-B03` (kiểm quyền bài `delivered` + tự luyện, xác nhận 0 gọi `fn_credit_reserve`) | PENDING |
| FR-003 | Đợi cài đặt `G12-B02` (test chia đoạn, khớp trích dẫn `feedback_json`, fallback `"nhận xét chung"`) | PENDING |
| FR-004 | Đợi cài đặt `G12-B05` (test giao diện `"Viết lại đoạn này"` tách khỏi `"Viết lại bài này"`) | PENDING |
| FR-005 | Đợi cài đặt `G12-B05` (test 2 cột `1280px` / dọc `390px`, giới hạn 140 từ, giữ nháp cục bộ) | PENDING |
| FR-006 | Đợi cài đặt `G12-B02`/`G12-B05` (test đối chiếu tức thì 3 nhãn `đã xử lý`/`còn`/`lỗi mới`, `"Đây không phải điểm"`, không sửa `writing_feedback`) | PENDING |
| FR-007 | Đợi cài đặt `G12-B02` (test deterministic quote verification hạ `đã xử lý -> còn` khi trích dẫn giả) | PENDING |
| FR-008 | Đợi cài đặt `G12-B02` (test n-gram 8 từ trùng `improvedEssay` & `sentenceRewrites` gắn `"trùng bản sửa"`) | PENDING |
| FR-009 | Đợi cài đặt `G12-B02`/`G12-B05` (test PG16 gửi 2 đoạn song song khi còn `1/5` suất ngày, lease hết hạn/đến muộn `fencing_token` không ghi lần thứ 6 & không auto-retry, tách thông báo `3/3` đoạn vĩnh viễn vs `5/5` ngày `00:00` vs chạm cả hai, nhả suất lỗi & chạm trần `billable_attempts` `0` AI call) | PENDING |
| FR-010 | Đợi cài đặt `G12-B02` (test nhánh thiếu dự toán `None` và tổng cận trên hai nhà `> $0,03` đều trả `0` AI calls; đi qua `ai_router` hạng `fast` + `claude_compat.json_request_kwargs` + `ai_usage_logger`, chỉ fallback lỗi rõ không sau timeout) | PENDING |
| FR-011 | Đợi cài đặt `G12-B02` (test migration `"xin số"` trên PG16, RLS & `test_account_data_inventory.py`, reload giữ lịch sử) | PENDING |
| FR-012 | Đợi cài đặt `G12-B03`/`G12-B06` (test IDOR học viên + `resolve_staff_scope` xem chỉ đọc giáo viên/staff) | PENDING |
| FR-013 | Đợi nghiệm thu `G12-B06` (chờ anh Andy quyết: dùng **10 đoạn tự viết** `3+3+2+2` trước — `$0,0062–$0,1442` — hay 10 bài thật; ngưỡng đạt: `0` `đã xử lý` bịa quote, `2/2` trùng 8 từ, `0` band, `< $0,03/lượt` cả dự phòng) | PENDING |

## Contract evidence

- OpenAPI/type drift: PENDING (`G12-B03` tái sinh `frontend/types/api.d.ts` và chạy `tsc --noEmit`).
- Backward compatibility: PENDING (`WRITING_REWRITE_ENABLED=false` mặc định giữ nguyên 100% phiếu kết quả, tự luyện `WRITINGSELF-0106` và chấm bài giao).

## Data evidence

- Migration/schema query: PENDING (`G12-B02` áp thử migration `482` trên PostgreSQL thật, kiểm RLS và `test_account_data_inventory.py`).
- Immediate state versus full reload: PENDING (`G12-B05` kiểm tra tải lại `/writing/essays/{id}/rewrite` đọc đủ lịch sử và giữ nháp).

## UI evidence

- Viewports/themes/input methods: PENDING (`G12-B05`/`G12-B06` kiểm tra `1280px`/`390px`, light/dark `--av-*`, bàn phím).

## Release evidence

- Staging SHA and checks: PENDING (chờ duyệt spec `REWRITE-0090` -> cài đặt `G12-B02..B06` -> đánh giá 10 bài + bấm thử live `D-021`).
- Production verification: PENDING (Red Zone — chỉ xem xét sau khi Andy duyệt bật cờ theo `D-013`, `D-015`).
