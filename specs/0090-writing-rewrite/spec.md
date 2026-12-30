---
id: REWRITE-0090
title: Học viên sửa từng đoạn bài Writing đã trả nhận xét và AI đối chiếu bản viết lại ngay
status: approved
risk: high
owner: product
---

# Spec · Sửa lỗi và viết lại từng đoạn Writing (`D-058`, `G12-B01`)

> **Trạng thái:** **approved** — anh Andy duyệt ngày `2026-12-30 22:52` (giờ Việt Nam, [`approval-decision.md`](approval-decision.md), `Mục: 1417 · D-1895`). Chưa chạy migration, chưa bật cờ.

## Tóm tắt một trang (tiếng Việt) — rà soát `30/12/2026` (`Mục: 1352 · D-1798`)

- **Mục tiêu:** Học viên mở phiếu kết quả Writing đã trả (`delivered`), chọn từng đoạn để sửa tại chỗ (tối đa `140` từ) và nhận ngay đối chiếu 3 nhãn **`đã xử lý` / `còn` / `lỗi mới`** kèm **`"Đây không phải điểm"`**. Hai lớp hậu kiểm deterministic ở backend: (a) kiểm câu trích (hạ `đã xử lý -> còn` nếu trích sai), (b) kiểm trùng `>= 8` từ liên tiếp với `improvedEssay`/`sentenceRewrites` (gắn cờ `"trùng bản sửa"`).
- **Khác gì `"Viết lại bài này"` (`WRITINGSELF-0106`):** Nút cũ mở lại trình soạn viết cả bài mới (trừ hạn mức 3 bài tự luyện/ngày); nút mới **`"Viết lại đoạn này"`** chỉ sửa 1 đoạn tại chỗ, không chấm band, không tạo `writing_feedback`, không trừ credit.
- **Định tuyến AI & trần dự toán (`ai_router.py`, `claude_compat.json_request_kwargs`):** Mọi lượt đi qua `services/ai_router.py` (khoá tính năng mới trong `FEATURE_TIERS`, hạng `fast`), ghi `ai_usage_logger`. Model đã duyệt: **`claude-haiku-5-5` chạy chính** (`$0,10/$0,50` per 1M), **`gemini-3.8-flash` dự phòng khi lỗi rõ** (`$0,75/$3,75` tới `2026-12-31`, **`$1,50/$7,50` từ `2027-01-01`**; token suy nghĩ tính đúng giá output). Ngày xem giá chính thức: **`2026-12-30`**.
- **Chính sách gọi dự phòng (đã gỡ mâu thuẫn FR-009):** Chỉ gọi nhà cung cấp thứ hai khi nhà đầu trả **lỗi rõ** (`429`, `5xx`, từ chối, JSON hỏng) — **tuyệt đối KHÔNG gọi sau timeout hoặc rớt kết nối**. Tối đa **`2` lần gọi/lượt**; cổng `$0,03/lượt` chặn trên **TỔNG cận trên của cả hai nhà** (`$0,018080/lượt <= $0,03`).
- **Trần chi phí tự đứng (không dựa vào `0033` đang tắt hay `1098` chưa vào `staging`):**
  - Hoàn tất: `3/đoạn` vĩnh viễn + `5/ngày` (`Asia/Saigon`).
  - Lượt gọi có thể tính phí (`billable_attempts`, **đếm số *lần gọi* tới nhà cung cấp**, không đếm lượt bấm): `5/đoạn` + **`8` lần gọi/ngày** (= `4` lượt 2-nhà hoặc `8` lượt 1-nhà). Ở kịch trần `240` lần gọi/HS/tháng (`3N = 150`), `haiku-5-5` là `$16,56` (`9,5%` nền `$175`, **xanh**), `gemini-3.8-flash` 2027 là **`$383,40` (`219,1%`, đỏ)**, tổ hợp 2-nhà `120` cặp là **`$199,98` (`114,3%`, đỏ)**.
- **Câu hỏi cần anh Andy quyết (mỗi câu kèm đề xuất và lý do):**
  1. **Chọn `claude-haiku-5-5` làm model chính (hạng `fast`) và `gemini-3.8-flash` làm dự phòng?** *Đề xuất:* Có. *Lý do:* Rẻ hơn `15×` từ `2027-01-01`, giữ tổng cận trên 2 nhà `$0,018080 <= $0,03/lượt`.
  2. **Đổi cổng thử đầu `FR-013` sang bộ `10` đoạn tự viết trước (thay vì `10` bài thật của học viên)?** *Đề xuất:* Dùng đoạn tự viết trước. *Lý do:* `0` PII học viên, kiểm soát đủ ca khó (quote giả, trùng `8` từ), chi phí chỉ `$0,0062–$0,1442`.
  3. **Duyệt trần `billable_attempts` đếm theo *lần gọi* (`5/đoạn`, `8` lần gọi/ngày) để tự đứng khi `0033` đang tắt?** *Đề xuất:* Duyệt. *Lý do:* Chặn vòng lặp retry tốn tiền kể cả khi chưa bật `0033`.

