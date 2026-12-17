# Verification

## Requirement coverage

MIGNUM-0058 đã triển khai tại PR `#2867` (`7b8518e31`) và được kiểm chứng lại trên `staging@462a5bef2` ngày `2026-12-03` (`PYTHONPATH=. python -m pytest -v tests/test_migration_register.py`: **16 passed, 0 failed**).

| Requirement | Evidence | Result |
| --- | --- | --- |
| FR-001 | kind=test; ref=backend/migrations/register.tsv; block rows lines 6-15 (`G04..G13, RESERVE`) & `backend/tests/test_migration_register.py::test_blocks_cover_the_commercialisation_ranges_without_overlap`, `test_every_held_number_from_381_sits_in_a_block_that_fits_its_owner` (#2867 `7b8518e31`; 16 passed on 2026-12-03) | PASS |
| FR-002 | kind=test; ref=backend/tests/test_migration_register.py::test_a_number_in_another_packages_block_is_rejected; `_block_violations` & `_fits_block` checks (lines 218-270, scenario 1 rejects `405` in G06 block for `G09-T01`; #2867 `7b8518e31`; 16 passed on 2026-12-03) | PASS |
| FR-003 | kind=check; ref=backend/migrations/README.md; "Finding the next number" lines 20-29 (package block rule, lower-number dependency rule, >= 900 warning; #2867 `7b8518e31`; verified on 2026-12-03) | PASS |
| FR-004 | kind=test; ref=backend/tests/test_migration_register.py::test_warns_when_the_highest_number_nears_three_digits; lines 240-280 (`THREE_DIGIT_WARN_AT = 900`, `test_the_reserve_band_runs_to_999_so_a_number_from_900_warns_not_fails`; #2867 `7b8518e31`; 16 passed on 2026-12-03) | PASS |
