# Verification

## Requirement coverage

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-001 | kind=test; ref=frontend/tests/reading-native/*.spec.js with flag off (unchanged) + write-flows reading-exam-* writes identical | PENDING |
| FR-002 | kind=check; ref=node frontend/tooling/verify-write-flows.mjs (same writes both flag branches) | PENDING |
| FR-003 | kind=test; ref=frontend/tests/reading-native/exam-room.spec.js (no email in DOM, title and passage label) | PENDING |
| FR-004 | kind=test; ref=frontend/tests/reading-native/exam-room.spec.js (390px full test shows block and no attempt POST; mini test works) | PENDING |
| FR-005 | kind=test; ref=frontend/tests/reading-native/exam-room.spec.js (start new attempt dialog, no dialog event; expired attempt prestart shows only "Start a new attempt", no Resume, no confirm) + backend/tests/test_reading_abandon_attempt.py (submit_deadline_passed matches the submit 422 boundary) | PENDING |
| FR-006 | kind=test; ref=frontend/tests/reading-native/exam-room.spec.js (drag to 64%, reload keeps ratio) | PENDING |
| FR-007 | kind=test; ref=frontend/tests/reading-native/exam-room.spec.js (navigator by passage, one flag control, flags restore on resume) | PENDING |
| FR-008 | kind=test; ref=frontend/tests/react/exam-room-questions.test.tsx (answer strings equal current Reading renderer) | PENDING |
| FR-009 | kind=test; ref=frontend/tests/reading-native/exam-room.spec.js (Saved at HH:MM, retry on failed) | PENDING |
| FR-010 | kind=test; ref=frontend/tests/reading-native/exam-room.spec.js (blank list; page.clock time up while typing; confirmed only after submit ack or re-read; offline at 0 queues auto-submit; 5-minute grace copy) | PENDING |
| FR-011 | kind=test; ref=frontend/tests/reading-native/exam-room.spec.js (leave flushes, unsaved count) | PENDING |
| FR-012 | kind=test; ref=backend/tests/test_reading_abandon_attempt.py + exam-room.spec.js (abandon runs under _learner_write with _attempt_write_keys like submit, abandon self-selected only, deadline checked in the UPDATE, started-before-written-after-deadline 409, concurrent submit/abandon one winner, 404/409 cases, excluded from results/history/progress) | PENDING |
| FR-013 | kind=test; ref=frontend/tests/reading-native/exam-room.spec.js (offline → online) | PENDING |
| FR-014 | kind=test; ref=frontend/tests/reading-native/exam-room.spec.js (401 on PATCH, URL unchanged, local copy keyed by ownerKey, resend only answers whose server value still equals baseValue after same-account sign-in, including an unchanged value with an advanced updated_at; a changed server value keeps the server copy; a record without baseValue asks, other account cannot see it) | PENDING |
| FR-015 | kind=test; ref=frontend/tests/reading-native/exam-room.spec.js (two tabs; old tab flushes before releasing the lock; no lock in 5 s keeps new tab read-only) | PENDING |
| FR-016 | kind=check; ref=node frontend/tooling/verify-mock-exam-flow.mjs (mock-flush answered with flag on) | PENDING |
| FR-017 | kind=test; ref=frontend/tests/reading-native/exam-room.spec.js (admin_preview no PATCH, no submit) | PENDING |
| FR-018 | kind=test; ref=frontend/tests/reading-native/exam-room.spec.js (highlight and note survive reload) | PENDING |
| FR-019 | kind=journey; ref=exam-room.spec.js Playwright dialog listener count = 0 | PENDING |
| FR-020 | kind=test; ref=frontend/tests/reading-native/exam-room.spec.js (analytics events surface=reading, no answers) | PENDING |
| FR-021 | kind=test; ref=frontend/tests/reading-native/exam-room.spec.js (offline past limit+5 min → submit 422 → expired_unsubmitted copy, no "submitted", local copy deleted) | PENDING |
| FR-022 | kind=test; ref=frontend/tests/reading-native/exam-room.spec.js (locked test: in-page password, sessionStorage key reading-pw:{testId}, wrong password message, dialog = 0; flag off keeps window.prompt) | PENDING |

Đối chiếu với GOI-08: FR-08-030 → FR-001, 002, 016, 017; FR-08-031 → FR-005; FR-08-041
(phần Reading) → FR-012; FR khung áp cho Reading (EXAMROOM-0066) → FR-003, 004, 006…011,
013…015, 018…020.

## Contract evidence

- OpenAPI/type drift: một route mới `POST /api/reading/test/attempts/{attempt_id}/abandon`;
  `frontend/types/api.d.ts` sinh lại trong PR T003. Mọi route khác không đổi.
- Backward compatibility: cờ tắt thì giao diện và request như hôm nay; route mới chỉ được
  gọi từ nhánh cờ bật.

## Data evidence

- Migration/schema query: không có migration. Sau T004 trên staging:
  `SELECT status, count(*) FROM reading_test_attempts WHERE user_id = '<qa>' GROUP BY 1;`
- Immediate state versus full reload: Scenario 2 và FR-007 (cờ xem lại khôi phục sau tải lại).

## UI evidence

- Viewports/themes/input methods: ảnh 1280/768/390 (full test 390 là màn chặn), giao diện
  Tối của người dùng vẫn ra phòng thi sáng; bàn phím cho tay nắm, dải câu, hộp.

## Release evidence

- Local verification (`origin/staging` @ `462a5bef23ab`, 03/12/2026; T001–T003 đã merge qua #2774/#2775/#2807/#2820/#2829/#2831/#2837/#2844/#2846/#2847/#2857/#2871/#2874):
  - Vitest `0066..0073` (`25/25` files, kèm `library-frame.test.tsx` = `26/26`, gồm `reading-exam-room*.test.tsx`): `458/458` passed (`452/452` cho riêng `0066..0073`).
  - `node --test` (`exam-room-*.test.mjs` + `writing-draft*.test.mjs`): `89/89` passed (`0` failed, `0` skipped).
  - Backend pytest (`tests/*abandon*`, `tests/*library*`, `tests/*learner_starter*`, gồm `test_reading_abandon_attempt.py`): `354 passed, 33 skipped` (`33` skip trong `test_library_schema.py` do chưa cấu hình PostgreSQL cục bộ).
- Bổ sung 22/12/2026 (mục 501), trên bản build production cục bộ, API giả lập:
  - Suite `reading-native`: cờ `reading` bật (`READING_EXAM_ROOM_FLAG=on`) `147` passed, `5` skipped; cờ tắt `143` passed, `5` skipped (chạy trước khi đổi nhãn "Part" thành "Passage" ở đầu cột câu hỏi của phòng mới). `verify-mock-exam-flow.mjs` `47/47`.
  - Ca mới: gõ lúc mất mạng rồi tải lại; gõ trong lúc chờ lưu rồi rời trang; bắt đầu ở phòng cũ rồi làm tiếp ở phòng mới; thi thử khi `mock` tắt còn `reading` bật (mất mạng, hết giờ thì lưu câu cuối và nộp đúng một lần, rồi sang phần kế).
  - Sửa một lỗi FR-014: phòng chưa ghi bản sao cục bộ khi `pagehide`, nên câu gõ lúc mất mạng bị mất khi tải lại. Bỏ bản sửa thì hai ca tải lại trượt.
  - Sửa READING-ROOM-OPTIONS-GAP-1, phần cỡ chữ: lựa chọn Text size có tác dụng trở lại (16/17/19 px như phòng cũ), kể cả đề đủ 3 phần và thi thử. Nhãn có px cứng ở phòng cũ (hướng dẫn 16 px, số câu 14 px) giữ nguyên.
  - FR-018, phần Note: chưa có trong phòng mới, để sau, chưa đạt.
- Bổ sung 23/12/2026 (mục 560, READING-ROOM-NOTE-1), bản build production cục bộ, API giả lập:
  - FR-018, phần Note: đã có trong phòng mới. `tests/react/reading-room-notes.test.tsx` và `tests/reading-native/exam-room-notes.spec.js` (1720, 1280, 768, 640, 390, 320, khung thi thử).
  - Khác FR-032 gốc (30 ngày): tô chữ và ghi chú của phòng Reading ở trong phiên, xoá khi nộp; câu này đã thêm vào FR-032.
  - Thiếu CSS Highlight API (Safari trước 17.2): vẫn ghi chú được, chỗ ghi chú có số nhỏ. Tô chữ bằng `<mark>` theo FR-030 chưa làm, là phần còn nợ từ trước.
  - Chưa kiểm: chọn chữ và bàn phím trên iPhone thật, Safari, trình đọc màn hình, staging.
- Staging SHA and checks: PENDING (chờ bật cờ `exam_room=on` cho `reading` và chạy `NT` trên staging).
- Production verification: PENDING (chỉ sau khi anh Andy cho bật).
