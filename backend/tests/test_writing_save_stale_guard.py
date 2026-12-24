"""Tests for WRITING-SAVE-STALE-GUARD-1 (D-241)."""

from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock, patch

from fastapi.testclient import TestClient

_ADMIN_AUTH = {"Authorization": "Bearer fake.admin.jwt"}
_ADMIN_USER = {"id": "00000000-0000-0000-0000-00000000aaaa", "email": "admin@x"}
_ESSAY_ID = "00000000-0000-0000-0000-000000000002"


def _client() -> TestClient:
    from main import app
    return TestClient(app)


def _valid_feedback_edits() -> dict:
    return {
        "overallBandScore": 7.0,
        "overallBandScoreSummary": "Edited summary.",
        "keyTakeaways": {"strengths": ["s"], "areasForImprovement": ["a"]},
        "criteriaFeedback": {
            "mainCriterion":     {"title": "Task Response",        "explanation": "x", "feedback": "y", "bandScore": 7},
            "coherenceCohesion": {"title": "Coherence & Cohesion", "explanation": "x", "feedback": "y", "bandScore": 7},
            "lexicalResource":   {"title": "Lexical Resource",     "explanation": "x", "feedback": "y", "bandScore": 7},
            "grammaticalRange":  {"title": "Grammatical Range",    "explanation": "x", "feedback": "y", "bandScore": 7},
        },
        "mistakeAnalysis": [],
        "aiContentAnalysis": {"likelihood": 5, "explanation": "Natural"},
        "improvedEssay": "Improved.",
    }


def _fake_db(
    *,
    status: str = "graded",
    current_version: object = 2,
    current_feedback: dict | None = None,
    is_manually_edited: bool = False,
):
    fake = MagicMock()
    select_calls: list[str] = []
    tables_called: list[str] = []
    essay_updates: list[dict] = []

    def _table(name: str):
        tables_called.append(name)
        tbl = MagicMock()
        if name == "writing_essays":
            def _select(cols: str):
                select_calls.append(cols)
                chain = MagicMock()
                chain.eq.return_value.is_.return_value.limit.return_value.execute.return_value = MagicMock(
                    data=[{
                        "id": _ESSAY_ID,
                        "status": status,
                        "sitting_id": None,
                        "admin_review_started_at": None,
                        "current_version": current_version,
                        "self_practice_committed": True,
                    }]
                )
                return chain

            def _update(payload: dict):
                essay_updates.append(payload)
                chain = MagicMock()
                chain.eq.return_value = chain
                chain.execute.return_value = MagicMock(
                    data=[{"id": _ESSAY_ID, "status": "reviewed", "is_manually_edited": is_manually_edited}]
                )
                return chain

            tbl.select.side_effect = _select
            tbl.update.side_effect = _update
        elif name == "writing_feedback_current":
            stored = current_feedback or {**_valid_feedback_edits(), "overallBandScoreSummary": "Older."}
            tbl.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
                data=[{"feedback_json": stored}]
            )
        return tbl

    fake.table.side_effect = _table
    fake._select_calls = select_calls
    fake._tables_called = tables_called
    fake._essay_updates = essay_updates
    return fake


def test_get_essay_review_meta_selects_current_version_including_fallback():
    from services import essay_service

    # Primary query includes current_version and executes a single read
    db_ok = _fake_db(status="reviewed", current_version=3)
    meta = essay_service.get_essay_review_meta(_ESSAY_ID, db=db_ok)
    assert meta["current_version"] == 3
    assert len(db_ok._select_calls) == 1
    assert "current_version" in db_ok._select_calls[0]
    assert "self_practice_committed" in db_ok._select_calls[0]

    # Fallback when self_practice_committed column is missing still selects current_version
    fallback_selects: list[str] = []

    class _FallbackDB:
        def table(self, _name: str):
            outer = self
            class _Chain:
                def select(self, cols: str):
                    fallback_selects.append(cols)
                    self._cols = cols
                    return self
                def eq(self, *_a): return self
                def is_(self, *_a): return self
                def limit(self, *_a): return self
                def execute(self):
                    if "self_practice_committed" in self._cols:
                        raise RuntimeError("column self_practice_committed does not exist")
                    return MagicMock(data=[{
                        "id": _ESSAY_ID,
                        "status": "graded",
                        "sitting_id": None,
                        "admin_review_started_at": None,
                        "current_version": 2,
                    }])
            return _Chain()

    meta_fb = essay_service.get_essay_review_meta(_ESSAY_ID, db=_FallbackDB())
    assert meta_fb["current_version"] == 2
    assert len(fallback_selects) == 2
    assert all("current_version" in cols for cols in fallback_selects)


