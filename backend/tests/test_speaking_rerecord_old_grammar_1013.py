"""Tests for SPEAKING-RERECORD-OLD-GRAMMAR-1 (1013 / D-1297).

Verifies the mandatory snapshot -> insert -> re-read audio_storage_path ->
delete-snapshotted-ids (or delete-self-if-superseded) protocol in
``routers.grading._replace_grammar_recommendations``, including both race
interleavings using ``asyncio.Event`` barriers (zero ``sleep``), all failure
modes, weak-area counts, and the ``PATCH /recommendations/{id}/clicked`` 404
behaviour on deleted old rows.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from fastapi import HTTPException

from routers import grading, grammar
from services.grammar_weak_areas import weak_areas


class _FakeTableQuery:
    def __init__(self, db: "_FakeDb", table_name: str) -> None:
        self._db = db
        self._table = table_name
        self._op = "select"
        self._payload = None
        self._filters: dict[str, object] = {}
        self._in_filters: dict[str, set] = {}

    def select(self, _cols: str):
        self._op = "select"
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = payload
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = payload
        return self

    def delete(self):
        self._op = "delete"
        return self

    def eq(self, col: str, val):
        self._filters[col] = val
        return self

    def in_(self, col: str, vals):
        self._in_filters[col] = set(vals)
        return self

    def limit(self, _n: int):
        return self

    def _matches(self, row: dict) -> bool:
        if any(row.get(k) != v for k, v in self._filters.items()):
            return False
        if any(row.get(k) not in vals for k, vals in self._in_filters.items()):
            return False
        return True

    def execute(self):
        if self._table == "grammar_recommendations":
            return self._db.exec_recs(self._op, self._payload, self._filters, self._in_filters, self._matches)
        if self._table == "responses":
            return self._db.exec_responses(self._op, self._payload, self._filters, self._matches)
        raise AssertionError(f"Unexpected table {self._table}")


class _FakeDb:
    def __init__(self) -> None:
        self.recs: list[dict] = []
        self.responses: dict[str, dict] = {}
        self.events: list[tuple[str, object]] = []
        self.fail_snapshot: Exception | None = None
        self.fail_insert: Exception | None = None
        self.fail_reread: Exception | None = None
        self.fail_delete: Exception | None = None
        self.reread_returns_empty = False
        self.on_snapshot = None
        self.on_insert = None
        self.on_reread = None
        self.on_delete = None

    def table(self, name: str) -> _FakeTableQuery:
        return _FakeTableQuery(self, name)

    def exec_recs(self, op, payload, filters, in_filters, matches):
        if op == "select":
            if self.fail_snapshot is not None:
                raise self.fail_snapshot
            rows = [dict(r) for r in self.recs if matches(r)]
            self.events.append(("snapshot", [r["id"] for r in rows]))
            if self.on_snapshot:
                self.on_snapshot(rows)
            return SimpleNamespace(data=rows)
        if op == "insert":
            if self.fail_insert is not None:
                raise self.fail_insert
            items = payload if isinstance(payload, list) else [payload]
            inserted_ids = []
            for item in items:
                row = dict(item)
                row.setdefault("created_at", "2026-12-25T10:00:00+00:00")
                self.recs.append(row)
                inserted_ids.append(row["id"])
            self.events.append(("insert", inserted_ids))
            if self.on_insert:
                self.on_insert(inserted_ids)
            return SimpleNamespace(data=[dict(x) for x in items])
        if op == "update":
            updated = []
            for row in self.recs:
                if matches(row):
                    row.update(payload)
                    updated.append(dict(row))
            return SimpleNamespace(data=updated)
        if op == "delete":
            if self.fail_delete is not None:
                raise self.fail_delete
            deleted_ids = [r["id"] for r in self.recs if matches(r)]
            self.recs = [r for r in self.recs if not matches(r)]
            self.events.append(("delete", deleted_ids))
            if self.on_delete:
                self.on_delete(deleted_ids)
            return SimpleNamespace(data=[{"id": i} for i in deleted_ids])
        raise AssertionError(f"Unsupported op {op}")

    def exec_responses(self, op, payload, filters, matches):
        if op == "select":
            if self.fail_reread is not None:
                raise self.fail_reread
            if self.reread_returns_empty:
                return SimpleNamespace(data=[])
            rows = [dict(r) for r in self.responses.values() if matches(r)]
            path = rows[0].get("audio_storage_path") if rows else None
            self.events.append(("reread", path))
            if self.on_reread:
                self.on_reread(path)
            return SimpleNamespace(data=rows)
        raise AssertionError(f"Unsupported op {op}")


def _rec(rec_id: str, slug: str = "past-simple") -> dict:
    return {
        "rec_id": rec_id,
        "issue": "Past tense error",
        "slug": slug,
        "category": "tenses",
        "title": "Past Simple",
        "score": 0.9,
        "anchor": None,
    }


def _article(slug):
    return {"slug": slug, "title": slug} if slug else None


def test_three_rerecordings_wrong_wrong_clean_never_weak_and_ends_empty() -> None:
    db = _FakeDb()
    db.responses["resp-1"] = {"id": "resp-1", "audio_storage_path": "u/s/q1-v1.webm"}

    with patch.object(grading, "supabase_admin", db):
        # Recording 1: grammar error -> [R1]
        out1 = asyncio.run(
            grading._replace_grammar_recommendations(
                [_rec("R1")],
                user_id="u1",
                session_id="s1",
                response_id="resp-1",
                expected_audio_path="u/s/q1-v1.webm",
            )
        )
        assert [r["rec_id"] for r in out1] == ["R1"]
        assert [r["id"] for r in db.recs] == ["R1"]
        assert weak_areas(db.recs, _article) == []

        # Recording 2: same question, still has grammar error -> replaces R1 with R2
        db.responses["resp-1"]["audio_storage_path"] = "u/s/q1-v2.webm"
        out2 = asyncio.run(
            grading._replace_grammar_recommendations(
                [_rec("R2")],
                user_id="u1",
                session_id="s1",
                response_id="resp-1",
                expected_audio_path="u/s/q1-v2.webm",
            )
        )
        assert [r["rec_id"] for r in out2] == ["R2"]
        assert [r["id"] for r in db.recs] == ["R2"]
        assert weak_areas(db.recs, _article) == []

        # Recording 3: clean answer (0 recs) -> deletes R2, table empty for resp-1
        db.responses["resp-1"]["audio_storage_path"] = "u/s/q1-v3.webm"
        out3 = asyncio.run(
            grading._replace_grammar_recommendations(
                [],
                user_id="u1",
                session_id="s1",
                response_id="resp-1",
                expected_audio_path="u/s/q1-v3.webm",
            )
        )
    assert out3 == []
    assert db.recs == []
    assert weak_areas(db.recs, _article) == []


def test_two_different_questions_same_error_still_weak_area() -> None:
    db = _FakeDb()
    db.responses["resp-1"] = {"id": "resp-1", "audio_storage_path": "u/s/q1.webm"}
    db.responses["resp-2"] = {"id": "resp-2", "audio_storage_path": "u/s/q2.webm"}

    with patch.object(grading, "supabase_admin", db):
        asyncio.run(
            grading._replace_grammar_recommendations(
                [_rec("R1", "past-simple")],
                user_id="u1",
                session_id="s1",
                response_id="resp-1",
                expected_audio_path="u/s/q1.webm",
            )
        )
        asyncio.run(
            grading._replace_grammar_recommendations(
                [_rec("R2", "past-simple")],
                user_id="u1",
                session_id="s1",
                response_id="resp-2",
                expected_audio_path="u/s/q2.webm",
            )
        )

    assert sorted(r["id"] for r in db.recs) == ["R1", "R2"]
    areas = weak_areas(db.recs, _article)
    assert len(areas) == 1
    assert areas[0]["tag"] == "past-simple"
    assert areas[0]["occurrence_count"] == 2


def test_first_clean_recording_skips_insert_reread_and_delete() -> None:
    db = _FakeDb()
    db.responses["resp-new"] = {"id": "resp-new", "audio_storage_path": "u/s/new.webm"}

    with patch.object(grading, "supabase_admin", db):
        out = asyncio.run(
            grading._replace_grammar_recommendations(
                [],
                user_id="u1",
                session_id="s1",
                response_id="resp-new",
                expected_audio_path="u/s/new.webm",
            )
        )

    assert out == []
    assert db.events == [("snapshot", [])]


def test_failure_modes_keep_existing_rows_and_do_not_raise() -> None:
    for mode in ("snapshot", "insert", "reread", "reread_empty", "delete"):
        db = _FakeDb()
        db.responses["resp-1"] = {"id": "resp-1", "audio_storage_path": "u/s/q1-v2.webm"}
        db.recs.append({
            "id": "R0",
            "user_id": "u1",
            "session_id": "s1",
            "response_id": "resp-1",
            "recommended_slug": "past-simple",
            "created_at": "2026-12-25T09:00:00+00:00",
        })
        if mode == "snapshot":
            db.fail_snapshot = RuntimeError("snapshot down")
        elif mode == "insert":
            db.fail_insert = RuntimeError("insert down")
        elif mode == "reread":
            db.fail_reread = RuntimeError("reread down")
        elif mode == "reread_empty":
            db.reread_returns_empty = True
        elif mode == "delete":
            db.fail_delete = RuntimeError("delete down")

        with patch.object(grading, "supabase_admin", db):
            out = asyncio.run(
                grading._replace_grammar_recommendations(
                    [_rec("R1")],
                    user_id="u1",
                    session_id="s1",
                    response_id="resp-1",
                    expected_audio_path="u/s/q1-v2.webm",
                )
            )
        assert [r["rec_id"] for r in out] == ["R1"]
        assert "R0" in {r["id"] for r in db.recs}, f"{mode} must preserve old row R0"


def test_interleaving_turn1_pauses_between_reread_and_delete_preserves_turn2_row() -> None:
    """Phản biện điều 2: Turn 1 pauses BETWEEN re-read and delete (no sleep).

    Old 'delete all other rows' rule wipes R2 and leaves DB empty.
    Snapshotted-id delete removes only R0 and preserves R2.
    """
    async def scenario() -> list[str]:
        db = _FakeDb()
        db.recs.append({
            "id": "R0",
            "user_id": "u1",
            "session_id": "s1",
            "response_id": "resp-1",
            "recommended_slug": "past-simple",
        })
        db.responses["resp-1"] = {"id": "resp-1", "audio_storage_path": "u/s/v1.webm"}

        turn1_reread_done = asyncio.Event()
        turn2_done = asyncio.Event()

        real_to_thread = asyncio.to_thread

        async def controlled_to_thread(func, *args, **kwargs):
            result = await real_to_thread(func, *args, **kwargs)
            if func is grading._read_response_audio_path and result == "u/s/v1.webm":
                turn1_reread_done.set()
                await turn2_done.wait()
            return result

        async def run_turn2() -> None:
            await turn1_reread_done.wait()
            # Turn 2 saves its new recording path before snapshotting.
            db.responses["resp-1"]["audio_storage_path"] = "u/s/v2.webm"
            await grading._replace_grammar_recommendations(
                [_rec("R2")],
                user_id="u1",
                session_id="s1",
                response_id="resp-1",
                expected_audio_path="u/s/v2.webm",
            )
            turn2_done.set()

        with (
            patch.object(grading, "supabase_admin", db),
            patch.object(grading.asyncio, "to_thread", side_effect=controlled_to_thread),
        ):
            t1 = asyncio.create_task(
                grading._replace_grammar_recommendations(
                    [_rec("R1")],
                    user_id="u1",
                    session_id="s1",
                    response_id="resp-1",
                    expected_audio_path="u/s/v1.webm",
                )
            )
            t2 = asyncio.create_task(run_turn2())
            await asyncio.gather(t1, t2)

        return [r["id"] for r in db.recs]

    assert asyncio.run(scenario()) == ["R2"]


def test_late_older_turn_deletes_only_its_own_inserted_row() -> None:
    """Turn 1 saved path v1, Turn 2 already saved path v2 and wrote R2.
    When Turn 1 finishes later, it re-reads v2 != v1 and deletes only R1.
    """
    db = _FakeDb()
    db.responses["resp-1"] = {"id": "resp-1", "audio_storage_path": "u/s/v2.webm"}
    db.recs.append({
        "id": "R2",
        "user_id": "u1",
        "session_id": "s1",
        "response_id": "resp-1",
        "recommended_slug": "past-simple",
    })

    with patch.object(grading, "supabase_admin", db):
        out = asyncio.run(
            grading._replace_grammar_recommendations(
                [_rec("R1")],
                user_id="u1",
                session_id="s1",
                response_id="resp-1",
                expected_audio_path="u/s/v1.webm",
            )
        )

    assert [r["rec_id"] for r in out] == ["R1"]
    assert [r["id"] for r in db.recs] == ["R2"]
    assert [ev[0] for ev in db.events] == ["snapshot", "insert", "reread", "delete"]
    assert db.events[-1] == ("delete", ["R1"])


def test_mandatory_call_order_snapshot_before_insert_before_reread_before_delete() -> None:
    db = _FakeDb()
    db.responses["resp-1"] = {"id": "resp-1", "audio_storage_path": "u/s/v2.webm"}
    db.recs.append({
        "id": "R0",
        "user_id": "u1",
        "session_id": "s1",
        "response_id": "resp-1",
        "recommended_slug": "past-simple",
    })

    with patch.object(grading, "supabase_admin", db):
        asyncio.run(
            grading._replace_grammar_recommendations(
                [_rec("R1")],
                user_id="u1",
                session_id="s1",
                response_id="resp-1",
                expected_audio_path="u/s/v2.webm",
            )
        )

    assert [ev[0] for ev in db.events] == ["snapshot", "insert", "reread", "delete"]
    assert db.events[0] == ("snapshot", ["R0"])
    assert db.events[1] == ("insert", ["R1"])
    assert db.events[2] == ("reread", "u/s/v2.webm")
    assert db.events[3] == ("delete", ["R0"])


def test_deleted_old_rec_click_returns_404() -> None:
    """Phản biện điều 3: clicking a deleted old recommendation returns 404."""
    db = _FakeDb()
    db.responses["resp-1"] = {"id": "resp-1", "audio_storage_path": "u/s/v2.webm"}
    db.recs.append({
        "id": "R-old",
        "user_id": "u1",
        "session_id": "s1",
        "response_id": "resp-1",
        "recommended_slug": "past-simple",
    })

    with patch.object(grading, "supabase_admin", db):
        asyncio.run(
            grading._replace_grammar_recommendations(
                [],
                user_id="u1",
                session_id="s1",
                response_id="resp-1",
                expected_audio_path="u/s/v2.webm",
            )
        )

    async def fake_user(_auth):
        return {"id": "u1"}

    with (
        patch.object(grammar, "supabase_admin", db),
        patch.object(grammar, "get_supabase_user", side_effect=fake_user),
    ):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(grammar.mark_recommendation_clicked("R-old", authorization="Bearer tok"))
    assert exc.value.status_code == 404


def _run_grade_endpoint(
    monkeypatch,
    *,
    mode: str,
    grade_error: Exception | None = None,
    grammar_recs: list[dict] | None = None,
    existing_recs: list[dict] | None = None,
    response_id: str | None = None,
):
    from io import BytesIO
    from unittest.mock import AsyncMock, MagicMock
    from uuid import uuid4

    from fastapi import UploadFile
    from test_admin_speaking_sessions import _DB

    session_id = str(uuid4())
    user_id = str(uuid4())
    question_id = str(uuid4())
    response_id = response_id or str(uuid4())
    session = {
        "id": session_id,
        "user_id": user_id,
        "part": 1,
        "mode": mode,
        "status": "in_progress",
        "full_test_attempt_id": None,
        "renderer_affinity": "next",
        "resume_expires_at": "2099-01-01T00:00:00Z",
    }
    question = {"id": question_id, "session_id": session_id, "question_text": "Synthetic prompt"}
    db = _DB(sessions=[session], questions=[question], responses=[])
    db.storage = MagicMock()
    db.grammar_recommendations = [dict(r) for r in (existing_recs or [])]
    rec_ops: list[tuple[str, object]] = []
    orig_table = db.table

    class _TrackingRecQuery:
        def __init__(self):
            self._op = "select"
            self._payload = None
            self._filters = {}
            self._in_filters = {}

        def select(self, _cols):
            self._op = "select"
            return self

        def insert(self, payload):
            self._op = "insert"
            self._payload = payload
            return self

        def delete(self):
            self._op = "delete"
            return self

        def eq(self, col, val):
            self._filters[col] = val
            return self

        def in_(self, col, vals):
            self._in_filters[col] = set(vals)
            return self

        def _matches(self, row):
            return (
                all(row.get(k) == v for k, v in self._filters.items())
                and all(row.get(k) in vs for k, vs in self._in_filters.items())
            )

        def execute(self):
            if self._op == "select":
                rows = [dict(r) for r in db.grammar_recommendations if self._matches(r)]
                rec_ops.append(("select", [r["id"] for r in rows]))
                return SimpleNamespace(data=rows)
            if self._op == "insert":
                items = self._payload if isinstance(self._payload, list) else [self._payload]
                for item in items:
                    db.grammar_recommendations.append(dict(item))
                rec_ops.append(("insert", [item["id"] for item in items]))
                return SimpleNamespace(data=[dict(i) for i in items])
            if self._op == "delete":
                removed = [r["id"] for r in db.grammar_recommendations if self._matches(r)]
                db.grammar_recommendations = [
                    r for r in db.grammar_recommendations if not self._matches(r)
                ]
                rec_ops.append(("delete", removed))
                return SimpleNamespace(data=[{"id": i} for i in removed])
            raise AssertionError(self._op)

    def tracking_table(name):
        if name == "grammar_recommendations":
            return _TrackingRecQuery()
        return orig_table(name)

    monkeypatch.setattr(db, "table", tracking_table)
    monkeypatch.setattr(grading, "supabase_admin", db)
    monkeypatch.setattr(grading, "get_supabase_user", AsyncMock(return_value={"id": user_id}))
    monkeypatch.setattr(grading, "require_speaking_entitlement", lambda *_a: None)

    async def execute(builder):
        return builder(db).execute()

    monkeypatch.setattr(grading, "aexecute", execute)
    monkeypatch.setattr(grading.runtime_flags, "is_enabled", lambda *_a, **_k: False)
    monkeypatch.setattr(grading, "enforce_grading_rate_limit", lambda *args: None)
    monkeypatch.setattr(grading, "record_grading_attempt", lambda *args: None)
    monkeypatch.setattr(grading.ai_usage_logger, "log_whisper_async", AsyncMock())
    monkeypatch.setattr(grading, "_record_progress_mark", lambda *args: None)
    monkeypatch.setattr(grading, "_increment_tokens", lambda *args: None)
    words = " ".join(["I usually spend my weekends reading books near my house"] * 6)
    monkeypatch.setattr(
        grading,
        "transcribe_from_bytes",
        AsyncMock(return_value={"transcript": words, "duration_seconds": 25.0, "confidence": 0.9, "segments": []}),
    )
    if grade_error is not None:
        monkeypatch.setattr(grading.claude_grader, "grade_response", AsyncMock(side_effect=grade_error))
    else:
        grade_payload = {
            "band_fc": 6.0, "band_lr": 7.0, "band_gra": 6.0, "band_p": 6.5, "overall_band": 6.5,
            "fc_feedback": "", "lr_feedback": "", "gra_feedback": "", "p_feedback": "",
            "grammar_issues": [], "vocabulary_issues": [], "corrections": [],
            "strengths": [], "improvements": [],
            "grammar_recommendations": list(grammar_recs or []),
        }
        monkeypatch.setattr(grading.claude_grader, "grade_response", AsyncMock(return_value=grade_payload))
    monkeypatch.setattr(grading, "get_judge", lambda: SimpleNamespace(judge=AsyncMock(return_value=None)))
    monkeypatch.setattr(
        grading,
        "get_grammar_check_service",
        lambda: SimpleNamespace(check=AsyncMock(return_value=None)),
    )

    def fake_save(_db, row, **_kwargs):
        stored = dict(row, id=response_id)
        db.responses = [r for r in db.responses if r.get("id") != response_id]
        db.responses.append(stored)
        return response_id

    monkeypatch.setattr(grading, "save_response", fake_save)

    result = asyncio.run(
        grading.grade_response_endpoint(
            session_id,
            question_id,
            UploadFile(BytesIO(b"fake audio"), filename="a.wav"),
        )
    )
    return SimpleNamespace(result=result, db=db, rec_ops=rec_ops, response_id=response_id)


def test_test_mode_makes_zero_grammar_recommendation_calls(monkeypatch) -> None:
    out = _run_grade_endpoint(
        monkeypatch,
        mode="test_part",
        grammar_recs=[_rec("R-test")],
        existing_recs=[{"id": "R-old", "response_id": "any"}],
    )
    assert out.rec_ops == []
    assert [r["id"] for r in out.db.grammar_recommendations] == ["R-old"]


def test_failed_grading_preserves_old_grammar_recommendation_rows(monkeypatch) -> None:
    out = _run_grade_endpoint(
        monkeypatch,
        mode="practice",
        grade_error=RuntimeError("grader down"),
        existing_recs=[{"id": "R-old", "response_id": "any"}],
    )
    assert out.rec_ops == []
    assert [r["id"] for r in out.db.grammar_recommendations] == ["R-old"]


def test_practice_endpoint_replaces_old_row_and_matches_returned_rec_id(monkeypatch) -> None:
    out = _run_grade_endpoint(
        monkeypatch,
        mode="practice",
        response_id="resp-fixed-1013",
        grammar_recs=[_rec("R-new")],
        existing_recs=[{"id": "R-old", "response_id": "resp-fixed-1013"}],
    )
    assert [r["rec_id"] for r in out.result["grammar_recommendations"]] == ["R-new"]
    assert [r["id"] for r in out.db.grammar_recommendations] == ["R-new"]
    assert out.rec_ops == [("select", ["R-old"]), ("insert", ["R-new"]), ("delete", ["R-old"])]
    assert out.db.grammar_recommendations[0]["response_id"] == out.response_id
