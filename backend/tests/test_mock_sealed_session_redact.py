"""D-168 / MOCK-SEALED-SESSION-REDACT-1: 4 gates preventing sealed mock band leaks."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import BackgroundTasks, HTTPException

from routers import export as export_router
from routers import pronunciation as pron_router
from routers import sessions as sessions_router
from services import mock_exam_service, retention_policy, student_today


class _NotFilter:
    def __init__(self, q: "_Query"):
        self.q = q

    def is_(self, col: str, val):
        target = None if val == "null" else val
        self.q.filters.append(("neq", col, target))
        return self.q


class _Query:
    def __init__(self, db: "_DB", table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.filters: list[tuple[str, str, object]] = []
        self.select_cols: list[str] | None = None
        self.order_col: str | None = None
        self.limit_n: int | None = None
        self.payload = None
        self.not_ = _NotFilter(self)

    def select(self, cols: str = "*", **_kwargs):
        self.op = "select"
        raw = str(cols or "*").strip()
        self.select_cols = (
            [c.strip() for c in raw.split(",") if c.strip()]
            if raw and raw != "*"
            else None
        )
        return self

    def eq(self, col: str, val):
        self.filters.append(("eq", col, val))
        return self

    def in_(self, col: str, vals):
        self.filters.append(("in", col, list(vals)))
        return self

    def is_(self, col: str, val):
        self.filters.append(("eq", col, None if val == "null" else val))
        return self

    def gte(self, col: str, val):
        self.filters.append(("gte", col, str(val)))
        return self

    def gt(self, col: str, val):
        self.filters.append(("gt", col, str(val)))
        return self

    def or_(self, *_args, **_kwargs):
        return self

    def order(self, col: str, **_kwargs):
        self.order_col = col
        return self

    def limit(self, n: int):
        self.limit_n = n
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = payload
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self.filters:
            cur = row.get(col)
            if op == "eq" and cur != val:
                return False
            if op == "neq" and cur == val:
                return False
            if op == "in" and cur not in val:
                return False
            if op == "gte" and (cur is None or str(cur) < str(val)):
                return False
            if op == "gt" and (cur is None or str(cur) <= str(val)):
                return False
        return True

    def execute(self):
        rows = self.db.rows.setdefault(self.table, [])
        if self.op == "select":
            matched = [r for r in rows if self._matches(r)]
            if self.order_col:
                matched.sort(key=lambda r: str(r.get(self.order_col) or ""))
            if self.limit_n is not None:
                matched = matched[: self.limit_n]
            if self.select_cols is not None:
                data = [{c: r[c] for c in self.select_cols if c in r} for r in matched]
            else:
                data = [dict(r) for r in matched]
            return SimpleNamespace(data=data, count=len(data))
        if self.op == "update":
            updated = []
            for r in rows:
                if self._matches(r):
                    r.update(self.payload)
                    updated.append(dict(r))
            return SimpleNamespace(data=updated, count=len(updated))
        return SimpleNamespace(data=[], count=0)


class _DB:
    def __init__(self, rows=None):
        self.rows = {k: [dict(r) for r in v] for k, v in (rows or {}).items()}

    def table(self, name: str) -> _Query:
        return _Query(self, name)


# ── Gate 1: GET /sessions/{id} ────────────────────────────────────────────────


@pytest.mark.parametrize("sealed", [True, False])
def test_get_session_redacts_all_bands_when_sealed_and_keeps_when_unsealed(monkeypatch, sealed):
    session_row = {
        "id": "sess-1",
        "user_id": "u-1",
        "mode": "test_full",
        "part": 2,
        "topic": "Travel",
        "status": "completed",
        "started_at": "2026-12-10T08:00:00+00:00",
        "sitting_id": "sit-1",
        "overall_band": 7.5,
        "band_fc": 7.0,
        "band_lr": 7.5,
        "band_gra": 7.5,
        "band_p": 8.0,
    }
    db = _DB({
        "sessions": [session_row],
        "questions": [{"id": "q1", "session_id": "sess-1", "order_num": 1, "prompt": "Talk"}],
        "responses": [{
            "id": "r1",
            "session_id": "sess-1",
            "question_id": "q1",
            "transcript": "I went to Hanoi",
            "duration_seconds": 30,
            "persisted_at": "2026-12-10T08:02:00+00:00",
        }],
        "mock_exam_sittings": [{"id": "sit-1", "sealed": sealed}],
    })
    monkeypatch.setattr(sessions_router, "supabase_admin", db)
    monkeypatch.setattr(mock_exam_service, "supabase_admin", db)
    monkeypatch.setattr(sessions_router, "get_supabase_user", AsyncMock(return_value={"id": "u-1"}))
    monkeypatch.setattr(sessions_router, "attach_playback_urls", AsyncMock(return_value=None))
    monkeypatch.setattr(retention_policy, "content_window", lambda *_a: retention_policy.OPEN_WINDOW)

    out = asyncio.run(sessions_router.get_session("sess-1", BackgroundTasks(), authorization="Bearer tok"))
    if sealed:
        assert out["results_sealed"] is True
        assert out["responses"] == []
        for col in ("overall_band", "band_fc", "band_lr", "band_gra", "band_p"):
            assert out[col] is None
    else:
        assert out["results_sealed"] is False
        assert len(out["responses"]) == 1
        assert out["overall_band"] == 7.5
        assert out["band_fc"] == 7.0
        assert out["band_lr"] == 7.5
        assert out["band_gra"] == 7.5
        assert out["band_p"] == 8.0


# ── Gate 2: GET /sessions/{id}/export/pdf ─────────────────────────────────────


@pytest.mark.parametrize("sealed", [True, False])
def test_export_session_pdf_blocks_409_when_sealed_and_allows_when_unsealed(monkeypatch, sealed):
    db = _DB({
        "sessions": [{"id": "sess-1", "user_id": "u-1", "started_at": "2026-12-10T08:00:00+00:00", "sitting_id": "sit-1"}],
        "mock_exam_sittings": [{"id": "sit-1", "sealed": sealed}],
    })
    pdf_calls = []

    async def _fake_pdf(sid):
        pdf_calls.append(sid)
        return b"%PDF-1.4"

    monkeypatch.setattr(export_router, "supabase_admin", db)
    monkeypatch.setattr(mock_exam_service, "supabase_admin", db)
    monkeypatch.setattr(export_router, "get_supabase_user", AsyncMock(return_value={"id": "u-1"}))
    monkeypatch.setattr(export_router, "generate_session_pdf", _fake_pdf)

    if sealed:
        with pytest.raises(HTTPException) as exc:
            asyncio.run(export_router.export_session_pdf("sess-1", authorization="Bearer tok"))
        assert exc.value.status_code == 409
        assert exc.value.detail == "Kết quả thi thử chưa công bố."
        assert pdf_calls == []
    else:
        resp = asyncio.run(export_router.export_session_pdf("sess-1", authorization="Bearer tok"))
        assert resp.media_type == "application/pdf"
        assert pdf_calls == ["sess-1"]


# ── Gate 3: POST /sessions/{id}/pronunciation/full ────────────────────────────


@pytest.mark.parametrize("case", ["primary_sealed", "primary_practice_extra_sealed", "unsealed"])
def test_full_pronunciation_blocks_409_before_azure_if_any_session_sealed(monkeypatch, case):
    if case == "primary_sealed":
        sessions = [{"id": "s-main", "user_id": "u-1", "mode": "test_full", "sitting_id": "sit-sealed"}]
        extra_ids = []
        sittings = [{"id": "sit-sealed", "sealed": True}]
    elif case == "primary_practice_extra_sealed":
        sessions = [
            {"id": "s-main", "user_id": "u-1", "mode": "test_full", "sitting_id": None},
            {"id": "s-extra", "user_id": "u-1", "mode": "test_full", "sitting_id": "sit-sealed"},
        ]
        extra_ids = ["s-extra"]
        sittings = [{"id": "sit-sealed", "sealed": True}]
    else:
        sessions = [{"id": "s-main", "user_id": "u-1", "mode": "test_full", "sitting_id": "sit-open"}]
        extra_ids = []
        sittings = [{"id": "sit-open", "sealed": False}]

    db = _DB({
        "sessions": sessions,
        "mock_exam_sittings": sittings,
        "questions": [{"id": "q1", "part": 1}],
    })
    azure_calls = []

    async def _fake_azure(**kwargs):
        azure_calls.append(kwargs)
        return {
            "pronunciation_score": 80.0,
            "fluency_score": 80.0,
            "accuracy_score": 80.0,
            "completeness_score": 80.0,
            "prosody_score": 80.0,
            "short_summary": ["Ok"],
            "words": [],
            "raw_payload": {},
        }

    monkeypatch.setattr(pron_router, "supabase_admin", db)
    monkeypatch.setattr(mock_exam_service, "supabase_admin", db)
    monkeypatch.setattr(pron_router, "get_supabase_user", AsyncMock(return_value={"id": "u-1"}))
    monkeypatch.setattr(pron_router, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(
        pron_router,
        "_load_full_test_responses",
        lambda _sids: [{"id": "r1", "session_id": "s-main", "question_id": "q1", "audio_storage_path": "p.webm", "duration_seconds": 20}],
    )
    monkeypatch.setattr(pron_router, "_download_audio_bytes", AsyncMock(return_value=(b"webm", "audio/webm")))
    monkeypatch.setattr(pron_router, "extract_audio_segment", lambda *_a: b"wav")
    monkeypatch.setattr(pron_router.azure_pronunciation, "assess_pronunciation", _fake_azure)
    monkeypatch.setattr(pron_router, "_upsert_pronunciation", lambda *_a, **_k: None)
    monkeypatch.setattr(pron_router, "update_session_bands", lambda *_a: None)

    req = pron_router.FullPronRequest(extra_session_ids=extra_ids)
    if case != "unsealed":
        with pytest.raises(HTTPException) as exc:
            asyncio.run(pron_router.assess_full_test_pronunciation("s-main", body=req, authorization="Bearer tok"))
        assert exc.value.status_code == 409
        assert exc.value.detail == "Kết quả thi thử chưa công bố."
        assert azure_calls == []
    else:
        out = asyncio.run(pron_router.assess_full_test_pronunciation("s-main", body=req, authorization="Bearer tok"))
        assert len(azure_calls) == 1
        assert out["samples_assessed"] == 1


# ── Gate 4: student_today.build_new_results ───────────────────────────────────


def test_build_new_results_excludes_mock_sitting_sessions_and_essays():
    now = datetime(2026, 12, 15, 3, 0, tzinfo=timezone.utc)
    recent_iso = (now - timedelta(hours=1)).isoformat()
    db = _DB({
        "users": [{"id": "u-1", "today_seen_at": None, "today_seen_key": ""}],
        "students": [{"id": "st-1", "user_id": "u-1"}],
        "writing_essays": [
            {
                "id": "w-practice",
                "student_id": "st-1",
                "task_type": "task2",
                "status": "delivered",
                "deleted_at": None,
                "sitting_id": None,
                "delivered_at": recent_iso,
            },
            {
                "id": "w-mock",
                "student_id": "st-1",
                "task_type": "task2",
                "status": "delivered",
                "deleted_at": None,
                "sitting_id": "sit-1",
                "delivered_at": recent_iso,
            },
            {   # Mục 876: a flagged hand-in is stored `delivered`, nobody graded it.
                "id": "w-flagged",
                "student_id": "st-1",
                "task_type": "task2",
                "status": "delivered",
                "is_flagged": True,
                "deleted_at": None,
                "sitting_id": None,
                "delivered_at": recent_iso,
            },
        ],
        "sessions": [
            {
                "id": "s-practice",
                "user_id": "u-1",
                "part": 2,
                "status": "completed",
                "overall_band": 7.0,
                "sitting_id": None,
                "completed_at": recent_iso,
            },
            {
                "id": "s-mock",
                "user_id": "u-1",
                "part": 2,
                "status": "completed",
                "overall_band": 7.5,
                "sitting_id": "sit-1",
                "completed_at": recent_iso,
            },
        ],
    })

    out = student_today.build_new_results(db, "u-1", now)
    assert sorted(item["key"] for item in out["new_results"]) == ["speaking:s-practice", "writing:w-practice"]


# ── Gate 5: PATCH /sessions/{id}/complete ─────────────────────────────────────


def _complete_session_setup(monkeypatch, *, status: str, sealed: bool):
    future_iso = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
    bands = {
        "overall_band": 7.5,
        "band_fc": 7.0,
        "band_lr": 7.5,
        "band_gra": 7.5,
        "band_p": 8.0,
    }
    session_row = {
        "id": "sess-1",
        "user_id": "u-1",
        "mode": "test_full",
        "part": 2,
        "topic": "Travel",
        "status": status,
        "started_at": "2026-12-10T08:00:00+00:00",
        "resume_expires_at": future_iso,
        "sitting_id": "sit-1",
        **(bands if status == "completed" else {}),
    }
    db = _DB({
        "sessions": [session_row],
        "mock_exam_sittings": [{"id": "sit-1", "sealed": sealed}],
    })
    monkeypatch.setattr(sessions_router, "supabase_admin", db)
    monkeypatch.setattr(mock_exam_service, "supabase_admin", db)
    monkeypatch.setattr(sessions_router, "get_supabase_user", AsyncMock(return_value={"id": "u-1"}))
    monkeypatch.setattr(sessions_router, "refuse_if_class_session_archived", AsyncMock(return_value=None))
    monkeypatch.setattr(sessions_router, "_record_class_submission", lambda *_a, **_kw: False)
    monkeypatch.setattr(sessions_router, "_compute_session_bands", lambda *_a, **_kw: dict(bands))
    return db, bands


@pytest.mark.parametrize("sealed", [True, False])
def test_complete_session_first_completion_redacts_when_sealed(monkeypatch, sealed):
    db, bands = _complete_session_setup(monkeypatch, status="in_progress", sealed=sealed)
    out = asyncio.run(sessions_router.complete_session("sess-1", authorization="Bearer tok"))
    for col, expected in bands.items():
        assert db.rows["sessions"][0][col] == expected
        if sealed:
            assert out[col] is None
        else:
            assert out[col] == expected
    if sealed:
        assert out["results_sealed"] is True
    else:
        assert not out.get("results_sealed")


@pytest.mark.parametrize("sealed", [True, False])
def test_complete_session_idempotent_retry_redacts_when_sealed(monkeypatch, sealed):
    _db, bands = _complete_session_setup(monkeypatch, status="completed", sealed=sealed)
    out = asyncio.run(sessions_router.complete_session("sess-1", authorization="Bearer tok"))
    for col, expected in bands.items():
        assert out[col] == (None if sealed else expected)
    assert bool(out.get("results_sealed")) is sealed


@pytest.mark.parametrize("sealed", [True, False])
def test_complete_session_concurrent_fallback_redacts_when_sealed(monkeypatch, sealed):
    db, bands = _complete_session_setup(monkeypatch, status="in_progress", sealed=sealed)
    orig_table = db.table

    class _ConcurrentSessionQuery(_Query):
        def execute(self):
            if self.op == "update":
                self.db.rows["sessions"][0].update({"status": "completed", **bands})
                return SimpleNamespace(data=[], count=0)
            return super().execute()

    def _table(name: str):
        if name == "sessions":
            return _ConcurrentSessionQuery(db, name)
        return orig_table(name)

    monkeypatch.setattr(db, "table", _table)
    out = asyncio.run(sessions_router.complete_session("sess-1", authorization="Bearer tok"))
    for col, expected in bands.items():
        assert out[col] == (None if sealed else expected)
    assert bool(out.get("results_sealed")) is sealed


def test_complete_session_fails_closed_when_seal_lookup_raises(monkeypatch):
    db, bands = _complete_session_setup(monkeypatch, status="in_progress", sealed=False)

    def _boom(_ids):
        raise RuntimeError("transient db error")

    monkeypatch.setattr(mock_exam_service, "sealed_sitting_ids", _boom)
    out = asyncio.run(sessions_router.complete_session("sess-1", authorization="Bearer tok"))
    assert out["results_sealed"] is True
    for col, expected in bands.items():
        assert db.rows["sessions"][0][col] == expected
        assert out[col] is None


@pytest.mark.parametrize("sealed", [True, False])
def test_complete_session_strips_internal_diagnostics_only_when_sealed(monkeypatch, sealed):
    db, bands = _complete_session_setup(monkeypatch, status="completed", sealed=sealed)
    db.rows["sessions"][0].update({
        "error_message": "Azure timeout detail",
        "error_code": "AZURE_TIMEOUT",
        "failed_step": "pronunciation",
    })
    out = asyncio.run(sessions_router.complete_session("sess-1", authorization="Bearer tok"))
    if sealed:
        assert out["results_sealed"] is True
        for col in bands:
            assert out[col] is None
        for diag_key in ("error_message", "error_code", "failed_step"):
            assert diag_key not in out
            assert diag_key in db.rows["sessions"][0]
    else:
        assert not out.get("results_sealed")
        assert out["error_message"] == "Azure timeout detail"
        assert out["error_code"] == "AZURE_TIMEOUT"
        assert out["failed_step"] == "pronunciation"