def test_patch_feedback_base_version_match_succeeds_for_edited_and_unchanged():
    # Edited -> upsert_composed_version returns new version (3) in response
    fake_edit = _fake_db(status="graded", current_version=2)
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", fake_edit), \
         patch("services.essay_service.upsert_composed_version", return_value=3) as mock_upsert, \
         patch("services.mock_review_workflow.sync_writing_band_for_essay"):
        res_edit = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback?base_version=2",
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )
    assert res_edit.status_code == 200, res_edit.text
    assert res_edit.json()["current_version"] == 3
    mock_upsert.assert_called_once()
    assert len(fake_edit._essay_updates) == 1

    # Unchanged approval -> keeps current_version from review_meta (2) in response
    fake_same = _fake_db(status="graded", current_version=2, current_feedback=_valid_feedback_edits())
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", fake_same), \
         patch("services.essay_service.upsert_composed_version") as mock_upsert_same, \
         patch("services.mock_review_workflow.sync_writing_band_for_essay"):
        res_same = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback?base_version=2",
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )
    assert res_same.status_code == 200, res_same.text
    assert res_same.json()["current_version"] == 2
    assert res_same.json()["is_manually_edited"] is False
    mock_upsert_same.assert_not_called()


def test_patch_feedback_stale_base_version_returns_409_without_upsert_or_status_change():
    fake = _fake_db(status="reviewed", current_version=2)
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", fake), \
         patch("services.essay_service.upsert_composed_version") as mock_upsert:
        res = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback?base_version=1",
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )
    assert res.status_code == 409, res.text
    detail = res.json()["detail"]
    assert detail["error_code"] == "stale_version"
    assert detail["current_version"] == 2
    assert isinstance(detail["message"], str) and detail["message"]
    mock_upsert.assert_not_called()
    # Check happens BEFORE reading writing_feedback_current and BEFORE updating writing_essays
    assert "writing_feedback_current" not in fake._tables_called
    assert fake._essay_updates == []

    # Invalid stored metadata (bool/float/non-positive) normalizes current_version to None
    for bad_cv in (True, 1.5, 0, "2"):
        fake_bad = _fake_db(status="graded", current_version=bad_cv)
        with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
             patch("routers.admin_writing.supabase_admin", fake_bad), \
             patch("services.essay_service.upsert_composed_version") as mock_upsert_bad:
            res_bad = _client().patch(
                f"/admin/writing/essays/{_ESSAY_ID}/feedback?base_version=1",
                json=_valid_feedback_edits(),
                headers=_ADMIN_AUTH,
            )
        assert res_bad.status_code == 409
        assert res_bad.json()["detail"]["current_version"] is None
        mock_upsert_bad.assert_not_called()
        assert fake_bad._essay_updates == []


def test_patch_feedback_checks_status_before_base_version():
    fake = _fake_db(status="delivered", current_version=2)
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", fake), \
         patch("services.essay_service.upsert_composed_version") as mock_upsert:
        res = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback?base_version=1",
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )
    assert res.status_code == 409
    assert isinstance(res.json()["detail"], str)
    assert "delivered" in res.json()["detail"]
    mock_upsert.assert_not_called()


def test_patch_feedback_omitted_base_version_runs_as_before_and_zero_is_422():
    fake = _fake_db(status="graded", current_version=5)
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", fake), \
         patch("services.essay_service.upsert_composed_version", return_value=6) as mock_upsert, \
         patch("services.mock_review_workflow.sync_writing_band_for_essay"):
        res_ok = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback",
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )
        res_bad = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback?base_version=0",
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )
    assert res_ok.status_code == 200
    assert mock_upsert.call_count == 1
    assert res_bad.status_code == 422


# ── WRITING-SAVE-STALE-GUARD-2 (D-266 / #242) ─────────────────────────


class _StatefulWritingDB:
    """In-memory PostgREST simulator supporting .eq(), .is_(), .in_(), and
    quoted .or_('provenance->>edited_at.eq."X",provenance->>mixed_at.eq."X"')."""

    def __init__(
        self,
        *,
        essay: dict,
        feedback_rows: list[dict],
        force_zero_update_on_feedback: bool = False,
        duplicate_insert_error: Exception | None = None,
        race_pointer_move_to: int | None = None,
        on_after_feedback_insert: object = None,
        on_after_essay_pointer_update: object = None,
    ):
        self.store: dict[str, list[dict]] = {
            "writing_essays": [dict(essay)],
            "writing_feedback": [dict(r) for r in feedback_rows],
            "students": [{"id": str(essay.get("student_id") or "stu-1"), "student_code": "HS-1", "full_name": "HV 1", "target_band": 7.0}],
            "writing_grade_ratings": [],
        }
        self.force_zero_update_on_feedback = force_zero_update_on_feedback
        self.duplicate_insert_error = duplicate_insert_error
        self.race_pointer_move_to = race_pointer_move_to
        self.on_after_feedback_insert = on_after_feedback_insert
        self.on_after_essay_pointer_update = on_after_essay_pointer_update
        self.or_clauses: list[str] = []
        self.essay_updates: list[dict] = []
        self.feedback_deletes: list[list[tuple[str, object]]] = []

    def table(self, name: str):
        return _StatefulQuery(self, name)


