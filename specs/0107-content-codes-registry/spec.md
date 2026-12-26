---
id: CONTENTCODES-0107
title: Canonical content codes, registry, aliases, classification columns, and D-031 rules across all four skills
status: draft
risk: high
owner: product
---

# Spec · Quy ước mã tài liệu, sổ đăng ký, bí danh, cột phân loại và quy tắc D-031 cho bốn kỹ năng (`D-029`, `D-030`, `D-031`, `D-034`) `[CHỜ ANDY DUYỆT]`

Nguồn quyết định & kiểm kê: `AVER-TIEN-DO` [`02-DECISIONS.md`](../../02-DECISIONS.md) (`D-029`, `D-030`, `D-031`, `D-032`, `D-034`), [`03-BACKLOG.md` mục 10](../../03-BACKLOG.md), `brainstorm/2026-12-04-ma-tai-lieu-va-kho-de.md`, `handoffs/2026-12-04-ma-tai-lieu-ket-qua-production.md`, và `handoffs/2026-12-04-d3-d5-kiem-chi-doc-production.md`. Không viết mã ứng dụng hay migration trong PR spec này.

## Problem

Hệ thống nội dung của cả bốn kỹ năng (**Writing, Speaking, Reading, Listening**) và kho bài tập hiện không có quy ước mã chung, không có sổ đăng ký mã trong repo và thiếu ràng buộc duy nhất hiệu quả ở DB:

1. **Speaking & Writing thiếu mã cố định trong DB:** `topics`, `topic_questions` và `writing_prompts` chỉ có `id` UUID; mã `p1-001`, `T2-01`, `A01`, `G06` chỉ nằm ở file JSON nguồn. Hai importer phải đối chiếu theo chuỗi dễ đổi (`(part, title, category)` với `category` chứa nhãn đợt forecast tiếng Việt; `(task_type, title)` với `legacy_titles`), dẫn đến trùng bản ghi khi đổi tiêu đề hoặc sang đợt mới. Học viên Speaking chọn chủ đề bằng tiêu đề (`ilike(title) limit 1`), dễ chọn nhầm chủ đề trùng tên (đã thấy hai chủ đề Part 3 "Cities", hai "Intelligence", hai Part 1 "Shoes" đang bật trên production).
2. **Reading & Listening nhiều chuẩn mã, nhiều danh tính và Listening `listening_content` chưa có mã:** Có ít nhất 15 kiểu mã (`ILR-*`, `AVR-READ-*`, `pkg-*`, `source-*`, `MOCK0016-*`, `MOCK-<uuid>-*`, `AVER-U*`, `C5-MOCK*`). Một đề Cambridge tồn tại ở 2–4 dòng độc lập (`ILR-*-CAM-*`, `MOCK0016-*-REV01`, `MOCK-<uuid>-*`), khiến `user_feedback` và bản sửa bị phân tán; `listening_tests` cho phép nhiều dòng `archived` trùng `test_id` (8 mã trùng, 20 dòng trên production); `listening_content` (1.112 dòng Kho bài nghe) chưa có cột `code`.
3. **Kho bài tập `quiz_banks` thiếu ràng buộc duy nhất thực chất và mất liên kết câu khi nạp lại:** `UNIQUE(skill_area, topic_id, code)` vô tác dụng khi `topic_id IS NULL`; nhiều dòng dùng cùng `qid` ở nhiều bank (2.343 `qid` trên production); 137 bộ Grammar cũ `G-<slug>` vẫn `is_published=true` song song 90 bản hiện hành `~hash16`.
4. **Thông tin thay đổi được nhúng vào mã/tiêu đề/tag:** Level, task, thứ tự buổi, khoá học (`course:N` vs `course_level`), dạng câu hỏi (3 bộ từ vựng Task 2 không khớp), chủ đề (4 hệ song song) và đợt forecast (`topics.category` đọc cứng nhãn tiếng Việt) trộn lẫn vào tên và mã, rồi giao diện parse ngược chuỗi để lọc hoặc sắp xếp.
5. **Hiểu nhầm trạng thái con nháp (`D3` / `D-031`):** 59 đề Reading/Listening full (và 50 mini, 47 Reading `MOCK`) đang `published` có section/passage `draft`; kiểm chứng production xác nhận 790 bài đã nộp đều có điểm bình thường vì đề chạy theo trạng thái đề cha. Nếu bộ kiểm mã xem phần con nháp là lỗi sẽ chặn nhầm toàn bộ kho.

## Scope

