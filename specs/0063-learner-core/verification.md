# Verification

## Requirement coverage

Mọi dòng ở trạng thái `PENDING`: spec đang `draft`, chưa có dòng mã nào. Cột bằng chứng ghi bằng chứng **dự kiến**; khi mã merge, dòng đổi sang `PASS`/`MANUAL`/`N/A` theo mẫu ở `specs/_templates/verification.md`.

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-019 | kind=test; ref=planned backend pytest four state values in FR-019 order (T13) and React state cases (T14) | PENDING |
| FR-020 | kind=test; ref=planned React today-v2 heading N and N=0 copy (T14); pytest overdue/due-tomorrow counting in VN time and assigned_due_soon counted before the cap of 5 (T13) | PENDING |
| FR-021 | kind=test; ref=planned React next_lesson null hides card, present shows resume minute (T14) | PENDING |
| FR-022 | kind=test; ref=planned pytest assigned order and cap 5, later deadlines only in assigned_due_later (T13); React overdue first and exact-item href via my-class-model (T14) | PENDING |
| FR-023 | kind=test; ref=planned pytest expired resume dropped, cap 4 newest first, four mig-224 tables only (T13) | PENDING |
| FR-024 | kind=test; ref=planned React credits one total, two rows by_kind, legacy class code hides block, null hides block (T14) | PENDING |
| FR-025 | kind=test; ref=planned pytest new_results oldest-two-unseen, delivered-only Writing (T13); journey=staging scenario 5 | PENDING |
| FR-026 | kind=test; ref=planned pytest one part raises -> degraded; React one block broken, others render (T13, T14) | PENDING |
| FR-027 | kind=test; ref=planned React no_course state with fake data, trial line present/absent (T14); returned results below assigned work, above the invitation (item 1180) | PENDING |
| FR-028 | kind=test; ref=planned pytest needs_info carries supplement_by (T13); React order_pending card (T14); returned results below assigned work, above the order card (item 1180) | PENDING |
| FR-029 | kind=test; ref=planned React three banner values, expiring hidden when renewal order open (T14) | PENDING |
| FR-070 | kind=test; ref=planned pytest weeks_left with and without exam_date (T13); React goal line without exam date (T14) | PENDING |
| FR-071 | kind=test; ref=planned pytest _repeat_error_for None / fake error / raises -> null and degraded unchanged (T13) | PENDING |
| FR-072 | kind=test; ref=planned pytest four flag combinations on both DB branches (T05); journey=staging scenario 2 | PENDING |
| FR-073 | kind=test; ref=frontend/tests/auth-wire-model.test.mjs planned case missing field -> false not null; tests/test_auth_response_models.py (T05) | PENDING |
| FR-074 | kind=test; ref=planned pytest admin 200, learner 403, read-back after write (T05); journey=staging scenario 6 | PENDING |
| FR-075 | kind=screenshot; ref=planned /home before/after with flag off on staging (T14) | PENDING |
| FR-076 | kind=test; ref=planned pytest response_model shape and own-user filters (T13); git diff --exit-code frontend/types/api.d.ts | PENDING |
| FR-077 | kind=test; ref=planned React no 0/0, no bare dash, hidden blocks when source null (T14) | PENDING |
| FR-078 | kind=test; ref=planned pytest GET writes nothing, POST seen forward-only in (seen_until, seen_key) tuple order and own-row only; 3 results at one returned_at show 2, then 1, then 0 (T13); React seen call only after render (T14) + GET writes only via _visible_assignments ledger reconcile, every other table 0 writes (HOLD patch) | PENDING |
| FR-030 | kind=test; ref=planned React course-hub three tabs, n=0 without count, class tab hidden without class or when /course/class not live (T15) | PENDING |
| FR-031 | kind=test; ref=planned pytest student_course online order and other_products excluding owned slugs; React days_left, credits_left null hides line, commerce flag off hides buy links (T15) | PENDING |
| FR-032 | kind=test; ref=planned pytest archived class excluded and repractice [] before G04; React no class shows empty copy and /activate only when live (T15) | PENDING |
| FR-033 | kind=test; ref=planned React only-online collapses class group with aria-expanded, group never removed (T15) | PENDING |
| FR-034 | kind=test; ref=planned React lessons 404 or missing API shows "Bài học của khoá sẽ mở dần", 500 errors only the lesson block, no locked state, ?course= fallback (T15) | PENDING |
| FR-035 | kind=test; ref=planned React class-only router.replace to assigned tab target before rendering groups; degraded part does not redirect (T15) | PENDING |
| FR-036 | kind=test; ref=planned React exact grading-flow notes under each group (T15) | PENDING |
| FR-037 | kind=test; ref=planned React expired course label and renew button only with can_renew and labels module; 403 course_access_expired from 0064 lessons renders no lesson list and no load-error banner (T15) | PENDING |
| FR-079 | kind=test; ref=planned React practice-hub four cards in order via liveHref, resume error only on the resume block (T16) | PENDING |
| FR-080 | kind=test; ref=planned React tests-hub self-select rows per skill full and mini only, rows hidden when target not live, no four-skill self-select in any state (T16) | PENDING |
| FR-081 | kind=test; ref=planned React no assigned block when empty; self_paced line with total_minutes; partial skill set named; buttons per state (T16); pytest assigned_exams from list_open_exams and my_sittings (T16) | PENDING |
| FR-082 | kind=test; ref=planned pytest results order and stable cursor, band only for 40-question L/R, overall only for four-skill assigned mock via overall_readiness (T16); pytest mock sitting with four bands but status not released returns no band/overall/pending_skills in JSON, then released returns them (T16); React empty Overall cell has screen-reader label (T16) | PENDING |
| FR-083 | kind=test; ref=planned React 390px replaces full-test and assigned entry buttons with PHONEGATE-0081 warning, mini test keeps its button (T16) | PENDING |
| FR-084 | kind=test; ref=planned React credits.total 1 marks Writing full "Không đủ lượt" with CreditsEmptyNotice, credits null marks nothing (T16) | PENDING |
| FR-085 | kind=test; ref=planned pytest response_model shapes, caller-only filters, degraded vs missing source for student_course and student_tests (T15, T16) | PENDING |
| FR-086 | kind=test; ref=planned React flag off: /tests renders T12a page unchanged, /course and /practice replace URL with no new API call (T15, T16); registry guard test after /course and /practice go live | PENDING |
| FR-060 | kind=test; ref=planned React account-page two groups, one shared credit total with by-source lines, history label_vi and balance_after, no skill column, carry line, no "50%" (T17) | PENDING |
| FR-061 | kind=test; ref=planned React progress one row per skill with FR-077 rule, goal edit via PATCH /auth/profile, profile_update off makes fields read-only (T17) | PENDING |
| FR-062 | kind=test; ref=planned node help-search-model accent and case insensitive; React six fixed groups, no contact block before G05-T23 (T17) | PENDING |
| FR-063 | kind=test; ref=planned React account and profile have no consent toggle and make no consent call (T17) | PENDING |
| FR-064 | kind=test; ref=planned React profile-v2 login-events outcomes, is_current label, no location column, hidden on enabled=false or 500 (T17) | PENDING |
| FR-065 | kind=test; ref=planned React start-page skip writes onboarding_completed then /home, class learner skips direction step; node login-model first sign-in target (T17) | PENDING |
| FR-066 | kind=test; ref=planned React start-page makes no request whose URL contains consent (T17) | PENDING |
| FR-087 | kind=test; ref=planned React content_visible_until line present or absent on /account and /progress; 410 content_expired copy (T17) | PENDING |
| FR-088 | kind=test; ref=planned React mocked ChangeEmail rendered when its flag is on and absent when off; /auth/me re-read after change (T17) | PENDING |
| FR-089 | kind=test; ref=planned React data and deletion blocks hidden until G04-T18 API exists (T17) | PENDING |
| FR-090 | kind=test; ref=planned nonce and robots tests for the four new prefixes; React /profile flag off renders old tree; login-model flag on /start, off /onboarding (T17) | PENDING |
| FR-091 | kind=test; ref=planned React auth-provider inactive_open on /home renders the page; staging scenario 16 (T26) | PENDING |
| FR-092 | kind=test; ref=planned React auth-provider inactive_open on /course renders NeedsCourseScreen and the page never mounts (T26) | PENDING |
| FR-093 | kind=test; ref=planned node activation-gate missing learner_v2_enabled gives inactive and /login; unknown stays open (T26) + planned pytest runtime flags with a fake clock, sync and async: a failed read returns the last value read (on or off) for up to 600 s, off after that or when never read, and a healthy read of off still takes effect after 15 s (item 1306) | PENDING |
| FR-094 | kind=test; ref=planned pytest activation gate inventory with exactly two new exemptions, today for inactive queries no work tables, other learner route still 403, check-active flag field in both DB branches (T26) | PENDING |
| FR-095 | kind=test; ref=planned React assigned-v2 flag on draws new tree with course tabs, flag off draws MyClassWorkspace (T30a) | PENDING |
| FR-096 | kind=test; ref=planned pytest student_assigned four groups; React group order, empty groups hidden, overdue banner count (T30a) + reopened failed course work (course_action retake) groups as todo (HOLD patch) | PENDING |
| FR-097 | kind=test; ref=planned React button per action and hrefs via my-class-model; Writing band only when returned (T30a) | PENDING |
| FR-098 | kind=test; ref=planned React skill and state filters with counts, clear filter, query keeps selection (T30a) | PENDING |
| FR-099 | kind=test; ref=planned React accepting=false shows "Không còn nhận bài" and only the self-practice button (T30a) | PENDING |
| FR-100 | kind=test; ref=planned pytest self-practice route 404, 409, 422, 422 for vocab/grammar/course and for papers not open to self practice (exam_only, non-public, mock-reserved), launch params without class_assignment_item_id, zero writes, completion leaves item state unchanged (T30b) + stale row after class transfer 404, archived class still member 200, assigned_practice-only paper 422 (HOLD patch) | PENDING |
| FR-101 | kind=test; ref=planned pytest Speaking self-practice session goes through POST /sessions quota and charge_plan like any self practice (T30b) | PENDING |
| FR-102 | kind=test; ref=planned React repractice block hidden when empty, grading steps copy (T30a) | PENDING |
| FR-103 | kind=test; ref=planned pytest response_model shape, caller-only rows, degraded part, homework_stale passthrough, _visible_assignments unchanged (T30a) + unreconciled Reading hand-in lands in submitted group, only reconcile writes (HOLD patch) | PENDING |
| FR-104 | kind=test; ref=planned React review-v2 flag on draws LearnerShell tree, flag off draws the existing workspaces unchanged (T31) | PENDING |
| FR-105 | kind=test; ref=planned React "Chỉ câu sai" shows incorrect and unanswered only, ?only=wrong survives reload, all-correct copy (T31) | PENDING |
| FR-106 | kind=test; ref=planned React note box stops at 500 characters with counter, save error keeps the draft, anonymous attempt has no note box (T31) | PENDING |
| FR-107 | kind=test; ref=planned pytest review-notes upsert, delete on empty, 501 chars 422, other user's attempt 403, q_num outside the test 422, note visible on a new attempt of the same test (T31) | PENDING |
| FR-108 | kind=test; ref=planned pytest duplicate flag same attempt and question 409 already_flagged, parallel requests leave one row, report and rating unchanged (T31) | PENDING |
| FR-109 | kind=test; ref=planned pytest my_flagged_q_nums for the caller only; node feedback-widgets 409 turns the button to "Đã báo lỗi" (T31) | PENDING |
| FR-110 | kind=test; ref=planned PG migration test runs twice, raises when duplicate attempt-anchored flag rows exist, applies with several attempt-less practice flags by one learner, rollback drops both indexes; review_notes RLS denies anon and authenticated; archive script on a real duplicate fixture then preflight passes and both indexes build (T31, HOLD patch) | PENDING |
| FR-111 | kind=test; ref=planned React skill-hub flag on draws the shared hub for each of the four pages (`/reading?hub=1` for Reading), flag off draws the current page; `/reading` and `/reading?hub=1` flag off land on `/reading/test` (T25 / D-221) | PENDING |
| FR-112 | kind=test; ref=planned pytest resume per skill and starter only when nothing exists and admin set one; React starter copy and credit note (T25) | PENDING |
| FR-113 | kind=test; ref=planned pytest suggestions source order, cap 3, empty when no source (T25) | PENDING |
| FR-114 | kind=test; ref=planned pytest catalog groups with done null on first visit; React "Tất cả đề" link via liveHref (T25) | PENDING |
| FR-115 | kind=test; ref=planned pytest history five newest with grading source; React first-visit sentence, no empty table, no band (T25) | PENDING |
| FR-116 | kind=test; ref=planned React out-of-credits shows CreditsEmptyNotice under the title, other blocks unchanged (T25) + total 0 with metering metered shows the notice, not_metered and unknown do not (HOLD patch) | PENDING |
| FR-117 | kind=test; ref=planned React no "Cần Khoá" copy when access.blocked is false; blocked true renders screen 4 (T25) | PENDING |
| FR-118 | kind=test; ref=planned pytest response_model, caller-only data, 422 for an unknown skill, degraded per block (T25) | PENDING |
| FR-126 | kind=test; ref=planned pytest learner_starters admin-only write with reason and log, write-time paper check 422 starter_paper_unavailable, Writing before G08 422 starter_unsupported, read-time re-check hides the block (T25s) | PENDING |
| FR-119 | kind=test; ref=planned React class-sessions-v2 flag off replaces URL to /my-class, has_class false shows the Notice, third tab only when has_class (T30c) | PENDING |
| FR-120 | kind=test; ref=planned node class picker default and unknown ?class=, schedule formatting (same start, mixed starts, dow order); pytest /api/class/me instructor and weekly_schedule incl. null and malformed, read error → degraded class_meta; React header shows teacher, schedule and "Đã học n buổi", no room, end time or total sessions (T30c) | PENDING |
| FR-121 | kind=test; ref=planned node date labels around Vietnam midnight and the four default-session branches (T30c) | PENDING |
| FR-122 | kind=test; ref=planned node YouTube host allowlist; React null-url attachment row without the path, links open with noopener (T30c) | PENDING |
| FR-123 | kind=test; ref=planned pytest lesson_id on /api/student/assigned rows; node join by lesson_id, null lesson_id joins no session, block hidden when no row of the class has lesson_id (T30c) | PENDING |
| FR-124 | kind=test; ref=planned React one read per API on entry, degraded lessons or assignments fails only its block (T30c) + degraded ['class'] with an archived class renders no lessons, materials or homework, only the unverified-class notice with retry (HOLD patch) | PENDING |
| FR-125 | kind=test; ref=planned React no teacher-comment, course-test or ended-class copy; 390px list then session with back button (T30c) | PENDING |

