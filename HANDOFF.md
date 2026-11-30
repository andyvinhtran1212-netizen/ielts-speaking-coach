# Bàn giao hiện hành · Aver Learning · 30/11/2026

**Tài liệu này phản ánh trạng thái trực tiếp ngày 30/11/2026 (giờ Việt Nam) sau đợt promote `#2750` (`main@612ba080d9a4`) và hoàn tất Wave 3–5 trên `staging@f383645a313c`.** Đọc theo thứ tự [HANDOFF.md](HANDOFF.md) → [DECISIONS.md](DECISIONS.md) → [TASKS.md](TASKS.md) → [CONTEXT.md](CONTEXT.md) → [AGENTS.md](AGENTS.md), cùng kho tiến độ chung [aver-tien-do](https://github.com/andyvinhtran1212-netizen/aver-tien-do). Khi bắt đầu thao tác, luôn đối chiếu lại với GitHub/Git thực tế.

---

## 1. Trạng thái Git & Môi trường đã xác minh

Repo ứng dụng: `andyvinhtran1212-netizen/ielts-speaking-coach`. Bare repo chính trên Mac mini: `/Volumes/Kingston SSD/Code/aver-r2-recovery.git`; mọi worktree hoạt động nằm dưới `/Volumes/Kingston SSD/Code/Aver-worktrees/`.

| Môi trường / Nhánh | Commit SHA | Trạng thái & Bằng chứng trực tiếp (30/11/2026) |
|---|---|---|
| **Production (`main`)** | `612ba080d9a4093cf98357a72a8bdb116e9c9100` | **LIVE:** PR [#2750](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2750) (`release/3e0e2d73b712`, giữ nguyên nhánh) merge lúc `2026-11-30T02:05:40Z`. Đã áp **B1–B6** trên Supabase `huwsmtubwulikhlmcirx` (`6/6` biên nhận `_schema_migrations`, `retained_locks = 0`, `runtime_flags_count = 4`). **Vercel prod** `dpl_6VNMbq8ihm9LzWptknV4bngDb7mQ` (`READY`, `isRollbackCandidate: true`). **Railway prod** `3bed544d-7277-440c-ab7e-a2264b7039cc` (`SUCCESS`, kích hoạt qua `railway redeploy --commit 612ba080d9a4093cf98357a72a8bdb116e9c9100` sau khi webhook GitHub không tự bắn). `/js/runtime-config.js` HTTP `200` (`release = 612ba080...`, `environment = production`, `gitRef = main`), Railway `/health` HTTP `200` (`status = ok, version = next`), `/` `200`, `/login` `200`, `/courses` `404`. |
| **Staging (`staging`)** | `f383645a313c6a89393d3ba3c8f22ad5eef6bb20` | **7/7 push workflows `success`** sau Wave 5 ([#2745](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2745)): [`46256203773`](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/46256203773) (`Staging release smoke`), [`46256203734`](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/46256203734) (`Next-native browser regression`), [`46256203721`](https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/actions/runs/46256203721) (`Tests`). Chứa thêm các PR sau mốc cắt `3e0e2d73b712`: `#2739`–`#2743`, `#2749` + bản sửa `#2752`, `#2751`, `#2660`, `#2723`, `#2656`, `#2744`, `#2745`. |
| **Rollback Baseline (`#2672`)** | `b488d4ef7e59fa6c49751bf358b1a3007433c755` | **Bảo toàn:** Vercel `dpl_ASq4haePV4fPMBoSWsauVfKxyAgK` (`READY`), Railway `6eda02b4-2474-4fa9-ae53-5de9ed7bf75d` (`SUCCESS`, `can roll back`), Supabase daily PHYSICAL backup `2026-11-29T17:30:34.129Z` (`Asia/Saigon: 30 Nov 26 00:30:34`, nút `Restore` sẵn sàng; **PITR chưa bật**). |

### Biên nhận Migration Production B1–B6 (`huwsmtubwulikhlmcirx`)

| Thứ tự | Tệp (`backend/migrations/`) | Feature group | `applied_at` (UTC) |
|---|---|---|---|
| **B1** | `401_writing_sample_review_signoff.sql` | `public_library_signoff` | `2026-11-30T00:55:34.681989+00:00` |
| **B2** | `442_learner_care_notes.sql` | `learner_care_notes` | `2026-11-30T01:28:12.149852+00:00` |
| **B3** | `451_incident_groups.sql` | `incident_groups` | `2026-11-30T02:02:33.95032+00:00` |
| **B4** | `420_users_today_seen_at.sql` | `learner_today` | `2026-11-30T02:03:00.217816+00:00` |
| **B5** | `502_response_pronunciation_sample.sql` | `pron_sample` | `2026-11-30T02:03:45.741312+00:00` |
| **B6** | `509_course_give_request_unique.sql` | `course_give_request` | `2026-11-30T02:05:00.599507+00:00` |

11 migration `pending_feature` khác (`385, 387, 388, 389, 394, 421, 445, 500, 503, 504, 505`) vẫn chưa áp trên production và an toàn khi các cờ tương ứng trên `public.runtime_flags` / Vercel đang tắt (`ADMIN_FRAME_V2` & `AVER_PUBLIC_COMMERCE` đều `unset`).

---

## 2. Worktree & Cấu hình làm việc hiện hành trên Mac mini

- **Cấu hình agent dùng chung:** nguồn Git ở `backend/scripts/agent-config/`; đã cập nhật an toàn qua PR `#2752` (`a41c152fb29b` trên `staging`, khép HOLD `7249070840` của `#2749`) để giữ nguyên hook phê duyệt hiện có của workspace thay vì ghi đè.
- **Worktree sạch vừa dùng trong đợt promote & Wave 5:**
  - `/Volumes/Kingston SSD/Code/Aver-worktrees/aver-shared-memory-20261130` (`codex/shared-memory-20261130`, PR cập nhật bộ nhớ chung này vào `staging`).
  - `/Volumes/Kingston SSD/Code/Aver-worktrees/aver-promote-3e0e2d73-qa` (detached `3e0e2d73b712`, dùng kiểm chứng HOLD 2 & HOLD 8).
  - `/Volumes/Kingston SSD/Code/Aver-worktrees/aver-learner-2745-w5` (`codex/learner-2635-replacement` @ `2514e95d`, đã merge vào `staging`).
  - `/Volumes/Kingston SSD/Code/AVER-TIEN-DO` (`main` @ `ca37d05`, kho tiến độ chung).

---

## 3. Quyền hạn, Nguyên tắc & Lưu ý vận hành còn hiệu lực

1. **Ranh giới quyền của Andy:** Không tự ý merge PR, gỡ `HOLD`, viết lại lịch sử Git, xóa nhánh (`--delete-branch`), bật/tắt feature flag, áp migration lên môi trường dùng chung hoặc deploy production khi chưa có phê duyệt rõ ràng qua `ask_question`.
2. **Định dạng hỏi quyết định:** Luôn nêu rõ phương án `(Recommended)` ở đầu kèm lý do ngắn và lựa chọn `HOLD – để nguyên`; gom thành câu hỏi ngắn thay vì hỏi nhỏ lẻ từng bước.
3. **Kỹ thuật Supabase & Railway:**
   - Khi áp migration lên Supabase hosted, bắt buộc dùng SQL qua khóa phiên `pg_advisory_lock(173204, 1)` + đối chiếu `public._schema_migrations` + kiểm tra `pg_locks = 0` tách rời; **không dùng** `supabase_mcp:apply_migration` vì lệch bảng sổ `_schema_migrations`.
   - Sau merge vào `main`, kiểm tra thực tế xem Railway production (`serviceId: f39c1a5d-02a9-4423-aa6e-f6e269e60d89`) có tự tạo deployment mới không; đợt `#2750` Railway không nhận webhook push GitHub nên đã phải dùng `railway redeploy --commit <M>`.

---

## 4. Toàn cảnh hàng đợi PR đang mở (26 PR ngày 30/11/2026)

### A. 16 PR sản phẩm (đều đang HOLD / `[HOÃN]` / WIP hoặc chờ điều kiện riêng)

| Nhóm | PR | Nhánh / Head SHA | Trạng thái & Điều kiện mở khóa |
|---|---|---|---|
| **Speaking QA HOLD (1)** | `#2709` | `24f0bc47` | Ready, `CLEAN`. Giữ **HOLD `7234921905`** chờ QA trực tiếp trên staging khi phiên thật sự hết hạn lúc chờ gửi audio. |
| **Admin mig 446 / `[HOÃN]` (5)** | `#2595` | `98f4124e` | Ready, `CLEAN`. Giữ **HOLD rollout `7208833141`** + migration `446`. Kéo theo Drafts `#2612` (`427ffca9`), `#2631` (`5a16ca74`), `#2661` (`76219712`, cờ `ADMIN_FRAME_V2`), và `#2666` (`b293cf41`, `[HOÃN]`). |
| **Listening CAS hoãn theo A3 (4)** | `#2733` | `0cfd7181` | `DIRTY`. Hoãn theo quyết định A3 (`7250955859`) chờ tách spec CAS backend. Kéo theo Draft `#2738` (`a05f8402`) và 2 Draft cũ `#2557` (`3e381bfb`), `#2584` (`4e6fbe54`). |
| **VietQR HOLD theo A3 (2)** | `#2746` | `e2359d43` | Draft, `CLEAN`. Giữ **HOLD** theo A3 chờ hoàn thiện màn thanh toán `G05-T12`; Draft gốc `#2486` (`1192beff`) giữ mở đến khi `#2746` merge. |
| **Writing R119 HOLD (3)** | `#2729` | `1a7eb0da` | Draft, `BLOCKED`. Giữ **HOLD `7237605325`** (bản `50492eec` & `#2590` `5bec8a88` giữ mở làm cha cũ). |
| **Mock mig 510 WIP (1)** | `#2717` | `3ba0ea45` | Draft, `DIRTY`, `[WIP, paused]`. Đã có bản sửa rollback `510` ở `Aver-worktrees/aver-2717-rollback`, chờ chốt đồng bộ nhánh. |

### B. 10 PR Dependabot mới (mở sau promote `#2750`)

- **6 PR nhắm `staging`:** `#2753` (`actions/setup-node`), `#2754` (`actions/download-artifact`), `#2755` (`@playwright/test`), `#2756` (`tailwindcss`), `#2757` (`lucide`), `#2758` (`backend-requirements`, 24 package).
- **4 PR nhắm `main`:** `#2759` (`glob` & `@sentry/nextjs`), `#2760` (`source-map-js`), `#2761` (`minimatch` & `@sentry/nextjs`), `#2762` (`pytest`).
- *(9 PR Dependabot cũ `#2683`–`#2691` đã được đóng trong Wave 3 cùng `#2622`, `#2596`, `#2589`; chuỗi 7 PR học viên `#2635` → `#2628` → `#2636` → `#2621` → `#2602` → `#2588` → `#2570` và `#2616` đã đóng trong Wave 4–5, giữ nguyên toàn bộ nhánh.)*

---

## 5. Bước tiếp theo theo thứ tự

1. **Merge PR cập nhật bộ nhớ chung này** (`codex/shared-memory-20261130` → `staging`) sau khi Andy duyệt & CI đạt, rồi đồng bộ lại liên kết trong `AVER-TIEN-DO` nếu cần.
2. **Giám sát production 48–72 giờ & smoke nghiệm thu** (khi Andy duyệt phạm vi tài khoản thử/tài khoản tổng hợp trên `main@612ba080`).
3. **Đợt bảo trì & xử lý tiếp theo (cần duyệt riêng từng nhóm):**
   - Rà soát & phân loại 10 PR Dependabot mới (`#2753`–`#2762`).
   - Kiểm tra QA trực tiếp `#2709` trên staging (`7234921905`) và mở follow-up PR cho nhánh `_advanceTestMode` của `#2721`.
   - Tách spec CAS backend cho Listening (`#2733`/`#2738`) và hoàn tất màn thanh toán `G05-T12` trước khi mở `#2746`.