- Áp dụng đồng bộ cho **cả bốn kỹ năng ngay từ đầu** (**Writing, Speaking, Reading, Listening**) cùng kho bài tập (`quiz_banks`), các bảng câu hỏi con và bảng mẫu Thư viện liên quan:
  1. Chuẩn hoá 3 lớp định danh (`id` UUID, `code` bất biến, `slug` đổi được).
  2. Quy ước `code` cho nội dung mới (`<kỹ năng>-<loại>-<số>`, đề Cambridge, câu `<mã>#Q<NN>`, lô nhập `BATCH-YYYYMMDD-NN`, ảnh Writing Task 1 theo mã).
  3. Sổ đăng ký mã trong repo (`backend/content/code_registry.json`) và bảng bí danh trong DB (`content_code_aliases`).
  4. Bộ kiểm mã dùng chung chạy ở mọi lần nhập thử (`--dry-run`), nhập thật và trong CI, tích hợp sẵn quy tắc `D-031`.
  5. Cột `code` (duy nhất toàn bảng kể cả dòng đã cất/tắt) và các cột phân loại chuẩn hoá (`collection`, `primary_question_type`, `level`, `part`, `topic`, forecast `window_start`/`window_end`, `display_order`, `parent_code`).
  6. Quy tắc ghi nhận phiên bản cũ / bản trùng (`D1`, `D2` của `D-030`) và quy trình điền mã cho toàn bộ mục hiện có sau dọn dữ liệu `D1–D7`.
  7. Khoá phạm vi migration việc 4 gồm cả phần tách `K-D29-2b` (`sessions.topic_id` + `admin/topics` bulk nguyên tử theo `D-034` A3).

## Non-goals

- Không sửa đổi bất kỳ file mã nguồn Python/TypeScript, migration SQL hay dữ liệu production nào trong PR spec này.
- Không đổi tên hàng loạt các mã cũ đang gắn với lịch sử bài làm của học viên (`C<n>-B<NN>`, `M30-*`, `G-*`, `ILR-*`, `AVR-*`); mã cũ giữ nguyên hoặc ánh xạ qua `content_code_aliases`.
- Không khôi phục liên kết `qid` cũ của `C1-B01` (`D-030` điểm 5, `D-032`).
- Không đăng hàng loạt passage/section `draft` của các đề đang `published` (`D-031`).
- Không triển khai ngay hợp đồng chạy lô và giao diện admin/học viên (thuộc `CONTENTBATCH-0087` và các phiếu việc 5–7 ở `03-BACKLOG.md` mục 10).

## Users and journeys

- **Người soạn nội dung & admin vận hành:** Gán/cấp mã mới từ sổ đăng ký repo, chạy `--dry-run` để kiểm định dạng, phân loại và trùng/bí danh trước khi chạm DB, tra cứu và sửa đúng một bản ghi duy nhất theo `code` ở mọi kỹ năng (gồm Speaking, Writing và Kho bài nghe).
- **Kỹ sư CI & reviewer:** Chạy bộ kiểm mã tự động trên mọi PR đụng nội dung/sổ mã để chặn trùng mã, sai định dạng, thiếu phân loại bắt buộc hoặc nhồi thông tin biến đổi vào mã mới trước khi merge.
- **Học viên:** Chỉ thấy tên bài, bộ sưu tập, level, dạng câu, đợt forecast và thứ tự học (`display_order`); không bao giờ nhìn thấy `code` hay UUID nội bộ trên giao diện học viên.

## Requirements

- **FR-001:** (Ba lớp định danh tách bạch và ranh giới mã mới / mã cũ) Hệ thống tách rõ ba định danh: `id` (`UUID` làm khoá ngoại/liên kết nội bộ trong DB), `code` (`TEXT`, bất biến sau khi tạo, duy nhất toàn bảng kể cả dòng `archived`/`is_active=false`), và `slug` (đường dẫn URL hiển thị, có thể đổi kèm lịch sử redirect). Luật định dạng tách thành hai nhóm:
  - **Mã cấp mới (`FR-002`):** bắt buộc dùng chữ in hoa, số, gạch nối và dấu `#` theo regex `[A-Z0-9-#]+`.
  - **Mã cũ / bí danh đã đăng ký (`FR-005`, `FR-011`):** các mã đang gắn dữ liệu thật như `G-*` có chữ thường (ví dụ `G-sentence-structures-simple-sentence` trong `backend/content/master30-assigned-practice/v1.json`), hậu tố `~hash16`, `pkg-*`, `source-*`, `C<n>-*`, `M30-*`, `ILR-*`, `AVR-*` được bảo toàn nguyên chuỗi, miễn khỏi regex chữ hoa `[A-Z0-9-#]+` của mã cấp mới (vẫn kiểm tra duy nhất toàn bảng và khớp sổ đăng ký mã cũ / bảng bí danh). Học viên không thấy `code` hoặc `id` nội bộ trên bất kỳ màn học viên nào.