## Kịch bản staging (gói 9.1 mục 1, 3, 3b, 3c, 8; 9.4)

Tài khoản QA và dữ liệu thử; không bật cờ cho học viên thật.

1. **Chỉ lớp.** Given QA có 2 bài quá hạn, 1 bài hạn ngày mai, cờ bật. When mở `/home`. Then "Hôm nay bạn có 3 việc", hai bài "Đã quá hạn" lên đầu, không thẻ "Bài tiếp theo", bài Writing mở đúng trình soạn.
2. **Tắt khẩn.** Given cờ bật cho QA. When tắt `runtime_flags('learner_v2')`, tải lại sau 15 giây. Then giao diện cũ.
3. **Một khối hỏng** (dữ liệu giả ở test React, không gây lỗi thật trên staging).
4. **Chưa có khoá / đơn chờ / hết lượt** (gói 3, 3b, 3c): chỉ chạy trên staging sau G07-T26 và G04 có dữ liệu thử; trước đó là test React với dữ liệu giả.
5. **Vừa có kết quả.** Given bài Writing thử của QA được trả. When mở `/home`, cuộn tới hết khối "Vừa có kết quả", rồi tải lại. Then lần đầu có khối, lần sau không.
6. **Bật cờ theo người.** Given admin. When bật rồi tắt cờ cho QA. Then `/auth/me` đổi đúng, tài khoản khác không đổi.