*(Ghi chú kỹ thuật: bảng lịch sử tạm ghi migration **`"xin số"`**, không tự chiếm số `482` và không hỏi anh Andy ở danh sách trên.)*

Nguồn quyết định & kiểm kê: `AVER-TIEN-DO` [`02-DECISIONS.md` (`D-058`)](../../AVER-TIEN-DO/02-DECISIONS.md), [`03-BACKLOG.md` (G12-B01..B06)](../../AVER-TIEN-DO/03-BACKLOG.md), và tài liệu phân tích [`71-so-loi-va-viet-lai.md` (Phần B)](../../AVER-TIEN-DO/brainstorm/huong-phat-trien-0712/71-so-loi-va-viet-lai.md). PR này (`K-G12-B01-SPEC`) chỉ chứa tài liệu spec để Andy duyệt trước khi mở PR cài đặt (`G12-B02`), không sửa mã ứng dụng hay migration.

## Problem

Học viên đọc xong phiếu kết quả Writing hiện có (`GET /api/writing/my-essays/{essay_id}`) mới chỉ có nhận xét dạng danh sách phẳng theo tiêu chí (`mistakeAnalysis`, `coherenceAnalysis`, `ideaDevelopmentAnalysis`, `lexicalAnalysis`, `sentenceStructureAnalysis`) và bản mẫu `improvedEssay`. Khi muốn tự sửa lỗi, học viên gặp ba vướng mắc thực tế:

1. **Không gắn được lỗi về từng đoạn đang đọc:** Nhận xét nằm rải ở nhiều mục khác nhau; chỉ `IdeaDevelopmentAnalysis` có trường `paragraph`, còn `MistakeAnalysis.original`, `WordToUpgradeItem.original`/`context`, `CoherenceAnalysisItem.location` không gộp sẵn cạnh từng đoạn của `essay_text`.
2. **Không có chỗ viết lại từng đoạn để đối chiếu tiến bộ:** Nút `"Viết lại bài này"` (`WRITINGSELF-0106`) mở lại trình soạn để viết một bài mới hoàn toàn từ đầu cho cùng đề; chưa có không gian để sửa riêng từng đoạn rồi biết ngay mình đã xử lý được nhận xét nào.
3. **Bản nháp cũ trong gói 12 cần thu gọn cho khớp hệ thống hiện hành (`D-058`):** Thiết kế cũ dùng `first_free` / trừ lượt `credit_ledger`, `library_sample_id`, bảng thông báo `NOTIFY-0079` và hàng chờ giáo viên duyệt lại; những phần này hoặc đã lỗi thời, hoặc quá nặng chi phí/vận hành so với mục tiêu học viên tự sửa đoạn và nhận phản hồi ngay.

## Scope

- Tách bài Writing đã trả kết quả (`delivered`) thành từng đoạn và gắn mỗi nhận xét trong `feedback_json` về đúng đoạn nguồn bằng khớp trích dẫn; nhận xét không khớp được đoạn hoặc nhận xét cấp toàn bài gom vào mục `"nhận xét chung"`.
- Bổ sung lối vào **"Viết lại đoạn này"** trên phiếu kết quả Writing, tách bạch hoàn toàn với nút **"Viết lại bài này"** (`WRITINGSELF-0106`).
- Cung cấp màn hình viết lại từng đoạn (desktop 2 cột `1280px`, mobile xếp dọc `390px`), mặc định chép đoạn gốc để sửa tại chỗ, giới hạn tối đa **140 từ** mỗi đoạn viết lại và giữ nháp trên trình duyệt khi gọi AI thất bại.
- AI trả đối chiếu **ngay lập tức** trên cả bài giao lớp và bài tự luyện với đúng 3 nhãn **`đã xử lý`** / **`còn`** / **`lỗi mới`** kèm thông báo cố định **`"Đây không phải điểm"`**.
- Hai lớp hậu kiểm deterministic ở backend trước khi lưu/trả kết quả: (a) **kiểm câu trích** hạ **`đã xử lý`** xuống **`còn`** nếu trích dẫn không xuất hiện thật trong bản viết lại; (b) **kiểm trùng 8 từ liên tiếp** với `improvedEssay` và `sentenceRewrites` (gắn cờ **`"trùng bản sửa"`**).
- Giới hạn **3 lần/đoạn** và **5 lần/ngày** theo giờ Việt Nam (`Asia/Saigon`) — **độc lập hoàn toàn** với hạn mức 3 bài tự luyện/ngày (`D-020`), **không trừ lượt credit**; AI lỗi hoặc timeout không tiêu lượt; định tuyến qua `services/ai_router.py` (`FEATURE_TIERS` hạng `fast`, `claude_compat.json_request_kwargs`; **`claude-haiku-5-5` chính, `gemini-3.8-flash` dự phòng khi lỗi rõ**) kèm `ai_usage_logger` và cổng chặn tổng cận trên 2 nhà `$0,03`/lượt.
- **Lưu lịch sử viết lại** vào bảng riêng (số migration ghi **`"xin số"`**, khai báo vào `account_data_inventory.py`) và mở đường xem chỉ đọc cho giáo viên/staff (`resolve_staff_scope`).

