# Implementation plan

## Architecture impact

Phần E của GOI-11. Các file và module ở mục Data and contracts. Ràng buộc riêng của gói (mục 8):

- Không sửa migration cũ; mọi thay đổi CSDL là migration mới trong dải 470–479 (472 không dùng). Gói này không sửa 381–388 của G04 và 440–451 của G09.
- Không viết mã gửi thư đơn, không dựng bảng công bố phía giáo viên, không dựng lối vào chấm thử trên trang công khai: ba việc đó thuộc G04, G09-T30, G05-T21.
- Không đổi cách chấm, điểm lưu, hay đường admin của bài kiểm tra; phần E chỉ đổi ai đọc được gì.
- Ở chế độ công bố, che ở giao diện không bao giờ là đủ: mọi trường ở 5.5.4 phải vắng khỏi phản hồi máy chủ; test 5.5.5 là cổng merge của T22.
- Mọi cờ mới mặc định tắt (`notifications_enabled`, `notification_emails`); production không bật cờ nào trong gói; `free_trial_enabled` theo rollout 0047.
- Không ghi email, tên, số tiền, mã đơn, nội dung bài vào log hay vào `params` của thông báo (trừ `order_code` trong `params` thông báo đơn của chính chủ đơn — cần để mở đúng đơn; không ghi vào log).
- Câu chữ: "giáo viên", "Đơn đăng ký", "Học phí", "Thanh toán", "Đăng ký khoá", "Đăng ký lại"; không "mua", "bán", "giá", "đơn hàng"; xưng "bạn"; full test tiếng Anh, bài kiểm tra của khoá tiếng Việt; không emoji; không "0/0", không band ở bài kiểm tra.
- Không gọi AI trả phí trong test; không gửi thư thật; không thao tác dữ liệu production.
- Không viết test kiểu đọc mã nguồn so chuỗi; riêng `brand-favicon.test.mjs` đã tồn tại được sửa có chủ ý, và `build-brand-assets.mjs --check` là kiểm tài sản sinh, không phải test mã nguồn.

## Data and contracts

Gói mục 5.5, chép từ GOI-11 rồi **sửa theo spec này** (spec này thắng khi hai bản lệch, ví dụ `p_actor_user_id` thay `p_actor_id`; sửa đổi 1 theo verifier 02/12/2026, phiếu H95). Số dòng của mã trích dẫn dưới đây là gợi ý theo bản 18/11 và đã lệch; người thực thi tìm theo **tên hàm**, không theo số dòng.

### 5.5 Phần E — Luồng trả điểm bài kiểm tra của khoá

#### 5.5.1 Mô hình
- Một "bài kiểm tra" = một `class_assignments` `skill='course'`, `content_config.completion_mode='single_attempt'`, bộ đề trắc nghiệm thuần (ràng buộc hiện có dòng 975–988 của `admin_class_assignments.py`). Một lượt của một học viên = một `class_assignment_items` (UNIQUE theo bài giao + học viên). Làm bù/làm lại = **bài giao mới** cùng bank cho đúng người được chọn (đã có `student_ids`), nối bằng `retake_of`; không nhét lượt thứ hai vào cùng item, vì các RPC bài có giờ (mig 270, 276, 279, 280, 284, 285) đều giả định một item một lượt.
- Điểm chính thức của một lượt: `course_verdict` ghi khi nộp (đã có). Theo verifier 02/12, cột `class_assignment_items.score` lưu **tỉ lệ phần trăm** (`combined_pct`), không phải `correct/total`; khối `result` ở 5.5.6 lấy `correct` và `total` từ `mastery.attempts` của lượt (người thực thi xác nhận trước khi viết). Gói này **không** đổi cách chấm, chỉ đổi **ai được đọc gì, lúc nào**.

#### 5.5.2 Phân tách migration bước 2: `473`, `522` (tạm), `523` (tạm)

> **Số migration tạm (`522`, `523`) — kiểm lại trước khi mở PR:** Trên `origin/staging@b76953b26`, số cao nhất trong `backend/migrations/` là `516`; dải `517–520` được nhắc cho PR CI-only khác; số `521` đã dùng cho mục `727` (`521_content_versions.sql`). Vì vậy bảng `course_result_releases`, các trigger khoá chế độ và phần sửa `fn_account_erase_learner` được đặt ở số tạm `522` và `523` thuộc khối dự phòng `500–999` (phụ thuộc `504`/`514`, lớn hơn `473` nên không thể nằm trong `473` theo quy tắc `backend/migrations/README.md`). Bắt buộc kiểm lại `backend/migrations/`, `register.tsv`, `forward-policy.tsv` và mọi PR đang mở ngay trước khi mở PR.

**Migration `473` — `backend/migrations/473_course_test_release_schema.sql`** (nhóm `pending_feature course_test_release`, khối G11 `470–479`): **chỉ** giữ 10 cột mới trên `class_assignments` (kèm CHECK và FK tự trỏ `retake_of`) và khối thu quyền đọc thẳng (`quiz_attempts_select`, `quiz_sessions_select`, và `quiz_word_stats_select` nếu tồn tại). Không tạo bảng `course_result_releases`, không tạo trigger phụ thuộc `504`/`514`.

**`class_assignments` (sửa, mọi cột NULL để bài cũ không đổi):**

| Cột | Kiểu | Ràng buộc · nghĩa |
|---|---|---|
| result_release_mode | text | NULL CHECK IN (`immediate`,`teacher_release`); NULL = như `immediate` |
| release_default_level | text | NULL CHECK IN (`score`,`score_correctness`,`full`); mức gợi ý sẵn ở bảng công bố |
| release_scheduled_at | timestamptz | NULL; hẹn công bố cả lớp |
| release_schedule_level | text | NULL, cùng CHECK; `(release_scheduled_at IS NULL) = (release_schedule_level IS NULL)` |
| release_expected_at | timestamptz | NULL; giờ dự kiến chỉ để hiển thị khi không hẹn |
| release_mode_locked_at | timestamptz | NULL; đặt ở lần nộp đầu tiên |
| opens_at | timestamptz | NULL = mở ngay khi bài hiện (`publish_at`); bắt đầu được từ mốc này |
| late_until | timestamptz | NULL; CHECK `late_until IS NULL OR (due_at IS NOT NULL AND late_until > due_at)` |
| retake_of | uuid | NULL FK `class_assignments(id)` ON DELETE RESTRICT; CHECK `retake_of <> id` |
| retake_kind | text | NULL CHECK IN (`makeup`,`retake`); `(retake_of IS NULL) = (retake_kind IS NULL)` |

CHECK thêm: `result_release_mode IS NULL OR (skill = 'course' AND content_config->>'completion_mode' = 'single_attempt')`.

