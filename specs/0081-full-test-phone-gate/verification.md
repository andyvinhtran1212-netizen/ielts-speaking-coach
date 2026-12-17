# Verification

## Requirement coverage

Trạng thái đối chiếu sau khi **PR `#2929` (`G11-T19`, `staging@4c8ebd73c368f6ac0c3f43ade030de2551c5bdf9`)** và **PR `#2931` (`G11-T20`, `staging@fa2bb7286bd6fde18aaac2a7e01022de5913b70c`)** merge vào `staging` (`0` thay đổi backend/DB). `T19` (`/tests`) và các lượt mở **đề mới** của `T20` là do QA báo đã kiểm live trên `staging` (smoke chung xác nhận đúng SHA triển khai, không thay ảnh/biên bản tay; ảnh QA nội bộ chờ bàn giao ngoài repo). Riêng **chuyển phần `Q28` sang Reading/Listening trong mock sitting đang chạy (`390px`) và biên nhúng tablet đúng `768px`** hiện mới có test CI dữ liệu giả lập và vẫn **chờ kiểm live** (không tính trong smoke chung 41 pass / 1 skip). `FR-055` giữ `PENDING` do standalone Reading/Listening `POST /attempts` chưa idempotent (`plan.md:31`: `CHƯA AN TOÀN`, tách sang `K-PHONEGATE-IDEMPOTENCY`).

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-050 | kind=test; ref=frontend/tests/react/exam-entry-gate.test.tsx (https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/47606342071/job/145945719118) | PASS |
| FR-051 | kind=test; ref=frontend/tests/full-test-device-gate.test.mjs (https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/47606342071/job/145945719118) | PASS |
| FR-052 | kind=test; ref=frontend/tests/react/exam-entry-gate.test.tsx (https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/47606342071/job/145945719118) | PASS |
| FR-053 | kind=test; ref=frontend/tests/react/exam-entry-gate.test.tsx (https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/47606342071/job/145945719118) | PASS |
| FR-054 | kind=test; ref=frontend/tests/react/full-test-phone-gate.test.tsx (https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/47600411229) | PASS |
| FR-055 | kind=report; ref=specs/0081-full-test-phone-gate/plan.md#L31 (Mock/Speaking idempotent verified; standalone Reading/Listening POST /attempts CHƯA AN TOÀN split to K-PHONEGATE-IDEMPOTENCY) | PENDING |
| FR-056 | kind=test; ref=frontend/tests/react/full-test-phone-gate.test.tsx (https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/47600411229) | PASS |

## Contract evidence

- **Client gate & CI fixture tests (`G11-T19` / `G11-T20`):** `frontend/tests/full-test-device-gate.test.mjs`, `frontend/tests/react/full-test-phone-gate.test.tsx`, `frontend/tests/react/exam-entry-gate.test.tsx` ([Frontend React / node --test, gồm exam-entry-gate](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/47606342071/job/145945719118)), và Playwright browser overflow ([Next-native browser regression](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/47606342012/job/145946025965)). Các ca `Q28` (chuyển phần sang Reading/Listening trong mock sitting đang chạy ở `390px`), biên nhúng tablet `768px` (`resolveOuterViewportWindow`), `Q29` (`alreadyRunning` từ `GET /api/mock-exams`), và thu nhỏ `1024 → 390` hiện dựa trên unit/CI test dữ liệu giả lập (chưa chứng minh bởi smoke chung 41 pass / 1 skip; `Q28` + biên `768px` **chờ kiểm live**).
- **Backend idempotency audit (`plan.md:31`, `FR-055`):**
  - Mock Exam (`POST /api/mock-exams/{code}/sittings`) & Speaking Full Test (`POST /api/sessions` `mode: 'test_full'`): GET trang không tạo lượt, POST tường minh và idempotent, `0` giữ AI credits lúc bắt đầu.
  - Reading standalone/share (`POST /api/reading/test/{test_id}/attempts`, `/share/{share_token}/attempts`) & Listening standalone (`POST /api/listening/tests/{test_id}/attempts`): GET `/boot` & `/in-progress` chỉ đọc, `0` AI credits lúc bắt đầu, nhưng hành vi backend hiện huỷ lượt cũ và mở UUID mới (`_abandon_open_attempts`, `CHƯA AN TOÀN`) — tách xử lý tại `K-PHONEGATE-IDEMPOTENCY` theo `plan.md:31`.

## Data evidence

- `0` migration DB (`specs/0081` không thêm hay sửa bảng/RPC; không sửa backend ở `#2929` và `#2931`).

## UI evidence

- **QA báo đã kiểm live trên `staging` (`https://staging.averlearning.com`, `2026-12-06`, `0` paid AI calls, `0` console/4xx/5xx; smoke chung xác nhận đúng SHA triển khai, ảnh chụp QA hiện lưu nội bộ chờ bàn giao công khai ngoài repo):**
  - `T19` (`staging@4c8ebd73c368f6ac0c3f43ade030de2551c5bdf9`, [smoke run 47600411229](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/47600411229), ảnh QA chờ bàn giao `AVER-TIEN-DO/evidence/0081-staging-qa/final_step_767.png`): QA báo `/js/runtime-config.js` trả `fullTestMinViewportPx: 768` và `/tests` chặn full test tại `390×844` kèm dòng phụ `lang="vi"`, mở lại nút vào thi tại `820×1180`.
  - `T20` — các lượt mở **đề mới** (`staging@fa2bb7286bd6fde18aaac2a7e01022de5913b70c`, [smoke run 47609675885](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/47609675885), ảnh QA chờ bàn giao `AVER-TIEN-DO/evidence/0081-staging-qa/final_step_858.png`): QA báo Reading full test (`AVR-READ-001`), Listening full test (`ee300001-0000-4000-8000-000000000001`), và Speaking Full Test (`/speaking?view=all` & `/tests`) đều chặn tại `390×844` với `0` POST tạo lượt và mở tại `820×1180`; mini test (`ILR-RDG-LSN-L01&from=mini-test`) vẫn vào bình thường tại `390×844`.
- **Chờ kiểm live (mới có CI dữ liệu giả lập, không thuộc smoke 41/1):** `Q28` chuyển phần sang Reading/Listening trong mock sitting đang chạy ở `390px` và biên nhúng tablet đúng `768px` (xem [Frontend React / node --test, gồm exam-entry-gate](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/47606342071/job/145945719118) & [Next-native browser regression](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/47606342012/job/145946025965)).

## Release evidence

- **Staging SHAs & CI links:**
  - `4c8ebd73c368f6ac0c3f43ade030de2551c5bdf9` (`PR #2929`, `G11-T19`, [Staging release smoke 47600411229](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/47600411229)).
  - `fa2bb7286bd6fde18aaac2a7e01022de5913b70c` (`PR #2931`, `G11-T20`, [Staging release smoke 47609675885](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/47609675885), [Frontend (node --test) / exam-entry-gate 145945719118](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/47606342071/job/145945719118), [Next-native browser regression 145946025965](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/47606342012/job/145946025965)).
- **Production verification:** Chưa promote `main` (mã client `0081` đã merge trên `staging`, còn `Q28` + biên `768px` chờ kiểm live và phần `FR-055` standalone Reading/Listening chờ `K-PHONEGATE-IDEMPOTENCY`).