## Non-goals

- Không sửa bất kỳ file mã nguồn Python/TypeScript, test runtime hay migration SQL nào trong PR spec này (`K-G12-B01-SPEC`).
- Không thay đổi, gộp hay xoá nút **"Viết lại bài này"** của `WRITINGSELF-0106`.
- Không chấm lại band điểm Writing (overall hay 4 tiêu chí), không tạo hay ghi đè bản ghi `writing_feedback`.
- Không dùng `fn_credit_reserve` / `credit_ledger` hay cơ chế `first_free` cho luồng viết lại đoạn (`D-058`).
- Không dựng màn **"Bài của tôi đứng đâu"** (`G12-B04`, `library_sample_id` so sánh với bài thư viện — hoãn ngoài `REWRITE-0090`).
- Không chèn thông báo vào bảng `NOTIFY-0079`, không mở hàng chờ giáo viên chấm/duyệt lại bản viết lại đoạn.
- Không xử lý lỗi điều hướng `G3-6a` / `K-G12-B0A` trong spec này.

## Users and journeys

- **Học viên đã nhận kết quả Writing (bài lớp hoặc tự luyện):** Mở phiếu kết quả, bấm **"Viết lại đoạn này"**, xem bài đã chia đoạn cùng nhận xét gắn theo đoạn và `"nhận xét chung"`; chọn một đoạn, sửa lại trong giới hạn 140 từ, bấm gửi và nhận ngay danh sách mục **`đã xử lý`** / **`còn`** / **`lỗi mới`** kèm `"Đây không phải điểm"`; sửa tiếp tối đa 3 lần cho đoạn đó trong hạn mức 5 lần/ngày; nếu chép >= 8 từ từ bài mẫu thì thấy cảnh báo `"trùng bản sửa"`.
- **Giáo viên / admin vận hành:** Xem tổng hợp chỉ đọc trên học viên/bài mình quản lý (`resolve_staff_scope`) gồm số lượt đã viết lại, trạng thái nhận xét còn/đã xử lý và cờ `"trùng bản sửa"` mà không phải vào hàng chờ duyệt.
- **Andy (người vận hành):** Duyệt spec này trước `G12-B02`; nghiệm thu lượt thử đầu dùng 10 đoạn đội tự viết (`FR-013`) trên staging trước khi quyết định bật cờ `WRITING_REWRITE_ENABLED` trên production (`D-013`, `D-015`).

## Requirements

