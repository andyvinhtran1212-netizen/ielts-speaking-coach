"""Mục 726 PR A (D-862, ADMIN-LIST-CURRENT-1) behavioral tests.

Evaluates PostgREST filter predicates with SQL NULL semantics so every rule
from 726.md (active filter, NULL metadata preservation, exam-copy isolation,
MOCK0016 preservation, selected_id outside page 1, and >1,000 row paging) is
verified end to end.
"""

from __future__ import annotations

import asyncio
import json
import re
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from routers import admin_reading as ar
from routers.listening import admin_import as lis_admin
from services import exam_copy_visibility as ecv
from services import mock_exam_service as mes

COPY_UUID = "da57d26a-1111-4222-8333-444455556666"


def _split_top_level_commas(expr: str) -> list[str]:
    parts, buf, depth, in_q = [], [], 0, False
    for ch in expr:
        if ch == '"':
            in_q = not in_q
            buf.append(ch)
        elif ch == "(" and not in_q:
            depth += 1
            buf.append(ch)
        elif ch == ")" and not in_q:
            depth -= 1
            buf.append(ch)
        elif ch == "," and depth == 0 and not in_q:
            parts.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
    if buf:
        parts.append("".join(buf))
    return parts


def _json_extract(row: dict, path: str, *, text_mode: bool):
    field, key = path.split("->", 1) if "->" in path else (path, None)
    val = row.get(field)
    if key is None:
        return val
    if not isinstance(val, dict):
        return None
    inner = val.get(key)
    if inner is None:
        return None
    if text_mode:
        if isinstance(inner, str):
            return inner
        return json.dumps(inner, separators=(",", ":"))
    return inner


def _eval_atom(row: dict, atom: str) -> bool:
    if atom.startswith("and(") and atom.endswith(")"):
        return all(_eval_atom(row, p) for p in _split_top_level_commas(atom[4:-1]))
    if "->" in atom:
        col, rest = atom.split(".", 1)
        if "->>" in col:
            col_name = col.replace("->>", "->")
            val = _json_extract(row, col_name, text_mode=True)
        else:
            val = _json_extract(row, col, text_mode=False)
    else:
        col, rest = atom.split(".", 1)
        val = row.get(col)

    if rest == "is.null":
        return val is None
    if rest == "not.is.null":
        return val is not None
    if rest.startswith("eq."):
        rhs = rest[3:].strip('"')
        return val is not None and str(val) == rhs
    if rest.startswith("neq."):
        rhs = rest[4:].strip('"')
        return val is not None and str(val) != rhs
    if rest.startswith("in.(") and rest.endswith(")"):
        vals = [v.strip('"') for v in rest[4:-1].split(",")]
        return val is not None and str(val) in vals
    if rest.startswith("not.in.(") and rest.endswith(")"):
        vals = [v.strip('"') for v in rest[8:-1].split(",")]
        return val is not None and str(val) not in vals
    if rest.startswith("imatch."):
        pat = rest[7:].strip('"')
        return val is not None and re.search(pat, str(val), re.IGNORECASE) is not None
    if rest.startswith("not.imatch."):
        pat = rest[11:].strip('"')
        return val is not None and re.search(pat, str(val), re.IGNORECASE) is None
    raise AssertionError(f"Unsupported atom: {atom}")