7. **Lộ trình** (bản sửa đổi 1). Given QA chỉ lớp, cờ bật. When mở `/course`. Then URL đổi sang trang bài được giao. Given QA chỉ online (khi G04 có dữ liệu thử). Then nhóm lớp thu gọn, dòng khoá có "còn X ngày"; ảnh 1280px và 390px.
8. **Thi thử** (bản sửa đổi 1). Given QA không được giao kỳ nào. When mở `/tests`. Then không có khối "Mock test được giao", không có đề bốn kỹ năng. Given QA được giao một kỳ thử trên staging (không thi trên production). Then dòng kỳ đúng trạng thái; ở 390px nút full test là dòng cảnh báo, mini test vẫn vào được.
9. **Tắt cờ ba trang mới** (bản sửa đổi 1). Given cờ tắt. When mở `/course`, `/practice`, `/tests`. Then về trang tạm như hôm nay, không có lời gọi API mới (xem tab mạng).

10. **Tài khoản và Hồ sơ** (bản sửa đổi 2). Given QA có lớp, cờ bật. When mở `/account`, `/profile`. Then đúng nhóm khoá, lượt một số chung; khối phiên đăng nhập hiện hoặc ẩn đúng theo G04-T16; ảnh 1280px và 390px.
11. **Lần đầu vào** (bản sửa đổi 2). Given tài khoản QA mới, cờ bật. When đăng nhập. Then tới `/start`, "Bỏ qua" về `/home`, lần sau không tới `/start`.
12. **Chưa kích hoạt** (bản sửa đổi 2, high-risk auth). Kịch bản 16 của spec trên staging, bằng tài khoản QA mới tạo; ghi SHA, giờ bật/tắt cờ; gọi một route học viên khác bằng token đó và ghi mã 403.

