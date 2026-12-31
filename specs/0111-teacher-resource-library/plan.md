# Implementation plan

## Architecture impact

- Mới: `routers/teacher_resources.py` (`/api/teacher-resources`; hai đường được miễn cổng kích hoạt và tự kiểm khoá, chờ xoá, dòng quyền), `routers/admin_teacher_resources.py` (`/admin/teacher-resources`, `require_admin`), `services/teacher_resources.py` (quyền, kiểm tệp, khuôn gói).
- Sửa: `config.py` (cờ), `main.py`, `services/storage_limits.py`, kiểm kê dữ liệu tài khoản, `frontend/types/api.d.ts`, sổ route.
- Không sửa: `require_instructor`, `routers/instructor.py`, `access_codes`, `course_products`, `enrollment_orders`.

## Data and contracts

Bốn bảng, bật RLS, không policy cho trình duyệt, chỉ `service_role` có quyền:

| Bảng | Nội dung |
| --- | --- |
| `teacher_resources` | thông tin gói; CHECK buộc đủ trường khi `published` |
| `teacher_resource_files` | khoá chính `(resource_id, kind)`; object, tên gốc, dung lượng, sha256 |
| `teacher_resource_access` | khoá chính `(user_id, source)`; `expires_at`, `revoked_at` |
| `teacher_resource_opens` | sổ; giữ tên và mã băm tại lúc mở |

Khoá chính `(resource_id, kind)` cùng hàm SQL `replace_teacher_resource_file` (khoá dòng, trả về object bị thay, chỉ `service_role` gọi được) làm việc thay tệp thành một giao dịch, nên không có lúc gói thiếu tệp và không ai xoá nhầm object của người khác. Không có API xoá lẻ một tệp, nên điều kiện đủ bốn tệp không bị phá sau khi đăng.

Bucket `teacher-resources`: riêng tư, 50 MiB, hai MIME, policy RESTRICTIVE theo mẫu migration 400.

URL ký thay vì máy chủ chuyển byte: tệp tới 50 MiB, và người nhận URL đã được cấp quyền giữ tệp đó. `library_media.py` chuyển byte vì CDN có thể tiếp tục trả bản cache của URL ký sau khi token hết hạn. Rủi ro đó cũng có ở đây: đường dẫn bị chép cho người khác, hoặc gỡ gói mà đường cũ còn mở. Vì vậy URL ký chỉ được giữ nếu qua bước đo ở `rollout.md`; trượt thì chuyển byte theo dòng chảy.

### API người xem

- `GET /api/teacher-resources` (trả đủ thông tin từng gói, nên không cần đường chi tiết riêng)
- `POST /api/teacher-resources/{id}/files/{kind}/open` với `{"mode": "view" | "download"}` trả `{"url", "expires_in"}`

### API admin

- `GET`, `POST /admin/teacher-resources`; `PATCH /admin/teacher-resources/{id}`
- `POST /admin/teacher-resources/{id}/files/{kind}`; `POST /admin/teacher-resources/{id}/publish`
- `GET`, `POST /admin/teacher-resources/access`; `POST /admin/teacher-resources/access/revoke`
- `GET /admin/teacher-resources/opens`

## UI and interaction

Xem `ui-states.md`. Trang mẫu đã gửi Andy 31/12 là tham chiếu bố cục.

## Work decomposition

Spec vào staging trước. Sau đó một PR backend kèm tệp migration, rồi một PR frontend. Không PR nào mở trước khi bản 6/1/2027 lên xong.

## Khớp với phương án thuê web

Khi gói thuê được bán, bước "Bán gói" ghi dòng `source = 'rental'` với hạn bằng hạn gói. Hết gói thì kho đóng, dòng `manual` không đổi. Hai việc vá mã giáo viên và quyền đọc bài không chung tệp hay bảng với phần này, nên kho không phải chờ chúng, và người chỉ xem kho không cần vai instructor.

## Rollout and rollback

Xem `rollout.md`.

## Verification strategy

Test API với cơ sở dữ liệu giả cho quyền, sổ và khuôn; test Postgres thật cho migration; test React cho hai trang; một lượt bấm trên staging sau khi có duyệt.

## Mã nháp đang có trên nhánh

Nhánh `claude/project-thread-wx6uvq` có mã nháp tới `05251e5f4`, viết trước khi có kết luận soát và trước khi spec được duyệt. Mã đó chưa theo bản spec này ở FR-002, FR-006 (chữ), FR-009 và FR-016, và không được dùng để mở PR. Sau khi spec được duyệt và vào staging, mã được sửa theo spec và ghi thành commit mới đứng sau commit duyệt.