class _StatefulQuery:
    def __init__(self, db: _StatefulWritingDB, name: str):
        self.db = db
        self.name = name
        self.op = "select"
        self.payload: object = None
        self.filters: list[tuple[str, object]] = []
        self.or_expr: str | None = None
        self.limit_n: int | None = None

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def insert(self, payload):
        self.op = "insert"
        self.payload = payload
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = payload
        return self

    def delete(self):
        self.op = "delete"
        return self

    def eq(self, col: str, val: object):
        self.filters.append(("eq", (col, val)))
        return self

    def is_(self, col: str, val: object):
        self.filters.append(("is", (col, val)))
        return self

    def in_(self, col: str, vals):
        self.filters.append(("in", (col, list(vals))))
        return self

    def or_(self, expr: str):
        self.or_expr = expr
        self.db.or_clauses.append(expr)
        return self

    def limit(self, n: int):
        self.limit_n = n
        return self

    def order(self, *_a, **_k):
        return self

    def _rows(self) -> list[dict]:
        if self.name == "writing_feedback_current":
            cv = {e["id"]: e.get("current_version", 1) for e in self.db.store["writing_essays"]}
            return [
                r for r in self.db.store["writing_feedback"]
                if r.get("version") == cv.get(r.get("essay_id"))
            ]
        return self.db.store.setdefault(self.name, [])

    def _matches_or(self, row: dict) -> bool:
        if self.or_expr is None:
            return True
        import re
        parts = self.or_expr.split(",")
        prov = row.get("provenance") if isinstance(row.get("provenance"), dict) else {}
        for part in parts:
            # PostgREST requires double quotes around timestamps containing ':' / '.' inside .or_()
            m = re.fullmatch(r'provenance->>([a-z_]+)\.eq\."([^"]+)"', part)
            assert m is not None, f"Unquoted or malformed PostgREST .or_() clause: {part!r}"
            key, expected = m.group(1), m.group(2)
            if prov.get(key) == expected:
                return True
        return False

    def _matches(self, row: dict) -> bool:
        for kind, spec in self.filters:
            col, val = spec  # type: ignore[misc]
            if kind == "eq":
                if str(row.get(col)) != str(val):
                    return False
            elif kind == "is":
                if val == "null" and row.get(col) is not None:
                    return False
            elif kind == "in":
                if row.get(col) not in val and str(row.get(col)) not in [str(x) for x in val]:
                    return False
        return self._matches_or(row)

    def execute(self):
        if self.op == "insert":
            if self.name == "writing_feedback" and self.db.duplicate_insert_error is not None:
                raise self.db.duplicate_insert_error
            items = self.payload if isinstance(self.payload, list) else [self.payload]
            existing_rows = self.db.store.setdefault(self.name, [])
            if self.name == "writing_feedback":
                existing_keys = {(r.get("essay_id"), r.get("version")) for r in existing_rows}
                for it in items:  # type: ignore[union-attr]
                    if (it.get("essay_id"), it.get("version")) in existing_keys:
                        err = Exception("duplicate key value violates unique constraint writing_feedback_essay_id_version_key")
                        setattr(err, "code", "23505")
                        raise err
            created = [dict(it) for it in items]  # type: ignore[arg-type]
            existing_rows.extend(created)
            if self.name == "writing_feedback" and self.db.race_pointer_move_to is not None:
                self.db.store["writing_essays"][0]["current_version"] = self.db.race_pointer_move_to
            if self.name == "writing_feedback" and callable(self.db.on_after_feedback_insert):
                hook = self.db.on_after_feedback_insert
                self.db.on_after_feedback_insert = None
                hook(self.db)
            return MagicMock(data=[dict(r) for r in created])

        rows = self._rows()
        matched = [r for r in rows if self._matches(r)]
        if self.op == "select":
            if self.limit_n is not None:
                matched = matched[: self.limit_n]
            return MagicMock(data=[dict(r) for r in matched])
        if self.op == "update":
            if self.name == "writing_feedback" and self.db.force_zero_update_on_feedback:
                return MagicMock(data=[])
            if self.name == "writing_essays":
                self.db.essay_updates.append(dict(self.payload))  # type: ignore[arg-type]
            for r in matched:
                r.update(self.payload)  # type: ignore[arg-type]
            if (
                self.name == "writing_essays"
                and matched
                and isinstance(self.payload, dict)
                and "current_version" in self.payload
                and callable(self.db.on_after_essay_pointer_update)
            ):
                ptr_hook = self.db.on_after_essay_pointer_update
                self.db.on_after_essay_pointer_update = None
                ptr_hook(self.db)
            return MagicMock(data=[dict(r) for r in matched])
        if self.op == "delete":
            if self.name == "writing_feedback":
                self.db.feedback_deletes.append(list(self.filters))
            self.db.store[self.name] = [r for r in rows if not self._matches(r)]
            return MagicMock(data=[dict(r) for r in matched])
        return MagicMock(data=[])


