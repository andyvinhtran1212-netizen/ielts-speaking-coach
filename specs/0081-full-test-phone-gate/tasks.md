# Tasks

Mỗi task một PR vào `staging`, nhánh `claude/<thread>-<mã việc>` (nhóm Codex đã dừng 19/11), lớp `feature`, `Spec: PHONEGATE-0081`, sau khi spec `approved`.
G11-T03 là chính PR spec này. Số task = số nhiệm vụ trong gói.

- [x] T19 (G11-T19) Thư viện cổng, màn chặn và `/tests`. `PR #2929` merged `staging@4c8ebd73c368f6ac0c3f43ade030de2551c5bdf9`; live staging `D-021` PASS (`final_step_767.png`)
- [x] T20 (G11-T20) Nối cổng vào các phòng thi. `PR #2931` merged `staging@fa2bb7286bd6fde18aaac2a7e01022de5913b70c`; live staging `D-021` PASS (`final_step_858.png`; standalone Reading/Listening idempotency `CHƯA AN TOÀN` tách sang `K-PHONEGATE-IDEMPOTENCY`)

### Trạng thái hoàn tất & bàn giao trên `staging`
- **PR `#2929` (`G11-T19`) → `staging@4c8ebd73c368f6ac0c3f43ade030de2551c5bdf9`:** `full-test-device-gate.mjs`, `use-full-test-gate.ts`, `full-test-phone-block.tsx`, `full-test-narrow-notice.tsx`, `fullTestMinViewportPx: 768` trong `runtime-config.js`, nối `/tests`. Kiểm tra live staging `https://staging.averlearning.com` (`final_step_767.png`, `0` paid AI calls, `0` console/4xx/5xx): `/js/runtime-config.js` có `fullTestMinViewportPx: 768`, `/tests` chặn tại `390×844` và mở tại `820×1180`.
- **PR `#2931` (`G11-T20`) → `staging@fa2bb7286bd6fde18aaac2a7e01022de5913b70c`:** `ExamEntryGate`, `ExamRoomShell` + Speaking `/practice/session` `FullTestNarrowNotice`, cổng vào Mock Exam (`/mock-exam` + `Q29` `alreadyRunning`), Reading (`/reading/exam/session`), Listening (`/listening/test/session`), và Speaking Full Test (`/speaking`). Kiểm tra live staging (`final_step_858.png`, `0` paid AI calls, `0` console/4xx/5xx): Reading full test `AVR-READ-001`, Listening full test `ee300001-0000-4000-8000-000000000001`, và Speaking Full Test (`/speaking?view=all` & `/tests`) đều chặn tại `390×844` với `0` POST tạo lượt và mở tại `820×1180`, còn mini test `ILR-RDG-LSN-L01&from=mini-test` vẫn mở tại `390×844`. Phần `Q28`/`Q29` và shrink `1024 → 390` được phủ bằng unit/mocked React tests (`exam-entry-gate.test.tsx`); tạo lượt standalone Reading/Listening `CHƯA AN TOÀN` (`plan.md:31`, `_abandon_open_attempts` + `uuid4()` mới) tách riêng sang `K-PHONEGATE-IDEMPOTENCY` (`FR-055`).

Bảng phụ thuộc của cả gói và chi tiết từng nhiệm vụ (gói mục 6, chép nguyên):

| Mã | Tên | Phần | Phụ thuộc | Phiên | Độ khó |
|---|---|---|---|---|---|
| G11-T19 | Thư viện cổng + màn chặn (có dòng phụ tiếng Việt) + `/tests` | D | T03 | 1 | 3 |
| G11-T20 | Nối cổng vào các phòng thi cũ và `ExamRoom` | D | T19 | 1 | 3 |

### G11-T19 — Thư viện cổng, màn chặn và `/tests`
- Mục đích: 5.4 (module, hook, component); FR-050, 054.
- Đầu vào: tờ `ThanhPhanKhungTrang` mục 6, `ThiThu` ghi chú cuối; `frontend/public/js/runtime-config.js`.
- Việc làm: `full-test-device-gate.mjs` + test node `frontend/tests/full-test-device-gate.test.mjs` (767 → blocked, 768 → allowed, cấu hình 800 → 799 blocked, cấu hình hỏng → 768); hook; `full-test-phone-block.tsx` (có dòng phụ tiếng Việt `lang="vi"`, prop `viNote`), `full-test-narrow-notice.tsx`; thêm khoá `fullTestMinViewportPx` vào runtime config; nối vào trang `/tests` (nếu G07 đã có) hoặc trang danh sách thi thử hiện có (`(authed-full-test)` / `(authed-mock-exam)` — ghi rõ trong PR).
- Đầu ra: 1 PR.
- Nghiệm thu: test node + React pass; bước bấm: Chrome DevTools 390×844 mở trang danh sách thi thử → không có nút vào full test, thấy dòng Cảnh báo, nút vào mini test vẫn có; 820×1180 → có nút.
- Không làm: không đổi backend.
- Vướng mắc → cách gỡ: SSR không biết độ rộng → hook trả `measuring`, nút vào thi chỉ render sau đo (tránh nhấp nháy bằng chỗ giữ cùng kích thước); trình duyệt phóng to (zoom) làm `innerWidth` nhỏ hơn 768 trên máy tính → đúng là bị chặn (thước là CSS px), ghi vào trợ giúp.
- Ước lượng: 1 phiên · 3.

### G11-T20 — Nối cổng vào các phòng thi
- Mục đích: FR-050…053, 055 cho mọi lối vào ở 5.4.
- Đầu vào: các file trang ở 5.4; `GOI-08` mục 2 và 5.1 (`ExamRoom`).
- Việc làm: với mỗi lối vào: đặt `ExamEntryGate` bọc trước mọi effect tạo lượt; kiểm và ghi bảng trong PR: file · endpoint tạo lượt · tạo khi mở trang hay khi bấm · đã gate trước chưa; thêm `narrowDuringAttempt` → dải nhắc; journey trình duyệt hiện có cho từng trình chạy lại (`frontend/tooling/verify-*-flow.mjs` liên quan, theo bảng G08 mục 9).
- Đầu ra: 1 PR.
- Nghiệm thu: test React mỗi lối vào: độ rộng 390 → không có lời gọi `fetch` tới endpoint tạo lượt (mock fetch đếm 0); 1024 → có; mini test ở 390 → vào được (có lời gọi tạo lượt); lượt đang chạy rồi đổi 1024 → 390 → không điều hướng, không gọi submit, dải nhắc hiện.
- Không làm: không gate mini test, chế độ luyện, bài giao luyện, bài kiểm tra của khoá.
- Vướng mắc → cách gỡ: trình tạo lượt ngay trong render đầu (không phải effect) → tách lời gọi vào effect sau gate, kèm test cũ của trình phải xanh; endpoint tạo lượt không idempotent → ghi `CHƯA AN TOÀN`, báo người điều phối, không sửa backend ở PR này.
- Ước lượng: 1 phiên · 3.