13. **Bài được giao** (bản sửa đổi 3). Kịch bản 17, 18 của spec trên staging với lớp thử; ảnh 1280px và 390px; ghi bảng nộp bài của giáo viên trước và sau khi tự luyện (không đổi).

14. **Xem lại bài làm** (bản sửa đổi 4). Kịch bản 19 của spec trên staging với lượt thử của QA; trước khi áp migration ghi kết quả truy vấn đếm dòng `flag` trùng (số, không nội dung); ảnh 1280px và 390px.

15. **Bốn hub kỹ năng** (bản sửa đổi 5). Kịch bản 20, 21 của spec trên staging; ảnh 1280px và 390px cho bốn hub ở trạng thái có dữ liệu, lần đầu và hết lượt (dữ liệu thử).

16. **Buổi học và tài liệu lớp** (bản sửa đổi 6). Kịch bản 22 của spec trên một lớp staging có buổi đã đăng (dữ liệu do admin nhập qua màn hiện có, anh gõ duyệt nếu cần ghi); ảnh 1280px và 390px.

## Contract evidence

- OpenAPI/type drift: `frontend/types/api.d.ts` sinh lại trong T05 và T13; CI typecheck `git diff --exit-code`.
- Backward compatibility: `/auth/me` thêm trường có default; frontend đọc mềm; `/api/student/home-summary` không đổi.

