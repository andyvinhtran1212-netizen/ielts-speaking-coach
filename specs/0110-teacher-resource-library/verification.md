# Verification

## Requirement coverage

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-001 | `backend/tests/test_teacher_resources.py` cờ tắt thì mọi đường 404, 0 lệnh đọc | PASS |
| FR-002 | `backend/tests/test_teacher_resources.py` không quyền, hết hạn, thu hồi đều 403; `test_staff_guard_inventory.py` | PASS |
| FR-003 | `backend/tests/test_teacher_resources.py` 503 | PASS |
| FR-004 | `backend/tests/test_teacher_resources.py` `backend/tests/test_teacher_resources_schema.py` (Postgres 16 tạm) | PASS |
| FR-005 | `backend/tests/test_teacher_resources_schema.py` (Postgres 16 tạm): policy rộng vẫn không tới bucket | PASS |
| FR-006 | `backend/tests/test_teacher_resources.py` | PASS |
| FR-007 | `backend/tests/test_teacher_resources.py` ghi sổ lỗi thì 503, không có URL | PASS |
| FR-008 | `backend/tests/test_teacher_resources.py` | PASS |
| FR-009 | `backend/tests/test_teacher_resources.py` thay hỏng, dọn hỏng, hai admin cùng lúc | PASS |
| FR-010 | `backend/tests/test_teacher_resources.py` `backend/tests/test_teacher_resources_schema.py` (Postgres 16 tạm) | PASS |
| FR-011 | `backend/tests/test_teacher_resources.py` `backend/tests/test_teacher_resources_schema.py` (Postgres 16 tạm) | PASS |
| FR-012 | `backend/tests/test_teacher_resources.py` | PASS |
| FR-013 | `frontend/tests/react/teacher-resources.test.tsx` | PASS |
| FR-014 | `backend/tests/test_teacher_resources.py` `frontend/tests/react/teacher-resources.test.tsx` | PASS |
| FR-015 | `backend/tests/test_teacher_resources.py` | PASS |
| FR-016 | `backend/tests/test_account_data_inventory.py` `backend/tests/test_teacher_resources_schema.py` (Postgres 16 tạm) | PASS |

## Contract evidence

- OpenAPI/type drift: `frontend/types/api.d.ts` sinh lại bằng Python 3.11, không đổi kiểu cũ
- Backward compatibility: chỉ thêm đường và bảng mới, sau cờ tắt

## Data evidence

- Migration/schema query: áp hai lần, hoàn lại, áp lại trên Postgres tạm; staging và prod: PENDING
- Immediate state versus full reload: PENDING

## UI evidence

- Viewports/themes/input methods: 1280 px sáng, 390 px tối trên bản build cục bộ với API giả: không tràn ngang, không lỗi trang; staging: PENDING

## Release evidence

- Staging SHA and checks: PENDING
- Production verification: PENDING