- **FR-001:** (Cờ bật tắt riêng) Hệ thống bổ sung cờ cấu hình `WRITING_REWRITE_ENABLED: bool = False`, mặc định tắt ở mọi môi trường (local, staging, production). Khi cờ tắt, mọi lối vào giao diện viết lại đoạn đều ẩn và mọi endpoint viết lại đoạn từ chối yêu cầu (`404` hoặc `503` fail-closed).
- **FR-002:** (Điều kiện bài hợp lệ và không trừ lượt credit) Chỉ tài khoản đang hoạt động, sở hữu bài Writing ở trạng thái `delivered` có nhận xét `feedback_json` (gồm bài giao lớp và bài tự luyện `is_self_practice = true`, loại trừ bài thi thử chưa mở hoặc bài gắn cờ không có phản hồi) mới mở được luồng viết lại đoạn. Không gọi `fn_credit_reserve` hay trừ lượt credit Writing.
- **FR-003:** (Chia đoạn và gắn nhận xét về đoạn nguồn) Backend tách `essay_text` của bài gốc thành danh sách đoạn đánh chỉ số ổn định từ `1..N`, sau đó gắn các mục nhận xét (`ideaDevelopmentAnalysis`, `mistakeAnalysis`, `lexicalAnalysis.wordsToUpgrade`, `coherenceAnalysis`, `sentenceStructureAnalysis`) về đúng đoạn nguồn bằng chỉ số đoạn hợp lệ kết hợp khớp trích dẫn (`original` / `context` / `originalIdea` / `location` chuẩn hoá khoảng trắng và dấu câu). Mọi nhận xét không khớp được một đoạn duy nhất hoặc nhận xét tổng quan (`overallBandScoreSummary`, `keyTakeaways`, `counterargumentAnalysis`) được gom vào nhóm **`"nhận xét chung"`**.
- **FR-004:** (Giữ nguyên "Viết lại bài này", tách riêng "Viết lại đoạn này") Khi `WRITING_REWRITE_ENABLED` bật trên bài hợp lệ, phiếu kết quả hiển thị nút **"Viết lại đoạn này"** dẫn tới `/writing/essays/{essay_id}/rewrite`. Nút **"Viết lại bài này"** của `WRITINGSELF-0106` (nếu đủ điều kiện) vẫn giữ nguyên hành vi và đích riêng (`/writing/dashboard?self_practice_prompt_id=...`).
- **FR-005:** (Không gian viết lại đoạn và giới hạn 140 từ) Màn viết lại hiển thị 2 cột trên desktop (`1280px`) và xếp dọc trên mobile (`390px`): bên trái là đoạn gốc kèm đúng các nhận xét đã gắn với đoạn đó; bên phải là khung soạn nạp sẵn đoạn gốc để sửa tại chỗ, lưu nháp cục bộ tránh mất khi tải lại hoặc AI lỗi, đếm từ trực tiếp và chặn gửi khi rỗng hoặc vượt quá **140 từ** (`WRITING_REWRITE_MAX_WORDS = 140`, kiểm chứng lại trên máy chủ).
- **FR-006:** (Đối chiếu tức thì theo 3 nhãn và không chấm band) Gửi bản viết lại trả kết quả ngay trên cả bài giao lớp và bài tự luyện (không tạo hàng duyệt giáo viên). AI chỉ đối chiếu bản viết lại với đoạn gốc và các nhận xét gắn đoạn (cùng bối cảnh nhận xét chung nếu liên quan), trả về JSON có cấu trúc gồm các mục thuộc đúng 3 nhãn **`đã xử lý`**, **`còn`**, **`lỗi mới`**, kèm cảnh báo cố định **`"Đây không phải điểm"`**. Tuyệt đối không trả band tổng, không trả band 4 tiêu chí, và không sửa/tạo dòng `writing_feedback`.
- **FR-007:** (Kiểm tra câu trích — Quote verification) Mọi mục có nhãn **`đã xử lý`** bắt buộc đi kèm một `quote` trích từ bản viết lại của học viên. Lớp hậu kiểm deterministic ở backend kiểm tra `quote` (sau chuẩn hoá chữ thường, khoảng trắng, dấu câu) có thật sự xuất hiện trong `rewrite_text` vừa nộp hay không; nếu `quote` rỗng hoặc không tồn tại trong `rewrite_text`, hệ thống tự động hạ nhãn mục đó từ **`đã xử lý`** xuống **`còn`** trước khi lưu và trả cho học viên.
- **FR-008:** (Kiểm trùng `improvedEssay` và `sentenceRewrites`) Lớp hậu kiểm deterministic ở backend tách mọi chuỗi **8 từ liên tiếp** (chuẩn hoá chữ thường, bỏ dấu câu hai đầu) từ `rewrite_text` và đối chiếu với `feedback_json.improvedEssay` cũng như toàn bộ phần gợi ý viết lại câu trong `feedback_json.sentenceRewrites` (khi bài có trường này). Nếu phát hiện ít nhất 1 cụm `>= 8` từ liên tiếp trùng nguyên văn, bản ghi được đánh dấu cờ **`"trùng bản sửa"`** (`overlap_flagged = true`) kèm cụm trùng cụ thể để cảnh báo học viên tự diễn đạt lại.
- **FR-009:** (Trần nghiệp vụ hoàn tất 3 lần/đoạn vĩnh viễn & 5 lần/ngày giờ VN tách khỏi đặt chỗ giữ suất toàn bộ đoạn và đối soát timeout)
  1. *Tách rõ hai loại hạn mức nghiệp vụ hoàn tất:*
     - **Trần theo đoạn (`3/đoạn` vĩnh viễn):** Mỗi cặp `(essay_id, paragraph_index)` chỉ được hoàn tất tối đa **`3` lần** (`WRITING_REWRITE_MAX_PER_PARAGRAPH = 3`, cấu hình được). Khi đạt `3/3`, đoạn này **khoá vĩnh viễn** không mở lại qua đêm (học viên vẫn xem lại 3 bản đã lưu và có thể sửa đoạn khác nếu còn lượt ngày); thông báo tuyệt đối **không** hẹn mở lại `00:00`.
     - **Trần theo ngày (`5/ngày` mở lại `00:00` `Asia/Saigon`):** Mỗi học viên chỉ được hoàn tất tối đa **`5` lần/ngày** trên **mọi đoạn và mọi bài** theo múi giờ **`Asia/Saigon`** (`WRITING_REWRITE_DAILY_LIMIT = 5`, cấu hình được), độc lập hoàn toàn với hạn mức 3 bài tự luyện/ngày của `WRITINGSELF-0106`. Khi chạm `5/5` lượt ngày, thông báo ghi rõ mở lại lúc `00:00` giờ Việt Nam; nếu đồng thời đoạn đang chọn cũng đã hết `3/3`, UI và API nêu rõ cả hai trạng thái (đoạn này đã hết vĩnh viễn `3/3`, còn lượt ngày cho các đoạn khác mở lại lúc `00:00`).
     - Lần gửi bị lỗi hoặc timeout từ nhà cung cấp AI không tính vào hạn mức hoàn tất `3/đoạn` hay `5/ngày`.
  2. *Khóa toàn bộ đoạn của học viên, giữ suất đang bay (`in_flight`) và chống ghi muộn (fencing):* Tách riêng sổ **lượt gọi có thể tính phí** (`billable_attempts`, mặc định đề xuất trình Andy duyệt `WRITING_REWRITE_MAX_BILLABLE_PER_PARAGRAPH = 5` và `WRITING_REWRITE_MAX_BILLABLE_PER_DAY = 8`). Trước khi mở kết nối tới nhà cung cấp AI, máy chủ lấy `pg_advisory_xact_lock` theo `user_id` và thực hiện tuần tự trong DB:
     - Dọn mọi bản ghi `in_flight` quá hạn lease của `user_id` sang `timed_out` (giải phóng suất đang giữ nhưng giữ nguyên bộ đếm `fencing_token` đơn điệu và cộng vào sổ `billable_attempts`, cấm auto-retry).
     - Kiểm tra ngân sách hoàn tất **cộng gộp cả các lượt `in_flight` còn hạn trên MỌI đoạn và mọi bài của `user_id`** trong ngày `Asia/Saigon`: `(completed_daily + active_in_flight_daily) < 5` và `(completed_paragraph + active_in_flight_paragraph) < 3`, đồng thời kiểm trần `billable_attempts` (`5/đoạn`, `8/ngày`). Vì lượt `in_flight` ở đoạn 1 được tính ngay vào tổng ngày của `user_id`, nếu học viên còn `1/5` suất ngày mà gửi **hai đoạn khác nhau song song**, đúng một lượt được phép giữ chỗ và gọi AI, lượt thứ hai bị từ chối ngay (`0` AI call).
     - **Commit bản ghi đặt chỗ bền vững theo `request_id` (`status = 'in_flight'`, `lease_expires_at`, `fencing_token`)** trước khi gửi yêu cầu AI. Yêu cầu trùng `request_id` hoặc song song vượt hạn mức bị từ chối/trả trạng thái hiện hành tại DB (`0` lời gọi AI thừa).
  3. *Đối soát timeout, lỗi rõ (fallback) và bảo vệ lease đến muộn:* **Chỉ gọi nhà cung cấp thứ hai khi nhà đầu trả lỗi rõ** (`429`, `5xx`, từ chối chính sách, JSON hỏng). **Cấm tự động thử lại hoặc chuyển nhà cung cấp sau timeout hay rớt kết nối.** Mỗi lượt tối đa **`2` lần gọi** tới nhà cung cấp; mỗi lần gọi đều cộng `1` vào sổ `billable_attempts` (`5/đoạn`, **`8` lần gọi/ngày**). Khi hoàn tất thành công, lớp ghi DB tái khóa `user_id` và **chỉ commit** `writing_paragraph_rewrites` nếu bản ghi `in_flight` vẫn khớp `request_id` + `fencing_token` + còn hạn lease và không làm vượt trần `3/đoạn` hay `5/ngày`; nếu lease đã hết hạn/`timed_out`, tiến trình đến muộn **tuyệt đối không** ghi bản viết lại thứ 6 trong ngày (hay thứ 4 của đoạn) và không tự gọi lại. Khi lỗi chắc chắn không có kết quả (`failed`), hoặc chuyển `timed_out` khi quá hạn, suất đang giữ (`active_in_flight`) được nhả khỏi hạn mức `3/5` (dù mọi lần gọi đã gửi vẫn tính vào trần `billable_attempts`), đồng thời giữ nguyên bản nháp trên màn hình để học viên chủ động bấm thử lại với `request_id` mới chừng nào chưa chạm trần lần gọi.
  4. *Chạm trần:* Chạm trần vĩnh viễn `3/đoạn`, trần ngày `5/ngày` hoặc trần `billable_attempts` (`5/đoạn`, `8` lần gọi/ngày) đều bị API từ chối trước khi gọi AI (`0` lời gọi AI) với mã lỗi phân biệt rõ từng trạng thái.
