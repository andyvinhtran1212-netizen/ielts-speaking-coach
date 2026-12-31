# Verification

## Requirement coverage

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-001 | `backend/tests/test_teacher_resources.py` cờ tắt thì mọi đường 404, 0 lệnh đọc | PASS |
| FR-002 | `backend/tests/test_teacher_resources.py` tài khoản chưa kích hoạt qua cổng thật, bị khoá, chờ xoá, instructor không có quyền; `frontend/tests/auth-activation-gate.test.mjs` `frontend/tests/login-next-model.test.mjs` | PASS |
| FR-003 | `backend/tests/test_teacher_resources.py` 503 | PASS |
| FR-004 | `backend/tests/test_teacher_resources.py` `backend/tests/test_teacher_resources_schema.py` (Postgres 16 tạm) | PASS |
| FR-005 | `backend/tests/test_teacher_resources_schema.py` (Postgres 16 tạm): policy rộng vẫn không tới bucket | PASS |
| FR-006 | `backend/tests/test_teacher_resources.py` (hạn token, cache 0); hành vi CDN: chưa đo, chờ staging | PENDING |
| FR-007 | `backend/tests/test_teacher_resources.py` ký lỗi không có dòng sổ, ghi sổ lỗi không có URL | PASS |
| FR-008 | `backend/tests/test_teacher_resources.py` | PASS |
| FR-009 | `backend/tests/test_teacher_resources.py` `backend/tests/test_teacher_resources_schema.py` (Postgres 16 tạm) hai lượt thay chồng nhau, mất phản hồi, dọn hỏng | PASS |
| FR-010 | `backend/tests/test_teacher_resources.py` `backend/tests/test_teacher_resources_schema.py` (Postgres 16 tạm) | PASS |
| FR-011 | `backend/tests/test_teacher_resources.py` `backend/tests/test_teacher_resources_schema.py` (Postgres 16 tạm) | PASS |
| FR-012 | `backend/tests/test_teacher_resources.py`; đường đã cấp trước khi gỡ: chưa đo, chờ staging | PENDING |
| FR-013 | `frontend/tests/react/teacher-resources.test.tsx` | PASS |
| FR-014 | `backend/tests/test_teacher_resources.py` từ chối trường nguồn; `frontend/tests/react/teacher-resources.test.tsx` | PASS |
| FR-015 | `backend/tests/test_teacher_resources.py` | PASS |
| FR-016 | `backend/tests/test_account_data_inventory.py` `backend/tests/test_teacher_resources_schema.py` (Postgres 16 tạm) cột người thao tác để trống, dòng quyền và sổ bị xoá | PASS |

## Contract evidence

- OpenAPI/type drift: `frontend/types/api.d.ts` sinh lại bằng Python 3.11, không đổi kiểu cũ
- Backward compatibility: chỉ thêm đường và bảng mới, sau cờ tắt

## Data evidence

- Migration/schema query: áp hai lần, hoàn lại, áp lại trên Postgres 16 tạm; cùng tệp 545 theo cả hai thứ tự cho kết quả như nhau; Postgres 17: PENDING; staging và prod: PENDING
- Immediate state versus full reload: PENDING

## UI evidence

- Viewports/themes/input methods: 1280 px sáng, 390 px tối trên bản build cục bộ với API giả: không tràn ngang, không lỗi trang; staging: PENDING

## Release evidence

- Staging SHA and checks: PENDING
- Production verification: PENDING