def test_d266_a_and_a2_composed_revision_cas_two_tabs_409_and_consecutive_saves_200():
    """DoD (a) & (a2): two concurrent tabs saving with the same microsecond
    base_revision -> first 200 (returns new current_revision), second 409
    preserving tab 1's edits; same tab saving twice sequentially with updated
    base_revision -> 200 then 200; detail GET exposes current_revision."""
    rev0 = "2026-12-18T03:10:15.123456+00:00"
    initial_fb = {**_valid_feedback_edits(), "overallBandScoreSummary": "Initial composed."}
    db = _StatefulWritingDB(
        essay={
            "id": _ESSAY_ID,
            "student_id": "stu-1",
            "task_type": "task2",
            "status": "reviewed",
            "sitting_id": None,
            "deleted_at": None,
            "admin_review_started_at": None,
            "current_version": 2,
            "is_manually_edited": True,
            "self_practice_committed": True,
        },
        feedback_rows=[
            {
                "essay_id": _ESSAY_ID,
                "version": 1,
                "parent_version": None,
                "source": "ai_pro",
                "prompt_version": "v2.1",
                "model_used": "gemini-2.5-pro",
                "overall_band_score": 6.5,
                "feedback_json": initial_fb,
                "provenance": {"job_id": "job-1"},
            },
            {
                "essay_id": _ESSAY_ID,
                "version": 2,
                "parent_version": 1,
                "source": "composed",
                "prompt_version": "v2.1-composed",
                "model_used": "composed",
                "overall_band_score": 7.0,
                "feedback_json": initial_fb,
                "provenance": {"edited_by": _ADMIN_USER["id"], "edited_at": rev0},
            },
        ],
    )

    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", db), \
         patch("services.essay_service.supabase_admin", db), \
         patch("services.essay_service.attach_signed_image_urls"), \
         patch("services.mock_review_workflow.sync_writing_band_for_essay"):
        client = _client()

        detail_r = client.get(f"/admin/writing/essays/{_ESSAY_ID}", headers=_ADMIN_AUTH)
        assert detail_r.status_code == 200, detail_r.text
        assert detail_r.json()["current_revision"] == rev0

        # Tab 1 saves with base_version=2 & base_revision=rev0 -> 200 + new microsecond revision
        tab1_edits = {**_valid_feedback_edits(), "overallBandScoreSummary": "Tab 1 saved summary."}
        r1 = client.patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback",
            params={"base_version": 2, "base_revision": rev0},
            json=tab1_edits,
            headers=_ADMIN_AUTH,
        )
        assert r1.status_code == 200, r1.text
        rev1 = r1.json()["current_revision"]
        assert isinstance(rev1, str) and "." in rev1 and rev1 != rev0
        assert r1.json()["current_version"] == 2
        assert db.or_clauses[-1] == f'provenance->>edited_at.eq."{rev0}",provenance->>mixed_at.eq."{rev0}"'

        # (a) Tab 2 saves with stale base_revision=rev0 -> 409 stale_version, Tab 1 content intact
        tab2_edits = {**_valid_feedback_edits(), "overallBandScoreSummary": "Tab 2 overwrite attempt."}
        r_stale = client.patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback",
            params={"base_version": 2, "base_revision": rev0},
            json=tab2_edits,
            headers=_ADMIN_AUTH,
        )
        assert r_stale.status_code == 409, r_stale.text
        assert r_stale.json()["detail"]["error_code"] == "stale_version"
        stored_v2 = next(r for r in db.store["writing_feedback"] if r["version"] == 2)
        assert stored_v2["feedback_json"]["overallBandScoreSummary"] == "Tab 1 saved summary."
        assert stored_v2["provenance"]["edited_at"] == rev1

        # (a2) Tab 1 saves a second time consecutively using the returned rev1 -> 200
        tab1_second = {**_valid_feedback_edits(), "overallBandScoreSummary": "Tab 1 second save."}
        r2 = client.patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback",
            params={"base_version": 2, "base_revision": rev1},
            json=tab1_second,
            headers=_ADMIN_AUTH,
        )
        assert r2.status_code == 200, r2.text
        rev2 = r2.json()["current_revision"]
        assert isinstance(rev2, str) and rev2 != rev1
        stored_v2_after = next(r for r in db.store["writing_feedback"] if r["version"] == 2)
        assert stored_v2_after["feedback_json"]["overallBandScoreSummary"] == "Tab 1 second save."


