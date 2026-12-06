# Verification

## Requirement coverage

Trạng thái đối chiếu sau khi **PR `#2929` (`G11-T19`, `staging@4c8ebd73c368f6ac0c3f43ade030de2551c5bdf9`)** và **PR `#2931` (`G11-T20`, `staging@fa2bb7286bd6fde18aaac2a7e01022de5913b70c`)** merge vào `staging` và nghiệm thu live `D-021` (`0` thay đổi backend/DB). Riêng `FR-055` giữ `PENDING` do phần tạo lượt standalone Reading/Listening chưa idempotent (`plan.md:31`: `CHƯA AN TOÀN`, tách nhiệm vụ backend `K-PHONEGATE-IDEMPOTENCY`).

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-050 | kind=test; ref=frontend/tests/react/exam-entry-gate.test.tsx | PASS |
| FR-051 | kind=test; ref=frontend/tests/full-test-device-gate.test.mjs | PASS |
| FR-052 | kind=test; ref=frontend/tests/react/exam-entry-gate.test.tsx | PASS |
| FR-053 | kind=test; ref=frontend/tests/react/exam-entry-gate.test.tsx | PASS |
| FR-054 | kind=test; ref=frontend/tests/react/full-test-phone-gate.test.tsx | PASS |
| FR-055 | kind=report; ref=specs/0081-full-test-phone-gate/plan.md#L31 (Mock/Speaking idempotent verified; standalone Reading/Listening POST /attempts CHƯA AN TOÀN split to K-PHONEGATE-IDEMPOTENCY) | PENDING |
| FR-056 | kind=test; ref=frontend/tests/react/full-test-phone-gate.test.tsx | PASS |

## Contract evidence

- **Client gate & tests (`G11-T19` / `G11-T20`):** `frontend/tests/full-test-device-gate.test.mjs`, `frontend/tests/react/full-test-phone-gate.test.tsx`, `frontend/tests/react/exam-entry-gate.test.tsx` (13 tests, dùng API mocks; phủ `Q28` resume/chuyển phần trên `sitting` đang mở ở `<768px` qua `GET /api/mock-exams/sittings/{sittingId}` và `Q29` `alreadyRunning` cho kỳ thi xếp lịch via read-only `GET /api/mock-exams`).
- **Backend idempotency audit (`plan.md:31`, `FR-055`):**
  - Mock Exam (`POST /api/mock-exams/{code}/sittings`) & Speaking Full Test (`POST /api/sessions` `mode: 'test_full'`): GET trang không tạo lượt, POST tường minh và idempotent, `0` giữ AI credits lúc bắt đầu.
  - Reading standalone/share (`POST /api/reading/test/{test_id}/attempts`, `/share/{share_token}/attempts`) & Listening standalone (`POST /api/listening/tests/{test_id}/attempts`): GET `/boot` & `/in-progress` chỉ đọc, `0` AI credits lúc bắt đầu, nhưng hành vi backend hiện huỷ lượt cũ và mở UUID mới (`_abandon_open_attempts`, `CHƯA AN TOÀN`) — tách xử lý tại `K-PHONEGATE-IDEMPOTENCY` theo `plan.md:31`.

## Data evidence

- `0` migration DB (`specs/0081` không thêm hay sửa bảng/RPC; không sửa backend ở `#2929` và `#2931`).

## UI evidence

- **Live staging `D-021` (`https://staging.averlearning.com`, `2026-12-06`, `0` paid AI calls, `0` console/4xx/5xx):**
  - `staging@4c8ebd73c368f6ac0c3f43ade030de2551c5bdf9` (`#2929`, `final_step_767.png`): `/js/runtime-config.js` trả `fullTestMinViewportPx: 768`; `/tests` chặn full test tại `390×844` kèm dòng phụ `lang="vi"` và mở lại nút vào thi tại `820×1180`.
  - `staging@fa2bb7286bd6fde18aaac2a7e01022de5913b70c` (`#2931`, `final_step_858.png`): Reading full test (`AVR-READ-001`), Listening full test (`ee300001-0000-4000-8000-000000000001`), và Speaking Full Test (`/speaking?view=all` & `/tests`) đều chặn tại `390×844` với `0` POST tạo lượt và mở tại `820×1180`; mini test (`ILR-RDG-LSN-L01&from=mini-test`) vẫn vào bình thường tại `390×844`.
- **Unit/mocked UI states:** `Q28` (sitting đang chạy ở `<768px`), `Q29` (`alreadyRunning`), và thu nhỏ `1024 → 390` hiện `<FullTestNarrowNotice>` không che bài được kiểm tra bằng mocked Vitest (`exam-entry-gate.test.tsx`) và Playwright listening overflow (`verify-listening-player-overflow-flow.mjs`).

## Release evidence

- **Staging SHAs:** `4c8ebd73c368f6ac0c3f43ade030de2551c5bdf9` (`PR #2929`, `G11-T19`), `fa2bb7286bd6fde18aaac2a7e01022de5913b70c` (`PR #2931`, `G11-T20`).
- **Production verification:** Chưa promote `main` (`0081` hoàn tất phạm vi client trên `staging`, phần `FR-055` standalone Reading/Listening chờ `K-PHONEGATE-IDEMPOTENCY`).
