"""Mục 1239 (D-1628) — MOCK-WRITING-SAVE-VERSION-1.

Tests optimistic concurrency control on `POST /api/mock-exams/sittings/{id}/writing`
and `POST /api/mock-exams/sittings/{id}/sections/writing/submit` via optional
`base_saved_at` (`writing_submission->task1->>submitted_at`, or NULL when explicit null).
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import threading
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest

from tests.test_mock_exam_workflow import FakeSupabase, _reach_writing, _seed_exam


_AUTH = {"Authorization": "Bearer faketoken"}


def _client() -> TestClient:
    from main import app
    return TestClient(app)


@pytest.fixture
def env(monkeypatch):
    from services import mock_exam_service as svc
    from services import mock_review_workflow as wf

    db = FakeSupabase()
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(wf, "supabase_admin", db)
    return db, svc


def _clock_seq(monkeypatch, svc, *iso_values: str):
    it = iter(iso_values)
    monkeypatch.setattr(svc, "_now_iso", lambda: next(it))


def _make_writing_ready(db, svc, *, speaking=False):
    exam = _seed_exam(db, speaking=speaking)
    u = str(uuid4())
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _reach_writing(svc, db, exam, s["id"], u)
    # Expire the writing section clock so final submit passes the early-submit guard.
    started = (datetime.now(timezone.utc) - timedelta(minutes=65)).isoformat()
    row = next(r for r in db.tables["mock_exams"] if str(r["id"]) == str(exam["id"]))
    row["writing_started_at"] = started
    return exam, s, u


def test_matching_base_saved_at_writes_and_returns_new_timestamp(env, monkeypatch):
    db, svc = env
    _, s, u = _make_writing_ready(db, svc)
    t1 = "2026-12-27T16:00:00.111111+00:00"
    t2 = "2026-12-27T16:00:15.222222+00:00"
    t3 = "2026-12-27T16:00:30.333333+00:00"
    _clock_seq(monkeypatch, svc, t1, t2, t3)

    first = svc.submit_writing(s["id"], u, "draft 1", "essay 1", base_saved_at=None)
    assert first["writing_submission"]["task1"]["submitted_at"] == t1

    second = svc.submit_writing(s["id"], u, "draft 2", "essay 2", base_saved_at=t1)
    ws = second["writing_submission"]
    assert ws["task1"]["text"] == "draft 2"
    assert ws["task2"]["text"] == "essay 2"
    assert ws["task1"]["submitted_at"] == t2
    assert ws["task2"]["submitted_at"] == t2


def test_stale_base_saved_at_returns_409_with_saved_draft_and_keeps_db_unchanged(env, monkeypatch):
    db, svc = env
    _, s, u = _make_writing_ready(db, svc)
    t1 = "2026-12-27T16:00:00.111111+00:00"
    t2 = "2026-12-27T16:00:15.222222+00:00"
    t3 = "2026-12-27T16:00:30.333333+00:00"
    _clock_seq(monkeypatch, svc, t1, t2, t3)

    svc.submit_writing(s["id"], u, "device A initial", "t2 A", base_saved_at=None)
    svc.submit_writing(s["id"], u, "device B newer 371 chars", "t2 B newer", base_saved_at=t1)

    with patch("routers.mock_exams.get_supabase_user", new=AsyncMock(return_value={"id": u})):
        resp = _client().post(
            f"/api/mock-exams/sittings/{s['id']}/writing",
            json={"task1_text": "device A stale 205", "task2_text": "t2 A stale", "base_saved_at": t1},
            headers=_AUTH,
        )

    assert resp.status_code == 409, resp.text
    detail = resp.json()["detail"]
    assert detail["code"] == "writing_draft_moved"
    assert detail["saved_at"] == t2
    assert detail["writing_submission"]["task1"]["text"] == "device B newer 371 chars"
    assert detail["writing_submission"]["task2"]["text"] == "t2 B newer"
    assert detail["writing_submission"]["task1"]["submitted_at"] == t2

    stored = svc.get_sitting(s["id"])
    assert stored["writing_submission"]["task1"]["text"] == "device B newer 371 chars"
    assert stored["writing_submission"]["task2"]["text"] == "t2 B newer"
    assert stored["writing_submission"]["task1"]["submitted_at"] == t2


def test_explicit_null_succeeds_when_empty_and_409_when_already_saved(env, monkeypatch):
    db, svc = env
    _, s, u = _make_writing_ready(db, svc)
    t1 = "2026-12-27T16:00:00.111111+00:00"
    t2 = "2026-12-27T16:00:15.222222+00:00"
    _clock_seq(monkeypatch, svc, t1, t2)

    with patch("routers.mock_exams.get_supabase_user", new=AsyncMock(return_value={"id": u})):
        r1 = _client().post(
            f"/api/mock-exams/sittings/{s['id']}/writing",
            json={"task1_text": "first saved", "task2_text": "second saved", "base_saved_at": None},
            headers=_AUTH,
        )
        assert r1.status_code == 200, r1.text
        assert r1.json()["writing_submission"]["task1"]["submitted_at"] == t1

        r2 = _client().post(
            f"/api/mock-exams/sittings/{s['id']}/writing",
            json={"task1_text": "other device blind first", "task2_text": "", "base_saved_at": None},
            headers=_AUTH,
        )

    assert r2.status_code == 409, r2.text
    detail = r2.json()["detail"]
    assert detail["code"] == "writing_draft_moved"
    assert detail["saved_at"] == t1
    assert detail["writing_submission"]["task1"]["text"] == "first saved"
    assert detail["writing_submission"]["task2"]["text"] == "second saved"
    assert svc.get_sitting(s["id"])["writing_submission"]["task1"]["text"] == "first saved"


def test_omitted_base_saved_at_preserves_legacy_behavior(env, monkeypatch):
    db, svc = env
    _, s, u = _make_writing_ready(db, svc)
    t1 = "2026-12-27T16:00:00.111111+00:00"
    t2 = "2026-12-27T16:00:15.222222+00:00"
    t3 = "2026-12-27T16:00:30.333333+00:00"
    _clock_seq(monkeypatch, svc, t1, t2, t3)

    with patch("routers.mock_exams.get_supabase_user", new=AsyncMock(return_value={"id": u})):
        r1 = _client().post(
            f"/api/mock-exams/sittings/{s['id']}/writing",
            json={"task1_text": "older", "task2_text": ""},
            headers=_AUTH,
        )
        r2 = _client().post(
            f"/api/mock-exams/sittings/{s['id']}/writing",
            json={"task1_text": "overwrite without field", "task2_text": "t2"},
            headers=_AUTH,
        )

    assert r1.status_code == 200
    assert r2.status_code == 200
    assert r2.json()["writing_submission"]["task1"]["text"] == "overwrite without field"
    assert r2.json()["writing_submission"]["task1"]["submitted_at"] == t2


def test_router_distinguishes_omitted_from_explicit_null():
    with patch("routers.mock_exams.get_supabase_user", new=AsyncMock(return_value={"id": "u1"})), \
         patch("routers.mock_exams.svc.submit_writing", return_value={"id": "s1"}) as mock_write:
        r_omit = _client().post(
            "/api/mock-exams/sittings/s1/writing",
            json={"task1_text": "a", "task2_text": "b"},
            headers=_AUTH,
        )
        assert r_omit.status_code == 200
        assert "base_saved_at" not in mock_write.call_args.kwargs

        mock_write.reset_mock()
        r_null = _client().post(
            "/api/mock-exams/sittings/s1/writing",
            json={"task1_text": "a", "task2_text": "b", "base_saved_at": None},
            headers=_AUTH,
        )
        assert r_null.status_code == 200
        assert mock_write.call_args.kwargs == {"base_saved_at": None}


@pytest.mark.parametrize("base_mode", ["match", "stale", "null"])
def test_collected_section_always_returns_legacy_error_before_version_check(env, monkeypatch, base_mode):
    db, svc = env
    exam, s, u = _make_writing_ready(db, svc)
    t1 = "2026-12-27T16:00:00.111111+00:00"
    _clock_seq(monkeypatch, svc, t1)

    svc.submit_writing(s["id"], u, "saved text", "saved t2", base_saved_at=None)
    # Mark section collected (drafts rejected by collected_section guard).
    row = next(r for r in db.tables["mock_exams"] if str(r["id"]) == str(exam["id"]))
    row["collected_section"] = "writing"

    base_val = t1 if base_mode == "match" else ("2026-12-27T15:00:00.000000+00:00" if base_mode == "stale" else None)
    with patch("routers.mock_exams.get_supabase_user", new=AsyncMock(return_value={"id": u})):
        resp = _client().post(
            f"/api/mock-exams/sittings/{s['id']}/writing",
            json={"task1_text": "late draft", "task2_text": "", "base_saved_at": base_val},
            headers=_AUTH,
        )
    assert resp.status_code == 409
    assert isinstance(resp.json()["detail"], str)
    assert "đã được thu bài" in resp.json()["detail"]

    # After writing_submitted_at is stamped, even finalize/submit with stale base returns legacy error.
    svc._force_collect_section(exam["id"], "writing")
    with pytest.raises(svc.SittingConflictError) as exc_info:
        svc.submit_writing(s["id"], u, "too late", "", base_saved_at=base_val)
    assert not isinstance(exc_info.value, svc.WritingDraftMovedError)


def test_race_collected_between_read_and_update_returns_legacy_error_first(env, monkeypatch):
    """If the sitting is collected right before UPDATE runs (0 rows), re-read must
    report the collected error instead of writing_draft_moved."""
    db, svc = env
    _, s, u = _make_writing_ready(db, svc)
    t1 = "2026-12-27T16:00:00.111111+00:00"
    t2 = "2026-12-27T16:00:15.222222+00:00"
    _clock_seq(monkeypatch, svc, t1, t2)
    svc.submit_writing(s["id"], u, "saved", "t2", base_saved_at=None)

    orig_table = db.table

    def racing_table(name):
        q = orig_table(name)
        if name == "mock_exam_sittings":
            orig_exec = q.execute

            def exec_with_collect():
                if q.op == "update":
                    sit_row = next(r for r in db.tables["mock_exam_sittings"] if str(r["id"]) == str(s["id"]))
                    sit_row["writing_submitted_at"] = "2026-12-27T16:00:30+00:00"
                    sit_row["status"] = "lrw_submitted"
                return orig_exec()

            q.execute = exec_with_collect
        return q

    monkeypatch.setattr(db, "table", racing_table)

    with pytest.raises(svc.SittingConflictError) as exc_info:
        svc.submit_writing(s["id"], u, "stale race", "", base_saved_at="2026-12-27T15:00:00+00:00")
    assert not isinstance(exc_info.value, svc.WritingDraftMovedError)
    assert "vừa được thu" in str(exc_info.value)


def test_final_submit_rejected_409_does_not_stamp_or_enqueue_grading(env, monkeypatch):
    db, svc = env
    _, s, u = _make_writing_ready(db, svc)
    t1 = "2026-12-27T16:00:00.111111+00:00"
    t2 = "2026-12-27T16:00:15.222222+00:00"
    t3 = "2026-12-27T16:00:30.333333+00:00"
    _clock_seq(monkeypatch, svc, t1, t2, t3)

    svc.submit_writing(s["id"], u, "v1", "", base_saved_at=None)
    svc.submit_writing(s["id"], u, "v2 newer essay", "t2 newer", base_saved_at=t1)

    bg = MagicMock(__name__="_bg_grade_essay")
    with patch("routers.mock_exams.get_supabase_user", new=AsyncMock(return_value={"id": u})), \
         patch("services.mock_exam_service._promote_writing_essays") as mock_promote, \
         patch("routers.mock_exams.svc.claim_mock_writing_grading") as mock_claim, \
         patch("routers.mock_exams.essay_service._bg_grade_essay", new=bg):
        resp = _client().post(
            f"/api/mock-exams/sittings/{s['id']}/sections/writing/submit",
            json={"task1_text": "stale final", "task2_text": "stale t2", "base_saved_at": t1},
            headers=_AUTH,
        )

    assert resp.status_code == 409, resp.text
    detail = resp.json()["detail"]
    assert detail["code"] == "writing_draft_moved"
    assert detail["saved_at"] == t2
    assert detail["writing_submission"]["task1"]["text"] == "v2 newer essay"
    assert detail["writing_submission"]["task2"]["text"] == "t2 newer"

    after = svc.get_sitting(s["id"])
    assert after.get("writing_submitted_at") is None
    assert after["writing_submission"]["task1"]["text"] == "v2 newer essay"
    mock_promote.assert_not_called()
    mock_claim.assert_not_called()
    assert bg.call_count == 0


def test_update_filter_is_in_db_query_not_read_then_compare(env, monkeypatch):
    """Verify the JSON path / NULL predicate is attached directly to the UPDATE query."""
    db, svc = env
    _, s, u = _make_writing_ready(db, svc)
    t1 = "2026-12-27T16:00:00.123456+00:00"
    t2 = "2026-12-27T16:00:20.654321+00:00"
    _clock_seq(monkeypatch, svc, t1, t2)

    recorded = []
    orig_table = db.table

    def spy_table(name):
        q = orig_table(name)
        if name == "mock_exam_sittings":
            orig_exec = q.execute

            def spy_exec():
                if q.op == "update":
                    recorded.append(list(q.filters))
                return orig_exec()

            q.execute = spy_exec
        return q

    monkeypatch.setattr(db, "table", spy_table)

    svc.submit_writing(s["id"], u, "first", "", base_saved_at=None)
    svc.submit_writing(s["id"], u, "second", "", base_saved_at=t1)

    assert len(recorded) == 2
    assert ("writing_submission", "is_", "null", False) in recorded[0]
    assert ("writing_submission->task1->>submitted_at", "eq", t1, False) in recorded[1]


def test_concurrent_saves_with_same_base_saved_at_only_one_wins(env, monkeypatch):
    db, svc = env
    _, s, u = _make_writing_ready(db, svc)
    t0 = "2026-12-27T16:00:00.100000+00:00"
    monkeypatch.setattr(svc, "_now_iso", lambda: t0)
    svc.submit_writing(s["id"], u, "seed", "", base_saved_at=None)

    lock = threading.Lock()
    counter = [0]

    def next_ts():
        with lock:
            counter[0] += 1
            return f"2026-12-27T16:00:{counter[0]:02d}.000000+00:00"

    monkeypatch.setattr(svc, "_now_iso", next_ts)
    barrier = threading.Barrier(2)

    def worker(label: str):
        barrier.wait()
        try:
            res = svc.submit_writing(s["id"], u, label, "", base_saved_at=t0)
            return ("ok", res["writing_submission"]["task1"]["text"])
        except svc.WritingDraftMovedError as exc:
            return ("moved", exc.to_detail()["writing_submission"]["task1"]["text"])

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(worker, ["device-A", "device-B"]))

    outcomes = dict(results)
    assert set(outcomes.keys()) == {"ok", "moved"}
    # The loser must receive the winner's saved text.
    assert outcomes["moved"] == outcomes["ok"]
