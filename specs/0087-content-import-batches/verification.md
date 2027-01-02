# Verification

## Requirement coverage

Spec đã được anh Andy duyệt ở `D-035` (phần A2, `approval-decision.md`). Cột bằng chứng ghi trạng thái hiện tại; đợt `1354` (`D-1800`) chưa nối script nhập và mặc định tắt (`IMPORT_BATCH_LOG=1`) nên **FR-162 và kịch bản 1, 5 chưa đạt** (không tính xong). Khi mã merge và nghiệm thu, dòng đổi sang `PASS`/`MANUAL`/`N/A` theo mẫu ở `specs/_templates/verification.md`.

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-160 | kind=test; ref=planned in G09-T36, G09-T37; staging journey per gói mục 9 | PENDING |
| FR-161 | kind=test; ref=planned in G09-T36, G09-T37; staging journey per gói mục 9 | PENDING |
| FR-162 | kind=test; ref=1354 (`D-1800`) default off (`IMPORT_BATCH_LOG=1`), import scripts not wired yet; scenarios 1 & 5 NOT met | PENDING |
| FR-163 | kind=test; ref=planned in G09-T36, G09-T37b; staging journey per gói mục 9 | PENDING |
| FR-164 | kind=test; ref=planned in G09-T36; pytest item_kind/item_id & dry-run diff/flag contract across 4 skills | PENDING |

## Release evidence

- Gói chỉ báo "xong" khi mọi kịch bản có bằng chứng trên `staging` đã merge. Production: khung mới tắt cờ tới khi anh Andy dùng thử trên staging (Q6).
