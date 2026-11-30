# Gói Go chặng 3 — migration 383, 384, 385, 387, 503, 511 để chuẩn bị bật `credit_metering` (staging)

Soạn 30/11/2026 theo phiếu H03. **Tài liệu này chỉ chuẩn bị.** Nó không áp migration, không đọc hay ghi cơ sở dữ liệu, không đổi cờ hay biến môi trường, không sửa mã. Mọi câu SQL bên dưới ghi "chưa chạy".

- Nền soạn: `origin/staging` @ `46c3f6b0` (hash dưới đây còn đúng chừng nào file migration không đổi; kiểm lại bằng mục 5 trước khi gửi Go).
- Môi trường đích: **staging**. Production không nằm trong gói; lên production chỉ qua bản promote được duyệt (quy tắc "một gói, một Go" đề xuất ở #2765, chưa merge tại thời điểm viết; gói này áp dụng theo tinh thần đó và không thay thế mục sẽ có trong `docs/STAGING_FIRST_RELEASE_FLOW.md`).
- Spec nguồn: COURSEACCESS-0055 (T001 → 383, T002 → 384, T011 → 385, T013 → 387, T007 → 503, FR-009 → 511); `backend/migrations/register.tsv`, `backend/migrations/forward-policy.tsv`.

## 1. Thứ tự và phụ thuộc

Thứ tự áp (theo số file, đúng thứ tự mục 5) là **383 → 384 → 385 → 387 → 503 → 511**. Ràng buộc đã kiểm trong file:

| File | Nhóm `MIGRATION_FEATURES` | Cần có trước | Trích từ |
| --- | --- | --- | --- |
| 383 | `course_commerce` | — | forward-policy dòng 58; đầu file 383: "M1 and M2 are always applied in the same run" |
| 384 | `course_commerce` | 383 | forward-policy dòng 61: "apply right after 383 in the same run" |
| 385 | `credit_lifecycle` | 383, 384 | forward-policy dòng 64: "apply only after 383 and 384 are on that environment" |
| 387 | `class_credit_conversion` | 383, 384 | forward-policy dòng 73, cùng câu |
| 503 | `credit_attempt_settle` | 384 (file tự RAISE "503 requires 384") | forward-policy dòng 79: "Needs 384; apply before credit_metering is turned on" |
| 511 | `access_code_one_live_grant` | 383, 384 (dùng `fn_credit_lock_user` của 384, thay hàm của 383) | forward-policy dòng 82: "apply only after 383 and 384 are on that environment … after SA review" |

- 385, 387, 503 không phụ thuộc lẫn nhau (kiểm bằng đọc đầu file); 511 không phụ thuộc 385/387/503. Thứ tự **383 → 384 → 511** theo yêu cầu của coordinator được thỏa.
- Quy tắc cứng: 383 và 384 luôn chạy trong cùng một lần (trigger của 383 ghi `credit_ledger` của 384 qua SQL động; thiếu 384 thì việc dùng một mã có sản phẩm kèm lượt sẽ báo `credit_ledger_missing`).
- 386 bỏ trống có chủ đích; 510 vẫn giữ cho spec 0104, **không** nằm trong gói.

## 2. Từng migration

Nhóm tương thích: **trước mã** = áp trước khi bật mã, mã cũ chạy bình thường; **gắn backend** = mã backend có đường dự phòng khi thiếu; **sau cờ tắt** = chỉ có hiệu lực khi cờ bật.

### 383 `383_course_commerce_core.sql` — lõi thương mại khóa học
1. **Làm gì:** thêm `courses.kind`, bảng `course_products`, `entitlements`, `entitlement_events`, `enrollment_orders`, `enrollment_order_events`, `learner_email_outbox`, ba cột mới trên `access_codes`, và trigger cấp quyền theo mã. Không seed, không backfill, không đổi dòng cũ; mã cũ (`product_id` NULL) không đi qua trigger.
2. **Rủi ro:** trigger trên `access_codes` và `user_code_assignments` (đường kích hoạt mã); theo mô tả #2765, lỗi 500 `/admin/courses` sau 383 (#2457) đã bị bắt trước production. Thiếu 384 thì mã có sản phẩm bị từ chối.
3. **SQL đọc kiểm trước/sau:** Q1, Q2, Q3 (mục 4).
4. **Rollback:** `backend/migrations/rollback/383_course_commerce_core.sql`. Giữ mọi bảng và dòng, chỉ gỡ trigger/hàm của mã và cột mới khi chưa dùng. Từ chối chạy khi có đơn `confirmed` hoặc entitlement `access_code` đang `active`, trừ khi đặt `SET aver.allow_commerce_rollback = 'on'` trong phiên.
5. **Nhóm feature:** `course_commerce` (`pending_feature`).
6. **Tương thích:** trước mã (mã cũ không đụng); cùng lượt với 384.

### 384 `384_credit_ledger_enrollment_rpcs.sql` — sổ lượt và RPC
1. **Làm gì:** bảng `credit_reservations`, `credit_ledger`, `credit_cluster_members`, `credit_covered_requests`, cột `writing_essays.review_mode`, và các RPC lượt/đơn/entitlement (`fn_credit_reserve`, `fn_credit_commit`, `fn_credit_release`, `fn_credit_balance`, `fn_enrollment_order_*`, `fn_entitlement_admin_*`, …). Không seed, không backfill.
2. **Rủi ro:** khóa tư vấn theo người dùng (`fn_credit_lock_user`); RPC có `SECURITY DEFINER` nên quyền `EXECUTE` phải chỉ còn `service_role`. Chưa có mã nào gọi cho tới khi cờ bật.
3. **SQL đọc:** Q1, Q2, Q3, Q4.
4. **Rollback:** `rollback/384_credit_ledger_enrollment_rpcs.sql`. Gỡ RPC, giữ bảng và dòng; từ chối khi `credit_ledger` đã có dòng trừ khi `SET aver.allow_commerce_rollback = 'on'`.
5. **Nhóm:** `course_commerce`.
6. **Tương thích:** trước mã, sau cờ tắt (RPC chưa ai gọi).

### 385 `385_credit_lifecycle.sql` — vòng đời lượt
1. **Làm gì:** hai RPC `fn_credit_expire_entitlements` (đóng sổ, chuyển lượt sang kỳ gia hạn, hết hạn lượt chuyển) và `fn_credit_grant_extra`. Không bảng, không cột, không seed.
2. **Rủi ro:** thấp; gọi `fn_credit_usable_balance` của 384; khóa cùng thứ tự với 384.
3. **SQL đọc:** Q1, Q2, Q3.
4. **Rollback:** `rollback/385_credit_lifecycle.sql`; gỡ hai RPC, giữ dòng sổ (sổ chỉ thêm). Không cần opt-in. Chạy sau khi backend trước đó đã triển khai (vòng quét ghi `skipped=no_function`).
5. **Nhóm:** `credit_lifecycle`.
6. **Tương thích:** gắn backend (mã báo `skipped=no_function` khi thiếu).

### 387 `387_class_credit_conversion.sql` — chuyển lớp mã cũ sang đo lượt
1. **Làm gì:** bảng nhật ký `credit_class_conversions` (chỉ thêm) và RPC `fn_credit_convert_class`: mỗi thành viên có tài khoản được một entitlement lớp (`source 'class_conversion'`) kèm lượt quản trị nhập. Chỉ đọc `access_codes`, `user_code_assignments`, `student_cohort_memberships`.
2. **Rủi ro:** thao tác cấp lượt hàng loạt khi **được gọi** (không phải khi áp); sau khi chuyển không có đường quay về `legacy_class` (plan 5.18).
3. **SQL đọc:** Q1, Q2, Q3.
4. **Rollback:** `rollback/387_class_credit_conversion.sql`; gỡ RPC, giữ bảng nhật ký và mọi entitlement/lượt đã ghi. Ba route convert-class trả 503 `credits_unavailable` khi thiếu RPC.
5. **Nhóm:** `class_credit_conversion`.
6. **Tương thích:** gắn backend.

### 503 `503_credit_attempt_settle.sql` — chốt lượt Speaking theo từng lần chấm
1. **Làm gì:** bảng `credit_attempt_outcomes` (chỉ thêm, một dòng cho mỗi (hold, request key)), chỉ mục trên `credit_covered_requests`, RPC `fn_credit_settle_attempt` (graded → chốt hold; failed → chỉ nhả khi mọi thành viên đã failed).
2. **Rủi ro:** đường tính lượt Speaking. Mã backend G04-T07 đã nằm trong nền staging được ghi nhận (commit `1f58dedf` là tiền bối của `f383645a`, SHA backend staging báo ở W1); backend này gọi `fn_credit_settle_attempt` qua `services/credits.py`, nên 503 phải có trước khi bật `credit_metering`.
3. **SQL đọc:** Q1, Q2, Q3.
4. **Rollback:** `rollback/503_credit_attempt_settle.sql`; gỡ RPC, giữ bảng và chỉ mục. Chỉ chạy sau khi backend không còn dùng chốt theo lần chấm (không thì hold mở cho tới khi vòng quét hoàn lại, kể cả bài đã chấm).
5. **Nhóm:** `credit_attempt_settle`.
6. **Tương thích:** trước mã/ sau cờ tắt (chưa ai tính lượt khi `credit_metering` tắt).

### 511 `511_access_code_one_live_grant_per_course.sql` — một khóa học một quyền còn hiệu lực cho mã kích hoạt
1. **Làm gì:** thay thân `fn_access_code_entitlement_sync` (của 383): trước khi cấp, lấy khóa lượt của người học và từ chối `already_has_course` khi họ đã có entitlement còn hiệu lực khác của cùng khóa. Không chạm bảng hay dòng.
2. **Rủi ro:** đổi trigger đường kích hoạt mã (nơi 383 từng gây lỗi); mã bị từ chối giữ nguyên chưa dùng, API trả 409. Forward-policy ghi **cần SA đọc trước khi áp**; SA PASS đã có trên #2768 (mục 8).
3. **SQL đọc:** Q1, Q5 (marker `already_has_course` trong thân hàm).
4. **Rollback:** `rollback/511_access_code_one_live_grant_per_course.sql`; trả lại thân của 383. **Không chạy chỉ vì rollback ứng dụng:** chỉ chạy khi đã kiểm chứng việc phát hành và việc đổi mã sản phẩm đều bị chặn (điều kiện đầu file rollback), nếu không thì giữ 511.
5. **Nhóm:** `access_code_one_live_grant`.
6. **Tương thích:** gắn backend (API đã chặn trường hợp tuần tự bằng 409; 511 chặn trường hợp song song).

## 3. Trạng thái thật

- **Sổ `_schema_migrations` staging đọc chỉ đọc 30/11 (W1):** có 440, 441, 442, 451, 452; **không có 445–448**. Báo cáo W1 **không có số liệu về 383, 384, 385, 387, 503, 511**.
- **Số liệu bổ sung từ ghi chép của đội (coordinator, 30/11, chưa đọc lại từ DB trong gói này):** staging đã áp 383 và 384 (cùng 400, 401, 420, 440, 441, 442, 451, 452, 388, 389, 502, 509, 510); **chưa áp** 385, 445, 503. 387 và 511 chưa được nêu là đã áp (511 mới viết 30/11, file chưa áp ở đâu). **Mọi dòng này cần đọc lại để xác nhận** bằng Q1 trong phiên chỉ đọc; kết quả Q1 quyết định `DRY_RUN` ở mục 5.
- `register.tsv` ghi cả sáu file là `present` (file tồn tại), không nói đã áp ở đâu.
- **Production:** không có số liệu trong gói; không khẳng định gì.
- Việc cần làm trước Go: một phiên đọc **chỉ đọc** trên staging chạy Q1–Q6 (phần đọc nằm trong lời duyệt gói theo quy tắc "một gói một Go").

## 4. SQL chỉ đọc (chưa chạy)

Chạy bằng `BEGIN READ ONLY; … ROLLBACK;` trên Mac mini (không in URL ra màn hình).

```sql
-- Q1: file nào đã nằm trong sổ
SELECT filename, applied_at FROM public._schema_migrations
WHERE filename IN ('383_course_commerce_core.sql','384_credit_ledger_enrollment_rpcs.sql',
 '385_credit_lifecycle.sql','387_class_credit_conversion.sql','503_credit_attempt_settle.sql',
 '511_access_code_one_live_grant_per_course.sql') ORDER BY filename;

-- Q2: bảng mới tồn tại (NULL = chưa có)
SELECT to_regclass('public.course_products') AS course_products, to_regclass('public.entitlements') AS entitlements,
 to_regclass('public.entitlement_events') AS entitlement_events, to_regclass('public.enrollment_orders') AS enrollment_orders,
 to_regclass('public.enrollment_order_events') AS enrollment_order_events, to_regclass('public.learner_email_outbox') AS learner_email_outbox,
 to_regclass('public.credit_reservations') AS credit_reservations, to_regclass('public.credit_ledger') AS credit_ledger,
 to_regclass('public.credit_cluster_members') AS credit_cluster_members, to_regclass('public.credit_covered_requests') AS credit_covered_requests,
 to_regclass('public.credit_class_conversions') AS credit_class_conversions, to_regclass('public.credit_attempt_outcomes') AS credit_attempt_outcomes;

-- Q3: RLS bật và anon/authenticated không có quyền nào trên bảng mới
SELECT c.relname, c.relrowsecurity,
  has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE') AS anon_any,
  has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE') AS auth_any
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relname IN ('course_products','entitlements','entitlement_events','enrollment_orders',
 'enrollment_order_events','learner_email_outbox','credit_reservations','credit_ledger','credit_cluster_members',
 'credit_covered_requests','credit_class_conversions','credit_attempt_outcomes') ORDER BY 1;

-- Q4: hàm mới, SECURITY DEFINER, ai có EXECUTE (kỳ vọng: chỉ service_role)
SELECT p.proname, p.prosecdef,
  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public' AND p.proname IN ('fn_credit_reserve','fn_credit_commit','fn_credit_release','fn_credit_balance',
 'fn_credit_lock_user','fn_credit_expire_entitlements','fn_credit_grant_extra','fn_credit_convert_class',
 'fn_credit_settle_attempt','fn_enrollment_order_create','fn_enrollment_order_confirm','fn_entitlement_admin_grant')
ORDER BY 1;

-- Q5: 511 đã thay thân hàm chưa, và cờ đang ở đâu
SELECT position('already_has_course' IN pg_get_functiondef(to_regprocedure('public.fn_access_code_entitlement_sync()'))) > 0 AS body_has_511;
SELECT key, enabled FROM public.runtime_flags WHERE key IN ('credit_metering','enrollment_orders');

-- Q6: số dòng trước/sau (chứng minh không đổi dữ liệu cũ); bảng chưa có trả NULL
SELECT t, CASE WHEN to_regclass('public.'||t) IS NULL THEN NULL
  ELSE (xpath('/row/c/text()', query_to_xml('select count(*) as c from public.'||t, false, true, '')))[1]::text END AS n
FROM unnest(ARRAY['access_codes','user_code_assignments','entitlements','credit_ledger','credit_reservations','enrollment_orders']) AS t;
```

Kỳ vọng sau áp: Q2 không còn NULL cho sáu nhóm bảng áp; Q3 `relrowsecurity = true` và `anon_any = false`, `auth_any = false`; Q4 `anon_exec = false`, `auth_exec = false`; Q5 `body_has_511 = true`; Q6 số dòng của `access_codes`, `user_code_assignments` trước và sau **bằng nhau**, các bảng mới còn 0 dòng. Nếu một dòng khác kỳ vọng thì **dừng** và báo, không vượt.

## 5. Lệnh áp (chỉ khi anh Andy gõ Go; chưa chạy)

**Không dùng `backend/scripts/apply_migrations.sh` cho gói này.** Đọc runner ở `46c3f6b0` cho thấy ba điều làm nó không khóa được phạm vi Go:

1. `DRY_RUN=1` vẫn chạy `CREATE TABLE IF NOT EXISTS _schema_migrations` trước khi đọc sổ (một lệnh ghi) và lấy khóa tư vấn cho từng file; nó không phải bước xem trước chỉ đọc.
2. `MIGRATION_FEATURES` chỉ **thêm** nhóm `pending_feature`; nó không loại các migration forward mặc định. Mọi file chưa có trong sổ và không có dòng trong `forward-policy.tsv` (hoặc có dòng `pending_feature` thuộc nhóm đã bật) đều bị áp. Một lần xem trước đúng không buộc lần áp sau chỉ chạy sáu file đã duyệt.
3. Danh sách file và hash của Go không được runner kiểm.

Cơ chế dưới đây dùng **đúng helper có khóa của runner** (`apply_migration_locked.sql`: khóa tư vấn phiên hai số `pg_advisory_lock(173204, 1)`, kiểm lại sổ dưới khóa, chạy file, ghi sổ) nhưng gọi **từng file một theo danh sách cố định**, sau khi kiểm hash và dòng chính sách từng file. Danh sách có 383 và 384 liên tiếp ở đầu; vòng lặp dừng ở lỗi đầu tiên, nên không có trạng thái "384 chạy mà 383 chưa có" do bỏ sót, và 383 + 384 cùng một lượt khi cả hai chưa có.

Ba lệnh **độc lập**, chạy theo thứ tự, mỗi lệnh trong một subshell `( … )` có `set -euo pipefail` nên lỗi của bất kỳ phép đọc nào dừng cả lệnh (không làm chết terminal). Lệnh 1 không chạm DB. Lệnh 2 chỉ đọc. Lệnh 3 là lệnh ghi duy nhất; nó chỉ chạy được với danh sách "còn thiếu" đã ghi trong Go cuối.

Trên Mac mini (không dùng MacBook Pro), trong checkout `/Volumes/Kingston SSD/Code/ielts-speaking-coach`. URL staging lấy từ `~/.aver-private/staging_db_url`, không in ra, không đưa vào log.

**Lệnh 1: chuẩn bị (không đọc, không ghi DB).** Điền `SHA` từ dòng Go.

```bash
SHA="<SHA ghi trong dòng Go>"
(
set -euo pipefail
case "$(scutil --get ComputerName)" in *"Mac mini"*) echo "máy: Mac mini";; *) echo "KHÔNG phải Mac mini: dừng"; exit 1;; esac
cd "/Volumes/Kingston SSD/Code/ielts-speaking-coach"
git fetch origin staging
git checkout --detach "$SHA"
test "$(git rev-parse HEAD)" = "$SHA" || { echo "SHA lệch"; exit 1; }

cat > ~/.aver-private/stage3.list <<'EOF'
383_course_commerce_core.sql a2cdfde8511203696a68842244ba7f7ce5a9872ee49a63b13d86a1612087586b
384_credit_ledger_enrollment_rpcs.sql f4adf36f05957b7f7a9afc757055bb9765f7fb443b4f9282fd65d5a5bd884413
385_credit_lifecycle.sql 9bd8b0b3e3ad1290c35d041584d9486ca9f421211c05b4508cf03201762b3408
387_class_credit_conversion.sql 48f618f0a245cbca2229cce0268ce72de702fb5111f03daff62cb1e0959374e3
503_credit_attempt_settle.sql 67e9cfe6d28ced8b2a49727bf8ddd299878642cce490814b52cbe328d0719861
511_access_code_one_live_grant_per_course.sql 34e97143b7831223ab37ecd0ce1f56ab2657f68d2f9208e4576bc95ae7416380
EOF

# Hàm kiểm đích dùng chung cho lệnh 2 và 3. Từ chối URL không nhận diện được TRƯỚC khi in bất kỳ giá trị nào
# trích từ URL; chỉ in mã dự án (không phải bí mật) sau khi nó khớp STAGING_REF do người vận hành nhập từ Go.
cat > ~/.aver-private/stage3-lib.sh <<'EOF'
stage3_check_target() {
  local u="$STAGING_DB_URL" ref="" re1 re2
  re1='^postgres(ql)?://postgres\.([a-z0-9]{20})(:[^@/]*)?@[A-Za-z0-9.-]+(:[0-9]+)?/[A-Za-z0-9_]+(\?.*)?$'
  re2='^postgres(ql)?://postgres(:[^@/]*)?@db\.([a-z0-9]{20})\.supabase\.co(:[0-9]+)?/[A-Za-z0-9_]+(\?.*)?$'
  if [[ "$u" =~ $re1 ]]; then ref="${BASH_REMATCH[2]}"
  elif [[ "$u" =~ $re2 ]]; then ref="${BASH_REMATCH[3]}"
  else echo "TỪ CHỐI: URL đích không nhận diện được"; return 1; fi
  [ "$ref" != "huwsmtubwulikhlmcirx" ] || { echo "TỪ CHỐI: đây là production"; return 1; }
  [ -n "${STAGING_REF:-}" ] && [ "$ref" = "$STAGING_REF" ] || { echo "TỪ CHỐI: đích lệch mã staging trong Go"; return 1; }
  echo "đích đã xác nhận: $ref"
}
EOF

# Hash và dòng forward-policy (phải là pending_feature) của từng file; sai thì dừng
while read -r f h; do
  [ "$(shasum -a 256 "backend/migrations/$f" | cut -d' ' -f1)" = "$h" ] || { echo "HASH LỆCH: $f"; exit 1; }
  awk -F '\t' -v f="$f" '$1==f && $2=="pending_feature" {ok=1; print f, "->", $3} END{exit ok?0:1}' backend/migrations/forward-policy.tsv \
    || { echo "POLICY không phải pending_feature: $f"; exit 1; }
done < ~/.aver-private/stage3.list

# Tách các câu SQL chỉ đọc (mục 4) từ chính tài liệu này tại $SHA
awk -v F='\140\140\140' 'index($0,F"sql")==1{f=1;next} index($0,F)==1{f=0} f' docs/runbooks/go-package-credit-metering-stage-3.md > ~/.aver-private/stage3-readback.sql
test -s ~/.aver-private/stage3-readback.sql
echo "LỆNH 1 XONG"
)
```

**Lệnh 2: đọc chỉ đọc (không ghi, không `CREATE TABLE`, không khóa).** `EXPECT_MISSING` là mốc đã duyệt trong gói (lấy từ Go bước 1): các file mà gói nói chưa có trong sổ. Mốc kỳ vọng hiện tại, theo ghi chép của đội và **cần xác nhận**: `385 387 503 511`. Lệnh so kết quả thật với mốc **bằng lệnh** và thoát khác 0 nếu lệch, lỗi, hoặc thiếu kết quả.

```bash
STAGING_REF="<mã dự án staging ghi trong dòng Go>"; EXPECT_MISSING="385 387 503 511"
(
set -euo pipefail
. ~/.aver-private/stage3-lib.sh
STAGING_DB_URL="$(cat ~/.aver-private/staging_db_url)"
stage3_check_target                                  # từ chối trước khi in bất kỳ giá trị nào từ URL
# Sổ phải tồn tại: lỗi psql dừng ngay; không có `tee`, không có ống dẫn nuốt lỗi
ledger="$(psql "$STAGING_DB_URL" -X -q -v ON_ERROR_STOP=1 -At -c "BEGIN READ ONLY;" -c "SELECT filename FROM public._schema_migrations;" -c "ROLLBACK;")"
missing=""
while read -r f h; do
  n="${f%%_*}"
  if grep -qxF "$f" <<<"$ledger"; then :; else missing="$missing $n"; fi
done < ~/.aver-private/stage3.list
missing="$(echo $missing)"                            # chuẩn hóa khoảng trắng
echo "còn thiếu trong sổ: ${missing:-<không>}"
[ "$missing" = "$EXPECT_MISSING" ] || { echo "LỆCH mốc đã duyệt ($EXPECT_MISSING): dừng, gửi gói đã sửa"; exit 1; }
# Ảnh chụp Q1–Q6 trước (chỉ đọc); lỗi thì dừng; ghi file chỉ sau khi psql thành công
snap="$({ echo "BEGIN READ ONLY;"; cat ~/.aver-private/stage3-readback.sql; echo "ROLLBACK;"; } | psql "$STAGING_DB_URL" -X -q -v ON_ERROR_STOP=1 -At)"
printf '%s\n' "$snap" > ~/.aver-private/stage3-before.txt
echo "LỆNH 2 XONG: khớp mốc, ảnh chụp trước đã lưu"
)
```

**Lệnh 3: áp (lệnh ghi duy nhất).** Chỉ chạy sau dòng Go cuối. `MISSING` phải đúng bằng danh sách "còn thiếu" ghi trong Go cuối; lệnh tự đọc lại sổ (chỉ đọc, có kiểm lỗi) và **dừng trước khi ghi** nếu danh sách thật khác `MISSING`. Vòng áp chỉ đi qua các file trong `MISSING`, theo thứ tự `stage3.list`, từng file qua helper có khóa; dừng ở lỗi đầu tiên.

```bash
SHA="<SHA ghi trong dòng Go>"; STAGING_REF="<mã dự án staging ghi trong dòng Go>"; MISSING="<danh sách còn thiếu trong Go cuối, ví dụ 385 387 503 511>"
(
set -euo pipefail
. ~/.aver-private/stage3-lib.sh
cd "/Volumes/Kingston SSD/Code/ielts-speaking-coach"
test "$(git rev-parse HEAD)" = "$SHA" || { echo "SHA lệch; chạy lại lệnh 1"; exit 1; }
STAGING_DB_URL="$(cat ~/.aver-private/staging_db_url)"
stage3_check_target
ledger="$(psql "$STAGING_DB_URL" -X -q -v ON_ERROR_STOP=1 -At -c "BEGIN READ ONLY;" -c "SELECT filename FROM public._schema_migrations;" -c "ROLLBACK;")"
missing=""
while read -r f h; do
  n="${f%%_*}"
  if grep -qxF "$f" <<<"$ledger"; then :; else missing="$missing $n"; fi
done < ~/.aver-private/stage3.list
missing="$(echo $missing)"
[ "$missing" = "$(echo $MISSING)" ] || { echo "DANH SÁCH THẬT ($missing) KHÁC Go ($MISSING): dừng, chưa ghi gì"; exit 1; }
# Áp từng file trong MISSING theo thứ tự danh sách; hash kiểm lại ngay trước khi chạy
while read -r f h; do
  n="${f%%_*}"
  case " $MISSING " in *" $n "*) ;; *) continue;; esac
  [ "$(shasum -a 256 "backend/migrations/$f" | cut -d' ' -f1)" = "$h" ] || { echo "HASH LỆCH: $f"; exit 1; }
  psql "$STAGING_DB_URL" -X -v ON_ERROR_STOP=1 -q \
    -v MIGRATION_NAME="$f" -v MIGRATION_PATH="$PWD/backend/migrations/$f" \
    -v BASELINE=0 -v DRY_RUN=0 -f backend/scripts/apply_migration_locked.sql </dev/null
  echo "đã áp: $f"
done < ~/.aver-private/stage3.list
echo "LỆNH 3 XONG"
)
```

**Lệnh 4: ảnh chụp sau (chỉ đọc, sau lệnh 3).** Ghi vào tệp **riêng** `stage3-after.txt`, không động tới `stage3-before.txt`; rồi so hai tệp bằng `diff`. Khác biệt phải đúng kỳ vọng mục 4 (hàng cũ ở Q6 không đổi).

```bash
STAGING_REF="<mã dự án staging ghi trong dòng Go>"
(
set -euo pipefail
. ~/.aver-private/stage3-lib.sh
STAGING_DB_URL="$(cat ~/.aver-private/staging_db_url)"
stage3_check_target
test -s ~/.aver-private/stage3-before.txt || { echo "thiếu stage3-before.txt: dừng"; exit 1; }
snap="$({ echo "BEGIN READ ONLY;"; cat ~/.aver-private/stage3-readback.sql; echo "ROLLBACK;"; } | psql "$STAGING_DB_URL" -X -q -v ON_ERROR_STOP=1 -At)"
printf '%s\n' "$snap" > ~/.aver-private/stage3-after.txt
diff ~/.aver-private/stage3-before.txt ~/.aver-private/stage3-after.txt || true   # diff khác 0 là bình thường; đối chiếu với mục 4
echo "LỆNH 4 XONG"
)
```

Chỉ các file trong `MISSING` được chạm; bất kỳ file nào khác (kể cả file mới chưa áp ở staging) không bao giờ chạy. Không bật cờ nào: `credit_metering`, `enrollment_orders`, `single_session_learners`, `retention_by_entitlement`, `pron_sample_window` giữ tắt.

## 6. Hash của gói (SHA-256, tại `46c3f6b0`)

| File | SHA-256 |
| --- | --- |
| `383_course_commerce_core.sql` | `a2cdfde8511203696a68842244ba7f7ce5a9872ee49a63b13d86a1612087586b` |
| `384_credit_ledger_enrollment_rpcs.sql` | `f4adf36f05957b7f7a9afc757055bb9765f7fb443b4f9282fd65d5a5bd884413` |
| `385_credit_lifecycle.sql` | `9bd8b0b3e3ad1290c35d041584d9486ca9f421211c05b4508cf03201762b3408` |
| `387_class_credit_conversion.sql` | `48f618f0a245cbca2229cce0268ce72de702fb5111f03daff62cb1e0959374e3` |
| `503_credit_attempt_settle.sql` | `67e9cfe6d28ced8b2a49727bf8ddd299878642cce490814b52cbe328d0719861` |
| `511_access_code_one_live_grant_per_course.sql` | `34e97143b7831223ab37ecd0ce1f56ab2657f68d2f9208e4576bc95ae7416380` |
| `rollback/383_course_commerce_core.sql` | `1192e2a1b480304104496e789b878e8c65c0ff0be64dd4fe71d14e84359c776a` |
| `rollback/384_credit_ledger_enrollment_rpcs.sql` | `0583b6f89ca1ca2aba6416e4849ecf748c2ab084b1c792d2d1b5b2079201bd99` |
| `rollback/385_credit_lifecycle.sql` | `0ba1b4264f254874627dee12b300e097d6b3d2304524b7e7a744b7f372915939` |
| `rollback/387_class_credit_conversion.sql` | `21b3691b5225694ea8477fc06f1c9801e8aa58d547ef5eaad94e0f64dd894a62` |
| `rollback/503_credit_attempt_settle.sql` | `b64bce0e4500117002b8cbc57f1054a803569362ea6c449f5e2447ab239b1db3` |
| `rollback/511_access_code_one_live_grant_per_course.sql` | `c811cdf4c82b79d9e657ed2b71167bc3e2a0cb5a6b64e24888031be645835295` |

## 7. Rollback

**Mặc định: tiến tới (roll forward).** Mỗi file lỗi tự rollback trong giao dịch của nó và không ghi sổ; các file trước đó giữ nguyên (chỉ thêm đối tượng). Dừng ở file lỗi và báo.

Chỉ rollback khi chính migration làm hỏng dữ liệu hoặc quyền (ví dụ Q3/Q4 cho thấy `anon` có quyền), khi anh Andy gõ riêng và nêu rõ số file. Thứ tự ngược với thứ tự áp: **511 → 503 → 387 → 385**; 383 và 384 chỉ rollback khi anh duyệt riêng. Trước đó: tắt cờ `credit_metering` (hiệu lực ≤15 s) và triển khai lại backend trước đó khi file cần (385, 387, 503). 385, 387, 503 chỉ gỡ hàm (không mất dữ liệu); 511 chỉ chạy theo điều kiện ở mục 2; 383 và 384 có guard `aver.allow_commerce_rollback`. Không bao giờ xóa dòng `credit_ledger` hoặc `enrollment_orders`.

**Khóa và sổ.** Script rollback không tự lấy khóa và không tự sửa sổ. Khóa của runner là **khóa tư vấn phiên hai số `(173204, 1)`** (`apply_migration_locked.sql`); khóa một số `173204` là không gian khác và **không** chặn runner. Người chạy dùng **một phiên `psql` duy nhất** từ trước khi rollback đến sau khi xác minh và đối soát sổ; nếu phiên chết thì khóa tự nhả và sổ chưa bị đụng. Chỉ xóa dòng sổ khi rollback đã chạy thành công **và** kiểm hậu điều kiện bên dưới đã đạt; với `ON_ERROR_STOP`, lỗi ở bất kỳ bước nào dừng script trước lệnh xóa.

```bash
# ví dụ cho một file; chạy trong subshell sau khi đặt STAGING_REF và nạp stage3-lib.sh như lệnh 2:
#   . ~/.aver-private/stage3-lib.sh; STAGING_DB_URL="$(cat ~/.aver-private/staging_db_url)"; stage3_check_target
# (đổi tên file, hash rollback ở mục 6 phải khớp, và khối kiểm theo bảng bên dưới)
RB=503_credit_attempt_settle.sql
[ "$(shasum -a 256 backend/migrations/rollback/$RB | cut -d' ' -f1)" = "<hash rollback mục 6>" ] || exit 1
psql "$STAGING_DB_URL" -X -q -v ON_ERROR_STOP=1 -v RB="$RB" -v RBPATH="$PWD/backend/migrations/rollback/$RB" <<SQL
SELECT pg_advisory_lock(173204, 1);
\i :RBPATH
-- kiểm hậu điều kiện (xem bảng); lỗi ở đây dừng script, sổ chưa bị xóa
DO \$chk\$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'public' AND p.proname = 'fn_credit_settle_attempt') THEN
    RAISE EXCEPTION 'rollback chưa gỡ fn_credit_settle_attempt';
  END IF;
END \$chk\$;
DELETE FROM public._schema_migrations WHERE filename = :'RB';
SELECT pg_advisory_unlock(173204, 1);
SQL
```

Kiểm khóa có hiệu lực (làm một lần trước rollback đầu tiên): trong khi phiên rollback đang giữ `pg_advisory_lock(173204, 1)`, từ một phiên `psql` thứ hai chạy `SELECT pg_try_advisory_lock(173204, 1);` phải trả `f`. Nếu trả `t` thì dừng (khóa sai không gian), nhả khóa vừa lấy bằng `SELECT pg_advisory_unlock(173204, 1);` và báo.

| Rollback | Hậu điều kiện phải đạt trước khi xóa dòng sổ |
| --- | --- |
| 511 | thân `fn_access_code_entitlement_sync` **không còn** chuỗi `already_has_course` |
| 503 | không còn hàm `fn_credit_settle_attempt` (bảng `credit_attempt_outcomes` còn) |
| 387 | không còn hàm `fn_credit_convert_class` (bảng `credit_class_conversions` còn) |
| 385 | không còn hàm `fn_credit_expire_entitlements` và `fn_credit_grant_extra` |

Sau xóa sổ chạy Q1–Q6 và so với ảnh chụp trước. File không có trong bảng (383, 384) cần lời duyệt riêng và một khối kiểm do SA đưa ra trước khi chạy.

## 8. Điều chưa kiểm chứng

- Trạng thái thật của 383, 384, 385, 387, 503, 511 trên staging và production: chưa có số liệu (mục 3).
- Gói chưa được chạy lại trên PG sạch trong thread này; bằng chứng áp/rollback hiện có là bộ test PG17 của CI cho từng file (không chạy lại ở đây).
- 511: SA PASS đã có trên #2768, head `ad9eaf29fd` ([comment SA](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2768#issuecomment-7271747868), reviewer độc lập Opus 5.5 effort medium; #2768 đã merge). Hash `511_access_code_one_live_grant_per_course.sql` và `rollback/511_…` tại `ad9eaf29fd` **trùng từng ký tự** với bản trong mục 6 (kiểm bằng `git show ad9eaf29fd:… | sha256sum`). SA này chỉ nói về 511; 383, 384, 385, 387 và 503 chưa có SA PASS trong gói này.
- Việc bật `credit_metering` **không** thuộc gói này: sau khi áp, bật cờ cần một lời duyệt riêng, và các điều kiện khác của plan 5.4 (dữ liệu sản phẩm Q11, thư Resend khi bật `enrollment_orders`) không đổi.

## 9. Dòng Go mẫu (copy)

Gói này theo quy tắc "một gói, một Go" (đề xuất ở #2765, chưa merge tại thời điểm viết; nó viết cho promote production nên khung giờ áp không bắt buộc ở đây vì đích là staging). Hai dòng, theo thứ tự:

1. Duyệt gói và các lệnh đọc chỉ đọc ở mục 4 (chưa áp gì):

```
duyệt gói chặng 3 thương mại SHA <S> staging <STAGING_REF>: chạy lệnh 1 và lệnh 2 (chỉ đọc) mục 5, mốc còn thiếu <385 387 503 511>
```

2. Sau khi operator ghi kết quả Q1–Q6, so với gói và không lệch, Go cuối:

```
Go chặng 3 thương mại SHA <S> staging <STAGING_REF>: áp đúng <DANH SÁCH CÒN THIẾU, ví dụ 385 387 503 511> trong bộ 383 384 385 387 503 511 (hash mục 6, lệnh 3 mục 5, không dùng apply_migrations.sh); không bật cờ
```

`<S>` là SHA staging và `<STAGING_REF>` là mã dự án staging, coordinator điền lúc gửi, sau khi người gửi đã kiểm hash của chính SHA đó khớp mục 6 (lệnh 1 được chạy lại ở máy Mac mini với SHA này, trước lệnh 2 và 3). Mã dự án staging không có trong repo; lệnh áp từ chối chạy nếu mã đích lệch hoặc là production.
