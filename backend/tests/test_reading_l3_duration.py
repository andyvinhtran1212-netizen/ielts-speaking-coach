"""D-119 (RD-MINI-DURATION-1): L3 importer computes default duration from question count."""

from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from services.content_import_service import (
    build_reading_test_payloads,
    parse_reading_test,
    validate_reading_test,
)

_ADMIN_AUTH = {"Authorization": "Bearer fake.admin.jwt"}
_ADMIN_USER = {"id": "00000000-0000-0000-0000-00000000aaaa", "email": "admin@x"}


def _make_l3_md(
    question_count: int,
    *,
    time_limit_minutes: int | None = None,
    include_total_questions: bool = True,
) -> str:
    lines = [
        "---",
        "content_type: reading_full_test",
        f"test_id: AVR-DUR-{question_count}",
        "title: Duration Test",
        "module: academic",
        "passage_count: 1",
    ]
    if include_total_questions:
        lines.append(f"total_questions: {question_count}")
    if time_limit_minutes is not None:
        lines.append(f"time_limit_minutes: {time_limit_minutes}")
    lines.extend([
        "published: true",
        "passages:",
        "  - passage_order: 1",
        f"    slug: dur-p1-{question_count}",
        "    title: Passage One",
        "    body_markdown: Body text for reading passage long enough.",
        "    questions:",
    ])
    for n in range(1, question_count + 1):
        lines.extend([
            f"      - q_num: {n}",
            "        question_type: true_false_not_given",
            f"        prompt: Question {n}",
            '        answer: "TRUE"',
            "        skill_tag: detail",
        ])
    lines.append("---")
    return "\n".join(lines) + "\n"


@pytest.mark.parametrize("q_count,expected_minutes", [
    (40, 60),
    (13, 20),
    (7, 15),
    (3, 10),
])
def test_default_time_limit_uses_ceil5_and_min_10(q_count, expected_minutes):
    parsed = parse_reading_test(_make_l3_md(q_count))
    assert validate_reading_test(parsed) == []
    assert parsed.time_limit_minutes == expected_minutes
    assert parsed.as_preview()["time_limit_minutes"] == expected_minutes
    plan = build_reading_test_payloads(parsed)
    assert plan["test_row"]["time_limit_minutes"] == expected_minutes
    assert plan["test_row"]["total_questions"] == q_count


def test_explicit_time_limit_minutes_is_preserved():
    parsed = parse_reading_test(_make_l3_md(13, time_limit_minutes=25))
    assert validate_reading_test(parsed) == []
    assert parsed.time_limit_minutes == 25
    plan = build_reading_test_payloads(parsed)
    assert plan["test_row"]["time_limit_minutes"] == 25


def test_omitted_total_questions_counts_passage_questions_for_duration_and_db_row():
    parsed = parse_reading_test(_make_l3_md(7, include_total_questions=False))
    assert parsed.total_questions is None
    assert validate_reading_test(parsed) == []
    assert parsed.time_limit_minutes == 15
    assert parsed.as_preview()["time_limit_minutes"] == 15
    assert parsed.as_preview()["question_count"] == 7
    plan = build_reading_test_payloads(parsed)
    assert plan["test_row"]["time_limit_minutes"] == 15
    assert plan["test_row"]["total_questions"] == 7


def test_explicit_non_positive_time_limit_still_fails_validation():
    parsed = parse_reading_test(_make_l3_md(7, time_limit_minutes=0))
    errors = validate_reading_test(parsed)
    assert any(e["field"] == "time_limit_minutes" for e in errors)


def test_l3_dry_run_endpoint_returns_computed_duration():
    from main import app

    md = _make_l3_md(7, include_total_questions=False)
    mock_db = MagicMock()
    with patch("routers.admin_reading.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_reading.supabase_admin", mock_db):
        resp = TestClient(app).post(
            "/admin/reading/content/import?dry_run=true",
            files={"file": ("mini.md", md.encode("utf-8"), "text/markdown")},
            headers=_ADMIN_AUTH,
        )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["dry_run"] is True
    assert body["validation_errors"] == []
    assert body["parsed_data"]["time_limit_minutes"] == 15
    assert body["parsed_data"]["question_count"] == 7
    mock_db.table.return_value.insert.assert_not_called()
