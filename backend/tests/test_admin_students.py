"""Tests for /admin/students/* endpoints (Sprint W2 Phase 1).

Covers three layers:
  1. Auth gate — no/invalid Bearer → 401, never reaches handler body.
  2. Pydantic body validation — required fields + numeric bounds.
  3. Happy-path handler logic — handler wiring with require_admin and
     student_service stubbed out so we exercise the request/response shape
     without touching Supabase.

W0 already pinned the "no auth header → 401" cases for create + list +
detail in test_admin_writing_routers.py; we keep one cross-check here for
the import endpoint and add new gate cases for PATCH/DELETE.
"""

from __future__ import annotations

from io import BytesIO
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient


def _client() -> TestClient:
    from main import app
    return TestClient(app)


_ADMIN_AUTH = {"Authorization": "Bearer fake.admin.jwt"}
_ADMIN_USER = {"id": "00000000-0000-0000-0000-00000000aaaa", "email": "admin@x"}
_STUDENT_ROW = {
    "id": "00000000-0000-0000-0000-000000000001",
    "student_code": "S001",
    "full_name": "Nguyễn Văn A",
    "target_band": 7.0,
    "target_date": None,
    "persona_notes": None,
    "current_band_estimate": None,
    "user_id": None,
    "created_at": "2026-05-01T00:00:00Z",
    "updated_at": "2026-05-01T00:00:00Z",
    "created_by": _ADMIN_USER["id"],
    "flag_count": 0,
    "last_flagged_at": None,
    "is_under_review": False,
    "instructor_id": None,
    "cohort_id": None,
    "cohorts": [],
    "cohort_name": None,
    "cohort_lookup_failed": False,
    "membership_lookup_failed": False,
}


# ── Auth gate (extends W0 coverage) ──────────────────────────────────

def test_students_import_requires_auth_header():
    """File-upload endpoints validate body shape before handler runs, so we
    send a dummy file to reach the auth gate. Goal: confirm no auth → 401."""
    r = _client().post(
        "/admin/students/import",
        files={"file": ("x.csv", BytesIO(b"student_code,full_name\n"), "text/csv")},
    )
    assert r.status_code == 401


def test_students_patch_requires_auth_header():
    r = _client().patch(
        "/admin/students/00000000-0000-0000-0000-000000000000",
        json={"full_name": "x"},
    )
    assert r.status_code == 401


def test_students_delete_requires_auth_header():
    r = _client().delete("/admin/students/00000000-0000-0000-0000-000000000000")
    assert r.status_code == 401


# ── Pydantic body validation (auth bypassed, so 422 = Pydantic) ──────

def test_create_rejects_missing_required_fields():
    """Empty body → 422 from Pydantic, before handler runs."""
    with patch("routers.admin_students.require_admin", new=AsyncMock(return_value=_ADMIN_USER)):
        r = _client().post("/admin/students", json={}, headers=_ADMIN_AUTH)
    assert r.status_code == 422


