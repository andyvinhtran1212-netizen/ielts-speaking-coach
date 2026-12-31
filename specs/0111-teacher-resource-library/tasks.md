# Tasks

- [x] T001 Số đã cấp (TEACHERKIT-0111, mục 1441 tới 1443, migration 546). Phản biện QUA và Andy duyệt 31/12/2026. Spec vào staging bằng PR riêng, trước PR mã. `owns: specs/0111-teacher-resource-library/**`
- [ ] T002 Tệp migration 546 kèm hàm thay tệp và cột người thao tác, tệp hoàn lại, sổ migration và test Postgres (gồm hai lượt thay chồng nhau, và chạy cùng tệp 545 theo cả hai thứ tự). Không áp ở đâu. `depends: T001` `owns: backend/migrations/**`
- [ ] T003 Backend: cờ, quyền, kiểm tệp, API người xem và admin, test. `depends: T002` `owns: backend/**`
- [ ] T004 Frontend: trang đăng và trang xem, đủ trạng thái, test. `depends: T003` `owns: frontend/**`
- [ ] T005 Phản biện soát mã; sau khi Andy duyệt từng dòng thì áp staging, bật cờ và bấm thử. `depends: T004`