def test_d266_b_composed_update_zero_rows_returns_409_without_touching_writing_essays():
    """DoD (b): conditional UPDATE returning 0 rows raises 409 stale_version and
    never updates writing_essays status/audit columns."""
    rev0 = "2026-12-18T03:20:00.987654+00:00"
    db = _StatefulWritingDB(
        essay={
            "id": _ESSAY_ID,
            "student_id": "stu-1",
            "status": "graded",
            "sitting_id": None,
            "deleted_at": None,
            "admin_review_started_at": None,
            "current_version": 2,
            "is_manually_edited": False,
            "self_practice_committed": True,
        },
        feedback_rows=[
            {
                "essay_id": _ESSAY_ID,
                "version": 2,
                "parent_version": 1,
                "source": "composed",
                "prompt_version": "v2.1-composed",
                "model_used": "composed",
                "overall_band_score": 6.5,
                "feedback_json": {**_valid_feedback_edits(), "overallBandScoreSummary": "Before."},
                "provenance": {"mixed_by": "inst-1", "mixed_at": rev0},
            },
        ],
        force_zero_update_on_feedback=True,
    )

    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", db), \
         patch("services.essay_service.supabase_admin", db):
        res = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback",
            params={"base_version": 2, "base_revision": rev0},
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )
    assert res.status_code == 409, res.text
    assert res.json()["detail"]["error_code"] == "stale_version"
    assert db.essay_updates == []
    assert db.store["writing_essays"][0]["status"] == "graded"


def test_d266_c_and_c2_ai_branch_23505_and_pointer_cas_rollback():
    """DoD (c) & (c2):
    - (c) unique violation 23505 on writing_feedback INSERT -> 409 stale_version (not 500).
    - (c2) pointer move .eq('current_version', cur) affecting 0 rows deletes the
      newly inserted row and returns 409 stale_version."""
    base_essay = {
        "id": _ESSAY_ID,
        "student_id": "stu-1",
        "status": "graded",
        "sitting_id": None,
        "deleted_at": None,
        "admin_review_started_at": None,
        "current_version": 1,
        "is_manually_edited": False,
        "self_practice_committed": True,
    }
    ai_v1 = {
        "essay_id": _ESSAY_ID,
        "version": 1,
        "parent_version": None,
        "source": "ai_pro",
        "prompt_version": "v2.1",
        "model_used": "gemini-2.5-pro",
        "overall_band_score": 6.5,
        "feedback_json": {**_valid_feedback_edits(), "overallBandScoreSummary": "AI v1."},
        "provenance": {"job_id": "job-1"},
    }

    class _PgUniqueError(Exception):
        code = "23505"

    # (c) 23505 -> 409 (never 500)
    db_dup = _StatefulWritingDB(
        essay=base_essay,
        feedback_rows=[ai_v1],
        duplicate_insert_error=_PgUniqueError("duplicate key value violates unique constraint writing_feedback_essay_id_version_key"),
    )
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", db_dup), \
         patch("services.essay_service.supabase_admin", db_dup):
        r_dup = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback",
            params={"base_version": 1},
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )
    assert r_dup.status_code == 409, r_dup.text
    assert r_dup.json()["detail"]["error_code"] == "stale_version"
    assert db_dup.essay_updates == []

    # (c2) current_version moves concurrently from 1 -> 2 before pointer CAS -> deletes inserted v2 & returns 409
    db_race = _StatefulWritingDB(
        essay=base_essay,
        feedback_rows=[ai_v1],
        race_pointer_move_to=2,
    )
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", db_race), \
         patch("services.essay_service.supabase_admin", db_race):
        r_race = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback",
            params={"base_version": 1},
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )
    assert r_race.status_code == 409, r_race.text
    assert r_race.json()["detail"]["error_code"] == "stale_version"
    assert len(db_race.feedback_deletes) == 1
    assert [r["version"] for r in db_race.store["writing_feedback"]] == [1]
    assert db_race.store["writing_essays"][0]["current_version"] == 2


