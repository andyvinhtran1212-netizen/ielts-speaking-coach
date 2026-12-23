# Partial approval decision — Đợt 1 (`D-913`)

- **Spec:** `SERVERCHECK-0046` (`specs/0046-quiz-server-check-key-release/spec.md`)
- **State:** **PARTIALLY APPROVED — CHỈ ĐỢT 1 ĐƯỢC DUYỆT.** Toàn bộ spec **chưa** được duyệt đầy đủ; `spec.md` giữ nguyên `status: draft`.
- **Approver:** Anh Andy (owner)
- **Decision references:** `D-913` (lời duyệt), `D-927` (giao mục `751`, 22:35 23/12/2026 VN)
- **Task code:** `QUIZ-SERVER-CHECK-PHASE1` (mục `751`)

## Lời duyệt nguyên văn (`D-913`)

> duyệt spec 0046 đợt 1: máy chủ chấm quiz tự học (T001, T002, T003, T005, T006)

## Phạm vi ĐƯỢC duyệt (Đợt 1)

- Chỉ các task: **`T001`, `T002`, `T003`, `T005`, `T006`** (phạm vi FR tương ứng: `FR-001`–`FR-005`, `FR-009`, `FR-010`, `FR-016`).
- `0` migration (KHÔNG gồm bước `A0`), `0` AI, `0` biến môi trường, `0` cờ.
- Phân công & thứ tự:
  - Bước 1 (chỉ viết từ sau `30/12`): `T001`, `T002`, `T003` (Antigravity); `T005` (xưởng, sau `T003`).
  - **`T006` là PR riêng** (Antigravity), bỏ đáp án khỏi gói đề và bật cổng `quiz_contract`, **chỉ promote lên prod ở lần promote SAU lần có `T005`** (gộp chung sẽ làm tab đang mở bị kẹt).
- Giới hạn hiệu lực cần ghi rõ trong thân PR: **đợt 1 chỉ giấu đáp án, chưa chống việc tự sửa điểm (`T004`, đợt 2).** Tác dụng trọn vẹn khi đáp án quiz cũng ra khỏi repo công khai.

## Phạm vi KHÔNG được duyệt (Đợt 2 — giữ nguyên `draft`)

- **`T011`** (migration `A0`: `<next>_course_answer_after_seal_guard.sql`, `FR-008` functions, `FR-017`, `FR-018`)
- **`T004`** (server grading everywhere, `FR-006`–`FR-008`)
- **`T007`** (one-sitting key release & withheld correctness totals, `FR-011`, `FR-012`, `FR-019`)
- **`T008`** (verdict collection, seal & scoring policy, `FR-013`–`FR-015`)
- Mọi phần khác của đợt 2 và link mp3 có hạn.

## Ghi nhận về cổng kiểm spec (`backend/scripts/validate_specs.py`)

- `validate_specs.py` hiện **không hỗ trợ duyệt một phần**:
  - `ALLOWED_STATUSES = {"draft", "approved", "implementing", "verified", "shipped", "superseded"}`
  - `IMPLEMENTABLE_SPEC_STATUSES = {"approved", "implementing", "verified", "shipped"}`
- `validate_repository` cho phép thêm tệp `approval-decision.md` và cập nhật `rollout.md`/`tasks.md` khi `spec.md` giữ `status: draft`.
- Tuy nhiên, `validate_pull_request` bắt buộc mọi PR nêu `Spec: SERVERCHECK-0046` (kể cả PR tài liệu, vì `risk: high` ép `Change class: high-risk`) phải thấy `spec.md` trên cả head và `base_sha` có `status` nằm trong `IMPLEMENTABLE_SPEC_STATUSES`, đồng thời `_git_requirement_approval_commit` đòi lịch sử `git` của chính `spec.md` đạt trạng thái này.
- Vì vậy **KHÔNG** tự chuyển `spec.md` sang `status: approved`; chờ xưởng/anh Andy chốt cách xử lý cổng spec cho đợt 1 trước khi mở PR mã.