- **FR-002:** (Cấu trúc mã cho nội dung mới ở 4 kỹ năng) Nội dung mới dùng mẫu `<KỸ_NĂNG>-<LOẠI>-<SỐ>`:
  - Reading (`RD`): `RD-FT-NNNN` (full test), `RD-MT-NNNN` (mini test), `RD-DR-NNNN` (drill theo dạng câu), `RD-LS-NNNN` (bài học nền tảng), `RD-VC-NNNN` (đọc theo từ vựng).
  - Listening (`LS`): `LS-FT-NNNN` (full test), `LS-MT-NNNN` (mini test), `LS-DR-NNNN` (drill theo dạng câu), `LS-LS-NNNN` (bài học nền tảng), `LS-QP-NNNN` (luyện nhanh / practice), `LS-LB-NNNN` (Kho bài nghe `listening_content`).
  - Speaking (`SP`): `SP-P1-NNNN` (chủ đề Part 1), `SP-P2-NNNN` (thẻ gợi ý Part 2), `SP-P3-NNNN` (bộ câu hỏi Part 3), và `SP-LS-NNNN` (bộ câu theo buổi khoá học nếu chuyển từ `speaking_lesson_sets`). Bộ Part 3 đi sau thẻ Part 2 lưu `parent_code` trỏ tới `code` của thẻ `SP-P2-NNNN` tương ứng.
  - Writing (`WT`): `WT-1A-NNNN` (Task 1 Academic), `WT-1G-NNNN` (Task 1 General), `WT-T2-NNNN` (Task 2). Ảnh Task 1 lưu theo mã tại `prompts/<WT-CODE>/<sha>.<ext>`.
  - Đề Cambridge chính thức giữ định danh tự nhiên theo sách và bài kiểm tra: `RD-FT-CAM-B<book>T<test>` và `LS-FT-CAM-B<book>T<test>` (ví dụ `RD-FT-CAM-B15T4`, `LS-FT-CAM-B20T4`).
  - Câu hỏi con định danh bằng `<MÃ_ĐỀ>#Q<NN>` (ví dụ `RD-FT-0001#Q07`, `SP-P1-0001#Q03`), số câu `>= 1` đệm tối thiểu 2 chữ số. Lô nhập định danh bằng `BATCH-YYYYMMDD-NN` (ví dụ `BATCH-20261204-01`).
- **FR-003:** (Cấm nhồi thuộc tính biến đổi và đánh số liên tục) Mã mới không được mã hoá level (`L1/L2`), thứ tự hiển thị, số câu hỏi, tiêu đề, mã khoá học (`C1..C5`) hay nhãn đợt forecast. Dải số thứ tự `<SỐ>` (tối thiểu 4 chữ số `0001`..`9999`, mở rộng khi vượt 9999) chạy tăng liên tục trên toàn kho theo từng cặp `(kỹ năng, loại)` và không bao giờ đánh lại từ `0001` theo quý forecast hoặc từng lô nhập.
- **FR-004:** (Sổ đăng ký mã trong repo) Repo chứa một file sổ đăng ký chuẩn (`backend/content/code_registry.json`, do CI xác thực) lưu: phiên bản schema, danh sách tiền tố hợp lệ theo 4 kỹ năng, bộ từ vựng chuẩn cho cột phân loại, watermark số thứ tự cao nhất đã cấp cho từng `(kỹ năng, loại)`, bảng ánh xạ mã chính thức đã cấp và các bí danh lịch sử. Mọi script tạo mã mới hoặc nhập lô phải đọc/đối chiếu sổ này.
- **FR-005:** (Bảng bí danh và bảo toàn mã cũ `content_code_aliases`) Mã cũ đang gắn với dữ liệu thật (`C<n>-B<NN>`, `C1-REV-*`, `C1-CHECKUP-*`, `M30-*`, `G-*` gồm cả chữ thường/`~hash16`, `ILR-*`, `AVR-*`, `pkg-*`, `source-*`, `AVER-U*`, `C5-MOCK*`) giữ nguyên không đổi tên hàng loạt. DB bổ sung bảng `content_code_aliases(alias_code TEXT PRIMARY KEY, canonical_code TEXT NOT NULL, entity_kind TEXT NOT NULL, entity_id UUID NOT NULL, is_historical_version BOOLEAN NOT NULL DEFAULT FALSE, note TEXT, created_at TIMESTAMPTZ)` (kiểm tra chống đụng độ không phân biệt hoa/thường để một `alias_code` không trùng bất kỳ `canonical_code` đang hoạt động của thực thể khác, trong khi giữ nguyên nguyên văn chữ hoa/thường của mã cũ đã đăng ký). Khi giải mã bí danh:
  - Bí danh của bản chính (`is_historical_version = false`) giải về đúng `entity_id` của bản chính mang `canonical_code`.
  - Bí danh gắn một phiên bản lịch sử cụ thể (`is_historical_version = true`, ví dụ `<CANONICAL_CODE>-V<N>` hoặc bản gốc đã cất của `D2`) giữ cả `canonical_code` (để truy ngược dòng họ khi nhập lại) lẫn `entity_id` trỏ đúng bản lịch sử đó (để mở bài làm, đáp án và phản hồi cũ đúng phiên bản theo `FR-010`). Riêng `REV01` ở nhóm `D2` thực hiện theo luật `FR-010(a)` (là bản chính khi đã đối chiếu đáp án/lời giải hoặc bản gốc chưa từng đăng cho học viên).
  - Tham chiếu cũ thực sự mơ hồ không quy về được một phiên bản duy nhất phải giữ nguyên tham chiếu gốc và đưa vào hàng đối soát thay vì tự gán về bản chính.