## Data evidence

- Migration/schema query: `SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name IN ('today_seen_at','today_seen_key');` trên staging sau khi áp (chỉ đọc).
- Immediate state versus full reload: tải lại `/home` cho cùng khối, trừ "Vừa có kết quả" theo FR-025.

## UI evidence

- Viewports/themes/input methods: 1280px và 390px cho bốn `state`, ba `banner`, một khối lỗi; bàn phím tới được mọi nút; cờ tắt so ảnh trước/sau.

## Release evidence

- Local verification (`origin/staging` @ `462a5bef23ab`, 03/12/2026; T05, T13–T15, T17, T25–T31 đã merge qua #2461/#2481/#2482/#2484/#2573/#2580/#2604/#2718; T16 giữ mở — mới merge `GET /api/student/tests` và `/practice`, còn `tests-hub-v2.tsx` trên `/tests` chưa triển khai):
  - Backend pytest (`tests/*abandon*`, `tests/*library*`, `tests/*learner_starter*`, gồm `test_learner_starters.py`): `354 passed, 33 skipped` (`33` skip trong `test_library_schema.py` do chưa cấu hình PostgreSQL cục bộ).
  - Vitest `0059/0061/0062/0063` (`9/9` files): `104/104` passed (`0` failed).
- Staging SHA and checks: PENDING (chờ áp migration `420–439` / `review_notes`, bật cờ `learner_v2` và nghiệm thu `NT` trên staging).
- Production verification: PENDING (sau promote với cờ tắt, `/home` của một tài khoản QA trên production giống trước — chỉ xem, không nộp bài).
