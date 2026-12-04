# Verification

## Requirement coverage

Mọi dòng ở trạng thái `PENDING` vì spec `CONTENTCODES-0107` đang ở `draft` (chỉ có PR spec `K-D29-3`, chưa viết mã hay migration). Bằng chứng chi tiết sẽ điền theo từng PR thực thi `T002–T005` sau khi spec được Andy duyệt.

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-001 | kind=test; ref=planned in T002/T004/T005 (`code` immutable UNIQUE, UI ẩn mã nội bộ) | PENDING |
| FR-002 | kind=test; ref=planned in T002 (`RD/LS/SP/WT`, Cambridge, `#QNN`, `BATCH-`, `prompts/<WT-CODE>/`) | PENDING |
| FR-003 | kind=test; ref=planned in T002 (cấm token biến đổi trong code mới, monotonic counter) | PENDING |
| FR-004 | kind=check; ref=planned in T002 (`backend/content/code_registry.json` CI validator) | PENDING |
| FR-005 | kind=test; ref=planned in T002/T004 (`content_code_aliases` + bảo toàn mã cũ) | PENDING |
| FR-006 | kind=test; ref=planned in T002 (dry-run & CI fail on invalid/duplicate/UNKNOWN/parent_code) | PENDING |
| FR-007 | kind=test; ref=planned in T002 (`D-031` published parent + draft child allowed) | PENDING |
| FR-008 | kind=query; ref=planned in T004 (`UNIQUE` toàn bảng kể cả archived/inactive ở 4 kỹ năng + `quiz_banks`) | PENDING |
| FR-009 | kind=test; ref=planned in T004/T005 (`collection`, `primary_question_type`, `level`, `part`, `topic`, `window_start/end`, `display_order`) | PENDING |
| FR-010 | kind=query; ref=planned in T003/T004 (`D1` 8 nhóm Listening, `D2` 69 Cambridge + 14 mock copies) | PENDING |
| FR-011 | kind=query; ref=planned in T004 (deterministic backfill 100% Reading/Listening/Speaking/Writing/`quiz_banks`) | PENDING |
| FR-012 | kind=test; ref=planned in T004 (`K-D29-2b` `sessions.topic_id` + atomic `POST /admin/topics/bulk`) | PENDING |

## Contract evidence

- OpenAPI/type drift: PENDING (chưa sửa API trong PR spec `K-D29-3`)
- Backward compatibility: PENDING (`content_code_aliases`, giữ mã cũ `C<n>-B<NN>`/`G-*`/`ILR-*` và fallback đọc cho phiên Speaking trước migration việc 4)

## Data evidence

- Migration/schema query: PENDING (`T004` PG16/PG17 + Staging DB readback sau `D1–D7`)
- Immediate state versus full reload: PENDING (`T004`/`T005`)

## UI evidence

- Viewports/themes/input methods: PENDING (`T005` `1280/390px`, sáng/tối trên `staging.averlearning.com` theo `D-021`)

## Release evidence

- Staging SHA and checks: PENDING (`K-D29-3` `validate_specs.py` trên PR spec)
- Production verification: PENDING (yêu cầu Andy duyệt từng lô `D1–D7` và migration việc 4 theo `D-013`/`D-015`/`D-030`)
