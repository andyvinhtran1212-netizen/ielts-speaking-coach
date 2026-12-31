# Tasks

- [ ] T001 Bàn giao cấp số spec, số mục và số migration; Phản biện soát spec. `owns: specs/0110-teacher-resource-library/**`
- [ ] T002 Tệp migration, tệp hoàn lại, sổ migration và test Postgres. Không áp ở đâu. `depends: T001` `owns: backend/migrations/**`
- [ ] T003 Backend: cờ, quyền, kiểm tệp, API người xem và admin, test. `depends: T002` `owns: backend/**`
- [ ] T004 Frontend: trang đăng và trang xem, đủ trạng thái, test. `depends: T003` `owns: frontend/**`
- [ ] T005 Phản biện soát mã; sau khi Andy duyệt từng dòng thì áp staging, bật cờ và bấm thử. `depends: T004`