**Migration `522` (tạm) — `backend/migrations/522_course_result_releases.sql`** (nhóm `pending_feature course_test_release`, sau `473`, `504`, `514`): tạo bảng `course_result_releases`, ràng buộc/RLS (`ENABLE ROW LEVEL SECURITY`, không dùng `FORCE`)/grants, trigger chỉ-ghi-thêm (có lối hẹp xoá học viên qua `fn_account_erasure_row_allowed` và lối hẹp FK `SET NULL` cho `released_by`), trigger `BEFORE INSERT`, và các trigger khoá chế độ (`trg_course_release_mode_lock`, `trg_course_release_lock_on_submit`).

**Migration `523` (tạm) — `backend/migrations/523_account_erasure_course_result_releases.sql`** (nhóm `pending_feature account_data_rights`, sau `500`, `504`, `513`, `514`, `522`): `CREATE OR REPLACE public.fn_account_erase_learner` trên **đúng thân hàm `514`** (KHÔNG dùng `504` hay `513`, để giữ nguyên khối che `email`/`name`/`ip_hash` trên `contact_messages`), thêm một khối xoá `public.course_result_releases` theo `student_id = ANY(student_ids)` **trước** vòng lặp `p_plan -> 'delete'` (nên luôn chạy trước `class_assignment_items`).

**`course_result_releases`** (chỉ ghi thêm):

| Cột | Kiểu | Ràng buộc |
|---|---|---|
| id | uuid | PK |
| assignment_id | uuid | NOT NULL FK `class_assignments(id)` ON DELETE RESTRICT |
| item_id | uuid | NOT NULL FK `class_assignment_items(id)` ON DELETE RESTRICT |
| student_id | uuid | NOT NULL FK `students(id)` ON DELETE RESTRICT |
| level | text | NOT NULL CHECK IN (`score`,`score_correctness`,`full`) |
| level_rank | smallint | NOT NULL CHECK IN (1,2,3); khớp `level` (CHECK) |
| source | text | NOT NULL CHECK IN (`manual_class`,`manual_learner`,`schedule`) |
| note | text | NULL ≤ 2000 (nhận xét giáo viên, học viên đọc được) |
| released_by | uuid | NULL FK `users(id)` ON DELETE SET NULL (NULL khi `schedule`, hoặc khi nhân viên công bố đã bị xoá tài khoản) |
| request_key | text | NOT NULL; `UNIQUE (item_id, level_rank)` (một dòng mỗi mức), `UNIQUE (request_key, item_id)` |
| created_at | timestamptz | NOT NULL DEFAULT now() |

