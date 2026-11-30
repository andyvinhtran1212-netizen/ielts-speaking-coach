# Quyết định duyệt LISTENLEASE-0105

Ngày 30/11/2026 03:29Z, Andy duyệt spec:

> duyệt spec 0105 LISTENLEASE theo đề xuất Q1-Q3

Q1: một migration nullable, mỗi môi trường cần duyệt riêng. Q2: lease hết hạn sau 60 giây không hoạt động, gia hạn mỗi lần lưu và mỗi 20 giây khi phòng thi mở. Q3: backend lên trước với `LISTENING_WRITE_GUARD_ENABLED` tắt, rồi client sau cờ `examRoomSurfaces: ['listening']`; bật setting hay cờ ở bất kỳ môi trường nào cần Andy tự gõ duyệt.

Lưu ý: Repo Guard HOLD tại `f106d9f` (rollback không được bỏ bảo vệ của bài đang làm) được xử lý ở `45c254ca`; HOLD đó do Andy gỡ.
