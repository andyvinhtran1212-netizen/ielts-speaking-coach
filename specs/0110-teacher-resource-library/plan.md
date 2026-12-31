# Implementation plan

## Architecture impact

- Mới: `routers/teacher_resources.py` (`/api/teacher-resources`, sau cổng `require_active_learner`), `routers/admin_teacher_resources.py` (`/admin/teacher-resources`, `require_admin`), `services/teacher_resources.py` (quyền, kiểm tệp, khuôn gói).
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

Khoá chính `(resource_id, kind)` làm việc thay tệp thành một lệnh upsert, nên không có lúc gói thiếu tệp. Không có API xoá lẻ một tệp, nên điều kiện đủ bốn tệp không bị phá sau khi đăng.

Bucket `teacher-resources`: riêng tư, 50 MiB, hai MIME, policy RESTRICTIVE theo mẫu migration 400.

URL ký 60 giây thay vì máy chủ chuyển byte: tệp tới 50 MB và chỉ người đã được cấp quyền mới nhận URL. `library_media.py` chuyển byte vì đó là nội dung công khai có thể bị gỡ; ở đây ghi âm và ảnh Writing riêng tư đã dùng URL ký sau khi kiểm quyền.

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
