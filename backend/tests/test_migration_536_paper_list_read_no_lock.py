"""Static SQL & registry checks for migration 536 (Mục 1185 · D-1545)."""

from __future__ import annotations

from pathlib import Path

MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"
SQL_306 = (MIGRATIONS / "306_mock_paper_policy_and_admission.sql").read_text(encoding="utf-8")
SQL_536 = (MIGRATIONS / "536_paper_list_read_no_lock.sql").read_text(encoding="utf-8")
ROLLBACK_536 = (MIGRATIONS / "rollback" / "536_paper_list_read_no_lock.sql").read_text(encoding="utf-8")


def _extract_fn(sql: str) -> str:
    start = sql.index("CREATE OR REPLACE FUNCTION public.fn_mock_public_practice_allowed(")
    end = sql.index("END $$;", start) + len("END $$;")
    return sql[start:end]


def test_migration_536_drops_only_lock_line_and_never_drops_function() -> None:
    fn_306 = _extract_fn(SQL_306)
    fn_536 = _extract_fn(SQL_536)
    fn_rb = _extract_fn(ROLLBACK_536)

    assert "DROP FUNCTION" not in SQL_536.upper()
    assert "DROP FUNCTION" not in ROLLBACK_536.upper()
    assert "PERFORM public.fn_lock_mock_paper(p_skill,p_id);" in fn_306
    assert "PERFORM public.fn_lock_mock_paper(p_skill,p_id);" not in fn_536
    assert fn_306.replace("    PERFORM public.fn_lock_mock_paper(p_skill,p_id);\n", "") == fn_536
    assert fn_rb == fn_306
    assert "paper_list_536_missing_306_fn" in SQL_536
    assert "NOTIFY pgrst, 'reload schema';" in SQL_536
    assert "NOTIFY pgrst, 'reload schema';" in ROLLBACK_536
    assert "BEFORE migration 446" in SQL_536


def test_migration_536_registered_and_forward_policy() -> None:
    reg_lines = [
        line.split("\t")
        for line in (MIGRATIONS / "register.tsv").read_text(encoding="utf-8").splitlines()
        if line and not line.startswith("#")
    ]
    rows_536 = [r for r in reg_lines if r[0] == "536"]
    assert len(rows_536) == 1
    assert rows_536[0][1] == "536_paper_list_read_no_lock.sql"
    assert rows_536[0][2] == "present"
    assert rows_536[0][3] == "MUC-1185"

    pol_lines = [
        line.split("\t")
        for line in (MIGRATIONS / "forward-policy.tsv").read_text(encoding="utf-8").splitlines()
        if line and not line.startswith("#")
    ]
    pol_536 = [r for r in pol_lines if r[0] == "536_paper_list_read_no_lock.sql"]
    assert len(pol_536) == 1
    assert pol_536[0][1] == "pending_feature"
    assert pol_536[0][2] == "mock_paper_list_read_no_lock"