Trigger: BEFORE INSERT từ chối khi đã có dòng của item với `level_rank >= NEW.level_rank` (`release_level_not_higher`), khi item chưa `submitted_at` (`not_submitted`), khi bài giao không phải `teacher_release` (`not_release_mode`); BEFORE UPDATE/DELETE/TRUNCATE → `course_result_releases_append_only`, **trừ lối hẹp xoá tài khoản** (câu #19, đã trả lời): khi `public.fn_account_erasure_row_allowed(to_jsonb(OLD))` là true (cơ chế có sẵn từ mig 504/513/514, SA-2 trên #2600: hàm đóng dấu `erasing_xact = pg_current_xact_id()` vào dòng yêu cầu xoá đã khoá, nên **chỉ giao dịch đang xoá đúng học viên đó** qua được; biến phiên `aver.account_erasure_user` chỉ là gợi ý rẻ, không phải khoá: ai cũng `set_config` được, vì vậy trigger **không** dựa vào một biến phiên mới) thì DELETE dòng của học viên đó được qua; chỉ cho qua khi `student_id` của dòng thuộc người đang bị xoá, TRUNCATE vẫn luôn bị chặn. Test PG17: đặt biến phiên ngoài giao dịch xoá không mở được lối này. Khoá ngoại `item_id`, `assignment_id`, `student_id` giữ `ON DELETE RESTRICT`; hàm xoá tài khoản xoá dòng công bố của học viên **trước** `class_assignment_items`. `released_by` (giáo viên hoặc admin công bố) là con trỏ tới **nhân viên**, không thuộc việc xoá học viên (`account_erasure.py` từ chối tài khoản nhân viên): FK giữ `ON DELETE SET NULL`, và lệnh UPDATE do chính khoá ngoại sinh ra được trigger cho qua **chỉ khi** đủ ba điều kiện: nó chỉ đổi `released_by` từ có giá trị sang `NULL`, mọi cột khác giữ nguyên, **và** người công bố cũ (`OLD.released_by`) không còn trong `public.users` (khoá ngoại `SET NULL` chạy sau khi dòng `users` đã bị xoá, nên điều kiện này xác thực chính việc xoá nhân viên và không dựa vào biến phiên; một UPDATE thường đặt `released_by = NULL` khi người đó còn tồn tại vẫn bị chặn). DELETE dòng công bố vẫn chỉ qua `fn_account_erasure_row_allowed` cho đúng học viên đang bị xoá. Đây là làm rõ, không đổi lời anh Andy ở câu #19. Migration riêng (xin số khi viết; SA bắt buộc; `forward-policy.tsv` nhóm `account_data_rights`, sau 514) sửa `fn_account_erase_learner` để xoá dòng công bố của học viên trước item; `account_data_inventory.py` phân loại `course_result_releases.student_id` = xoá, và phân loại `released_by` = `staff_actor` (loại đã có trong inventory: học viên không giữ nên xoá học viên không đụng tới). Test PG17 thêm: xoá một `users` giáo viên đã công bố thì thành công và `released_by` thành `NULL`, các cột khác không đổi; UPDATE đổi cột khác, đổi `released_by` sang giá trị khác, hoặc đặt `released_by = NULL` khi người công bố còn tồn tại vẫn bị chặn; điểm của các học viên khác do giáo viên đó công bố còn nguyên.

**Khoá chế độ:** trigger `trg_course_release_mode_lock` BEFORE UPDATE OF `result_release_mode` ON `class_assignments`: `OLD.result_release_mode IS DISTINCT FROM NEW.result_release_mode` và (`OLD.release_mode_locked_at IS NOT NULL` hoặc tồn tại item của bài có `submitted_at`) → `RAISE EXCEPTION 'release_mode_locked'`. Trigger AFTER UPDATE OF `submitted_at` ON `class_assignment_items` WHEN `OLD.submitted_at IS NULL AND NEW.submitted_at IS NOT NULL`: `UPDATE class_assignments SET release_mode_locked_at = coalesce(release_mode_locked_at, now()) WHERE id = NEW.assignment_id AND result_release_mode IS NOT NULL`. **Thứ tự khoá (một quy tắc duy nhất cho cả gói, sửa đổi 1).** Mọi giao dịch của gói khoá theo thứ tự **item → assignment** khi cần khoá cả hai, đúng 0046 FR-018 (riêng hàm công bố **không khoá tường minh dòng bài** (chỉ `FOR KEY SHARE` do khoá ngoại, lấy sau khi đã khoá mọi item): đọc dòng bài không khoá (chế độ đã bị khoá sau lần nộp đầu nên giá trị ổn định) rồi chèn dòng công bố, khoá `FOR KEY SHARE` trên item do khoá ngoại không xung đột với `UPDATE submitted_at`; vì vậy nó không bao giờ chờ assignment sau khi đã giữ item, nên không deadlock với đường nộp lẫn đường bắt đầu phiên có giờ (mig 270 `FOR UPDATE OF cai, ca, scm`, guard mig 284: các đường này khoá item rồi mới chờ assignment, còn công bố không giữ assignment để chặn chúng)); người thực thi đối chiếu với mig 270 trước khi viết và ghi kết quả vào PR. Khoá advisory của hàm công bố, hẹn giờ và job (5.5.7) luôn lấy **trước** mọi khoá dòng; đường nộp không lấy khoá advisory nên không tạo vòng. Hệ quả: (1) trigger `AFTER UPDATE OF submitted_at` chỉ chạy `UPDATE class_assignments` khi `release_mode_locked_at IS NULL` (thêm `AND release_mode_locked_at IS NULL` vào WHERE), nên chỉ lần nộp đầu của bài đụng dòng assignment, các lần nộp sau không xếp hàng; (2) `fn_course_result_release` **không** giữ `FOR UPDATE` trên `class_assignments`: đọc dòng bài **không khoá** (không `FOR SHARE`: khoá chia sẻ trên bài sẽ chặn đường bắt đầu phiên có giờ đang giữ `FOR UPDATE` trên item rồi chờ bài, trong khi chèn dòng công bố cần `FOR KEY SHARE` trên chính item đó). **Hai khoá ngầm của khoá ngoại** (mỗi dòng chèn lấy `FOR KEY SHARE` trên item và trên `class_assignments`, giữ tới hết giao dịch) **nên giao thức là: khoá mọi item thoả trước, rồi mới chèn.** Hàm chạy `SELECT id FROM class_assignment_items WHERE assignment_id = … AND submitted_at IS NOT NULL [AND submitted_at <= p_cutoff_at] ORDER BY id FOR KEY SHARE` (READ COMMITTED kiểm lại điều kiện sau khi có khoá), nhận danh sách item trả về, **sau đó** mới chèn dòng công bố cho từng item. Nhờ vậy hàm không bao giờ chờ một item sau khi đã giữ `FOR KEY SHARE` trên bài: **quy tắc cứng của gói: mọi đường khoá item trước, rồi mới khoá bài; không đường nào (kể cả đường viết sau này) được khoá bài trước item.** Đường bắt đầu phiên có giờ (mig 270 `FOR UPDATE OF cai, ca, scm`) và guard mig 284 liệt kê `cai` trước `ca` trong câu `FOR UPDATE OF`, nên theo đúng quy tắc; người thực thi không dựa vào suy đoán về kế hoạch truy vấn mà kiểm lại thứ tự này khi đọc mig 270/284 và ghi kết quả vào PR. Với quy tắc đó chỉ có hai khả năng: phiên giữ item trước (công bố chờ ở bước khoá item, chưa giữ gì trên bài) hoặc công bố giữ item trước (phiên chờ ở bước item, chưa giữ bài). Nếu một đường khoá bài trước item thì có vòng chờ thật (công bố giữ `KEY SHARE` trên item, cần `KEY SHARE` trên bài khi chèn, trong khi đường kia giữ bài và chờ item), nên đường đó phải đổi thứ tự. Thứ tự item → bài khớp đường nộp và đường bắt đầu phiên; `FOR KEY SHARE` trên item chỉ xung đột với `FOR UPDATE`, không với `UPDATE submitted_at`. Công bố tay và job dùng cùng giao thức (job gọi cùng hàm lõi), và **không bao giờ** thêm `FOR UPDATE` trên item (đó là khoá ngược assignment → item, có thể deadlock với đường nộp); (3) `fn_course_release_mode_set` khoá `class_assignments … FOR UPDATE` rồi kiểm lại `release_mode_locked_at` và sự tồn tại item đã nộp **sau khi có khoá** (READ COMMITTED chỉ thấy phần đã commit). Cạnh tranh đổi chế độ với lần nộp đầu: lần nộp đầu đặt `release_mode_locked_at` trong cùng giao dịch, trước khi `course_verdict` đọc chế độ để trả phản hồi, nên học viên đầu tiên không nhận phản hồi theo chế độ mà giáo viên vừa sửa; nếu giao dịch đổi chế độ đang giữ khoá thì lần nộp đầu chờ rồi thấy chế độ mới. Test hai kết nối (khuôn `test_account_erasure_job.py`: giữ một giao dịch mở, chờ theo `pg_locks`, không `sleep` cố định): T21 cho đổi chế độ ↔ nộp đầu; T23 (nơi có hàm công bố) cho công bố ↔ nộp, công bố ↔ công bố và công bố ↔ bắt đầu phiên có giờ (một và hai item).

**Thu quyền đọc thẳng** (chỉ khi 0046 chưa làm; kiểm bằng `select policyname from pg_policies where tablename in ('quiz_attempts','quiz_sessions')` trên PG test sau khi áp mọi migration): `DROP POLICY IF EXISTS quiz_attempts_select ON public.quiz_attempts; DROP POLICY IF EXISTS quiz_sessions_select ON public.quiz_sessions; REVOKE SELECT ON public.quiz_attempts, public.quiz_sessions FROM anon, authenticated;`. Trước khi viết, người thực thi chạy `grep -rn "from('quiz_attempts')\|from(\"quiz_attempts\")\|from('quiz_sessions')\|from(\"quiz_sessions\")" frontend/ backend/` và kiểm **cả hai chiều** các view/RPC gọi được bởi `authenticated` mà nhắc tên hai bảng này (`select … from pg_views` / `pg_proc`, tìm trong `prosrc` hoặc `definition`): (a) hàm `prosecdef=false` và view `security_invoker`, chỗ sẽ **vỡ** khi thu quyền; (b) hàm `SECURITY DEFINER` mà `has_function_privilege('authenticated', oid, 'EXECUTE')` là true, và view không `security_invoker` mà `authenticated` có SELECT, chỗ **vượt cổng** (đọc hai bảng bằng quyền chủ sở hữu). Có kết quả ở (a) hoặc (b) là **dừng** (0046 FR-017 ghi cùng điều kiện), trừ khi hàm hay view đó đã tự áp cổng. Chính sách `quiz_word_stats_select` (mig 119) cùng diện: người thực thi kiểm phiên `single_attempt` của khoá có ghi `quiz_word_stats` không (CHƯA KIỂM); nếu có thì thu quyền đọc thẳng bảng này như hai bảng trên (cùng điều kiện dừng) và đường đọc trả `quiz_word_stats` đi qua cổng (5.5.5). Kiểm thêm `course_section_submissions` không có quyền client đọc (`select grantee, privilege_type from information_schema.role_table_grants where table_name='course_section_submissions'`).

**Quyền trên bảng mới (FR-095).** `course_result_releases`: chỉ dùng `ENABLE ROW LEVEL SECURITY` (**không** dùng `FORCE ROW LEVEL SECURITY`), không tạo policy nào cho `anon`/`authenticated` (vì hàm `SECURITY DEFINER` chạy dưới quyền chủ sở hữu bảng; nếu chủ sở hữu không có `BYPASSRLS` thì `FORCE` sẽ chặn chính trigger `BEFORE INSERT` kiểm `release_level_not_higher` và lệnh xoá trong hàm `523`); `REVOKE ALL ON TABLE public.course_result_releases FROM PUBLIC, anon, authenticated, service_role;` `GRANT SELECT, INSERT ON TABLE public.course_result_releases TO service_role;` (không UPDATE/DELETE, khớp trigger chỉ ghi thêm). Hàm trigger là `SECURITY DEFINER SET search_path = pg_catalog, pg_temp`, viết tên bảng đầy đủ `public.`, và `REVOKE EXECUTE … FROM PUBLIC`. Các cột mới trên `class_assignments` không mở thêm quyền cột nào cho client.

**Điều kiện sau migration (khối `DO` cuối file `522`, sai thì `RAISE EXCEPTION`):** `relrowsecurity` của `course_result_releases` là true và `relforcerowsecurity` là false; `has_table_privilege('authenticated', 'public.course_result_releases', 'SELECT')` và `'INSERT'` là false, `anon` cũng vậy; `service_role` chỉ có `SELECT` và `INSERT` (không có `UPDATE`/`DELETE`); không có dòng `pg_policies` nào cho bảng này; mọi hàm trigger mới có `prosecdef = true` và `proconfig` chứa `search_path`. Khối `DO` cuối `473` kiểm đủ 10 cột mới trên `class_assignments`, không còn policy `quiz_attempts_select`/`quiz_sessions_select`/`quiz_word_stats_select`, và `anon`/`authenticated` không còn `SELECT` trên ba bảng đó. Khối `DO` cuối `523` kiểm `prosecdef = true`, `search_path = public, pg_temp`, quyền EXECUTE chỉ cho `service_role`, và thân hàm còn đủ `verified_contact_email`, `ip_hash = NULL`, cùng `course_result_releases`. Test PG17 của T21 chạy lại cùng các câu kiểm đó.

Rollback `backend/migrations/rollback/473_course_test_release_schema.sql`, `rollback/522_course_result_releases.sql` và `rollback/523_account_erasure_course_result_releases.sql`: **chỉ để PG test cục bộ và CI** (`473` giữ nguyên cột và quyền đã thu; `522` gỡ trigger và hàm trigger, giữ nguyên bảng và dữ liệu; `523` khôi phục thân hàm `514` và từ chối khi còn yêu cầu `'erasing'`). Rollback 474 tương tự: gỡ bốn hàm và hàm nội bộ, giữ dữ liệu. Không chạy trên staging hay production; trên môi trường thật không hạ migration (`rollout.md`).

*Đối chiếu thứ tự khoá mig 270/284 (kiểm 24/12):* `backend/migrations/270_atomic_timed_course_session_creation.sql:70` (`FOR UPDATE OF cai, ca, scm`) và `backend/migrations/284_single_attempt_course_assignments.sql:34,84` (`FOR UPDATE OF cai, ca`) đều khoá `cai` (item) trước `ca` (assignment), khớp quy tắc cứng của gói.

#### 5.5.3 Máy trạng thái (một học viên · một bài kiểm tra)

Tính ở `backend/services/course_result_release.py::course_test_state(item, assignment, releases, *, now)`, không lưu cột trạng thái. Ký hiệu: `close_at = coalesce(late_until, due_at)`; `start_at = coalesce(opens_at, publish_at, created_at)`.

| Trạng thái | Điều kiện | Học viên thấy (màn tờ KiemTraKhoa) | Chuyển tiếp |
|---|---|---|---|
| `not_open` | `now < start_at` | Màn 6 "Chưa mở": giờ mở, đếm ngược; nút Bắt đầu khoá kèm lý do | → `open` khi tới giờ (không cần tải lại) |
| `open` | `start_at ≤ now < close_at` (hoặc `close_at` NULL), `opened_at` NULL | Màn 2 trước khi làm, hộp xác nhận | Bắt đầu → `in_progress` |
| `in_progress` | `opened_at` có, `submitted_at` NULL, chưa quá mốc cắt | Màn 3 đang làm | Nộp, hết giờ, hoặc tới `close_at` (job `reap_expired_course_assessments` thu bài) → `submitted` |
| `submitted` (chỉ tức thời) | `submitted_at` có | — | `immediate`/NULL → `released` mức `full` ngay; `teacher_release` → `awaiting_release` |
| `awaiting_release` | `teacher_release`, `submitted_at` có, chưa có dòng công bố | Màn 4 "Đã nộp, chờ giáo viên công bố": giờ nộp, số câu đã làm/bỏ trống, thời lượng, giờ dự kiến = `coalesce(release_scheduled_at, release_expected_at)`; nếu `late_minutes` có: "Đã nộp trễ N phút" | Công bố/hẹn giờ → `released` |
| `released` | có dòng công bố (mức = `max(level_rank)`), hoặc chế độ `immediate` đã nộp | Màn 5/6 theo mức | Nâng mức (giữ `released`); làm lại → bài giao mới `retake` |
| `absent` | `opened_at` NULL và `close_at` có và `now ≥ close_at` | Màn 6 "Bạn chưa làm bài này": không điểm, không 0 | Làm bù → bài giao mới `makeup` |

**Đợt đầu (T21–T24, T27; sửa đổi 1).** Nhánh `absent`, `late_minutes`, `late_until` và lượt làm bù/làm lại thuộc phần hoãn (FR-071–073). Trong đợt đầu: không bao giờ trả `absent`; học viên chưa mở bài mà đã quá `due_at` nhận `open` với `due_at` đã qua, giao diện dùng cách hiển thị bài quá hạn hiện có (không điểm, không ghi 0); `late_until` = `null`, `late_minutes` = `null`, `attempt_kind` = `"initial"`, `root_assignment_id` = id của chính bài giao. Khi T25/T26 chạy thì các giá trị này mới có nghĩa.

`late_minutes = ceil((submitted_at − due_at) / 60 s)` khi `due_at` có và `submitted_at > due_at`, ngược lại NULL (phần hoãn). Một lượt nối `retake_of`: học viên xem "lượt mới nhất" theo chuỗi `retake_of` (gốc → con mới nhất theo `created_at`), lượt cũ vẫn mở được bằng đường dẫn của chính nó.

#### 5.5.4 Mức hiển thị → trường được trả cho học viên

| Trường | chưa công bố | `score` | `score_correctness` | `full` |
|---|---|---|---|---|
| trạng thái, `submitted_at`, `answered_count`, `blank_count`, `duration_sec`, `late_minutes`, giờ dự kiến | có | có | có | có |
| `correct`, `total`, `pct` (cả bài) | **không** | có | có | có |
| nhận xét giáo viên (`note` của dòng công bố mới nhất) | không | có | có | có |
| bảng theo buổi (0043: đúng/tổng, tỉ lệ, "Cần ôn" < 60%) | không | không | có | có |
| `is_correct` từng câu, đáp án học viên chọn | không | không | có | có |
| đáp án đúng, `accept`, `explain`, `why_wrong` | không | không | không | có, **và** luật mở đáp án 0046 FR-011 (sau `due_at`/`close_at` hoặc khi mọi học viên còn trong lớp đã nộp) đã thoả; chưa thoả → `answers_release_at` cho giao diện ghi "Đáp án mở sau …" |

`immediate`/NULL = cột `full` ngay khi nộp (đúng hành vi hiện tại, cộng các luật của 0046 nếu 0046 đã merge).

#### 5.5.5 Cổng máy chủ — một hàm, áp mọi đường đọc
- `course_result_release.result_gate(item_id | None, *, user_id, now) -> ResultGate(applies: bool, state, level_rank: 0..3, answers_open: bool)`; `applies=False` cho mọi phiên/item không phải bài `teacher_release` (đường cũ chạy y nguyên, không thêm truy vấn khi item không có `result_release_mode` — đọc cột cùng lượt đọc `class_assignments` sẵn có). Đọc lỗi → coi như chưa công bố (fail-closed), giống `_sealed_course_session_ids`. **Ngoại lệ duy nhất (sửa đổi 1):** lỗi do **cột chưa tồn tại** (migration 473 chưa áp trên môi trường đó; PostgREST `42703`/`PGRST204`) → `applies=False` kèm log cảnh báo, vì khi chưa có cột thì không thể có bài `teacher_release`; không làm vậy thì mã T22 lên môi trường chưa có 473 sẽ niêm phong cả bài cũ (NULL) và bài `mastery`, trái FR-074. Dù thế, 473 vẫn phải có trên môi trường **trước khi** deploy T22 (rollout.md).
- Áp ở (mỗi điểm một dòng trong `verification.md`):

| Đường | Hàm | Việc phải làm khi `applies` và `level_rank` < yêu cầu |
|---|---|---|
| `POST /api/quiz/sessions/{id}/progress` | `log_progress` → `_course_attempt_feedback` | không trả phần tử phản hồi nào (mảng rỗng, chỉ `client_id` đã lưu) |
| `PATCH /api/quiz/sessions/{id}` | `end_session` | `total_correct`, `total_wrong`, `accuracy` = `null` |
| `POST /api/quiz/course/verdict` | `course_verdict` | vẫn ghi điểm vào item như hôm nay; phản hồi bỏ `correct`, `total`, `pct`, `passed`, chỉ trả `{"state":"awaiting_release", "submitted_at", "answered_count", "blank_count"}` |
| `GET /api/quiz/course/report` | `course_answer_report` | `< 2`: `{"sealed": true, "state", …}` không có câu; `= 2`: có `is_correct`, không đáp án/lời giải; `3`: như hôm nay (kèm luật 0046) |
| `GET /api/quiz/banks/{bank_id}` | `get_bank_for_play` | lịch sử lượt (`mastery.attempts`) bỏ `pct`, `correct`, `right`; `answers_sealed: true` |
| `GET /api/quiz/banks/{bank_id}/course-resume` | `get_course_resume` | `last_stage`, `retake.*` = `null`; `answered[].is_correct` = `null` |
| `GET /api/quiz/progress` | `student_progress` | phiên của bài bị gate không vào `recent_sessions` có điểm, không vào `avg_accuracy` |
| `GET /api/quiz/mistakes` | `student_mistakes` | không có dòng của bài bị gate (đang dùng `_sealed_course_session_ids`, mở rộng hàm đó gọi `result_gate`) |
| `GET /api/class/my-assignments`, `GET /api/class/me` | `_decorate` | `score`, `passed_at` = `null`; thêm khối `course_test` (5.5.6) |
| `GET /api/student/today` (G07) | `services/student_today.py` | dùng khối `course_test`, không đọc `score` thô |
| `GET /api/me/kp-mastery`, `/api/me/roadmap` | `backend/routers/kp.py` | không ghi bằng chứng KP từ hàng của bài một lượt (0046 FR-019); CHƯA KIỂM nơi ghi: `grep -n "_record_quiz_kp_evidence" backend/services/quiz_service.py` (dòng 2961) |
| `GET /api/quiz/banks/{bank_id}` và `/course-resume` (trường điều hướng) | `get_bank_for_play` (khối `course_action` ở dòng 1308 và 1393, `review_only`, `expiry_pending`, `near_threshold`) | `course_action` = `"review"` cho mọi bài đã nộp, đậu hay trượt (hôm nay bài trượt một lượt nhận `"continue"` còn bài đậu nhận `"review"`, nên chỉ nhìn trường này đã biết kết quả); `near_threshold` = `null` (FR-091) |
| `POST /api/quiz/course/full-retry` | `begin_course_full_retry` | kiểm `result_gate` **trước** `passed_at` và `_recorded_next_action`: khi gate áp thì luôn trả cùng một lỗi `409 {"code":"result_not_released"}` với cùng nội dung, đậu hay trượt. Hôm nay hai câu 409 khác nhau ("đã đạt" và "chưa yêu cầu làm lại") lộ kết quả (FR-092) |
| Mọi phản hồi có `mastery` hoặc lịch sử lượt | `_course_attempt_history`, `_recorded_next_action`, `course_mastery_next_action`, `_course_retry_reason`, khối trả ở dòng 719, 845, 4714 | `next_action`, `retry_reason`, `passed`, `passed_at`, `pass_pct` so với điểm = `null` hoặc vắng; không trả `section_ceiling` (FR-093) |
| `GET /api/class/my-assignments`, `GET /api/class/me` (trường điều hướng) | `_decorate` (`course_action`), `_progress_summary` và bộ lọc danh sách theo `course_action` | `course_action` cùng một giá trị cho mọi bài đã nộp; số đếm đạt/chưa đạt của `_progress_summary` không tách đậu/trượt của bài bị gate (FR-102) |
| `POST /api/class/assignments/{item_id}/start` | `class_student.py` (khối trả `course_action`, `review_only`, `expiry_pending`) | cùng luật FR-091 (FR-098) |
| `GET /api/student/assigned` | `services/student_assigned.py` (đọc `row["release_state"]`) | dùng `course_test.state` làm nguồn duy nhất (bỏ `release_state`); bài `awaiting_release` vào nhóm chờ chấm, không vào nhóm "đã trả bài" (FR-099) |
| `GET /api/quiz/banks/{bank_id}/resume`, `POST /api/quiz/sessions` | `quiz_service.py` (khối trả `quiz_word_stats` với `correct_count`, `wrong_count`) | bỏ hai trường đếm đúng/sai của phiên bị gate, hoặc không đưa từ vựng của phiên đó vào (FR-100) |
| `GET /api/quiz/banks/{bank_id}/course-timer` | `quiz.py` | phản hồi chỉ có thời gian; kiểm không có trường điểm (FR-101) |
| Xuất dữ liệu tài khoản `POST/GET /api/account/data-export` | `services/account_export.py::collect_rows` (`SELECT *` trên `class_assignment_items`, `quiz_attempts`, `quiz_sessions`, `kp_evidence`, `course_section_submissions`; danh mục ở `account_data_inventory.py`) | dòng thuộc item/phiên bị gate và chưa đủ mức: bỏ hoặc đặt `null` các cột điểm và đúng/sai (`score`, `mastery`, `is_correct`, `total_correct`, `total_wrong`, `accuracy`, bằng chứng KP), kèm khoá `withheld_until_released: true`; dữ liệu còn lại vẫn xuất (FR-097) |
| Mọi đường admin/giáo viên (`assignment_id`, `/admin/...`) | — | không đổi (FR-075) |

- Test hành vi bắt buộc `backend/tests/test_course_result_release_no_leak.py`: dựng một item `teacher_release` đã nộp (supabase giả theo mẫu test quiz hiện có — `grep -ln "single_attempt" backend/tests | head`), gọi **mọi** route ở bảng trên (kể cả các dòng thêm ở sửa đổi 1: `/assignments/{id}/start`, `/api/student/assigned`, `/banks/{id}/resume`, `POST /sessions`, `/course-timer`, và `collect_rows` của xuất dữ liệu tài khoản) bằng TestClient, duyệt đệ quy JSON trả về và khẳng định không có khoá `score, correct, pct, accuracy, total_correct, total_wrong, is_correct, answer, accept, explain, why_wrong, right` mang giá trị khác `null`; rồi công bố mức `score` → chỉ `correct/total/pct` xuất hiện; mức 2 → thêm `is_correct`; mức 3 → thêm đáp án. Đây là test hành vi theo phản hồi, không đọc mã nguồn.
- Test cặp đậu/trượt bắt buộc (FR-094), cùng tệp: dựng **hai** học viên cùng một bài `teacher_release` chưa công bố, một người đậu và một người trượt (cùng số câu đã làm, cùng thời lượng). Gọi mọi route ở bảng trên cho cả hai, kể cả `POST /course/full-retry`. Sau khi bỏ các trường định danh (id, `client_id`, `submitted_at`, `updated_at`), mã HTTP và JSON của hai người phải **bằng nhau từng byte**. Khoá nào khác nhau thì test in tên khoá đó. Route mới có phản hồi cho học viên phải được thêm vào danh sách route của test trong cùng PR.

#### 5.5.6 Khối `course_test` trả cho học viên (thêm vào `_decorate` và API G07)
```json
"course_test": {
  "release_mode": "immediate" | "teacher_release",
  "state": "not_open" | "open" | "in_progress" | "awaiting_release" | "released" | "absent",
  "attempt_kind": "initial" | "makeup" | "retake",
  "root_assignment_id": "uuid",
  "opens_at": "…Z" | null, "due_at": "…Z" | null, "late_until": "…Z" | null,
  "time_limit_minutes": 60 | null,
  "submitted_at": "…Z" | null, "late_minutes": 12 | null,
  "answered_count": 117 | null, "blank_count": 3 | null,
  "expected_release_at": "…Z" | null,
  "release": null | {"level": "score" | "score_correctness" | "full", "released_at": "…Z", "released_by_name": "…" | null, "note": "…" | null},
  "result": null | {"correct": 96, "total": 120, "pct": 80},
  "answers_release_at": "…Z" | null
}
```
`pct` = `round(correct * 100 / total)`; không bao giờ trả band; không trả "0/0" (total = 0 → `result: null`).

#### 5.5.7 Migration 474 — hàm công bố `backend/migrations/474_course_test_release_rpcs.sql`

| Hàm | Tham số | Kết quả |
|---|---|---|
| `fn_course_result_release` | `p_actor_user_id uuid, p_assignment_id uuid, p_student_ids uuid[] NULL (NULL = mọi bài đã nộp), p_level text, p_note text, p_request_key text, p_source text, p_cutoff_at timestamptz NULL (NULL = không giới hạn; có giá trị = chỉ item có `submitted_at <= p_cutoff_at`)` — bản có kiểm actor; phần thực hiện nằm ở hàm nội bộ `fn_course_result_release_core` (cùng tham số và **thêm `p_released_by uuid`** (giá trị audit do hàm bọc đã kiểm: `p_actor_user_id` đã xác thực cho công bố tay, `NULL` cho job; hàm lõi ghi nguyên giá trị này vào `released_by`, vì JWT `service_role` không nói được giáo viên nào), `REVOKE ALL … FROM PUBLIC, anon, authenticated, service_role`, chỉ hai hàm của gói gọi được) | `{released: n, upgraded: n, skipped_not_submitted: n, skipped_same_or_higher: n, skipped_not_in_class: n}`; `not_release_mode`, `not_found` |
| `fn_course_result_schedule` | `p_actor_user_id, p_assignment_id, p_at timestamptz NULL (NULL = huỷ hẹn), p_level text` (lấy `pg_advisory_xact_lock(hashtextextended('course_release:'||p_assignment_id::text, 0))` (biểu thức khoá duy nhất của gói, `assignment_id` là uuid nên băm sang bigint; ba hàm dùng đúng biểu thức này) trước khi ghi, để huỷ/đổi lịch không lọt qua job đang chạy) | `scheduled`, `cancelled`, `in_past`, `not_release_mode` |
| `fn_course_result_run_schedules` | `p_limit int` (gọi bởi job riêng `course_release_schedule`, không phải `notification_sweep`; câu #20) | `{assignments: n, released: n}` — bài có `release_scheduled_at <= now()`: gọi **hàm nội bộ** `fn_course_result_release_core(p_assignment_id => id, p_released_by => NULL, p_level => release_schedule_level, p_request_key => 'schedule:'||id||':'||epoch, p_source => 'schedule', p_cutoff_at => release_scheduled_at, các tham số còn lại NULL; tên tham số theo bảng này)` (không qua bước kiểm actor; router không gọi được hàm này và không bao giờ truyền `p_source` từ client), rồi xoá lịch. **Duyệt các bài theo `id` tăng cố định** (hai lần chạy chồng nhau khoá cùng thứ tự nên không deadlock), **từng bài một:** lấy `pg_advisory_xact_lock(hashtextextended('course_release:'||p_assignment_id::text, 0))` (cùng khoá với `fn_course_result_schedule` và `fn_course_result_release`; ở đây thay `p_assignment_id` bằng id của bài đang xử lý), **đọc lại** `release_scheduled_at` và `release_schedule_level` bằng `SELECT` **không khoá dòng** ngay sau khi có khoá advisory (khoá advisory đã tuần tự hoá với huỷ/đổi lịch và công bố tay; job không khoá tường minh dòng bài khi chèn dòng công bố (chỉ `KEY SHARE` của khoá ngoại, sau khi khoá mọi item), nên không chặn đường bắt đầu phiên có giờ); chỉ công bố nếu lịch vẫn còn đến hạn, và **xoá lịch là bước cuối**, sau khi đã chèn dòng công bố (để lệnh `UPDATE class_assignments` không đứng trước các khoá `FOR KEY SHARE` trên item), chỉ xoá đúng phiên bản vừa xử lý (`UPDATE … WHERE release_scheduled_at = v_at AND release_schedule_level = v_level`). Nếu giáo viên đã huỷ hoặc đổi lịch trước đó thì bỏ qua bài này, giữ nguyên lịch mới. Chiều ngược lại: API huỷ lịch phải chờ khi job đang giữ khoá; sau khi job commit, lịch đã bị xoá nên `fn_course_result_schedule` trả `cancelled` (không-làm-gì, an toàn lặp). Job gặp bài vừa được công bố tay thì mức hiện có đã cao hơn hoặc bằng nên bỏ qua (`skipped_same_or_higher`) và vẫn xoá lịch. Thứ tự khoá luôn là advisory trước, dòng bài sau; `fn_course_release_mode_set` không lấy khoá advisory nên không tạo vòng |
| `fn_course_release_mode_set` | `p_actor_user_id, p_assignment_id, p_mode text, p_default_level text, p_expected_at timestamptz` | `updated`, `locked`, `not_eligible` |

**Hợp đồng quyền của bốn hàm (FR-096).** Theo mẫu đã có ở `backend/migrations/378_exercise_book_assignments.sql`: mỗi hàm `SECURITY DEFINER SET search_path = pg_catalog, pg_temp`, viết tên bảng đầy đủ `public.`; `REVOKE ALL ON FUNCTION … FROM PUBLIC, anon, authenticated;` `GRANT EXECUTE … TO service_role;` và dòng đầu thân hàm `IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE insufficient_privilege; END IF;`. Trình duyệt không gọi thẳng được hàm nào.

**Người thực hiện lấy từ phiên, không từ yêu cầu.** Ba hàm có tham số người thực hiện đổi tên thành `p_actor_user_id`. Router chỉ điền tham số này bằng `user["id"]` của `get_current_user` (JWT đã kiểm), không bao giờ từ body hay query; model request của 5.5.8 không có trường nào tên actor. Hàm vẫn tự kiểm lại trong cùng giao dịch: `p_actor_user_id` phải là admin đang hoạt động, hoặc là giáo viên của lớp chứa `p_assignment_id` theo đúng nguồn mà `services/staff_scope.py::resolve_staff_scope` đọc (người thực thi ghi tên bảng nguồn vào PR; CHƯA KIỂM). Sai thì trả `not_found`, giống 404 của router, để không lộ lớp có tồn tại. `fn_course_result_run_schedules` không nhận actor và ghi `released_by = NULL`, `source = 'schedule'`.

**Nguồn quyền giáo viên và đường gọi (sửa đổi 1).** G09-T24 đã merge (mig 441 có `cohorts.instructor_id`, `staff_scope.py` đã có): câu kiểm giáo viên trong SQL phải cho cùng kết quả với `staff_guard.resolve_staff` và `staff_scope._teacher_cohorts`; PR ghi tên bảng và cột nguồn, và có test đối chiếu cả trường hợp giáo viên đã bị thu vai trò mà `instructor_id` còn. Job `course_release_schedule` (job riêng, không phải `notification_sweep`) và router gọi các hàm này **chỉ qua `supabase_admin.rpc(...)`** (khoá service nên `auth.role() = 'service_role'`), không dùng kết nối CSDL trực tiếp (khi đó `auth.role()` là NULL và hàm từ chối).

**Hẹn giờ và mốc "đã nộp lúc đó".** Item được tính vào lệnh hẹn giờ khi nó **đã commit với `submitted_at <= release_scheduled_at` vào lúc job chạy**. Item commit **sau** lần chạy (kể cả `submitted_at` ghi lùi bởi đường dựng lại sổ hay reaper) nằm chờ công bố tay; để việc đó không im lặng, `tally` đếm riêng `counts.awaiting_release` (đã nộp, chưa có dòng công bố) và giao diện G09-T30 hiện số này.

Câu hỏi #19–#22 đã được anh Andy trả lời và duyệt 02/12 (spec.md, `approval-decision.md`); #21 (FR-090) chọn (a), không ghi bằng chứng KP sau công bố.

**Nơi lưu mốc chạy của job (câu #20).** Migration 474 thêm bảng `course_release_job_heartbeat` (`job text PRIMARY KEY`, `last_run_at timestamptz NOT NULL`; một dòng `'course_release_schedule'`), `ENABLE ROW LEVEL SECURITY` không policy, `REVOKE ALL … FROM PUBLIC, anon, authenticated`, `GRANT SELECT, INSERT, UPDATE ON … TO service_role`; không có cột trỏ tới người dùng nên không vào inventory xoá tài khoản. `fn_course_result_run_schedules` ghi `last_run_at = now()` ở cuối **mỗi lần chạy**, kể cả khi không có bài nào tới hạn; router đọc bảng này bằng khoá service. "Quá 15 phút" là hằng `COURSE_RELEASE_JOB_MAX_AGE_SECONDS = 900` của router. Test T24: heartbeat cũ 16 phút → API trả 409; mới 1 phút → nhận lịch; chưa có dòng → 409.

**Hợp đồng quyền của `fn_course_result_release_core`.** Cũng `SECURITY DEFINER SET search_path = pg_catalog, pg_temp`, tên bảng đầy đủ `public.`, `REVOKE ALL … FROM PUBLIC, anon, authenticated, service_role` (chỉ hai hàm có kiểm actor và `fn_course_result_run_schedules` gọi được, nên không cần dòng `auth.role()`); khối `DO` sau migration 474 kiểm nó như năm hàm còn lại: `has_function_privilege` của `authenticated`, `anon` **và** `service_role` đều false, `prosecdef = true`, `proconfig` có `search_path`.

**Điều kiện sau migration 474 (khối `DO`):** với mỗi hàm, `has_function_privilege('authenticated', …, 'EXECUTE')` và `anon` là false, `prosecdef = true`, `proconfig` có `search_path`. Test PG17 của T23 thêm ba ca: gọi bằng vai `authenticated` bị từ chối; actor là giáo viên lớp khác nhận `not_found` và không có dòng nào được chèn; actor là học viên nhận `not_found`.

`fn_course_result_release` (qua `fn_course_result_release_core`): `SELECT … FROM class_assignments WHERE id = …` **không khoá dòng** (**không** `FOR SHARE`, **không** `FOR UPDATE`, quy tắc khoá ở 5.5.2), **sau khi lấy `pg_advisory_xact_lock(hashtextextended('course_release:'||p_assignment_id::text, 0))`** (hai lần công bố đồng thời cho cùng bài xếp hàng, nên bước kiểm "mức mới > mức hiện có" của hàm luôn thấy dòng đã commit của lần kia; lần sau chỉ còn mức thấp hơn hoặc bằng nên **bỏ qua như `skipped_same_or_higher` chứ không chạm trigger `release_level_not_higher`**: cả hai lần gọi đều trả về thành công, không bao giờ có vi phạm ràng buộc; không đụng thứ tự khoá với đường nộp) **sau khi khoá mọi item thoả bằng `SELECT id FROM class_assignment_items WHERE assignment_id = … AND submitted_at IS NOT NULL ORDER BY id FOR KEY SHARE` (5.5.2)**, rồi chèn dòng cho từng item thoả (`submitted_at IS NOT NULL`, `submitted_at <= p_cutoff_at` khi tham số có giá trị, mức mới > mức hiện có) theo thứ tự `item_id` tăng; `request_key` lặp → trả kết quả cũ (không chèn thêm; các số `skipped_*` của lần gọi đầu không được lưu nên lần lặp chỉ bảo đảm `released`/`upgraded` đã ghi, không dựng lại `skipped_*`). Không ghi thông báo trong hàm (job A đọc bảng công bố).

#### 5.5.8 API giáo viên/admin (thêm vào `backend/routers/admin_class_assignments.py`, prefix `/admin/cohorts`)

| Method · Path | Auth | Request | Response | Lỗi |
|---|---|---|---|---|
| POST `/{cohort_id}/assignments` (sửa model `AssignmentCreate`) | admin (như hiện tại) | thêm `result_release_mode: "immediate"|"teacher_release"|null`, `release_default_level`, `release_expected_at`, `opens_at`, `late_until` | như hiện tại | 400 khi đặt các trường này cho bài không phải `single_attempt` |
| PATCH `/{cohort_id}/assignments/{id}/release-mode` | admin hoặc giáo viên của lớp | `{"mode","default_level","expected_at"}` | `{"assignment"}` | 409 `release_mode_locked` |
| POST `/{cohort_id}/assignments/{id}/release` | admin hoặc giáo viên của lớp | `{"student_ids": [uuid]|null, "level", "note": str≤2000|null, "request_key"}` | `{"released","upgraded","skipped_not_submitted","skipped_same_or_higher","skipped_not_in_class"}` (`skipped_not_in_class` theo mặc định tạm của câu #22) | 409 `not_release_mode`; 422 `invalid_level` |
| PATCH `/{cohort_id}/assignments/{id}/release-schedule` | như trên | `{"at": "…Z"|null, "level"}` | `{"release_scheduled_at","release_schedule_level"}` | 422 `scheduled_in_past`; 409 `scheduler_not_running` khi đặt hoặc đổi lịch mà mốc chạy gần nhất của job `course_release_schedule` cũ hơn 15 phút hoặc chưa có (huỷ lịch, `at: null`, luôn được) |
| PATCH `/{cohort_id}/assignments/{id}/late-until` | như trên | `{"late_until": "…Z"|null}` | `{"assignment"}` | 409 khi bài đã đóng và có người vắng mà `late_until` mới đã qua (không mở lại bằng cách lùi) |
| POST `/{cohort_id}/assignments/{id}/retakes` | như trên | `{"student_ids":[uuid], "kind":"makeup"|"retake", "due_at", "time_limit_minutes"|null, "request_key"}` | 201 `{"assignment"}` (bài giao mới, `retake_of`, cùng `content_id`, cùng `content_config` trừ hạn) | 409 `makeup_not_absent` (makeup cho người không vắng), `retake_not_released` (retake trước khi người đó có kết quả) |
| GET `/{cohort_id}/assignments/{id}/tally` (sửa) | như hiện tại | — | thêm mỗi dòng `course_test_state`, `late_minutes`, `release_level`, `released_at`; thêm `counts.awaiting_release`, `counts.released`, `counts.absent` | — |

Trùng bank trong lớp (`backend/routers/admin_class_assignments.py`, khối trả 409 quanh dòng 986–998 ở `c3bc71574`; bản trước ghi 1000–1007) được bỏ qua khi `retake_of` có giá trị. Quyền "giáo viên của lớp": `services/staff_scope.py::resolve_staff_scope` + `scope.assert_cohort` của G09-T24 (đã merge; lớp không thuộc giáo viên → 404). Hai dòng `late-until` và `retakes` hoãn cùng G11-T25, T26 (trả lời câu 16). **Giao diện gọi các route này là của G09**: bảng công bố ở G09-T30 (route `/admin/classes/[cohortId]/assignments/[assignmentId]/release`, tờ KiemTraKhoaGiaoVien); ô "Chế độ trả điểm" lúc giao bài ở `AssignDrawer` của G09-T26. G09-T27 thêm API đọc `result` riêng cho trang Kết quả một bài giao; `tally` mở rộng ở bảng trên vẫn giữ cho bảng công bố.

#### 5.5.9 Migration 475 — nộp trễ và vắng (`475_course_test_late_window.sql`)
Mốc cắt bài có giờ hiện tính `min(opened_at + time_limit, due_at)` (mig 280 "snapshot timed course cutoff", mig 272 khoá `due_at` sau khi bắt đầu). Thay mốc `due_at` bằng `coalesce(late_until, due_at)` trong các hàm: `quiz_finalize_timed_course_session`, `quiz_insert_timed_course_attempts`, hàm bắt đầu bài có giờ (mig 270), `mark_timed_course_assignment_started` (mig 272) và `_assert_course_session_accepting` (Python, `quiz_service.py` dòng 3299), `reap_expired_course_assessments` (5596). Người thực thi **phải** đọc định nghĩa mới nhất của từng hàm (`grep -ln "FUNCTION public.quiz_finalize_timed_course_session" backend/migrations/*.sql | sort | tail -1`, tương tự các hàm khác) và chép nguyên thân, chỉ đổi biểu thức mốc. `late_until` cũng bị khoá như `due_at` sau khi bài có giờ bắt đầu, **trừ** lệnh kéo dài `late_until` (chỉ tăng). Điều kiện dừng: nếu một hàm đọc `due_at` ở hơn hai chỗ với nghĩa khác nhau, dừng và báo danh sách chỗ.

#### 5.5.10 Migration 476 — làm bù/làm lại (`476_course_test_retake_links.sql`)
Chỉ cần nếu 473 chưa có `retake_of` (473 đã có) → 476 thay `class_assignments` unique/dup guard nếu có ràng buộc CSDL chặn cùng bank trong lớp (CHƯA KIỂM: `grep -n "content_id" backend/migrations/*class_assign*.sql | grep -i "unique"`; không có ràng buộc CSDL thì không viết 476, chỉ sửa kiểm Python).

## UI and interaction

Xem `ui-states.md`.

## Rollout and rollback

Xem `rollout.md`.

## Verification strategy

Lệnh mỗi PR (00 mục 5): backend `cd backend && python -m pytest tests/ -q`; PG17 `REQUIRE_PG=1 TEST_PG_URL=… python -m pytest tests/test_migration_47*.py tests/test_client_write_invariant_postgres.py -q`; frontend hợp đồng, React, `tsc`, `build`; `python backend/scripts/validate_specs.py`; `git diff --check`.
Không kiểm trên production: không nộp bài thử, không công bố điểm, không gửi thông báo hay thư, không bật cờ, không đổi trần chấm thử. Production chỉ xem sau khi anh Andy cho promote.