- **FR-006:** (Bộ kiểm mã dùng chung với luật riêng cho mã mới và mã cũ đã đăng ký) Xây dựng một module validator dùng chung chạy tự động ở: (a) mọi lệnh `--dry-run` và `--import` của script nhập ở cả 4 kỹ năng, và (b) job CI bắt buộc khi PR chạm nội dung hoặc sổ đăng ký mã. Validator áp dụng hai đường kiểm tra tách biệt:
  - **Với mã cấp mới (hoặc mã chưa đăng ký trong sổ mã cũ / bí danh):** từ chối nếu `code` trống/khoảng trắng/`UNKNOWN`, sai regex chữ hoa `[A-Z0-9-#]+` hoặc sai mẫu `FR-002`, chứa token biến đổi bị cấm (`L1`, `REV01`, năm/quý forecast), `parent_code` của `SP-P3` không tồn tại hoặc không phải `SP-P2`, `question_ref` trùng trong cùng đề/chủ đề, trùng `code`/`alias_code` của thực thể khác, hoặc giá trị phân loại ngoài danh mục chuẩn.
  - **Với mã cũ / bí danh đã đăng ký (ví dụ bộ Grammar `G-*` như `G-sentence-structures-simple-sentence` và biến thể `~hash16`):** miễn trừ khỏi regex chữ hoa `[A-Z0-9-#]+` và mẫu mã mới, chỉ kiểm tra khớp danh sách đã đăng ký hợp lệ + toàn vẹn tham chiếu/chống trùng chéo với thực thể khác + giá trị phân loại hợp lệ. Bộ test CI bắt buộc có ca hồi quy xác nhận một bank Grammar cũ đã đăng ký hợp lệ đi qua bình thường trong khi một mã cấp mới sai định dạng chưa đăng ký bị từ chối.
- **FR-007:** (Quy tắc trạng thái con theo `D-031`) Bộ kiểm mã, validator nhập liệu và màn kiểm kho quy định rõ: với Reading (`reading_tests` -> `reading_passages`) và Listening (`listening_tests` -> `listening_content`), trạng thái hiển thị cho học viên chạy theo trạng thái của **đề cha**. Một đề cha `published` có passage/section ở trạng thái `draft` (hoặc `archived` lịch sử không dùng ở runtime) là **hợp lệ** theo thiết kế; bộ kiểm **không** được báo lỗi hoặc tự động `publish` phần con.
- **FR-008:** (Cột `code` duy nhất toàn bảng kể cả bản đã cất) Sau khi dọn `D1–D7`, bổ sung cột `code TEXT NOT NULL` kèm ràng buộc `UNIQUE` toàn bảng (bao gồm cả dòng `archived`/`is_active = false`) cho `topics`, `topic_questions` (hoặc cặp duy nhất `(topic_id, code)` và `code UNIQUE` toàn bảng), `writing_prompts`, `listening_content`, và nâng ràng buộc `listening_tests.test_id` / `reading_tests.test_id` / `quiz_banks(skill_area, code)` lên duy nhất thực chất không bỏ sót dòng `topic_id IS NULL` hay bản `archived`.
- **FR-009:** (Cột phân loại chuẩn hoá thay thế chuỗi/tag/tiêu đề) Bổ sung các cột phân loại tường minh cho bốn kỹ năng dùng một từ điển thống nhất trong sổ đăng ký:
  - `collection TEXT` (nguồn/bộ sưu tập, ví dụ `cambridge-15`, `aver-core`, `ielts-forecast`; bắt buộc ở Reading/Listening/Writing/Speaking mới để hết tình trạng 127 đề Reading thiếu nguồn).
  - `primary_question_type TEXT` (một từ điển dạng câu chính cho mỗi kỹ năng: hợp nhất Task 2 essay type về cùng bộ chuẩn của `writing_samples`, Task 1 `line|bar|pie|table|process|map|mixed` và GT `formal|semi_formal|informal`, Speaking câu hỏi chuẩn hoá để thay các giá trị tự do/`""`, Reading/Listening map khớp từ điển drill).
  - `level TEXT` (chuẩn hoá một hệ mức độ/band mục tiêu; thay thế đồng bộ `course:N` trong tag Writing với `course_level`).
  - `part SMALLINT` (Speaking `1|2|3`, Listening `1..4`, Reading `1..3` khi áp dụng).
  - `topic TEXT` (trỏ một hệ chủ đề chuẩn hoá dùng chung giữa Kho đề và Thư viện công khai `library_topics`/`content_topics`).
  - `window_start DATE`, `window_end DATE` (cột ngày đợt forecast cho Speaking `topics`, thay thế việc nhúng chữ `"Mốc tham khảo ..."` vào `category` và parse cứng trong frontend admin).
  - `display_order INTEGER` (cột sắp xếp hiển thị cho cả học viên và admin, thay thế việc sắp theo `created_at` hoặc tách số bằng regex từ `test_id`).