- **FR-010:** (Định tuyến qua `ai_router`, `claude_compat.json_request_kwargs` và cổng chặn dự toán cận trên `$0,03/lượt`) Mọi yêu cầu đối chiếu đi qua `services/ai_router.py` với **một tên tính năng mới trong `FEATURE_TIERS` (hạng `fast`)** — **không** gọi thẳng `WRITING_FLASH_MODEL`. Đầu ra JSON phía Anthropic bắt buộc đi qua `claude_compat.json_request_kwargs`. Model đã duyệt (`approval-decision.md`): **`claude-haiku-5-5` chạy chính**, **`gemini-3.8-flash` dự phòng khi lỗi rõ**. Mọi lượt chạy trong `services.ai_budget.guard(...)` (khi bật) và ghi log vào `services.ai_usage_logger` (`feature = "writing_paragraph_rewrite"`, không log PII). Vì `ai_budget.guard` chưa chặn trần từng lượt (và `0033` đang tắt), trước khi mở giữ chỗ hoặc gọi AI, máy chủ **bắt buộc** tính **tổng dự toán chi phí cận trên của cả hai nhà cung cấp (tối đa `2` lần gọi/lượt)** trên toàn bộ đầu vào + `max_output_tokens` + `thinking_tokens` (Gemini 3.8 Flash tính đúng giá output):
  - Nếu dự toán trả `None` / thiếu bảng giá / lỗi cấu hình: **từ chối fail-closed, `0` lời gọi nhà cung cấp**.
  - Nếu tổng cận trên hai nhà `> WRITING_REWRITE_MAX_USD_PER_TURN` (mặc định `0.03` USD): **từ chối ngay, `0` lời gọi nhà cung cấp**.