def test_d266_d_instructor_compose_stale_expected_current_version_returns_409():
    """DoD (d): POST /instructor/essays/{id}/compose with stale
    expected_current_version returns 409 stale_version preserving composed edits;
    omitting expected_current_version preserves legacy behavior."""
    rev_manual = "2026-12-18T03:30:00.555555+00:00"
    v1_fb = {**_valid_feedback_edits(), "overallBandScoreSummary": "AI v1"}
    v2_fb = {**_valid_feedback_edits(), "overallBandScoreSummary": "AI v2"}
    v3_manual = {**_valid_feedback_edits(), "overallBandScoreSummary": "Andy manual v3"}
    db = _StatefulWritingDB(
        essay={
            "id": _ESSAY_ID,
            "student_id": "stu-1",
            "status": "reviewed",
            "sitting_id": None,
            "deleted_at": None,
            "current_version": 3,
        },
        feedback_rows=[
            {"essay_id": _ESSAY_ID, "version": 1, "parent_version": None, "source": "ai_pro", "prompt_version": "v2", "model_used": "pro", "overall_band_score": 6.5, "feedback_json": v1_fb, "provenance": None},
            {"essay_id": _ESSAY_ID, "version": 2, "parent_version": 1, "source": "ai_pro", "prompt_version": "v2", "model_used": "pro", "overall_band_score": 7.0, "feedback_json": v2_fb, "provenance": None},
            {"essay_id": _ESSAY_ID, "version": 3, "parent_version": 2, "source": "composed", "prompt_version": "v2-composed", "model_used": "composed", "overall_band_score": 7.0, "feedback_json": v3_manual, "provenance": {"edited_by": _ADMIN_USER["id"], "edited_at": rev_manual}},
        ],
    )

    instructor_id = "00000000-0000-0000-0000-00000000bbbb"
    with patch("routers.instructor._me", new=AsyncMock(return_value=instructor_id)), \
         patch("routers.instructor.assert_essay_owned"), \
         patch("routers.instructor.observe_writing_batch", new=AsyncMock()), \
         patch("services.essay_service.supabase_admin", db):
        client = _client()

        # Stale expected_current_version=2 (Andy already created composed v3) -> 409 stale_version, v3 untouched
        r_stale = client.post(
            f"/instructor/essays/{_ESSAY_ID}/compose",
            json={
                "base_version": 1,
                "mainCriterion": 2,
                "coherenceCohesion": 2,
                "lexicalResource": 2,
                "grammaticalRange": 1,
                "expected_current_version": 2,
            },
            headers=_ADMIN_AUTH,
        )
        assert r_stale.status_code == 409, r_stale.text
        assert r_stale.json()["detail"]["error_code"] == "stale_version"
        v3_row = next(r for r in db.store["writing_feedback"] if r["version"] == 3)
        assert v3_row["feedback_json"]["overallBandScoreSummary"] == "Andy manual v3"
        assert v3_row["provenance"]["edited_at"] == rev_manual

        # Omitted expected_current_version -> behaves just as before (201)
        r_legacy = client.post(
            f"/instructor/essays/{_ESSAY_ID}/compose",
            json={
                "base_version": 1,
                "mainCriterion": 2,
                "coherenceCohesion": 2,
                "lexicalResource": 2,
                "grammaticalRange": 1,
            },
            headers=_ADMIN_AUTH,
        )
        assert r_legacy.status_code == 201, r_legacy.text
        assert r_legacy.json()["version"] == 3


def test_d266_interleaved_fresh_inflight_row_protected_from_concurrent_gc():
    """M1(a): When Request B inserts a fresh v2 row (created_at within < 120s
    in-flight grace window) and concurrent Request A runs _gc_orphan_versions /
    PATCH before B advances writing_essays.current_version:
    - A's GC MUST NOT delete B's fresh in-flight v2 row;
    - A hits (essay_id, version) 23505 -> 409 stale_version;
    - B finishes pointer CAS -> 200 OK, and B's v2 row remains intact matching
      current_version = 2."""
    base_essay = {
        "id": _ESSAY_ID,
        "student_id": "stu-1",
        "task_type": "task2",
        "status": "graded",
        "sitting_id": None,
        "deleted_at": None,
        "admin_review_started_at": None,
        "current_version": 1,
        "is_manually_edited": False,
        "self_practice_committed": True,
    }
    ai_v1 = {
        "id": "00000000-0000-0000-0000-000000000101",
        "essay_id": _ESSAY_ID,
        "version": 1,
        "parent_version": None,
        "source": "ai_pro",
        "prompt_version": "v2.1",
        "model_used": "gemini-2.5-pro",
        "overall_band_score": 6.5,
        "feedback_json": {**_valid_feedback_edits(), "overallBandScoreSummary": "AI v1."},
        "provenance": {"job_id": "job-1"},
        "created_at": "2026-12-18T03:00:00+00:00",
    }

    contender_results: list = []

    def _interleave_contender_a(_db: _StatefulWritingDB) -> None:
        # Request B just inserted its fresh v2 row (< 120s old), pointer still 1.
        # Concurrent Request A runs full save; its GC must skip B's fresh row and
        # A must get 409 stale_version on unique (essay_id, version).
        r_a = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback",
            params={"base_version": 1},
            json={**_valid_feedback_edits(), "overallBandScoreSummary": "Request A contender."},
            headers=_ADMIN_AUTH,
        )
        contender_results.append(r_a)

    db = _StatefulWritingDB(
        essay=base_essay,
        feedback_rows=[ai_v1],
        on_after_feedback_insert=_interleave_contender_a,
    )

    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", db), \
         patch("services.essay_service.supabase_admin", db), \
         patch("services.essay_service.attach_signed_image_urls"), \
         patch("services.mock_review_workflow.sync_writing_band_for_essay"):
        client = _client()
        r_b = client.patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback",
            params={"base_version": 1},
            json={**_valid_feedback_edits(), "overallBandScoreSummary": "Request B in-flight winner."},
            headers=_ADMIN_AUTH,
        )

        assert len(contender_results) == 1
        r_a = contender_results[0]
        assert r_a.status_code == 409, r_a.text
        assert r_a.json()["detail"]["error_code"] == "stale_version"

        assert r_b.status_code == 200, r_b.text
        assert r_b.json()["current_version"] == 2
        assert db.store["writing_essays"][0]["current_version"] == 2
        assert db.feedback_deletes == []
        assert sorted(r["version"] for r in db.store["writing_feedback"]) == [1, 2]
        v2_row = next(r for r in db.store["writing_feedback"] if r["version"] == 2)
        assert v2_row["feedback_json"]["overallBandScoreSummary"] == "Request B in-flight winner."


