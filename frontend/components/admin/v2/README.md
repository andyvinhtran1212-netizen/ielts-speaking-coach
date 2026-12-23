# Bộ khung dùng chung cho trang nội dung admin/giáo viên v2 (`components/admin/v2`)

Mẫu dựng từ mục **662 · D-799** (7 trang mẫu + `AdminStepUpDialog`). Dùng lại trực tiếp cho các mục **663–680**, **không** sửa `components/ui/**` và `components/admin/admin-frame.*`.

## Dùng mảnh nào cho việc gì

| Nhu cầu | Mảnh nên dùng | Nguồn |
| --- | --- | --- |
| Bọc cả trang (`.av2-root` + font + `tokens.css`/`base.css`) | `AdminV2Page` (`as="main"` mặc định) | `./admin-v2-page.tsx` |
| Tiêu đề trang (`<h1>` duy nhất, link quay lại, nút hành động) | `AdminV2Header` | `./admin-v2-page.tsx` |
| Khối nội dung (`<section>`, tiêu đề `<h2>`, cột phụ) | `AdminV2Section` | `./admin-v2-page.tsx` |
| **Bảng** | `DataTable` / `DataTableEmpty` (hoặc `adminV2Styles.tableWrap` + `adminV2Styles.table` khi giữ markup `<table>` gốc để tương thích test/script) | `@/components/ui` / `./admin-v2.module.css` |
| **Biểu mẫu** | `AdminV2Field` (thay `Field` cũ) + `TextField`, `TextArea`, `Select`, `SearchField`, `Button` | `./admin-v2-page.tsx` & `@/components/ui` |
| **Hộp thoại / Drawer** | `AdminV2Dialog` (bọc `Dialog`, `<dialog>.showModal()` lớp trên cùng, tự gắn `av2-root`; chia sẻ stack `Escape` với `Dialog` cũ qua `useDialogFocus` ↔ `joinDialogStack`). Biến font `av2FontClass` kế thừa từ `AdminFrame` hoặc `layout.tsx` (không import trong component hay `page.tsx` bị Vitest import trực tiếp). | `./admin-v2-page.tsx` |
| **Thông báo** | `AdminV2StatusBanner` (thay `StatusBanner` cũ, giữ dạng `{ kind, text }`) hoặc `Notice` | `./admin-v2-page.tsx` & `@/components/ui` |
| **Trạng thái trang** (tải / rỗng / lỗi có nút thử lại) | `PageState` (`kind="loading" \| "empty" \| "error" \| "locked"`) | `@/components/ui` |
| **Thẻ số liệu / Nhãn trạng thái** | `StatCard`, `StatCardGrid`, `StatusBadge`, `adminV2Styles.pill` | `@/components/ui` / `./admin-v2.module.css` |

## Quy ước CSS bắt buộc

1. CSS riêng của trang đặt ở `*.module.css` cạnh tệp trang, **chỉ dùng `--av2-*`**, không dùng màu hex cứng, không dùng `--av-*`.
2. Không sửa `public/css/**` và không xoá tệp CSS cũ; chỉ bỏ dòng `<link rel="stylesheet" ...>` ở layout/page khi **mọi** trang dùng tệp đó đã chuyển xong.
3. Trong `*.module.css`, quy tắc nhắm tới `h1–h3`, `a`, hoặc nút ghi đè `.av2-root` phải **nhân đôi lớp** (ví dụ `.title.title`) để thắng `styles/av2/base.css` và `admin-surface.css:198/202` (`admin-v2.module.css` đã đặt `opacity: 1` cho nút/ô nhập `:disabled` và `[aria-disabled="true"]`).
4. Giữ nguyên `id`, `role`, `aria-*`, tên nút, `data-*` và lớp đánh dấu mà `tooling/verify-*` hoặc test đang dùng (ví dụ `grh-card`, `gaa-shell`, `gaa-table`, `gax-shell`, `grt-next-shell`, `altf-shell`, `altf-workspace`, `altf-statements`, `altf-actions .adm-btn-primary`, `adm-status-pill is-readonly`).
5. Không đổi API, câu chữ, logic, quyền, URL. Lỗi đọc dữ liệu luôn hiện `Notice kind="error"` hoặc `PageState kind="error"`, không bao giờ hiện như trạng thái rỗng.
6. Test theo hành vi (Vitest/RTL), không viết test đọc mã nguồn hoặc CSS (`TESTPOLICY-0057`).