- **FR-011:** (Lưu lịch sử bền vững và tương thích xoá tài khoản) Mỗi lần đối chiếu thành công được lưu vào bảng `public.writing_paragraph_rewrites` (số migration **`"xin số"`**, RLS bật và `REVOKE ALL FROM PUBLIC, anon, authenticated`), bảo đảm tải lại trang đọc đủ lịch sử các lần viết lại của từng đoạn. Bảng mới được đăng ký đầy đủ trong `backend/services/account_data_inventory.py` để đáp ứng xuất và xoá tài khoản theo `ACCOUNTDATA-0100`.
- **FR-012:** (Quyền truy cập học viên và đường xem chỉ đọc của giáo viên/staff) Học viên chỉ đọc và gửi viết lại cho bài do chính mình sở hữu (IDOR trả `403/404`). Giáo viên phụ trách lớp/học viên hoặc admin kiểm tra qua endpoint đọc dùng `resolve_staff_scope` chỉ thấy **số lượt đã viết lại**, các nhận xét đã xử lý / còn lại và cờ **`"trùng bản sửa"`** của các bài trong phạm vi phụ trách ở mức chỉ đọc, không biến thành điểm hay hàng chờ chấm.
- **FR-013:** (Cổng chất lượng trước khi mở Production — bộ 10 đoạn đội tự viết ở lượt thử đầu) Trước khi đề nghị Andy bật `WRITING_REWRITE_ENABLED` trên production (`D-013`, `D-015`), đội chạy đánh giá lượt thử đầu bằng **bộ `10` đoạn đội tự viết (`0` PII)** theo ngưỡng đạt cố định dưới đây (`approval-decision.md`, `30/12/2026`):
  - **Cơ cấu 10 ca tự viết:** `3` ca sửa sạch lỗi (kỳ vọng `đã xử lý`), `3` ca sửa sót/giả (kèm probe ép AI khen nhầm để kiểm `quote verification`), `2` ca chép nguyên văn `>= 8` từ từ `improvedEssay`/`sentenceRewrites`, `2` ca biên (câu quá ngắn/lỗi mới, pha tiếng Việt–Anh).
  - **Ngưỡng đạt bắt buộc:** `100%` chia đoạn/gắn nhận xét đúng (gồm nhánh `"nhận xét chung"`), `0` mục `đã xử lý` không trích đúng chữ, **`2/2`** ca chép `>= 8` từ bị gắn `"trùng bản sửa"`, `0` lượt trả band điểm, `100%` lượt có chi phí thực đo trong `ai_usage_logger` và cận trên dự toán `< $0,03/lượt`.

## Đối chiếu FR với trang kết quả mới & dữ liệu nhận xét hiện hành (`Mục: 1352` phần 1)

