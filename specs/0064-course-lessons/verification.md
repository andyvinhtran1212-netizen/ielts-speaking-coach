# Verification

## Requirement coverage

Mọi PR cài đặt `T18, T28, T19a, T19b, T29` đã merge vào `staging` (đối chiếu trên `staging@462a5bef23ab`), nên bằng chứng kiểm thử tự động (`pytest` unit, `node --test`, `vitest`) ở bảng dưới chuyển sang `PASS`. **Lưu ý bắt buộc:** áp **migration `506` trên staging**, chạy **`import_course_lessons.py --execute`** trên staging và **kiểm thử live `NT` trên staging (Kịch bản 1–6 + ảnh 1280/390)** đều đang **`CHƯA ÁP / Red Zone`** (spec giữ `status: approved`, chưa kết luận nghiệm thu live).

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-040 | kind=test; ref=frontend/tests/react/course-lesson-page.test.tsx (34 passed) + frontend/tests/react/lesson-body.test.tsx (13 passed) + backend/tests/test_course_learner.py + frontend/tests/course-learner-model.test.mjs (T19b #2821/#2826/#2859; staging journey 1 CHƯA ÁP / Red Zone) | PASS |
| FR-041 | kind=test; ref=frontend/tests/react/video-player.test.tsx (7 passed) + frontend/tests/course-learner-model.test.mjs + frontend/tests/post-migration-security-headers.test.mjs (`COURSELESSON-0064 T19a` #2779, frame-src youtube-nocookie.com) + backend/tests/test_course_learner.py (staging journey 2 CHƯA ÁP / Red Zone) | PASS |
| FR-042 | kind=test; ref=backend/tests/test_course_learner.py (403 required/expired no leak, 503 on has_course_access error) + frontend/tests/course-learner-model.test.mjs + frontend/tests/react/course-lesson-page.test.tsx | PASS |
| FR-044 | kind=test; ref=backend/tests/test_course_outline.py + backend/tests/test_courses_public_api.py (`public_outline` + `_outline_for`, 0 published → null, no body_md/video_ref leak; staging journey 6 CHƯA ÁP / Red Zone) | PASS |
| FR-045 | kind=test; ref=backend/tests/test_course_outline.py + backend/tests/test_course_learner.py (done/current/next/todo, coming_soon, next_lesson adapter to 0063) | PASS |
| FR-046 | kind=test; ref=backend/tests/test_course_learner.py + backend/tests/test_course_learner_postgres.py (unit PASS; 16 PG17 cases skip locally without PostgreSQL, guarded by CI PG17 shard; monotonic max, 0.9 threshold, reading/private_host completed) | PASS |
| FR-047 | kind=test; ref=backend/tests/test_import_course_lessons.py + backend/tests/test_course_lesson_zip_import_1450.py + backend/tests/test_course_lesson_zip_import_postgres_1450.py + frontend/tests/react/admin-course-lesson-import-1450.test.tsx (dry-run no writes, --execute idempotent, duplicate lesson_no abort, flags preserved; 1450 adds safe .zip upload, YAML guard, plan_hash 409, and import dialog; PG17 cases skip locally without TEST_PG_URL; staging `--execute` CHƯA ÁP / Red Zone) | PASS |
| FR-048 | kind=test; ref=backend/tests/test_admin_course_lessons.py + backend/tests/test_admin_course_lessons_postgres.py + backend/tests/test_course_product_open_lessons_1448.py + backend/tests/test_migration_506_course_lessons.py (unit + static PASS; 1448 adds admin detail, bulk publish, sell-check, and open-product lesson guard; PG17 cases skip locally without TEST_PG_URL; staging migration 506 CHƯA ÁP / Red Zone) | PASS |
| FR-049 | kind=test; ref=backend/tests/test_course_preview.py + frontend/tests/course-preview-proxy.test.mjs + frontend/tests/react/course-preview-page.test.tsx (6 passed) + frontend/tests/react/course-preview-href.test.tsx (6 passed) + frontend/tests/react/course-preview-ssr.test.tsx (1 passed) (T29 #2834/#2840/#2854; live staging 1280/390 NT CHƯA ÁP / Red Zone) | PASS |

## Đối chiếu PR & chạy kiểm thử tươi (`staging@462a5bef23ab`)

- **PR đã vào `staging` (`COURSELESSON-0064`):** `#2468` (`a9abadf48` spec readiness), `#2620` (`4d76f1f64` migration 506 reserve), `#2787` (`54084e599` T18 migration 506 SQL + rollback, chưa áp staging), `#2779` (`00c0915a1` T19a CSP `frame-src`), `#2806` (`842021ea7` T28 import + admin flags) + `#2812` (`0b94a6100` Low fixes), `#2821` (`89de929ae` T19b backend API + outline), `#2826` (`995b9fade` T19b frontend lesson + video player) + `#2836` (`8882ba85e` Low fix), `#2834` (`a0246926c` T29 preview API), `#2840` (`7ab48e011` T29 preview page), `#2859` (`95b9bd32f` `renderLessonBody` + tests), `#2854` (`a6ab1d6ec` preview server-to-server bypass).
- **Chạy tươi trên `staging@462a5bef23ab` (2026-12-03):**
  - Backend `pytest`: `tests/test_course_preview.py`, `test_migration_506_course_lessons.py`, `test_course_learner.py`, `test_course_outline.py`, `test_admin_course_lessons.py`, `test_import_course_lessons.py`, `test_courses_public_api.py`, `test_admin_course_lessons_postgres.py`, `test_course_learner_postgres.py` → **`162 passed, 34 skipped`** (`34 skipped`: `Local PostgreSQL unavailable` trên 12 ca `test_migration_506_course_lessons.py`, 6 ca `test_admin_course_lessons_postgres.py`, 16 ca `test_course_learner_postgres.py`; các ca này chạy qua PostgreSQL 17 thật trên CI shard `Tests / Backend PG17`).
  - Frontend `node --test`: `tests/post-migration-security-headers.test.mjs`, `tests/course-learner-model.test.mjs`, `tests/course-preview-proxy.test.mjs`, `tests/gate-f-asset-inventory.test.mjs` → **`49 passed, 0 failed, 0 skipped`**.
  - Frontend `vitest`: `tests/react/course-preview-href.test.tsx` (`6`), `course-preview-page.test.tsx` (`6`), `course-preview-ssr.test.tsx` (`1`), `lesson-body.test.tsx` (`13`), `video-player.test.tsx` (`7`), `course-lesson-page.test.tsx` (`34`) → **`6 passed (6 files) / 67 passed (67 tests)`**.
- **Ranh giới Red Zone / Chưa nghiệm thu live:** **Migration `506` (`506_course_lessons.sql`) trên staging, lệnh nạp thử `import_course_lessons.py --execute`, và kiểm thử live `NT` trên `https://staging.averlearning.com` (Kịch bản 1–6 + ảnh 1280/390) hiện `CHƯA ÁP / Red Zone`**, chờ anh Andy duyệt áp migration `506` trên staging.

## Kịch bản staging

Dùng tài khoản QA, một sản phẩm online thử và 3 bài nội dung giả, nạp bằng script từ thư mục mẫu. Không dùng khoá hay học viên thật.

1. **Mở bài bất kỳ.** Given QA có quyền khoá thử, chưa học bài nào. When mở bài 3. Then trang mở, breadcrumb đúng, bài 3 `current` ở Lộ trình.
2. **Tiếp tục xem.** Given QA xem bài 1 tới 2:30, tua lùi 1:10, rời trang. When mở lại. Then video tiếp từ khoảng 1:10; tải lại cho cùng vị trí.
3. **Không có quyền.** Given tài khoản QA thứ hai không có quyền. When mở link bài. Then thấy câu báo và "Xem khoá"; Network không có `body_md`.
4. **Sắp có.** Given khoá thử chưa bật `is_published` bài nào. When mở Lộ trình và trang khoá công khai. Then thấy "Bài học của khoá sắp có"; trang khoá không có số bài.
5. **Học thử.** Given bật `is_preview` cho bài 1, cờ `AVER_PUBLIC_COMMERCE` bật trên staging. When khách mở `preview_href`. Then thấy bài 1; đổi mã bài trong URL sang bài 2 thì 404; đăng nhập QA có quyền thì được chuyển sang `/course/learn/...`.
6. **Số bài trên trang khoá.** Given bật `is_published` cả 3 bài. When gọi `GET /api/courses/<slug>`. Then `lesson_count = 3`, `chapters` không có `body_md`.

## Contract evidence

- **OpenAPI và type drift:** route mới sinh vào `frontend/types/api.d.ts` cùng PR T19b, T29, T28. CI kiểm bằng `git diff --exit-code`.
- **Tương thích ngược:** `_outline_for` vẫn trả `null` khi chưa có bài published, giữ đúng hình JSON của G04.

## Data evidence

- **Migration/schema query:** trên staging sau khi áp, chạy truy vấn chỉ đọc `SELECT table_name, row_security FROM information_schema.tables t JOIN pg_class c ON c.relname=t.table_name WHERE table_schema='public' AND table_name IN ('course_lessons','course_lesson_progress');` và `SELECT policyname, roles, cmd FROM pg_policies WHERE tablename IN ('course_lessons','course_lesson_progress');`.
- **Trạng thái ngay sau thao tác so với tải lại trang:** tải lại trang bài cho cùng vị trí phát và cùng trạng thái "Đã xong" (kịch bản 2).

## UI evidence

- **Viewports, theme, cách nhập:** chụp 390px, 820px, 1280px ở cả chế độ sáng và tối cho trang bài giảng và trang bài thử; điều khiển trình phát và "Bài sau" bằng bàn phím.

## Release evidence

- **Staging SHA và checks:** ghi SHA staging sau mỗi lần merge, kèm kết quả CI tích hợp và Staging E2E đúng SHA đó.
- **Production verification:** sau khi promote, chỉ đọc. Gọi `curl -sI https://www.averlearning.com/course/learn/X/Y` (chưa đăng nhập thì chuyển hướng đăng nhập) và xem header CSP có `frame-src`. Không nạp bài, không bật cờ.