def test_d266_expired_orphan_reclaimed_and_stalled_writer_rollback_preserves_winner():
    """M1(b) + Codex P1 rollback-ownership regression:
    1. Request A inserts v2 then stalls past the 120s grace window (10m old)
       while writing_essays.current_version remains 1.
    2. Request B runs _gc_orphan_versions() (reclaiming A's expired orphan v2),
       inserts B's own v2, and advances writing_essays.current_version to 2.
    3. Stalled Request A resumes, fails its pointer CAS with 409 stale_version
       (reporting current_version=2), and A's row-id-fenced rollback delete
       MUST NOT delete B's winning v2 row.
    4. Also verifies _gc_orphan_versions never sweeps a live v2 row (even 10m
       old) once current_version=2, and skips rows missing an id (L1)."""
    from datetime import datetime, timedelta, timezone
    from services import essay_service

    expired_iso = (datetime.now(timezone.utc) - timedelta(minutes=10)).isoformat()
    base_essay = {
        "id": _ESSAY_ID,
        "student_id": "stu-1",
        "task_type": "task2",
        "status": "graded",
        "sitting_id": None,
        "deleted_at": None,
        "admin_review_started_at": None,
        "current_version": 1,
        "is_manually_edited": False,
        "self_practice_committed": True,
    }
    ai_v1 = {
        "id": "00000000-0000-0000-0000-000000000101",
        "essay_id": _ESSAY_ID,
        "version": 1,
        "parent_version": None,
        "source": "ai_pro",
        "prompt_version": "v2.1",
        "model_used": "gemini-2.5-pro",
        "overall_band_score": 6.5,
        "feedback_json": {**_valid_feedback_edits(), "overallBandScoreSummary": "AI v1."},
        "provenance": {"job_id": "job-1"},
        "created_at": expired_iso,
    }

    winner_results: list = []

    def _stall_a_then_run_winner_b(_db: _StatefulWritingDB) -> None:
        # Simulate Request A stalling > 120s after INSERT before its pointer CAS.
        stalled_v2 = next(r for r in _db.store["writing_feedback"] if r["version"] == 2)
        stalled_v2["created_at"] = expired_iso
        r_b = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback",
            params={"base_version": 1},
            json={**_valid_feedback_edits(), "overallBandScoreSummary": "Request B winning review."},
            headers=_ADMIN_AUTH,
        )
        winner_results.append(r_b)

    db = _StatefulWritingDB(
        essay=base_essay,
        feedback_rows=[ai_v1],
        on_after_feedback_insert=_stall_a_then_run_winner_b,
    )

    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", db), \
         patch("services.essay_service.supabase_admin", db), \
         patch("services.essay_service.attach_signed_image_urls"), \
         patch("services.mock_review_workflow.sync_writing_band_for_essay"):
        client = _client()
        r_a = client.patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback",
            params={"base_version": 1},
            json={**_valid_feedback_edits(), "overallBandScoreSummary": "Request A losing review."},
            headers=_ADMIN_AUTH,
        )

        assert len(winner_results) == 1
        r_b = winner_results[0]
        assert r_b.status_code == 200, r_b.text
        assert r_b.json()["current_version"] == 2
        assert r_a.status_code == 409, r_a.text
        assert r_a.json()["detail"]["error_code"] == "stale_version"
        assert r_a.json()["detail"]["current_version"] == 2

        # Request B's winning v2 feedback row MUST survive A's failed-CAS rollback.
        assert db.store["writing_essays"][0]["current_version"] == 2
        assert sorted(r["version"] for r in db.store["writing_feedback"]) == [1, 2]
        v2_rows = [r for r in db.store["writing_feedback"] if r["version"] == 2]
        assert len(v2_rows) == 1
        assert v2_rows[0]["feedback_json"]["overallBandScoreSummary"] == "Request B winning review."
        assert isinstance(v2_rows[0].get("id"), str) and v2_rows[0]["id"]

        detail_r = client.get(f"/admin/writing/essays/{_ESSAY_ID}", headers=_ADMIN_AUTH)
        assert detail_r.status_code == 200, detail_r.text
        assert detail_r.json()["feedback"]["feedback_json"]["overallBandScoreSummary"] == "Request B winning review."
        assert detail_r.json()["current_revision"] == r_b.json()["current_revision"]

        # Reverse reachability check: even if v2 is >10m old, stale live={1} GC preserves it when current_version=2.
        v2_rows[0]["created_at"] = expired_iso
        essay_service._gc_orphan_versions(_ESSAY_ID, {1})
        assert sorted(r["version"] for r in db.store["writing_feedback"]) == [1, 2]

        # L1 check: an unreferenced row missing primary-key id is skipped (never unfenced-deleted).
        db.store["writing_feedback"].append({
            "essay_id": _ESSAY_ID,
            "version": 3,
            "parent_version": 1,
            "source": "composed",
            "created_at": expired_iso,
        })
        essay_service._gc_orphan_versions(_ESSAY_ID, {1, 2})
        assert sorted(r["version"] for r in db.store["writing_feedback"]) == [1, 2, 3]


