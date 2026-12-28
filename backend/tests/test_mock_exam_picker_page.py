"""The create-exam picker must search the complete source, not a capped preload."""

from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from routers import admin_mock_exams as router
from services import mock_exam_service as service


@pytest.mark.parametrize("kind,table,field,value", [
    ("reading", "reading_tests", "status", "published"),
    ("listening", "listening_tests", "status", "published"),
    ("writing", "writing_prompts", "is_active", True),
    ("writing-task1", "writing_prompts", "is_active", True),
    ("writing-task2", "writing_prompts", "task_type", "task2"),
])
def test_picker_search_and_page_are_database_scoped(kind, table, field, value):
    query = MagicMock()
    query.select.return_value = query
    query.eq.return_value = query
    query.is_.return_value = query
    query.in_.return_value = query
    query.or_.return_value = query
    query.order.return_value = query
    query.range.return_value = query
    query.execute.return_value = type("Response", (), {
        "data": [{"id": "row-101", "title": "Target"}], "count": 101,
    })()
    db = MagicMock()
    db.table.return_value = query
    if kind == "listening":
        query.execute.return_value.data = [{"id": f"row-{n}", "title": "Target"} for n in range(1, 102)]
    with patch.object(service, "supabase_admin", db), patch.object(service, "_listening_score_modes", side_effect=lambda ids: {str(id): "scored" for id in ids}):
        page = service.admin_exam_picker_page(kind, "target,%_", 25, 100)
    db.table.assert_called_once_with(table)
    query.select.assert_called_once()
    assert query.select.call_args.kwargs["count"] == "exact"
    query.eq.assert_any_call(field, value)
    if kind in {"reading", "listening"}:
        query.eq.assert_any_call("status", "published")
        # Short papers are offered too; self-study Listening sets are not.
        query.in_.assert_called_once_with("test_type", ["full", "mini"])
    elif kind == "writing":
        query.in_.assert_called_once_with("task_type", ["task1_academic", "task1_general", "task2"])
    elif kind == "writing-task1":
        query.in_.assert_called_once_with("task_type", ["task1_academic", "task1_general"])
    query.range.assert_called_once_with(0, 499) if kind == "listening" else query.range.assert_called_once_with(100, 124)
    if kind == "listening":
        query.is_.assert_called_once_with("content_package_id", "null")
    else:
        query.is_.assert_not_called()
    assert page == {"items": [{"id": "row-101", "title": "Target"}], "total": 101, "limit": 25, "offset": 100}
    assert '"%target,\\\\%\\\\_%"' in query.or_.call_args.args[0]


@pytest.mark.asyncio
async def test_picker_route_requires_admin_and_passes_bounded_query():
    with patch.object(router, "require_admin", new=AsyncMock()) as gate, \
         patch.object(router.svc, "admin_exam_picker_page", return_value={"items": [], "total": 0, "limit": 25, "offset": 0}) as picker:
        result = await router.exam_picker_page("reading", q="  needle  ", limit=25, offset=0, authorization="Bearer x")
    gate.assert_awaited_once_with("Bearer x")
    picker.assert_called_once_with("reading", "needle", 25, 0)
    assert result["total"] == 0


def test_listening_picker_filters_before_page_and_count():
    query = MagicMock()
    for name in ("select", "eq", "in_", "is_", "order", "range"):
        getattr(query, name).return_value = query
    query.execute.return_value = type("R", (), {"count": 3, "data": [
        {"id": "self"}, {"id": "normal"}, {"id": "mixed"}]})()
    db = MagicMock()
    db.table.return_value = query
    with patch.object(service, "supabase_admin", db), patch.object(service, "_listening_score_modes", return_value={
            "self": "self_check_only", "normal": "scored", "mixed": "mixed"}):
        page = service.admin_exam_picker_page("listening", "", 1, 1)
    assert page == {"items": [{"id": "mixed"}], "total": 2, "limit": 1, "offset": 1}