- **FR-010:** (Quy tắc phiên bản cũ & hợp nhất trùng `D1`, `D2` — tách tra cứu nhập lại khỏi mở bản lịch sử) Không xoá bản ghi đã có bài làm/phản hồi; mọi quy trình phải tách rạch ròi ba chế độ xử lý sau:
  - **(a) Tra cứu khi nhập lại / tái nhập (re-import lookup -> bản chính):** Đối với `D1` (8 mã Listening có bản `published` và nhiều bản `archived` cùng `test_id`) và `D2` (69 đề Cambridge 2 danh tính + 14 bản sao `MOCK-<uuid>-*`), mỗi `(skill, book, test)` hoặc đề gốc chỉ có đúng **một** bản chính mang `canonical_code` (`RD-FT-CAM-BxxTy` / `LS-FT-CAM-BxxTy` hoặc mã chuẩn đang phục vụ học viên). Khi script nhập chạy `--dry-run` / `--import` theo mã chuẩn, bí danh bản chính (`ILR-*-CAM-*`) hoặc mã bản sao đã liên kết `canonical_code`, bộ nhập khớp về đúng UUID **bản chính** để cập nhật một nguồn mà không sinh thêm bản trùng mới; bản đang `published` cho học viên không bị đổi bất ngờ. Riêng 69 đề Cambridge của `D2` có hai danh tính: bản đã sửa (`MOCK0016-...-REV01`) là bản chính và mang `canonical_code`; bản gốc được cất làm bản lịch sử. Bản đã sửa chỉ thành bản chính khi đáp án của nó đã được so với bản gốc, và lời giải đã gắn hoặc bản gốc không có lời giải. Ngoại lệ: bản gốc chưa từng đăng cho học viên thì bản đã sửa là bản chính ngay. Sau khi đổi, bí danh `ILR-*-CAM-*` khi nhập lại trỏ về bản chính mới, không về bản đã cất. Bài làm, đáp án và phản hồi cũ vẫn mở đúng bản lịch sử theo (b).
  - **(b) Tra cứu theo phiên bản cố định & liên kết lịch sử (version-pinned lookup -> đúng bản lịch sử):** Mọi bản cũ của nhóm `D1` (`<CANONICAL_CODE>-V<N>` hoặc `<CANONICAL_CODE>-ARCHIVED-<YYYYMMDD>-<N>`) và bản gắn phiên bản cụ thể ở nhóm `D2` (ví dụ bản gốc đã cất hoặc bản sao `MOCK-<uuid>-*`) lưu dòng riêng với `canonical_code` / `version_of` trỏ dòng họ bản chính nhưng giữ nguyên `entity_id` riêng trong bảng gốc và trong `content_code_aliases` (`is_historical_version = true`). Mọi thao tác **tra cứu theo mã gắn phiên bản** và mọi **liên kết bài làm (`attempt`), đáp án/lời giải (`answer-key`) và phản hồi theo câu (`user_feedback`)** của phiên bản đó phải mở đúng **UUID (`entity_id`) của phiên bản lịch sử đó** — **không** được tự chuyển sang UUID bản chính (vì bản chính mới hơn có thể đã đổi câu hỏi hoặc đáp án).
  - **(c) Tham chiếu cũ thực sự mơ hồ (ambiguous legacy reference -> giữ gốc & đối soát):** Nếu một dòng `user_feedback` hoặc tham chiếu lịch sử chỉ mang mã/chuỗi cũ dùng chung cho nhiều phiên bản khác nhau của nhóm `D1`/`D2` mà không đủ căn cứ định danh chắc chắn về một phiên bản cụ thể, hệ thống **giữ nguyên tham chiếu gốc** (không ghi đè và không tự chuyển phản hồi sang bản chính) và **đưa vào hàng đối soát (`reconciliation`)** để xử lý theo dấu vết thời điểm/bài làm hoặc soát xét thủ công.
