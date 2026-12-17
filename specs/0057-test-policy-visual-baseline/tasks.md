# Tasks

Mỗi task một PR vào `staging`, nhánh `codex/<task>`, lớp `feature`, `Spec: TESTPOLICY-0057`, sau khi spec `approved`. G10-T01 là chính PR spec này.

- [x] T002 (G10-T02) Viết chính sách test vào hướng dẫn. `depends: spec approved` — xong ở #2800 (`6421c342e`).
- [ ] T003 (G10-T03) Dựng bộ ảnh chụp mốc đợt 1 và job CI. `depends: G10-T02` — **hạ tầng tương đương đã có, 6 màn sản phẩm của đợt 1 chưa có** (đối chiếu 02/12/2026 ở H111, bảng dưới). Không đánh dấu xong.
- [ ] T004 (G10-T04) Mở rộng ảnh mốc cho màn G03/G07/G09 sẽ đổi. `depends: G10-T03` — chưa làm; phần UI-library/shell đã có từ UIBASE-0056, phần màn sản phẩm G03/G07/G09 còn nguyên.

## Đối chiếu T003/T004 với thực tế (H111, staging `bddf07ebe`, 02/12/2026)

Bộ ảnh hiện có đến từ UIBASE-0056 (G03-T04…T16, PR #2472 trở đi), không phải từ task T003 này: nó chụp **thư viện component và các shell chẩn đoán**, không chụp màn sản phẩm thật. 7 spec trong `frontend/tests/visual/*.spec.mjs`, `frontend/playwright.visual.config.js` (2 dự án `desktop-1280`, `phone-390`), 191 ảnh PNG dưới `frontend/tests/visual/__screenshots__/{desktop-1280,phone-390}/` (~11 MB), chạy ở bước "Kiểm ảnh chụp thư viện component" của `.github/workflows/next-native-browser.yml` (dòng ~866).

| Yêu cầu T003 / FR | Trạng thái | Bằng chứng / khoảng trống |
| --- | --- | --- |
| Config `playwright.visual.config.js` + spec + ảnh dưới `tests/visual/__screenshots__/` (FR-003, FR-004 phần hạ tầng) | **Tương đương** | Cùng đường dẫn; spec đuôi `.spec.mjs` (kế hoạch ghi `.js`), `snapshotPathTemplate` là `{projectName}/{arg}` (kế hoạch ghi thêm `{testFileName}`) |
| `fixtures.js` với `seedSession`/`routeApi` | **Còn thiếu** | Không có `frontend/tests/visual/fixtures.js`; các trang chụp là trang chẩn đoán mở bằng cờ build `AVER_ENABLE_UI_LIBRARY=1`, không cần đăng nhập hay chặn API |
| 6 màn đợt 1: `/grammar`, `/login`, `/home`, `/admin`, `/admin/listening/tests`, `/practice` | **Còn thiếu** | Không spec nào mở các đường dẫn này. Đang chụp: `/ui-library` (mọi mục), `/profile/v2-pilot` (LearnerShell), 4 trang pháp lý, StaffShell demo, FocusShell. `/vocabulary/flashcards/study` chỉ được mở để kiểm ranh giới cây CSS (`v2-boundary.spec.mjs`), không chụp |
| 4 dự án (1280 sáng/tối, 390 sáng/tối) | **Tương đương một phần** | Chỉ 2 dự án (1280, 390); chế độ tối bằng `page.emulateMedia({ colorScheme: 'dark' })` trong từng spec (`ui-library.spec.mjs`, `focus-shell.spec.mjs`), không có dự án riêng |
| Đồng hồ cố định `page.clock.setFixedTime`, mặt nạ vùng thời gian thực | **Còn thiếu** | Không spec nào gọi `setFixedTime`; hiện không cần vì trang chẩn đoán không hiện thời gian thực. Cần khi chụp màn sản phẩm |
| `fonts.ready`, `animations: 'disabled'`, `caret: 'hide'`, `maxDiffPixelRatio` | **Đã có** | Config: `maxDiffPixelRatio: 0.002`, `animations: 'disabled'`, `caret: 'hide'`; mỗi spec đợi `document.fonts.ready`; thêm `fonts.conf` cố định khử răng cưa |
| Chạy trong container `mcr.microsoft.com/playwright:v1.60.0-noble` (FR-006) | **Tương đương, khác cách** | Không dùng container: CI dùng Chromium Playwright đã ghim, chạy `ubuntu-24.04`; ảnh cục bộ sinh bằng `UI_LIBRARY_CHROMIUM` (chrome-headless-shell cùng bản) theo chú thích đầu `playwright.visual.config.js`. Spec 0057 ghi phiên bản Playwright 1.60.0, repo đã nâng 1.65.1 (H39, #2783) → kế hoạch cũ lệch phiên bản |
| Job CI `visual-baseline` riêng, advisory (FR-005) | **Khác thiết kế** | Không có `.github/workflows/visual-baseline.yml`. Bước chụp nằm **trong** job `Next-native browser regression`, mà job này là **kiểm tra bắt buộc** của nhánh `staging` (ruleset `staging`), nên khi bước này được kích hoạt, ảnh lệch chặn merge, không phải advisory. Kích hoạt theo đường dẫn: `frontend/tests/visual/**` (dòng ~77) và `frontend/playwright.visual.config.js` (dòng ~747) có trong bộ lọc `changes`; artifact diff có (dòng ~870–880, sau khi che và quét secret) |
| 24 ảnh (theo kế hoạch T03), chạy 3 lần 0 khác biệt (FR-004) | **Không áp dụng nguyên văn** | Bộ hiện có là 191 ảnh, CI chạy với `retries: 0`; chưa có bản ghi 3 lần liên tiếp riêng cho bộ này |
| Thử âm: đổi màu `admin-buttons.css` thì màn `/admin` đỏ (scenario 2) | **Còn thiếu** | `admin-buttons.css` không xuất hiện trong spec; không có ảnh `/admin`, nên thử âm theo mô tả không chạy được. |
| T004: ≥ 20 màn G03/G07/G09 × 4 dự án | **Còn thiếu** | Phần có: shell và thư viện (UIBASE-0056). Phần màn sản phẩm (16 đường dẫn học viên + 8 nhóm admin) chưa có ảnh nào |

Khoảng trống ghi thành đề xuất phiếu cho planner (không làm trong PR này):

1. **Ảnh mốc 6 màn sản phẩm đợt 1** (`/grammar`, `/login`, `/home`, `/admin`, `/admin/listening/tests`, `/practice`) với fixture API và đồng hồ cố định; quyết định cần Andy hoặc advisor: giữ trong job bắt buộc hiện tại hay tách job advisory như FR-005.
2. **Quyết định lệch FR-005**: bước chụp ảnh đang chặn merge trên `staging` (job bắt buộc). Hoặc sửa spec cho khớp thực tế, hoặc tách thành job advisory.
3. **Cập nhật số phiên bản** Playwright/container trong `plan.md` (1.60.0 → bản đang ghim) khi làm phiếu 1.
4. **Thử âm `admin-buttons.css`** chỉ làm được sau phiếu 1 (cần ảnh `/admin`).

Chi tiết (gói mục 6, chép nguyên):

### G10-T02 — Viết chính sách test vào hướng dẫn

- **Mục đích:** phiên mới biết test nào được viết.
- **Đầu vào:** `AGENTS.md` mục "Testing / verification expectations" (dòng ~201–209), `backend/tests/README.md`, `frontend/tests/e2e/README.md`, `.github/pull_request_template.md`, `docs/adr/ADR-005-test-retirement.md`.
- **Việc làm:**
  1. `AGENTS.md`: thêm tiểu mục "New tests" — được: gọi route/hàm với DB giả (mẫu: test dùng `monkeypatch.setattr(<module>, "supabase_admin", fake)`); import `frontend/lib/*.mjs` rồi gọi hàm; React qua `frontend/tests/react` (vitest + Testing Library); hành trình Playwright với fixture; ảnh chụp mốc; đọc JSON/YAML/TSV bằng parser để kiểm dữ liệu. Không: đọc `.py/.ts/.tsx/.js/.mjs/.css/.md` rồi `assert.match`/`in`. Test cũ đọc mã: giữ; khi đổi hành vi làm nó vỡ, thay bằng test hành vi trong cùng PR và ghi `docs/TEST_INVARIANT_LEDGER.md` (ADR-005).
  2. Thêm một dòng tương tự vào `backend/tests/README.md` và `frontend/tests/e2e/README.md` (link về `AGENTS.md`).
  3. `.github/pull_request_template.md`: thêm mục `## Tests` với ô `- [ ] New or changed tests assert behaviour, not source text (AGENTS.md › New tests).`
- **Đầu ra:** 1 PR (`feature`, `Spec: TESTPOLICY-NNNN`, map FR-001, FR-002).
- **Nghiệm thu:** `node --import ./frontend/tests/fixtures/legacy-html-retired/loader.mjs --test frontend/tests/staging-first-release-flow.test.mjs frontend/tests/workflow-path-coverage.test.mjs` qua; `cd backend && python -m pytest tests/test_validate_specs.py -q` qua (validator đọc thân PR theo các mục `## Problem`…; thêm mục mới không được phá) và `validate_specs.py --github-event` trên PR xanh.
- **Không làm:** không thêm test/lint kiểm chính sách (Q-a2).
- **Vướng mắc → cách gỡ:** `validate_specs.py` đòi mọi đường dẫn ngoài `specs/` đổi trong PR feature phải nằm trong `implementation=` của một FR → ghi `kind=manual; ref=…; implementation=<sha>:AGENTS.md,<sha>:.github/pull_request_template.md,…` trong thân PR theo mẫu PR.
- **Ước lượng:** 1 phiên · độ khó 1.

### G10-T03 — Dựng bộ ảnh chụp mốc đợt 1 và job CI

- **Mục đích:** có mốc so ảnh trước khi G03/G07/G09 đổi giao diện.
- **Đầu vào:** 5.1; `frontend/tooling/verify-next-responsive-flow.mjs`, `verify-admin-overview-flow.mjs`, `verify-admin-listening-tests-flow.mjs`, `supabase-session.mjs`, `admin-mfa-stub.mjs`, `next-native-fixture-api.mjs`; `frontend/tooling/README.md`; `.github/workflows/next-native-browser.yml` dòng 820–862 (cách CI build và khởi động).
- **Việc làm:**
  1. Tạo `frontend/tests/visual/fixtures.js`: hàm `seedSession(page, { role })` và `routeApi(page, handlers)` chép từ cách các flow trên làm (không import trực tiếp file flow vì flow chạy ngay khi import).
  2. Tạo `frontend/playwright.visual.config.js` và 6 spec ở 5.1 (một file `frontend/tests/visual/core.spec.js` là đủ).
  3. Sinh ảnh trong container (lệnh 5.1), chạy lại 3 lần không `--update-snapshots` → 0 khác biệt. Commit ảnh.
  4. Tạo `.github/workflows/visual-baseline.yml` theo 5.1.
  5. Thêm `frontend/test-results/visual/` vào `.gitignore` nếu chưa bị phủ.
- **Đầu ra:** 1 PR (`feature`, map FR-003…FR-006): config, spec, fixtures, 24 ảnh PNG, workflow.
- **Nghiệm thu:** trong container: `npx playwright test -c playwright.visual.config.js` → 24 passed, chạy 3 lần; thử âm: sửa tạm màu trong `public/css/aver-design/admin-buttons.css` → test `/admin` thất bại, khôi phục; CI job `visual-baseline` xanh trên PR; `node --import … --test frontend/tests/workflow-path-coverage.test.mjs frontend/tests/workflow-post-merge-gates.test.mjs frontend/tests/route-auth-guard-inventory.test.mjs` qua; BỘ KIỂM đầy đủ phía frontend (00 §5.3) qua.
- **Không làm:** không sửa `next-native-browser.yml`; không đặt job thành bắt buộc; không chụp production/staging thật.
- **Vướng mắc → cách gỡ:**
  - Ảnh macOS khác Linux → chỉ sinh ảnh trong container; ghi trong `frontend/tests/e2e/README.md` (hoặc README trong `tests/visual` nếu cần — ưu tiên file sẵn có) lệnh docker.
  - `route-auth-guard-inventory.test.mjs:206` quét mọi `playwright.*.js` để cấm điều hướng tới `/next-probe`, `/recorder-spike` → không nhắc hai route đó trong config/spec mới.
  - Server Component gọi API thật lúc render → phải đi qua fixture API (`AVER_API_BASE=http://127.0.0.1:3999`); trang nào fixture API không trả dữ liệu thì loại khỏi đợt 1 và ghi lý do.
  - Ảnh lệch 1–2 px do khử răng cưa → tăng `maxDiffPixelRatio` tới tối đa 0.005; lệch hơn nữa là bất ổn định thật, tìm nguồn (hoạt ảnh, font, thời gian).
  - Cỡ repo: 24 ảnh × ~150 KB; đợt 2 giữ dưới 15 MB tổng; chỉ chụp khung nhìn, không `fullPage`.
  - `workflow-post-merge-gates.test.mjs` liệt kê cổng phải chạy lại trên `main` theo tiêu chí "dựng lại toàn cây" → job advisory theo PR không thuộc danh sách; nếu test đòi, thêm trigger `push: branches: [main, staging]`.
- **Ước lượng:** 2 phiên · độ khó 4.

### G10-T04 — Mở rộng ảnh mốc cho màn G03/G07/G09 sẽ đổi

- **Mục đích:** mỗi màn sắp đổi có ảnh "trước".
- **Đầu vào:** danh sách màn trong `GOI-03-*.md`, `GOI-07-*.md`, `GOI-09-*.md` (cùng thư mục O); `frontend/tests/visual/*`.
- **Việc làm:** thêm spec theo nhóm (`learner.spec.js`, `admin.spec.js`, `public.spec.js`), tối thiểu 20 màn × 4 dự án; mỗi màn có trạng thái chính (dữ liệu đầy đủ) và một trạng thái rỗng nếu fixture cho phép.
- **Đầu ra:** 1–2 PR.
- **Nghiệm thu:** như T03 (3 lần 0 khác biệt); tổng dung lượng ảnh ghi trong PR.
- **Vướng mắc → cách gỡ:** gói khác chưa viết danh sách màn → lấy 16 đường dẫn học viên trong 00 §2.7 + 8 nhóm admin, ghi "chưa có danh sách từ gói X".
- **Ước lượng:** 2 phiên · độ khó 3.