def test_d266_post_cas_missing_row_rolls_back_dangling_pointer_and_returns_409():
    """M1(c): Defense-in-depth — if owned_row_id disappears before the post-CAS
    existence check, upsert_composed_version rolls writing_essays.current_version
    back to its previous value under CAS and raises 409 stale_version so the
    essay is never left with a dangling current_version."""
    base_essay = {
        "id": _ESSAY_ID,
        "student_id": "stu-1",
        "task_type": "task2",
        "status": "graded",
        "sitting_id": None,
        "deleted_at": None,
        "admin_review_started_at": None,
        "current_version": 1,
        "is_manually_edited": False,
        "self_practice_committed": True,
    }
    ai_v1 = {
        "id": "00000000-0000-0000-0000-000000000101",
        "essay_id": _ESSAY_ID,
        "version": 1,
        "parent_version": None,
        "source": "ai_pro",
        "prompt_version": "v2.1",
        "model_used": "gemini-2.5-pro",
        "overall_band_score": 6.5,
        "feedback_json": {**_valid_feedback_edits(), "overallBandScoreSummary": "AI v1."},
        "provenance": {"job_id": "job-1"},
        "created_at": "2026-12-18T03:00:00+00:00",
    }

    def _drop_v2_right_after_pointer_advance(_db: _StatefulWritingDB) -> None:
        _db.store["writing_feedback"] = [
            r for r in _db.store["writing_feedback"] if r.get("version") != 2
        ]

    db = _StatefulWritingDB(
        essay=base_essay,
        feedback_rows=[ai_v1],
        on_after_essay_pointer_update=_drop_v2_right_after_pointer_advance,
    )

    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", db), \
         patch("services.essay_service.supabase_admin", db):
        res = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback",
            params={"base_version": 1},
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )

    assert res.status_code == 409, res.text
    assert res.json()["detail"]["error_code"] == "stale_version"
    # Pointer was rolled back from 2 -> 1 (not left dangling at nonexistent v2), and essay stays graded.
    assert db.store["writing_essays"][0]["current_version"] == 1
    assert db.store["writing_essays"][0]["status"] == "graded"
    assert [r["version"] for r in db.store["writing_feedback"]] == [1]


def test_d266_pre_cas_monotonic_lease_expiry_cleans_up_row_without_pointer_advance():
    """M-1: If INSERT takes >= _COMPOSE_POINTER_LEASE_SECONDS (60s monotonic)
    before pointer CAS starts, upsert_composed_version deletes owned_row_id
    without advancing writing_essays.current_version and raises 409 stale_version,
    guaranteeing ptr_q.execute() (+ 120s HTTP timeout) never overlaps the 300s
    orphan-GC grace window."""
    base_essay = {
        "id": _ESSAY_ID,
        "student_id": "stu-1",
        "task_type": "task2",
        "status": "graded",
        "sitting_id": None,
        "deleted_at": None,
        "admin_review_started_at": None,
        "current_version": 1,
        "is_manually_edited": False,
        "self_practice_committed": True,
    }
    ai_v1 = {
        "id": "00000000-0000-0000-0000-000000000101",
        "essay_id": _ESSAY_ID,
        "version": 1,
        "parent_version": None,
        "source": "ai_pro",
        "prompt_version": "v2.1",
        "model_used": "gemini-2.5-pro",
        "overall_band_score": 6.5,
        "feedback_json": {**_valid_feedback_edits(), "overallBandScoreSummary": "AI v1."},
        "provenance": {"job_id": "job-1"},
        "created_at": "2026-12-18T03:00:00+00:00",
    }

    mono_now = [1000.0]

    def _advance_clock_past_lease(_db: _StatefulWritingDB) -> None:
        mono_now[0] += 60.5

    db = _StatefulWritingDB(
        essay=base_essay,
        feedback_rows=[ai_v1],
        on_after_feedback_insert=_advance_clock_past_lease,
    )

    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", db), \
         patch("services.essay_service.supabase_admin", db), \
         patch("services.essay_service.time.monotonic", side_effect=lambda: mono_now[0]):
        res = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback",
            params={"base_version": 1},
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )

    assert res.status_code == 409, res.text
    assert res.json()["detail"]["error_code"] == "stale_version"
    assert res.json()["detail"]["current_version"] == 1
    assert db.essay_updates == []
    assert db.store["writing_essays"][0]["current_version"] == 1
    assert len(db.feedback_deletes) == 1
    assert [r["version"] for r in db.store["writing_feedback"]] == [1]