class _SqlQuery:
    def __init__(self, rows: list[dict]):
        self._rows = list(rows)
        self._predicates = []
        self._range: tuple[int, int] | None = None
        self._limit: int | None = None
        self._count = False
        self.or_clauses: list[str] = []

    def select(self, *_a, count=None, **_k):
        self._count = count == "exact"
        return self

    def eq(self, col, val):
        self._predicates.append(lambda r: r.get(col) == val)
        return self

    def neq(self, col, val):
        self._predicates.append(lambda r: r.get(col) is not None and r.get(col) != val)
        return self

    def is_(self, col, val):
        if val == "null":
            self._predicates.append(lambda r: r.get(col) is None)
        return self

    def in_(self, col, vals):
        allowed = set(vals)
        self._predicates.append(lambda r: r.get(col) in allowed)
        return self

    def ilike(self, col, pattern):
        needle = pattern.strip("%").lower()
        self._predicates.append(lambda r: needle in str(r.get(col) or "").lower())
        return self

    def or_(self, expr: str):
        self.or_clauses.append(expr)
        atoms = _split_top_level_commas(expr)
        self._predicates.append(lambda r: any(_eval_atom(r, a) for a in atoms))
        return self

    def order(self, *_a, **_k):
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def execute(self):
        matched = [dict(r) for r in self._rows if all(p(r) for p in self._predicates)]
        total = len(matched)
        if self._range is not None:
            s, e = self._range
            page = matched[s:e + 1]
        elif self._limit is not None:
            page = matched[:self._limit]
        else:
            page = matched
        # Simulate PostgREST's 1,000-row hard cap per request!
        page = page[:1000]
        return SimpleNamespace(data=page, count=total if self._count else None)


class _SqlDB:
    def __init__(self, tables: dict[str, list[dict]]):
        self.tables = tables

    def table(self, name: str):
        return _SqlQuery(self.tables.get(name, []))


def _base_rows(skill: str) -> list[dict]:
    suffix = "READING" if skill == "reading" else "LISTENING"
    return [
        {"id": "1", "test_id": "ILR-PUB-1", "title": "Pub", "status": "published", "test_type": "full", "metadata": {"k": 1}, "is_public": True, "content_package_id": None, "updated_at": "2026-12-23T01:00:00Z"},
        {"id": "2", "test_id": "ILR-DRAFT-1", "title": "Draft", "status": "draft", "test_type": "full", "metadata": None, "is_public": False, "content_package_id": None, "updated_at": "2026-12-23T02:00:00Z"},
        {"id": "3", "test_id": "ILR-ARCH-1", "title": "Arch", "status": "archived", "test_type": "full", "metadata": {}, "is_public": False, "content_package_id": None, "updated_at": "2026-12-23T03:00:00Z"},
        {"id": "4", "test_id": f"MOCK-{COPY_UUID}-{suffix}", "title": "Copy", "status": "published", "test_type": "full", "metadata": {"mock_draft_copy": {"exam_id": "ex-1"}}, "is_public": False, "content_package_id": None, "updated_at": "2026-12-23T04:00:00Z"},
    ]


# ── Shared classifier tests ───────────────────────────────────────────


@pytest.mark.parametrize("row,expected", [
    ({"test_id": "ILR-RDG-001", "metadata": None}, False),
    ({"test_id": "ILR-RDG-001", "metadata": {}}, False),
    ({"test_id": "ILR-RDG-001", "metadata": {"mock_draft_copy": None}}, False),
    ({"test_id": "ILR-RDG-001", "metadata": {"mock_draft_copy": ""}}, False),
    ({"test_id": "ILR-RDG-001", "metadata": {"mock_draft_copy": {}}}, False),
    ({"test_id": "ILR-RDG-001", "metadata": {"mock_draft_copy": {"exam_id": "e1"}}}, True),
    ({"test_id": f"MOCK-{COPY_UUID}-READING", "metadata": None}, True),
    ({"test_id": f"MOCK-{COPY_UUID}-LISTENING", "metadata": {}}, True),
    ({"test_id": "C5-MOCK1-20261011-READING", "metadata": None}, True),
    ({"test_id": "C5-MOCK1-20261011-LISTENING", "metadata": {}}, True),
    ({"test_id": "MOCK0016-PROD-20261006-ILR-RDG-CAM-B19-T1-REV01", "metadata": {}}, False),
])
def test_is_exam_copy_row_rules(row, expected):
    assert ecv.is_exam_copy_row(row) is expected


# ── Reading list route ────────────────────────────────────────────────