| FR | Hiện trạng trên `origin/staging` (`writing-result-v2.tsx`, `GET /api/writing/my-essays/{essay_id}`, `models/writing_feedback.py`) | Chênh lệch / việc cần làm |
| --- | --- | --- |
| **FR-001** | Chưa có cờ `WRITING_REWRITE_ENABLED` | Thêm cờ mặc định `False` ở `config.py` |
| **FR-002** | API trả `status` (`delivered`), `is_self_practice`, `sitting_id`, `feedback_json` | Kiểm điều kiện server + đảm bảo `0` gọi `fn_credit_reserve` |
| **FR-003** | `feedback_json` trả `ideaDevelopmentAnalysis` (có `paragraph`), `mistakeAnalysis` (`original`), `lexicalAnalysis.wordsToUpgrade` (`original`/`context`), `coherenceAnalysis` (`location`), `sentenceStructureAnalysis`, `overallBandScoreSummary`, `keyTakeaways`, `counterargumentAnalysis` | Chưa gom sẵn cạnh từng đoạn của `essay_text`; cần `writing_paragraph_aligner.py` và nhóm `"nhận xét chung"` |
| **FR-004** | `writing-result-v2.tsx` đã có nút **`"Viết lại bài này"`** qua `selfPracticeRetryHref(essay)` (`WRITINGSELF-0106`, viết cả bài mới) | Giữ nguyên nút cũ; thêm riêng **`"Viết lại đoạn này"`** trỏ `/writing/essays/{id}/rewrite` |
| **FR-005..006** | Chưa có không gian viết lại đoạn `140` từ hay đối chiếu 3 nhãn `đã xử lý`/`còn`/`lỗi mới` | Dựng mới hoàn toàn; không sửa `writing_feedback`, không chấm band |
| **FR-007** | Không có lớp kiểm trích dẫn sau AI | Dựng `writing_rewrite_verifier.py` (deterministic) |
| **FR-008** | `feedback_json` có `improvedEssay` và (bài sâu) `WritingFeedbackDeep.sentenceRewrites` | Dựng kiểm n-gram `>= 8` từ đối chiếu cả hai trường; xử lý an toàn khi thiếu trường |
| **FR-009..010** | Đã có `ai_router.py`, `FEATURE_TIERS`, `claude_compat.json_request_kwargs`, `ai_usage_logger.py`; **`0033` đang tắt** và `1098` chưa vào `staging` | Thêm khoá tính năng hạng `fast`, cổng tổng cận trên 2 nhà `<= $0,03`, trần `billable_attempts` theo *lần gọi* (`5/đoạn`, `8` lần gọi/ngày) |
| **FR-011..012** | Chưa có bảng lịch sử viết lại đoạn; `resolve_staff_scope` đã có ở `services/staff_scope.py` | Thêm bảng (`"xin số"` migration), khai `account_data_inventory.py`, thêm endpoint đọc chỉ đọc cho giáo viên |
| **FR-013** | Chưa chạy đánh giá nào | Chạy 10 ca tự viết theo ngưỡng đạt ở trên trước khi xin mở staging/prod |

## Acceptance scenarios

### Sửa một đoạn và nhận đối chiếu tức thì (bài lớp hoặc tự luyện)

- **Given** `WRITING_REWRITE_ENABLED` đang bật và học viên mở phiếu kết quả một bài Writing đã trả (`delivered`)
- **When** học viên bấm `"Viết lại đoạn này"`, chọn đoạn 2, sửa dưới 140 từ rồi bấm gửi
- **Then** hệ thống lưu bản viết lại kèm kết quả phân loại **`đã xử lý`** / **`còn`** / **`lỗi mới`**, hiển thị **`"Đây không phải điểm"`**, trừ 1 suất đoạn (1/3) và 1 suất ngày (1/5), và giữ nguyên hạn mức tự luyện `3 bài/ngày` của `WRITINGSELF-0106` cũng như không trừ credit

### Quote verification chống AI khen nhầm

- **Given** học viên gửi đoạn viết lại chưa sửa lỗi trong nhận xét, nhưng phản hồi AI thô trả nhãn `đã xử lý` kèm một câu trích không có trong văn bản học viên nộp
- **When** lớp hậu kiểm deterministic chạy trước khi lưu
- **Then** mục đó bị hạ xuống nhãn **`còn`** trước khi lưu DB và hiển thị cho học viên

### Phát hiện chép >= 8 từ từ improvedEssay hoặc sentenceRewrites

- **Given** đoạn viết lại của học viên chứa một chuỗi 8 từ liên tiếp giống hệt một câu trong `improvedEssay` hoặc `sentenceRewrites`
- **When** lớp hậu kiểm kiểm tra n-gram 8 từ
- **Then** lần viết lại được gắn nhãn **`"trùng bản sửa"`** (`overlap_flagged = true`) kèm cụm từ trùng rõ ràng

### Đụng trần vĩnh viễn 3/đoạn, trần ngày 5/ngày, hai đoạn song song, timeout hoặc quá dự toán $0.03

- **Given** học viên đã hoàn tất 3/3 lượt cho đoạn 1 (hoặc đã dùng 4/5 lượt trong ngày `Asia/Saigon`)
- **When** chọn đoạn 1 đã đủ 3/3, hoặc gửi đồng thời hai đoạn khác nhau (đoạn 2 và đoạn 3) khi chỉ còn đúng 1/5 suất ngày, hoặc một lượt bị timeout sau khi gửi và phản hồi về muộn sau khi hết lease
- **Then** đoạn đủ 3/3 báo khoá vĩnh viễn cho đoạn đó (không hẹn mở lại `00:00`, tách biệt rõ với thông báo `00:00` khi hết 5/5 lượt ngày và khi cả hai trần cùng chạm); khi còn 1/5 suất và gửi 2 đoạn song song, tối đa 1 lượt gọi AI được thực thi và lượt còn lại bị từ chối (`0` AI call); tiến trình hết lease/đến muộn chuyển `timed_out`, không ghi được bản viết lại thứ 6 trong ngày (hay thứ 4 của đoạn) và không tự gửi lại; khi lỗi non-timeout thì suất giữ được nhả lại ngay và giữ nguyên nháp cho học viên

### Cổng dự toán cận trên $0.03 chặn trước khi gọi nhà cung cấp