def test_create_rejects_target_band_out_of_range():
    with patch("routers.admin_students.require_admin", new=AsyncMock(return_value=_ADMIN_USER)):
        r = _client().post(
            "/admin/students",
            json={"student_code": "S1", "full_name": "A", "target_band": 12.0},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 422


def test_create_rejects_blank_student_code():
    with patch("routers.admin_students.require_admin", new=AsyncMock(return_value=_ADMIN_USER)):
        r = _client().post(
            "/admin/students",
            json={"student_code": "", "full_name": "A"},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 422


# ── Happy-path handler wiring (service mocked) ───────────────────────

def test_create_student_happy_path():
    with patch("routers.admin_students.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_students.student_service.create_student",
               return_value=_STUDENT_ROW) as mock_create:
        r = _client().post(
            "/admin/students",
            json={"student_code": "S001", "full_name": "Nguyễn Văn A", "target_band": 7.0},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 201, r.text
    assert r.json()["student_code"] == "S001"
    # admin_id propagated from require_admin's return dict
    kwargs = mock_create.call_args.kwargs
    assert kwargs["admin_id"] == _ADMIN_USER["id"]
    assert kwargs["data"]["student_code"] == "S001"
    assert kwargs["data"]["target_band"] == 7.0
    # exclude_none drops fields not provided
    assert "persona_notes" not in kwargs["data"]


def test_list_students_passes_query_params():
    with patch("routers.admin_students.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_students.student_service.list_students",
               return_value=[_STUDENT_ROW]) as mock_list:
        r = _client().get(
            "/admin/students?search=nguyen&limit=10&offset=20",
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 200
    # STUDENTARCHIVE-0029: archived learners are excluded unless requested.
    assert mock_list.call_args.kwargs == {"search": "nguyen", "limit": 10, "offset": 20,
                                          "include_archived": False}
    # The directory row now publishes the (NULL = active) archive state.
    assert r.json() == [{**_STUDENT_ROW, "archived_at": None, "archived_by": None,
                         "archive_reason": None}]


def test_list_students_rejects_oversized_limit():
    """limit > 200 → 422 from Query bounds."""
    with patch("routers.admin_students.require_admin", new=AsyncMock(return_value=_ADMIN_USER)):
        r = _client().get("/admin/students?limit=500", headers=_ADMIN_AUTH)
    assert r.status_code == 422


def test_get_student_returns_history():
    detail = {**_STUDENT_ROW, "essay_history": []}
    with patch("routers.admin_students.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_students.student_service.get_student_with_history",
               return_value=detail):
        r = _client().get(
            f"/admin/students/{_STUDENT_ROW['id']}",
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 200
    assert r.json()["essay_history"] == []


def test_update_student_preserves_explicit_null_for_optional_fields():
    with patch("routers.admin_students.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_students.student_service.update_student",
               return_value=_STUDENT_ROW) as mock_update:
        r = _client().patch(
            f"/admin/students/{_STUDENT_ROW['id']}",
            json={"full_name": "New Name", "target_band": None},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 200
    kwargs = mock_update.call_args.kwargs
    assert kwargs["student_id"] == _STUDENT_ROW["id"]
    assert kwargs["data"] == {"full_name": "New Name", "target_band": None}


def test_update_student_omits_fields_not_sent():
    with patch("routers.admin_students.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_students.student_service.update_student",
               return_value=_STUDENT_ROW) as mock_update:
        r = _client().patch(
            f"/admin/students/{_STUDENT_ROW['id']}",
            json={"full_name": "New Name"},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 200
    assert mock_update.call_args.kwargs["data"] == {"full_name": "New Name"}


def test_update_student_rejects_null_identity_fields():
    with patch("routers.admin_students.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_students.student_service.update_student") as mock_update:
        r = _client().patch(
            f"/admin/students/{_STUDENT_ROW['id']}",
            json={"student_code": None},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 422
    mock_update.assert_not_called()


def test_delete_student_returns_204():
    """STUDENTARCHIVE-0029: DELETE archives (no hard delete); see
    test_admin_students_archive.py for the full contract."""
    with patch("routers.admin_students.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_students.student_service.archive_student",
               return_value={"status": "archived"}) as mock_archive:
        r = _client().delete(
            f"/admin/students/{_STUDENT_ROW['id']}",
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 204
    mock_archive.assert_called_once_with(
        student_id=_STUDENT_ROW["id"], actor_id=_ADMIN_USER["id"],
        reason=None, deactivate_account=False)


def test_import_csv_happy_path():
    csv_bytes = b"student_code,full_name\nS010,Test Student\n"
    with patch("routers.admin_students.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_students.student_service.bulk_import_students",
               return_value={"imported": 1, "errors": []}) as mock_bulk:
        r = _client().post(
            "/admin/students/import",
            files={"file": ("students.csv", BytesIO(csv_bytes), "text/csv")},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 200, r.text
    assert r.json() == {"imported": 1, "errors": []}
    kwargs = mock_bulk.call_args.kwargs
    assert kwargs["admin_id"] == _ADMIN_USER["id"]
    assert "student_code,full_name" in kwargs["csv_content"]


def test_import_csv_rejects_non_utf8():
    """Latin-1-only bytes → 400 from decode guard with Vietnamese Excel hint."""
    bad_bytes = b"student_code,full_name\nS010,T\xe9st\n"  # 0xe9 invalid utf-8 mid-byte
    with patch("routers.admin_students.require_admin", new=AsyncMock(return_value=_ADMIN_USER)):
        r = _client().post(
            "/admin/students/import",
            files={"file": ("students.csv", BytesIO(bad_bytes), "text/csv")},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 400
    assert "Tệp chưa đúng bảng mã" in r.json()["detail"]
    assert "CSV UTF-8" in r.json()["detail"]


def test_import_csv_excel_bom_semicolon_blank_and_extra_cols_through_route():
    """End-to-end route test covering Excel BOM, ';', blank rows, decimal comma, dates, extra cols."""
    csv_bytes = (
        "\ufeffstudent_code;full_name;target_band;target_date\r\n"
        ";;;\r\n"
        "S010;Test One;6,5;03/02/2027;\r\n"
        "\r\n"
        "S011;Test Two;7;3/2/2027;extra_val\r\n"
        "S012;Test Three;65;2027-02-30\r\n"
        "S013;Test Four;8;3/2/2027\r\n"
    ).encode("utf-8")
    with patch("routers.admin_students.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("services.student_service.create_student") as mock_create:
        r = _client().post(
            "/admin/students/import",
            files={"file": ("students.csv", BytesIO(csv_bytes), "text/csv")},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["imported"] == 2
    assert [e["row"] for e in body["errors"]] == [5, 6]
    assert [e["code"] for e in body["errors"]] == ["S011", "S012"]
    created = [c.kwargs["data"] for c in mock_create.call_args_list]
    assert created[0]["student_code"] == "S010"
    assert created[0]["target_band"] == 6.5
    assert created[0]["target_date"] == "2027-02-03"
    assert created[1]["student_code"] == "S013"
    assert created[1]["target_date"] == "2027-02-03"


def test_import_csv_offloads_bulk_import_to_thread():
    csv_bytes = b"\xef\xbb\xbfstudent_code;full_name\r\nS010;Test Student\r\n"
    captured = {}

    async def _run_in_thread(fn, *args, **kwargs):
        captured["called"] = True
        return fn(*args, **kwargs)

    def _fake_bulk_import(*, csv_content, admin_id):
        captured["csv_content"] = csv_content
        captured["admin_id"] = admin_id
        return {"imported": 1, "errors": []}

    fake_to_thread = AsyncMock(side_effect=_run_in_thread)
    with patch("routers.admin_students.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_students.student_service.bulk_import_students", side_effect=_fake_bulk_import), \
         patch("routers.admin_students.asyncio.to_thread", new=fake_to_thread):
        r = _client().post(
            "/admin/students/import",
            files={"file": ("students.csv", BytesIO(csv_bytes), "text/csv")},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 200, r.text
    assert r.json() == {"imported": 1, "errors": []}
    fake_to_thread.assert_awaited_once()
    assert captured.get("called") is True
    assert captured["csv_content"].startswith("student_code;full_name")


def test_import_csv_rejects_bom_only_file():
    with patch("routers.admin_students.require_admin", new=AsyncMock(return_value=_ADMIN_USER)):
        r = _client().post(
            "/admin/students/import",
            files={"file": ("empty.csv", BytesIO(b"\xef\xbb\xbf\r\n"), "text/csv")},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 400
    assert "Tệp trống" in r.json()["detail"]


# ── WF-1 — list_students attaches cohort_name (batched, no N+1) ──────────────

def test_list_students_attaches_cohort_name(monkeypatch):
    """student_service.list_students enriches each row with cohort_name from
    students.cohort_id → cohorts.name via ONE batched lookup; unassigned →
    cohort_name None (UI renders "—")."""
    from services import student_service as ss

    class _Q:
        def __init__(self, name, tables):
            self.name, self.t, self._in, self._eqs = name, tables, None, []
        def select(self, *a, **k): return self
        def order(self, *a, **k): return self
        def or_(self, *a, **k): return self
        def range(self, *a, **k): return self
        def in_(self, col, vals): self._in = (col, vals); return self
        def eq(self, col, val): self._eqs.append((col, val)); return self
        def is_(self, col, val): self._eqs.append((col, None)); return self  # archived_at IS NULL
        def execute(self):
            rows = list(self.t.get(self.name, []))
            if self._in:
                col, vals = self._in
                rows = [r for r in rows if r.get(col) in vals]
            for col, val in self._eqs:
                rows = [r for r in rows if r.get(col) == val]
            return type("R", (), {"data": rows})()

    class _C:
        def __init__(self, tables): self.t = tables
        def table(self, n): return _Q(n, self.t)

    tables = {
        "students": [
            {"id": "s1", "student_code": "S1", "full_name": "A", "cohort_id": "co1"},
            {"id": "s2", "student_code": "S2", "full_name": "B", "cohort_id": None},
        ],
        "cohorts": [{"id": "co1", "name": "Lớp A"}],
        "student_cohort_memberships": [
            {"id": "m1", "student_id": "s1", "cohort_id": "co1", "is_active": True},
        ],
    }
    monkeypatch.setattr(ss, "supabase_admin", _C(tables))

    rows = ss.list_students()
    by = {r["id"]: r for r in rows}
    assert by["s1"]["cohort_name"] == "Lớp A"
    assert by["s2"]["cohort_name"] is None   # unassigned → None → UI "—"
    assert by["s1"]["cohort_lookup_failed"] is False
    assert by["s2"]["cohort_lookup_failed"] is False
    assert by["s1"]["cohorts"] == [
        {"id": "co1", "name": "Lớp A", "is_primary": True}]


def test_list_students_exposes_cohort_lookup_failure(monkeypatch):
    """A failed cohort enrichment must not make assigned students look empty."""
    from services import student_service as ss

    class _Q:
        def __init__(self, name): self.name = name
        def select(self, *a, **k): return self
        def order(self, *a, **k): return self
        def range(self, *a, **k): return self
        def is_(self, *a, **k): return self  # archived_at IS NULL (0029)
        def execute(self):
            if self.name == "cohorts":
                raise RuntimeError("lookup unavailable")
            return type("R", (), {"data": [
                {"id": "s1", "student_code": "S1", "full_name": "A", "cohort_id": "co1"},
            ]})()
        def in_(self, *a, **k): return self

    class _C:
        def table(self, name): return _Q(name)

    monkeypatch.setattr(ss, "supabase_admin", _C())
    rows = ss.list_students()
    assert rows[0]["cohort_id"] == "co1"
    assert rows[0]["cohort_name"] is None
    assert rows[0]["cohort_lookup_failed"] is True