def test_reading_list_active_archived_copies_and_default_unchanged(monkeypatch):
    db = _SqlDB({"reading_tests": _base_rows("reading")})
    monkeypatch.setattr(ar, "supabase_admin", db)
    monkeypatch.setattr(ar, "require_admin", AsyncMock(return_value={"id": "adm"}))

    # Default (no new params): all 4 rows.
    default_res = asyncio.run(ar.list_reading_content(library="l3_test", status=None, identity=None, limit=100, offset=0, authorization="Bearer t"))
    assert default_res["total"] == 4

    # Active + hide copies: published + draft (metadata=NULL kept!), total=2.
    active_res = asyncio.run(ar.list_reading_content(
        library="l3_test", status="active", identity=None,
        include_exam_copies=False, exam_copies_only=False, limit=100, offset=0, authorization="Bearer t",
    ))
    assert active_res["total"] == 2
    assert {r["slug"] for r in active_res["items"]} == {"ILR-PUB-1", "ILR-DRAFT-1"}

    # Archived: 1 row.
    arch_res = asyncio.run(ar.list_reading_content(
        library="l3_test", status="archived", identity=None,
        include_exam_copies=True, exam_copies_only=False, limit=100, offset=0, authorization="Bearer t",
    ))
    assert arch_res["total"] == 1
    assert arch_res["items"][0]["slug"] == "ILR-ARCH-1"

    # Exam copies only: 1 row.
    copy_res = asyncio.run(ar.list_reading_content(
        library="l3_test", status=None, identity=None,
        include_exam_copies=True, exam_copies_only=True, limit=100, offset=0, authorization="Bearer t",
    ))
    assert copy_res["total"] == 1
    assert copy_res["items"][0]["slug"].startswith("MOCK-")

    # Contradictory flags -> 422.
    with pytest.raises(HTTPException) as exc:
        asyncio.run(ar.list_reading_content(
            library="l3_test", status=None, identity=None,
            include_exam_copies=False, exam_copies_only=True, limit=100, offset=0, authorization="Bearer t",
        ))
    assert exc.value.status_code == 422


# ── Listening list route ──────────────────────────────────────────────


def test_listening_list_active_archived_copies_and_default_unchanged(monkeypatch):
    db = _SqlDB({"listening_tests": _base_rows("listening"), "listening_content": []})
    monkeypatch.setattr(lis_admin, "supabase_admin", db)
    monkeypatch.setattr(lis_admin, "require_admin", AsyncMock(return_value={"id": "adm"}))
    monkeypatch.setattr(lis_admin.blackeye, "exclude_tests", lambda _db, q, key="id": q)

    default_res = asyncio.run(lis_admin.admin_list_listening_tests(
        status="all", search="", limit=20, offset=0, authorization="Bearer t",
    ))
    assert default_res["total"] == 4

    active_res = asyncio.run(lis_admin.admin_list_listening_tests(
        status="active", search="", include_exam_copies=False, exam_copies_only=False,
        limit=20, offset=0, authorization="Bearer t",
    ))
    assert active_res["total"] == 2
    assert {r["test_id"] for r in active_res["items"]} == {"ILR-PUB-1", "ILR-DRAFT-1"}

    arch_res = asyncio.run(lis_admin.admin_list_listening_tests(
        status="archived", search="", limit=20, offset=0, authorization="Bearer t",
    ))
    assert arch_res["total"] == 1
    assert arch_res["items"][0]["test_id"] == "ILR-ARCH-1"

    copy_res = asyncio.run(lis_admin.admin_list_listening_tests(
        status="all", search="", exam_copies_only=True, limit=20, offset=0, authorization="Bearer t",
    ))
    assert copy_res["total"] == 1
    assert copy_res["items"][0]["test_id"].startswith("MOCK-")


# ── Exam picker selected_id + MOCK0016 + >1,000 rows pagination ───────