- **FR-011:** (Chiến lược điền mã cho dữ liệu hiện có) Việc điền mã ở bước migration việc 4 tuân thủ thứ tự tất định:
  - `reading_tests` & `listening_tests`: giữ nguyên mã chuẩn hiện hành của bản chính (`ILR-*`, `AVR-*`, `pkg-*`, `source-*`, `AVER-U*`) hoặc ánh xạ Cambridge chuẩn qua `content_code_aliases`; `reading_passages` giữ `slug` hiện hành kèm `code = <parent_code>#P<order>` (L3) hoặc `RD-DR/VC-...` khi chuẩn hoá; `listening_content` (`1.112` dòng) điền `LS-LB-NNNN` cho bài lẻ Kho bài nghe và `<parent_code>#S<section_num>` (kèm số phụ cho đoạn cắt) cho section thuộc đề.
  - `topics` (`314` chủ đề Speaking) & `topic_questions` (`1.467` câu): sau khi xong `D4` (gộp hai "Shoes" và quyết định 2 topic Part 3 rỗng), điền `SP-P1-NNNN` / `SP-P2-NNNN` / `SP-P3-NNNN` theo thứ tự tất định `(part, is_active DESC, created_at, id)` để mọi dòng (kể cả 18 chủ đề đã tắt trùng tên) đều nhận mã duy nhất, ghi bí danh `p1-NNN` không mơ hồ vào `content_code_aliases`, tách `topics.category` forecast sang `window_start`/`window_end`, và điền `topic_questions.code = <topic_code>#Q<NN>` (sau khi đánh lại thứ tự 49 vị trí `order_num` trùng).
  - `writing_prompts` (`106` đề): sau khi xong `D7` (cất 2 đề thử), điền `WT-1A-NNNN` / `WT-1G-NNNN` / `WT-T2-NNNN` theo thứ tự `(task_type, created_at, id)`, ghi khoá manifest (`T2-NN`, `A-NN`, `G-NN`) và `legacy_titles` vào `content_code_aliases`, đồng bộ `course:N` sang `course_level`.
  - `quiz_banks`: giữ nguyên toàn bộ `C<n>-*`, `M30-*`, `G-*`, `L<NN>` và đặt ràng buộc duy nhất có hiệu lực (sau khi `D6` xử lý xong 137 bộ Grammar cũ theo hướng dẫn không còn tham chiếu).
- **FR-012:** (Gộp `K-D29-2b` vào migration việc 4 theo `D-034` A3) Migration việc 4 bổ sung cùng đợt hai sửa đổi Speaking đã tách từ `K-D29-2a`: (a) cột/liên kết `sessions.topic_id` (`UUID` FK trỏ `topics.id`) và đường chọn chủ đề/sinh câu hỏi dùng `topic_id` chính xác thay `ilike(title) limit 1` (vẫn tương thích lùi an toàn cho phiên lịch sử chỉ có tên chủ đề), và (b) RPC/giao dịch nguyên tử cho `POST /admin/topics/bulk` để chuẩn hoá + kiểm trùng + chèn trong cùng một lock/transaction.

## Acceptance scenarios

### Scenario 1 — Cấp mã và chạy thử nhập 4 kỹ năng với bộ kiểm mã
- **Given** sổ đăng ký `backend/content/code_registry.json` chứa trạng thái kho và `D-031` đang bật trong validator
- **When** chạy `--dry-run` nhập lô gồm 1 đề Writing (`WT-T2-0200`), 1 chủ đề Speaking (`SP-P2-0200`) kèm Part 3 (`SP-P3-0201`, `parent_code=SP-P2-0200`), 1 đề Reading Cambridge (`RD-FT-CAM-B15T4`), và 1 bài Kho bài nghe (`LS-LB-0200`)
- **Then** validator thông qua định dạng, mức/dạng câu/chủ đề chuẩn, xác nhận không trùng mã hay bí danh, xuất diff theo `code` với mã lô `BATCH-YYYYMMDD-NN`, và không tạo bản ghi trùng.

### Scenario 2 — Chặn mã rác, trùng bí danh hoặc nhồi metadata biến đổi
- **Given** một file nhập Reading có `Test ID = UNKNOWN` hoặc một đề Speaking mới đặt mã `SP-P1-0001-L2-FORECAST09` hoặc trùng `alias_code` đã đăng ký của Cambridge
- **When** chạy `--dry-run`, `--import` hoặc mở PR chạm file nội dung trên CI
- **Then** validator từ chối ngay ở bước kiểm trước khi ghi DB và fail CI với thông báo chỉ rõ dòng/mã vi phạm.

### Scenario 2b — Miễn trừ mã Grammar cũ đã đăng ký (`G-*` / `~hash16`) nhưng chặn mã mới sai định dạng
- **Given** sổ đăng ký `backend/content/code_registry.json` đã ghi nhận các mã Grammar cũ hợp lệ (gồm `G-sentence-structures-simple-sentence` từ `backend/content/master30-assigned-practice/v1.json` và các phiên bản `~hash16`)
- **When** chạy validator cho hai trường hợp: (a) tái nhập bộ Grammar cũ có mã đã đăng ký `G-sentence-structures-simple-sentence` (chữ thường), và (b) nhập một đề/bank mới chưa đăng ký có mã sai định dạng (ví dụ `wt-t2-0201` hoặc `RD-bad_code!`)
- **Then** ca (a) được validator thông qua (`PASS`, bảo toàn nguyên mã cũ), còn ca (b) bị từ chối ngay (`FAIL`) với lỗi vi phạm regex mã cấp mới.

