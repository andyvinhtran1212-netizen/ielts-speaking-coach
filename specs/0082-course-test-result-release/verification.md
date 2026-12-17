# Verification

## Requirement coverage

Mọi dòng ở trạng thái `PENDING`: spec đã `approved` (02/12/2026) nhưng chưa có dòng mã nào; sửa đổi 1 (H95) thêm FR-097–FR-102 và chờ anh Andy duyệt lại. Cột bằng chứng ghi
bằng chứng **dự kiến** (test hoặc bước kiểm tay) theo nhiệm vụ sẽ làm; khi mã merge, dòng đổi
sang `PASS`/`MANUAL`/`N/A` theo mẫu ở `specs/_templates/verification.md`.

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-060 | kind=test; ref=planned in G11-T21, G11-T22; scenarios E* (gói mục 9) | PENDING |
| FR-061 | kind=test; ref=planned in G11-T21, G11-T22; scenarios E* (gói mục 9) | PENDING |
| FR-062 | kind=test; ref=planned in G11-T21, G11-T22; scenarios E* (gói mục 9) | PENDING |
| FR-063 | kind=test; ref=planned in G11-T22; scenarios E* (gói mục 9) | PENDING |
| FR-064 | kind=test; ref=planned in G11-T21, G11-T22; scenarios E* (gói mục 9) | PENDING |
| FR-065 | kind=test; ref=planned in G11-T21, G11-T22; scenarios E* (gói mục 9) | PENDING |
| FR-066 | kind=test; ref=planned in G11-T21, G11-T23; scenarios E* (gói mục 9) | PENDING |
| FR-067 | kind=test; ref=planned in G11-T24; scenarios E* (gói mục 9) | PENDING |
| FR-068 | kind=test; ref=planned in G11-T24; scenarios E* (gói mục 9) | PENDING |
| FR-069 | kind=test; ref=planned in G11-T21, G11-T22; scenarios E* (gói mục 9) | PENDING |
| FR-070 | kind=test; ref=planned in G11-T21, G11-T22; scenarios E* (gói mục 9) | PENDING |
| FR-071 | rationale=HOÃN theo câu trả lời 17/11/2026 (câu 16): nộp trễ, vắng, làm bù/làm lại để đợt sau cùng G11-T25, T26 | N/A |
| FR-072 | rationale=HOÃN theo câu trả lời 17/11/2026 (câu 16): nộp trễ, vắng, làm bù/làm lại để đợt sau cùng G11-T25, T26 | N/A |
| FR-073 | rationale=HOÃN theo câu trả lời 17/11/2026 (câu 16): nộp trễ, vắng, làm bù/làm lại để đợt sau cùng G11-T25, T26 | N/A |
| FR-074 | kind=test; ref=planned in G11-T21, G11-T22; scenarios E* (gói mục 9) | PENDING |
| FR-075 | kind=test; ref=planned in G11-T22, G11-T23; scenarios E* (gói mục 9) | PENDING |
| FR-080 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22); E1 | PENDING |
| FR-081 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22); E1 | PENDING |
| FR-082 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22); E1 | PENDING |
| FR-083 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22); E1 | PENDING |
| FR-084 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22); E1 | PENDING |
| FR-085 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22); E1 | PENDING |
| FR-086 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22); E1 | PENDING |
| FR-087 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22); E1 | PENDING |
| FR-088 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22); E1 | PENDING |
| FR-089 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22); E1 | PENDING |
| FR-090 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22); E1 | PENDING |
| FR-091 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22), ca cặp đậu/trượt; E1 | PENDING |
| FR-092 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22), ca full-retry đậu/trượt; E1 | PENDING |
| FR-093 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22); E1 | PENDING |
| FR-094 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22), so JSON hai học viên đậu/trượt | PENDING |
| FR-095 | kind=test; ref=test PG17 test_migration_473_course_test_release.py (G11-T21), khối DO kiểm RLS và quyền | PENDING |
| FR-096 | kind=test; ref=test PG17 của migration 474 (G11-T23): vai authenticated bị từ chối, giáo viên lớp khác nhận not_found | PENDING |
| FR-097 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22), ca `collect_rows`/xuất dữ liệu tài khoản của hai học viên đậu/trượt chưa công bố; E1 | PENDING |
| FR-098 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22), `/assignments/{id}/start`; E1 | PENDING |
| FR-099 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22), `/api/student/assigned`; E1 | PENDING |
| FR-100 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22), `/banks/{id}/resume` và `POST /sessions`; E1 | PENDING |
| FR-101 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22), `/course-timer`; E1 | PENDING |
| FR-102 | kind=test; ref=backend/tests/test_course_result_release_no_leak.py (G11-T22), `_decorate`/`_progress_summary`; E1 | PENDING |
