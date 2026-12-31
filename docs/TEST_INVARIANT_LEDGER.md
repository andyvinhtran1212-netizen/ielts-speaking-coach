# TEST INVARIANT LEDGER — Frontend Migration to Next.js

**Closed to new entries since 2026-12-29.** Add one file per item in [`docs/test-invariants/`](test-invariants/README.md).

**Status:** DRAFT (2026-07-13, requires human review before Gate A)  
**Historical scope (2026-07-13):** Cataloged 225 frontend test files (214 node:test + 4 Playwright e2e + 7 archived); not a current total.
**Method:** Section 11.4 (test retirement rule) + sections 7.4/B7 (ledger backbone)  
**Baseline commit:** `3f031d17` (HEAD) + 11 commits after `9047e09f`  

> **Note to reviewers:** This is a clerical inventory. Each entry is a **suggestion** for migration disposition based on test type, not a commitment. Disposition changes per architectural decision in Phase 1 (ADR-001/002/etc.) and Route Ledger priority. Entries formerly marked **UNCLEAR** were re-read and finalized 2026-07-14 (durable invariant + disposition per row; see "## UNCLEAR resolution" appendix at the end).

---

## Current retirement checkpoint — 2026-09-10

ADR-005 still requires per-invariant replacement or reviewed retirement. The
July CI counts below are historical: CI now runs both `frontend/tests/*.test.mjs`
and `frontend/tests/*.test.js` globs, including new files. Do not use historical
"not in CI" or "retire-immediately" labels as deletion approval.

Pricing was revalidated against current source. The Next owner
`frontend/app/(marketing)/pricing/page.tsx` deliberately redirects to `/` before
launch. `pricing-next-behavior.test.mjs` now protects this native contract without
reading public Pricing or landing HTML, including execution of the actual page
with Next's redirect implementation. `verify-pricing-redirect-flow.mjs` remains
the HTTP boundary check. The old Pricing controls and landing assertions now
characterize immutable snapshots in `gate-f-pricing-fixtures.test.mjs`, not
mutations of public HTML; all `pricing-redesign.test.mjs` assertions
remain against hash-pinned, non-public HTML/CSS. Dormant launch content is
preserved, not discarded or approved for launch.

The live HTML sentinel is intentionally superseded by server interception:
`/pricing.html` permanently redirects to `/pricing`, whose Next owner returns
307 to `/`; `/index.html` permanently redirects to `/`. These rules are emitted
by `next.config.ts` before public-file serving and are guarded by the compiled
config and 139-rule golden tests in `gate-f-retirement-redirects.test.mjs`.
Both HTML URL redirects were also verified with production GET requests.

PUBLICSITE-0059 G05-T16 changed the `/pricing` contract on purpose: with the
build flag `AVER_PUBLIC_COMMERCE='1'` the Next owner now answers 307 to
`/courses`; with it off (default) it still answers 307 to `/`.
`pricing-next-behavior.test.mjs` replaced its single `redirect('/')` source
assertion and single-target execution test with per-flag execution tests of the
real page (off values undefined/''/'0'/'true' → `/`, '1' → `/courses`) plus a
verifier test for both targets, and its ledger-row regex follows the new row
text. `verify-pricing-redirect-flow.mjs` takes the expected target from
`AVER_PUBLIC_COMMERCE`.

The two dedicated suites also pass in an isolated checkout without `public`.
Wave 5 also moves only the Pricing inputs in the shared anti-flash, theme and
payment-copy suites to the same archive; all 209 cases and other source reads
remain. A separate isolated execution proves those suites pass without public
Pricing, then each detects a deliberately broken current HTML source copy. These
Pricing assertions are historical, not theme/copy requirements on the redirect-only
native route. Source-inventory, CSS-budget and generic scan consumers still need
disposition before physical retirement. No test was deleted or skipped and no
public file was removed. See [wave 4 mapping](audits/GATE_F_PRICING_TEST_DECOUPLING_2026-09-10.md)
and [wave 5 mapping](audits/GATE_F_PRICING_SHARED_TESTS_2026-09-10.md).

Wave 6 replaces the SITE_OVERVIEW physical-HTML denominator with product App
Router pages. Replaying the old walker proved it counted just seven root HTML
files because the pages directory is a symlink; it also explicitly excluded
app. The unchanged 85% floor now measures 130 native route patterns, with all
130 documented. The original nine obligations remain: dead-reference guard,
coverage floor, README link and six canonical spine surfaces. Historical HTML
mentions are checked against durable redirect identities and native owners,
not physical files. The real sentinel runs in isolation without any public or
legacy tree; helper regressions cover dead routes and misleading denominators.
See [wave 6 mapping](audits/GATE_F_NATIVE_SITE_OVERVIEW_2026-09-10.md).

Wave 7 aligns six redirect-test consumers and the central redirect suite with
the durable URL manifest, and separates replacement identities from physical
HTML totals in the status test. The physical-set freeze is retained as its own
test. A source-only candidate-removal rehearsal now fails only that freeze and
the intentionally stale Pricing CSS budget, rather than aborting unrelated
suites. Six generated Pricing scan cases would disappear after deletion; their
three historical UI obligations are explicitly identified, not silently marked
replaced. No physical deletion or scanner retirement is approved by this wave.
See [wave 7 mapping and evidence](audits/GATE_F_PRICING_RETIREMENT_REHEARSAL_2026-09-10.md).

See [wave 3 asset audit](audits/GATE_F_ASSET_AUDIT_2026-09-10.md) for the current
read-only inventory; it grants no deletion approval.

## `/login` narrow G03 layout terminology update — 2026-12-23 (277 PR 2a + 511 · D-458, D-593, D-598)

`277 PR 2a` intentionally replaced the two-column `.lx-pitch` aside (which displayed the six skill summary rows) with the narrow single-column G03 login card plus `PublicFooter` (with `SiteOperatorFooterSlot`, mocked as `() => null` in jsdom just like `login-activation-contact.test.tsx`, so `/login` now renders two `"Liên hệ"` links pointing to `/contact`: one in `main`'s `nav[aria-label="Hỗ trợ và khoá học"]` and one in `footer`'s `nav[aria-label="Chân trang"]`).

| Updated test (`frontend/tests/react/vi-terminology-s077.test.tsx`) | What changed | Invariants preserved |
|---|---|---|
| `/login shows Vietnamese copy and "Mã kích hoạt" / "mã kích hoạt" without "Access Code"` | Retired the 5 assertions for the removed `.lx-pitch` skill tags (`Phản hồi bài viết`, `Đọc hiểu học thuật`, `Luyện nghe theo đoạn`, `Wiki & bài tập`, `Thẻ từ theo chủ đề`); scoped `"Liên hệ"` assertions to both `main` (`Hỗ trợ và khoá học`) and `contentinfo` (`Chân trang`) navs. | Activation dialog (`Kích hoạt tài khoản`), `"Mã kích hoạt"` / `"mã kích hoạt"`, empty/server alerts, no `"Đăng ký miễn phí"`, no `"Access Code"` variants or English skill tags (`Essay feedback`, `Comprehension`, `Audio drills`, `Wiki & exercises`, `Topic flashcards`), no `"Xem các khoá học"` when `AVER_PUBLIC_COMMERCE` is off, both `/contact` links verified. |
| `K-D52-S059 shows "Xem các khoá học" on /login only when AVER_PUBLIC_COMMERCE is enabled` | Scoped `"Xem các khoá học"` and `"Liên hệ"` assertions to `main` (`Hỗ trợ và khoá học`) and verified `contentinfo` (`Chân trang`) `"Liên hệ"` as well. | `"Xem các khoá học"` -> `/courses` only when `AVER_PUBLIC_COMMERCE='1'`; both `/contact` links verified. |

The source check "owns a public noindex route with the established login design language" of `frontend/tests/login-next-behavior.test.mjs` read the page and its stylesheet as text. It is retired (`TESTPOLICY-0057`): `frontend/tooling/verify-login-flow.mjs` now reads the live page at 1280 and 390 px (noindex, the "Đăng nhập" heading, one centred card 440 px wide or the screen less its margins, the footer below it) and the Google button under reduced motion.

## `/login` activation-dialog `Đăng xuất` touch target & text-link replacement — 2026-12-26 (277 PR 2a · PC-J25 / UIA-OBS-LOGOUT-44)

In `506eacdd6`, `frontend/tests/login-signout-touch-target.test.mjs` was deleted because it read the unused legacy stylesheet `frontend/public/css/login-next.css` (`.lx-dialog-signout`). The active Next.js `/login` route uses `styles.signoutButton` in `frontend/app/(public-auth)/login/login-v2.module.css:369-381`. All three invariants from the retired test are measured in a real browser, as `TESTPOLICY-0057` asks (behavior — revoke, session purge, and disabled while activation is in flight — stays covered in `frontend/tests/react/login-activation-sign-out.test.tsx`):

| Retired invariant (`frontend/tests/login-signout-touch-target.test.mjs`, `.lx-dialog-signout`) | Replacement keeping the invariant on `login-v2.module.css` (`.signoutButton`) |
|---|---|
| `Đăng xuất in the activation dialog has a ≥44×44px touch target` (`min-height >= 44px`, `min-width >= 44px`, no fixed/max `height` cap) | `frontend/tooling/verify-login-flow.mjs`, check `Đăng xuất có vùng chạm ≥ 44×44px ở 1280 và 390`: the live bounding box is at least 44×44 at `1280×900` and `390×844`. |
| `Đăng xuất stays a text-style secondary action` (`background: none`, `border: 0`, `text-decoration: underline`) | Same script, check `Đăng xuất là nút chữ gạch chân, không nền, không viền`: `getComputedStyle` of the live button. |
| `no other rule overrides the sign-out target size` (no other selector containing `lx-dialog-signout` sets size properties) | Both checks above read the rendered button after every rule applied, so an override that shrinks or restyles it fails them. |

## Mục 1226 (D-1595) — Trả bài tự luận lớp mở lượt mới N+1 — 2026-12-27

| Test file | Changed invariant | Covered by |
|---|---|---|
| `backend/tests/test_return_student_work.py` | Replaced old assertions requiring `subs[0]["class_assignment_item_id"] is None` (detach old submission), `on_conflict="class_assignment_item_id"`, and mixed quiz+writing score preservation (`clear_score=False`). | `test_return_student_work.py`: old submission remains attached at `attempt_no = N`, fake table enforces Postgres unique key `class_assignment_item_id,attempt_no` (migration 230), mixed/unreadable/timed/pending assignments are refused with HTTP `409`, `returned_attempt_no = N` filters reconciliation/analytics/student-work reads, `single_attempt` reopens as `continue`, and regrading attempt `N` does not overwrite the reopened item's score. |

## Mục 1192 (D-1553) — Writing grading-tier lookup retry and 503 — 2026-12-27

| Test file | Retired check | Covered by |
|---|---|---|
| `backend/tests/test_fix1_grade_loop.py` | Renamed `test_tier_admin_origin_lookup_failure_is_standard` (`L291`) and changed expectation from `"standard"` to HTTP `503` (`"Chưa nộp được bài. Bài viết vẫn còn, bạn bấm nộp lại."`) after 3 failed attempts (`0.3s`, `1.0s`). `test_tier_fail_safe_standard_on_lookup_miss` (`L225`) intentionally retained as `"standard"` because an empty `users` read that succeeded still returns `"standard"`. | `test_tier_admin_origin_lookup_failure_returns_503` and `backend/tests/test_writing_tier_read_fail_1192.py` (each of the 4 reads retried, 503 leaves 0 essay / 0 credit hold / 0 job and keeps draft, retry with same `request_id` submits exactly 1 essay). |

## Mục 653 + 656 — Speaking create_session behavioral guard tests — 2026-12-23

| Test file | Retired check | Covered by |
|---|---|---|
| `backend/tests/test_staff_guard_inventory.py` | Updated `test_admin_checks_outside_staff_paths_are_the_known_soft_checks` to follow module-local `to_thread`/`run_in_threadpool` helpers; replaced `inspect.getsource(create_session)` check in `test_soft_checks_go_through_the_staff_guard` per `TESTPOLICY-0057`. | Real `await sessions_router.create_session(...)` calls proving `holds_admin_privilege=True` bypasses quota and `holds_admin_privilege=False` raises HTTP `429`. |
| `backend/tests/test_class_assignment_service.py` | Replaced `inspect.getsource(mod.create_session)` in `test_a_valid_assignment_entitles_its_own_mode` per `TESTPOLICY-0057`. | Real `await mod.create_session(...)` calls proving a valid `class_assignment_item_id` enters its mode while a missing assignment is blocked by `_require_permission` with HTTP `403`. |

## Mục 662 (D-799 / PR #3600) — Round 2 test retirements — 2026-12-23

| Test file | Retired check | Covered by |
|---|---|---|
| `frontend/tests/admin-grammar-next-behavior.test.mjs` | Retired legacy `public/pages/admin/grammar/index.html` and `public/css/admin-grammar-hub-next.css` reads after v2 migration (`TESTPOLICY-0057`); matched `grh-card` via `cx(...)`. | `frontend/tooling/verify-admin-grammar-flow.mjs` (browser check with `.grh-grid`, `.grh-publishing`, `a.grh-card[href]`) and `verify-admin-route-group-flow.mjs` (`sheets: []`). |
| `frontend/tests/admin-grammar-recommend-next-behavior.test.mjs` | Retired `recommend-test.html` rollback check and exact `const editIssue = ...` source regex (`TESTPOLICY-0057`). | `frontend/tooling/verify-admin-grammar-recommend-flow.mjs` and `frontend/tests/react/admin-grammar-recommend-labels-s076.test.tsx`. |
| `frontend/tests/admin-listening-true-false-next-behavior.test.mjs` | Retired `<Dialog open={confirm !== null}` and `<fieldset className="altf-answer-options">` source regexes (`TESTPOLICY-0057`). | `AdminV2Dialog` behavioral coverage in `frontend/tooling/verify-admin-listening-true-false-flow.mjs` and step-up Escape stack scenario in `frontend/tooling/verify-admin-mfa-flow.mjs`. |

## Chuyến A (PR #3607) — TESTPOLICY-0057 replacement — 2026-12-23

| Test file | Retired check | Covered by |
|---|---|---|
| `frontend/tests/admin-assign-subgroup.test.mjs` | Retired line 58 source-string check (`HW.includes("${openDuplicate ? 'Vẫn g' : 'G'}...")`) per `TESTPOLICY-0057`. | `frontend/tests/react/admin-class-give-dup-warn.test.tsx` (`updates submit button recipient count for subgroup selection with and without duplicate warning`). |

## LIBRARY-FRAME-REMOUNT-1 (mục 661 / PR #3599) — 2026-12-23

| Test file | Retired check | Covered by |
|---|---|---|
| `frontend/tests/library-shelves.test.mjs` | Retired source-reading assertions `assert.match(frame, /<SessionShell /)` and `assert.match(frame, /from '@\/components\/ui\/shell\/session-shell'/)` per `TESTPOLICY-0057`. | `frontend/tests/react/ui/session-shell-remount-661.test.tsx` (behavioral verification of `LibraryFrame` single `SessionShell` mount preservation across hydration/same-user refresh and remount on session boundaries). |

## Mục 709 (D-835) — TESTPOLICY-0057 replacement — 2026-12-23

| Test file | Retired check | Covered by |
|---|---|---|
| `frontend/tests/writing-assignment-affinity.test.mjs` | Retired line 69 source regex `assert.match(ROUTER, /"p_student_id": student\["id"\]/)` (`TESTPOLICY-0057`). | `backend/tests/test_writing_room_offloop_709.py::test_claim_affinity_passes_authenticated_student_id_to_rpc` (calls route with spoofed `student_id` in body and verifies RPC receives `p_student_id == STUDENT["id"]`). |

## Mục 670 (D-799) — test retirements — 2026-12-23

| Test file | Retired check | Covered by |
|---|---|---|
| `frontend/tests/admin-usage-next-behavior.test.mjs` | Retired legacy `admin-usage-next.css` layout-link source regex after v2 CSS-module migration (`TESTPOLICY-0057`). | `frontend/tooling/verify-admin-route-group-flow.mjs` (`/admin/usage` `sheets: []`) and `admin-usage.module.css` (`--av2-*` only, `hex=0`, `legacy_av=0`). |
| `frontend/tests/admin-reading-attempts-next-behavior.test.mjs` | Retired legacy `admin-reading-attempts-next.css` layout-link source regex after v2 CSS-module migration (`TESTPOLICY-0057`). | `frontend/tooling/verify-admin-route-group-flow.mjs` (`/admin/dashboard/reading-attempts` `sheets: []`) and `admin-reading-attempts.module.css` (`--av2-*` only, `hex=0`, `legacy_av=0`). |

## Mục 655 — Admin overview partial_failures contract — 2026-12-23

| Test file | Retired check | Covered by |
|---|---|---|
| `frontend/tests/admin-overview-next-behavior.test.mjs` | Retired regex scraper `backendBlocks()` reading `backend/routers/admin_overview.py` in `maps every block the backend can report` per `TESTPOLICY-0057` (missed `reading_recent` and `access_codes` after pagination refactor). | `backend/tests/test_admin_overview.py::TestPartialFailuresContract655` (fails each of the 14 DB reads and verifies the exact 22 `partial_failures` blocks emitted) + `frontend/tests/admin-overview-next-behavior.test.mjs` (`maps every known block to Vietnamese labels without raw fallbacks`). |

## Review notes logging behavioral replacement — 2026-12-23 (Chuyến K / PR #3590)

Per `TESTPOLICY-0057`, `test_note_bodies_are_never_logged` in `backend/tests/test_review_notes.py` no longer inspects source text of `routers.review_notes` or `services.review_notes`. It was replaced by behavioral logging tests that run the real routes and service against a fake DB and assert via `caplog` and `capsys` that note bodies and exception messages never leak:

| Retired source inspection | Replacement (behavioral tests in `backend/tests/test_review_notes.py`) |
|---|---|
| `inspect.getsource(RN)` asserting exact `logger.warning(...)` lines and `"print(" not in src` | `test_note_bodies_are_never_logged[normal\|missing_table\|other_db_error]`: calls real `GET`/`PATCH` handlers with a distinctive note sentinel across normal read/save, missing `review_notes` table, and a DB `RuntimeError` echoing the sentinel; asserts the sentinel never appears in `caplog` messages/args or stdout/stderr. |
| `inspect.getsource(svc)` asserting exact `logger.warning(...)` line and `"print(" not in src` | `test_my_flagged_q_nums_read_failure_logs_only_exception_type`: triggers a `RuntimeError` containing a sentinel during `svc.my_flagged_q_nums`; asserts return is `[]`, log message is `"[review_notes] my_flagged_q_nums read failed: RuntimeError"`, and the sentinel never appears in logs or stdout/stderr. |

## Mục 1248 (D-1640) — AdminMockReviews skipped-list naming — 2026-12-28

| Test file | Retired check | Covered by |
|---|---|---|
| `frontend/tests/admin-mock-reviews-next-behavior.test.mjs` | Replaced literal token `sittingId.slice(0, 8)` (moved into `resolveRosterDisplayName` helper in `admin-mock-reviews-model.mjs`) with `resolveRosterDisplayName(skip.sittingId, rows)`. | `frontend/tests/react/admin-mock-reviews-bulk-writing-1248.test.tsx` (behavioral RTL test verifying unique names show name only, duplicate names include 8-char code, and missing names show 8-char code). |
| `frontend/tests/mock-roster-bulk-claim-bands.test.mjs`, `frontend/tests/mock-roster-retest-picker.test.mjs` | Updated literal regexes from `setReleaseTarget({ kind: 'bulk'` to `openReleaseDialog({ kind: 'bulk'` and from `<code>{skip.sittingId.slice(0, 8)}</code>` to `resolveRosterDisplayName(skip.sittingId, rows)`. | `frontend/tests/react/admin-mock-reviews-bulk-writing-1248.test.tsx` (behavioral RTL tests for bulk/single release dialog reload, warnings, and skipped-list naming). |

## Mục 660 (D-795) — AdminUsersPanel code lookup visibility — 2026-12-23

| Test file | Retired check | Covered by |
|---|---|---|
| `frontend/tests/generate-and-assign-code.test.mjs` | Retired source-reading case `button shows ONLY when the user has no active code` (`assert.match(JS, /\{!summary\.has_active_code && .../)`) per `TESTPOLICY-0057`. | `frontend/tests/react/admin-users-code-lookup-660.test.tsx` (behavioral RTL check: active code hides `"Tạo + gán mã"`, lookup failure hides `"Tạo + gán mã"`, no active code shows `"Tạo + gán mã"` and clicking opens the `"Tạo và gán mã"` dialog for that user). |

## Mục 652 PR 2 — Dictation session submit exam_only gate — 2026-12-23

| Test file | Retired check | Covered by |
|---|---|---|
| `backend/tests/test_exam_only_content.py` | Removed `async def submit_listening_dictation_session(` from structural source scan in `test_every_dictation_route_goes_through_the_one_gated_loader` after moving the body into `_submit_dictation_finalize_sync` (`run_in_threadpool`), per `TESTPOLICY-0057`. | `backend/tests/test_exam_only_content.py::test_submit_dictation_session_rejects_exam_only_without_writes` (behavioral check with `with_attempt=False` and `with_attempt=True`: rejects `exam_only` with HTTP `404` `"Paper not found or unavailable"` via `fn_resolve_mock_paper_access` and performs `0` DB inserts/updates). |

## Mock room collection flush (mục 853, 854) — 2026-12-24

Opening "Leave test" now saves without locking the paper, and the flush goes through `flushForRoom`, so the source-order checks on the `mock-flush` handlers no longer held. Behaviour tests replace them (`TESTPOLICY-0057`):

| Test file | Retired check | Covered by |
|---|---|---|
| `frontend/tests/mock-exam-next-behavior.test.mjs` | Loop over the Listening and Reading players: `collectionFrozenRef.current = true` stands before `coordinatorRef.current?.flush?.()`, the handler sets `document.body.inert = true`, and an edit returns early when `collectionFrozenRef.current` is set. | `frontend/tests/react/listening-test-room-lease.test.tsx` (`an embedded flush with stay saves the answers and leaves the paper open; a plain one still locks it`) and `frontend/tests/react/reading-highlight-keep.test.tsx` (`a mock-flush with stay saves the answers, keeps the highlights and leaves the paper open`): the page is locked when the last save leaves, and an edit after it is never sent. |

## Mục 655 — Admin overview partial_failures contract — 2026-12-23

| Test file | Retired check | Covered by |
|---|---|---|
| `frontend/tests/admin-overview-next-behavior.test.mjs` | Retired regex scraper `backendBlocks()` reading `backend/routers/admin_overview.py` in `maps every block the backend can report` per `TESTPOLICY-0057` (missed `reading_recent` and `access_codes` after pagination refactor). | `backend/tests/test_admin_overview.py::TestPartialFailuresContract655` (fails each of the 14 DB reads and verifies the exact 22 `partial_failures` blocks emitted) + `frontend/tests/admin-overview-next-behavior.test.mjs` (`maps every known block to Vietnamese labels without raw fallbacks`). |

## Reading practice check copy behavioral replacement — 2026-12-21 (READING-CHECK-SKILL-LABEL-1 / D-432)

The failed-check copy on Reading practice changed from "Không kiểm tra được hoặc phản hồi không đúng contract. Bạn có thể thử lại." to "Không kiểm tra được câu này. Bạn thử lại nhé." (no technical words for learners). Per `TESTPOLICY-0057`, the source regex pinning the old sentence was retired and replaced by a behaviour test that renders the real `ReadingDetail`:

| Retired source regex | Replacement (renders real `ReadingDetail` / `QuestionCard` in Vitest) |
|---|---|
| `frontend/tests/reading-detail-next-behavior.test.mjs:38` (`assert.match(BEHAVIOR, /Bạn có thể thử lại/)`) | `frontend/tests/react/reading-check-skill-label.test.tsx`: a 500 on `/check` and a malformed check reply each show the alert "Không kiểm tra được câu này. Bạn thử lại nhé." (no "contract"); a 409 still shows "Bài đọc đã thay đổi." with the "Tải lại bài" button; a wrong answer names the skill in learner words (`writer_view_TFNG` → "Writer's view (T/F/NG)", unknown tag shown as it came) |

## SITE-OPERATOR-INFO-1 (#293, PR #3511) — 2026-12-21

Adds optional `operator` and `operatorSlot` props to `PublicFooter`, `PublicShell`, and the four guest-aware public frames (`HomeFrame`, `CommerceFrame`, `LibraryFrame`, `PublicV2Frame`) so operator metadata streams cleanly under `cacheComponents: true`. Replaces the four JSX source-regex assertions that broke on those props with behavioral React rendering tests (`TESTPOLICY-0057`).

| Test file | Retired / updated check | Covered by |
|---|---|---|
| `frontend/tests/landing-links-u09.test.mjs` | Replaced `assert.match(PAGE, /<HomeFrame>/, ...)` and `assert.match(read(..., 'public-shell.tsx'), /<PublicFooter \/>/)` JSX source-regex assertions with rendered `HomePage` and guest frame checks; kept `public-links.ts`, `public-top-nav.tsx`, and dead `#` link checks. | `frontend/tests/react/site-operator-shells.test.tsx` (`HomePage` logo `/` + 6 public footer links without `"Trang chủ"` + `operatorSlot`) |
| `frontend/tests/library-shelves.test.mjs` | Replaced `assert.match(code, /<LibraryFrame>\{children\}<\/LibraryFrame>/)` and `assert.match(frame, /<PublicShell active="library">/)` JSX source-regex assertions with rendered `PublicLibraryLayout` and guest frame checks; kept `<LearnerShell`, `<AuthProvider>`, `activationGate`, and legacy-cascade checks. | `frontend/tests/react/site-operator-shells.test.tsx` (`PublicLibraryLayout` -> `LibraryFrame` -> `PublicShell` with `Thư viện` `aria-current="page"`, 1 `<main>`, and `operatorSlot`; 4-frame `operator` / `operatorSlot` forwarding) |

## WR-WORD-COUNT-RULE-1 (D-221) — 2026-12-15

Unifies Writing word counting on `frontend/lib/writing-word-count.mjs` (`countWords`) and re-exports it from `frontend/lib/writing-draft-recovery.mjs`. Replaces the `readFileSync` `'import '` source-text check in `frontend/tests/writing-draft-recovery.test.mjs` with a runtime behavioral purity test (`TESTPOLICY-0057`).

| Test file | Retired / updated check | Covered by |
|---|---|---|
| `frontend/tests/writing-draft-recovery.test.mjs` | Replaced `readFileSync('../lib/writing-draft-recovery.mjs')` substring check (`document`, `window`, `localStorage`, `sessionStorage`, `fetch(`, `setTimeout`, `Date.now`, `import `) with runtime execution of `countWords`, `isUsableCopy`, `verifyLocalCopy`, `decideRecovery`, and `applyChoice` while throwing traps guard `document`, `window`, `localStorage`, `sessionStorage`, `fetch`, `setTimeout`, and `Date.now`. | `frontend/tests/writing-draft-recovery.test.mjs` + `frontend/tests/writing-word-count.test.mjs` |

## K-REMOVE-OLD-HOME-STREAK (#2982, D-062 #2) — 2026-12-07

Removes the old `"chuỗi ngày"` (`#hero-streak`) stat card from the `/home` hero (`HomeShell`, `HomeBehavior`, `frontend/public/js/home.js`, `frontend/public/css/home.css`) without touching `.home-pending-link` or `/progress` streak, and replaces the two broken source-text test checks with behavioral tests (`TESTPOLICY-0057`).

| Test file | Retired / updated check | Covered by |
|---|---|---|
| `frontend/tests/home-stats-loading.test.mjs` | Replaced `assert.match(JS, /setStat\(streakEl.../)` source-regex check with JSDOM execution of `frontend/js/home.js` verifying `is-loading` removal, `'0'` zero-count sweep, `'—'` error fallback, and absence of `#hero-streak`. | `frontend/tests/home-stats-loading.test.mjs` + `frontend/tests/home.test.js` + `frontend/tests/react/home-hero-no-streak.test.tsx` |
| `frontend/tests/home-redesign.test.mjs` | Replaced `home.css` `repeat(3, ...)` CSS source-regex checks in `describe('home.css / U-20 ...')` with behavioral CSSOM cascade assertions across `1440px`, `1279px`, `1024px`, and `480px` verifying 2-column desktop/tablet `.hero-stats` grid (`1fr` on mobile) and `.greeting` stacking. | `frontend/tests/home-redesign.test.mjs` (`home.css / U-20 hero stats two-column & responsive layout (behavioral CSSOM)`) |

## K-P5 (#2949) — 2026-12-06

| Test file | Retired / updated check | Covered by |
|---|---|---|
| `frontend/tests/quiz-player-next-behavior.test.mjs` | Removed `.tsx` source regex `assert.match(..., /\/quiz\?/)` for `article-behavior.tsx` after delegating CTA URL construction to `grammarArticleExerciseHref` (`lib/grammar-navigation-context.mjs`); retained negative `/pages/quiz.html` check. | `frontend/tests/grammar-navigation-context.test.mjs` + `frontend/tests/react/grammar-wiki-navigation-links.test.tsx` (`S-011` Grammar article quick-check `return_to` & quiz return link) |

## K-P7 (#2948) — 2026-12-06

Removes the brittle `.tsx` source-regex assertion in `frontend/tests/full-test-next-behavior.test.mjs` (`TESTPOLICY-0057`) after `frontend/app/(authed-full-test)/tests/full-test-behavior.tsx` wrapped `ordered` in `exams ? [...exams].sort(...) : []` so published mock results render even when `exams` is empty or pending. Total test files updated: `2 <= 30`.

| Test file | Retired / updated check | Covered by |
|---|---|---|
| `frontend/tests/full-test-next-behavior.test.mjs` | Removed `.tsx` source-regex assertion `assert.match(BEHAVIOR, /const ordered = \[\.\.\.exams\]\.sort/)` (`TESTPOLICY-0057`); kept all behavioral/routing/error/XSS checks. | `frontend/tests/react/tests-published-list.test.tsx` (`orders open exams with an active my_sitting_id ahead of unstarted open exams`) |

## LEGACYJS-0075 K-61 (W6) — 2026-12-10

Retires `12` student Reading, Exam Player, Full Test, and Mock Runner legacy scripts (`3,370` lines total): `components/reading-passage-panes.js`, `components/reading-questions.js`, `exam-player.js`, `full-test.js`, `mock-exam-runner.js`, `reading-mini-test.js`, `reading-review.js`, `reading-skill-exercise.js`, `reading-skill.js`, `reading-test.js`, `reading-vocab-passage.js`, and `reading-vocab.js`. **Preserves** `frontend/public/js/reading-exam.js` (gate-e-legacy live fallback) and updates comment-only mentions in `speaking-result.js`, `vocab-practice.js`, and `tooling/write-flows/reading-review-microcheck.mjs`, plus drops `13` retired trigger lines across the 12 paths in `.github/workflows/next-native-browser.yml`. Zero `.tsx` source-regex assertions were added (`TESTPOLICY-0057`). Total test files touched/added in `K-61` vs `origin/staging@d43770ffe`: `30 <= 30` (`3` backend `.py` + `26` `.test.mjs` updated + `1` added `frontend/tests/react/reading-w6-behavior.test.tsx`).

| Test file | Retired / updated check | Covered by |
|---|---|---|
| `backend/tests/test_admin_exam_preview.py` | Removed `reading-review.js` string-match assertions (`reading-review.css`, retired HTML `#rr-preview-banner`, backend preview grader & endpoints kept). | `tests/react/reading-w6-behavior.test.tsx` (`ReadingReviewWorkspace` `admin_test_id`, `.is-exam-preview`, `XEM TRƯỚC`, student review path) |
| `backend/tests/test_reading_drill_import.py` | Updated docstring reference from `reading-review.js formatProse` to Next `ReadingReviewWorkspace / splitReviewProse`. | `backend/tests/test_reading_drill_import.py` + `tests/react/reading-review-*.test.tsx` |
| `backend/tests/test_reading_l2.py` | Updated docstring reference from `reading-vocab-passage.js / reading-skill-exercise.js` to Next `ReadingDetail`. | `backend/tests/test_reading_l2.py` |
| `frontend/tests/back-nav-origin.test.mjs` | Replaced `reading-review.js` `new Function` check with `readingReviewBackTarget(readingReviewParams(search))` and removed `reading-test.js` / `reading-mini-test.js` regexes (kept `admitCorePlayer`, `reading-exam.js`, and mock/admin checks). | `tests/react/reading-w6-behavior.test.tsx` (`?from=full`, `?from=mini`) + `frontend/tests/back-nav-origin.test.mjs` |
| `frontend/tests/exam-player.test.mjs` | Removed `exam-player.js` regexes; kept archived HTML, CSS, and `exam-player-next-model.test.mjs` pointer. | `frontend/tests/exam-player-next-model.test.mjs` + `frontend/tests/learner-route-moves.test.mjs` |
| `frontend/tests/feedback-widgets.test.mjs` | Removed `reading-review.js` & `components/reading-questions.js` regexes and `<script>` order check on `reading-review.html`; kept `feedback-widgets.js`, `feedback.css`, `RD_LAYOUT`/`LS_LAYOUT`, and remaining scripts. | `tests/react/reading-w6-behavior.test.tsx` (`AverFeedback.mountSurvey` `hasAudio:false` + `attachCardFlag` with `anonId`, suppressed in preview) + `reading-detail-next-behavior.test.mjs` |
| `frontend/tests/kp-fe-widgets.test.mjs` | Removed `reading-review.js` KP stepper regexes; kept `kp-stepper.js`, CSS, and `result.js` checks. | `frontend/tests/reading-review-next-behavior.test.mjs` + `frontend/tooling/write-flows/reading-review-microcheck.mjs` |
| `frontend/tests/login-next-behavior.test.mjs` | Removed `exam-player.js` redirect regex while keeping Next login & remaining legacy player redirect checks. | `frontend/tests/login-next-behavior.test.mjs` |
| `frontend/tests/mock-exam-next-behavior.test.mjs` | Removed `mock-exam-runner.js` legacy script parity check while keeping Next `MockExamRunner` model/behavior suite. | `frontend/tests/mock-exam-next-behavior.test.mjs` + `tests/react/mock-exam-room.test.tsx` |
| `frontend/tests/mock-exam-runner-resilience.test.mjs` | Removed `mock-exam-runner.js` source-regex checks; retained archived HTML fixture (`#mw-savecue`, connection banner) & `admin-mock-live.tsx` integrity checks. | `mock-exam-next-behavior.test.mjs` + `tests/react/mock-exam-room.test.tsx` + `tests/react/reading-w6-behavior.test.tsx` (`MockExamRunner` `/integrity` 3-state `resumes`: `POST /sittings` `created: true`, live `MOCK_LIVE_STATUSES` `registered`/`lrw_in_progress`, ended `all_submitted`) + `tooling/verify-mock-exam-flow.mjs` |
| `frontend/tests/mock-result-next-behavior.test.mjs` | Removed `mock-exam-runner.js` & `reading-review.js` caller regexes; added direct `readingReviewBackTarget({ from: 'mock', sittingId })` check. | `tests/react/reading-w6-behavior.test.tsx` (`released` redirect to `/tests/mock/result`) + `frontend/tests/mock-result-next-behavior.test.mjs` |
| `frontend/tests/mock-writing-autosave.test.mjs` | Replaced `mock-exam-runner.js` regexes with runtime unit tests over `lib/mock-exam-model.mjs` (`parseLocalWritingDraft`, `chooseWritingDraft`, `canDiscardWritingDrafts`, `reconcileMockWritingCopy`). | `frontend/tests/mock-writing-autosave.test.mjs` + `tests/react/reading-w6-behavior.test.tsx` (in-flight Writing edit + `pagehide` `keepalive` flush + hidden-tab `integrity`) |
| `frontend/tests/my-class-next-behavior.test.mjs` | Replaced `reading-review.js` regex with direct `readingReviewBackTarget` import checks for `my-class` & `admin` return targets. | `frontend/tests/my-class-next-behavior.test.mjs` |
| `frontend/tests/practice-speaking-debt.test.mjs` | Removed `mock-exam-runner.js` regex check while keeping `speaking-debt.js`, `practice.js`, `home.js`, and retired HTML checks. | `tests/react/reading-w6-behavior.test.tsx` (`MockExamLayout` `/js/speaking-debt.js` + `MockExamRunner` post-auth `SpeakingDebt.retryAll()`) |
| `frontend/tests/reading-access-share.test.mjs` | Removed `reading-review.js` `?anon=` & `401/403` regex block while keeping `api.js`, `reading-exam.js`, `admin-reading.js`, CSS, and backend router checks. | `tests/react/reading-w6-behavior.test.tsx` (`X-Reading-Anon`, `{ noRedirect: true }`, `401` & `403` error without `/login` redirect) |
| `frontend/tests/reading-content-rich-layout.test.mjs` | Removed `reading-vocab-passage.js` & `reading-skill-exercise.js` progress-bar regexes while keeping CSS/backend/Next checks. | `reading-detail-next-behavior.test.mjs` + `tests/react/reading-practice-support.test.tsx` |
| `frontend/tests/reading-l1l2-grammar-toggle.test.mjs` | Removed `components/reading-passage-panes.js` DOM-shim harness & `reading-{vocab-passage,skill-exercise}.js` reads; kept retired HTML `<script>`, `reading-vocab.css`, and backend parser checks. | `tests/react/reading-w6-behavior.test.tsx` (`0`/`2`/`3` panes, `data-count`, Grammar tab click, `InlineStrong`, plain-text XSS safety) + `tests/react/reading-practice-support.test.tsx` |
| `frontend/tests/reading-libraries-redesign.test.mjs` | Removed `reading-{vocab,skill,test,mini-test}.js` controller regexes while keeping retired HTML switcher, Next shell hooks, and CSS checks. | `tests/react/reading-w6-behavior.test.tsx` (`total > shown`, `.rv-card__cta`, mini `'—'` defaults) + `tests/react/reading-test-meta-s072.test.tsx` |
| `frontend/tests/reading-mini-test.test.mjs` | Removed `reading-mini-test.js` & `reading-test.js` regexes; kept HTML tabs, `reading-exam.html/js`, and admin checks. | `tests/react/reading-w6-behavior.test.tsx` (`test_type=full`/`mini` queries + `from=full`/`mini` links) |
| `frontend/tests/reading-passage-workspace-redesign.test.mjs` | Removed `reading-vocab-passage.js`, `reading-skill-exercise.js`, and `components/reading-questions.js` regexes; kept HTML, CSS, and Next surface checks. | `tests/react/reading-practice-support.test.tsx` + `reading-detail-next-behavior.test.mjs` |
| `frontend/tests/reading-rich-chuabai.test.mjs` | Removed `reading-review.js` JS regexes; kept `.rr-card__detail[hidden]` CSS rule, HTML/CSS checks, model normalization, and `splitReviewProse` behavior checks. | `frontend/tests/reading-rich-chuabai.test.mjs` + `tests/react/reading-w6-behavior.test.tsx` (`Xem lời giải`/`Ẩn lời giải` toggle without passage highlight + `409` error) + `tests/react/reading-review-*.test.tsx` |
| `frontend/tests/reading-skill-next-behavior.test.mjs` | Removed deleted `reading-skill.js` existence/regex check while keeping Next `/reading/skill` behavior suite. | `frontend/tests/reading-skill-next-behavior.test.mjs` |
| `frontend/tests/reading-translation-vi.test.mjs` | Removed `reading-vocab-passage.js`, `reading-skill-exercise.js`, and `components/reading-passage-panes.js` regexes; kept retired HTML, CSS, and backend checks. | `tests/react/reading-practice-support.test.tsx` + `tests/react/reading-w6-behavior.test.tsx` |
| `frontend/tests/reading-vocab-next-behavior.test.mjs` | Removed deleted `reading-vocab.js` existence/regex check while keeping Next `/reading/vocab` behavior suite. | `frontend/tests/reading-vocab-next-behavior.test.mjs` |
| `frontend/tests/reading-word-limit-instruction.test.mjs` | Removed `reading-review.js` regexes while keeping `reading-exam.js` and Next review model checks. | `frontend/tests/reading-word-limit-instruction.test.mjs` + `tests/react/reading-review-*.test.tsx` |
| `frontend/tests/sprint-20-14-display-fidelity.test.mjs` | Removed `reading-skill-exercise.js` & `reading-vocab-passage.js` regexes; kept HTML, backend, and Next checks. | `tests/react/reading-practice-support.test.tsx` + `tests/react/reading-practice-prompts.test.tsx` |
| `frontend/tests/sprint-20-2-l1-reading.test.mjs` | Removed `reading-vocab.js` & `reading-vocab-passage.js` regexes; kept HTML, CSS, chrome, and admin checks. | `tests/react/reading-practice-support.test.tsx` + `tests/react/reading-libraries-and-search-labels.test.tsx` |
| `frontend/tests/sprint-20-3-l2-skill-and-admin.test.mjs` | Removed `reading-skill.js`, `reading-skill-exercise.js`, `components/reading-questions.js`, and `reading-vocab-passage.js` regexes; kept HTML, `admin-reading.js`, and chrome checks. | `tests/react/reading-practice-support.test.tsx` + `reading-detail-next-behavior.test.mjs` |
| `frontend/tests/sprint-20-6-l3-exam-ui.test.mjs` | Removed `reading-test.js` regexes; kept `reading-test.html`, `reading-exam.html/js/css` checks. | `tests/react/reading-w6-behavior.test.tsx` + `tests/react/reading-test-meta-s072.test.tsx` |
| `frontend/tests/react/reading-w6-behavior.test.tsx` | Added `5` Vitest/jsdom behavioral parity suites covering `ReadingTestBehavior`/`ReadingMiniTestBehavior`, `ReadingDetail` (`0`/`2`/`3` panes, Grammar tab, `InlineStrong`, plain-text XSS safety), `ReadingReviewWorkspace` (feedback, toggle + `rAF` collapse guard, `401`/`403` `noRedirect` anon, `409`, admin preview), and `MockExamLayout`/`MockExamRunner` (`SpeakingDebt`, `released`, in-flight Writing + `pagehide` keepalive, hidden integrity, and 3-state `/integrity` `resumes`). | `npm --prefix frontend run test:react` |

## LEGACYJS-0075 K-52f (W5c completion) — 2026-12-06

Completes `T006` by implementing the `>= 45s` `nothingSaved` mid-test alarm + `answers.length > 0` resume guard on Next `listening-test-session.tsx` / `listening-test-room.tsx` / `lib/listening-test-controller.mjs` and retiring the final student Listening legacy script `frontend/public/js/listening-test-player.js` (`2,097` lines). **Preserves** `frontend/public/js/course-listening.js` (live in `app/(authed)/course/exercises/course-behavior.tsx`). Zero `.tsx` source-regex assertions were added (`TESTPOLICY-0057`), and `sentence-split-no-lookbehind.test.mjs` / `listening-paper-layout.test.mjs` import `lib/listening-test-controller.mjs` directly without reading `.mjs` source. Total test files touched/added/retired in `K-52f`: `20 <= 30` (`15` `.test.mjs` updated + `1` `.test.mjs` retired + `2` `.test.tsx` updated + `2` Vitest files added).

| Test file | Retired / updated check | Covered by |
|---|---|---|
| `frontend/tests/admin-listening-tests-detail.test.mjs` | Removed `listening-test-player.js` `renderPlanLabel` regex assertions; kept `.ielts-map-rendered` CSS clamp & admin upload checks. | `tests/react/listening-player-parity.test.tsx` (`SelectTemplate` `map_svg`, `map_image_url`, unavailable notice, `map_description` suppression) |
| `frontend/tests/back-nav-origin.test.mjs` | Removed `listening-test-player.js` `BACK_TARGETS` `new Function` & origin-stamping checks; kept Reading, Mock result, Admin Writing & Admin Mock report checks. | `listening-review-next-behavior.test.mjs` + `listening-test-native-controller.test.mjs` + `tests/react/listening-player-parity.test.tsx` |
| `frontend/tests/class-homework-link.test.mjs` | Removed `listening-test-player.js` `class_item` / `sitting_id` regex checks; kept Reading + My Class checks. | `tests/react/listening-player-parity.test.tsx` (`?class_item=` / `?sitting_id=` forwarded on test GET, `/attempts/in-progress`, and `/attempts` POST) |
| `frontend/tests/exam-nothing-saved-alarm.test.mjs` | Replaced `listening-test-player.js` regex checks with direct behavioral tests on `LISTENING_NOTHING_SAVED_AFTER_MS` & `isListeningNothingSavedOverdue`; kept `listening-test.html` host/CSS token & Reading `reading-exam.js` checks. | `tests/react/listening-nothing-saved-alarm.test.tsx` (idle silent, `>= 45s` assertive alert, single `POST /api/error-logs`, `Gửi lại toàn bộ` recovery, `answers.length > 0` resume guard on both room & non-room surfaces) |
| `frontend/tests/listening-landing-counts.test.mjs` | Removed `listening-test-player.js` `practice` scrub & `BACK_TARGETS` regex checks; kept `173_listening_tests_practice_type.sql` & backend `types` checks. | `listening-test-native-controller.test.mjs` + `tests/react/listening-player-parity.test.tsx` |
| `frontend/tests/listening-mini-test.test.mjs` | Removed `listening-test-player.js` `computeTestShape` / `mdInline` / `renderGapPrompt` regex checks; kept `listening-test.html` denominator & hub/admin shell checks. | `tests/react/listening-player-parity.test.tsx` (`section_num=3` 1-section mini, XSS-safe markdown, inline gap, `{letter, text}` MCQ) |
| `frontend/tests/listening-paper-layout.test.mjs` | Replaced `listening-test-player.js` `new Function` / regex checks with direct imports of `listeningTableCellLines` and `listeningInstructionParts` from `lib/listening-test-controller.mjs`; kept `ielts-test-paper.css` & `listening-test-next.css` checks. | `frontend/tests/listening-paper-layout.test.mjs` |
| `frontend/tests/listening-player-durability.test.mjs` | Removed `listening-test-player.js` durability/autosave regexes; kept shared `mock-exam-hook.js` (`sectionElapsedSeconds`, `#ft-resume-btn`) & retired HTML shell checks. | `listening-test-native-controller.test.mjs` + `tests/react/listening-test-room*.test.tsx` |
| `frontend/tests/listening-resume-audio-anchor.test.mjs` | Removed `listening-test-player.js` audio resume & mock-restart regexes; kept Reading `reading-exam.js` checks. | `listening-test-native-controller.test.mjs` (`listeningResumeOffsetSeconds`) + `tests/react/listening-player-parity.test.tsx` (`MockHook.sectionElapsedSeconds`, no Start button under `mock_embed=1`) |
| `frontend/tests/listening-review-next-behavior.test.mjs` | Removed `listening-test-player.js` URL check; kept Next model, component contract, `mock-result-behavior.tsx`, `web-explanation-panel.tsx`, and retired HTML fixture checks. | `tests/react/listening-player-parity.test.tsx` (`/listening/review?attempt_id=...`) |
| `frontend/tests/listening-review-ui.test.mjs` | Removed `listening-test-player.js` regexes; kept HTML shell, shared `<audio-player>`, `listening-review.css`, backend router `audio_window` / `transcript_anchor`, and Next `listeningReviewBackTarget` origin checks. | `frontend/tests/listening-review-ui.test.mjs` + `tests/react/listening-player-parity.test.tsx` |
| `frontend/tests/listening-supabase-bootstrap.test.mjs` | **Retired** (`git rm`): scanned `public/js/listening-*.js` with `scripts.length >= 1`; `0` `listening-*.js` files remain after `K-52f` (`course-listening.js` starts with `course-`; Next routes bootstrap auth via `useAuth`). | `frontend/lib/auth/auth-provider.tsx` + Next listening tests |
| `frontend/tests/listening-test-dictation.test.mjs` | Removed `listening-test-player.js` `#res-dictation` regex check; kept retired HTML state/token/report checks and admin dictation report checks. | `frontend/app/(authed-listening-player)/listening/test/session/listening-test-session.tsx` (`ResultView`) + `tests/react/listening-dictation-*.test.tsx` |
| `frontend/tests/listening-test-player.test.mjs` | Removed `listening-test-player.js` source regex/`new Function` checks; kept HTML shell, `ielts-test-paper.css` layout/dark-mode/MCQ/plan-notice CSS, backend `strip_map_description`, and `listening-segment-templates.json` fixture shape check. | `listening-test-native-controller.test.mjs` + `tests/react/listening-test-room*.test.tsx` + `tests/react/listening-player-parity.test.tsx` |
| `frontend/tests/mock-child-flush-origin.test.mjs` | Removed `listening-test-player.js` `mock-flush` harness; kept `reading-exam.js`. | `tests/react/listening-player-parity.test.tsx` (`mock-flush` accepts same-origin `window.parent` & rejects cross-origin/non-parent) |
| `frontend/tests/sentence-split-no-lookbehind.test.mjs` | Replaced `listening-test-player.js` regex extraction with direct import of `listeningInstructionParts` from `lib/listening-test-controller.mjs` (`0` source reads). | `frontend/tests/sentence-split-no-lookbehind.test.mjs` |
| `frontend/tests/react/listening-keep-change.test.tsx` | Replaced `new Function(listening-test-player.js)` test with Next `<ListeningTestSession />` resumed `KEEP`/`CHANGE:` restore, edit, and `patchWith` payload assertions. | `frontend/tests/react/listening-keep-change.test.tsx` |
| `frontend/tests/react/mock-exam-self-paced.test.tsx` | Removed `listening-test-player.js` check from `mock-answers` source loop (kept `reading-exam.js`). | `tests/react/listening-player-parity.test.tsx` (`mock-answers-request` -> `{ type: 'mock-answers', section: 'listening', questions }` to `window.parent`) |
| `frontend/tests/react/listening-nothing-saved-alarm.test.tsx` | Added `3` `vi.useFakeTimers()` behavioral tests verifying `>= 45s` `nothingSaved` alarm, single `POST /api/error-logs`, `Gửi lại toàn bộ` recovery, and `answers.length > 0` resume guard on both exam-room and non-exam-room surfaces. | `npm --prefix frontend run test:react` |
| `frontend/tests/react/listening-player-parity.test.tsx` | Added `3` Vitest/jsdom behavioral parity tests covering `from`/`class_item`/`sitting_id`, `mock_embed`/`mock-flush`/`mock-answers`, `section_num=3` mini, markdown, `{letter,text}` MCQ, `plan_label` maps, and table/form segments. | `npm --prefix frontend run test:react` |

## LEGACYJS-0075 W5c — 2026-12-06

Retires 2 student Listening legacy scripts (`1,410` lines total): `frontend/public/js/listening-review.js` (`601`) and `frontend/public/js/listening-test-dictation.js` (`809`). **Preserves** `frontend/public/js/course-listening.js` (live in `app/(authed)/course/exercises/course-behavior.tsx`) and `frontend/public/js/listening-test-player.js` (deferred to `K-52f` / `HOLD FR-002`: Next `listening-test-session.tsx` lacks the `>= 45s` `nothingSaved` mid-test alarm & resume guard). Zero `.tsx` source-regex assertions were added (`TESTPOLICY-0057`). Total test files touched/added in W5c: `11 <= 30` (`1` backend `test_admin_exam_preview.py` updated + `9` `.test.mjs` updated + `1` Vitest file `frontend/tests/react/listening-w5c-behavior.test.tsx` added).

| Test file | Retired / updated check | Covered by |
|---|---|---|
| `backend/tests/test_admin_exam_preview.py` | Removed `listening-review.js` string-match branch (`reading-review.js`, backend preview grader, CSS, and retired HTML checks kept). | `tests/react/listening-w5c-behavior.test.tsx` (`ListeningReviewWorkspace` `admin_test_id` preview banner, `.is-exam-preview`, neutral cards) + `listening-review-next-behavior.test.mjs` |
| `frontend/tests/back-nav-origin.test.mjs` | Removed `listening-review.js` `BACK_TARGETS` `new Function` check; kept `listening-test-player.js`, Reading, Mock result, Admin Writing & Admin Mock report checks. | `listening-review-next-behavior.test.mjs` + `tests/react/listening-w5c-behavior.test.tsx` |
| `frontend/tests/feedback-widgets.test.mjs` | Removed `listening-review.js` `AverFeedback` regex & `<script>` load-order check; kept `reading-review.js`, `listening-review.html` `feedback.css`, `layout.tsx`, and CSS token checks. | `tests/react/listening-w5c-behavior.test.tsx` (`AverFeedback.mountSurvey` + `attachCardFlag` on student review; suppressed in `admin_test_id` preview) |
| `frontend/tests/listening-mini-test.test.mjs` | Removed `listening-review.js` prose formatter regexes; kept `listening-test-player.js` & HTML/admin shell checks. | `tests/react/listening-w5c-behavior.test.tsx` (`*italic*` emphasis & section palette separator `.lr-palette-sep`) + `listening-review-next-behavior.test.mjs` |
| `frontend/tests/listening-review-next-behavior.test.mjs` | Removed `listening-review.js` parity check; kept `listening-test-player.js`, Next model, component contract, `mock-result-behavior.tsx`, `web-explanation-panel.tsx`, and retired HTML fixture checks. | `frontend/tests/listening-review-next-behavior.test.mjs` |
| `frontend/tests/listening-review-ui.test.mjs` | Removed `listening-review.js` regexes; kept `listening-test-player.js` `BACK_TARGETS` parity against `lib/listening-review-model.mjs`, HTML shell, shared `<audio-player>`, `listening-review.css` tokens, and backend router `audio_window` / `transcript_anchor` checks. | `listening-review-next-behavior.test.mjs` + `tests/react/listening-w5c-behavior.test.tsx` (`Man 1:`/`Man 2:`/`Woman:` script formatting) |
| `frontend/tests/listening-supabase-bootstrap.test.mjs` | Lowered `public/js/listening-*.js` threshold from `>= 3` to `>= 1` (`listening-test-player.js` stays live; `listening-review.js` & `listening-test-dictation.js` retired). | `frontend/tests/listening-supabase-bootstrap.test.mjs` + `frontend/lib/auth/auth-provider.tsx` |
| `frontend/tests/listening-test-dictation.test.mjs` | Removed `listening-test-dictation.js` regexes; kept `listening-test-player.js` `#res-dictation`, retired HTML state/token/report checks, and admin dictation report checks. | `tests/react/listening-dictation-*.test.tsx` + `tests/react/listening-w5c-behavior.test.tsx` (multi-section picker, segment timing, inline error, `.is-filler`, session submit) + `tooling/verify-listening-dictation-session-flow.mjs` |
| `frontend/tests/mock-result-next-behavior.test.mjs` | Removed `listening-review.js` caller check; kept `home-behavior`, `home-mock-tiles`, `mock-exam-runner`, `reading-review`, `speaking-result`. | `tests/react/listening-w5c-behavior.test.tsx` (`from=mock&sitting=S9` -> `/tests/mock/result?sitting=S9`) |
| `frontend/tests/my-class-next-behavior.test.mjs` | Removed `listening-review.js` return-path check; kept `reading-review.js` + My Class snapshot/start contract. | `listening-review-next-behavior.test.mjs` (`my-class` -> `/course/assigned`, `admin` -> `/admin/classes`) |
| `frontend/tests/react/listening-w5c-behavior.test.tsx` | Added `2` Vitest/jsdom behavioral parity tests covering `ListeningReviewWorkspace` and `ListeningDictationSession` for the retired W5c contracts. | `npm --prefix frontend run test:react` |

## LEGACYJS-0075 W5b — 2026-12-05

Retires the 8 student Listening hub/list/analytics/skills/practice legacy scripts (`1,429` lines) while preserving `course-listening.js` (live in `app/(authed)/course/exercises/course-behavior.tsx`) and W5c player/review/dictation scripts (`listening-review.js`, `listening-test-dictation.js`, `listening-test-player.js`). No `.tsx` source-regex assertions were added (`TESTPOLICY-0057`). Total test files touched/added in W5b: `15 <= 30` (`14` `.test.mjs` updated + `1` Vitest file `frontend/tests/react/listening-w5b-behavior.test.tsx` added).

Known Next UI parity notes verified against live React components (kept as implemented, not masked):
- `ListeningSkillsBehavior`: renders `disabled` skill buttons and `'—'` empty count instead of legacy `'Sắp có'` text.
- `ListeningMiniTestBehavior`: omits duplicated subtitle using `'Mini test · <test_id>'` fallback instead of legacy `'Mini Listening Test'`.
- `ListeningBrowseBehavior`: renders `'Chưa có dạng luyện nào cho bài này'` / `'Chưa đồng bộ được dạng luyện'` without trailing periods.

| Test file | Retired / updated check | Covered by |
|---|---|---|
| `frontend/tests/admin-listening-reporting-wave2.test.mjs` | Removed legacy `listening-analytics.js` mode-label, weighted completion, and status-text source regex block; kept admin overview & dictation report checks. | `tests/react/listening-w5b-behavior.test.tsx` + `tooling/verify-listening-analytics-flow.mjs` |
| `frontend/tests/back-nav-origin.test.mjs` | Removed `listening-tests-list.js` & `listening-mini-test.js` `?from=full`/`?from=mini` regex test; kept reading + `listening-test-player.js` origin propagation checks. | `tests/react/listening-w5b-behavior.test.tsx` (`?from=full`, `?from=mini`) |
| `frontend/tests/listening-analytics-next-behavior.test.mjs` | Removed `LEGACY_JS` regex checks (`Không tải được thống kê...`, `aria-pressed`, `data-label`, safe error) on deleted `listening-analytics.js`; kept Next parity gate + HTML checks. | `tests/react/listening-w5b-behavior.test.tsx` + `tooling/verify-listening-analytics-flow.mjs` |
| `frontend/tests/listening-browse-next-behavior.test.mjs` | Removed `LEGACY` regex check (`available_modes`, safe error) on deleted `listening-browse.js`; kept Next parity gate checks. | `tests/react/listening-w5b-behavior.test.tsx` + `tooling/verify-listening-browse-flow.mjs` |
| `frontend/tests/listening-landing-counts.test.mjs` | Removed imports & DOM/unit tests of deleted `listening-{landing,browse,list-paging,practice,skills,tests-list,analytics}.js` (incl. `throws rather than silently truncating at the guard`); kept `173_listening_tests_practice_type.sql`, router `types`, and W5c `listening-test-player.js` (`BACK_TARGETS`, practice scrub) checks. | `tests/react/listening-w5b-behavior.test.tsx` (`ListeningTestsBehavior` max-pages `20x100` guard boundary error + paging/counts) + `tests/react/listening-library-loading-navigation.test.tsx` + `tooling/verify-listening-*-flow.mjs` |
| `frontend/tests/listening-landing-next-behavior.test.mjs` | Removed `LEGACY` regex fallback check on deleted `listening-landing.js`; kept Next parity gate checks. | `tests/react/listening-w5b-behavior.test.tsx` + `tests/react/listening-library-loading-navigation.test.tsx` + `tooling/verify-listening-landing-flow.mjs` |
| `frontend/tests/listening-mcq-sessions-pages.test.mjs` | Removed `BROWSE_JS` and `ANALYTICS_JS` source regex assertions on deleted scripts; kept HTML/CSS + admin contract checks. | `tests/react/listening-w5b-behavior.test.tsx` + `tooling/verify-listening-{browse,analytics}-flow.mjs` |
| `frontend/tests/listening-mini-test.test.mjs` | Removed `MINI_JS` and `LIST_JS` regex assertions (`test_type=mini`, `/40`, submitted-only completion, `fetchAllTests('full')`); kept HTML hierarchy & W5c player/review/hub link checks. | `tests/react/listening-w5b-behavior.test.tsx` + `tooling/verify-listening-{mini-test,tests}-flow.mjs` |
| `frontend/tests/listening-page-shell.test.mjs` | Removed `LANDING_JS` `/api/listening/overview` regex test on deleted `listening-landing.js`; kept `listening.html` shell & CSS decouple checks. | `tests/react/listening-library-loading-navigation.test.tsx` + `tooling/verify-listening-landing-flow.mjs` |
| `frontend/tests/listening-practice-next-behavior.test.mjs` | Removed `LEGACY` regex rollback checks on deleted `listening-practice.js`; kept Next parity gate checks. | `tests/react/listening-w5b-behavior.test.tsx` + `tooling/verify-listening-practice-flow.mjs` |
| `frontend/tests/listening-skills.test.mjs` | Removed `JS` regex checks (`test_type=drill`, 11 `SKILLS`, paging, submitted attempts, labelled dictation); kept `listening-skills.html` structure & token checks. | `tests/react/listening-w5b-behavior.test.tsx` + `tooling/verify-listening-skills-flow.mjs` |
| `frontend/tests/listening-supabase-bootstrap.test.mjs` | Lowered remaining `listening-*.js` threshold from `>= 10` to `>= 3` (`listening-{review,test-dictation,test-player}.js` left for W5c). | `tests/listening-supabase-bootstrap.test.mjs` |
| `frontend/tests/listening-test-dictation.test.mjs` | Removed `listening-{tests-list,mini-test,skills}.js` `DICT_HREF` checks; kept `listening-test.html#res-dictation`, dictation page/API, and admin dictation report checks. | `tests/react/listening-w5b-behavior.test.tsx` |
| `frontend/tests/listening-tests-list.test.mjs` | Removed `JS` regex assertions (`listening-tests-list.js`, `listening-list-paging.js`); kept `listening-tests.html` + `listening-tests.css` shell & status-filter button checks. | `tests/react/listening-w5b-behavior.test.tsx` + `tooling/verify-listening-tests-flow.mjs` |
| `frontend/tests/react/listening-w5b-behavior.test.tsx` | Added `7` Vitest/jsdom behavioral parity tests covering `ListeningAnalyticsBehavior`, `ListeningTestsBehavior` (incl. max-pages `20x100` guard boundary rejection), `ListeningMiniTestBehavior`, `ListeningSkillsBehavior`, `ListeningPracticeBehavior`, `ListeningLandingBehavior`, and `ListeningBrowseBehavior`. | `npm --prefix frontend run test:react` |

## LEGACYJS-0075 W5a — 2026-12-05

Spec `specs/0075-legacy-public-js-retirement` T006 (G10-T07-W5a) deletes 5
student Listening drill scripts in `frontend/public/js/` (1,659 lines):
`listening-practice-run.js` (505), `listening-dictation.js` (459),
`listening-mcq.js` (248), `listening-tf.js` (242) and `listening-gist.js`
(205). Their learner pages are owned by Next routes under
`frontend/app/(authed-listening)/listening/(standalone-exercises)/{dictation,mcq,tf,gist}`
and `frontend/app/(authed-listening-practice-run)/listening/practice-run/` with
`lib/listening-standalone-dictation-model.mjs`,
`lib/listening-standalone-exercise-model.mjs` and
`lib/listening-practice-run-model.mjs`; no Next code or kept `public/js` file
loads these scripts (`listening-test-dictation.js:5-6` header comment reworded
to avoid naming `listening-dictation.js`). `.github/workflows/next-native-browser.yml`
drops the 5 deleted script paths from its workflow path filters. Retired HTML
fixtures stay (ADR-005); assertions on them are kept where not coupled to the
deleted script. One row per test edited or retired (FR-002):

| Test file | Assertions removed (only those reading a deleted script) | Disposition | Replacement that holds the invariant now |
|---|---|---|---|
| `listening-dictation.test.mjs` | `JS_PATH`/`JS` and `Sprint 11.2 — dictation JS contract` (`?content_id`, `/boot`, `POST /api/listening/attempts`, `listen_count`, 4 diff ops, `escapeHtml`, Supabase ref, segment bounds, `referenceFromDiff`, completion tabs) | port | Next standalone dictation route + `lib/listening-standalone-dictation-model.mjs`, pinned in `listening-standalone-dictation-next-behavior.test.mjs` and `verify-listening-standalone-dictation-flow.mjs`; static HTML page/DOM assertions kept |
| `listening-gist-tf-pages.test.mjs` | `USER_GIST_JS`/`USER_TF_JS` and JS assertions (`mode=gist`, `ai_used`/`keyword`, `mode=true_false`, `T`/`F`/`NG`, client answer stripping, per-statement paint, all-answered check) | port | Next standalone Gist & T/F routes + `lib/listening-standalone-exercise-model.mjs`, pinned in `listening-standalone-next-behavior.test.mjs` and `verify-listening-standalone-flow.mjs`; user/admin HTML assertions kept |
| `listening-mcq-sessions-pages.test.mjs` | `USER_MCQ_JS` and user-MCQ JS assertions (`mode=mcq`, client `answer_idx` strip, `escapeHtml`, Supabase ref) | port | Next standalone MCQ route + `lib/listening-standalone-exercise-model.mjs`, pinned in `listening-standalone-next-behavior.test.mjs` and `verify-listening-standalone-flow.mjs`; user/admin MCQ HTML + Browse + Analytics assertions kept |
| `listening-practice-run.test.mjs` | entire file retired (imported `listening-practice-run.js` helpers, regexed JS runner wiring, pinned `listening-practice-run.html` `<script src="/js/listening-practice-run.js">` & static DOM IDs) | retire (Next owner) | `app/(authed-listening-practice-run)/listening/practice-run/practice-run-player.tsx` + `lib/listening-practice-run-model.mjs`, verified in `listening-practice-run-next-model.test.mjs` (ported `isChoicePracticeQuestion` and malformed-bundle contract checks), `listening-practice-run-next-behavior.test.mjs`, `tests/react/listening-practice-run-audio-scope.test.tsx` (Q1 whole-clip toggle → Q2 segment restoration, `reset()` rewind, `auto-loop` disabled), and `verify-listening-practice-run-flow.mjs` (covers both miss-loop and whole-clip-Q1 → scoped/rewound/non-looping Q2 browser check) |
| `feedback-widgets.test.mjs` | `read('js', 'listening-{mcq,tf,gist,dictation}.js')` page-level flag regexes | port | `tests/react/listening-standalone-feedback-flag.test.tsx` renders `ListeningStandaloneWorkspace` (`mcq`, `true_false`, `gist`) and `ListeningStandaloneDictation` with mocked `window.AverFeedback.attachCardFlag` asserting `skill: 'listening'`, `contentId`, and `label: 'Báo lỗi bài này'`; HTML widget checks kept |

## LEGACYJS-0075 W4b — 2026-11-23

Spec `specs/0075-legacy-public-js-retirement` T005 (G10-T07-W4b) deletes 11
error-log, grammar, speaking, vocab and writing-queue scripts in
`frontend/public/js/` (3,175 lines): `admin-error-logs.js` (566),
`admin-speaking-sessions.js` (483), `admin-writing-queue.js` (438),
`admin-speaking-topics.js` (404), `admin-vocab-exercises.js` (271),
`admin-vocab-d1.js` (249), `admin-grammar-analytics.js` (191),
`admin-grammar-articles.js` (160), `admin-vocab-lemmas.js` (159),
`admin-vocab-stats.js` (153) and `admin-grammar-recommend.js` (101). Their
pages are Next routes under `frontend/app/(authed-admin)/(error-logs)/`,
`(authed-admin-grammar-*)`, `(authed-admin-speaking-*)`, `(authed-admin-vocab)`
and `(authed-admin-writing-queue)`, with their `lib/admin-*-model.mjs` models;
no Next code, kept `public/js` file or browser flow loads these scripts. The CI
path filter drops the 9 lines naming them, and
`tooling/verify-admin-grammar-analytics-flow.mjs` drops its rollback-page block
(CI already ran it with `--next-only`, now a no-op). Retired HTML fixtures stay
(ADR-005); assertions on them are kept. One row per test edited (FR-002):

| Test file | Assertions removed (only those reading a deleted script) | Disposition | Replacement that holds the invariant now |
|---|---|---|---|
| `admin-error-logs-humanize.test.mjs` | ran `humanizeError` from `admin-error-logs.js` in a VM | port | same 19 cases now import `humanizeError` from `lib/admin-error-logs-model.mjs` (the function the Next page uses) |
| `rollback-exposure-line.test.mjs` | ran `_exposureLine()` from `admin-error-logs.js` in a VM; panel wiring pin | port | executed `normalizeRollbackPayload` (clamp flag, requested vs measured minutes, no exposure → `null`) and `formatWindow`; pins on the Next `<ExposureLine>` (evaluated cohort only, `ít nhất` + `cận dưới` + `is-warning` when not exact, clamp note with both numbers, other cohorts listed as "Không tính vào sàn"), the Next window picker (30 phút / 24 giờ / 7 ngày / 30 ngày) and `<ExposureLine metrics={rollback} />`; fixture option pins kept. Clamp copy is now "không thuộc cửa sổ đã yêu cầu" |
| `admin-error-logs.test.mjs` | controller pins (stats, list, dismiss/undismiss, test error, `escapeHtml`, vi-VN, noise filter, `generateTestError`, `humanizeError`) | port | `admin-error-logs.tsx`: same endpoints through `window.api`, no `dangerouslySetInnerHTML`, `hideNoise` default on and filtering by `humanizeError(row).noise`, `generateTestError` → `setHideNoise(false)`; model `formatLogTime` vi-VN and the humanize categories; fixture pins kept |
| `adr-012-telemetry.test.mjs` | triage refresh, migration-stats and rollback-metrics pins on `admin-error-logs.js` | port | dismiss/undismiss and the test error each refresh `loadLogs`, `loadStats`, `loadMigration`; migration truncation note; rollback query built with `URLSearchParams` (route encoded); model reads `error_verdict`/`vitals_verdict` and the page renders both `VerdictLine`s; `insufficient-sample` surfaced |
| `admin-progressive-loading-toggle.test.mjs` | 5 wrapper pins (`logs-table-wrap`, `top-wrap`, `saved-wrap`, `zero-wrap`, `gra-table-wrap`) | retire | Next owners render from React state with no hidden-toggle wrapper: `admin-error-logs-next-behavior`, `admin-grammar-analytics-next-behavior`, `admin-grammar-articles-next-behavior` |
| `admin-toast.test.mjs` | 8 scripts in the showBanner list; speaking-sessions 5 s and writing-queue hybrid timing | port | list keeps `admin-reading-attempts.js` (W4c); Next speaking sessions and writing queue use `<StatusBanner>` with errors kept until the next action and no native dialogs. **Difference:** success banners no longer auto-dismiss after 5 s |
| `admin-daily-board.test.mjs` | `?session=` deep link and `feedbackReport` pins on `admin-speaking-sessions.js` | port | Next sessions page reads `params.get('session')` and loads the detail; `<FeedbackReport feedback={response.feedback} />`; the model reads `fc_feedback`, `lr_feedback`, `gra_feedback`, `p_feedback`, `strengths`, `improvements`, `grammar_issues` |
| `admin-speaking-extract.test.mjs` | sessions/topics controller pins (page limit, endpoints, vi-VN, state, `initSupabase`) | port | `PAGE_LIMIT = 50` with offset paging; typed client `lib/admin-speaking-sessions-api.ts` names `/admin/sessions`, detail, both regrades and rebuild-summary; Asia/Ho_Chi_Minh vi-VN format; topics state (list snapshot, `part` default 1, question snapshot) and `/admin/topics`, `/questions`, `/generate-questions`; both read the account from `useAdminProfile`, no own Supabase client. **Difference:** the user filter sends `user_email` instead of reading `/admin/users` first |
| `admin-grammar-extract.test.mjs` | endpoint pins on the 3 grammar controllers | port | Next articles list + `/{slug}/preview`, analytics `?days=${nextDays}`, recommend POST with `draft_suppressed` and the `seq` stale guard |
| `admin-grammar-analytics-next-behavior.test.mjs` | 5 rollback-client pins | retire | the same file's Next pins (`requestId === sequence.current`, "Dấu — không có nghĩa là 0", per-section empty copy) |
| `admin-grammar-articles-next-behavior.test.mjs` | rollback-client test (analytics status, stale guard, learner link) | retire | the same file's Next pins: contradictory `analytics_status` rejected, `requestId` guards, executed `grammarStudentHref` |
| `admin-grammar-recommend-next-behavior.test.mjs` | `requestId !== runSequence` on the rollback client | retire | same test's Next `id === seq.current` and edit-invalidation pins |
| `admin-vocab-extract.test.mjs` | stats, D1 and lemma controller pins | port | Next `/admin/vocab/stats`, `/admin/flashcards/stats?days=`, `vocab-flag`; D1 `PAGE_LIMIT = 50` offset paging and GET/PATCH/DELETE `/admin/vocab/d1-questions`; lemma GET/POST/DELETE `/admin/vocab/lemmas/overrides`; vi-VN dates. Lemma pages now load 100 rows per page |
| `admin-system-extract.test.mjs` | `admin-vocab-exercises.js` endpoint pins | port | Next exercises list, per-item `/${action}`, `/bulk`, `/d1/generate-batch` |
| `admin-writing-status-next-behavior.test.mjs` | rollback queue link to `/admin/writing/status?essay_id=` | port | executed `writingQueueDestination` sends a pending essay to `/admin/writing/status?essay_id=…` |
| `assignment-analysis-level.test.mjs` | queue level pill pins on `admin-writing-queue.js` | port | Next row renders `L{row.analysisLevel}`; executed `normalizeWritingQueueRow` keeps L4 and rejects L9; fixture CSS pin kept |
| `grade-queue.test.mjs` | 20 controller pins (overdue, poll, row open, queue context, no-image badge, list endpoint, bulk deliver, selection, mock lane, mock minimum, grade-anyway/skip, `?status=` deep link) | port | executed `isWritingEssayOverdue`, `shouldPollWritingQueue`, `writingQueueDestination`, `writingQueueApiPath` (`mock=false`/`mock=true`), `normalizeBulkDelivery` (counts must match), `writingMockMinimum`, `normalizeWritingQueueFilters` (lanes, `''` → all, default graded); Next pins on `gradeQueue` sessionStorage, "Thiếu hình", bulk POST then canonical re-read, `bulkable` on reviewed only, select-all, grade/skip behind a confirm dialog, start-grading and mock skip-grading paths. **Difference:** list reads the paged `/admin/writing/essay-queue` (25 per page) instead of `/admin/writing/essays?limit=200`; grade opens `/admin/writing/grade` |
| `mock-tests-cockpit.test.mjs` | `mocklane`/embed hooks, `_stripEmbedChrome`, `openEssay`, `_withEmbed` on `admin-writing-queue.js` | port | `mocklane=1` → mock lane, `embed=1` drops header and lane rail, lane change never sets embed; executed `writingQueueDestination` carries `mocklane=1&embed=1` to status and grade and drops them off the cockpit. **Difference:** in the cockpit the filter toolbar stays visible (only header and lanes are dropped). Fixture pins for grade/status/instructor pages kept |

## LEGACYJS-0075 W4a — 2026-11-23

Spec `specs/0075-legacy-public-js-retirement` T005 (G10-T07-W4a) deletes 10
overview/system/traffic scripts in `frontend/public/js/` (1,360 lines):
`admin-overview.js` (249), `admin-dashboard.js` (200), `admin-feedback.js`
(277), `admin-alerts.js` (134), `admin-ai-usage.js` (132), `admin-usage.js`
(128), `admin-foot-traffic.js` (98), `admin-usage-util.js` (58),
`admin-instructors.js` (47) and `admin-embed.js` (37). `/admin`,
`/admin/usage`, `/admin/system/alerts`, `/admin/system/ai-usage`,
`/admin/foot-traffic`, `/admin/feedback`, `/admin/instructors` and the three
embedded mock pages are owned by Next routes with their `lib/admin-*-model.mjs`
models; no Next code, kept `public/js` file or browser flow loads these
scripts. `admin-usage-util.js` loses its last consumers (`admin-classes.js` in
W3b, `admin-usage.js` here). The CI path filter drops the two deleted paths.
`tooling/verify-admin-feedback-flow.mjs` drops its rollback-page block (it
opened `/pages/admin/feedback/index.html`, whose script is deleted; CI already
ran the flow with `--next-only`, now a no-op).
Retired HTML fixtures stay (ADR-005); assertions on them are kept. Gaps are
recorded, not built. One row per test edited in the same PR (FR-002):

| Test file | Assertions removed (only those reading a deleted script) | Disposition | Replacement that holds the invariant now |
|---|---|---|---|
| `admin-dashboard-redesign.test.mjs` | `before()` read `admin-dashboard.js`, so all 14 tests failed; JS pins on dual fetch, `renderSpark`/`renderDelta`/`renderChart`, `_trends` cache | port | same file: fixture describe kept as is; new pins on `admin-overview.tsx` (native `Sparkline`/`AreaChart` with `currentColor`, six tiles, series + `Delta` slots, trend tablist, "Cần chú ý" counts, `getAdminDashboardOverview`/`Trends`, trends failure → `setTrends(null)` only, tab switch reads cached `trends[seriesKey]`), the overview layout stylesheets, `admin-overview.css` banner token, and executed `periodDelta`/`chartPoints`. `charts/sparkline.js` pins unchanged |
| `dashboard-tweaks.test.mjs` | `before()` read `admin-dashboard.js`; JS pins on `load('windowed')`, `.db-card--windowed`, `fmtTokens`, `setLoading`, `_reqId` | port | same file: fixture and backend pins kept; all-time tiles shimmer only on `loadingScope === 'all'`, the 2 windowed tiles on any load, window change → `loadOps(windowDays, 'windowed')`, refresh → `loadAll('all')`, `opsSequence` stale guard, `db-refresh` disabled while loading; executed `formatTokens` (K/M/B, `—`) and `normalizeTrendsPayload` |
| `viewers-anonymous.test.mjs` | `before()` read `admin-dashboard.js`; JS pins on the visitors split | port | same file: backend + fixture pins kept; tile renders `formatInteger(ops.visitors.count)` with "đăng nhập · … lượt ẩn danh" split; executed `normalizeOpsPayload` keeps `count/authenticated/anonymous/windowDays` |
| `sprint-18-2-dashboard.test.mjs` | controller slot ids, listener wiring, `/admin/dashboard/overview?visitors_window=`, `v == null → '—'`, no inline colour in `admin-dashboard.js` | port | same file: fixture + chrome pins kept; six rendered values, 7/30/90 options, windowed reload, refresh, `getAdminDashboardOverview(days)`, executed `formatInteger(null)`/`formatTokens(undefined)` → `—`, no inline colour/bg in `admin-overview.tsx` |
| `admin-overview.test.mjs` | 7 controller pins on `admin-overview.js` (GET, 5-min refresh, visibility pause, stale refocus, `escapeHtml`, vi-VN, `is-warning`) | port | same file: Next `admin-overview.tsx` (`getAdminContentOverview`, `REFRESH_MS`, visible-only interval, `visibilitychange` stop, `lastContentAt` ≥ `REFRESH_MS`, no `dangerouslySetInnerHTML`, vi-VN, `is-warning` when undismissed > 0); fixture pins kept |
| `admin-listening-reporting-wave2.test.mjs` | Listening tile pins on `admin-overview.js` | port | same file: `SkillStat` "Đúng TB" formats `avg_score_7d` as `Math.round(value * 100)%` (no `toFixed(2)`) and "Chép ch.tả 7d" reads `dictation_7d` in `admin-overview.tsx` |
| `admin-reading-next-behavior.test.mjs` | `skills.reading?.avg_score_7d` pin on rollback `admin-overview.js` | port | same file: Next card formats Reading accuracy as a percentage; fixture slot pins kept |
| `admin-progressive-loading-toggle.test.mjs` | 6 wrapper pins (`users-wrap`, `alr-sessions-wrap`, `alr-grading-wrap`, `ft-body`, `usage-table-wrap`, `code-usage-table-wrap`) | retire | Next owners render tables from React state with no hidden-toggle wrapper: `admin-ai-usage-next-behavior`, `admin-alerts-next-behavior`, `admin-foot-traffic-next-behavior`, `admin-usage-next-behavior` |
| `admin-toast.test.mjs` | `admin-dashboard.js` in the showBanner list; "dashboard keeps persist:true" | port | list drops to 9 kept scripts; overview load error is an inline `role="alert"` `db-banner` cleared only by the next load (one `setOpsError(null)`, no timer) |
| `feedback-admin-inbox.test.mjs` | endpoint, optimistic toggle, coverage and identity pins on `admin-feedback.js`; helpers extracted from it in a VM | port | same file: `admin-feedback.tsx` GET/PATCH, waits for the server echo then re-reads canonical state (no optimistic flip, per AGENTS › Source of truth), unavailable/partial copy and `≥` lower bound; executed `normalizeFeedbackFilters`, `groupFeedbackItems`, `feedbackDeepLink`, `averageRating`, `normalizeFeedbackInbox` (unavailable ≠ empty, partial needs `truncated`); fixture/CSS/chrome pins kept. Deep links now go to `/admin/reading/preview?test_id=…#qN` and `/admin/listening/tests` (no `?test=` on Listening: the list has no test-id search yet) |
| `feedback-widgets.test.mjs` | `^(practice\|exercise):` pin on `admin-feedback.js` | port | executed `feedbackDeepLink` returns `null` for `practice:`/`exercise:` ids |
| `foot-traffic-truncated-banner.test.mjs` | ran `render()` of `admin-foot-traffic.js` on a stub DOM | port | executed `normalizeFootTrafficPayload` + `formatTrafficCount` (`≥` when partial) and the `partial && aft-banner is-warning` pin in `admin-foot-traffic.tsx`; the backend sets `data_status: "partial"` whenever it sets `truncated` (`backend/routers/admin.py` `foot_traffic`). A payload without `data_status` is now rejected instead of shown as complete. Fixture pin kept |
| `sprint-17-4-foot-traffic.test.mjs` | endpoint, summary ids, `esc(p.path)`, inline-style pins on `admin-foot-traffic.js` | port | `admin-foot-traffic.tsx`: `/admin/analytics/foot-traffic?${params}`, three summary counts, top pages, `DailyChart`, path as React text, only height/width inline styles |
| `sprint-17-2-usage.test.mjs` | `admin-usage-util.js` helpers; `admin-usage.js` wiring | port | executed `formatUsageCost`/`Count`/`Date`, `filterUsageRows`, `sortUsageRows` (nulls last, email fallback); `admin-usage.tsx` `code_id` branch, both endpoints, no injected HTML or inline colour, both empty states. Cost `0` now shows `$0.0000` (was `$0`). **Gap:** sort is a select with one fixed direction per field (no asc/desc toggle) |
| `sprint-17-3-cohorts.test.mjs` | "reused usage-util still exports formatters" | retire | util has no consumer left; class formatting is pinned in the same file's Next class wiring tests (W3b) |
| `sprint-18-3-components.test.mjs` | no-inline-colour pins on `admin-usage.js` and `admin-foot-traffic.js` | port | same check on `admin-usage.tsx` and `admin-foot-traffic.tsx`, plus a JSX `style={{…}}` colour/background guard |
| `admin-system-extract.test.mjs` | `/admin/ai-usage?days=` and `/admin/alerts` pins on the deleted controllers | port | `admin-ai-usage.tsx` builds `/admin/ai-usage` with optional `?days=`; `admin-alerts.tsx` reads `/admin/alerts?limit=30` |
| `mock-cockpit-consolidation.test.mjs` | `admin-embed.js` adds `is-embedded` and returns early without `?embed=1` | port | Next `mock-exams` reads `embed === '1'`, `mock-live`/`mock-reviews` pages pass `params.embed === '1'`, and all three owners drop their hero behind `{!embedded && <>`; fixture pins (helper tag order, `data-embed-hide`) kept |

## LEGACYJS-0075 W3b — 2026-11-23

Spec `specs/0075-legacy-public-js-retirement` T004 (G10-T07-W3b) deletes the 2
class/student scripts in `frontend/public/js/`: `admin-classes.js` (4,053
lines) and `admin-students-panel.js` (644). `/admin/classes`,
`/admin/classes/[cohortId]` and `/admin/students` are owned by the Next routes
under `frontend/app/(authed-admin-classes)/` and
`frontend/app/(authed-admin-students)/`, with `lib/admin-classes-model.mjs`,
`lib/admin-class-{detail,homework,submissions,student-work}-model.mjs` and
`lib/admin-students-model.mjs`; no Next code, kept `public/js` file or browser
flow loads these scripts. The helpers they imported (`admin-usage-util.js`,
`course-explanation-format.js`, `course-report.js`) keep other consumers.
Retired HTML fixtures stay (ADR-005); assertions on them are kept. Where a
legacy feature has no Next counterpart the row says **Gap**; gaps are recorded,
not built, in a retirement wave. One row per test edited in the same PR
(FR-002):

| Test file | Assertions removed (only those reading a deleted script) | Disposition | Replacement that holds the invariant now |
|---|---|---|---|
| `admin-action-log.test.mjs` | all tests ran the log slice of `admin-classes.js` in a VM or read its wiring | port | same file, now on `admin-class-homework.tsx` (before → after due text, flip counts, student + assignment names, "Không khôi phục được câu nào", Asia/Ho_Chi_Minh, no injected HTML, error ≠ empty, "Xem thao tác cũ hơn" only with `has_more` + `next_before`, append on paging, `logSequence` stale guard, load on first open, reload after a due change, `audit_logged === false` banners on both write paths) and `normalizeActionLog`. **Gap:** an open log is not reloaded after "Trả bài" (that write lives in the submissions panel); legacy reloaded it |
| `admin-assign-subgroup.test.mjs` | all tests read `admin-classes.js` (give payloads, `whoRecipients`, backfill picker, effort modal) or its retired page ids | port | same file, now on `validateHomeworkDraft` / `homeworkDraft` (one payload builder: `student_ids` null for the class, the picked ids for a group, empty group refused, dialog starts on the class) and the panels: recipient select + member checkboxes from the loaded roster, "Giao cho N học viên" / "Giao cho cả lớp", backfill POST (empty body for the class, ids for a group), tick list for group assignments, "Chọn ít nhất một học viên cần thêm", "Mọi học viên phù hợp đều đã có bài này.", effort report by bank + assignment, Vietnamese state labels, unactivated marker, stale ≠ empty, sections/combined %/total minutes, unsubmitted essay message |
| `admin-course-writing-form-errors.test.mjs` | `renderStudentWriting` run from `admin-classes.js` | port | same file, now on `WritingReport` in `admin-class-submissions.tsx` (`formOnly = ok === true && issues.length > 0`, `data-ok` / `data-form`, "Đúng ngữ pháp, còn lỗi trình bày — tính là đúng", the issue note, `ISSUE_KIND` "hình thức", "Không có lỗi…" only when clean, `clean / total câu đúng ngữ pháp`, `ok` read as stored). **Gap:** no line counting the form-only sentences ("N câu đúng ngữ pháp nhưng còn lỗi trình bày") |
| `course-explanation-format.test.mjs` | `admin-classes.js` in the "every renderer uses `formatCourseExplanation`" list | retire (deleted surface) | the learner renderers keep the pin. **Gap:** the Next admin submissions panel renders explanations with its own React-escaped `InlineMd` (bold only), not the shared formatter's paragraphs and lists |
| `admin-students-next-behavior.test.mjs` | "legacy panel confirm no longer claims essays are erased" read `admin-students-panel.js` | port | same test, now on the native archive dialog ("Bài làm, điểm và lịch sử được giữ nguyên.", no erase claim) plus `existsSync(admin-students-panel.js) === false` |
| `admin-a11y-labels.test.mjs` | students toolbar / bulk / row-checkbox labels read the merged page + `admin-students-panel.js` | port | same describe, now on `admin-students-directory.tsx`: search input inside `<Field label="Tìm học viên">` (a real `<label>`), bulk select `aria-label="Lớp cần thêm"`, per-row and select-all checkbox labels. grade.html pins unchanged |
| `admin-student-listening.test.mjs` | drawer Listening stats, reset and deep links in `admin-students-panel.js` | port | same file, now on the profile dialog: four stats from `detail.listening`, accuracy `null` → "—", unactivated and failed-read messages. **Gap:** no deep links to the Listening attempts / dictation reports filtered by the learner, and "Bỏ dở" has no warning style |
| `sprint-18-3-2-students-chrome.test.mjs` | merged page + `admin-students-panel.js` (no WC chrome, adm-* use, CRUD, summary, CSV, search, tabs) | port | same file, now on `/admin/students` `page.tsx` + directory: no WC/aw-/Tailwind/lucide, `aver-admin-chrome active="classes" subsection="students"`, shared Dialog/Field, no inline colour, `AdminAccessGate`, POST/PATCH/archive DELETE, writing summary, CSV upload, new-essay link, search, the two tabs |
| `student-hub-drawer.test.mjs` | drawer markup, endpoints, header, assign deep link and focus trap in `admin-students-panel.js` | port | same file, now on `ProfileDialog` + the shared `Dialog` (role/aria-modal/labelledby, Tab trap, Esc unless busy, focus returns to opener), both endpoints via `Promise.allSettled` with visible failure, `essay_history`, bands line, `assignmentHref` → `?assign_student`. assignments.html pins unchanged. **Gap:** the profile is a centred dialog, not a right slide-over |
| `admin-students-redesign.test.mjs` | merged page + `admin-students-panel.js` (WC.bootstrap, 36 DOM ids, thead, goal cell, row actions, endpoints, payload, summary, debounce, English microcopy, WF-1 bulk) | port (surviving invariants) / retire (legacy-only pins) | same file, now on the directory: panel file absent, thead = selection + Học viên/Lớp/Tài khoản/Mục tiêu/Thao tác, `formatBandGoal` executed (one "Chưa đặt" when empty), Vietnamese actions and no English, no decorative emoji, all seven endpoints, 300 ms debounce, canonical summary fields, multi-cohort cell with `⚠ lookup failed`, bulk POST, one active-cohort read. admin-writing.css and admin/users WF-1 pins unchanged. Retired with the file: WC.bootstrap/IIFE/fonts, the 36 ids, `data-act` values, legacy microcopy list (replacement: `admin-students-next-behavior.test.mjs`, `verify-admin-students-flow.mjs`). **Gap:** the name button that opens the profile has no label saying it opens the profile (screen readers hear only name + code) |
| `admin-confirm-danger.test.mjs` | cohort `removeMember` via `confirmDanger` read `admin-classes.js`; the archive confirm read `admin-students-panel.js` | port | same tests, now on `admin-class-detail.tsx` (remove-member button opens the confirm dialog, the action runs only from it, DELETE then `loadOverview(true)`, no native `confirm(`) and `admin-students-directory.tsx` (archive opens its own reason dialog, no `confirm(` / `confirmDanger`). Helper and legacy-fixture pins unchanged |
| `admin-progressive-loading-toggle.test.mjs` | `#list-table-wrap` and `#roster-table-wrap` rows read `admin-classes.js` | retire (deleted surface) | the two rows are dropped; the Next directory and class detail render tables from React state with no hidden wrapper (`admin-classes-next-behavior`, `admin-class-detail-next-behavior` cover the empty and failed states). Other rows unchanged |
| `admin-toast.test.mjs` | "admin-classes.js routes messages through showToast" and "students setAlert delegates" read the two deleted files | port | now on the Next owners: `StatusBanner` (`role="alert"` for errors) used by the class directory, detail, homework and submissions panels with no native `alert(`/`confirm(`; the students directory error banner has no timer. Helper, other pages and the HTML-fixture `toast.js` pins unchanged |
| `sprint-17-5-reassignment.test.mjs` | cohort add/remove member wiring, confirm gate and Pattern #26 read `admin-classes.js` | port | same describe, now on `admin-class-detail.tsx`: POST `/students` with `student_id`, DELETE `/students/{id}`, remove-member confirm dialog, no inline colour, add-member Dialog + form + "Học viên" field. Codes describe and HTML-fixture pins unchanged |
| `sprint-18-1-ia.test.mjs` | `COHORTS_JS` (`populateStudentPicker`, GET `/admin/students`, Pattern #26) read `admin-classes.js` | port | now on `admin-class-detail.tsx`: picker is a `<select>` inside the "Học viên" Field, filled from GET `/admin/students?limit=200` through `normalizeStudentOptions`, no inline colour. Other describes unchanged |
| `sprint-18-3-components.test.mjs` | `admin-classes.js` entry in the no-inline-colour list | retire (deleted surface) | the entry is dropped; the Next class detail's no-inline-colour pin lives in `sprint-17-5-reassignment` and `sprint-18-1-ia` |
| `sprint-17-3-cohorts.test.mjs` | class controller wiring (cohort_id branch, members endpoint, create/archive, roster formatters, Pattern #26) read `admin-classes.js` | port | same describe, now on the directory + `[cohortId]` route: roster route keyed by `cohortId` reading `/members`, list via `getAdminCohorts({ withRollup: true })`, POST create, PATCH `is_active`, `student_code` cell, unreadable sessions stay "Không đọc được", `formatMoney(ai_cost_usd)`, no inline colour. Usage-util, chrome and HTML-fixture pins unchanged |
| `admin-due-date-edit.test.mjs` | the "Đổi hạn nộp" slice of `admin-classes.js` run in a VM (Vietnam-time parts, first press without confirm flag, flip counts, second press, invalidation on date/time change, reopen forgets, conflict) plus page ids | port | same file: `dueParts` executed (19:00 VN, past-midnight UTC, empty/invalid → "" / 19:00) and `saveDue` / `openDue` / the due Dialog in `admin-class-homework.tsx` pinned (flag only when date and time equal the warned pair, `expected_due_at`, cleared date → null, close + `canonicalMutation`, both flip counts and stale note, "Vẫn đổi hạn", date/time edits clear the confirmation, reopen resets it, conflict loads `current_due_at` and reloads). Round-trip and conflict execution stay in `admin-class-homework-next-behavior`. **Gap:** none found; behaviour change: on conflict the Next dialog stays open on the canonical due instead of closing |
| `admin-return-student-work.test.mjs` | `returnStudentWork` from `admin-classes.js` run with fake `confirmDanger` / `api` / `toast`, plus the `cw-return` button gate | port | same file: `canReturnSubmission` executed (published + `sealed === false` only; unknown seal stays closed) and `returnWork` / the return Dialog in `admin-class-submissions.tsx` pinned (button only opens the dialog, the one `/return/` POST is in the dialog action, the copy says work is kept and drafts restored, canonical `loadTally(true)` + `onMutation()` after the write, restored-count vs "phải viết lại" error, server message kept verbatim, no reload on failure, blocked reasons for closed or sealed assignments). The open-log reload gap is recorded on `admin-action-log` |
| `admin-classes-course-truth.test.mjs` | `courseLabel` / picker helpers lifted from `admin-classes.js` and run with stubs, `loadCourses` filter, GĐ 1b `showTab` / lazy students panel | port (course truth) / retire (merged-page tabs) | same file: `CourseCell` order (unresolved id → "Không đọc được khoá" / "Khoá không còn trong danh mục" before "Chưa gán khoá"), code chip + archived mark, `courseOptionLabel`, unknown course kept as its own option, `cohortDraft` → `validateCohortDraft` keeps the course id on rename and sends null only when unassigned, `getAdminCourses()` without `is_active`, picker locked when the catalogue fails. The tab-sync and lazy-panel pins retired: Lớp and Học viên are separate routes with static `subsection` (pinned in `sprint-18-3-2-students-chrome`, `admin-students-next-behavior`) |
| `admin-question-picker.test.mjs` | `toggleQpick` / `renderQpick` from `admin-classes.js` run with a fake DOM, plus wiring, page ids and `speaking-assignment.css` rules for the legacy picker | port | same file: `validateHomeworkDraft` executed (question_ids keep click order, wrong count or unready question refused with "Chọn đúng N câu đã sẵn sàng.", random mode sends null) and `normalizeQuestions` (giveable=false stays listed with its voice/audio reason); the homework panel pinned for the visible order number with sr-only label, de-select reflow, radiogroup default "Web bốc ngẫu nhiên", mode change clears picks, stale-response guard, reload on topic/Part, preview button outside the label, one shared player, stop on second press, error releases it, no button without audio. **Gap:** over-picking is blocked (disabled) instead of replacing the first pick; no difficulty chip; no footer saying how many are still missing |
| `admin-classes-homework.test.mjs` | `dueLabel` … `renderHomework` helpers, give flow, mode picker, delete guard, load latch, paper picker and late-response guard from `admin-classes.js` run with stubs | port / retire (superseded) | same file on `admin-class-homework.tsx` + model: one warning style only for "chưa nộp, đã quá hạn", late shown neutral, null or partial progress → "Không đọc được", `no_account` line, `formatDue` (Không hạn / Hạn không đọc được / Vietnam time), unactivated banner after a give, `due_date` + `due_time` sent (no `due_at`), `defaultVietnamDueDate` executed at the 19:00 and midnight edges, no browser-local getters, Speaking modes only practice/test_part, Đóng bài instead of Xóa when submitted / timed start / unknown progress, Mở lại, error ≠ empty, `reconcile_failed` banner. Paper picker and late-library pins retired in favour of `admin-class-homework-next-behavior` ("keeps protected Cambridge papers assignable only through controlled practice", "does not turn a failed exam library into an empty catalog", "preview uses generated API types and drops stale bank responses"): leaving exam-only papers out was replaced on purpose by controlled practice |
| `admin-tally.test.mjs` | `renderTally` / `tallyRow` / `hhmm` from `admin-classes.js` run with stubs, workspace tabs, generation guard, retry wiring and `speaking-assignment.css` grid rules for the legacy tally | port / retire (deleted markup CSS) | same file on `admin-class-submissions.tsx` + `normalizeTally`: one text per status, missing status → "Chưa nộp", null score "—" vs real 0 → "0.0", course in %, Vietnam time with "Không rõ" for bad stamps, `sealed` only on `true`, "Đang nhận bài / Đã chốt / Đã đóng bài", submitted/total with flagged counted apart, stale and unknown-shape warnings, malformed payload → null, tablist, request-sequence guard, wired "Thử lại". Course pass/near-pass/retake, effort and per-student report stay in `admin-class-submissions-next-behavior`. The legacy CSS grid pins (`minmax(0, 1fr)` etc.) retired with the markup they styled. **Gap:** "Thử lại" shows for every error; the legacy screen offered it only for transient errors |
| `admin-lesson-homework.test.mjs` | kind switch, due-days preview, lesson-set list, question subtraction, give payload, event wiring, page markup, cue-card preview, tally flags and the Speaking performance board, all run from `admin-classes.js` with a fake DOM | port / retire (feature not migrated) | same file on `admin-class-homework.tsx` + model: kind radiogroup, lesson forces Speaking and hides Kỹ năng, lesson-set endpoint, kind change clears picks, day count (1–90) instead of a date, `normalizeCatalog` keeps given / missing-audio sets listed and disabled with separate reasons, malformed catalogue → error, payload `kind: lesson` + `due_days` and never `due_date`, full set → `question_ids: null`, subset keeps order, no cap for lessons, empty / given / out-of-range refused before the request, busy released on failure; on `admin-class-submissions.tsx` each flag shows label + why + "→ action", first flag under the name, flagged not subtracted from submitted, no raw HTML. **Gap:** no absolute due preview ("7 ngày" → weekday + date in Vietnam time); no Part 2 cue-card preview (prompt, hints, explanation) before giving; the Speaking performance board (per-learner warning level, grouped repeated flags, fixed 3–9 band line, unactivated footer) has no Next counterpart |
| `admin-daily-board.test.mjs` | `renderDailyBoard` / `boardDay` / `tallyRow` run from `admin-classes.js`, board wiring, stale-warning banner, writing reader, shared formatter, board CSS | port (open-work links, writing reader) / retire (feature not migrated) | same file: `openArtifact` in `admin-class-submissions.tsx` (Speaking `?session=` link, per-skill routes, no link without an artifact), "Nghe & xem", "Học viên này chưa nộp phần tự luận.", has_writing gate, prompt via `InlineMd` and learner answer as plain text, no raw HTML; `admin-speaking-sessions.js` deep-link and feedback-report pins unchanged. **Gap:** the per-assignment daily grid (done / late / missing / unactivated cells, break-streak alarm, legend, sticky name and total columns, its stale-data warning) has no Next counterpart; the Next progress tab shows four-skill rollups and on-time rate only. The formatter gap is recorded on `course-explanation-format` |
| `admin-classes-workspace-redesign.test.mjs` | `renderList` / roster harnesses lifted from `admin-classes.js`, students panel sources, merged page ids and `admin-classes-workspace.css` | port (behaviour) / retire (legacy layout) | same file on the native models + owners: `cohortSummary` (archived excluded, failed rollup → null), `foldVietnamese` / `selectCohorts`, load failure ≠ empty and "Chưa đọc được" counts, required class name, breadcrumb, `rosterSummary` / `selectRoster` with "x / y học viên" and separate empty / no-match states, `assignmentSummary` (expired never open), `studentSummary`, `cohortTruth` (failed lookup never unassigned), local-date targets, "Bỏ chọn". Page ids, sticky/header CSS, the four-step wizard and drawer layout retired; native layouts are pinned in `admin-classes-next-behavior`, `admin-class-detail-next-behavior`, `admin-class-homework-next-behavior`, `admin-students-next-behavior` |
| `admin-classes-progress.test.mjs` | `skillCell` / `punctualityCell` / `lastAcrossSkills` / `strip` from `admin-classes.js` run with stubs, plus the progress drawer, cache, banner, skill colour tokens, sticky name column and keyboard pins on the merged page and its CSS | port / retire (legacy drawer + layout) | same file on `admin-class-detail.tsx` + model: `normalizeProgressPayload` keeps failed or absent skills null, attempts 0 apart, `recent_bands` / `target_band` read as sent with missing bands dropped; `SkillCell` "Không đọc được" / "Chưa có lượt" / count + last band; `latestSkillActivity` executed; error ≠ empty with wired "Thử lại" and stale label; lazy first load; first-level tab; "Xem bài" button per row; `invalidateProgress` (sequence bump, rows cleared, open tab reloads) on add, remove and homework mutations; late-response guard; on-time % null vs "Chưa có bài nộp"; stale banner without flag or skill names; band strip last 8, own-target highlight, labelled `role="img"`, text count beside colour, token colours. The legacy drawer (list of work, per-learner cache with expiry, focus return, scroll-into-view) retired for the student-work dialog pinned in `admin-class-student-work-next-behavior`. **Gap:** failed skills are listed by raw key (`speaking`) without a "Tải lại" hint; skill columns have no per-skill colour token; the name column is not sticky |

## LEGACYJS-0075 W3a — 2026-11-23

Spec `specs/0075-legacy-public-js-retirement` T004 (G10-T07-W3a) deletes the 3
users/codes scripts in `frontend/public/js/`: `admin-users.js`,
`admin-access-codes.js` and `admin-codes-util.js`. `/admin/users` (both tabs)
is owned by the Next panels under `frontend/app/(authed-admin-users)/` with
`lib/admin-users-model.mjs`, and `/admin/access-codes` redirects to
`/admin/users?tab=codes`; no Next code, kept `public/js` file or browser flow
loads these scripts. Retired HTML fixtures stay (ADR-005); assertions on them
are kept. `tsconfig.legacy.json` now names only `api.js` as `// @ts-check`.
One row per test edited in the same PR (FR-002):

| Test file | Assertions removed (only those reading a deleted script) | Disposition | Replacement that holds the invariant now |
|---|---|---|---|
| `admin-access-codes.test.mjs` | the controller pins (cohort/list/generate endpoints, direct-needs-cohort guard, revoke/remove-user toasts, silent refetch, edit-perms PATCH shape, session-limit validation) and the retired page's markup pins | port, part retire | same file: the deletion, the edit PATCH (`permissions` + `session_limit` only, no redemption field), remove-user copy and DELETE, revoke toast + `loadCodes(true)`, no full reload, all on `admin-access-codes-panel.tsx`; page shape and endpoints are in `admin-users-next-behavior.test.mjs`; the direct/cohort guard is `validateCodeDraft` there. The Amendment 2 step-up block is unchanged |
| `admin-users-next-behavior.test.mjs` | "legacy controllers still exist" | flip | same assertion, now `existsSync(...) === false` for `admin-users.js` and `admin-access-codes.js` |
| `design-fix-1-admin-primitives.test.mjs` | access-code chip, status pills and row-action pins on `admin-access-codes.js` | port | same tests on `admin-access-codes-panel.tsx` (`adm-chip` + `is-direct`, the three `adm-status-pill` states, `adm-btn-secondary adm-btn-sm`); the row-action wrapper is `.au-row-actions` (was `.adm-action-group`) |
| `sprint-17-1-admin-codes.test.mjs` | `quotaLabel` / `codeMatchesSearch` / `compareCodesBy` / `statusRank` imported from `admin-codes-util.js`, controller wiring pins | port | same cases on `quotaLabel`, `selectCodes` (search, sort, null `expires_at` last) and `codeStatusRank` in `lib/admin-users-model.mjs`, and the panel wiring (model import, email + quota + lookup-failure + "Chưa gán", no injected HTML, no inline colour) |
| `sprint-17-2-usage.test.mjs` | codes UI drills into usage via `/pages/admin/usage/index.html?code_id=` | port | same test: the panel links `/admin/usage?code_id=<encoded id>` |
| `admin-confirm-danger.test.mjs` | `window.confirmDanger` pins on the two controllers; native `confirm()` kept for refill and role change; the retired access-codes and users pages loading `confirm-danger.js` | port | revoke and remove-user (codes tab) and remove-from-code (users tab) go through the shared React dialog with `danger: true` and the action only in `run`; refill is a non-danger confirm; a role change is danger only for self-demotion; no native `confirm()` in either panel. The classes assertions are unchanged (W3b) |
| `admin-progressive-loading-toggle.test.mjs` | `#codes-table-wrap` and `#usr-table-wrap` toggle-back rows | retire (Next owner) | the Next panels render their tables from React state with no hidden-toggle wrapper; empty and error states are pinned in `admin-users-next-behavior.test.mjs` |
| `admin-toast.test.mjs` | `showBanner → showToast` delegation for the two controllers, the 4 s access-codes timing, the retired access-codes page loading `toast.js` | retire (Next owner) | the Next panels show inline `role="status"` / `role="alert"` banners (`admin-users-next-behavior.test.mjs`); the 10 remaining legacy files keep their pins |
| `admin-students-redesign.test.mjs` | `admin-users.js` renders `cohort_name` with "—" | port | same test on `admin-users-panel.tsx` (`Lớp` sort header, `user.cohort_name \|\| '—'`) |
| `admin-system-extract.test.mjs` | `admin-users.js` wires GET `/admin/users` + PATCH role | port | same test: `getBrowserJson('/admin/users')` in `lib/admin-users-api.ts`, `getAdminUsers()` and the role PATCH on `/admin/users/${encodeURIComponent(user.id)}/role` in the panel |
| `admin-users-codes-reskin.test.mjs` | revoked-hidden filter, util exports, `reflectSort` aria-sort, keydown sort activation, generate/convert/remove delegation attributes, code-tab hazard pins on the controllers | port | same tests on the model (`!status && code.is_revoked`, `codeStatusRank`, `selectCodes`) and panels (`SortButton` with "Sắp xếp theo" label and ↑/↓/↕ state, native `<button>` for keyboard, generate/convert/remove handlers, lookup failure, `loadCodes(true)`, `user.removable`, "tất cả người dùng" scope warning). **Gap:** the Next sort header does not set `aria-sort` on the `<th>`; recorded here, not fixed in a retirement wave |
| `generate-and-assign-code.test.mjs` | button-visibility, delegation, POST body, direct/cohort guard, refetch and cohort-source pins on `admin-users.js` | port | same tests on the panel (`!summary.has_active_code` gate, `setGenerate`, `user_id: generate.user.id`, `validateCodeDraft`, `await loadUsers(true)`) and shell (`getAdminCohorts({ isActive: true })`) |
| `merge-codes-users-tabs.test.mjs` | user-tab code columns, no code-wide mutation, remove-from-code, two-criteria sort on `admin-users.js` | port | same tests on the panel (`code_summary`, "Không có mã active", no refill / code PATCH / code-wide DELETE, remove-from-code DELETE + `loadUsers(true)`) and `selectUsers` (`code_type`, `code_status`) |
| `sprint-17-5-reassignment.test.mjs` | reassign absent, refill wiring and no inline colour on `admin-access-codes.js` | port | same tests on the codes panel ("Cấp mã mới" → POST `/refill`, edit-perms opener, no `reassign`, no inline colour) |
| `sprint-18-1-ia.test.mjs` | convert button, POST `/admin/students` with `user_id`, 409 handling, no inline colour on `admin-users.js` | port | same tests on the users panel (`setConvert`, `submitConvert`, `user_id: convert.user.id`, "đã là học viên") |
| `sprint-18-3-components.test.mjs` | `admin-access-codes.js` in the no-inline-colour list | retire (covered) | the codes panel's no-inline-colour pin in `sprint-17-5-reassignment.test.mjs` |

## LEGACYJS-0075 W2 — 2026-11-23

Spec `specs/0075-legacy-public-js-retirement` T003 (G10-T07-W2) deletes the 7
mock-cockpit scripts in `frontend/public/js/`: `admin-exam-content.js`,
`admin-mock-exams.js`, `admin-mock-live.js`, `admin-mock-pacing.js`,
`admin-mock-report.js`, `admin-mock-reviews.js` and `admin-mock-tests.js`.
Every `/admin/mock-*` URL has been owned by a Next route under
`frontend/app/(authed-admin-mock-*)/` since the cutover; no Next code, kept
`public/js` file or browser flow loads these scripts. Retired HTML fixtures stay
(ADR-005). One row per test edited or retired in the same PR (FR-002):

| Test file | Assertions removed (only those reading a deleted script) | Disposition | Replacement that holds the invariant now |
|---|---|---|---|
| `admin-exam-content-ui.test.mjs` | **whole file retired** (read only `admin-exam-content.js` and the retired HTML fixture's script tag) | retire (Next owner) | `admin-mock-exams-next-model.test.mjs` content-library tokens (`failedKinds`, `cohort_ids: cohortDraft`, `is_public: true`) + `react/mock-content-mutation.test.tsx`; the Next library sets visibility through `/admin/mock-corrections/public-tests/…` and offers no Writing visibility toggle |
| `mock-admin-done-exam-toggle.test.mjs` | all three tests read the legacy live/list scripts | port | same file, now on `admin-mock-live.tsx` and `admin-mock-exams.tsx` (`done && !isOpen` guard, "Kỳ thi đã kết thúc", closing still offered) |
| `mock-window-vietnam-time.test.mjs` | "the compatibility script no longer uses the browser zone" | retire (covered) | same file: the Next dialog test (`vietnamLocalToIso`, `formatVietnamDateTime`) |
| `mock-reassign-warning.test.mjs` | all five tests read `admin-mock-exams.js` | port | same file, now on `retake-assignment-dialog.tsx` (persistent warning, `locked` / `refresh_failed` named from loaded candidates, cleared when empty) |
| `mock-retake-servable-skills.test.mjs` | all seven tests read `admin-mock-exams.js` | port | same file, now on `retakeServableSkills` / `mergeRetestCandidates` (model) and `retake-assignment-dialog.tsx` (disabled and unchecked, servable list shown, target exam, cohort name in the source picker) |
| `mock-pacing-unknown-order.test.mjs` | all six tests read `admin-mock-pacing.js` | port | same file, now on `normalizePacing` (null order stays null) and `admin-mock-pacing.tsx` ("—", Có/Không, cleared marker, tooltip, legend count) |
| `mock-live-console-boot.test.mjs` | all ten tests read `admin-mock-live.js` (boot wiring, pause clock, recollect, Advance gate run in a VM) | port | same file, now on `admin-mock-live.tsx` (bad-link notice + JSX picker, polling effect keyed on the exam and cleared per effect, paused clock, tick stops without time left, `from_section`, `readyToAdvance` / `collecting` gate) |
| `mock-exam-runner-resilience.test.mjs` | "a single mid-exam re-entry is shown" read `admin-mock-live.js` | port | same test, now on `studentIntegrity` in `admin-mock-live.tsx`; the runner assertions are untouched |
| `mock-cockpit-consolidation.test.mjs` | the `admin-mock-tests.js`, `admin-exam-content.js` and `admin-mock-live.js` assertions (tabs, context bar, tablist ARIA, arrow keys, needs-exam source, level tabs, visibility labels, embedded picker and error) | port | same file, now on `admin-mock-tests.tsx`, `lib/admin-mock-tests-model.mjs`, `exam-content-library.tsx` and `admin-mock-live.tsx`; the retired HTML fixture assertions are unchanged |
| `mock-tests-cockpit.test.mjs` | controller pins (frame map, stage, list GET, Supabase init), frame-location helpers, `.hidden` use, theme sync and storage adoption, and the HTML script-tag pin | port | same file, now on `mockTestsFrame` / `mockExamStage` (model) and `admin-mock-tests.tsx` (frame epoch remount, theme mirror, `av-theme` adoption); the Supabase init and the `frameAt` / `loadFrame` helpers have no Next counterpart (the runtime boundary owns auth; the iframe remounts by key) |
| `admin-writing-queue-next-behavior.test.mjs` | `admin-mock-tests.js` mocklane frame URL | port | same assertion on `lib/admin-mock-tests-model.mjs` |
| `admin-mock-report-retest.test.mjs` | `renderRetest` / `reportSkills` run from `admin-mock-report.js` and its no-block pins | port | same file, now on `reportSkills` (model) and `admin-mock-review-report.tsx` (banner only with flags, "vẫn là kết quả chính thức", no retest block); the HTML fixture pin stays |
| `back-nav-origin.test.mjs` | opener pins on `admin-mock-reviews.js`; `wireBack()` run from `admin-mock-report.js` | port | same file, now on the `admin-mock-reviews.tsx` opener (`target="_blank"`, `mock_exam_id`) and the report's `back` link (encoded id on a fixed path, no `history.back`) |
| `mock-review-band-prefill.test.mjs` | all sixteen tests read `admin-mock-reviews.js` (`draftBandOf` run in a VM, the value expression, `wCell`, the caption chain) | port | same file, now on `draftBandOf` / `initialBandDraft` (model, run) and the roster's `writingText` lifted from `admin-mock-reviews.tsx` and run (counts and band independent, `~` for a suggestion, "—" only when both are absent); the captions run `bandCaption()` / `BAND_SOURCE` from the model (provenance for a pre-filled band, none for a confirmed band, the Writing-specific and L/R blankable reasons with "(overall sẽ để trống theo)", "Chưa có band tự tính — cần bạn nhập" otherwise) and pin that the form renders `bandCaption(detail, skill)`. The legacy captions were restored on `staging` by 53bc1ccb, so the gap first recorded here is closed |
| `mock-review-blankable-bands.test.mjs` | `doSave` / `collectBands` run from `admin-mock-reviews.js`, and its caption pins | port | same file, now runs `buildFinalBandsPayload` (blank blankable skill omitted, forgotten Writing and convertible Listening refused by name, full set unchanged) and runs the L/R blankable caption from `bandCaption()`, pinning that the form renders it |
| `mock-review-roster-status.test.mjs` | `claimCell` and label pins on `admin-mock-reviews.js`; the `.mr-pill--done` rule on the retired HTML page | port | same file, now on the roster status cell and `STATUS` labels in `admin-mock-reviews.tsx`, `.mrr-status.is-released` in `admin-mock-reviews-next.css` (theme tokens, no hex). An unknown status is now refused by `normalizeReviewRoster` (counted as malformed) instead of falling back to the claim flag |
| `mock-roster-bulk-claim-bands.test.mjs` | `wireBulkBar` / `bulkClaim` / `bulkSaveBands` / `renderSkips` pins | port | same file, now on `reconcileBulk` and the bulk bar in `admin-mock-reviews.tsx` (queued-only claim, claimed/edited-only bands, `{ sitting_ids: ids }` only, `bulk-final-bands`, no confirm except release, refusals set after the awaited reload, refetch on failure) |
| `mock-roster-retest-picker.test.mjs` | `retestCell` run from `admin-mock-reviews.js`, `setRetestSkills`, `placeRetestMenu`, popover CSS on the retired HTML page, bulk release pins | port, part retire | same file, now on the inline per-skill checkboxes, `setRetestFlags` (`/retest-flags`, full picture, canonical readback via `retestFlagConfirmed`, refetch on failure), the release `Dialog` (count, "thu hồi") and the skip list. The popover (`<details>` menu, flip-up placement, its CSS) has no Next counterpart and is retired. The Next picker also offers Speaking |
| `mock-speaking-live-results.test.mjs` | the four console tests on `admin-mock-reviews.js` (`bandSkills`, live-Speaking trigger, `collectBands`, source label) | port | same file, now runs `reviewBandSkills` / `buildFinalBandsPayload` and pins `const bandSkills = reviewBandSkills(detail)`; the "Bài chấm trực tiếp" label is read from `BAND_SOURCE` and the form must render `bandCaption(detail, skill)`; the TRF tests are untouched |
| `backend/tests/test_exam_content_level_cohort.py` | `test_the_verb_used_by_the_page_is_in_the_cors_allowlist` read `admin-exam-content.js` | port | same test, now reads `exam-content-library.tsx`: every `window.api.<verb>` is in `_CORS_METHODS`, `patch` is used, `put` is not |


## LEGACYJS-0075 W1 — 2026-11-23

Spec `specs/0075-legacy-public-js-retirement` T002 (G10-T07-W1) deletes the 15
`frontend/public/js/admin-listening-*.js` scripts (attempts, audit, audit-detail,
content-detail, content-list, content-meta, dictation-reports, drills-import,
fulltest-import, gist, mcq, segments, tests-detail, tests-list, tf). Every
`/admin/listening/**` URL has been owned by a Next route under
`frontend/app/(authed-admin-listening)/` since the cutover; no Next code, kept
`public/js` file or browser flow loads these scripts. Retired HTML fixtures stay
(ADR-005). One row per test edited or retired in the same PR (FR-002):

| Test file | Assertions removed (only those reading a deleted script) | Disposition | Replacement that holds the invariant now |
|---|---|---|---|
| `admin-listening-attempts.test.mjs` | controller behaviour block + `TYPE_LABEL` source pin | retire (Next owner) | `admin-listening-attempts-next-behavior.test.mjs` + `verify-admin-listening-attempts-flow.mjs` |
| `admin-listening-audit.test.mjs` | 7 controller pins (fetch, filters, actions) | retire (Next owner) | `admin-listening-audit-next-behavior.test.mjs` + `verify-admin-listening-audit-flow.mjs` |
| `admin-listening-audit-paging.test.mjs` | **whole file retired** (read only `admin-listening-audit.js`) | replace | offset paging over 101 rows in `verify-admin-listening-audit-flow.mjs`; `AUDIT_BATCH` batching in `admin-listening-audit-next-behavior.test.mjs` |
| `admin-listening-content-management.test.mjs` | list/detail/meta controller pins (GETs, status re-fetch, meta and editor deep-links) | retire (Next owner) | `admin-listening-content-next-behavior.test.mjs` (editor links `segments/gist/tf/mcq?content_id=`), `admin-listening-content-detail-next-behavior.test.mjs`, `admin-listening-content-editor-next-behavior.test.mjs` |
| `admin-listening-drills-import.test.mjs` | controller pins (dry-run/commit endpoints, `audio_output/<TEST_ID>/full_test.mp3` matching) and the HTML script-tag pin | retire (Next owner) | `admin-listening-drill-import-next-behavior.test.mjs` + `verify-admin-listening-drill-import-flow.mjs` |
| `admin-listening-fulltest-import.test.mjs` | controller pins incl. archive-then-commit restore | retire (Next owner) | `admin-listening-fulltest-import-next-behavior.test.mjs` (asserts the native owner has no `_archiveThenCommit`) + `verify-admin-listening-fulltest-import-flow.mjs` |
| `admin-listening-reporting-wave2.test.mjs` | 6 `dictation-reports.js` pins (learner name/email fallback, `user_query`, detail URL, diff columns) | retire (Next owner) | `admin-listening-dictation-next-behavior.test.mjs` (model `display_name`/email) + `verify-admin-listening-dictation-flow.mjs` (`user_query` on list and aggregate) |
| `admin-listening-segments.test.mjs` | JS controller pins and the dynamic import of the legacy helpers | port | helper cases ported to `admin-listening-segments-next-behavior.test.mjs` ("ported legacy segment helper cases") against `lib/admin-listening-segments-model.mjs` |
| `admin-listening-segments-next-behavior.test.mjs` | none (gains the ported cases) | port target | itself |
| `admin-listening-tests.test.mjs` | tests-list controller pins (GET, status filter, debounce, row fields) | retire (Next owner) | `admin-listening-tests-next-behavior.test.mjs` + `verify-admin-listening-tests-flow.mjs` |
| `admin-listening-tests-next-behavior.test.mjs` | none (gains `Ẩn khỏi web`) | port target | itself (from `mock-cockpit-consolidation`) |
| `admin-listening-tests-detail.test.mjs` | detail controller pins | retire (Next owner) | `admin-listening-test-detail-next-behavior.test.mjs` + `verify-admin-listening-test-detail-flow.mjs` |
| `admin-listening-test-detail-next-behavior.test.mjs` | none (gains danger-zone gate) | port target | itself (from `admin-progressive-loading-toggle`) |
| `admin-listening-true-false-next-behavior.test.mjs` | one rollback pin on `admin-listening-tf.js` (`expected_updated_at`) | retire (covered) | same file: model asserts `expected_updated_at`; gains the Vietnamese T/F/NG label pin |
| `admin-progressive-loading-toggle.test.mjs` | "tests-detail destructive section gated on fetch" | port | `admin-listening-test-detail-next-behavior.test.mjs` (danger zone after loading/failed-read early returns) |
| `admin-student-listening.test.mjs` | dictation-reports `?user=` prefill | retire (Next owner) | `verify-admin-listening-dictation-flow.mjs` (opens `/admin/listening/dictation?user=…`) |
| `admin-toast.test.mjs` | 7 listening files from the showBanner→showToast list, segments `clearToasts` | retire | Next owners use inline banners; the list keeps the 12 surviving scripts |
| `aver-admin-chrome.test.mjs` | content-list editor deep-link loop | retire (covered) | `admin-listening-content-next-behavior.test.mjs` lines pinning the 4 editor links |
| `listening-gist-tf-pages.test.mjs` | admin Gist/TF JS consts; T/F/NG Vietnamese label test | port | `admin-listening-true-false-next-behavior.test.mjs` (`ANSWER_LABEL` Đúng / Sai / Không có thông tin); Gist owner in `admin-listening-gist-next-behavior.test.mjs` |
| `listening-mcq-sessions-pages.test.mjs` | admin MCQ JS pins (1–20 range, POST, draft/publish, A–D) | retire (Next owner) | `admin-listening-mcq-next-behavior.test.mjs` (`MAX_MCQ_QUESTIONS`, versioned POST) + `verify-admin-listening-mcq-flow.mjs` |
| `listening-mini-test.test.mjs` | fulltest-import preview pins (option letter+text, no /4 /40, `mdInline` emphasis, `mini=true`) | retire (Next owner) | `admin-listening-fulltest-import-next-behavior.test.mjs` (letter/text options, `mini` fingerprint and canonical type). The Next owner renders prompts as escaped plain text, so legacy `mdInline` emphasis has no current owner |
| `listening-test-dictation.test.mjs` | dictation-reports list + aggregate endpoint pins | retire (Next owner) | `verify-admin-listening-dictation-flow.mjs` (list and aggregate queries) |
| `mock-cockpit-consolidation.test.mjs` | tests-list `data-is-public` row | port | `admin-listening-tests-next-behavior.test.mjs` (`is_public`, `Ẩn khỏi web`) |
| `sentence-split-no-lookbehind.test.mjs` | `admin-listening-segments.js` splitter case | retire (covered) | `admin-listening-segments-next-behavior.test.mjs` ported split cases; the student `listening-test-player.js` case stays |
| `web-readiness-p1-warnings.test.mjs` | fulltest-import `p.warnings` banner pin | retire (Next owner) | `admin-listening-fulltest-import.tsx` findings block, exercised by `verify-admin-listening-fulltest-import-flow.mjs` (duplicate-ID warning) |

## Historical summary — 2026-07-13

| Metric | Count |
|--------|-------|
| **Total test files** | 225 (214 active + 4 e2e .spec + 7 other) |
| **In CI** | 131 (backend-tests.yml explicit list) |
| **Not in CI** | 94 (legacy, incomplete, or later-added) |
| **Fragility class: source-string-pin** | ~168 (readFileSync + regex match on HTML/JS/CSS) |
| **Fragility class: dom-behavior** | ~18 (DOM shim, JSDOM, minimal mocking) |
| **Fragility class: contract** | ~23 (API shape, payload structure, type hints) |
| **Fragility class: e2e** | 4 (Playwright; static fixture smoke, not full-stack) |
| **Fragility class: unclear** | 0 (all 33 resolved 2026-07-14 — see appendix) |
| **Disposition: port-to-component-test** | ~128 (source-pin → React test harness) |
| **Disposition: replace-by-types** | ~43 (schema/contract → TypeScript + OpenAPI blocking) |
| **Disposition: replace-by-e2e** | ~21 (integration → staging E2E) |
| **Disposition: keep-until-route-retired** | ~24 (legacy guard, retire after final cutover) |
| **Disposition: retire-immediately** | ~9 (obsolete, reason documented below) |
| **Disposition: unclear** | ~0 (all assigned; re-validation in PR) |

---

## By Domain

### Speaking (17 files, 6 in CI)

| Test file | In CI | Target files | Invariant(s) | Class | Migration disposition |
|-----------|-------|--------------|--------------|-------|----------------------|
| `practice-redesign.test.mjs` | ✓ | `frontend/pages/practice.html`, `frontend/js/practice.js` | State machine: loading → prep → recording → processing → feedback; session_id routing (never ?part=); form submission state on timeout | source-string-pin | port-to-component-test |
| `practice-persist-failure.test.mjs` | ✓ | `frontend/js/practice.js` | Grading failure UI shows error boundary, not silent loss; retry logic preserved | source-string-pin | port-to-component-test |
| `speaking-redesign.test.mjs` | ✓ | `frontend/pages/speaking.html` | Page embeds aver-chrome with speaking nav; audio recording button wired; session routing via POST /sessions | source-string-pin | port-to-component-test |
| `speaking-ia-cleanup.test.mjs` | ✗ | `frontend/pages/speaking.html`, `frontend/js/` | IA cleanup: menu items, nav hierarchy after Sprint 18.3 polish | source-string-pin | keep-until-route-retired |
| `speaking-length-gate.test.mjs` | ✗ | `frontend/js/practice.js` | Recording duration gate 300s (MAX_AUDIO_DURATION_SECONDS); UI shows warning at threshold | source-string-pin | keep-until-route-retired |
| `speaking-results-feedback-tokens.test.mjs` | ✗ | `frontend/pages/result.html`, `frontend/css/` | Feedback token styling (fluency, lexical, grammar bands); light-theme compat | source-string-pin | port-to-component-test |
| `speaking-results-light-theme.test.mjs` | ✗ | `frontend/pages/result.html`, `frontend/css/` | Result page light-theme rendering: contrast, readability, WCAG AA | source-string-pin | replace-by-e2e |
| `speaking-rubric-v2-compat.test.mjs` | ✗ | `frontend/js/practice.js`, `frontend/pages/result.html` | Rubric version compat: v1 has LRS, v2 has semantic tags; UI adaptation | source-string-pin | replace-by-types |
| `speaking-stub-contract.test.mjs` | ✗ | `frontend/js/api.js` | Stub API returns grading shape that matches production (response field names, band ranges) | contract | replace-by-types |
| `part-2-input-ux.test.mjs` | ✗ | `frontend/pages/practice.html`, `frontend/js/practice.js` | Part 2 cue card display, input field focus, warning on short prep time (1 min) | source-string-pin | keep-until-route-retired |
| `sample-answer-status.test.mjs` | ✗ | `frontend/js/practice.js` | Sample answer playback UI: shows audio embed, disables recording during playback | source-string-pin | keep-until-route-retired |
| `pronunciation-contract.test.mjs` | ✗ | `frontend/js/api.js` | Pronunciation band endpoint returns { band_score, ielts_level, phoneme_detail } shape | contract | replace-by-types |
| `result-redesign.test.mjs` | ✓ | `frontend/pages/result.html`, `frontend/js/practice.js` | Result page loads via session_id; band cards, pronunciation, grammar sections render; no "undefined" fallbacks | source-string-pin | port-to-component-test |
| `full-test-result-redesign.test.mjs` | ✓ | `frontend/pages/full-test-result.html`, `frontend/js/` | Full test chains via extra_session_ids; result page aggregates all parts; PDF export present | source-string-pin | port-to-component-test |
| `sprint-15-3-accordion-drilldown.test.mjs` | ✓ | `frontend/pages/result.html`, `frontend/js/` | Result accordion: expand/collapse; grammar deep-link to article; retention UI visible | source-string-pin | port-to-component-test |
| `sprint-15-3-1-result-extractor.test.mjs` | ✓ | `frontend/js/` | Result data extraction: parse band/phoneme/grammar from server shape; no NaN/undefined leaks | dom-behavior | replace-by-types |
| `sprint-16-3-retention-warning.test.mjs` | ✓ | `frontend/pages/result.html` | Retention warning banner: shows when engagement low; dismissable; animation smooth | source-string-pin | port-to-component-test |

### Writing (21 files, 10 in CI)

| Test file | In CI | Target files | Invariant(s) | Class | Migration disposition |
|-----------|-------|--------------|--------------|-------|----------------------|
| `writing-dashboard-redesign.test.mjs` | ✓ | `frontend/pages/writing-dashboard.html`, `frontend/js/writing-dashboard.js` | Page embedded chrome with writing nav; assignment list loads; cell edits POST /assignments/:id/edit | source-string-pin | port-to-component-test |
| `writing-result-redesign.test.mjs` | ✓ | `frontend/pages/writing-result.html`, `frontend/js/writing-result.js` | Result page shows essay, band, feedback, image snapshot (if Task 1); reload preserves state | source-string-pin | port-to-component-test |
| `writing-analytics-instrument.test.mjs` | ✓ | `frontend/js/writing-dashboard.js` | Telemetry: click = POST /api/telemetry with route, user, action; no token leak | source-string-pin | replace-by-types |
| `writing-tips-redesign.test.mjs` | ✓ | `frontend/pages/writing-tips.html` | Tips page shows examples, band ranges, common errors; text-only, no audio | source-string-pin | port-to-component-test |
| `writing-highlight.test.mjs` | ✓ | `frontend/js/writing-result.js` | Essay highlighting for grammar issues, lexical, spelling; user can toggle by issue type | source-string-pin | port-to-component-test |
| `writing-prompt-bank-ui.test.mjs` | ✓ | `frontend/pages/writing-new/`, `frontend/js/` | Prompt bank shows tasks (1/2), filters, pagination; selection POST /assignments | source-string-pin | port-to-component-test |
| `writing-cohorts-admin.test.mjs` | ✓ | `frontend/pages/admin/writing/`, `frontend/js/admin-writing-cohorts.js` | Admin cohort UI: create, edit, student list, reassign; permissions checked client-side | source-string-pin | port-to-component-test |
| `writing-independent-upload.test.mjs` | ✓ | `frontend/pages/writing-new/`, `frontend/js/` | Student self-service upload: drag-drop or paste, topic optional, POST to /sessions | source-string-pin | port-to-component-test |
| `writing-task1-image.test.mjs` | ✓ | `frontend/pages/writing-result.html`, `frontend/js/writing-result.js` | Task 1 essay image embed via Supabase bucket reference; fallback to placeholder if missing | source-string-pin | keep-until-route-retired |
| `writing-regrade-tips.test.mjs` | ✓ | `frontend/pages/admin/writing/regrade.html`, `frontend/js/` | Regrade UI: select reason, confirm, POST /grading/regrade; success redirects to result | source-string-pin | port-to-component-test |
| `admin-writing-grade-redesign.test.mjs` | ✓ | `frontend/pages/admin/writing/grade.html`, `frontend/js/admin-writing-grade.js` | Grade form: essay render, band selector (4.0–9.0), feedback text, submit guards duplicate | source-string-pin | port-to-component-test |
| `admin-writing-dashboard.test.mjs` | ✓ | `frontend/pages/admin/writing/dashboard.html`, `frontend/js/admin-writing-dashboard.js` | Admin dashboard: queue count, in-progress list, sort/filter, drill-down to grade form | source-string-pin | port-to-component-test |
| `writing-admin-escaper-recursion.test.mjs` | ✗ | `frontend/js/admin-writing-grade.js` | HTML escaper in essay display is idempotent (no double-escape) | dom-behavior | replace-by-types |
| `writing-prompt-answer-key.test.mjs` | ✗ | `frontend/pages/writing-result.html`, `frontend/js/` | Task 1 answer key (fact bank) loaded from prompt; used to grade charts; WRITING_TASK1_FACTS_ENABLED gate | contract | replace-by-types |
| `admin-writing-new-redesign.test.mjs` | ✗ | `frontend/pages/admin/writing/new.html` | New prompt form: topic, level, image upload, save POST /prompts; validation on title/level | source-string-pin | port-to-component-test |
| `admin-writing-assignments-redesign.test.mjs` | ✗ | `frontend/pages/admin/writing/assignments.html` | Assignment form: cohort, prompt, deadline, notification; POST /assignments with cohort_id | source-string-pin | port-to-component-test |
| `admin-writing-prompts-redesign.test.mjs` | ✗ | `frontend/pages/admin/writing/prompts.html` | Prompt list: paginated, filterable by level/topic, bulk actions (publish, archive) | source-string-pin | port-to-component-test |
| `admin-writing-status-redesign.test.mjs` | ✗ | `frontend/pages/admin/writing/status.html` | Status dashboard: grades per student, completion %, feedback rate | source-string-pin | keep-until-route-retired |
| `admin-writing-redesign.test.mjs` | ✗ | `frontend/pages/admin/writing/index.html` | Writing admin hub: navigation to sub-pages (dashboard, queue, prompts, cohorts) | source-string-pin | keep-until-route-retired |
| `pricing-redesign.test.mjs` | ✓ (current glob) | Hash-pinned `frontend/tests/fixtures/gate-f-pricing/` | Historical pre-launch sentinel and dormant pricing/FAQ design | archived characterization | All 119 cases preserved outside public; live guard is native redirect plus permanent HTML URL interception; physical retirement still HOLD |
| `gate-f-pricing-fixtures.test.mjs` (added 2026-09-10) | ✓ (current glob) | Three fixture files, manifest, loader and isolated checkout | Historical controls/link, corruption/path rejection, both dedicated suites independent of public files | integrity + isolated-checkout execution | Does not certify live CTA/UI; native coverage needs declared frontend TypeScript and Next dependencies; remaining consumers in wave 4 mapping |
| `onboarding-redesign.test.mjs` | ✗ | `frontend/pages/onboarding.html` | Onboarding flow: skill selection, cohort join, first session setup | source-string-pin | retire-immediately (deprecated in pivot; legacy flow) |

### Reading (15 files, 8 in CI)

| Test file | In CI | Target files | Invariant(s) | Class | Migration disposition |
|-----------|-------|--------------|--------------|-------|----------------------|
| `reading-content-rich-layout.test.mjs` | ✓ | `frontend/pages/reading-exam.html`, `frontend/js/reading-exam.js` | Reading content: passage + questions render; layout breaks on mobile handled by flexbox | source-string-pin | port-to-component-test |
| `reading-translation-vi.test.mjs` | ✓ | `frontend/pages/reading-exam.html` | Vietnamese translation toggle shows/hides translation panel; stored in session | source-string-pin | port-to-component-test |
| `admin-reading-l1-l2-actions.test.mjs` | ✓ | `frontend/pages/admin/reading/`, `frontend/js/admin-reading.js` | Reading admin: L1/L2 test management, edit passage/questions, delete guards confirm | source-string-pin | port-to-component-test |
| `reading-admin-preview-fix.test.mjs` | ✓ | `frontend/public/pages/admin/reading/preview.html` | Legacy rollback keeps answer-key QA and diagram image controls | source-string-pin | retained rollback invariant; native coverage below |
| `admin-reading-preview-next-behavior.test.mjs` + `verify-admin-reading-preview-flow.mjs` | ✓ | `/admin/reading/preview` | Admin gate; full canonical answer-key contract; sanitized passage Markdown; diagram block ownership; upload/delete ACK + canonical readback; responsive/dark/reduced-motion UI | model/source + fixture-backed browser | native owner |
| `reading-access-lock.test.mjs` | ✓ | `frontend/pages/reading-exam.html`, `frontend/js/reading-exam.js` | Access lock: code-gated content shows lock icon until code entered; POST /verify-code | source-string-pin | keep-until-route-retired |
| `reading-access-share.test.mjs` | ✓ | `frontend/pages/reading-exam.html` | Share link: students can use direct URL if cohort has permission; no code needed | source-string-pin | keep-until-route-retired |
| `reading-sharelink-url-fix.test.mjs` | ✓ | `frontend/js/` | Share URL pattern uses /reading/l?/share/:code not query param; deep-links preserved | source-string-pin | port-to-component-test |
| `reading-attempts-dashboard.test.mjs` | ✓ | `frontend/pages/reading-attempts.html`, `frontend/js/` | Attempts page: shows all prior attempts, scores, dates; reload via session_id | source-string-pin | port-to-component-test |
| `reading-l1l2-grammar-toggle.test.mjs` | ✓ | `frontend/pages/reading-exam.html` | Grammar toggle shows/hides difficulty metadata; state saved to session storage | source-string-pin | keep-until-route-retired |
| `reading-mini-test.test.mjs` | ✓ | `frontend/pages/reading-mini.html`, `frontend/js/` | Mini reading: 3–5 questions, no timing, instant score; used for diagnostic | source-string-pin | keep-until-route-retired |
| `reading-diagnostic.test.mjs` | ✗ | `frontend/pages/reading-diagnostic.html` | Diagnostic flow: self-assessed level → auto-pick L1/L2 content; initial screen shows disclaimer | source-string-pin | replace-by-e2e |
| `l3-edit-delete-block-images.test.mjs` | ✓ | `frontend/pages/admin/reading/l3-edit.html`, `frontend/js/` | L3 edit: block CRUD (paragraph, image, MCQ, matching), drag-reorder, image upload | source-string-pin | port-to-component-test |
| `l3-action-consistency.test.mjs` | ✓ | `frontend/pages/admin/reading/l3-edit.html` | L3 actions: save validates all blocks, error toast on fail, success redirects to detail | source-string-pin | port-to-component-test |
| `reading-rich-imgprompt.test.mjs` | ✓ | `frontend/pages/reading-exam.html`, `frontend/js/reading-exam.js` | Rich question: image + text prompt; user input collected (essay or gap-fill) | source-string-pin | port-to-component-test |
| `reading-rich-chuabai.test.mjs` | ✓ | `frontend/pages/reading-exam.html` | Chua bai (completion) questions: 4-option MCQ or gap-fill with word bank | source-string-pin | port-to-component-test |

### Listening (legacy registry plus native replacements)

| Test file | In CI | Target files | Invariant(s) | Class | Migration disposition |
|-----------|-------|--------------|--------------|-------|----------------------|
| `listening-test-player.test.mjs` | ✓ | `frontend/pages/listening-exam.html`, `frontend/js/listening-exam.js` | Test player: play/pause audio, scrub timeline, answer MCQ/gap-fill, section transitions | source-string-pin | port-to-component-test |
| `listening-mini-test.test.mjs` | ✓ | `frontend/pages/listening-mini.html`, `frontend/js/` | Mini listening: ~10 min, no timer, instant score | source-string-pin | port-to-component-test |
| `listening-review-ui.test.mjs` | ✓ | `frontend/pages/listening-result.html`, `frontend/js/listening-result.js` | Review UI: play audio clip per question, show answer/transcript, band breakdown | source-string-pin | port-to-component-test |
| `admin-listening-fulltest-import.test.mjs` + `admin-listening-fulltest-import-next-behavior.test.mjs` + `verify-admin-listening-fulltest-import-flow.mjs` | ✓ | native `/admin/listening/import-fulltest`; HTML/JS rollback; importer API | Four-file SHA-256 identity; dry-run evidence; duplicate fail-closed handoff; progress-aware Draft commit; durable account receipt; GET-only ambiguity reconciliation; exact status readback | model/source + fixture-browser | native owner; retain legacy rollback sentinels until HTML retirement |
| `listening-dictation.test.mjs` | ✗ | `frontend/pages/listening-dictation.html`, `frontend/js/` | Dictation: repeat-play audio, type response, check spelling; skills-practice mode | source-string-pin | keep-until-route-retired |
| `listening-gist-tf-pages.test.mjs` | ✗ | `frontend/pages/listening-gist.html`, `frontend/pages/listening-tf.html` | Gist & True/False pages: section-specific drill; no timing | source-string-pin | keep-until-route-retired |
| `listening-mcq-sessions-pages.test.mjs` | ✗ | `frontend/pages/listening-mcq-sessions.html` | MCQ sessions page: show all attempts, replay, scores | source-string-pin | port-to-component-test |
| `listening-test-dictation.test.mjs` | ✗ | `frontend/pages/listening-exam.html` | During-test dictation questions use transcript scrub (no per-sentence timing) | source-string-pin | keep-until-route-retired |
| `listening-page-shell.test.mjs` | ✗ | `frontend/pages/listening-*.html` | Listening page structure: chrome embed, audio player, question area; no inline player controls | source-string-pin | keep-until-route-retired |
| `listening-skills.test.mjs` | ✗ | `frontend/pages/listening-skills.html`, `frontend/js/` | Skills practice hub: drill by section type (dictation, gist, MCQ, matching) | source-string-pin | keep-until-route-retired |
| `listening-tests-list.test.mjs` | ✗ | `frontend/pages/listening-tests.html`, `frontend/js/` | Tests list: full tests, minis, level filters, start button → /sessions POST | source-string-pin | keep-until-route-retired |
| `admin-listening-audit.test.mjs` + native dashboard/detail model tests and browser verifiers | ✓ | native `/admin/listening/audit` + `/admin/listening/audit-detail`; HTML/JS rollback; audit API/engine | Complete inventory; live-vs-saved truth; source provenance; repairable malformed rows without implicit empty-array writes; read-only ambiguous q_num cards; explicit window clearing; version-pinned repair, section-tab draft retention and CAS triage with stale locks; absolute/full and verified-offset section audio; exact-request paid-run GET reconciliation plus confirmed discard; truthful status guards | model-contract + backend route + fixture-browser + rollback characterization | native dashboard and repair workspace invariants active; retain legacy tests only for rollback sentinels |
| `admin-listening-content-management.test.mjs` | ✗ | `frontend/pages/admin/listening/`, `frontend/js/` | Content mgmt: CRUD tests, clone test, publish/archive, move between levels | source-string-pin | port-to-component-test |
| `admin-listening-drills-import.test.mjs` | ✓ native replacement: `admin-listening-drill-import-next-behavior.test.mjs` + fixture browser verifier | `frontend/app/(authed-admin-listening)/admin/listening/import-drills/`, `frontend/lib/admin-listening-drill-import-model.mjs` | Drills import: deterministic bundle ownership, metadata-only/audio-ready truth, dry-run duplicate gate, sequential receipt-backed commit and canonical GET reconciliation | model-contract + fixture-browser | retain legacy characterization for rollback; native invariant active |
| `admin-listening-segments.test.mjs` | ✗ | `frontend/pages/admin/listening/`, `frontend/js/` | Segments editor: view audio waveform, mark play regions, set timing; POST to backend | source-string-pin | port-to-component-test |
| `admin-listening-tests-detail.test.mjs` | ✗ | `frontend/pages/admin/listening/detail.html`, `frontend/js/` | Detail page: show sections, questions per section, edit links, delete guards confirm | source-string-pin | port-to-component-test |
| `admin-listening-tests.test.mjs` | ✗ | `frontend/pages/admin/listening/`, `frontend/js/` | Test list: paginated, filterable by level/type, import/create buttons | source-string-pin | port-to-component-test |

### Vocabulary (21 files, 11 in CI)

| Test file | In CI | Target files | Invariant(s) | Class | Migration disposition |
|-----------|-------|--------------|--------------|-------|----------------------|
| `vocab-landing.test.js` | ✓ | `frontend/vocabulary.html`, `frontend/js/vocabulary-landing.js` | Landing page: topic list, stats, CTA buttons, theme toggle | dom-behavior | port-to-component-test |
| `vocabulary-redesign.test.mjs` | ✓ | `frontend/pages/vocabulary.html`, `frontend/js/vocabulary.js` | Vocab hub: topic card grid, study/quiz CTAs, progress rings per topic | source-string-pin | port-to-component-test |
| `vocab-card-flag.test.mjs` | ✓ | `frontend/js/vocab-card.js` | Vocab card: flag/star for later review, POST /api/vocabulary/flag | source-string-pin | port-to-component-test |
| `vocab-topic-study.test.mjs` | ✓ | `frontend/pages/vocab-study.html`, `frontend/js/vocab-study.js` | Study mode: flashcard flip, audio play, swipe through cards, progress counter | source-string-pin | port-to-component-test |
| `vocab-practice.test.mjs` | ✓ | `frontend/pages/vocab-practice.html`, `frontend/js/vocab-practice.js` | Practice mode: gap-fill MCQ, shuffle, hint system, POST progress | source-string-pin | port-to-component-test |
| `vocab-article-reskin.test.mjs` | ✓ | `frontend/pages/vocab-article.html`, `frontend/js/vocab-article.js` | Article page: word detail, definition, example sentences, related words | source-string-pin | port-to-component-test |
| `vocab-browse-master-detail.test.mjs` | ✓ | `frontend/pages/vocab-browse.html`, `frontend/js/vocab-browse.js` | Browse: topic list (master), click → word detail (detail pane) | source-string-pin | port-to-component-test |
| `vocab-admin-console.test.mjs` | ✓ | `frontend/pages/admin/vocab/`, `frontend/js/admin-vocab.js` | Admin console: topic CRUD, card list, bulk upload, content import | source-string-pin | port-to-component-test |
| `admin-vocab-topics-console.test.mjs` | ✓ | `frontend/pages/admin/vocab/topics.html`, `frontend/js/` | Topics: create, edit, list cards per topic, publish/archive, reorder | source-string-pin | port-to-component-test |
| `admin-vocab-quiz-analytics.test.mjs` | ✓ | `frontend/pages/admin/vocab/analytics.html`, `frontend/js/` | Analytics: quiz performance by question, student mastery, error heatmap | source-string-pin | replace-by-e2e |
| `vocab-css-integrity.test.mjs` | ✓ | `frontend/css/vocab.css`, `frontend/pages/vocab-*.html` | CSS: Tailwind token compliance, no hardcoded colors, dark-mode pair for every style | source-string-pin | replace-by-types |
| `quiz-engine.test.mjs` | ✓ | `frontend/js/quiz-engine.js` | Quiz logic: shuffle, shuffle, MCQ/gap-fill/boolean scoring, retry with penalty | dom-behavior | replace-by-types |
| `quiz-results-ui.test.mjs` | ✓ | `frontend/pages/quiz-result.html`, `frontend/js/` | Result page: score, feedback per question, retry button, time spent | source-string-pin | port-to-component-test |
| `vocab-exam-split.test.mjs` | ✗ | `frontend/js/vocabulary.js` | Exam filter: /api/vocabulary/exam returns curated + imported cards, split by 'lists' field | contract | replace-by-types |
| `vocab-module-loader.test.mjs` | ✗ | `frontend/js/` | Module loader: dynamically fetch vocab content from CDN/backend; no hardcoded URLs | contract | replace-by-types |
| `vocab-source-link.test.mjs` | ✗ | `frontend/pages/vocab-article.html`, `frontend/js/vocab-article.js` | Source link: word origin (AWL/TOEIC/THPT source), POSTed to /api/telemetry | source-string-pin | keep-until-route-retired |
| `pending-vocab.test.mjs` | ✗ | `frontend/js/`, `frontend/pages/` | Pending words: words added to "later" list, sync with backend on session close | source-string-pin | keep-until-route-retired |
| `kp-fe-widgets.test.mjs` | ✗ | `frontend/pages/`, `frontend/js/kp-*.js` | Knowledge Plus widgets: roadmap, progress, unlock badges | source-string-pin | replace-by-e2e |
| `kp-roadmap.test.mjs` | ✗ | `frontend/pages/kp-roadmap.html`, `frontend/js/kp-roadmap.js` | Roadmap visualization: skill tree, prerequisites, next articles; click → article | source-string-pin | replace-by-e2e |
| `admin-vocab-extract.test.mjs` | ✗ | `frontend/js/admin-vocab.js` | Extraction tests: vocabulary bulk operations don't cause silent data loss | dom-behavior | replace-by-e2e |
| `d1-srs-indicator.test.mjs` | ✗ | `frontend/js/`, `frontend/pages/vocab-*.html` | SRS indicator: shows confidence level (new/learning/mature) via badge color | source-string-pin | port-to-component-test |

### Grammar (8 files, 0 in CI)

| Test file | In CI | Target files | Invariant(s) | Class | Migration disposition |
|-----------|-------|--------------|--------------|-------|----------------------|
| `grammar-recommendation-reliability.test.mjs` | ✗ | `frontend/pages/result.html`, `frontend/js/practice.js`, `frontend/js/grammar.js` | Recommendation links use /grammar/:category/:slug routes, not query params; click telemetry POSTs to /api/grammar/recommendations/:id/clicked | source-string-pin | keep-until-route-retired |
| `grammar-check-ui.test.mjs` | ✗ | `frontend/pages/result.html`, `frontend/js/` | Grammar check UI: expandable issue list, anchor link to article, score breakdown | source-string-pin | keep-until-route-retired |
| `grammar-wiki-redesign.test.mjs` | ✗ | `frontend/pages/grammar-article.html`, `frontend/js/grammar.js` | Article page: category/slug routing, content render, related articles, light-theme compat | source-string-pin | port-to-component-test |
| `grammar-article-light-theme-rendering.test.mjs` | ✗ | `frontend/pages/grammar-article.html`, `frontend/css/` | Light-theme rendering: contrast WCAG AA, readability, code block styling | source-string-pin | replace-by-e2e |
| `grammar-wiki-light-theme-rendering.test.mjs` | ✗ | `frontend/pages/grammar.html`, `frontend/css/` | Grammar hub light-theme: article grid, category nav, search results | source-string-pin | replace-by-e2e |
| `grammar-wiki-comprehensive-theme-rendering.test.mjs` | ✗ | `frontend/pages/grammar-article.html`, `frontend/css/grammar-wiki.css` | Comprehensive rendering: dark + light theme, all article types, code/quote/list blocks | source-string-pin | replace-by-e2e |
| `admin-grammar-extract.test.mjs` | ✗ | `frontend/js/admin-grammar.js`, `frontend/pages/admin/grammar/` | Admin grammar: article CRUD, category tree, metadata edit (related, prereq, pathway) | dom-behavior | replace-by-e2e |
| `sprint-6-12c-audit-closure.test.mjs` | ✗ | `frontend/js/grammar.js`, `frontend/pages/grammar*.html` | Audit closure: grammar roadmap links are canonical (not broken), anchor handling smooth | source-string-pin | keep-until-route-retired |

### Admin (34 files, 19 in CI)

| Test file | In CI | Target files | Invariant(s) | Class | Migration disposition |
|-----------|-------|--------------|--------------|-------|----------------------|
| `admin-dashboard-redesign.test.mjs` | ✓ | `frontend/pages/admin/index.html`, `frontend/js/admin-dashboard.js` | Admin hub: chrome embed, nav to sub-pages, quick stats (users, sessions, errors) | source-string-pin | port-to-component-test |
| `admin-access-codes.test.mjs` | ✓ | `frontend/pages/admin/access-codes/index.html`, `frontend/js/admin-access-codes.js` | Access codes: list with cohort filter, create modal, edit/delete actions, bulk merge UI | source-string-pin | port-to-component-test |
| `admin-students-redesign.test.mjs` | ✓ | `frontend/pages/admin/students/index.html`, `frontend/js/admin-students.js` | Students: searchable list, drill-down to detail, cohort filter, email log | source-string-pin | port-to-component-test |
| `admin-users-codes-reskin.test.mjs` | ✓ | `frontend/pages/admin/users/index.html`, `frontend/js/admin-users.js` | Users: list, search, role toggle (student/instructor/admin), code assignments | source-string-pin | port-to-component-test |
| `sprint-17-1-admin-codes.test.mjs` | ✓ | `frontend/pages/admin/access-codes/`, `frontend/js/` | Code ownership: canonical via user_code_assignments (active) or access_codes.used_by (legacy fallback); no synthesis error | source-string-pin | keep-until-route-retired |
| `sprint-17-2-usage.test.mjs` | ✓ | legacy `public/pages/admin/usage/index.html` + controller/util | Rollback activity rollup: per-user/per-code session count, last activity and logged AI cost | source-string-pin | native contract now covered by `admin-usage-next-behavior.test.mjs` + browser verifier |
| `sprint-17-3-cohorts.test.mjs` | ✓ | `frontend/pages/admin/cohorts/`, `frontend/js/admin-cohorts.js` | Cohorts: CRUD, member list, access code assignment, seat limits | source-string-pin | port-to-component-test |
| `sprint-17-4-foot-traffic.test.mjs` | ✓ | `frontend/pages/admin/foot-traffic.html`, `frontend/js/` | Foot-traffic heatmap: session attempt timeline, peak hours, device breakdown | source-string-pin | port-to-component-test |
| `sprint-17-5-reassignment.test.mjs` | ✓ | `frontend/pages/admin/`, `frontend/js/` | Reassignment flow: move student between cohorts, existing assignments retained | source-string-pin | port-to-component-test |
| `admin-toast.test.mjs` | ✓ | `frontend/js/admin-toast.js` | Toast notification: auto-dismiss, stack multiple, close button, no animation flicker | dom-behavior | replace-by-types |
| `admin-confirm-danger.test.mjs` | ✓ | `frontend/js/admin-confirm-danger.js` | Confirm modal: block action until user types "CONFIRM", no accidental deletes | dom-behavior | replace-by-types |
| `admin-a11y-labels.test.mjs` | ✓ | `frontend/pages/admin/`, `frontend/js/` | a11y: all inputs have labels, buttons have aria-label, dialogs trap focus | source-string-pin | replace-by-e2e |
| `admin-polish.test.mjs` | ✓ | `frontend/pages/admin/`, `frontend/css/` | Polish: consistent spacing, button sizes, card styling, no visual regression | source-string-pin | replace-by-e2e |
| `admin-progressive-loading-toggle.test.mjs` | ✓ | `frontend/pages/admin/`, `frontend/js/` | Progressive loading: expand/collapse sections, lazy-load detailed data, no timeout | source-string-pin | port-to-component-test |
| `admin-overview.test.mjs` | ✗ | `frontend/pages/admin/overview.html`, `frontend/js/admin-overview.js` | Overview: system stats (total users, active sessions, KB, usage %, uptime) | source-string-pin | port-to-component-test |
| `admin-error-logs.test.mjs` | ✗ | `frontend/pages/admin/error-logs.html`, `frontend/js/admin-error-logs.js` | Error logs: table, filters (date, severity, route), export CSV, mark-as-read | source-string-pin | port-to-component-test |
| `admin-error-logs-humanize.test.mjs` | ✗ | `frontend/js/admin-error-logs.js` | Error humanization: convert stack traces to user-friendly messages, no token leak | dom-behavior | replace-by-types |
| `admin-monolith-redesign.test.mjs` | ✗ | `frontend/pages/admin/`, `frontend/js/` | Monolith refactor complete: all routes in new IA (not legacy admin.html) | source-string-pin | retire-immediately (legacy reference) |
| `admin-instructor-queue-redesign.test.mjs` | ✗ | `frontend/pages/admin/instructor-queue.html`, `frontend/js/` | Instructor queue: pending essays, re-grade requests, priority sort | source-string-pin | port-to-component-test |
| `admin-system-extract.test.mjs` | ✗ | `frontend/js/admin-system.js`, `frontend/pages/admin/system.html` | System config: feature flags display, deployment info, database status | dom-behavior | replace-by-e2e |
| `admin-speaking-extract.test.mjs` | ✗ | `frontend/js/admin-speaking.js`, `frontend/pages/admin/speaking.html` | Speaking admin: grading queue, retry, bulk operations | dom-behavior | replace-by-e2e |
| `merge-codes-users-tabs.test.mjs` | ✓ | `frontend/pages/admin/`, `frontend/js/` | Tab navigation: codes/users/cohorts stay synced, active tab highlighted | source-string-pin | port-to-component-test |
| `generate-and-assign-code.test.mjs` | ✓ | `frontend/pages/admin/access-codes/`, `frontend/js/` | Flow: generate → assign to cohort/user → confirm POST to backend | source-string-pin | port-to-component-test |
| `site-overview-coverage.test.mjs` | ✓ | `docs/SITE_OVERVIEW.md`, README, native App Router page inventory and legacy redirect identities | Documentation: no dead page references, ≥85% native coverage, six spine routes and README link (not admin metric/UI assertions) | source-string-pin | Nine obligations ported in wave 6; no physical HTML dependency; current route source remains required |
| `site-overview-native-inventory.test.mjs` (added 2026-09-10) | ✓ (current glob) | Overview collector/parser and isolated native/doc checkout | Empty/unsupported inventories fail closed; canonical page citations, coverage dilution, historical identity/owner checks, no-public execution and dead-route negative control | isolated-checkout + source/doc regression | Supports the nine-case sentinel; not a compiled-route, HTTP or rendered-UI certificate |
| `grade-queue.test.mjs` | ✓ | `frontend/pages/admin/grade-queue.html`, `frontend/js/admin-grade-queue.js` | Grade queue: pending essays list, sort by date/student, open form POSTs to grade endpoint | source-string-pin | port-to-component-test |
| `grade-submit-next.test.mjs` | ✓ | `frontend/pages/admin/`, `frontend/js/` | Grade workflow: submit → confirm → POST /grading → success toast → next item auto-loads | source-string-pin | port-to-component-test |
| `content-template-download.test.mjs` | ✓ | `frontend/pages/admin/`, `frontend/js/` | Download template: CSV/Excel export for import workflows; no silent data loss | source-string-pin | keep-until-route-retired |
| `assignment-analysis-level.test.mjs` | ✓ | `frontend/pages/admin/`, `frontend/js/` | Assignment level analysis: filter by cohort/skill, show completion % per level | source-string-pin | port-to-component-test |
| `regrade-level-picker.test.mjs` | ✓ | `frontend/pages/admin/`, `frontend/js/` | Regrade picker: select reason (prompt change, remark request), confirm action | source-string-pin | port-to-component-test |
| `hide-subbands-toggle.test.mjs` | ✓ | `frontend/pages/admin/`, `frontend/js/` | Toggle: hide/show fine-grained band subscores in result view | source-string-pin | keep-until-route-retired |

### Platform (13 files, 5 in CI)

| Test file | In CI | Target files | Invariant(s) | Class | Migration disposition |
|-----------|-------|--------------|--------------|-------|----------------------|
| `theme-toggle.test.mjs` | ✓ | `frontend/js/theme-toggle.js`, `frontend/css/tokens.css` | Theme toggle: exports 8 functions (initTheme, setTheme, etc), localStorage persists choice, matchMedia syncs with system | dom-behavior | replace-by-types |
| `theme-toggle-icon-canonical.test.mjs` | ✓ | Current landing, chrome JS and page CSS; hash-pinned Pricing fixture | Icon markup, BEM-drift rejection, shadow visibility CSS and no per-page duplication (not runtime click/ARIA coverage) | source-string-pin | Pricing decoupled in wave 5; other inputs remain current, no deletion approval |
| `b8-frontend-polish.test.mjs` | ✓ (current glob) | Current result HTML/practice JS; hash-pinned Pricing fixture | Non-blocking notices, root-relative retry routing, navigation guard, historical manual-payment copy | source-string-pin | Four cases preserved in wave 5; native Pricing launch gate covered separately |
| `gate-f-pricing-shared-sources.test.mjs` (added 2026-09-10) | ✓ (current glob) | Explicit temporary copies of three shared suites and inputs; no public Pricing | All 209 cases run without public Pricing; broken current Home/landing/result copies fail the corresponding suite | isolated-checkout + negative control | Supplements, does not replace, dedicated no-public Pricing isolation |
| `theme-toggle-layout-context.test.mjs` | ✓ (current glob) | Discovered frontend HTML, including compatibility aliases | Inline theme toggle has a flex-hinted immediate parent and nesting depth ≥2; not React provider/context behavior | source-string-pin | Keep current scanner; Pricing contributes four generated cases through two paths; disposition required before deletion |
| `typography-tier1.test.js` | ✓ | `frontend/css/tailwind.build.css`, `frontend/css/tokens.css` | Tailwind tokens: all semantic sizes (sm, md, lg, xl) present, scale proportional, no gap | source-string-pin | replace-by-types |
| `hex-budget.test.mjs` | ✓ | `frontend/css/`, `tests/fixtures/hex-budget.json` | Per-file raw hex literal cap; default zero; no stale budget headroom or missing-file entries; exact token/generated exemptions | source-string-pin | Keep ratchet; remove a retired CSS file's row only in the same approved deletion diff |
| `design-fix-1-admin-primitives.test.mjs` | ✓ | `frontend/pages/admin/`, `frontend/css/` | Admin primitives: button/input/modal/table styles consistent | source-string-pin | port-to-component-test |
| `design-fix-2-admin-buttons-hubs.test.mjs` | ✓ | `frontend/pages/admin/`, `frontend/css/` | Button variants: primary/secondary/danger, sizes match tokens | source-string-pin | port-to-component-test |
| `design-fix-3-user-tokens.test.mjs` | ✓ | `frontend/css/tokens.css`, `frontend/pages/` | User-facing tokens: spacing, shadows, border-radius, consistent everywhere | source-string-pin | port-to-component-test |
| `primitive-families.test.mjs` | ✓ | `frontend/css/`, `frontend/pages/` | Primitive families: button + input + card + dialog have cohesive variants | source-string-pin | port-to-component-test |
| `chrome-spacing-canonical.test.mjs` | ✓ | `frontend/js/components/aver-chrome.js`, `frontend/pages/` | Chrome spacing: margin/padding consistent with page grid | source-string-pin | port-to-component-test |
| `chrome-unification-canonical.test.mjs` | ✗ | `frontend/js/components/aver-chrome.js`, `frontend/js/components/aver-admin-chrome.js` | Unification: shared nav logic, no duplicate event handling, icon set consistent | source-string-pin | keep-until-route-retired |
| `subheading-pattern-canonical.test.mjs` | ✗ | `frontend/pages/`, `frontend/css/` | Subheading pattern: typography, spacing, color consistent across pages | source-string-pin | keep-until-route-retired |
| `warning-banner-tokens.test.mjs` | ✗ | `frontend/pages/`, `frontend/css/` | Banner tokens: background, text, icon colors follow token system | source-string-pin | keep-until-route-retired |

### Chrome (5 files, 1 in CI)

| Test file | In CI | Target files | Invariant(s) | Class | Migration disposition |
|-----------|-------|--------------|--------------|-------|----------------------|
| `aver-admin-chrome.test.mjs` | ✓ | `frontend/js/components/aver-admin-chrome.js`, `frontend/pages/admin/` | Web Component: `<aver-admin-chrome active="...">` renders nav with active tab highlighted; click navigates via window.location | source-string-pin | keep-until-route-retired |
| `audio-player.test.mjs` | ✗ | `frontend/js/components/audio-player.js`, `frontend/pages/listening*.html` | Audio player Web Component: play/pause/scrub, load audio via src attribute, events fire on play/end | dom-behavior | replace-by-types |
| `audio-cutter.test.mjs` | ✗ | `frontend/js/audio-cutter.js`, `frontend/pages/admin/listening/` | Audio cutter: select region via waveform, set start/end time, preview clip, POST to backend | dom-behavior | port-to-component-test |
| `cue-card-detector.test.mjs` | ✗ | `frontend/js/cue-card-detector.js`, `frontend/pages/practice.html` | Cue card detection: extracts text from Part 2 cue card image via OCR; fallback to user input | contract | replace-by-types |
| `cue-card-*` (4 files) | ✗ | `frontend/pages/practice.html`, `frontend/js/cue-card-*.js` | Cue card display, fetch URL, length warning, part router — see sub-entries below | source-string-pin | keep-until-route-retired |
| `cue-card-fetch-url.test.mjs` | ✗ | `frontend/js/cue-card-fetch-url.js` | Fetch: GET /api/cue-cards/:part → return { image_url, prompt, duration } | contract | replace-by-types |
| `cue-card-length-warning.test.mjs` | ✗ | `frontend/js/cue-card-length-warning.js` | Warning: shows if prep time <1 min; dismissable | source-string-pin | keep-until-route-retired |
| `cue-card-part-router.test.mjs` | ✗ | `frontend/js/cue-card-part-router.js` | Router: map session_id + part → cue card; no cross-part leakage | dom-behavior | replace-by-types |
| `cue-card-ui-wiring.test.mjs` | ✗ | `frontend/js/cue-card-ui-wiring.js` | Wiring: cue card loads on practice start, displays in sidebar, updates on part change | source-string-pin | keep-until-route-retired |
| `exam-player.test.mjs` + `exam-player-next-model.test.mjs` | ✓ | `/exam` retired in LEARNERNAV-0062 batch 7a (307 → `/tests`); `frontend/pages/exam.html` archived | Pure player model (`lib/exam-player-model.mjs`) and legacy source strings only; the native page, `exam-player-next-behavior.test.mjs` and `verify-exam-flow.mjs` left with the route | model/source | remove with the model and archive at G07-T24 |
| `mock-exam-next-{model,behavior}.test.mjs` + `verify-mock-exam-flow.mjs` + backend mock workflow/reconciliation tests | ✓ | `/mock-exam`; `frontend/pages/mock-exam.html` retained for parity/rollback | Native runner: exact sitting/owner state, server clock, admin collection pause, retake assignment, same-origin parent/iframe flush, sealed Reading/Listening lost-ACK receipts, local + server Writing autosave and immutable final payload reconciliation | backend + model/source + fixture-backed browser | native route owner; legacy runner remains rollback-only until Gate E/F |

### Miscellaneous (60 files, 25 in CI)

#### API & Contract Tests (12 files, 4 in CI)

| Test file | In CI | Target files | Invariant(s) | Class | Migration disposition |
|-----------|-------|--------------|--------------|-------|----------------------|
| `api-route.test.mjs` | ✗ | `frontend/js/api.js` | Route construction: session → /sessions/id, response → /sessions/id/responses | contract | replace-by-types |
| `no-raw-fetch-relative-path.test.mjs` | ✗ | `frontend/js/`, `frontend/pages/` | No raw fetch with relative path; use window.api.base + absolute URL | source-string-pin | replace-by-types |
| `css-paths-absolute.test.mjs` | ✓ (current glob) | Discovered frontend HTML carrying inline theme toggle or aver-chrome | Stylesheet link hrefs are nonempty and root-relative/external; roster floor and Grammar import pins remain; not a CSS @import/url or build guarantee | source-string-pin | Keep current scanner; Pricing contributes two generated cases through two paths; disposition required before deletion |
| `cross-page-navigation-canonical.test.mjs` | ✗ | `frontend/pages/`, `frontend/js/` | Navigation: all internal links use canonical routes (no double-redirects) | source-string-pin | keep-until-route-retired |
| `error-reporter.test.mjs` | ✗ | `frontend/js/error-reporter.js` | Reporter: captures console.error, window.onerror, unhandled promise rejection; POSTs to telemetry | dom-behavior | replace-by-types |
| `error-reporter-dispatch.test.mjs` | ✗ | `frontend/js/error-reporter.js` | Dispatch: batches errors, samples to avoid quota, scrubs tokens/URLs | dom-behavior | replace-by-types |
| `safe-error-detail.test.mjs` | ✓ | `frontend/js/`, `frontend/pages/error.html` | Safe error detail: 500 response has user-safe message, no stack/token in UI | source-string-pin | port-to-component-test |
| `perf-resource-hints.test.mjs` | ✓ | `frontend/pages/`, `frontend/html/` | Hints: preconnect, dns-prefetch, preload for critical paths (fonts, API, images) | source-string-pin | port-to-component-test |
| `anti-flash-iife-canonical.test.mjs` | ✓ | Current non-Pricing HTML and design-system doc; hash-pinned Pricing fixture | Theme bootstrap validation/fallback source patterns and documentation (not rendered flicker/lang coverage) | source-string-pin | Pricing decoupled in wave 5; all other page reads and assertions retained |
| `web-readiness-p1-warnings.test.mjs` | ✓ | `frontend/pages/`, `frontend/html/` | Web readiness P1: all meta tags, viewport, charset, no deprecated attributes | source-string-pin | port-to-component-test |
| `brief-contrast-guidance.test.mjs` | ✓ | `frontend/css/`, `frontend/pages/` | Contrast: WCAG AA everywhere, guidance text is readable | source-string-pin | replace-by-e2e |
| `brief-hardcoded-color-lesson.test.mjs` | ✓ | `frontend/pages/`, `frontend/css/` | Hardcoded: no hex/rgb in HTML/inline styles, Tailwind tokens only | source-string-pin | replace-by-types |
| `brief-lock-contract.test.mjs` | ✓ | `frontend/pages/`, `frontend/js/` | Lock contract: access gates consistent, no plaintext secrets in HTML | source-string-pin | port-to-component-test |
| `bundle-import-ui.test.mjs` | ✓ | `frontend/pages/`, `frontend/js/` | Bundle import: UI doesn't block on large JS, lazy-load admin/charts | source-string-pin | replace-by-types |

#### Audit & Formalization (7 files, 1 in CI)

| Test file | In CI | Target files | Invariant(s) | Class | Migration disposition |
|-----------|-------|--------------|--------------|-------|----------------------|
| `sprint-6-7-1-audit-closure.test.mjs` | ✓ | `frontend/js/`, `frontend/pages/` | Sprint 6.7.1 closure: listed checks all pass, no regressions | source-string-pin | retire-immediately (historical audit) |
| `sprint-6-9-1-audit-closure.test.mjs` | ✓ | `frontend/js/`, `frontend/pages/` | Sprint 6.9.1 closure: listed checks all pass | source-string-pin | retire-immediately (historical audit) |
| `sprint-6-12c-audit-closure.test.mjs` | ✗ | `frontend/js/`, `frontend/pages/` | Sprint 6.12c closure: grammar links canonical | source-string-pin | retire-immediately (historical audit) |
| `sprint-6-14c-hotfix-audit-closure.test.mjs` | ✗ | `frontend/js/`, `frontend/pages/` | Sprint 6.14c hotfix: listed checks pass | source-string-pin | retire-immediately (historical audit) |
| `sprint-6-15-2-narrative-correction.test.mjs` | ✗ | `frontend/js/`, `frontend/pages/` | Narrative correction: text changes validated | source-string-pin | retire-immediately (historical audit) |
| `phase-closure-ledger.test.mjs` | ✗ | `frontend/`, `backend/` | Phase closure: all listed invariants pass | source-string-pin | keep-until-route-retired |
| `gate-9-5-9-6-9-7-formalization.test.mjs` | ✗ | `frontend/js/`, `frontend/pages/` | Gate formalization: 9.5/9.6/9.7 checks pass | source-string-pin | keep-until-route-retired |
| `gate-10-formalization.test.mjs` | ✗ | `frontend/js/`, `frontend/pages/` | Gate 10: listed checks pass | source-string-pin | keep-until-route-retired |

#### Rendering & Visual Tests (12 files, 4 in CI)

| Test file | In CI | Target files | Invariant(s) | Class | Migration disposition |
|-----------|-------|--------------|--------------|-------|----------------------|
| `home-redesign.test.mjs` | ✓ | `frontend/pages/home.html`, `frontend/js/home.js` | Home page: skill cards, stats render, no error boundaries shown | source-string-pin | port-to-component-test |
| `home-stats-loading.test.mjs` | ✓ | `frontend/pages/home.html`, `frontend/js/` | Stats loading: skeletal UI shows while fetching, then replaced with values | source-string-pin | port-to-component-test |
| `index-redesign.test.mjs` | ✗ | `frontend/index.html` | Login page: Supabase auth form, link to dashboard, no hardcoded secrets | source-string-pin | port-to-component-test |
| `profile-redesign.test.mjs` | ✗ | `frontend/pages/profile.html`, `frontend/js/` | Profile page: user info, change password form, language preference | source-string-pin | port-to-component-test |
| `dashboard-tweaks.test.mjs` | ✓ | `frontend/pages/home.html`, `frontend/js/` | Dashboard tweaks: layout polish, consistent spacing, card interactions smooth | source-string-pin | port-to-component-test |
| `viewers-anonymous.test.mjs` | ✓ | `frontend/pages/`, `frontend/js/` | Anonymous viewers: show CTA to sign up, don't expose internals | source-string-pin | keep-until-route-retired |
| `student-hub-drawer.test.mjs` | ✓ | `frontend/pages/`, `frontend/js/` | Drawer UI: slide in/out, content lazy-load, no flicker on open | source-string-pin | port-to-component-test |
| `sprint-18-3-1-polish.test.mjs` | ✓ | `frontend/pages/`, `frontend/css/` | Polish: consistent spacing, shadows, border-radius | source-string-pin | retire-immediately (historical audit) |
| `sprint-18-3-1-1-overflow.test.mjs` | ✓ | `frontend/pages/`, `frontend/css/` | Overflow: no horizontal scroll, responsive breakpoints | source-string-pin | retire-immediately (historical audit) |
| `sprint-18-3-1-2-toolbar.test.mjs` | ✓ | `frontend/pages/`, `frontend/js/components/` | Toolbar: sticky on scroll, action buttons responsive, no z-index collision | source-string-pin | retire-immediately (historical audit) |
| `sprint-18-3-1-3-toolbar-split.test.mjs` | ✓ | `frontend/pages/`, `frontend/js/` | Toolbar split: content/meta sections don't overlap on mobile | source-string-pin | retire-immediately (historical audit) |
| `sprint-18-3-2-students-chrome.test.mjs` | ✓ | `frontend/js/components/aver-chrome.js`, `frontend/pages/` | Chrome on student pages: nav items, active tab, click handling | source-string-pin | keep-until-route-retired |

#### Playwright E2E (4 files, 0 in CI)

| Test file | In CI | Target files | Invariant(s) | Class | Migration disposition |
|-----------|-------|--------------|--------------|-------|----------------------|
| `accordion_interaction.spec.js` | ✗ | `frontend/pages/result.html`, `frontend/js/` | Accordion expand/collapse works in real browser; state reflected in DOM | e2e | keep-until-route-retired |
| `accordion_renders.spec.js` | ✗ | `frontend/pages/result.html` | Accordion renders (no JS errors, visible structure) | e2e | keep-until-route-retired |
| `result_accordion.spec.js` | ✗ | `frontend/pages/result.html`, `frontend/js/` | Result accordion: grammar section, detail links, printable | e2e | keep-until-route-retired |
| `retention_warning.spec.js` | ✗ | `frontend/pages/result.html` | Retention warning: animates in, dismiss button works, closed state persists | e2e | keep-until-route-retired |

#### Misc Infrastructure & Tokens (7 files, 0 in CI)

| Test file | In CI | Target files | Invariant(s) | Class | Migration disposition |
|-----------|-------|--------------|--------------|-------|----------------------|
| `undefined-token-sentinel.test.mjs` | ✓ | `frontend/css/`, `frontend/pages/`, `frontend/js/` | Sentinel: no undefined Tailwind token usage (catches typos like av-size-badname) | source-string-pin | replace-by-types |
| `d1-source-label.test.mjs` | ✗ | `frontend/pages/vocab-*.html`, `frontend/js/` | Source label: vocab card shows origin (AWL/TOEIC/common) when available | source-string-pin | keep-until-route-retired |
| `sprint-14-6-5-light-theme-panels.test.mjs` | ✓ | `frontend/css/`, `frontend/pages/` | Light-theme panels: shadow, background, border colors work together | source-string-pin | retire-immediately (historical audit) |
| `sprint-14-5-1-result-completeness.test.mjs` | ✓ | `frontend/pages/result.html`, `frontend/js/` | Result page: all sections present (band, phoneme, grammar, pronunciation) | source-string-pin | retire-immediately (historical audit) |
| `sprint-14-8-1-signal-persistence.test.mjs` | ✓ | `frontend/js/`, `frontend/pages/` | Session signal persists on reload (via URL session_id), no data loss | source-string-pin | retire-immediately (historical audit) |
| `sprint-18-3-components.test.mjs` | ✓ | `frontend/js/components/`, `frontend/pages/` | Components: common patterns (button, input, modal) present and wired | source-string-pin | retire-immediately (historical audit) |
| `sprint-18-2-dashboard.test.mjs` | ✓ | `frontend/pages/home.html`, `frontend/js/` | Dashboard: load stats, render cards, click CTA | source-string-pin | retire-immediately (historical audit) |
| `sprint-18-1-ia.test.mjs` | ✓ | `frontend/pages/`, `frontend/js/` | IA: all nav links point to correct routes, no 404 | source-string-pin | retire-immediately (historical audit) |
| `sprint-20-2-l1-reading.test.mjs` | ✓ | `frontend/pages/reading-exam.html`, `frontend/js/` | L1 reading: passage + 3 Q formats (MCQ, matching, gist) | source-string-pin | retire-immediately (historical audit) |
| `sprint-20-3-l2-skill-and-admin.test.mjs` | ✓ | `frontend/pages/`, `frontend/js/admin-reading.js` | L2 reading + admin: levels separate, permissions enforced | source-string-pin | retire-immediately (historical audit) |
| `sprint-20-6-l3-exam-ui.test.mjs` | ✓ | `frontend/pages/reading-exam.html`, `frontend/js/` | L3 exam: takes, live timing, result PDF export | source-string-pin | retire-immediately (historical audit) |
| `sprint-20-8-admin-polish-and-cleanup.test.mjs` | ✓ | `frontend/pages/admin/`, `frontend/css/` | Admin polish: consistent styling, no visual debt | source-string-pin | retire-immediately (historical audit) |
| `sprint-20-10-prod-hotfix.test.mjs` | ✓ | `frontend/pages/`, `frontend/js/` | Hotfix: specific bug fixed, no regression | source-string-pin | retire-immediately (historical audit) |
| `sprint-20-11-exam-ux-v2.test.mjs` | ✓ | `frontend/pages/`, `frontend/js/` | UX v2: reading/listening/speaking consistent interactions | source-string-pin | retire-immediately (historical audit) |
| `sprint-20-13a-standards-fidelity.test.mjs` | ✓ | `frontend/pages/`, `frontend/js/` | Standards fidelity: IELTS rubric alignment checked | source-string-pin | retire-immediately (historical audit) |
| `sprint-20-13b-standards-a11y.test.mjs` | ✓ | `frontend/pages/`, `frontend/css/` | Standards a11y: WCAG 2.1 AA compliance | source-string-pin | replace-by-e2e |
| `sprint-20-13c-standards-behavior.test.mjs` | ✓ | `frontend/js/`, `frontend/pages/` | Standards behavior: session persistence, logout, role isolation | source-string-pin | retire-immediately (historical audit) |
| `sprint-20-14-display-fidelity.test.mjs` | ✓ | `frontend/pages/`, `frontend/css/` | Display fidelity: typography, spacing, color match design | source-string-pin | retire-immediately (historical audit) |
| `sprint-20-14b-phase-b-types.test.mjs` | ✓ | `frontend/js/`, `frontend/pages/` | Phase B types: API shapes verified | source-string-pin | retire-immediately (historical audit) |
| `sprint-20-14e-summary-instruction.test.mjs` | ✓ | `frontend/pages/`, `frontend/js/` | Summary instruction: visible, clear, no jargon | source-string-pin | retire-immediately (historical audit) |
| `sprint-20-14f-alpha-diagram-image.test.mjs` | ✓ | `frontend/pages/`, `frontend/js/` | Diagram images: load, render at correct size, alt-text present | source-string-pin | retire-immediately (historical audit) |
| `sprint-20-15-admin-reading-mgmt.test.mjs` | ✓ | `frontend/pages/admin/reading/`, `frontend/js/` | Admin reading mgmt: CRUD, permissions, audit log | source-string-pin | retire-immediately (historical audit) |
| `f2-compare-mix.test.mjs` | ✓ | `frontend/pages/grammar-compare.html`, `frontend/js/` | Compare page: side-by-side rendering, example mix | source-string-pin | port-to-component-test |

---

## Tests Marked UNCLEAR — RESOLVED 2026-07-14

All formerly-UNCLEAR entries were re-read against their test file + target
source and finalized (durable invariant + ledger disposition). The per-test
result is the **"## UNCLEAR resolution" appendix** at the end of this doc; the
inline disposition column no longer contains any UNCLEAR marker. This queue is
closed — do not treat these as open.

## Historical retirement suggestions — not deletion approval

These July suggestions require current per-invariant revalidation under ADR-005.
The Pricing (item 2) and CSS-link scanner (item 32) deletion suggestions were
withdrawn after source inspection on 2026-09-10; those numbered entries remain
only to preserve the historical record. Other entries are not newly certified
by this checkpoint.

1. `admin-monolith-redesign.test.mjs` — Legacy reference to old admin.html
2. `pricing-redesign.test.mjs` — **Original deletion suggestion withdrawn.** Historical assertions now use hash-pinned fixtures; native coverage is independent of public HTML. Other consumers still block physical retirement (see current checkpoint).
3. `onboarding-redesign.test.mjs` — Deprecated onboarding flow
4. `sprint-6-7-1-audit-closure.test.mjs` — Historical audit
5. `sprint-6-9-1-audit-closure.test.mjs` — Historical audit
6. `sprint-6-12c-audit-closure.test.mjs` — Historical audit
7. `sprint-6-14c-hotfix-audit-closure.test.mjs` — Historical audit
8. `sprint-6-15-2-narrative-correction.test.mjs` — Historical audit
9. `sprint-14-6-5-light-theme-panels.test.mjs` — Historical audit
10. `sprint-14-5-1-result-completeness.test.mjs` — Historical audit
11. `sprint-14-8-1-signal-persistence.test.mjs` — Historical audit
12. `sprint-18-3-components.test.mjs` — Historical audit
13. `sprint-18-2-dashboard.test.mjs` — Historical audit
14. `sprint-18-1-ia.test.mjs` — Historical audit
15. `sprint-18-3-1-polish.test.mjs` — Historical audit
16. `sprint-18-3-1-1-overflow.test.mjs` — Historical audit
17. `sprint-18-3-1-2-toolbar.test.mjs` — Historical audit
18. `sprint-18-3-1-3-toolbar-split.test.mjs` — Historical audit
19. `sprint-20-2-l1-reading.test.mjs` — Historical audit
20. `sprint-20-3-l2-skill-and-admin.test.mjs` — Historical audit
21. `sprint-20-6-l3-exam-ui.test.mjs` — Historical audit
22. `sprint-20-8-admin-polish-and-cleanup.test.mjs` — Historical audit
23. `sprint-20-10-prod-hotfix.test.mjs` — Historical audit
24. `sprint-20-11-exam-ux-v2.test.mjs` — Historical audit
25. `sprint-20-13a-standards-fidelity.test.mjs` — Historical audit
26. `sprint-20-13c-standards-behavior.test.mjs` — Historical audit
27. `sprint-20-14-display-fidelity.test.mjs` — Historical audit
28. `sprint-20-14b-phase-b-types.test.mjs` — Historical audit
29. `sprint-20-14e-summary-instruction.test.mjs` — Historical audit
30. `sprint-20-14f-alpha-diagram-image.test.mjs` — Historical audit
31. `sprint-20-15-admin-reading-mgmt.test.mjs` — Historical audit
32. `css-paths-absolute.test.mjs` — Historical retirement suggestion withdrawn in wave 7: the build does not replace this stylesheet-link invariant; keep pending explicit per-page disposition.

---

## Disposition Summary by Count

| Disposition | Count | Rationale |
|---|---|---|
| **port-to-component-test** | 128 | Source-string-pin tests → characterization/snapshot tests in Next.js component test harness (e.g., Vitest + jsdom) |
| **replace-by-types** | 43 | Contract tests → TypeScript types + OpenAPI schema validation + typed tests (no re-pin HTML/JS strings) |
| **replace-by-e2e** | 21 | Visual/rendering/a11y tests → staging E2E (Playwright, real browser, real backend) |
| **keep-until-route-retired** | 24 | Domain-specific guard that stays on legacy route in fallback after cutover; retire only after canonical route cutover soak window closes |
| **retire-immediately** | 9 | Obsolete or enforced by build (no longer meaningful or no migration target exists) |

---

## Fragility Class Breakdown

| Class | Count | Characteristics | Migration strategy |
|---|---|---|---|
| **source-string-pin** | ~168 | readFileSync + regex match on HTML/JS/CSS source | Port to component test (Vitest snapshot or characterization test); may need source update post-migration |
| **dom-behavior** | ~18 | DOM shim, JSDOM, minimal mocking; tests JS function behavior | Replace with unit/integration test in Next.js harness; may add E2E for complex flows |
| **contract** | ~23 | API shape, payload structure, TypeScript types | Replace with OpenAPI blocking + typed test; no need to re-pin source strings |
| **e2e** | 4 | Playwright, real browser, fixture-based smoke | Keep as-is (migrate fixture source only); upgrade to full staging E2E in Phase 1 |
| **unclear** | 0 | Resolved 2026-07-14 (see appendix) | — |

---

## Next Steps (Before Gate A)

1. ~~Reconcile unclear entries (34 tests)~~ — **DONE 2026-07-14** (finalized in the UNCLEAR resolution appendix).
2. **Retire obsolete tests** (9 files) — remove immediately, no replacement needed.
3. **Validate Route Ledger alignment** — ensure test disposition matches planned route migration order (Phase 2–6).
4. **Create Test Replacement Backlog** — spike effort for porting top-priority tests (speaking, writing, reading, admin).
5. **Lock CI test list in code** — migrate backend-tests.yml to explicit (not glob) reference once cleanup is done; currently 131/225 in CI, gap of 94 files.

---

## References

- **Migration Plan:** `/docs/FE_NEXTJS_MIGRATION_MASTER_PLAN_2026-07-12.md` §7.4, §11.4, §B7
- **Baseline commit:** `9047e09f` (discovery baseline, July 12); validation refresh at `3f031d17` (July 13)
- **CI configuration:** `.github/workflows/backend-tests.yml` lines 124–254 (131 files, node --test)
- **Test method:** node:test (native Node.js; no external framework)


---

## UNCLEAR resolution (2026-07-14)

The 33 rows formerly marked **UNCLEAR** (disposition column) were re-read
(and, after review #758, the endpoint-bearing invariants re-verified against
each test's actual assertions — 6 were corrected)
against their test file + target source and finalized. The disposition column
now carries the ledger-taxonomy value; the **durable invariant** below is the
implementation-agnostic guarantee each test protects (what must stay true
after the page migrates to Next.js), replacing the fragile source-string it
currently matches.

| test | durable invariant (finalized) | disposition |
|---|---|---|
| speaking-rubric-v2-compat | Grading API response keeps legacy field names (band_fc/lr/gra/p, *_feedback, strengths, improvements) so the result renderer stays back-compatible | replace-by-types |
| reading-diagnostic | Result page fetches the diagnostic for the submitted attempt (`/api/reading/diagnostic?attempt_id=`) and links to L2 exercises | replace-by-e2e |
| admin-listening-drills-import | Native four-gate drills import: path-safe inventory → dry-run → sequential receipt-backed POST `/admin/listening/drills/import/commit` → exact canonical GET; HTML remains rollback | replaced-by-model-and-fixture-browser |
| admin-vocab-quiz-analytics | Vocab analytics hits `/admin/quiz/students?skill_area=vocab` (per-student) + `/admin/quiz/banks?skill_area=vocab` (hard-words) | replace-by-e2e |
| kp-fe-widgets | Weak-grammar widget fetches `/api/me/kp-mastery?status=weak&kp_type=grammar`; reading review renders a KP stepper with grammar deep-links | replace-by-e2e |
| kp-roadmap | Roadmap branches on slug: no-slug → `/api/me/roadmap`; has-slug → per-article; articles link `/grammar/{category}/{slug}` | replace-by-e2e |
| exam-player | Native `/exam` GETs list/detail, submits every canonical q_num once, retries only caller-owned review reads, and renders KP review/micro-check without exposing keys pre-submit | replaced-by-model-source-and-fixture-browser |
| d1-srs-indicator | SRS indicator renders on `srs_updated=true`, branches on `srs_rating`, clears prior indicator before appending (response-schema-driven) | port-to-component-test |
| admin-writing-new-redesign | New-essay form POSTs the 8-key payload (student_id, task_type, analysis_level, selected_model, form_of_address, grading_tier, prompt_text, essay_text) to the essays endpoint | port-to-component-test |
| admin-writing-assignments-redesign | Assignment form creates via `/admin/writing/assignments` (cohort_id, prompt_id, deadline, instructions); status taxonomy pending/in_progress/submitted/graded/delivered | port-to-component-test |
| admin-writing-prompts-redesign | Prompt list paginated + filterable by level/topic with bulk publish/archive; create/edit via `POST /admin/writing/prompts` | port-to-component-test |
| listening-mcq-sessions-pages | MCQ user page POSTs `/api/listening/attempts` (mode=mcq); admin editor POSTs `/admin/listening/exercises` (exercise_type=mcq, 1–20 Q); browse filters accent/cefr/section; analytics day-chart | port-to-component-test |
| admin-listening-content-management | Content list GETs `/admin/listening/content` (status filter); detail GETs content/{id} + exercises?content_id= | port-to-component-test |
| `admin-listening-content-next-behavior.test.mjs` + `verify-admin-listening-content-flow.mjs` | ✓ | `/admin/listening` | Admin gate; canonical pagination/filter URL; malformed-row truth; per-row exercise complete/error states; responsive/dark/reduced-motion inventory | model/source + fixture-backed browser | native inventory owner and native detail identity links |
| `admin-listening-content-detail-next-behavior.test.mjs` + `verify-admin-listening-content-detail-flow.mjs` | ✓ | `/admin/listening/content/[contentId]` | Independent content/exercise reads; identity validation; parent-test audio truth; bounded render polling; confirm + status PATCH + canonical GET readback; responsive dialog/detail | model/source + fixture-backed browser | native detail/status owner; Metadata, Dictation, Gist and T/F are native; MCQ remains a rollback workspace |
| `admin-listening-content-editor-next-behavior.test.mjs` + `verify-admin-listening-content-editor-flow.mjs` + `test_admin_listening_content_patch.py` | ✓ | `/admin/listening/content/[contentId]/edit` | Exact identity; nullable classification; delta-only PATCH; explicit nullable license/source clearing; case-insensitive NC and HTTP(S) attribution validation; atomic `expected_updated_at`; account/content pending receipt; ambiguous-write GET-only reconciliation; conflict lock; responsive/focus/unsaved-change boundaries | backend + model/source + fixture-backed browser | native metadata editor owner; direct HTML remains explicit rollback |
| `admin-listening-tests-next-behavior.test.mjs` + `verify-admin-listening-tests-flow.mjs` | ✓ | `/admin/listening/tests` | URL status/type/search/page; malformed/total truth; exam-only boundary; focused confirm; status/exam PATCH + exact detail GET + list readback; stale ACK rejection; responsive inventory | model/source + fixture-backed browser | native tests inventory/status owner; test detail/import remain rollback workspaces |
| `admin-listening-test-detail-next-behavior.test.mjs` + `verify-admin-listening-test-detail-flow.mjs` | ✓ | `/admin/listening/tests/[testId]` | Identity/child-contract validation; independent test/audio/map reads; signed-preview failure truth; busy-guarded mode/audio/assemble/map/status/archive writes + exact GET readback; typed hard-delete + exact cascade ACK; responsive/focus/rollback identity | model/source + fixture-backed browser | native test detail owner; import, metadata and exercise editors remain explicit legacy workspaces |
| `admin-listening-attempts-next-behavior.test.mjs` + `verify-admin-listening-attempts-flow.mjs` | ✓ | `/admin/listening/attempts` | URL filter/detail identity; strict score/accuracy/list/detail envelopes; backend total preservation; explicit user/test association lookup failure; hostile text escaping; per-question trap truth; pagination and responsive containment | backend + model/source + fixture-backed browser | native attempt inventory/detail owner; direct HTML remains explicit rollback |
| `admin-listening-dictation-next-behavior.test.mjs` + `verify-admin-listening-dictation-flow.mjs` | ✓ | `/admin/listening/dictation` | URL filter/session identity; independent stale-guarded list and full-scope aggregate reads; backend total preservation; explicit user lookup failure; strict summary/trend/sentence envelopes; reference-versus-learner evidence; pagination and responsive containment | backend + model/source + fixture-backed browser | native dictation report owner; direct HTML remains explicit rollback |
| `listening-dictation-next-behavior.test.mjs` + `verify-listening-dictation-session-flow.mjs` + `test_listening_test_dictation.py` + migrations 210/220/224 | ✓ | `/listening/dictation/session` | Exact test/section identity; safe audio URL; multi-section picker; timed/free-scrub audio; server-canonical per-sentence grade; hostile text escaping; account/test/section durable receipt; payload fingerprint; commit-with-lost-ACK read-back; exact full-section coverage; canonical summary; per-sentence flags; 24-hour answer/claim/completion guard before the DB finalizer; responsive containment | backend + migration + model/source + fixture-backed browser + real PostgreSQL proof | native stable owner for fresh admission; Legacy remains the affinity rollback target until Gate F retirement |
| `test_migration_224_active_player_resume_ttl.py` + `test_full_test_finalize.py` + `verify_active_player_ttl_224.sql` | ✓ | Core Speaking/Reading/Listening/Writing players | Fixed 24-hour resume/renderer boundary; router deadline checks; DB child/RPC guards; DB parent guards for N−1 finalizers (Writing keys on the learner essay link and preserves admin status override); Full Test persists all three submitted rows before background finalization and maps a deadline race to 410; terminal admin regrade remains legal | backend + migration + read-only verifier + real PostgreSQL proof | required before All-Next deploy and legacy retirement |
| `listening-practice-run-next-model.test.mjs` + `listening-practice-run-next-behavior.test.mjs` + `verify-listening-practice-run-flow.mjs` + Listening attempt/resume/router pytest | ✓ | `/listening/practice-run` | Exact practice identity; recursive grading-leak guard; optional bounded audio windows; resume-before-destructive-start; lost-start ACK GET reconciliation; insert-once first-answer scoring; exact check retry; two-confirmed-miss reveal; lost-submit ACK owner GET reconciliation; hostile-text escaping; responsive containment | backend + model/source + fixture-backed browser | native Luyện nhanh runner owner; direct HTML remains parity/rollback until Gate F |
| `admin-listening-segments-next-behavior.test.mjs` + `verify-admin-listening-segments-flow.mjs` + `test_listening_segments.py` | ✓ | `/admin/listening/segments` | Required content and optional exact exercise identity; multiple ordered Dictation blocks; alignment/proportional timestamp generation; backend-equivalent row validation; exact versioned POST; expected-absent create; durable account/content receipt; ambiguous-write GET-only reconciliation; conflict lock; public audio-time API; responsive/focus/unsaved boundaries | backend + model/source + fixture-backed browser | native Dictation segment editor owner; direct HTML remains explicit rollback |
| `admin-listening-gist-next-behavior.test.mjs` + `verify-admin-listening-gist-flow.mjs` + `test_listening_gist_tf.py` + `test_listening_segments.py` | ✓ | `/admin/listening/gist` | Required content and optional exact exercise identity; multiple ordered Gist blocks with one learner-reachable published block; strict prompt/model/keyword contract; exact versioned POST; expected-absent create; 401-before-ACK truth; durable account/content receipt; ambiguous-write GET-only reconciliation; exact-block conflict reload; scoring truth; responsive/focus/unsaved boundaries | backend + model/source + fixture-backed browser | native Gist rubric editor owner; direct HTML remains explicit rollback |
| `admin-listening-true-false-next-behavior.test.mjs` + `verify-admin-listening-true-false-flow.mjs` + `test_listening_gist_tf.py` + `test_listening_segments.py` + migration 209 | ✓ | `/admin/listening/tf` | Required content and optional exact exercise identity; multiple ordered true_false blocks with one atomically enforced learner-reachable published block; strict 3–12 statement/text/answer contract; repairable oversized legacy text; exact versioned POST; expected-absent create; 401-before-ACK truth; durable account/content receipt; ambiguous-write GET-only reconciliation; exact-block conflict reload; keyboard-focus-stable reorder plus add/remove/minimum interactions; deterministic lowest-order fallback; exact all-correct scoring truth; responsive/focus/unsaved boundaries | backend + migration + model/source + fixture-backed browser | native T/F/NG answer-key editor owner; direct HTML remains explicit rollback |
| `admin-listening-mcq-next-behavior.test.mjs` + `verify-admin-listening-mcq-flow.mjs` + `test_listening_gist_tf.py` + `test_listening_segments.py` + migration 209 | ✓ | `/admin/listening/mcq` | Required content and optional exact exercise identity; multiple ordered MCQ blocks with one atomically enforced learner-reachable published block; strict 1–20 question/four-option/answer-index contract; repairable oversized legacy text; exact versioned POST; expected-absent create; 401-before-ACK truth; durable account/content receipt; ambiguous-write GET-only reconciliation; exact-block conflict reload; keyboard-focus-stable reorder plus add/remove/minimum interactions; deterministic lowest-order fallback; exact all-correct scoring truth; responsive/focus/unsaved boundaries | backend + migration + model/source + fixture-backed browser | native MCQ answer-key editor owner; direct HTML remains explicit rollback |
| admin-listening-tests-detail | Test detail shows sections + questions-per-section with edit/delete-confirm; GETs `/admin/listening/tests/{id}` | port-to-component-test |
| admin-listening-tests | Tests list paginated + filterable by level/type with import/create | port-to-component-test |
| audio-cutter | Region selection + `/detect-silence` (auto-detect) + `/cut-audio` (export) endpoints | port-to-component-test |
| admin-overview | Overview shows 4 stat tiles (students-total, students-active-7d, errors-undismissed, access-codes-active) + skill cards | port-to-component-test |
| admin-error-logs | Error dashboard shows total/undismissed/24h/7d cards + 3-filter bar + dismiss/undismiss/refresh | port-to-component-test |
| admin-instructor-queue-redesign | Instructor review queue: GET `/admin/instructor/queue` + claim/release lifecycle (`/admin/instructor/reviews/{id}/claim` + `/release`) | port-to-component-test |
| assignment-analysis-level | Assignment analysis-LEVEL picker (L1–L5, default L3): assignment payloads carry `analysis_level`; queue/grade show read-only level badges | port-to-component-test |
| regrade-level-picker | Regrade modal (L1–L5): the regrade POST body carries `analysis_level` (not empty `{}`), seeded from the current essay level; cancel is a hard no-op (confirmDanger a11y pattern) | port-to-component-test |
| home-stats-loading | Home stats show a loading placeholder during fetch, real value on success, "—" on error (never literal 0) | port-to-component-test |
| student-hub-drawer | Student drawer shows profile/cohort/target-vs-current/essay-history from `/admin/students/{id}` + writing summary; deep-links to assignment form | port-to-component-test |
| admin-writing-status-redesign | Writing status dashboard: per-student grade counts, completion %, feedback rate | keep-until-route-retired |
| admin-writing-redesign | Writing admin hub navigates to dashboard/queue/prompts/cohorts/assignments | keep-until-route-retired |
| chrome-unification-canonical | `<aver-chrome>` renders unified nav (6 skill links + theme toggle + user pill) and logs out via getSupabase().auth.signOut() | keep-until-route-retired |
| theme-toggle-layout-context | Theme toggle sits inside a flex container (legacy DOM-position guarantee — re-verify in Next layout, not pin legacy HTML) | keep-until-route-retired |
| phase-closure-ledger | Doc-consistency audit (DESIGN_SYSTEM/UNIFIED_DESIGN_BRIEF vs filesystem) — legacy design-system artifact | keep-until-route-retired |
| gate-9-5-9-6-9-7-formalization | DESIGN_SYSTEM § 17.9/17.10/17.11 doc audit (Gate 9.5/9.6/9.7) — legacy design-system artifact | keep-until-route-retired |
| gate-10-formalization | DESIGN_SYSTEM § 17.14 doc audit (Gate 10 topnav-wrap position) — legacy design-system artifact | keep-until-route-retired |

**Mapping note:** agent-level dispositions collapsed to the ledger taxonomy —
API/endpoint-integration → `replace-by-e2e`, pure response-schema →
`replace-by-types`, DOM/page rendering (fragile source-pin) →
`port-to-component-test`, legacy-structure / doc-audit → `keep-until-route-retired`
(retire after the owning route cuts over, not before).

## Wording replacement — 2026-12-02 (G02-T03 / H90)

Two source-reading assertions pinned learner copy by regex over TSX text. The
copy changed from "giảng viên" to "giáo viên", so they were replaced in the same
PR by rendering tests in `frontend/tests/react/learner-teacher-wording.test.tsx`:

| Removed assertion | Replacement (renders the screen) |
|---|---|
| `admin-writing-assignment-entrypoints.test.mjs`: Writing empty hint "Khi … giao đề" | `WritingShell` shows "Khi giáo viên giao đề, bạn sẽ thấy ở đây." |
| `my-class-next-behavior.test.mjs`: overdue next step "Hạn nộp đã đóng…" | `MyClassWorkspace` with an overdue task shows "Hạn nộp đã đóng. Liên hệ giáo viên nếu bạn cần được mở lại bài."; with no tasks shows the empty-state sentence |

`my-class-page.test.mjs` already renders `itemRow(...)` HTML, so it stays.

## Wording replacement — 2026-12-03 (D-017)

Two source-reading assertions pinned Reading library tab labels and Grammar search empty copy by regex over TSX text. The copy normalized to Vietnamese library labels (`Đọc theo từ vựng`, `Luyện theo dạng`, `Đề đầy đủ`, `Đề ngắn`) and `"khoá"`, so those source regexes were removed and replaced in the same PR (`#2881`) by component rendering tests in `frontend/tests/react/reading-libraries-and-search-labels.test.tsx`:

| Removed assertion | Replacement (renders the screen) |
|---|---|
| `reading-libraries-redesign.test.mjs`: active-tab regex over Next Reading `.rv-libnav` TSX | `ReadingVocabShell`, `ReadingSkillShell`, `ReadingTestShell`, `ReadingMiniTestShell` render all four Vietnamese tabs and mark only the current tab with `aria-current="page"` and `.is-active` |
| `grammar-search-next-behavior.test.mjs`: `"Nhập từ khoá để tìm kiếm."` regex over `grammar/search/page.tsx` | `SearchResults` (awaited with real `searchParams`) & `GrammarSearchBody` render `"Nhập từ khoá để tìm kiếm."` on empty query, `"Từ khoá"` label, and `"Thử từ khoá khác:"` when no results match |
| `grammar-learning-workspace.test.mjs`: `<form method="get"`, `name="level"`, `name="use"`, `params.level/use` regex over `grammar/search/page.tsx` | `SearchResults` filters mocked `getSearch` articles by `q`/`level`/`use` from `searchParams`, renders `<form method="get" action="/grammar/search">` with `name="q"`, `name="level"`, `name="use"` values and `"Xóa bộ lọc"` link in `reading-libraries-and-search-labels.test.tsx` |

## Speaking result & Full Test navigation replacement — 2026-12-06 (K-P2 / S-004 + S-005)

One source-reading regex over `session-result-behavior.tsx` checked the Full Test retry link target (`/tests`). `K-P2` moved that link to `/speaking?tab=fulltest`, retired the `.tsx` source regex (`TESTPOLICY-0057`), and covered rendered link behavior in `frontend/tests/react/speaking-d023-next-step.test.tsx`:

| Removed assertion | Replacement (renders the screen) |
|---|---|
| `speaking-session-result-native-route.test.mjs`: `view.mode === 'test_full' ... href="/tests" ... Làm lại Full Test` regex over `session-result-behavior.tsx` | `SessionResultBehavior` with `mode: 'test_full'` renders `Làm lại Full Test` linking to `/speaking?tab=fulltest` and omits duplicate `/speaking` `"Bài tiếp"` (`speaking-d023-next-step.test.tsx`); `SpeakingShell` + `SpeakingBehavior` on `/speaking?tab=fulltest` activates `#tab-fulltest` across auth/draft hydration |

## Admin class progress unsubmitted summary replacement — 2026-12-06 (K-P8 / #2951 / S-055)

One `.tsx` source-reading regex in `frontend/tests/admin-classes-progress.test.mjs` pinned `{row.homework.missing} chưa nộp` directly inside `admin-class-detail.tsx`. `K-P8` replaced that JSX fragment with `unsubmittedHomeworkCount(row.homework)` (`assigned - submitted`) rendering a single summary (`{unsubmitted} chưa nộp` or `{unsubmitted} chưa nộp ({missing} quá hạn)`), retired the stale `.tsx` regex (`TESTPOLICY-0057`), and covered rendered behavior in `frontend/tests/react/admin-class-detail-progress-sort.test.tsx`:

| Test file | Retired / updated check | Covered by |
|---|---|---|
| `frontend/tests/admin-classes-progress.test.mjs` | Removed `.tsx` source-regex assertion `<strong>{row.homework.on_time_pct}%</strong>{row.homework.missing > 0 && <span>{row.homework.missing} chưa nộp</span>}` (`TESTPOLICY-0057`); kept `<th>Nộp đúng hạn</th>` and null/unknown checks. | `frontend/tests/react/admin-class-detail-progress-sort.test.tsx` (`3 chưa nộp (1 quá hạn)`, `2 chưa nộp (2 quá hạn)`, `1 chưa nộp`, no duplicate `missing` pill) |

## Curated availability rollout guard behavioral replacement — 2026-12-06 (K-G4-9 / #2953 / S-106)

`test_all_curated_admin_routes_use_rollout_guard` in `backend/tests/test_post_flip_hardening.py` previously asserted `_require_curated_admin(authorization)` in `inspect.getsource(route.endpoint)` for every `/admin/` route on `vocab_units.router`. Under `K-G4-9`, the readiness probe `GET /admin/vocabulary/curated-availability` intentionally uses `_probe_curated_admin_availability(authorization)` so absent migrations return `200 {"available": false}` without `503` noise while operational `/admin/` routes stay `503`-guarded. Per `TESTPOLICY-0057`, source inspection was dropped for `/admin/vocabulary/curated-availability` (retained for every other `/admin/` route) and replaced by HTTP behavioral coverage:

| Removed assertion | Replacement (exercises HTTP endpoint & UI behavior) |
|---|---|
| `test_post_flip_hardening.py`: `inspect.getsource` substring check `_require_curated_admin(authorization)` on `GET /admin/vocabulary/curated-availability` | `test_curated_availability.py` exercises real `TestClient(app)` HTTP gates: `401` unauthenticated, `403` non-admin, and `403 mfa_required` for AAL1 admin without touching schema (`test_staff_guard_inventory.py` also AST-checks guard-first ordering); `200 {"available": false}` with `0` `error_logs` inserts when migrations `234..239` are absent; `503 feature_unavailable` when `_schema_migrations` lookup raises; `curated-availability.test.tsx` verifies `{ available: false }` -> `"Chưa khả dụng"` and `503 feature_unavailable` / malformed shapes -> `"Không kiểm tra được khả dụng"` |

## Course answer report active-time behavioral replacement — 2026-12-07 (K-QA-D5-QID-TESTS / D5(b))

`test_time_totals_come_from_the_SAME_set_as_the_median` in `backend/tests/test_course_answer_report.py` previously asserted `"for a in first.values()" in inspect.getsource(qs.course_answer_report)`. Under `K-QA-D5-QID-TESTS`, `course_answer_report` filters `secs` to `matched_qids` (`{r["qid"] for r in rows}`) so dropped/retired `qid`s no longer inflate `active_sec`/`idle_sec`, and the source-text check was replaced (`TESTPOLICY-0057`) by an executable `_report(...)` behavioral test:

| Removed assertion | Replacement (exercises `course_answer_report`) |
|---|---|
| `test_course_answer_report.py`: `inspect.getsource` check `"for a in first.values()"` | `test_time_totals_come_from_the_SAME_set_as_the_median` invokes `_report(...)` with an initial 200s attempt (`q0`), a 300s retry on `q0`, a 5s attempt (`q1`), and a 50s retired-`qid` attempt (`B01-retired`), asserting `answered == 2`, `active_sec == 185` (`IDLE_CUTOFF_SEC=180 + 5`), `idle_sec == 20`, and `median_sec == 200.0` (retries & retired `qid`s excluded) |

## Reading full-test dependency & retry behavioral replacement — 2026-12-07 (K-D52-S045 / PR #2989)

`frontend/tests/reading-test-next-behavior.test.mjs` previously asserted the literal dependency array `[accountKey, module]` in `reading-test-behavior.tsx` by regex. Under `K-D52-S045`, adding `retryToken` for the `#state-error` `"Thử lại"` action altered that dependency array, so the source-regex check was retired (`TESTPOLICY-0057`) and replaced by executable React component tests in `frontend/tests/react/reading-test-retry.test.tsx`:

| Removed assertion | Replacement (renders `ReadingTestBehavior`) |
|---|---|
| `reading-test-next-behavior.test.mjs`: `assert.match(BEHAVIOR, /\[accountKey, module\]/)` | `reading-test-retry.test.tsx` renders `ReadingTestBehavior` across load failure -> `"Thử lại"` click (preserving `module=academic` and hiding raw error details), plus module filter switch and `authState.user` account switch verifying `AbortSignal.aborted` and stale late response isolation |

## Speaking AI 3-Part test label replacement — 2026-12-07 (K-D52-S065)

Under `K-D52-S065`, user-facing Speaking AI 3-Part labels on `/speaking`, `/result`, and `/speaking/full-test/result` changed from `"Full Test"` / `"IELTS Mock Test"` to `"Thi thử Speaking 3 Part (AI chấm)"` so learners can distinguish AI Speaking 3-part runs from the 4-skill human-examiner mock exam (`"Thi thử Full Test 4 kỹ năng"`). Archived retired HTML fixtures (`public/pages/speaking.html`, `full-test-result.html`) stay untouched; broken TSX source assertions over `page-shell.tsx` and `speaking-behavior.tsx` were retired (`TESTPOLICY-0057`) rather than replaced by new TSX regexes, and rendered DOM / start-error CTA recovery behavior is verified by React tests in `frontend/tests/react/speaking-fulltest-label-s065.test.tsx` and `frontend/tests/react/speaking-d023-next-step.test.tsx`.

| Retired / updated source check | Replacement (renders the Next.js screen) |
|---|---|
| `speaking-shell-fidelity.test.mjs` (`Full Test`, `🏆 Bắt đầu Full Test` in `SHELL`), `speaking-copy.test.mjs` (`🏆 Bắt đầu Full Test` in `NEXT_SIDE`), `speaking-practice-results-ui.test.mjs` (`aria-label="Thông tin chế độ Full Test"` in `nextSpeaking`, plus moving shared orientation facts to `legacySpeaking`), `speaking-stats.test.mjs` (`MODE_BADGE.test_full.label`) | `speaking-fulltest-label-s065.test.tsx` renders `SpeakingShell`, `SpeakingBehavior`, `SpeakingStats`, and `FullTestResultBehavior`, asserting the 6 `SpeakingShell` orientation facts (`Luyện tập`, `Luyện từng Part`, `Ngay sau khi nói`, `Tổng kết cuối phiên`, `Khoảng 11–14 phút`, and `Thông tin chế độ Thi thử Speaking 3 Part (AI chấm)`), `#ft-start` initial and post-error recovery label, `test_full` vs 4-skill mock history badge, `TAB_DEFS`, and `FullTestResultBehavior` heading/`document.title` discrimination (`Kết quả Speaking` loading, `Kết quả Thi thử Speaking 3 Part (AI chấm)` for standalone AI, `Kết quả phần Speaking · Thi thử 4 kỹ năng` without `(AI chấm)` for sealed/released 4-skill mock); `speaking-d023-next-step.test.tsx` verifies `"↻ Làm lại Thi thử Speaking 3 Part (AI chấm)"` on `/result`; `tests-empty-open-exams.test.tsx` verifies `/tests` empty CTA |

## Speaking history Full Test link behavioral replacement — 2026-12-07 (K-D52-S016 / PR #3001)

`frontend/tests/speaking-session-result-native-route.test.mjs` previously matched `href="/result?id=${encodeURIComponent(s.id)}"` in `speaking-stats.tsx` by regex. Under `K-D52-S016`, `speaking-stats.tsx` routes history rows via `resolveSpeakingHistoryAction` (`frontend/lib/speaking-stats.mjs`) so verified 3-part `test_full` chains link to `/speaking/full-test/result?session_id=<p1Id>`, legacy/incomplete `test_full` and single-part rows link to `/result?id=<id>`, and sealed 4-skill mock rows gate behind `Chờ công bố` -> `/tests/mock/result?sitting=...`. Per `TESTPOLICY-0057`, the `.tsx` href source regex was retired (retaining only the negative `/pages/result.html` guard) and replaced by pure unit + React DOM execution tests:

| Removed assertion | Replacement (executes `resolveSpeakingHistoryAction` & renders `SpeakingStats`) |
|---|---|
| `speaking-session-result-native-route.test.mjs`: `assert.match(STATS, /href="\/result\?id=\$\{encodeURIComponent\(s\.id\)\}"/)` | `frontend/tests/speaking-stats.test.mjs` (`buildFullTestP1Map`, `resolveSpeakingHistoryAction`), `frontend/tests/speaking-session-result-native-route.test.mjs` (direct `resolveSpeakingHistoryAction` assertions), and `frontend/tests/react/speaking-history-and-failed-row.test.tsx` (renders `<SpeakingShell /><SpeakingStats />` and verifies `#history-tbody` rendered anchor `href` values for `practice`, complete 3-part `test_full`, legacy/partial `test_full`, and sealed mock rows) |

## Listening analytics mode-level label behavioral replacement — 2026-12-07 (K-D52-S070 / PR #3007)

`frontend/tests/listening-analytics-next-behavior.test.mjs` previously matched two source-text strings (`Dạng cần luyện thêm` and `Không cộng vào điểm trung bình hoặc dạng yếu nhất`) inside `listening-analytics-behavior.tsx` by regex. Under `K-D52-S070`, those labels were aligned with the mode-level breakdown (`Loại bài cần luyện thêm`, `Theo loại bài`, `Không cộng vào điểm trung bình hoặc loại bài yếu nhất`). Per `TESTPOLICY-0057`, the two stale `.tsx` source regexes were removed and replaced by executable React rendering assertions in `frontend/tests/react/listening-w5b-behavior.test.tsx`:

| Removed assertion | Replacement (renders `ListeningAnalyticsBehavior`) |
|---|---|
| `listening-analytics-next-behavior.test.mjs`: `assert.match(BEHAVIOR, /Dạng cần luyện thêm/)` | `listening-w5b-behavior.test.tsx` renders `ListeningAnalyticsBehavior` with `weakest_mode: 'drill'` and asserts `'Loại bài cần luyện thêm'`, weakest-mode explanation `'Đây là loại bài có điểm trung bình thấp nhất...'`, `'Theo loại bài'` table heading + `'Loại bài'` column header, and absence of `'Dạng cần luyện thêm'` / `'Theo dạng bài'` / `'đúng điểm yếu'` |
| `listening-analytics-next-behavior.test.mjs`: `assert.match(BEHAVIOR, /Không cộng vào điểm trung bình hoặc dạng yếu nhất/)` | `listening-w5b-behavior.test.tsx` renders `ListeningAnalyticsBehavior` and asserts visible `'Không cộng vào điểm trung bình hoặc loại bài yếu nhất'` caption inside the report-only panel |

## Quick Check naming alignment behavioral updates — 2026-12-07 (K-D52-S073 / D-052)

`K-D52-S073` aligns learner-facing Quick Check naming across `/vocabulary/hub` and `/quiz` (`Quick Check`, replacing hyphenated `Quick-Check`, English `Mastery`, and `"Luyện tập"` back-button text in `quizAreaModel` / `QuizRoom` plus `"hiện có"` internal headings on `/vocabulary/hub`). Two existing test assertions were updated to match the intentional copy change without relaxing behavioral coverage (`TESTPOLICY-0057`), and new Vitest RTL assertions in `frontend/tests/react/vocab-quick-check-labels-s073.test.tsx` verify rendered output across `VocabularyHubBehavior`, `QuizPlayer` (gate/play/summary), and `QuizRoom`:

| Test file | Updated expectation | Covered behavior |
|---|---|---|
| `frontend/tests/metadata-title-matches-legacy.test.mjs` | Added `'/pages/quiz.html': 'Quick Check'` to `TITLE_EQUALITY_EXCEPTIONS` (`archived pages/quiz.html` stays immutable) | Ensures `frontend/app/(authed-quiz-player)/quiz/page.tsx` exports `metadata.title === 'Quick Check'` instead of silent drift |
| `frontend/tests/react/quiz-room.test.tsx` | Updated summary area-back link assertion from `'Về Luyện tập'` to `'Về Quick Check'` | Preserves exact `href="/vocabulary/practice"` and `return_to` `"Về bài giảng"` precedence assertions for `QuizRoom` |

## Quiz progress unfiltered mixed route alignment — 2026-12-07 (K-D52-S075 / PR #3008 R2)

`K-D52-S075` R2 aligns unfiltered/mixed `/quiz/progress` navigation (`COPY_BY_AREA.mixed` and `quizProgressChromeTab`) with `frontend/lib/route-registry.mjs:148` (`parent: '/grammar/exercises'`) instead of defaulting unfiltered or mixed (`grammar` + `course`) histories to `/vocabulary/practice` and `active="vocabulary"`. One existing assertion in `frontend/tests/react/quiz-progress-actions.test.tsx:165` (which tests mixed `course` + `grammar` + `vocab` mistakes with no `skill_area` param) was updated to match (`TESTPOLICY-0057`):

| Test file | Updated expectation | Covered behavior |
|---|---|---|
| `frontend/tests/react/quiz-progress-actions.test.tsx` | Updated line 165 secondary CTA expectation from `'/vocabulary/practice'` to `'/grammar/exercises'` (`COPY_BY_AREA.mixed.practiceHref`) | Preserves primary retry button (`/quiz?bank=vocab-bank-2`), secondary `'Chọn bài luyện'` fallback, and Course/paused isolation |
| `frontend/tests/quiz-progress-copy.test.mjs` & `quiz-progress-skill-area-s075.test.tsx` | Updated `quizProgressChromeTab('')` from `'vocabulary'` to `'grammar'` and added mixed (`grammar` + `course`), empty-payload, repeated `skill_area`, uppercase normalization, and `Suspense` fallback assertions | Verifies `mixed` routing to `/grammar/exercises`, `<aver-chrome active="grammar">`, and normalized `/api/quiz/progress?skill_area=grammar` requests |
| `frontend/tests/vocab-practice-next-behavior.test.mjs` | Retired `.tsx` regex `/\/vocabulary\/practice/` on `quiz-progress-behavior.tsx` in favor of `quizProgressCopy('vocab')` (`backHref` / `practiceHref` = `'/vocabulary/practice'`) while retaining the `/pages/vocab-practice.html` guard | Preserves canonical `/vocabulary/practice` back/CTA navigation for `skill_area=vocab` alongside rendered DOM assertions in `quiz-progress-skill-area-s075.test.tsx` |

## Admin student search picker behavioral replacement — 2026-12-08 (K-D52-S056 / PR #3013)

`frontend/tests/sprint-18-1-ia.test.mjs` previously matched two `.tsx` source regexes in `admin-class-detail.tsx`: `<Field label="Học viên"[^>]*><select autoFocus value=\{selectedStudent\}/` and `window.api.get<unknown>('/admin/students?limit=200')`. Under `K-D52-S056`, the `"Thêm học viên vào lớp"` dialog adds a debounced `"Tìm theo tên hoặc mã"` search `<input autoFocus>` above `<Field label="Học viên">` and routes both initial and filtered lookups through `adminStudentsSearchPath(searchTerm)` (`frontend/lib/admin-student-search.mjs`). Per `TESTPOLICY-0057`, those two stale `.tsx` source regexes were retired (keeping `normalizeStudentOptions(value)` and `<Field label="Học viên"` coverage in `sprint-17-5-reassignment.test.mjs`) and replaced by executable pure + React DOM tests:

| Removed assertion | Replacement (executes `adminStudentsSearchPath` & renders `AdminClassDetail` / `AdminWritingNew`) |
|---|---|
| `sprint-18-1-ia.test.mjs`: `assert.match(COHORTS_JS, /<Field label="Học viên"[^>]*><select autoFocus value=\{selectedStudent\}/)` and `assert.match(COHORTS_JS, /window\.api\.get<unknown>\('\/admin\/students\?limit=200'\)/)` | `frontend/tests/admin-student-search.test.mjs` (`adminStudentsSearchPath`, `mergeSelectedStudentOption`) and `frontend/tests/react/admin-student-search-s056.test.tsx` (renders `<AdminClassDetail />` & `<AdminWritingNew />`, asserts initial `GET /admin/students?limit=200`, dialog focus + search input preceding `<select>` `"Học viên"` bound to `selectedStudent`, disabled submit until selected, 250ms debounce + stale/A-before-B cancellation, `Enter` submit prevention, and strict-mode `getAllByLabelText(/Học viên/i)` uniqueness) |

## Reading test/mini-test dynamic metadata & filter cleanup — 2026-12-07 (K-D52-S072)

Under `K-D52-S072`, `/reading/test` and `/reading/mini-test` stopped hardcoding `"3 đoạn / 40 câu / 60 phút"` in `ReadingTestShell` / `ReadingTestBehavior` defaults (`positiveInteger(..., 3/40/60)`, `"Chọn đề và bắt đầu 60 phút"`) and removed the hardcoded disabled `<option value="general_training" disabled>General Training (sắp ra mắt)</option>` from `#filter-module` on both pages. Per `TESTPOLICY-0057`, the broken `.tsx` source regex assertions in `reading-test-next-behavior.test.mjs` and `reading-mini-test-next-behavior.test.mjs` were retired and replaced by unit tests in `frontend/tests/reading-test-meta.test.mjs` and rendered React DOM tests in `frontend/tests/react/reading-test-meta-s072.test.tsx`.

| Retired source check | Replacement (executes `reading-test-meta.mjs` & renders `/reading/test` + `/reading/mini-test`) |
|---|---|
| `reading-test-next-behavior.test.mjs` (`positiveInteger(raw?.passage_count, 3)`, `total_questions, 40`, `time_limit_minutes, 60`, `value="general_training" disabled`), `reading-mini-test-next-behavior.test.mjs` (`positiveInteger` / `durationCounts = new Map` / `value="general_training" disabled`) | `frontend/tests/reading-test-meta.test.mjs` (`positiveReadingInt`, `summarizeReadingMeta`) + `frontend/tests/react/reading-test-meta-s072.test.tsx` asserting dynamic `#rv-structure-count` & `#rv-duration-count` across loading (`—`), mixed test metadata (`2–3 đoạn · 26–40 câu`, `40–60 phút`, missing `—` fallback), uniform 60-minute sets, mini-test duration ranges (`15–25 phút`), and `#filter-module` options (`['', 'academic']`, no disabled General Training option) |

## Learner Vietnamese label cleanup (`Grammar Check-up`, `Assigned Grammar Lesson`, `Vocab Curated`) — 2026-12-07 (K-D52-S076)

Under `K-D52-S076`, internal identifiers and snake_case/English labels (`priority.attribute_id`, `routeId`, `lesson.lesson_id`, `MASTER30 · {lesson}`, `{question.id} · {question.format_code}`, `"Reference Wiki"`, `"Vocab Curated"`, `"learning unit"`, `task.dimension`, and `result.mastery.state`) were replaced by shared Vietnamese labels in `frontend/lib/learning-labels.mjs`. Per `TESTPOLICY-0057`, the `"Reference Wiki"` and `"Vocab Curated vừa tạm đóng"` source checks in `vocab-curated-next-behavior.test.mjs` were retired and replaced by pure helper assertions (`frontend/tests/learning-labels.test.mjs`) and rendered React component tests (`frontend/tests/react/learning-labels-s076.test.tsx`).

| Retired source check | Replacement (executes `learning-labels.mjs` & renders Grammar/Vocab routes) |
|---|---|
| `vocab-curated-next-behavior.test.mjs`: `assert.match(HOME_PAGE, /Reference Wiki/)` & `assert.match(LESSON, /Vocab Curated vừa tạm đóng/)` | `frontend/tests/learning-labels.test.mjs` (`vocabDimensionLabel`, `vocabDimensionReviewReason`, `vocabMasteryStateLabel`, `grammarLessonLabel`, `grammarLessonSourcesText`, `grammarQuestionFormatLabel`) + `frontend/tests/react/learning-labels-s076.test.tsx` asserting Vietnamese `"Từ điển từ vựng"` / `"← Kho từ vựng"` links, `"Bài 4 · Articles"`, absence of `M03`/`M09`/`route-m03-1`/`MASTER30 ·`/`M30-B04`/`B04-A1-01`/`usage_control`/`transfer_ready`/`Vocab Curated`/`learning unit`, and rendered Vietnamese labels + locked/error/503 states across `GrammarCheckup`, `ReviewRoute`, `AssignedGrammarLesson`, `VocabCuratedPage`, `VocabCuratedHome`, and `VocabUnitLesson` |

## Vocabulary fill-in return links behavioral replacement — 2026-12-07 (K-D52-S090)

`frontend/tests/d1-exercise-next-behavior.test.mjs` previously matched `href="/exercises"` and `>Về trang bài luyện</a>` in `d1-exercise-player.tsx` (`attemptRateLimited`, `rate_limited`, and `summary` exit links). Under `K-D52-S090`, all four `/vocabulary/fill-in` exit links target `/vocabulary/hub?view=review` directly (`"Về Từ vựng"` / `"Rời phiên"`), skipping the `/exercises` redirect hop. Per `TESTPOLICY-0057`, the `.tsx` source regexes were retired and replaced by executable React DOM tests in `frontend/tests/react/d1-fill-in-back-links-s090.test.tsx`:

| Retired assertion | Replacement (renders `D1ExercisePlayer`) |
|---|---|
| `d1-exercise-next-behavior.test.mjs`: `attemptRateLimited` `href="/exercises"`, `rate_limited` `>Về trang bài luyện<`, and `3x >Về trang bài luyện</a>` regexes | `frontend/tests/react/d1-fill-in-back-links-s090.test.tsx` renders `<D1ExercisePlayer />` across `disabled` (`d1_enabled: false`), `rate_limited` (`429` start), active `attemptRateLimited` (`429` attempt), and `summary` (`complete` `200`), verifying `"Về Từ vựng"` / `"Rời phiên"` links go directly to `"/vocabulary/hub?view=review"` without `"/exercises"` or `"Về trang bài luyện"` |

## Admin Writing hub card deduplication & queue naming behavioral replacement — 2026-12-07 (K-D52-S101)

`frontend/tests/admin-writing-next-behavior.test.mjs` previously asserted `10` cards in `admin/writing/page.tsx` including the duplicate `"Workspace chấm bài"` card pointing to `/admin/writing/queue` and `CHROME` regexes for the Writing `"Hàng chờ giáo viên"` sidebar item, while `frontend/tests/admin-writing-instructor-queue-next-behavior.test.mjs` matched `"Hàng đợi Instructor"` in the hub card and the `CHROME` sidebar regex in `aver-admin-chrome.js`. Under `K-D52-S101`, the duplicate `"Workspace chấm bài"` card was removed (leaving `9` unique destination cards) and `"Hàng đợi Instructor"` was renamed `"Hàng chờ giáo viên"` in both `admin/writing/page.tsx` and `aver-admin-chrome.js`. Per `TESTPOLICY-0057`, the `.tsx` count/duplicate-card regexes and the two `CHROME` source-text assertions were retired and replaced by executable React/DOM assertions in `frontend/tests/react/admin-writing-hub-s101.test.tsx` and `frontend/tests/react/admin-chrome-navigation.test.tsx`:

| Retired assertion | Replacement (renders `AdminWritingPage` & `<aver-admin-chrome>`) |
|---|---|
| `admin-writing-next-behavior.test.mjs`: `10` `href:` / `status: 'Quản lý'` regex counts and `Workspace chấm bài` regex; `admin-writing-instructor-queue-next-behavior.test.mjs`: `Hàng đợi Instructor` hub regex | `frontend/tests/react/admin-writing-hub-s101.test.tsx` renders `<AdminWritingPage />` and asserts 9 unique `a.wth-card[href]` cards, a single `/admin/writing/queue` card (`"Hàng chờ chấm"`), `"Hàng chờ giáo viên"` -> `/admin/writing/instructor-queue`, and zero `"Workspace chấm bài"` / `"Hàng đợi Instructor"` |
| `admin-writing-next-behavior.test.mjs` & `admin-writing-instructor-queue-next-behavior.test.mjs`: `CHROME` regexes (`slug: 'instructor-queue'`, `label: 'Hàng chờ giáo viên'`, `href: '/admin/writing/instructor-queue'`) | `frontend/tests/react/admin-chrome-navigation.test.tsx` mounts `<aver-admin-chrome section="writing">` (and `subsection="instructor-queue"`) and asserts the rendered `a[data-section="writing"][data-subsection="instructor-queue"]` link label/`aria-label` (`"Hàng chờ giáo viên"`), `href="/admin/writing/instructor-queue"`, and a single active `a[aria-current="page"]` item |

## Listening resumable-attempt card & submitted-attempt counts behavioral replacement — 2026-12-09 (LIS-RESUME-CARD-1 / D-070 / PR #3062)

`frontend/tests/listening-tests-next-behavior.test.mjs` and `frontend/tests/listening-mini-test-next-behavior.test.mjs` previously matched `assert.match(BEHAVIOR, /test\.attemptCount > 0/)` inside `listening-tests-behavior.tsx` and `listening-mini-test-behavior.tsx`. Under `LIS-RESUME-CARD-1` (`D-070`), unfinished/abandoned attempts no longer turn cards into `"Đã làm"` or inflate completed-attempt counts (`test.submittedAttemptCount` drives `attempted`, while `test.hasResumableAttempt` surfaces `"Đang làm dở"` / `"Có bài làm dở, chưa nộp"` / `"Làm tiếp →"` via `listeningResumeCardCopy`). Per `TESTPOLICY-0057`, the broken `test.attemptCount > 0` source-reading assertions (temporarily rewritten to duplicate `test.submittedAttemptCount > 0`) are retired rather than kept duplicated and replaced by pure + rendered React DOM tests in `frontend/tests/react/listening-resume-card-d070.test.tsx`:

| Retired source check | Replacement (executes `listeningResumeCardCopy` & renders Listening list pages) |
|---|---|
| `listening-mini-test-next-behavior.test.mjs`: `assert.match(BEHAVIOR, /test\.attemptCount > 0/)` | `frontend/tests/react/listening-resume-card-d070.test.tsx` tests `listeningResumeCardCopy` and renders `<ListeningMiniTestBehavior />` (`user_attempt_count: 3, user_submitted_attempt_count: 0, user_has_resumable_attempt: true` vs `user_attempt_count: 4, user_submitted_attempt_count: 2`), verifying `"Đang làm dở"`, `"Có bài làm dở, chưa nộp"`, `data-status="new"` / `"done"`, `"Đã làm: 2 lần"` (excluding `3`/`4` unsubmitted attempts), and `"Làm tiếp →"` / `"Làm lại"` actions |
| `listening-tests-next-behavior.test.mjs`: `assert.match(BEHAVIOR, /test\.attemptCount > 0/)` | `frontend/tests/react/listening-resume-card-d070.test.tsx` renders `<ListeningTestsBehavior />` (`user_attempt_count: 2, user_submitted_attempt_count: 0, user_has_resumable_attempt: true` vs `user_attempt_count: 5, user_submitted_attempt_count: 2`) alongside `<ListeningSkillsBehavior />`, verifying `"Đang làm dở"`, `data-status`, `"2 lượt làm"` (excluding `2`/`5` unsubmitted attempts), `"Đã luyện"` filter isolation, and `"Làm tiếp →"` / `"Làm lại"` destinations |

## Public-content LibraryFrame migration behavioral replacements — 2026-12-09 (K-D52-S062 / PR #3068)

Under `K-D52-S062`, the `(public-content)` layout (`/grammar`, `/grammar/*`, `/vocabulary`) moved from legacy `<aver-chrome>` + legacy CSS (`tokens.css` / `components.css` / `vocab-wiki.css` / `tailwind.build.css`) onto `LibraryFrame` (`PublicShell` for guests, `LearnerShell` for signed-in visitors) plus `av2`-native `<PublicRedirectNotice />` (`RedirectNotice` parity for `?notice=` redirects). Per `TESTPOLICY-0057`, broken `<aver-chrome>` / legacy-CSS source-reading assertions across the five modified Node test suites were retired (retaining only negative `<aver-chrome>` / duplicate-stylesheet guards) rather than rewritten as new `.tsx` JSX string checks, and rendered shell/notice/404/loading invariants are enforced by executable React DOM tests in `frontend/tests/react/public-content-library-frame-s062.test.tsx`:

| Retired source check | Replacement (renders `PublicContentLayout` & public-content routes) |
|---|---|
| `phase3-grammar-home.test.mjs`: `<aver-chrome active="grammar"` & `aver-chrome.js` CORS `<Script` check; `shared-runtime-client-navigation.test.mjs`: `(public-content)/layout.tsx` `<Script type="module" src="/js/components/aver-chrome.js"` check | `frontend/tests/react/public-content-library-frame-s062.test.tsx` mounts `<PublicContentLayout>` and asserts `0` `<aver-chrome>` elements, `PublicShell` (`Khu công khai` nav + `Đăng nhập`) for guests, `LearnerShell` (`Mục chính` nav + account menu) for signed-in learners, single `<main>` across SSR & CSR, and `<PublicRedirectNotice />` across missing-slug `/grammar/compare` -> `/grammar?notice=lien-ket-thieu` and `/grammar/exercises?notice=lien-ket-thieu` |
| `vocabulary-next-behavior.test.mjs`: `LAYOUT.indexOf('/css/vocab-wiki.css') < LAYOUT.indexOf('/css/tailwind.build.css')` | `frontend/tests/react/public-content-library-frame-s062.test.tsx` renders `<PublicContentLayout><VocabularyPage ... /></PublicContentLayout>` & `<ArticleShell />` verifying `LibraryFrame` ownership (`0` `<aver-chrome>`, `1` `<main>`, active `Thư viện` nav) while `vocabulary-next-behavior.test.mjs` enforces absence of `/css/tailwind.build.css`, `/css/vocab-wiki.css`, and `<aver-chrome` |
| `grammar-article-loading-next-behavior.test.mjs`: `LOADING` `<aver-chrome active="grammar"` check; `grammar-article-not-found.test.mjs`: `not-found.tsx` re-export regex + `tokens.css` check in `layout.tsx` | `frontend/tests/react/public-content-library-frame-s062.test.tsx` renders `<PublicContentLayout><ArticleLoading /></PublicContentLayout>` (`Đang tải bài Grammar`, `1` `<main>`, `0` `<aver-chrome>`) and `<PublicContentLayout><GrammarNotFound /></PublicContentLayout>` (`1` `<main>`, `#not-found-title`), while `grammar-article-not-found.test.mjs` keeps duplicate-stylesheet isolation guards |

## Vocabulary hub and practice link deduplication — 2026-12-08 (K-D52-S092)

Under `K-D52-S092`, four same-destination duplicate links across `/vocabulary/hub` and `/vocabulary/practice` were removed: `SetTile`'s secondary `"Mở bộ từ →"` button in `frontend/components/vocabulary-workspace.tsx` (retaining the set title `<Link>`), the recent-session `"Mở phiên"` button and the `view=lookup` `"Chọn chủ đề luyện"` card in `frontend/app/(authed-vocabulary-hub)/vocabulary/hub/vocabulary-hub-behavior.tsx` (retaining the session title `<Link>` and `view=review`'s `"Quick Check theo chủ đề"`), and the bottom `.vp-progress-link` in `frontend/app/(authed-vocab-practice)/vocabulary/practice/vocab-practice-behavior.tsx` (retaining `.vp-hero__link` in `page.tsx`). Per `TESTPOLICY-0057` / `ADR-005`, the two stale `.tsx` source regexes against `vocab-practice-behavior.tsx` and the removed `view=lookup` duplicate card assertion were retired/updated in favor of React DOM verification in `frontend/tests/react/vocab-workspace-dedup-s092.test.tsx`:

| Retired / updated assertion | Replacement (renders `<VocabularyHubBehavior />` and `<VocabPracticePage />`) |
|---|---|
| `vocab-practice-next-behavior.test.mjs`: `assert.match(BEHAVIOR, /href="\/quiz\/progress\?skill_area=vocab"/)` & `quiz-progress-next-behavior.test.mjs`: `assert.match(practice, /href="\/quiz\/progress\?skill_area=vocab"/)` on `vocab-practice-behavior.tsx` | Retains negative `/pages/quiz-progress.html` source guards on both `page.tsx` and `vocab-practice-behavior.tsx`; `frontend/tests/react/vocab-workspace-dedup-s092.test.tsx` renders `<VocabPracticePage />` and asserts exactly one `a[href="/quiz/progress?skill_area=vocab"]` (`"Xem toàn bộ tiến độ →"`) and absence of the removed `"Xem câu cần ôn và lịch sử luyện tập"` link (keeping `.vp-progress-link` CSS for legacy compatibility) |
| `frontend/tests/react/vocab-quick-check-labels-s073.test.tsx`: `view=lookup` assertion expecting the removed duplicate `"Quick Check"` / `"Luyện tập theo chủ đề"` tile | Updated `view=lookup` branch to assert `<TopicLibrary />` `Quick Check` link + absence of `"Chọn chủ đề luyện"`, while `vocab-workspace-dedup-s092.test.tsx` verifies single `a[href="/vocabulary/sets/..."]` on `view=sets`, single `a[href="/vocabulary/study/..."]` + `"Quick Check theo chủ đề"` on `view=review`, and `0` `/vocabulary/practice` links on `view=lookup` |

## Speaking dead DOM hook cleanup behavioral replacement — 2026-12-08 (K-D52-S089)

Under `K-D52-S089`, `frontend/app/(authed-speaking)/speaking/speaking-behavior.tsx` removes dead DOM hooks whose target elements do not exist in `SpeakingShell` (`#mtab-*` button lookups in `applyPermissions`, `#exercises-link-container` in `applyExercisesFlag`, `#flashcards-link-container` / `#flashcards-tab-sub` / `refreshFlashcardsBadge` / `setFlashcardsBadgeCount` in `applyFlashcardsFlag`, and the unused `api` parameter on `renderUser`). Archived `public/pages/speaking.html` remains untouched (`speaking-ia-cleanup.test.mjs` still pins legacy markup). Per `TESTPOLICY-0057` / `ADR-005`, the dead-hook exemptions and retired copy strings in `speaking-behavior-hooks.test.mjs` and `speaking-copy.test.mjs` were retired and replaced by rendered React DOM execution tests in `frontend/tests/react/speaking-dead-dom-s089.test.tsx`:

| Retired / updated source check | Replacement (renders `SpeakingShell` + `SpeakingBehavior`) |
|---|---|
| `frontend/tests/speaking-copy.test.mjs`: removed the 4 retired dead-DOM strings from `SHARED_STRINGS` (`'Tài khoản không có quyền truy cập'`, `'thẻ đến hạn'`, `'Ôn từ vựng theo lịch tự động'`, `'Bài tập từ vựng ngắn'`) | `frontend/tests/react/speaking-dead-dom-s089.test.tsx` renders `<SpeakingShell /><SpeakingBehavior />` with `permissions: ['practice_single']`, `d1_enabled: true`, `d3_enabled: true`, and `flashcard_enabled: true`, asserting zero dead containers/copy (`[id^="mtab-"]`, `#exercises-link-container`, `#flashcards-link-container`, `#flashcards-tab-sub`, `'Bài tập từ vựng ngắn'`, `'Ôn từ vựng theo lịch tự động'`), zero `/api/flashcards/due/count` requests, and live permission gating (`.mode-card[data-mode="practice"]` unlocked; `partbpart`/`fulltest` cards disabled with `.perm-locked-banner` inside `#tab-partbpart` and `#tab-fulltest`) |
| `frontend/tests/speaking-behavior-hooks.test.mjs`: removed `'exercises-link-container'` & `'flashcards-link-container'` from `NO_OP_IN_BOTH`, `'flashcards-tab-sub'` from `CREATED_AT_RUNTIME`, and `'mtab-'` from `DYNAMIC_PREFIXES` | Same `speaking-behavior-hooks.test.mjs` invariants now strictly reject any reintroduction of `$('exercises-link-container')` or `$('flashcards-link-container')` in `speaking-behavior.tsx`, paired with DOM verification in `speaking-dead-dom-s089.test.tsx` |

## Primary chrome "Thi thử" (`mock`) active-tab behavioral replacement — 2026-12-08 (K-D52-S008 / PR #3078)

Under `K-D52-S008`, `frontend/public/js/components/aver-chrome.js` adds `'mock'` to `VALID_ACTIVE` and `<a href="/tests" data-tab="mock">Thi thử</a>` (with `white-space: nowrap` on `.nav-links a, .nav-links span`) so `/tests` (`<aver-chrome active="mock" />`) lights the `"Thi thử"` tab on both desktop and mobile menus. Per `TESTPOLICY-0057`, the two affected source-reading tests in `frontend/tests/chrome-unification-canonical.test.mjs` (`VALID_ACTIVE` enum regex and `data-tab="..."` regex, previously broken by adding `'mock'`) were retired (while keeping all unaffected source guards intact) and replaced by Shadow DOM rendered assertions in `frontend/tests/react/chrome-active-tab.test.tsx`, alongside 9-link count parity in the runtime/layout checks:

| Retired source check / updated expectation | Replacement (renders `<aver-chrome>` Shadow DOM & `<FullTestPage />`) |
|---|---|
| `frontend/tests/chrome-unification-canonical.test.mjs`: retired `VALID_ACTIVE enum lists every primary learner destination` and `shadow tree contains all 7 skill links with data-tab attrs` (`data-tab="..."` regex) | `frontend/tests/react/chrome-active-tab.test.tsx` mounts `<aver-chrome>` Shadow DOM across all 9 canonical tabs (`home`, `writing`, `class`, `speaking`, `listening`, `grammar`, `vocabulary`, `reading`, `mock`), asserting exact `data-tab`, `href`, and label for all 9 links, single `.active` + `aria-current="page"` per tab, `0` active/current tabs for unknown `active`, and `<FullTestPage />` (`/tests`) lighting `'mock'` (`"Thi thử"` -> `/tests`); unaffected `aver-chrome.js` source guards remain intact |
| `frontend/tests/react/chrome-early-render.test.tsx`, `frontend/tests/staging-e2e/mobile-navigation.spec.js`, `frontend/tooling/verify-chrome-early-render-flow.mjs`, `verify-chrome-nav-width-flow.mjs` | Updated primary link count expectations from `8` to `9` (preserving immediate pre-runtime rendering, single-row layout at `1025–1280px`, and `>=44px` mobile disclosure targets across all 9 links) |

## Speaking empty-state CTA labels & Part 1 modal distinction behavioral replacement — 2026-12-09 (K-D52-S066 / PR #3082)

Under `K-D52-S066`, the two generic Speaking empty-state CTAs in `frontend/app/(authed-speaking)/speaking/page-shell.tsx` and `speaking-behavior.tsx` were given distinct action-accurate labels and semantic IDs: `#dashboard-empty`'s `#dash-empty-start` (`"Luyện tập ngay →"` -> `"Mở chế độ Luyện tập →"`) switches to `#tab-practice` without opening `#topic-modal`, while `#history-empty`'s `#history-empty-start` (renamed from `#grammar-cta-start`, `"Bắt đầu ngay →"` -> `"Chọn chủ đề Part 1 →"`) opens `#topic-modal` for Part 1 topic selection without activating `#tab-practice`. Per `TESTPOLICY-0057`, the two legacy-text parity checks in `frontend/tests/speaking-shell-fidelity.test.mjs` (`RETIRED_TO_REACT_TESTS`) were retired rather than rewritten as `.tsx` source regexes and replaced by rendered React DOM tests in `frontend/tests/react/speaking-start-buttons-s066.test.tsx`:

| Retired check (`speaking-shell-fidelity.test.mjs`) | Replacement (renders `<SpeakingShell /><SpeakingBehavior />`) |
|---|---|
| `RETIRED_TO_REACT_TESTS`: legacy-to-shell parity check for `'Luyện tập ngay →'` (`#dash-empty-start`) | `frontend/tests/react/speaking-start-buttons-s066.test.tsx` renders `<SpeakingShell /><SpeakingBehavior />`, verifies button `#dash-empty-start` (`"Mở chế độ Luyện tập →"`) inside `#dashboard-empty`, and asserts clicking it activates `#tab-practice` (`classList.contains('active')`) while keeping `#topic-modal` hidden (`hidden === true`) |
| `RETIRED_TO_REACT_TESTS`: legacy-to-shell parity check for `'Bắt đầu ngay →'` (formerly `#grammar-cta-start`, now `#history-empty-start`) | `frontend/tests/react/speaking-start-buttons-s066.test.tsx` verifies `#grammar-cta-start` is absent, button `#history-empty-start` (`"Chọn chủ đề Part 1 →"`) sits inside `#history-empty`, and clicking it opens `#topic-modal` (`.open`, `hidden === false`, `#modal-subtitle` containing `'Part 1'`) without activating `#tab-practice` |

## Listening landing library shortcuts & dictation filter behavioral replacement — 2026-12-08 (K-D52-S095 / D-052)

`frontend/tests/listening-landing-next-behavior.test.mjs` previously matched `assert.doesNotMatch(BEHAVIOR, /href=["']\/listening\/practice["']/)` in `listening-landing-behavior.tsx` while exam shelves stayed inside `programme-library.tsx`. Under `K-D52-S095`, `#section-library` on `/listening` exposes `Kho bài nghe` (`/listening/browse`), `Luyện nhanh` (`/listening/practice`), and `Chép chính tả` (`/listening/browse?mode=dictation` — avoiding the bare `/listening/dictation` dead end without `?content_id=`) alongside clearer `/listening/ielts` vs `/listening/browse` copy. Per `TESTPOLICY-0057`, the retired `/listening/practice` exclusion on `listening-landing-behavior.tsx` is removed (keeping all unaffected exam-shelf, `programme-library.tsx`, `/listening/browse`, `/listening/analytics`, and bare content-mode guards intact) and replaced by rendered React DOM assertions in `frontend/tests/react/listening-landing-library-cards-s095.test.tsx`:

| Retired assertion | Replacement (renders `ListeningLandingBehavior` & `ListeningBrowseBehavior`) |
|---|---|
| `listening-landing-next-behavior.test.mjs`: `assert.doesNotMatch(BEHAVIOR, /href=["']\/listening\/practice["']/)` | `frontend/tests/react/listening-landing-library-cards-s095.test.tsx` renders `<ListeningLandingBehavior />` and `<ListeningBrowseBehavior />`, verifying `#section-library` renders `Kho bài nghe` (`/listening/browse`), `Luyện nhanh` (`/listening/practice`), and `Chép chính tả` (`/listening/browse?mode=dictation`) when `playable_content > 0` / `exercise_modes.dictation > 0` (and hides them when `0`), distinct from `/listening/ielts`, plus SSR hydration parity and `<select>` reset on `/listening/browse?mode=dictation` |

## Listening & Reading label/title alignment — 2026-12-08 (K-D52-S071 / D-052)

`K-D52-S071` unifies `"kĩ năng"` to `"kỹ năng"` across Listening (`programme-library.tsx`, `listening/skills/*`, `listening/review/listening-review-workspace.tsx`, `lib/listening-review-model.mjs`) and aligns Reading Skill/Full Test titles and `ReadingDetail` back links with the canonical Vietnamese library names (`Luyện theo dạng`, `Đề đầy đủ`). Per `TESTPOLICY-0057`, existing test expectations were updated cleanly without mutating archived HTML fixtures, and new behavioral assertions in `frontend/tests/react/reading-listening-labels-s071.test.tsx` verify rendered DOM output and exported Next route metadata:

| Test file | Updated expectation | Covered behavior |
|---|---|---|
| `frontend/tests/metadata-title-matches-legacy.test.mjs` | Added `'/pages/listening-skills.html': 'Listening — Luyện kỹ năng — Aver Learning'`, `'/pages/reading-skill.html': 'Luyện theo dạng — Aver Learning'`, and `'/pages/reading-test.html': 'Đề đầy đủ — Aver Learning'` to `TITLE_EQUALITY_EXCEPTIONS` | Pins intentional `D-052` `metadata.title` updates on the Next pages while keeping archived HTML predecessors immutable |
| `frontend/tests/react/listening-library-loading-navigation.test.tsx`, `listening-review-next-steps.test.tsx`, `reading-detail-return-href.test.tsx`, `reading-practice-support.test.tsx`, `reading-detail-next-retry-s046.test.tsx` | Updated rendered text assertions from `'Luyện kĩ năng'` / `'Kĩ năng cần luyện'` / `'Skill Practice'` to `'Luyện kỹ năng'` / `'Kỹ năng cần luyện'` / `'Luyện theo dạng'` | Preserves exact route navigation (`href="/listening/skills"`, `href="/reading/skill?..."`), skill-chip filtering, and retry recovery coverage alongside `reading-listening-labels-s071.test.tsx` |

## Admin Listening missing-parameter redirect notice behavioral replacement — 2026-12-08 (K-D52-S107)

Under `K-D52-S107`, all five `/admin/listening/{segments,gist,tf,mcq,audit-detail}/page.tsx` routes normalize missing/blank query parameters via `searchParamText` and redirect via `redirectNoticeHref('/admin/listening')` or `redirectNoticeHref('/admin/listening/audit')`, backed by `PARENT_LABELS` entries in `frontend/lib/redirect-notice-model.mjs`. Per `TESTPOLICY-0057` / `ADR-005`, the four stale `.tsx` source regexes matching the old bare `redirect('/admin/listening')` call were retired and replaced by executable server-route rendering tests in `frontend/tests/react/admin-listening-redirect-notice-s107.test.tsx` plus `PARENT_LABELS` assertions in `redirect-notice-model.test.mjs` and `admin-missing-param-redirect.test.mjs`:

| Retired source regex | Replacement (executes the five Server Component pages & checks `PARENT_LABELS`) |
|---|---|
| `admin-listening-segments-next-behavior.test.mjs`, `admin-listening-gist-next-behavior.test.mjs`, `admin-listening-true-false-next-behavior.test.mjs`, `admin-listening-mcq-next-behavior.test.mjs`: `assert.match(PAGE, /if \(!contentId\) redirect\('\/admin\/listening'\)/)` | `frontend/tests/react/admin-listening-redirect-notice-s107.test.tsx` renders all five pages (`segments`, `gist`, `tf`, `mcq`, `audit-detail`) with missing, whitespace-only, repeated-array, and valid query parameters, asserting exact `redirectNoticeHref` redirects (`/admin/listening?notice=lien-ket-thieu` and `/admin/listening/audit?notice=lien-ket-thieu`) and trimmed child prop pass-through; `redirect-notice-model.test.mjs` and `admin-missing-param-redirect.test.mjs` verify `PARENT_LABELS` for `'/admin/listening'` and `'/admin/listening/audit'` |

## Reading library mobile 2x2 switcher behavioral replacement — 2026-12-11 (RD-LIBNAV-390-1 / D-091)

Under `RD-LIBNAV-390-1`, `frontend/public/css/reading-vocab.css` switches `.rv-libnav` at `@media (max-width: 620px)` from horizontal snap scrolling (`overflow-x: auto`, `scroll-snap-type: x proximity`, `.rv-libnav__link { min-width: 132px }`) to a 2x2 grid (`grid-template-columns: repeat(2, minmax(0, 1fr))` with `.rv-libnav__link { min-width: 0 }`) so all four Reading library tabs remain visible on 390px screens without horizontal scroll. Per `TESTPOLICY-0057` / `ADR-005`, the two retired `.rv-libnav` CSS source-reading regexes in `frontend/tests/reading-libraries-redesign.test.mjs` were removed (keeping `.rv-filters select` touch targets and `prefers-reduced-motion` checks intact) and replaced by rendered React layout/switcher tests in `frontend/tests/react/reading-libnav-grid.test.tsx`:

| Retired source regex (`reading-libraries-redesign.test.mjs`) | Replacement (renders `<AuthedReadingLayout>` + all 4 Reading library shells) |
|---|---|
| `assert.match(CSS, /\.rv-libnav[\s\S]*overflow-x: auto/)` & `assert.match(CSS, /scroll-snap-type: x proximity/)` | `frontend/tests/react/reading-libnav-grid.test.tsx` renders `<AuthedReadingLayout>` around `<ReadingVocabShell>`, `<ReadingSkillShell>`, `<ReadingTestShell>`, and `<ReadingMiniTestShell>`, verifying `/css/reading-vocab.css` (`utilityLayer: false`, `bodyClass: 'av-page'`) is attached and `nav.rv-libnav[aria-label="Reading libraries"]` renders all four visible `.rv-libnav__link` entries (`Đọc theo từ vựng`, `Luyện theo dạng`, `Đề đầy đủ`, `Đề ngắn`) with exact `aria-current="page"` and sibling hrefs; 390px visual/overflow verification is covered by `D-021` staging QA. |

## Class review `class_item` URL propagation behavioral replacement — 2026-12-11 (CLASS-REVIEW-NEXT-1 / PR #3165)

Under `CLASS-REVIEW-NEXT-1`, `listeningReviewHref` and `readingReviewHref` propagate non-empty `classItem` via `?class_item=<id>` (keeping `'mock'`/`'mini'`/`'full'` when valid and falling back to `'my-class'` for invalid/absent `from`), and both `ListeningResultView` (`listening-test-session.tsx`) and `ReadingResultView` (`reading-exam-session.tsx`) pass `classItem` into the review link helper. Per `TESTPOLICY-0057`, the three call-signature source regexes (`listeningReviewHref(attempt.attempt_id, from)` in `listening-test-native-controller.test.mjs`, and `readingReviewHref(attemptId, { anonId, from, sittingId })` in `reading-exam-native-controller.test.mjs`) were retired and replaced by controller helper assertions plus rendered React DOM assertions in `frontend/tests/react/class-review-next-steps.test.tsx`:

| Retired source regex | Replacement (controller helper & rendered `ResultView` / review workspace DOM) |
|---|---|
| `listening-test-native-controller.test.mjs`: `assert.match(page, /listeningReviewHref\(attempt\.attempt_id, from\)/)` | `listening-test-native-controller.test.mjs` verifies `listeningReviewHref` `class_item` propagation and origin precedence (`mock`/`mini`/`full` preserved, invalid/absent `from` + `classItem` -> `my-class`); `listening-review-next-behavior.test.mjs` verifies `listeningReviewParams` `class_item` parsing; `frontend/tests/react/class-review-next-steps.test.tsx` renders `<ListeningResultView />` and `<ListeningReviewWorkspace />` verifying live `from=my-class&class_item=...` links, invalid-`from` fallback, and exclusion of the reviewed item without fake `class_assignment_item_id` |
| `reading-exam-native-controller.test.mjs`: both `assert.match(page, /readingReviewHref\(attemptId, \{ anonId, from, sittingId \}\)/)` assertions | `reading-exam-native-controller.test.mjs` verifies `readingReviewHref` `class_item` propagation and origin precedence; `reading-review-next-behavior.test.mjs` verifies `readingReviewParams` `class_item` parsing; `frontend/tests/react/class-review-next-steps.test.tsx` renders `<ReadingResultView />` and `<ReadingReviewWorkspace />` verifying `anon` + `from=mini` + `sitting` + `class_item`, invalid-`from` fallback to `my-class`, and exclusion of the reviewed item without fake `class_assignment_item_id` |

## PWA homescreen root `metadata.icons` behavioral replacement — 2026-12-11 (PWA-HOMESCREEN-1 / D-096 / PR #3173)

Under `PWA-HOMESCREEN-1` (`D-096`), `frontend/app/layout.tsx` expands `metadata.icons` from `{ icon: '/favicon.svg' }` to `{ icon: '/favicon.svg', apple: '/icons/apple-touch-icon-180-v1.png' }` alongside `manifest: '/manifest.webmanifest'`. Per `TESTPOLICY-0057`, the stale `app/layout.tsx` source-reading regex in `frontend/tests/brand-favicon.test.mjs` was retired (while preserving the `public/favicon.svg` byte-identity, SVG mark/brand-teal, and static `.html` icon assertions) and replaced by executable `metadata` and PNG asset assertions in `frontend/tests/react/pwa-manifest.test.tsx`:

| Retired source regex (`brand-favicon.test.mjs`) | Replacement (executes `metadata` from `app/layout.tsx` & `manifest()` from `app/manifest.ts`) |
|---|---|
| `assert.match(nextLayout, /icons\s*:\s*\{\s*icon\s*:\s*['"]\/favicon\.svg['"]\s*\}/)` | `frontend/tests/react/pwa-manifest.test.tsx` imports `metadata` from `@/app/layout` and asserts `metadata.icons` equals `{ icon: '/favicon.svg', apple: '/icons/apple-touch-icon-180-v1.png' }`, `metadata.manifest === '/manifest.webmanifest'`, and all referenced SVG/PNG files exist on disk with exact pixel dimensions (`180x180`, `192x192`, `512x512`). |

## Speaking Full Test microphone check replacement — 2026-12-13 (SPK-MIC-CHECK-1 / D-190)

Under `SPK-MIC-CHECK-1` (`D-190`), `frontend/app/(authed-speaking)/speaking/page-shell.tsx` replaces the static checklist bullet `'Kiểm tra microphone trước khi bắt đầu'` inside `ul.fulltest-checklist` (`SpeakingFullTestGate`) with the interactive `<MicCheck />` component (`frontend/components/learner/mic-check.tsx`). Per `TESTPOLICY-0057`, that retired static visible-text item is listed in `RETIRED_TO_REACT_TESTS` in `frontend/tests/speaking-shell-fidelity.test.mjs` and verified via rendered DOM assertions in `frontend/tests/react/mic-check.test.tsx`:

| Retired source check (`speaking-shell-fidelity.test.mjs:79`) | Replacement (renders `<SpeakingShell />` and `<MicCheck />` via React Testing Library) |
|---|---|
| `visibleText` parity for `'Kiểm tra microphone trước khi bắt đầu'` | `frontend/tests/react/mic-check.test.tsx` renders `<SpeakingShell />` (verifying `'🎙 Thử micro 5 giây'`, iPhone note, enabled `#ft-start`, and removal of the static checklist string) alongside interactive `MicCheck` controller, level-meter, playback, `release()`, `revokeObjectURL`, silent/unmeasured, and `permission_denied` tests |

## Listening library title & code-chip cleanup — 2026-12-11 (LIS-TITLE-CODE-1 / D-122)

Under `LIS-TITLE-CODE-1` (`D-122`), `/listening/tests` replaces the legacy `"Cambridge IELTS Full Tests — Aver Learning"` `<title>` with `"Đề Listening đầy đủ — Aver Learning"`, Full and Mini library cards render fixed `"FULL TEST"` / `"MINI TEST"` chips instead of internal `catalogId` codes in `.lt-card-code`, and `miniLessonTitle` is consolidated in `frontend/lib/next-library-item.mjs` so code-like mini test IDs (`MN-1`, `MINI-01`) map to `"Mini test · Đề <N>"` rather than exposing raw codes. Per `TESTPOLICY-0057`, archived HTML fixtures remain immutable and intentional test expectations were updated:

| Test file | Updated expectation | Covered behavior |
|---|---|---|
| `frontend/tests/metadata-title-matches-legacy.test.mjs` | Added `'/pages/listening-tests.html': 'Đề Listening đầy đủ — Aver Learning'` to `TITLE_EQUALITY_EXCEPTIONS` | Pins `frontend/app/(authed-listening)/listening/tests/page.tsx` `metadata.title` while keeping archived legacy HTML unchanged |
| `frontend/tests/react/listening-library-loading-navigation.test.tsx` | Replaced `.lt-card-code` `ILR-LIS-*` order check with `data-test-id` natural-order check (`foundation, test1, test2, test30`) + `'MINI TEST'` chip checks and absence of raw `ILR-LIS-*` codes | Verifies natural lesson ordering and verifies raw catalog codes do not leak onto Mini cards |
| `frontend/tests/react/listening-w5b-behavior.test.tsx` & `frontend/tooling/verify-listening-mini-test-flow.mjs` | Updated `'Mini test · MN-1'` / `'Mini test · MINI-01'` fallback assertions to `'Mini test · Đề 1'` and added `'FULL TEST'` / `'MINI TEST'` `.lt-card-code` checks without raw `FT-1` / `MN-1` / `MN-2` codes | Verifies single-source `miniLessonTitle` naming and fixed card chips across React and browser flow gates |
| `frontend/tests/listening-mini-test-next-behavior.test.mjs` | Retired stale source-reading regex `assert.match(BEHAVIOR, /: 'Mini Listening Test'/)` after moving `miniLessonTitle` to `frontend/lib/next-library-item.mjs` (`TESTPOLICY-0057`) | Replaced by `next-library-item.test.mjs` `miniLessonTitle` unit assertions + `listening-w5b-behavior.test.tsx` DOM rendering of `'Mini Listening Test'` for empty/missing `test_id` |

## Listening Mini & Full card facts/score consolidation — 2026-12-11 (LIS-MINI-CARD-FACTS-1 / D-123)

Under `LIS-MINI-CARD-FACTS-1` (`D-123`), `frontend/lib/listening-card-facts.mjs` centralizes `listeningCardItemText`, `listeningCardScoreText`, and `splitListeningCardScore` so both `ListeningMiniTestBehavior` and `ListeningTestsBehavior` render canonical question-count chips (`"N câu"` / `"M câu chấm điểm"` when non-self-check) and score/self-check lines (`"Điểm tốt nhất N/M"`, `"Đã làm · Tự đối chiếu"`, `"· K câu tự đối chiếu"` for `mixed` mode). Per `TESTPOLICY-0057`, two stale source-reading regexes were retired cleanly and replaced by executable unit + RTL rendering tests:

| Test file | Retired regex / updated assertion | Replacement behavioral coverage |
|---|---|---|
| `frontend/tests/listening-mini-test-next-behavior.test.mjs` | Retired `assert.match(BEHAVIOR, /test\.bestScore[\s\S]*Điểm tốt nhất:[\s\S]*điểm/)` | `frontend/tests/listening-card-facts.test.mjs` (7+ model cases) + `listening-w5b-behavior.test.tsx` rendered Mini cards (`Điểm tốt nhất 8`, `10 câu`, `7/10`, `Đã làm · Tự đối chiếu`, `mixed`) + `verify-listening-mini-test-flow.mjs` (`Điểm tốt nhất 8`) |
| `frontend/tests/listening-tests-next-behavior.test.mjs` | Retired `assert.match(BEHAVIOR, /test\.bestScore[\s\S]*Điểm tốt nhất/)` | `frontend/tests/react/listening-score-display.test.tsx` rendered Full cards (`Đã làm · Tự đối chiếu`, `Điểm tốt nhất 36/36 · 4 câu tự đối chiếu`, `40 câu`, no chip when unknown) |

## Admin Speaking class view-mode href update & behavioral replacement — 2026-12-11 (SPK-CLASS-VIEW-MODE-1 / D-121)

Under `SPK-CLASS-VIEW-MODE-1`, class submissions (`openArtifact(row, cohortId)`) and student work (`studentWorkAction(item, cohortId)`) link to `/admin/speaking/sessions?session=<id>&view=class&cohort=<cohortId>`, and `/admin/speaking/sessions` switches to class-review layout (`"Bài Speaking của lớp"`, `"← Về lớp"`, collapsed repair `<details>`, per-response `"Chấm lại câu này"` gated on `speakingResponseNeedsRepair`). Accordingly:
1. `frontend/tests/admin-class-student-work-next-behavior.test.mjs` and `frontend/tooling/verify-admin-class-student-work-flow.mjs` update the intentional `Nghe bài` href expectation to carry `&view=class&cohort=<cohortId>`.
2. Per `TESTPOLICY-0057`, the retired call-signature regex `assert.match(UI, /studentWorkAction\(item\)/)` in `admin-class-student-work-next-behavior.test.mjs` was removed and replaced by live rendered React assertions (`<AdminClassStudentWork cohortId="cohort-1" ... />` and `openArtifact(..., 'cohort-1')`) in `frontend/tests/react/admin-speaking-sessions-class-view.test.tsx`.
3. Per `TESTPOLICY-0057`, the retired single-line return regex `assert.match(ARTIFACT, /if \(row\.artifact_kind === 'session' && row\.artifact_id\) return \`\/admin\/speaking\/sessions\?session=\$\{encodeURIComponent\(row\.artifact_id\)\}\`;/)` in `frontend/tests/admin-daily-board.test.mjs` was removed and replaced by executable `openArtifact(row, cohortId)` assertions in `frontend/tests/react/admin-speaking-sessions-class-view.test.tsx`.

## Admin Vocab Quick-Check Quiz one-shot write warning behavioral replacement — 2026-12-15 (S076-VOCAB-ADMIN-DOD-1)

Under `S076-VOCAB-ADMIN-DOD-1`, `frontend/app/(authed-admin)/(vocab)/admin/vocab/quiz/admin-vocab-quiz-import.tsx` localized the one-shot write failure notice (`"Không xác nhận được thao tác lưu: ... Không tự động thử lại thao tác ghi này."`). Per `TESTPOLICY-0057`, the stale `.tsx` source-reading regex in `frontend/tests/admin-vocab-topics-quiz-next-behavior.test.mjs:52` was retired and replaced by an executable React Testing Library test in `frontend/tests/react/admin-vocab-quiz-labels-s076.test.tsx`:

| Retired source regex | Replacement (renders `<AdminVocabQuizImport />` and rejects `dry_run=false` upload) |
|---|---|
| `admin-vocab-topics-quiz-next-behavior.test.mjs:52`: `assert.match(QUIZ, /Không tự động thử lại thao tác ghi này/)` | `frontend/tests/react/admin-vocab-quiz-labels-s076.test.tsx` renders `<AdminVocabQuizImport />`, completes dry-run validation, triggers `"Lưu vào hệ thống"` with a rejecting `dry_run=false` upload, and asserts the rendered `role="alert"` Vietnamese warning and a single write request (`commitCalls === 1`) |

## Reading Exam Room `submitRoom` payload behavioral replacement — 2026-12-15 (RD-REIMPORT-GAP-1 / D-208 / PR #3295)

Under `RD-REIMPORT-GAP-1` (`D-208`, PR `#3295`), `submitRoom` in `frontend/app/(authed-reading-player)/reading/exam/session/reading-exam-session.tsx` switched from serializing `[...answersRef.current].map(...)` (which omitted locally cleared answers because `answersRef` deletes empty entries, and re-sent untouched answers) to `readingSubmitAnswers({ coordinator, answers, serverAnswers })`, matching standalone `submit()`. Per `TESTPOLICY-0057`, the stale `.tsx` source-reading regex in `frontend/tests/reading-exam-native-controller.test.mjs:436` was retired and replaced by executable React Testing Library assertions in `frontend/tests/react/reading-stale-tab-submit.test.tsx`:

| Retired source regex | Replacement (renders `<ReadingExamSession />` in standalone & exam-room modes) |
|---|---|
| `reading-exam-native-controller.test.mjs:436`: `assert.match(page, /\[\.\.\.answersRef\.current\]\.map/)` | `frontend/tests/react/reading-stale-tab-submit.test.tsx` renders `<ReadingExamSession />` in both standalone mode (503 `reading_reimport_in_progress` keeps player open with unsynced edits intact and retries via `"Nộp lại"`) and exam-room mode (verifying `submitRoom` and its retry after 503 send `{ answers: [{ q_num: 1, user_answer: '' }] }` for an unsynced cleared answer without re-sending untouched answers) |

## Admin Listening Audit failure & GET-only retry behavioral replacement — 2026-12-15 (ADMIN-LABELS-LEFTOVER-1 / D-239 / PR #3305)

Under `ADMIN-LABELS-LEFTOVER-1` (`D-239`), `frontend/app/(authed-admin-listening)/admin/listening/audit/admin-listening-audit.tsx` localized the lookup failure pill (`"Không tra được"`) and failed-items retry button (`"Thử lại N mục lỗi"`). Per `TESTPOLICY-0057`, the two stale `.tsx` UI-string source-reading regexes in `frontend/tests/admin-listening-audit-next-behavior.test.mjs:154-155` were retired (while keeping the GET-only negative write-method guard) and replaced by an executable React Testing Library test in `frontend/tests/react/admin-listening-audit-labels-s076.test.tsx`:

| Retired source regex (`admin-listening-audit-next-behavior.test.mjs:154-155`) | Replacement (renders `<AdminListeningAudit />` and retries failed audit GET) |
|---|---|
| `assert.match(component, /Lookup failed/)` / `assert.match(component, /Retry \{failedTests\.length\} lookup failed/)` | `frontend/tests/react/admin-listening-audit-labels-s076.test.tsx` renders `<AdminListeningAudit />` with a failing `/audit` GET (`503 fixture lookup`), asserts `'Không tra được'` (not `'0 lỗi · 0 cảnh báo'`), clicks `'Thử lại 1 mục lỗi'`, and verifies only the failed test is re-fetched via GET with zero `post`/`patch`/`delete` calls until recovery (`'1 lỗi · 0 cảnh báo'`) |

## Speaking topics and history in the new interface — 2026-12-24 (D-648)

`/speaking?view=all` now opens the v2 topic list, so the no-flash check moved to an address that still has no new screen:

| Changed check (`frontend/tests/react/hub-v2-no-flash.test.tsx`, "initial-loading isolates foreign-account hints…", part 2) | Replacement |
|---|---|
| `/speaking?view=all` opens the old page while the account is still loading, whatever the saved hint | Same check on `/writing/dashboard?tab=tips`. The new screen of `/speaking?view=all` is covered by `skill-screen-by-url.test.tsx` |

## Speaking session-result unmount audio cleanup behavioral replacement — 2026-12-15 (SPK-WEAK-WORD-PLAYBACK-1 / D-221)

Under `SPK-WEAK-WORD-PLAYBACK-1` (`D-221`), `frontend/app/(authed-session-result)/result/session-result-behavior.tsx` consolidated unmount audio cleanup into `stopActiveAudio()` (`current.pause()`, clearing `current.src = ''`). Per `TESTPOLICY-0057`, the stale `audioRef.current?.pause()` source-reading regex in `frontend/tests/speaking-session-result-native-route.test.mjs:68` was retired and replaced by executable React Testing Library assertions in `frontend/tests/react/session-result-weak-word-playback.test.tsx`:

| Retired source regex | Replacement (executes `<SessionResultBehavior />` with mocked `Audio` in RTL) |
|---|---|
| `frontend/tests/speaking-session-result-native-route.test.mjs:68`: `assert.match(BEHAVIOR, /audioRef\.current\?\.pause\(\)/)` | `frontend/tests/react/session-result-weak-word-playback.test.tsx` plays a weak-word clip, unmounts `<SessionResultBehavior />`, and asserts `audio.pause()` was invoked on unmount with `audio.src === ''` (alongside `audio.src === ''` on non-`NotAllowedError` playback failures) |

## Mock exam room submits again after an outage — 2026-12-23 (MOCK-ROOM-RESUBMIT-ONLINE-1 / D-674)

After the three automatic retries, the exam room sends once more when a lost connection returns; without a lost connection it still waits for "Try again". Per `TESTPOLICY-0057`, the source check that pinned the old rule was retired and replaced by executed checks:

| Retired source check (`mock-exam-room.test.tsx`) | Replacement (`frontend/tests/react/mock-exam-room-reconnect.test.tsx`, renders `MockExamRunner`) |
|---|---|
| "after the 3 automatic retries, polls and online events wait for "Try again" in the exam room" | "(d) the submit keeps failing with 500 while reads work: no send past the limit", "(h) back online but the submit still fails: one send, then the learner decides", "(c) back while the retries still run…" |

## Admin Writing Queue partial-success bulk-deliver banner behavioral replacement — 2026-12-18 (MOCK-EMBED-MFA-BANNER-1 / D-171 / PR #3336)

Under `MOCK-EMBED-MFA-BANNER-1` (`D-171`), `frontend/app/(authed-admin-writing-queue)/admin/writing/queue/admin-writing-queue.tsx` localized the partial-success bulk-delivery banner (`"Đã trả N bài; M bài bị hệ thống bỏ qua vì không còn ở trạng thái đã duyệt."`). Per `TESTPOLICY-0057`, the stale `.tsx` source-reading regex in `frontend/tests/grade-queue.test.mjs:125` was retired (while keeping the `Q.normalizeBulkDelivery` behavioral model assertions) and replaced by executable React Testing Library assertions in `frontend/tests/react/admin-writing-queue-copy.test.tsx`:

| Retired source regex (`grade-queue.test.mjs:125`) | Replacement (executes `normalizeBulkDelivery` + renders `<AdminWritingQueue />` in RTL) |
|---|---|
| `assert.match(JS, /Đã trả \$\{result\.delivered\.length\} bài; \$\{result\.skipped\.length\} bài bị backend bỏ qua/)` | `frontend/tests/grade-queue.test.mjs` retains `Q.normalizeBulkDelivery` partial-success and count-mismatch checks, and `frontend/tests/react/admin-writing-queue-copy.test.tsx` renders `<AdminWritingQueue />`, executes bulk delivery with `{ delivered: ['essay-1'], skipped: [{ id: 'essay-2' }] }`, and asserts the rendered banner `'Đã trả 1 bài; 1 bài bị hệ thống bỏ qua vì không còn ở trạng thái đã duyệt.'` |

## Admin Chrome `Lớp & Người dùng` nav-group behavioral replacement — 2026-12-18 (ADMIN-ENROLLMENT-ORDERS-1 / D-221 / PR #3300)

Under `ADMIN-ENROLLMENT-ORDERS-1` (`D-221`), `/admin/enrollments` (`"Đơn đăng ký"`) is enabled as a live admin navigation entry in `frontend/lib/admin-nav-registry.mjs` (`Khoá học và đăng ký`) and `frontend/public/js/components/aver-admin-chrome.js` (`Lớp & Người dùng`). Per `TESTPOLICY-0057`, the regex-extracted `hrefs('Lớp & Người dùng')` source assertion in `frontend/tests/aver-admin-chrome.test.mjs:210-212` was retired and replaced by executable module + Shadow-DOM rendering assertions:

| Retired source-extracted assertion (`aver-admin-chrome.test.mjs:210-212`) | Replacement (executes `admin-nav-registry.mjs` & mounts `<aver-admin-chrome>` in JSDOM) |
|---|---|
| `assert.deepEqual(hrefs('Lớp & Người dùng'), ['/admin/users', '/admin/activation-codes', '/admin/classes', '/admin/instructors'])` | `frontend/tests/admin-nav-registry.test.mjs` executes `ADMIN_NAV_GROUPS` + `adminNavMatch('/admin/enrollments', '')`, and `frontend/tests/react/admin-enrollments.test.tsx` imports `aver-admin-chrome.js`, mounts `<aver-admin-chrome active="enrollments">`, and asserts the rendered Shadow-DOM `'Lớp & Người dùng'` group links (`['/admin/users', '/admin/enrollments', '/admin/activation-codes', '/admin/classes', '/admin/instructors']`) with `/admin/enrollments` marked active (`aria-current="page"`) |

## Instructor Compare `POST /compose` payload & `409 stale_version` behavioral replacement — 2026-12-18 (WRITING-SAVE-STALE-GUARD-2 / D-266 / #242)

Under `WRITING-SAVE-STALE-GUARD-2` (`D-266`), `frontend/app/(authed-instructor-compare)/instructor/compare/instructor-compare.tsx` forwards `snapshot.versions[0]?.version` (`expected_current_version`) via `instructorComposePayload(baseVersion, picks, expectedCurrentVersion)` and surfaces a warning banner without auto-retrying on `409 stale_version`. Per `TESTPOLICY-0057`, the stale two-argument `instructorComposePayload(baseVersion, picks)` source-reading regex in `frontend/tests/instructor-compare-next.test.mjs:148` was retired and replaced by executable model + React Testing Library assertions:

| Retired source regex (`instructor-compare-next.test.mjs:148`) | Replacement (executes `instructorComposePayload` & renders `<InstructorCompare />` in RTL) |
|---|---|
| `assert.match(VIEW, /await window\.api\.post\(path, instructorComposePayload\(baseVersion, picks\)\)/)` | `frontend/tests/instructor-compare-next.test.mjs` tests `instructorComposePayload(1, picks, 2)` directly, and `frontend/tests/react/instructor-compare-labels-s076.test.tsx` renders `<InstructorCompare />`, asserts `POST /instructor/essays/essay-1/compose` receives `expected_current_version: 2`, and verifies `409 stale_version` renders `'Bài đã có bản mới hơn, hãy tải lại. Hệ thống không tự gửi lại mutation.'` with `post` called once |

## Order confirm moved to a service — 2026-12-19 (SEPAY-STEP0-CONFIRM-EXTRACT-1 / D-342)

The confirm logic (RPC → read the order → `fn_credit_expire_entitlements`) moved from `backend/routers/admin_commerce.py::confirm` to `backend/services/enrollment_orders.py::confirm_order` so the bank webhook can reuse it. Per `TESTPOLICY-0057`, the source-reading assertions that pinned the call inside the router were replaced by behaviour tests:

| Retired source assertion | Replacement |
|---|---|
| `test_staff_guard_inventory.py::test_no_router_passes_client_input_to_expire_or_carry_writes`: `inspect.getsource(confirm)` must pass `order['user']['id']` and contain `order = await _reload(order_id)`; the lifecycle call must live in `admin_commerce._expire_entitlements_after_confirm` | The AST scan now covers `routers/*.py` + `services/enrollment_orders.py` and expects only `enrollment_orders.expire_entitlements_after_confirm`. `test_enrollment_confirm_service.py::test_confirmed_runs_rpc_then_reads_the_order_then_expires_for_the_db_user` calls `confirm_order` with a fake DB and checks the order of calls and that `p_user_id` is the user read from `enrollment_orders`; `test_admin_enrollment_orders_api.py::test_confirm_lifecycle_ignores_body_fields` (unchanged) checks body fields never reach it through the route |
| `test_migration_385_credit_lifecycle.py::test_callers_pass_server_config`: text of `routers/admin_commerce.py` contains `settings.CREDIT_CARRY_PERCENT` / `CREDIT_CARRY_VALID_DAYS` | Same behaviour test asserts `p_carry_percent`/`p_carry_valid_days` equal the patched settings values (the sweep script check stays) |

## Listening Full test / Mini test list retry and status copy behavioral replacement — 2026-12-19 (LISTENING-LIST-RETRY-1 / D-331 / backlog 302)

Under `LISTENING-LIST-RETRY-1` (`D-331`), `frontend/app/(authed-listening)/listening/tests/listening-tests-behavior.tsx` and `frontend/app/(authed-listening)/listening/mini-test/listening-mini-test-behavior.tsx` add a `retryToken` to the list-load effect, a "Thử lại" button inside the `role="alert"` banner, and status copy that matches the page title ("Đang tải danh sách Full test…", "Không tải được danh sách Full test. Vui lòng thử lại.", and the Mini test equivalents). The Full test banner no longer prints `state.message`; the technical error goes to `console.warn`. Per `TESTPOLICY-0057`, four source-reading regexes that pinned the old dependency list and the old copy were retired and replaced by executable React Testing Library assertions:

| Retired source regex | Replacement (renders `<ListeningTestsBehavior />` / `<ListeningMiniTestBehavior />` with a faked `window.api.getWith`) |
|---|---|
| `frontend/tests/listening-tests-next-behavior.test.mjs:33`: `assert.match(BEHAVIOR, /\[accountKey\]/)` | `frontend/tests/react/listening-list-retry.test.tsx` asserts one failed load, then exactly one more `getWith` call per "Thử lại" click, and the list rendered after the second load. Account keying stays pinned by the retained `key={accountKey \|\| status}` assertion. |
| `frontend/tests/listening-tests-next-behavior.test.mjs:61`: `assert.match(BEHAVIOR, /Không tải được danh sách bài thi\./)` | `frontend/tests/react/listening-list-retry.test.tsx` asserts the rendered alert text "Không tải được danh sách Full test. Vui lòng thử lại." without technical detail, and the loading `role="status"` text "Đang tải danh sách Full test…"; `frontend/tests/react/listening-w5b-behavior.test.tsx` asserts the same alert for the page-guard overflow case. |
| `frontend/tests/listening-mini-test-next-behavior.test.mjs:33`: `assert.match(BEHAVIOR, /\[accountKey\]/)` | Same retry test, Mini test case. |
| `frontend/tests/listening-mini-test-next-behavior.test.mjs:59`: `assert.match(BEHAVIOR, /Không tải được danh sách mini tests\. Vui lòng thử lại\./)` | Same retry test, Mini test case: alert "Không tải được danh sách Mini test. Vui lòng thử lại." and status "Đang tải danh sách Mini test…". |

## Listening review gate moved into a shared helper — 2026-12-20 (LIS-REVIEW-RETRY-FIRST-1 / D-178 / backlog 140)

`get_listening_test_attempt_review` now runs its owner/Black Eye/submitted/sealed/confidence gate through `_listening_review_gate` (via `run_in_threadpool`), which the new read-only recheck route reuses with `allow_admin=False`. The route source no longer names `_fetch_attempt_or_404` or `_mock_sealed`.

| Retired source assertion | Replacement (behaviour) |
|---|---|
| `backend/tests/test_admin_exam_preview.py::test_the_builders_authorise_nothing_themselves`: `"_fetch_attempt_or_404" in lis and "_mock_sealed" in lis` for `get_listening_test_attempt_review` (the Reading half stays) | `backend/tests/test_listening_review_endpoint.py::test_map_signing_runs_only_after_existing_review_guards` (unchanged) calls the review route and asserts 401/404/409/403/409 for auth, owner, status, sealed and confidence; `backend/tests/test_listening_review_recheck.py` asserts the same gate on the recheck route (404 other user, no admin bypass, 409 not submitted, 403 sealed, 409 confidence, Black Eye 422/404). |

## Writing history filter moved into one helper — 2026-12-20 (WR-HISTORY-SITTING-FILTER-1 / D-380 / item 360)

`get_recurring_patterns`, `get_band_trajectory` and `get_sentence_structure_history` now build their essay filter through `_graded_history_essays` (student, not deleted, no mock sitting, status delivered). The source text names `is_("writing_essays.deleted_at"` once, not three times.

| Retired source assertion | Replacement (behaviour) |
|---|---|
| `backend/tests/test_writing_soft_delete.py::test_read_path_filters_deleted_at[services/writing_history.py-3]`: at least 3 `deleted_at` filter strings in `services/writing_history.py` | `backend/tests/test_writing_history.py::test_recurring_patterns_skip_mock_sitting_and_undelivered_essays`, `::test_sentence_structure_history_skips_mock_sitting_and_undelivered_essays`, `::test_history_below_threshold_once_mock_and_undelivered_essays_are_left_out` run all three functions against a fake DB that applies the filters, with a deleted essay, a mock-sitting essay, undelivered essays and another student's essay in the data; none is counted. The other entries of that parametrized test stay. |

## Admin Error Logs `ADMIN_FRAME_V2` redirect behavioral replacement — 2026-12-18 (BACKEND-5XX-BY-ROUTE-1 / D-295)

Under `BACKEND-5XX-BY-ROUTE-1` (`D-295`), `frontend/app/(authed-admin)/(error-logs)/admin/error-logs/page.tsx` accepts Next 16 `searchParams` and forwards `keep = { level }` (never `source`) to `redirectUnderAdminFrameV2('/admin/error-logs', { level })`. Per `TESTPOLICY-0057`, the zero-arg `includes("redirectUnderAdminFrameV2('/admin/error-logs')")` source-string check in `frontend/tests/admin-incidents-model.test.mjs:104` was retired and replaced by executable Vitest behavioral assertions in `frontend/tests/react/admin-overview-backend-5xx.test.tsx`:

| Retired source check (`admin-incidents-model.test.mjs:104`) | Replacement (executes `AdminErrorLogsPage` directly in Vitest) |
|---|---|
| `read('app/(authed-admin)/(error-logs)/admin/error-logs/page.tsx').includes("redirectUnderAdminFrameV2('/admin/error-logs')")` | `frontend/tests/react/admin-overview-backend-5xx.test.tsx` calls `AdminErrorLogsPage({ searchParams })` with `ADMIN_FRAME_V2` off (asserting zero redirect and `active="error-logs"`) and with `ADMIN_FRAME_V2='1'` (asserting `?source=backend&level=error` redirects to `/admin/incidents?source=errors&level=error`, preserving `source=errors` and dropping invalid `level` values) |

## Reading entry cutover to `/reading/test` behavioral replacements — 2026-12-15 (READING-ENTRY-TEST-1 / D-221)

Under `READING-ENTRY-TEST-1` (`D-221`), Reading entry (`<aver-chrome>` nav link `data-tab="reading"`, `speculationrules` `href_matches`, `/reading`, and Student Home CTA) moved from `/reading/vocab` to `/reading/test`, while `/reading?hub=1` and direct links to `/reading/vocab` (including an empty-state suggestion link on `/reading/test`) stay intact. Per `TESTPOLICY-0057`, the stale `aver-chrome.js` source-reading regexes across 4 `.mjs` files were retired and replaced by executable DOM / Shadow DOM / RTL checks in `frontend/tests/react/chrome-active-tab.test.tsx` and `frontend/tests/react/reading-test-empty-suggestion.test.tsx`:

| Retired source regex | Replacement (executes real `<aver-chrome>` Web Component / Next components) |
|---|---|
| `frontend/tests/sprint-20-2-l1-reading.test.mjs:90` (`href="/reading/vocab" data-tab="reading">Reading</a>` + `span.locked`) | `frontend/tests/react/chrome-active-tab.test.tsx` mounts `<aver-chrome>` in JSDOM, asserting `0` `span.locked` nodes and `.nav-links a[data-tab="reading"]` href `"/reading/test"` with label `"Reading"` |
| `frontend/tests/sprint-20-3-l2-skill-and-admin.test.mjs:133` (`href="/reading/vocab" data-tab="reading">Reading</a>` + `span.locked`) | `frontend/tests/react/chrome-active-tab.test.tsx` Shadow DOM primary-nav and zero-locked-spans behavioral assertions |
| `frontend/tests/chrome-unification-canonical.test.mjs:575-588, 663` (Reading nav regex & `span.locked` count against `aver-chrome.js` text) | `frontend/tests/react/chrome-active-tab.test.tsx` mounts `<aver-chrome>` for every canonical tab and asserts exact `PRIMARY_NAV` hrefs + `0` `.locked` spans |
| `frontend/tests/perf-resource-hints.test.mjs:119` (`href_matches: '/reading/vocab'` source regex in `CHROME`) | `frontend/tests/react/chrome-active-tab.test.tsx` enables `HTMLScriptElement.supports('speculationrules')`, mounts `<aver-chrome>`, parses the injected `<script type="speculationrules" data-aver-speculation>`, and asserts `eagerness === 'moderate'` with `'/reading/test'` present and `'/reading/vocab'` / `'/pages/practice.html'` / `'/pages/admin'` absent |

## Listening programme submit (2026-12-23, PROGRAMME-STALE-TAB-SUBMIT-1)

A submit on the page without the exam room now sends only answers the server has not confirmed.

| Retired source check (`listening-programmes-next-behavior.test.mjs`, "programme runner autosaves and routes to self-review") | Replacement (`frontend/tests/react/programme-form-room.test.tsx`, renders `ProgrammeFormRunner`) |
|---|---|
| `queue.flush(programmeAnswerFlushEntries(state.form.questions, answers))` | "page without the room: a submit sends only what the server has not confirmed (654)": a newer answer from another tab is kept; unsaved, failed, cleared and changed-back answers are sent before the submit |

## `/listening/skills` retry token — 2026-12-21 (LIS-SKILLS-ERROR-RETRY-1 / D-421)

The list effect now depends on `[accountKey, retryToken]` so **Thử lại** can refetch after an error. Per `TESTPOLICY-0057`, the deps source regex was retired and replaced by an executed check:

| Retired source check | Replacement (renders `ListeningSkillsBehavior` in Vitest) |
|---|---|
| `frontend/tests/listening-skills-next-behavior.test.mjs` `assert.match(BEHAVIOR, /\[accountKey\]/)` | `frontend/tests/react/listening-skills-retry.test.tsx` "refetches the list for a different account": switching the signed-in user from `learner-a` to `learner-b` issues a second drill-list request |

## 788 · CLASS-GIVE-LOST-REPLY-1

The give handler in `admin-class-homework.tsx` now keeps the request id when the reply is lost, so two source checks no longer describe it. Per `TESTPOLICY-0057` they are replaced by executed checks:

| Retired source check | Replacement (renders `AdminClassHomework` in Vitest) |
|---|---|
| `frontend/tests/admin-lesson-homework.test.mjs` "nút Giao được bật lại kể cả khi gửi hỏng" (`catch … finally { setBusy(false); }`) | `frontend/tests/react/admin-class-homework-lost-reply-788.test.tsx` "keeps separate request ids per content": after a 500 the button is enabled again |
| `frontend/tests/admin-class-homework-next-behavior.test.mjs` regex on `editor.skill === 'grammar_lesson' \|\| editor.skill === 'course'` | same file, all three cases: the retry of the same give sends the same `give_request_id`, a changed or completed give sends a new one |
## Grammar check-up boot guards — 2026-12-22 (mục 481 / D-561)

The check-up and review routes moved their loading into hooks shared by the old and v2 pages, so regexes over the component text no longer matched. Per `TESTPOLICY-0057` they were retired; the behaviour they stood for is executed:

| Retired source check (`frontend/tests/route-auth-guard-inventory.test.mjs`) | Replacement |
|---|---|
| "grammar review route reads its report only once signed in" (two regexes) and the review loading-state regex | `frontend/tests/react/learner-route-auth-boot.test.tsx` "reads its report exactly once, only after sign-in" and "signed-out shows no error box and redirects" |
| Four `/course/grammar-checkup` regexes (account key, boot once per account, effect deps, neutral loading state) | `frontend/tests/react/learner-route-auth-boot.test.tsx` "/grammar-checkup direct load boots exactly once after sign-in" and "signed-out shows no content or error"; `frontend/tests/react/grammar-checkup-account-switch.test.tsx` for a different account |

## Writing resubmission sends the edited text — 2026-12-23 (WR-RESUBMIT-OLD-TEXT-1 / D-902 / item 748)

A submission refused with 409 now goes through one helper that keeps the words before the receipt is dropped. Per `TESTPOLICY-0057`, the source regexes that pinned the old lines were retired and replaced by executed checks:

| Retired source check | Replacement (`frontend/tests/react/writing-resubmit-new-text.test.tsx`, renders the Writing page with both editors) |
|---|---|
| `writing-dashboard-redesign.test.mjs` "a superseded receipt is cleared…": `statusCode(err) === 409`, `helper.remove(accountId, receipt.assignmentId)`, "Bài đã được nộp ở một tab khác" in `writing-behavior.tsx` | "when both replies were lost, reloading the page still shows the new text", "opening the assignment again keeps the unanswered text too" |
| `writing-archived-draft-readonly.test.mjs` "a 409 cohort_archived from a race…": order of the two catch branches and no `WritingSubmitReceipt?.remove` in the first | "an archive found when opening keeps the receipt and shows its text", "an archived class: the server sentence, the receipt stays…" |

## SPEAKING-PART-RESULT-RACE-1 (D-1332, item 1030) — the unfinished-session line is checked by behaviour

| Existing check | Disposition |
|---|---|
| `frontend/tests/speaking-session-result-native-route.test.mjs`: source contains "trạng thái canonical là completed" | Retired: the copy changed on purpose. `frontend/tests/react/session-result-settle.test.tsx` renders both trees and checks that an open session shows the warning and no band |

## SPEAKING-FINISH-FAIL-1 (D-1525, item 1167) — "Hoàn thành" is checked by running the page

| Existing check | Disposition |
|---|---|
| `frontend/tests/practice-exam-room-tab.test.mjs`: `finishSession` source contains `_roomAwaitCompletion(_completeSpeakingSession(sessionId))` | Retired: `frontend/tests/speaking-finish-confirm-1167.test.mjs` checks that the room refuses a hand-over while the request is out |
| `frontend/tests/practice-exam-room-boxes.test.mjs`: `finishSession` goes to the result after a 500, and after a 401 with the room off | Intentionally flipped: the page stays with the retry. The room's sign-in box after a 401 moved, unchanged, to the same new file |
| `frontend/tests/speaking-session-result-native-route.test.mjs`: `practice.js` contains the text of `_singleSessionResultUrl` and calls it four times | Retired: the new file checks both addresses it can open, `/result?id=…` in the Next page and `/pages/result.html?id=…` without it |

## Admin library and instructors on the v2 kit — 2026-12-23 (mục 674 / D-820)

Both pages moved from a page stylesheet in `public/css` to a CSS module, so their layouts no longer link the old sheet. Per `TESTPOLICY-0057` the source checks were retired and replaced by executed checks:

| Retired source check | Replacement (rendered in Vitest) |
|---|---|
| `admin-library-next-behavior.test.mjs` `LAYOUT` matches `/css/admin-library-next.css` | `frontend/tests/react/admin-library-v2-674.test.tsx`: the layout provides the v2 fonts and loads no page sheet; failed read shows retry, not an empty shelf; publish and edit payloads |
| `admin-instructors-next-behavior.test.mjs` `LAYOUT`/`CSS` source matches (sheet link, `calc(100vw - 328px)`, two media queries) | `frontend/tests/react/admin-instructors-v2-674.test.tsx`: same layout check, retry on a failed first read, rows kept when a refresh fails. `frontend/tooling/verify-admin-instructors-flow.mjs` still measures overflow at 390 and 1440 px and the two-column list |

## Activation-code ledger on the v2 kit — 2026-12-23 (mục 674 / D-820)

| Retired source check | Replacement |
|---|---|
| `design-fix-1-admin-primitives.test.mjs` "access codes / chip + action semantics" (three matches on `adm-chip`, `adm-status-pill`, `au-row-actions` in the panel source) | `frontend/tests/react/admin-activation-codes-v2-674.test.tsx`: each ledger state is shown in words, the row menu works by keyboard, and every write keeps its method, path and body. `frontend/tooling/verify-admin-users-flow.mjs` walks the same page in a browser |

## Admin Writing queue, regrade requests and new submission on the v2 kit — 2026-12-23 (mục 676 / D-799)

The three pages moved from page stylesheets in `public/css` to CSS modules. Source checks that matched the old markup or the old sheets were retired; checks on contracts, guards and copy stay.

| Retired source check | Replacement (rendered in Vitest) |
|---|---|
| `admin-writing-queue-next-behavior.test.mjs` sheet links, media queries, `<Dialog open=`, `awq-pagination` | `frontend/tests/react/admin-writing-queue-v2-676.test.tsx`: layout, retry on a failed first read, confirm before every write. `frontend/tooling/verify-admin-writing-queue-flow.mjs` measures overflow at 390, 768 and 1440 px |
| `grade-queue.test.mjs` "Thiếu hình" badge markup, bulk bar markup, grade-anyway/skip button markup | same file: only the flagged essay shows the badge; no bulk selection outside "Chờ trả"; "Chấm dù ngắn", "Bỏ qua" and bulk return keep their payloads |
| `mock-tests-cockpit.test.mjs` `?embed=1` header and lane markup | same file: with `embed=1` there is no h1 and no lane rail |
| `admin-directory-soft-navigation.test.mjs` queue hub `<Link className="awq-hub-link">` | same file: the hub link renders through `next/link` |
| `admin-toast.test.mjs` queue row (`<StatusBanner banner={banner} />`) | `admin-writing-queue-copy.test.tsx`, `admin-writing-queue-short-skip.test.tsx`: the result of a write stays on the page |
| `admin-writing-regrade-next-behavior.test.mjs` sheet links, media queries, `awr-no-deduct` and `awr-decisions` markup | `admin-writing-regrade-decisions.test.tsx` (no-deduct line, decisions only while pending) and `admin-writing-regrade-v2-676.test.tsx` |
| `admin-writing-new-next-behavior.test.mjs` sheet link and media queries | `admin-writing-new-v2-676.test.tsx`: layout, unchanged submit body, receipt kept when the answer is lost |

## Read-only Writing give shows the stored draft — 2026-12-25 (WRITING-REOPEN-CHOOSE-1 / D-1157)

The old editor now keeps the server draft in `ms.serverText`, so the line the regex pinned has moved. Per `TESTPOLICY-0057` it was retired; the behaviour was already executed elsewhere:

| Retired source check | Replacement (`frontend/tests/react/writing-local-draft.test.tsx`, renders the editor) |
|---|---|
| `frontend/tests/writing-archived-draft-readonly.test.mjs` `draft\.draft_text \|\| ''` in `renderModal` | "a pending submit receipt wins over an older copy, and a read-only open ignores the copy without deleting it": the read-only editor shows the server draft, not the copy of this tab |

## Listening audio reload position — 2026-12-22 (LIS-AUDIO-RETRY-KEEP-POSITION-1 / D-515)

Reloading failed audio takes the position from the last place reached, not from a tag that failed before its metadata. Per `TESTPOLICY-0057`, the four source regexes that pinned the old position lines were retired and replaced by executed checks:

| Retired source check (`listening-test-native-controller.test.mjs`, "surfaces audio failures…") | Replacement (`frontend/tests/react/listening-audio-retry-position.test.tsx`, renders `ListeningTestSession`) |
|---|---|
| `const mediaOffset = Number(audioRef.current?.currentTime)` and `Math.max(0, mediaOffset)` | "returns to 600 s after one reload that failed before its metadata", "returns to the resumed position when the first load of a resumed attempt fails", "keeps 600 s when a loaded tag falls back to 0 on the error" |
| `params.sittingId \|\| !Number.isFinite(mediaOffset)` and `await resolveAudioOffset(attempt!, refreshed)` | "keeps following the exam clock in a mock sitting": the reload seeks to the new `MockHook.sectionElapsedSeconds` value |

## Listening analytics average caption — 2026-12-23 (STATS-COPY-TRUTH-1 / D-737)

The caption under "Đúng trung bình" now says what the number counts. The source regex that pinned the old words was retired and replaced by an executed check:

| Retired source check (`listening-analytics-next-behavior.test.mjs`, "weights score by submitted count…") | Replacement (`frontend/tests/react/listening-w5b-behavior.test.tsx`, renders `ListeningAnalyticsBehavior`) |
|---|---|
| ``trong ${summary.scoredCount} bài đã nộp`` | "renders 4 canonical modes, weighted score/completion…": scored counts 2 and 1 give "trong 3 đề, tính lượt nộp đầu của mỗi đề trong khoảng đang xem" |

## Listening read routes off event loop — 2026-12-23 (LISTENING-ROOM-OFFLOOP-1 PR 2 / mục 708 · D-834)

Offloading the 9 Listening read routes moved their bodies into `_*_sync` helpers executed via `asyncio.to_thread`. Per `TESTPOLICY-0057`, the three source-inspection tests that read `inspect.getsource` / regex over route handlers were replaced with executed route-handler tests:

| Retired source check | Replacement (executes real route handlers) |
|---|---|
| `backend/tests/test_review_notes.py::test_both_review_routes_return_my_flagged_q_nums` (`inspect.getsource` asserting inline `await asyncio.to_thread(my_flagged_q_nums, ...)`) | Same test now calls real `L_attempts.get_listening_test_attempt_review` and `R.review_reading_test_attempt` and verifies both return `my_flagged_q_nums == [4, 12]` from `services.review_notes.my_flagged_q_nums` |
| `backend/tests/test_exam_only_content.py::test_listening_detail_dictation_and_attempt_start_are_gated` (substring check for `_assert_listening_exam_content_allowed(` inside route source) | Same test now calls real `get_published_listening_test`, `get_listening_test_dictation`, and `start_listening_test_attempt` on an `exam_only=True` paper with no entitlement and verifies all three reject with HTTP `404` |
| `backend/tests/test_admin_exam_preview.py::test_the_student_review_body_was_extracted_not_copied` (`inspect.getsource` regex asserting delegation line shape) | Same test now calls real student review and admin preview routes for both Listening and Reading against the shared `_assemble_*_review` builders and verifies matching review bodies plus `preview=True` |

## Course writing draft on two devices — 2026-12-23 (COURSE-WRITING-DRAFT-TWO-DEVICES-1 / D-721)

The state endpoint now says when the draft could not be read (`draft_unavailable`), so a device with an older copy does not overwrite a newer one. Per `TESTPOLICY-0057`, the source check that pinned the opposite contract was retired:

| Retired source check (`backend/tests/test_course_writing_draft.py`) | Replacement |
|---|---|
| `test_a_failed_draft_read_is_simply_no_backup`: `"draft_unavailable" not in src` | `test_a_failed_draft_read_is_told_apart_from_no_draft` in the same file: calls `course_writing_state` with a fake database whose draft read fails, is empty, or returns a row, for a regular and a sentence-lab bank |

## Early collection of mock Writing — 2026-12-22 (MOCK-COLLECT-EARLY-WRITING-1 / D-673)

When the invigilator collects Writing, the page submits the text in the boxes instead of saving a draft the server refuses. Per `TESTPOLICY-0057`, two source checks were retired and replaced by executed checks:

| Retired source check | Replacement (`frontend/tests/react/mock-exam-early-collect.test.tsx`, renders `MockExamRunner`) |
|---|---|
| `mock-exam-next-behavior.test.mjs`, "serializes Writing autosave…": `pendingCollectionSection === 'writing'` … `await bridge.flush()` … `acknowledgeCollectionFlush` | "submits every word in the boxes once, sends no draft, then acknowledges", "a failed submit is retried each second and nothing is acknowledged before it succeeds" (old page and exam room) |
| `mock-exam-room.test.tsx`, "the runner marks Writing secured after the POST, never before doSubmit" | the four cases of "exam room: "submitted" only when the server holds this text" |

## Exports of the Sentry browser module — 2026-12-29 (item 706 / D-830)

The SDK chunk may only expose the functions the app calls. Per `TESTPOLICY-0057`, the regex on the module's source was replaced by a check of the module itself:

| Retired source check | Replacement |
|---|---|
| `frontend/tests/sentry-client.test.mjs` `assert.match(sdk, /^export \{ browserTracingIntegration, captureException, init \} …/)` | Same test imports `frontend/lib/sentry-sdk.mjs` and compares its real export names with the written list |

## Hidden scores on the Writing result — 2026-12-22 (WR-RESULT-HIDE-TRAJECTORY-1 / D-610)

When the teacher hides the scores, the band history now goes with the four criteria. Per `TESTPOLICY-0057`, the source regex that pinned the old condition was retired and replaced by an executed check:

| Retired source check | Replacement (renders `WritingResultBehavior` in Vitest) |
|---|---|
| `frontend/tests/writing-result-next-behavior.test.mjs` `/sectionKey === 'criteria' && hideScores/` | `frontend/tests/react/writing-result-top-fixes.test.tsx` "teacher hid the scores: no four-criteria section, no band history, none of their numbers" and "scores visible: the four criteria and the band history stay" |

## Learner work opens from the class dialog — 2026-12-24 (ADMIN-STUDENT-WORK-OPEN-READING-LISTENING-1 / D-706 / PR #3670)

The work address moved from `openArtifact` into `studentArtifactHref`, which the class dialog and the "Ai nộp" table share. Per `TESTPOLICY-0057`, five source checks were retired and replaced by checks that call the function or render the dialog:

| Retired source check | Replacement |
|---|---|
| `admin-class-homework-next-behavior.test.mjs`, "owns assignment lifecycle…": `artifact_kind === 'reading_attempt'` and `artifact_kind === 'listening_attempt'` | same test, exact Reading and Listening addresses returned by `studentArtifactHref` |
| `admin-daily-board.test.mjs`, "chưa có bài thì KHÔNG có liên kết…": `openArtifact` ends with `return null` | same test, six kind and id pairs without an address return `null` |
| `admin-daily-board.test.mjs`, "mỗi kỹ năng mở ở trang của nó…": `row.artifact_kind === '<kind>' && row.artifact_id` for five kinds | same test, the exact address of all five kinds; `react/admin-class-student-work.test.tsx` checks that the dialog link equals the `openArtifact` address |
| `admin-class-student-work-next-behavior.test.mjs`, "keeps empty, failed, stale and malformed states truthful": `Chưa có bài để mở` | "a row with nothing to open says why" (same file) and "a row without a link says whether the work was handed in" (`react/admin-class-student-work.test.tsx`) |

## Admin Vietnamese label sweep (Chuyến G) — 2026-12-23 (TESTPOLICY-0057)

Per `TESTPOLICY-0057`, source-reading assertions that chased renamed Vietnamese labels were removed; each row below records its actual coverage status:

| Retired source check | Replacement / disposition |
|---|---|
| `frontend/tests/admin-mock-exams-next-model.test.mjs` (`Không có dữ liệu tiến độ đã tải; thao tác chuyển phần đã bị khóa`) | `frontend/tests/react/admin-mock-exams-labels-s076.test.tsx` (renders `AdminMockExams`) |
| `frontend/tests/admin-mock-exams-next-model.test.mjs` (`chưa xác nhận được trạng thái hệ thống`) | **Gỡ hẳn vì chỉ so chữ tĩnh** (không có test thay thế). |
| `frontend/tests/admin-mock-reviews-next-behavior.test.mjs` (`retestSkillRefusal ... Bảng đã được đọc lại từ hệ thống.`) | `frontend/tests/react/admin-mock-reviews-retest-skills.test.tsx` |
| `frontend/tests/admin-mock-reviews-next-behavior.test.mjs` (`Hệ thống không xác nhận`) | `frontend/tests/react/admin-mock-reviews-labels-s076.test.tsx` (renders `AdminMockReviews`) |
| `frontend/tests/admin-mock-reviews-next-behavior.test.mjs` (`Hệ thống không xác nhận lượt này đã được chốt`) | **Gỡ hẳn vì chỉ so chữ tĩnh** (không có test thay thế). |
| `frontend/tests/admin-mock-tests-next-behavior.test.mjs` (`dữ liệu đã tải`) | `frontend/tests/react/admin-mock-tests-labels-s076.test.tsx` ("shows localized stale-refresh banner without snapshot jargon (#138)") |
| `frontend/tests/admin-writing-instructor-queue-next-behavior.test.mjs` (`không gửi lại yêu cầu`) | `frontend/tests/react/admin-writing-instructor-queue-h1-s101.test.tsx` ("shows plain Vietnamese copy without jargon across queue, release dialog, claim_ack, reconcile, and 403 banners (#110)") |
| `frontend/tests/admin-writing-instructor-queue-next-behavior.test.mjs` (`Chưa nhận được bài`, `danh sách cũ`) | `frontend/tooling/verify-admin-writing-instructor-queue-flow.mjs` (Playwright verify script) |
| `frontend/tests/admin-writing-instructor-queue-next-behavior.test.mjs` (`Bài đã sang bước khác`) | **Gỡ hẳn vì chỉ so chữ tĩnh** (không có test thay thế). |
| `frontend/tests/admin-writing-instructor-queue-next-behavior.test.mjs` (`\(mã: queue_shape\)`) | **Gỡ hẳn vì chỉ so chữ tĩnh** (không có test thay thế). |

## `/reading/review` reload token — 2026-12-22 (mục 491 / D-571)

The review effect now also depends on `reloadToken`, so **Thử lại** in the new tree can load again after an error. Per `TESTPOLICY-0057`, the deps source regex was retired and replaced by an executed check:

| Retired source check | Replacement (renders `ReadingReviewWorkspace` in Vitest) |
|---|---|
| `frontend/tests/reading-review-next-behavior.test.mjs` `assert.match(CLIENT, /\[ownerKey, params, status, user\?\.id\]/)` | `frontend/tests/react/review-v2-body.test.tsx` "Reading: another account loads its own review and drops the late one": switching the signed-in user issues a second request, and the first user's late answer is never drawn |

## Reading review offload — 2026-12-23 (mục 711 PR 2 / D-840)

`review_reading_test_attempt` moved its sync body into `_review_reading_test_attempt_sync`. Per `TESTPOLICY-0057`, the three `inspect.getsource` checks on the Reading route were retired and replaced by executed behavioural checks:

| Retired source check | Replacement |
|---|---|
| `backend/tests/test_admin_exam_preview.py::test_the_student_review_body_was_extracted_not_copied` (Reading `inspect.getsource` branch) | Same test now stubs `_assemble_reading_review` and calls both `review_reading_test_attempt` and `admin_preview_reading_test`, asserting both return the shared stub payload |
| `backend/tests/test_admin_exam_preview.py::test_the_builders_authorise_nothing_themselves` (`_fetch_attempt_owned` / `is_sealed` substring check) | Same test now runs a non-owner request and asserts `403` with `_assemble_reading_review` uncalled; sealed `403` and confidence `409` ordering are verified in `backend/tests/test_reading_room_offloop_p2.py::test_review_gate_order_sealed_403_before_confidence_409_before_assemble` |
| `backend/tests/test_review_notes.py::test_both_review_routes_return_my_flagged_q_nums` (Reading `inspect.getsource` branch) | Same test now calls `review_reading_test_attempt` as an anonymous share-link caller and asserts `my_flagged_q_nums` receives `user_id=None, anon_id="anon-cap-rn"` |

## Listening start request — 2026-12-25 (LISTENING-GUARDED-NEW-ATTEMPT-1 / D-1244)

| Old check | Now | Why |
|---|---|---|
| `core-operation-integration.test.mjs`, "actual listening start preserves path/body/access headers…": cut `startFresh` out of the page source and ran it with a hand-made scope | `tests/react/listening-new-attempt-guarded.test.tsx`, "a start whose answer was lost is sent again…": presses the buttons of the real page and compares the requests | The start now closes a write-guarded attempt first, so the hand-made scope no longer matched. Path, body, reused request id and new id when replacing are all still checked. The Reading case is unchanged. |


## Listening Previous and Next — 2026-12-22 (LR-JUMP-FOCUS-1 / D-520)

Previous and Next now also say how they were pressed, so the cursor can go to the answer field. Per `TESTPOLICY-0057`, the two source regexes were retired and replaced by an executed check:

| Retired source check (`listening-test-native-controller.test.mjs`, "groups question navigation by Part…") | Replacement (`frontend/tests/react/exam-jump-focus.test.tsx`, renders `ListeningTestSession`) |
|---|---|
| `moveQuestion\(-1\)` and `moveQuestion\(1\)` | "puts the cursor in a gap, from the mouse and from the keyboard": Next goes from 23 to 24 in the next Part and Previous goes back; "moves through a two-answer group without sticking…": 21, 22, 23 |

## Class table score cell — 2026-12-24 (CLASS-TABLE-NO-CORRECT-COUNT-1 / D-994)

A Listening row without a band now shows its correct count. Per `TESTPOLICY-0057`, the source regex was retired and replaced by an executed check:

| Retired source check | Replacement (renders `AdminClassSubmissions` in Vitest) |
|---|---|
| `frontend/tests/admin-tally.test.mjs` `row.score == null ? '—' : … row.score.toFixed(1)` | `frontend/tests/react/class-table-raw-score-793.test.tsx` "renders raw_score counts end-to-end on AdminClassSubmissions": no band and no count shows "—", a real band 0 shows "0.0" |

## `<audio-player>` button colours — 2026-12-24 (LEGACY-PLAYER-DARK-CONTRAST-1 / D-1015 / item 803)

The player's buttons now use `--av-primary` and `--av-primary-hover`, which change with the theme, instead of the fixed teal. Per `TESTPOLICY-0057`, the source regex that pinned the old token was retired and replaced by an executed check:

| Retired source check (`frontend/tests/audio-player.test.mjs`, "reuses canonical design tokens") | Replacement (`frontend/tests/e2e/audio_player_theme_contrast.spec.js`, real Chromium) |
|---|---|
| `var\(--av-brand-teal-700\)` | Dark theme: play, hovered play and the chosen speed reach 4.5:1. Light theme: the same colours as before. New drill room: the hovered play button keeps the room's accent. The no-raw-hex checks stay. |
## Listening Part opened by the learner — 2026-12-22 (LISTENING-PART-SNAPBACK-1 / D-607)

The recording opens a Part only when it reaches that Part's cue, so the effect no longer compares every cue with the open Part. Per `TESTPOLICY-0057`, the source regexes that pinned the old lines were retired and replaced by an executed check:

| Retired source check | Replacement (`frontend/tests/react/listening-part-snapback.test.tsx`, renders `ListeningTestSession`) |
|---|---|
| `frontend/tests/listening-test-native-controller.test.mjs` "keeps the current question synchronized when an audio cue advances the Part" | "opens Part 2 at its cue; going back to Part 1 holds until the cue of Part 3": after the cue the paper shows Part 2 and question 2 is the current one, in the old player and in the exam room |

## Mục 859 (D-1093), part E: a flashcard count that was not read is not "0 thẻ"

The stack cards print the count through one label, so `null` reads "Chưa đọc được số thẻ". Per `TESTPOLICY-0057`, two source regexes were retired:

| Retired source check | Replacement (`frontend/tests/react/read-fails-859-e.test.tsx`, mounts the module) |
|---|---|
| `frontend/tests/vocab-module-loader.test.mjs`: the `<p class="lede">${s.card_count} thẻ</p>` line in `autoCard()` and in `manualCard()` | "legacy flashcards.js does not show empty state when auto:all_vocab card_count is null": the four cards show "Chưa đọc được số thẻ", "5 thẻ", "7 thẻ", "Chưa đọc được số thẻ" |

## Admin writing / mock review save off event loop — 2026-12-24 (mục 816 / D-1035 / `ADMIN-WRITING-OFFLOOP-1`)

`admin_mock_reviews.py` now runs the mock speaking assessment save off the event loop (`asyncio.to_thread`), so the old thread assertion that pinned the save onto the event loop thread was inverted to verify it runs on a worker thread. The release-wins-with-409 race check and ping responsiveness remain enforced.

| Retired assertion | Replacement (`backend/tests/test_mock_speaking_assessment_release_race.py`) |
|---|---|
| `assert save_threads == [threading.get_ident()]` | `assert len(save_threads) == 1 and save_threads[0] != threading.get_ident()` ("The save no longer runs on the event loop (ADMIN-WRITING-OFFLOOP-1)") |

## Instructor regrade job-enqueue failure rollback — 2026-12-24 (mục 821 / D-1042 / `WRITING-STATUS-RACES-1`)

Instructor regrade now restores the essay's previous status (and count) when inserting the grading job fails, matching admin regrade instead of leaving the essay stuck in `grading`.

| Retired assertion | Replacement (`backend/tests/test_core_writing_regrade_observation.py`) |
|---|---|
| `elif stage == "job_error" and route == "admin_regrade":` (instructor regrade fell into the stuck-`grading` `else` branch) | `elif stage == "job_error" and route != "start":` (both admin and instructor regrade restore `old_status` with zero `writing_jobs` rows) |
## Writing timed-start question — 2026-12-24 (mục 766 / D-951)

`openSubmitModal` now asks before a timed assignment starts, then calls `openAssignmentEditor`, which holds the unchanged opening code. No check was dropped:

| Existing check | Disposition |
|---|---|
| `frontend/tests/writing-archived-draft-readonly.test.mjs` (reads the opening function) | Same assertions, pointed at `openAssignmentEditor`; "archived class never asks and writes nothing" is also executed in `frontend/tests/react/writing-timed-start.test.tsx` |
| `frontend/tests/writing-admission-integration.test.mjs` (runs the opening function in a VM) | Same assertions; the fixture lists its assignment as untimed so the editor opens at once. The question itself is executed in `frontend/tests/react/writing-timed-start.test.tsx` |
| `frontend/tooling/verify-writing-admission-flow.mjs` (timed fixture) | Presses "Bắt đầu làm bài" where the clock has not started; a bare link now asks instead of showing "Bấm Bắt đầu" |

## Practice run whose attempt is over — 2026-12-26 (PRACTICE-RUN-CLOSED-ATTEMPT-1 / D-1329 / item 1027)

The player now tells a closed attempt (410, or 409/422 with the attempt submitted or abandoned) from a lost connection. Replacement: `frontend/tests/react/listening-practice-run-closed-attempt.test.tsx`, which renders the old page and the v2 page.

| Existing check | Disposition |
|---|---|
| `frontend/tests/listening-practice-run-next-behavior.test.mjs` "never blindly retries submit and uses the owner-only GET reconciliation" (reads the source) | Retired. "a submit whose reply was lost…", "a submit with no reply and no way to read the attempt is never sent again by itself" and "a submit that failed on an open attempt still offers to submit again" press the real buttons |
| `frontend/tests/listening-practice-operation-integration.test.mjs` "actual UI check-error path keeps the exact pending request…" (cuts `sendCheck` out of the source) | Retired. "a lost connection keeps the exact first answer, gives no verdict and checks the same answer again" |
| Same file, submit cases (cut `submitWithReconciliation` out of the source) | Same assertions; the harness also passes the player's `readAttempt` |

## READING-REVIEW-RETRY-FIRST-1 (D-751, item 630) — Reading review gate checked by behaviour

The gate of `review_reading_test_attempt` moved, unchanged, into `_require_reading_review_open`, shared with the new recheck route. Per `TESTPOLICY-0057`, the source check that read the route's text was retired:

| Retired source check | Replacement (calls the routes) |
|---|---|
| `backend/tests/test_admin_exam_preview.py::test_the_builders_authorise_nothing_themselves`: `"_fetch_attempt_owned" in rd and "is_sealed" in rd` (the Reading half; the Listening half was retired with D-178) | `backend/tests/test_reading_review_recheck.py::test_the_review_keeps_its_own_gate_and_its_admin_bypass` asserts 403 other user, 409 confidence pending, 403 sealed mock, 409 not submitted, and the admin bypass; `test_same_gate_as_the_review_for_admins_too` asserts the same gate without the bypass on recheck |

## NEXT-NATIVE-SPLIT-1 (D-1277, item 994) — the required browser check is a verdict job

"Next-native browser regression" now runs in two parallel parts and a last job decides. GitHub counts a skipped required check as passed, so the last job uses `always()`, not `!cancelled()`.

| Changed check (`frontend/tests/workflow-required-checks-report.test.mjs`) | Now |
|---|---|
| `browser-regression` has `if: ${{ !cancelled() }}`, at least 100 guarded steps, and a first step that reports the skip | `browser-regression` has `if: ${{ always() }}` and needs both parts; each part keeps the `changes` gate and guards every step |
| (new) which results are green | `frontend/tests/next-native-gate.test.mjs` runs the verdict over every combination of event, gate output and part result, runs each step's shell, and compares what ran with the `verify-*.mjs` files |

## V2-OPEN-FAIL-SILENT-1 (D-1351, item 1047) — /home and /speaking load `toast.js`

Two source checks counted the scripts of these layouts. Per `TESTPOLICY-0057` they were retired for these two layouts:

| Retired source check | Replacement |
|---|---|
| `frontend/tests/route-script-client-navigation.test.mjs`: the `(authed-home)` and `(authed-speaking)` rows, with the rule for Chart.js | `frontend/tests/react/learner-route-scripts.test.tsx` renders both layouts and checks every script with its strategy, and that no plain `<script>` is used |
| `frontend/tests/speaking-behavior-hooks.test.mjs` "script riêng của route dùng Next Script để chạy sau client navigation" | the same test |

`frontend/tooling/verify-skill-program-v2-flow.mjs` opens both pages by their own address and reads the message in the browser.

## LEARNER-ERR-LANG-1 (D-1196, mục 910 đợt 2) — Flashcard review conflict check moved to route call

| Retired source check | Replacement (calls the route) |
|---|---|
| `backend/tests/test_flashcard_review_idempotency.py:20` source lookup for `'raise HTTPException(409, "client_review_id is already bound'` | `test_existing_receipt_bypasses_limit_and_input_drift_conflicts` calls `submit_review` with the same `client_review_id` and different rating, asserting HTTP `409`, the Vietnamese detail, and that `enforce_flashcard_rate_limit` is not called |

## LIS-BROWSE-MCQ-DEAD-LINK-1 (D-1205, item 931 A4) — MCQ readiness uses `_validate_mcq_payload`

`_exercise_is_ready` (`backend/routers/listening/student_fulltest.py`) previously accepted any non-empty `payload.questions` list for `mcq`, advertising dead "Trắc nghiệm" links for exam-shaped questions (`q_num`/`prompt`) that fail the standalone MCQ player. It now reuses `_validate_mcq_payload`:

| Existing check | Disposition |
|---|---|
| `backend/tests/test_listening_overview.py`: `({"exercise_type": "mcq", "segments": [], "payload": {"questions": [1]}}, True)` | Intentionally flipped to `False`, with added cases for exam-shaped MCQ (`False`), valid standalone MCQ (`True`), and `/browse` returning `available_modes: []` with `practice_test_id` for an openable parent test |

## ADMIN-LEARNER-ARCHIVE-UI-1 (D-1424, item 1093) — learner record dialogs checked by behaviour

The edit, archive and restore dialogs of `/admin/students` moved to `frontend/components/admin/student-record-dialogs.tsx`, shared with the learner profile. Per `TESTPOLICY-0057`, the source checks that read the directory's text for them were retired. Locking the login account together with the archive now needs a reason.

| Retired source check | Replacement (renders the pages) |
|---|---|
| `frontend/tests/admin-students-next-behavior.test.mjs`: "archive confirms, keeps the row on error and reloads canonical state", and the two wording checks of "archive confirm never claims essays are erased" (the deleted-panel check stays) | `frontend/tests/react/admin-students-archive-1093.test.tsx` |
| `frontend/tests/admin-confirm-danger.test.mjs`: the two `archiveDraft` checks of "archive student is gated by its own dialog" (the no-`confirm()` check stays) | `frontend/tests/react/admin-students-archive-1093.test.tsx`; the same dialogs on the profile in `frontend/tests/react/admin-learner-record-1093.test.tsx` |

## SPEAKING-TAKE-ONLY-IN-PAGE-1 (D-1121, item 883) — unsent-take copy checked by behaviour

| Retired source check | Replacement (runs the real submit and failure functions) |
|---|---|
| `frontend/tests/speaking-submission-controller.test.mjs` "unconfirmed native mutations keep the recording…": `/Bản ghi vẫn còn trên máy này/` on the text of `practice.js` | `frontend/tests/practice-recorded-retry-state.test.mjs` "Part 1/2, …: the message says the take is lost on reload" checks the exact message shown for five failures; the other assertions of the old test stay |

## Admin mock-exam pages on the v2 admin UI — 2026-12-23 (item 679 / D-799)

`/admin/mock-tests` no longer loads `admin-components.css`, `admin-buttons.css`, `admin-status.css` or `admin-mock-tests-next.css`; its rules live in `admin-mock-tests.module.css`. Per `TESTPOLICY-0057`, the source checks that pinned those files were retired and replaced by measured checks:

| Retired source check (`admin-mock-tests-next-behavior.test.mjs`, "uses governed accessible responsive layout…") | Replacement |
|---|---|
| `LAYOUT.includes(…)` for the four stylesheets | `verify-admin-route-group-flow.mjs`: `/admin/mock-tests` carries no page stylesheet of its own |
| `CSS.includes('min-height:44px')`, `':focus-visible'`, `'@media(prefers-reduced-motion:reduce)'` | `verify-admin-mock-tests-flow.mjs`: every visible control is 44 px tall at 390 px, Tab shows a focus ring, no transition or animation under reduced motion |
| `CSS.includes('@media(max-width:900px)')`, `'@media(max-width:560px)'` | `verify-admin-mock-tests-flow.mjs`: one column on a tablet and no sideways scroll at 1440, 1024, 768 and 390 px (existing checks) |

`/admin/mock-live`, `/admin/mock-pacing`, `/admin/mock-exams` and `/admin/mock-exams/corrections` moved in the same item. Replacements marked R are in `frontend/tests/react/admin-mock-v2-pages.test.tsx`:

| Retired source check | Replacement |
|---|---|
| `admin-mock-live-next-model.test.mjs`: `import { Dialog }`, `<Dialog` in `void-sitting-dialog.tsx`; `.acd-dialog*` rules in `admin-mock-live-next.css` | R "voids a sitting only with a reason…"; `verify-admin-mock-live-flow.mjs` measures the open dialog: modal and centred on a desktop, inside the screen with 44 px buttons at 390 px |
| `admin-mock-live-next-model.test.mjs`: `.mlv-clock.is-stale` in the stylesheet | `verify-admin-mock-live-flow.mjs`: the clock text stays frozen and the risky buttons are disabled on a stale snapshot (existing check) |
| `admin-mock-exams-next-model.test.mjs`: `min-height:44px`, `@media(max-width:600px)`, `:focus-visible`, reduced motion in `admin-mock-exams-next.css` | `verify-admin-mock-exams-flow.mjs`: controls 44 px tall, focus ring, no sideways scroll at 390 px, measured on the page |
| `mock-live-console-boot.test.mjs`: "Collect is offered while a section runs, and not during the break" | R, same name |
| `mock-admin-done-exam-toggle.test.mjs`: the two "drops the toggle" checks | R "has no reopen control on a finished exam, but still closes one left open", for the live room and for the exam list |
| `mock-cockpit-consolidation.test.mjs`: `{!embedded && <>` for `mock-exams` and `mock-live` | R "drops the page header and the steps only inside the console frame", for both pages |
| `mock-reassign-warning.test.mjs`: "a persistent warning in the dialog" | R "names the students kept on the old assignment and those not refreshed, in one lasting warning" |
| `mock-pacing-unknown-order.test.mjs`: "cleared saves get their own marker" | R, same name; `verify-admin-mock-live-flow.mjs` counts the marker in a browser |

`/admin/mock-reviews` and its score report moved last. The step bar of the exam pages is one component again (`mock-workflow.tsx`). Replacements marked V are in `frontend/tests/react/admin-mock-reviews-v2.test.tsx`; F is `frontend/tooling/verify-admin-mock-reviews-flow.mjs`:

| Retired source check | Replacement |
|---|---|
| `admin-mock-reviews-next-behavior.test.mjs`: the layout loads `admin-mock-reviews-next.css`; `@media` widths, `.mrr-band-grid`, `.mrr-report-grid`, `.mrr-report-retest` in that file | F measures the list, the record and the report at 1440, 1024, 768 and 390 px, 44 px controls at 390 px, the focus ring, and dark ink on paper when printing from dark mode; `verify-admin-route-group-flow.mjs`: no page stylesheet of its own |
| `admin-mock-reviews-next-behavior.test.mjs`: `Dialog open={Boolean(releaseTarget)}` | V "releases only the reviewed rows, with or without an essay, after a question" |
| `admin-mock-reviews-next-behavior.test.mjs`: the three MOCKLRONLY-0104 checks | V "is offered only on an eligible row without a review, and needs a reason" and "keeps the dialog and the reason after a failure, and closes it on a conflict" |
| `mock-review-roster-status.test.mjs`: the status cell, its labels and who can be released | V "shows the review status of each row, whatever the claim flag says" and "releases only the reviewed rows…" |
| `mock-review-roster-status.test.mjs`: `.mrr-status.is-released` in the stylesheet | F: a released row has its own colour |
| `mock-roster-retest-picker.test.mjs`: the release button's source has no `EssayId` | V "releases only the reviewed rows, with or without an essay, after a question" |
| `mock-roster-retest-picker.test.mjs`: the bulk-release dialog source matches `Công bố ${...} kết quả?` and `cần quy trình thu hồi riêng` (mục 845 · D-1071) | V "releases only the reviewed rows, with or without an essay, after a question" opens the dialog, checks `Công bố 1 kết quả?` and the new copy (`Sau khi công bố, ứng dụng chưa có chỗ sửa điểm. Hãy xem lại band trước khi bấm.`), and asserts no `thu hồi` wording |
| `mock-cockpit-consolidation.test.mjs`: `{!embedded && <>` for `mock-reviews` | V "drops the page header and the steps only inside the console frame" |
| `back-nav-origin.test.mjs`: the back control's `<a className="adm-btn-secondary">` markup | V "prints only a settled result, and names the skills to sit again" checks the rendered link and its address |
| `admin-mock-reviews-next-behavior.test.mjs`: the text `openDetail(id, activeSkill)` after a mutation (item 838) | `frontend/tests/react/admin-mock-reviews-keep-draft-838.test.tsx`: every save rereads the record, keeps the typed text on failure, and "Kiểm tra lại" judges the save whose reread failed |
| `mock-roster-bulk-claim-bands.test.mjs`: `setReleaseTarget({ kind: 'bulk', ids: actionRows(['reviewed'])`; `mock-roster-retest-picker.test.mjs`: `disabled={!actionRows(['reviewed']).length \|\| Boolean(busy)} onClick={() => setReleaseTarget({ kind: 'bulk'` (mục 1057) | V (`frontend/tests/react/admin-mock-reviews-v2.test.tsx`): release dialog opens only for reviewed rows, confirmation title and non-reversible copy; band mismatch behavior in `frontend/tests/react/admin-mock-reviews-band-mismatch-1057.test.tsx` |

## SPEAKING-ROOM-REENTRY-1 — the Speaking room flag is checked by behaviour

| Existing check | Disposition |
|---|---|
| `frontend/tests/practice-exam-room-events.test.mjs`: the boot source contains `examRoomEnabled(` once | Retired: the boot now also reads the flag before the first paint, to hide the site menu. `frontend/tests/react/practice-session-reentry.test.tsx` renders the page with the flag on and off and checks the `examRoomMode` value that the player receives |

## Content with answer keys leaves the public repository — 2026-12-23 (item 718)

Tests that read the real papers now use invented ones of the same shape; checks of the real text itself retire here, because the private content repo owns that text:

| Retired check | Replacement |
|---|---|
| `backend/tests/test_reading_t1_editorial_fixes.py` (approved stems and keys of Reading Test 1) | None in this repo: it pinned the real answers. The grading of accepted and rejected answers stays covered by `backend/tests/test_reading_validator_f1_f2.py` and `test_reading_phase_b_grader.py` |
| `backend/tests/test_reading_test2_unpublished.py` "AVR-READ-002 seed ships unpublished" | `backend/tests/test_reading_unpublished_test.py`: an unpublished file imports as draft, the list omits it, direct routes answer 404 |
| `backend/tests/test_reading_{l1,l2,l3,phase_b_grader,validator_f1_f2}.py` over `backend/content/reading/*.md` | Same files, over `backend/tests/reading_samples.py` |
| `backend/tests/test_reading_expansion_authoring.py`, and `test_reading_practice_support.py` "authored content packet is revision bound" | None in this repo: both checked the finished 2026-10 packages and their authoring scripts, which moved with the content |
| `backend/tests/test_vocab_context_links.py` "current glossary has no honest match" | None: it listed the glossary terms of the moved files; the catalog checks in the same test stay |
| `frontend/tests/sprint-20-14e-summary-instruction.test.mjs` "seed migration to flowing summary shape" (source regex) | `backend/tests/test_reading_l3.py` "full test file parses and validates clean", whose samples use one flowing summary with and without a word bank |
| `frontend/tests/react/reading-practice-support.test.tsx` and `frontend/tooling/verify-reading-detail-flow.mjs` over the real core articles | Same files, over `frontend/tests/fixtures/reading-practice-sample.mjs` |
| `frontend/tests/fixtures/reading-admin-canonical-solutions.json` with two real questions | Same file and tests, with two invented questions |
| `backend/tests/test_exam_service.py` "seed exam content valid and KP links resolve" over `backend/content/exams/*.md` | Same file, "exam file is valid and its KP links resolve", over one invented exam |

The grammar quiz banks leave the public repository (item 717). The service accepts a bank only by the hash of its bytes, so `backend/tests/grammar_bank_samples.py` writes an invented bank for each of the 93 approvals and moves the approved hashes to it, in the service and in the migrations a test applies. Whether a real bank matches its real hash is still checked by the service on every publication.

| Retired check | Replacement |
|---|---|
| `backend/tests/test_grammar_quiz_banks.py` over `docs/grammar-quiz-banks/G-*.md` | Same file: the gate script passes a complete invented bank and reports seven kinds of broken bank. Editors run the script on the real banks in the private repo |
| `backend/tests/test_grammar_item_labels.py` "labels JSON matches docs" | Same file: invariants of the committed labels, and generation and drift on an invented bank |
| `backend/tests/test_grammar_quiz_revision_source.py` "reviewed stative answer identity", `backend/tests/test_grammar_stative_quiz_semantics.py` | None in this repo: both pinned real answers. Boolean storage and grading stay covered by `test_grammar_quiz_revision_source.py` "every reviewed code passes the real parser" and `test_quiz_service.py` |
| `backend/tests/test_grammar_quiz_followup_codes.py` "v3 source is v2 plus exactly the approved lines" | Same file, "second review changes exactly the approved fields" |
| `backend/tests/test_grammar_{quiz_revisions,quiz_revision_boundary,quiz_revision_routes,audit_publication,quiz_policy_boundary}.py` over the real banks | Same tests over invented banks |
| `frontend/tests/grammar-audit-engine.test.mjs` (90 real banks) | `frontend/tests/grammar-exact-form-engine.test.mjs`: the same engine and credit checks for every question of 12 complete banks |
| `frontend/tests/grammar-exact-form-engine.test.mjs` "wire is the byte-exact real parser export" | Same file, "each bank keeps the hash of its own source and one meta" |

The sample papers for the import screens leave the public repository (item 719). The files under `frontend/public/templates/` keep their names and format, but the questions are invented.

| Retired check | Replacement |
|---|---|
| `backend/tests/test_listening_{fulltest_import,mini_test,fulltest_encoding}.py`, `test_dictation_units_no_words.py`, `test_reading_prose_import.py` over `docs/content-samples/` | Same files and assertions over the invented templates in `frontend/public/templates/`, which admins download |
| `backend/tests/test_web_readiness_all_types.py` over three real Listening papers | Same file: one invented section each for the flow-chart, matching and mixed multi-select types, with 0 unknown blocks |
| `backend/tests/test_reading_content_format_v2_examples.py` over three real worked examples | Same file and assertions over the invented files in `backend/tests/reading_samples.py` |
| `frontend/tests/sprint-20-13a-standards-fidelity.test.mjs` "Gold reference is in the cluster docs" (source regex over an HTML file with a real paper) | None: the file is in the private content repository |

The Speaking bank, the Writing batch and the Vocabulary pilot leave the public repository (item 719). `backend/tests/practice_bank_samples.py` builds invented ones with the same shape; checks about the real content run in the private content repository.

| Retired check | Replacement |
|---|---|
| `backend/tests/test_reviewed_speaking_bank.py`, `test_import_speaking_bank_admin.py` over the real bank | Same importer and build checks over an invented bank, plus a build that stops when a topic has no edited prompts |
| `backend/tests/test_import_writing_prompts.py`: scope, image list, seed quotes, retired place names and review flags of the real batch | None here: they check the content, not the importer. Every validator, planning and storage check stays, over an invented batch |
| `backend/tests/test_vocab_units.py`, `test_vocab_context_links.py`, `test_vocab_speaking_recommendations.py`: counts, probes and signal states of the real pilot | Validator, grader and signal-matching checks over an invented pilot |

Fixtures captured from live papers now hold invented words in the same structure: same keys, question numbers, slots, option letters, hashes and timings. The tests over them keep their assertions, with the new wording.

| Retired check | Replacement |
|---|---|
| `backend/tests/test_listening_source_editorial.py` over the real revision file | Same checks, with an invented revision bound to the fixture by the same digest |
| `backend/tests/test_mock_remaining_content_repairs.py` wording of the authored solution steps | Same file: the solution keeps its paragraph, excerpt, steps and trap analysis |

The admin Reading preview reads its rows off the event loop (items 819 and 820), so the source regex over that route no longer matches.

| Retired check | Replacement |
|---|---|
| `frontend/tests/sprint-20-15-admin-reading-mgmt.test.mjs` "admin GET /tests/{test_id} returns answer keys (NOT stripped)" (source regex over the selected columns) | `backend/tests/test_reading_admin_mgmt.py::test_admin_preview_returns_test_with_answer_keys`: calls the route with a fake that returns only the selected columns, and checks both the answer and the explanation |

## Mock review desk for short exams (D-1630, item 1241) — "Không áp dụng" checked by rendering

| Retired source check | Replacement |
|---|---|
| `frontend/tests/admin-mock-reviews-next-behavior.test.mjs`: the component text contains `row.writingNotApplicable ? 'Không áp dụng' : writingText(row.writing)` | `frontend/tests/react/admin-mock-reviews-short-exam-1241.test.tsx`: renders the roster with `writing_not_applicable: true` and checks that "Không áp dụng" shows and the word counts do not |

## Admin reports v2 hidden table & mobile label checks — 2026-12-23 (Mục 670 / D-799)

Both screens now apply CSS-module visually-hidden rules (`.srTable` and `.mobileLabel`) instead of relying on retired legacy stylesheets. Per `TESTPOLICY-0057`, the two stale source regexes were retired and replaced by executed geometry checks in the Playwright verify scripts:

| Retired source check | Replacement (executed browser check) |
|---|---|
| `frontend/tests/admin-reading-attempts-next-behavior.test.mjs` `/className="ara-sr-table"/` | `frontend/tooling/verify-admin-reading-attempts-flow.mjs` asserts `.ara-sr-table` width `<= 1px` at `390px` and `1280px` |
| `frontend/tests/admin-usage-next-behavior.test.mjs` `/className="aus-mobile-label">Phiên nói \(xong \/ mở\)/` | `frontend/tooling/verify-admin-usage-flow.mjs` asserts all row mobile-label spans (`.aus-table tbody td > span:first-child`) width `<= 1px` at `390px` and `1280px` |

## Class assignment due-extend and reopen missing-student notice — 2026-12-25 (CLASS-DUE-EXTEND-BACKFILL-1 / D-1183)

Changing a due date or reopening an assignment now combines the audit-log warning and the missing-student backfill notice in the single `StatusBanner` via `applyWriteBanner`. Per `TESTPOLICY-0057`, the two source regexes that pinned the old inline calls were retired (not loosened) and replaced by executed React Vitest tests:

| Retired source check | Replacement (`frontend/tests/react/admin-class-due-extend-backfill-911.test.tsx`, renders `AdminClassHomework`) |
|---|---|
| `frontend/tests/admin-action-log.test.mjs` (`admin-class-homework.tsx` `audit_logged === false` banner regex) | "keeps both audit-log warning and missing-student notice in the single banner when both occur" |
| `frontend/tests/admin-due-date-edit.test.mjs` (`saveDue` `setDueEditor(null); await canonicalMutation(...)` regex) | "closes dialog, reloads list, shows missing count, and opens backfill dialog to submit POST /backfill" & "shows normal success copy when missing_students is 0" |

## Writing settle-before-close + instructor regrade reopen (items 1231 & 647, D-1601) — 2026-12-29

When `reopen_review_after_regrade` fails during post-grade settlement, the job now stays `running` (instead of closing as `completed`) so the sweep retries reopening the instructor review row (`523-1231.diff`).

| Previous check (item 647) | Replacement |
|---|---|
| `backend/tests/test_instructor_regrade_647.py::test_bg_regrade_reopen_error_is_logged_and_does_not_fail_job`: expected job status `completed` on reopen failure | Same file: expects job status `running` so the sweep retries the reopen cleanly |