### Scenario 3 — Quy tắc `D-031`: đề `published` có phần con `draft` vẫn hợp lệ
- **Given** một đề Listening full hoặc Reading MOCK đang `status='published'` có các `listening_content` hoặc `reading_passages` ở `status='draft'`
- **When** chạy bộ kiểm kho / validator nhập thử toàn kho
- **Then** validator xác nhận trạng thái hợp lệ (`PASS`, 0 lỗi) và không tự động đổi trạng thái phần con sang `published`.

### Scenario 4 — Tách biệt tra cứu nhập lại (`canonical`), mở bản lịch sử (bản gốc đã cất / hai phiên bản khác đáp án) và đối soát mã mơ hồ
- **Given** một đề Cambridge (`RD-FT-CAM-B15T4`) hoặc đề Listening `D1` có **hai phiên bản khác đáp án** ở câu 3: bản lịch sử `V1` (bản gốc đã cất của `D2` / `<CANONICAL_CODE>-V1`, `is_historical_version=true`, đáp án câu 3 là `"TRUE"`) đã có liên kết bài làm (`attempt`), đáp án/lời giải cũ và một dòng `user_feedback`; bản chính hiện hành `V2` là bản đã sửa (`MOCK0016-PROD-20261006-ILR-RDG-CAM-B15-T4-REV01` mang `canonical_code` `RD-FT-CAM-B15T4`, đáp án câu 3 đã sửa thành `"FALSE"`); và thêm một dòng `user_feedback` cũ mang mã `D1` dùng chung mơ hồ không xác định được là `V1` hay `V2`
- **When** (1) script nhập chạy tái nhập đề theo mã chuẩn `RD-FT-CAM-B15T4` (hoặc bí danh dòng chính `ILR-RDG-CAM-B15-T4`), (2) hệ thống mở mã gắn phiên bản lịch sử của `V1` cùng liên kết bài làm, đáp án/lời giải và phản hồi gắn với `V1`, và (3) bộ phân giải xử lý dòng `user_feedback` mang mã `D1` mơ hồ
- **Then** (1) lượt tái nhập khớp đúng UUID bản chính `V2` (`REV01`) và không tạo bản trùng thứ 3; (2) tra cứu theo mã lịch sử của `V1` cùng liên kết bài làm, lời giải và phản hồi của `V1` vẫn trỏ và mở đúng UUID của bản gốc đã cất `V1` với đáp án câu 3 là `"TRUE"` (không trỏ nhầm sang bản chính `V2`); và (3) phản hồi mang mã mơ hồ giữ nguyên tham chiếu gốc và đi vào hàng đối soát thay vì tự chuyển sang bản chính `V2`.

### Scenario 5 — Speaking `K-D29-2b` chọn đúng chủ đề trùng tên bằng `topic_id`
- **Given** DB có hai chủ đề Part 3 cùng tiêu đề ở hai trạng thái/đợt khác nhau nhưng khác `id` và `code` (`SP-P3-0001` bật, `SP-P3-0039` tắt hoặc lưu trữ)
- **When** học viên mở phiên Speaking với chủ đề được chọn hoặc admin chạy `POST /admin/topics/bulk` song song hai lô cùng tiêu đề
- **Then** `sessions.topic_id` gắn cố định vào đúng UUID đã chọn lúc mở phiên (không rơi sang `ilike limit 1`), và hai lô bulk đồng thời chỉ ghi một chủ đề hợp lệ còn lô trùng bị từ chối sạch.

## Edge cases

- **Dữ liệu cũ chưa điền mã trong giai đoạn chuyển tiếp:** Các script/query đọc phải phân biệt bảng đã chạy backfill việc 4 với môi trường chưa backfill; không tự sinh `UNKNOWN` hay fallback âm thầm theo tiêu đề khi `code` đã bắt buộc.
- **Tái nhập cùng `code` trên bài đang giao (`class_assignments`) hoặc đã có bài làm (`quiz_sessions`, `reading_test_attempts`, `listening_test_attempts`):** Giữ nguyên chặn ghi đè bài đang giao (`#2909`) và chặn thay đổi không có cờ thay thế tường minh (hợp đồng việc 5 trong `CONTENTBATCH-0087`).
- **Tài khoản bị xoá hoặc phản hồi lịch sử:** Phiên bản cũ ở `D1`/`D2` chỉ đánh dấu lưu trữ + trỏ `canonical_code`, không xoá cứng để giữ nguyên toàn vẹn lịch sử thi/feedback.
- **Độ dài số thứ tự vượt 4 chữ số (`> 9999`):** Regex `code` cho phép mở rộng lên `5+` chữ số (`\d{4,}`) mà không phá các mã 4 chữ số đã cấp.
- **Học viên chỉ có tên chủ đề từ phiên Speaking trước migration việc 4 (`topic_id IS NULL`):** Đường đọc/tiếp tục phiên giữ tương thích ngược bằng fallback an toàn có log cảnh báo khi thiếu `topic_id`, không tự đoán nếu khớp nhiều chủ đề.