def test_exam_picker_hides_copies_keeps_mock0016_and_returns_selected_item_without_inflating_total(monkeypatch):
    rows = [
        {"id": "pub-1", "test_id": "ILR-PUB-1", "title": "Pub 1", "status": "published", "test_type": "full", "metadata": None, "is_public": True},
        {"id": "m16", "test_id": "MOCK0016-PROD-20261006-ILR-RDG-REV01", "title": "Revised", "status": "published", "test_type": "full", "metadata": {}, "is_public": True},
        {"id": "copy-1", "test_id": f"MOCK-{COPY_UUID}-READING", "title": "Exam Copy", "status": "published", "test_type": "full", "metadata": {"mock_draft_copy": {"exam_id": "e1"}}, "is_public": False},
        {"id": "man-1", "test_id": "C5-MOCK1-20261011-READING", "title": "Manual Copy", "status": "published", "test_type": "full", "metadata": {}, "is_public": False},
    ]
    monkeypatch.setattr(mes, "supabase_admin", _SqlDB({"reading_tests": rows}))

    page = mes.admin_exam_picker_page(
        "reading", "", 1, 0, include_exam_copies=False, selected_id="copy-1",
    )
    assert page["total"] == 2
    assert [r["id"] for r in page["items"]] == ["pub-1"]
    assert page["selected_item"]["id"] == "copy-1"

    # Selected item on page 3 (outside page 1) still returned in selected_item, total unchanged.
    page2 = mes.admin_exam_picker_page(
        "reading", "", 1, 0, include_exam_copies=False, selected_id="m16",
    )
    assert page2["total"] == 2
    assert page2["selected_item"]["id"] == "m16"


def test_admin_available_reading_tests_pages_past_1000_rows(monkeypatch):
    rows = [
        {
            "id": f"r-{i}", "test_id": f"ILR-RDG-{i:04d}", "title": f"Test {i}",
            "status": "published", "test_type": "full", "metadata": None if i % 2 == 0 else {},
            "is_public": True,
        }
        for i in range(1205)
    ]
    rows.append({
        "id": "copy-x", "test_id": f"MOCK-{COPY_UUID}-READING", "title": "Copy",
        "status": "published", "test_type": "full", "metadata": {"mock_draft_copy": {"exam_id": "e1"}},
        "is_public": False,
    })
    monkeypatch.setattr(mes, "supabase_admin", _SqlDB({"reading_tests": rows}))

    all_non_copies = mes.admin_available_reading_tests(include_exam_copies=False)
    assert len(all_non_copies) == 1205
    assert all(r["id"] != "copy-x" for r in all_non_copies)
    assert all_non_copies[-1]["id"] == "r-1204"


def test_reading_list_without_library_groups_l3_tests_excludes_raw_passages_and_sorts_by_updated_at(monkeypatch):
    db = _SqlDB({
        "reading_passages": [
            {
                "id": "p-l1", "slug": "l1-vocab-article", "title": "L1 Article",
                "library": "l1_vocab", "status": "published", "band_target": 6.5,
                "updated_at": "2026-12-23T02:00:00Z",
            },
            {
                "id": "p-l3-raw", "slug": "l3-raw-passage-1", "title": "Raw L3 Passage",
                "library": "l3_test", "status": "published", "band_target": 7.0,
                "updated_at": "2026-12-23T05:00:00Z",
            },
        ],
        "reading_tests": [
            {
                "id": "t-1", "test_id": "ILR-L3-OLD", "title": "Old L3 Test",
                "status": "published", "test_type": "full", "metadata": {},
                "is_public": True, "content_package_id": None,
                "updated_at": "2026-12-23T01:00:00Z",
            },
            {
                "id": "t-2", "test_id": "ILR-L3-NEW", "title": "New L3 Test",
                "status": "published", "test_type": "full", "metadata": {},
                "is_public": True, "content_package_id": None,
                "updated_at": "2026-12-23T03:00:00Z",
            },
        ],
    })
    monkeypatch.setattr(ar, "supabase_admin", db)
    monkeypatch.setattr(ar, "require_admin", AsyncMock(return_value={"id": "adm"}))

    res = asyncio.run(ar.list_reading_content(
        library=None, status=None, identity=None,
        limit=100, offset=0, authorization="Bearer t",
    ))
    slugs = [r["slug"] for r in res["items"]]
    assert slugs == ["ILR-L3-NEW", "l1-vocab-article", "ILR-L3-OLD"]
    assert "l3-raw-passage-1" not in slugs
    assert res["total"] == 3