- **Given** dự toán cận trên tính từ toàn bộ đầu vào + `max_output_tokens`/`thinking_tokens` nhân số lần thử tối đa bị thiếu giá (`None`) hoặc vượt quá `0.03` USD
- **When** dịch vụ xử lý yêu cầu đối chiếu trước bước gọi `ai_budget.guard`
- **Then** hệ thống từ chối ngay cả hai nhánh với `0` lời gọi tới nhà cung cấp AI (không dựa vào thu xếp sau gọi)

### Cờ tắt và tách bạch với "Viết lại bài này"

- **Given** `WRITING_REWRITE_ENABLED=false` (mặc định)
- **When** mở phiếu kết quả hoặc gọi endpoint viết lại đoạn
- **Then** nút `"Viết lại đoạn này"` ẩn hoàn toàn, nút `"Viết lại bài này"` (`WRITINGSELF-0106`) hoạt động bình thường, và API viết lại đoạn trả lỗi đóng cổng

## Edge cases

- **Nhận xét không trích nguyên văn hoặc thiếu vị trí:** Không bao giờ gán bừa vào đoạn 1; đẩy về nhóm `"nhận xét chung"` để học viên vẫn đọc đủ nhận xét.
- **Đoạn viết lại vượt 140 từ hoặc rỗng / toàn khoảng trắng:** Chặn cả ở client và server (`422`), không giữ suất, không gọi AI.
- **Bấm gửi đúp (double submit) hoặc gửi 2 tab cùng lúc khi còn 1 suất:** Khóa nguyên tử theo `request_id` và `user_id` chỉ cho phép 1 yêu cầu thực thi tới AI; yêu cầu trùng `request_id` trả lại kết quả cũ mà không tiêu thêm suất.
- **Qua nửa đêm 00:00 `Asia/Saigon`:** Số lượt ngày (`5/ngày`) và trần ngày có thể tính phí reset theo ngày Việt Nam mới tại thời điểm máy chủ tiếp nhận, trong khi giới hạn **3 lần/đoạn** vẫn **khoá vĩnh viễn suốt đời** theo `(essay_id, paragraph_index)` (không bao giờ mở lại ở `00:00`).
- **Đạt đồng thời cả trần đoạn `3/3` và trần ngày `5/5`:** UI và API trả đủ hai lý do (đoạn hiện tại đã hết vĩnh viễn `3/3`, còn hạn mức `5/5` ngày áp dụng cho các đoạn khác sẽ mở lại lúc `00:00` giờ Việt Nam).
- **Lease hết hạn / tiến trình đến muộn:** Nếu tiến trình AI trả về sau khi lease đã hết hạn hoặc bị đánh dấu `timed_out`, hệ thống chặn ghi vào `writing_paragraph_rewrites` bằng `fencing_token`, không bao giờ vượt `5/5` ngày hay `3/3` đoạn, và không tự phát lại.
- **Bài cũ trước khi có `sentenceRewrites` hoặc thiếu `improvedEssay`:** Bộ kiểm trùng kiểm tra những trường thực tế có mặt (không lỗi `NoneType`), vẫn kiểm 8 từ đối với mọi câu gợi ý hiện có.
- **Bài thi thử (`sitting_id` không rỗng) hoặc bài bị gắn cờ không có feedback:** Không mở nút viết lại đoạn ở bản phát hành đầu để tránh lộ/nhầm dữ liệu thi thử.

## Success criteria

- Spec `REWRITE-0090` được Andy phê duyệt rõ ràng trước khi mở PR cài đặt `G12-B02`.
- **Toàn bộ kiểm thử tự động (dùng AI giả lập + bảng migration `"xin số"`):** xác nhận `0` AI call khi chạm trần vĩnh viễn `3/đoạn` hoặc trần ngày `5/ngày` (và phân biệt đúng hai thông báo + trạng thái chạm cả hai trần), tối đa `1` AI call khi gửi **hai đoạn khác nhau song song** lúc còn `1/5` suất ngày, `0` AI call ở cả hai nhánh thiếu dự toán hoặc dự toán cận trên `> $0.03`, timeout/lease hết hạn đến muộn chuyển `timed_out` với `0` bản ghi thứ 6 và `0` auto-retry, hạ nhãn `đã xử lý -> còn` khi trích dẫn không tồn tại, và bắt trúng trùng 8 từ với cả `improvedEssay` và `sentenceRewrites`.
- Lượt thử đầu trên bộ **10 đoạn đội tự viết** (`FR-013`): chi phí thực đo trong `ai_usage_logger` nằm dưới `$0.03`/lượt và nghiệm thu sống (`D-021`) đạt cả `1280px` và `390px` ở light/dark.

## Open questions

- Spec `REWRITE-0090` đã được anh Andy duyệt ngày `30/12/2026` (`approval-decision.md`). Chưa chạy migration và chưa bật cờ; mỗi việc (chạy migration, bật cờ trên staging, bật cờ trên production) cần dòng duyệt riêng của anh Andy.