## Success criteria

- Sổ đăng ký `backend/content/code_registry.json` + bộ kiểm mã chạy tự động trong CI và mọi đường `--dry-run` phủ đủ cả 4 kỹ năng (`RD`, `LS`, `SP`, `WT`) + `quiz_banks`.
- Sau khi hoàn tất `D1–D7` và migration việc 4 (gồm `K-D29-2b`), 100% dòng nội dung ở 4 kỹ năng (`topics`, `topic_questions`, `writing_prompts`, `listening_content`, `reading_tests`, `listening_tests`, `quiz_banks`) có `code` duy nhất không NULL (kể cả dòng đã cất/tắt) và 0 cặp trùng danh tính mới phát sinh khi nhập lại.
- Bộ kiểm chấp nhận đúng rule `D-031` (0 dương tính giả trên 59 Listening full / 50 mini / 47 Reading MOCK có con nháp).
- Giao diện học viên không hiển thị `code` hoặc UUID nội bộ; admin tra cứu, lọc và gắn lô nhập theo `code` thống nhất với `CONTENTBATCH-0087`.

## Related specifications

- [`CONTENTBATCH-0087`](../0087-content-import-batches/spec.md): Hợp đồng ghi lô nhập (`BATCH-YYYYMMDD-NN`), `item_kind` và `item_id` dùng mã chuẩn từ spec `0107`, và hàng chờ kiểm câu `content_review_items` (`G09-T36`).
- [`MIGNUM-0058`](../0058-migration-number-blocks/spec.md): Cấp số migration từ `backend/migrations/register.tsv` (dải `RESERVE` `500–999`, hiện tiếp sau `516`) cho migration việc 4 (`0107` + `K-D29-2b`), không dùng số ngoài sổ hoặc đụng dải `440–459` của `0087` (`449`, `450`).
- [`ADMINIA-0074`](../0074-admin-ia/spec.md): Khung 4 thẻ nội dung và từ ngữ trạng thái chuẩn (`Nháp · Chờ duyệt · Chưa đăng · Đã đăng · Đã gỡ`) dùng cho việc 6 sau khi xong việc 3–5.
- [`LIBRARY-0061`](../0061-public-library/spec.md): Đồng bộ từ điển `library_topics`, `question_type` Writing/Speaking và đường liên kết `speaking_samples.topic_id` / `writing_samples`.
- [`COURSELESSON-0064`](../0064-course-lessons/spec.md) & [`REGIVE-0103`](../0103-course-bank-regive/spec.md): Bảo vệ `quiz_banks` gắn bài giảng và bài giao lớp khỏi ghi đè khi tái nhập.

## Open questions

| # | Câu hỏi | Phương án đề nghị | Mặc định tạm tới khi Andy duyệt |
|---|---|---|---|
| Q1 | Đường dẫn file sổ đăng ký mã trong repo đặt tại `backend/content/code_registry.json` hay chia theo từng kỹ năng? | `(Recommended)` Một file chuẩn `backend/content/code_registry.json` (kèm script validator Python đọc chung ở `backend/services/content_code_registry.py`) để kiểm tra chéo 4 kỹ năng và bí danh không va chạm trong một chỗ. | Dùng thiết kế 1 file `backend/content/code_registry.json` trong spec để Andy duyệt. |
| Q2 | Khi backfill mã cho 69 đề Cambridge gốc (`D2`), giữ nguyên chuỗi `ILR-RDG-CAM-B15-T4` làm `code` chính và ghi `RD-FT-CAM-B15T4` làm bí danh, hay gán `RD-FT-CAM-B15T4` làm `code` chính và ghi `ILR-RDG-CAM-B15-T4` + `MOCK0016-*` làm bí danh? | `(Recommended)` Gán `RD-FT-CAM-B<book>T<test>` / `LS-FT-CAM-B<book>T<test>` cho bản chính (đúng `D-029` mục 2) và giữ toàn bộ `ILR-*-CAM-*`, `MOCK0016-*`, `MOCK-<uuid>-*` trong `content_code_aliases` (cùng cột hỗ trợ đọc tương thích `reading_tests.test_id` / `listening_tests.test_id`) để API/URL cũ và lời giải web không đứt. | Chờ Andy xác nhận khi duyệt spec `0107` (trước khi soạn lô `D2` và migration việc 4). |
| Q3 | Trình tự merge spec `0107` & `0087` trên `staging`: duyệt và merge cùng một wave trước khi soạn lô `D1–D7` & code validator hay tách hai bước? | `(Recommended)` Duyệt đồng thời `0107` (việc 3) và `0087` (lô nhập + `item_kind`/`item_id`) sau khi `#2907` ổn định, rồi làm validator + sổ mã repo trước khi chạy migration việc 4 (sau `D1–D7`). | Giữ cả hai ở trạng thái `draft` trong PR spec để trình Andy một lượt. |
