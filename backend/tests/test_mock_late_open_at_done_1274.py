"""Mục 1274 (D-1670, MOCK-LATE-OPEN-AT-DONE-1): void late sequential sitting at done.

TESTPOLICY-0057 compliant: behavioral tests over real mock_exam_service + FakeSupabase.
"""
from __future__ import annotations

import logging
from datetime import datetime, timezone
from uuid import uuid4

import pytest

from services import mock_exam_service as svc
from tests.test_mock_exam_workflow import FakeSupabase, _seed_exam

NOW = datetime.now(timezone.utc).isoformat()
ENDED_MSG = "Kỳ thi đã kết thúc — không còn phần nào để làm."


@pytest.fixture
def fake_db(monkeypatch):
    fake = FakeSupabase()
    monkeypatch.setattr(svc, "supabase_admin", fake)
    return fake


def _seq_exam(fake_db, *, code="MOCK-1274", active_section="writing", collected_section=None, speaking=False):
    exam = _seed_exam(fake_db, speaking=speaking)
    updates = {"code": code, "exam_mode": "sequential", "active_section": active_section, "is_open": True}
    if collected_section is not None:
        updates["collected_section"] = collected_section
    fake_db.table("mock_exams").update(updates).eq("id", exam["id"]).execute()
    return fake_db.table("mock_exams").select("*").eq("id", exam["id"]).execute().data[0]


def test_read_exam_then_collect_and_done_before_insert_voids_and_frees_seat(fake_db, monkeypatch, caplog):
    exam = _seq_exam(fake_db, active_section="writing", collected_section="reading")
    u = str(uuid4())
    # Wrap insert so the exam finishes (active_section='done') right before the sitting lands.
    orig_table = fake_db.table

    class _InsertHook:
        def __init__(self, real):
            self._real = real

        def insert(self, payload):
            fake_db.table("mock_exams").update({
                "active_section": "done", "collected_section": "writing",
            }).eq("id", exam["id"]).execute()
            return self._real.insert(payload)

        def __getattr__(self, name):
            return getattr(self._real, name)

    def hooked(name):
        t = orig_table(name)
        if name == "mock_exam_sittings":
            return _InsertHook(t)
        return t

    monkeypatch.setattr(fake_db, "table", hooked)

    with caplog.at_level(logging.INFO):
        with pytest.raises(svc.WindowClosedError, match=ENDED_MSG):
            svc.create_sitting(u, "MOCK-1274")

    sits = fake_db.rows("mock_exam_sittings")
    assert len(sits) == 1
    assert sits[0]["status"] == "void"
    assert sits[0]["integrity"]["voided_by"] == "system"
    assert any("retired" in r.getMessage() for r in caplog.records)

    # Restore table and verify learner can open a different exam immediately.
    monkeypatch.setattr(fake_db, "table", orig_table)
    _seq_exam(fake_db, code="MOCK-NEXT", active_section="listening")
    other = svc.create_sitting(u, "MOCK-NEXT")
    assert other["created"] is True
    assert other["status"] == "registered"


def test_late_sitting_with_writing_draft_is_not_voided(fake_db):
    exam = _seq_exam(fake_db, active_section="done")
    sit = {
        "id": str(uuid4()), "mock_exam_id": exam["id"], "user_id": str(uuid4()),
        "status": "registered", "sealed": True,
        "listening_submitted_at": NOW, "reading_submitted_at": NOW,
        "writing_submitted_at": None,
        "writing_submission": {"task1": "Some saved draft text"},
    }
    fake_db.seed("mock_exam_sittings", sit)
    assert svc._is_abandoned(sit, exam) is False
    assert svc._retire_abandoned_sitting(sit, exam) is False
    assert svc.get_sitting(sit["id"])["status"] == "registered"


def test_sitting_with_all_sections_stamped_is_not_voided(fake_db):
    exam = _seq_exam(fake_db, active_section="done")
    sit = {
        "id": str(uuid4()), "mock_exam_id": exam["id"], "user_id": str(uuid4()),
        "status": "registered", "sealed": True,
        "listening_submitted_at": NOW, "reading_submitted_at": NOW,
        "writing_submitted_at": NOW,
    }
    fake_db.seed("mock_exam_sittings", sit)
    assert svc._is_abandoned(sit, exam) is False
    assert svc._retire_abandoned_sitting(sit, exam) is False
    assert svc.get_sitting(sit["id"])["status"] == "registered"


def test_retire_zero_rows_rereads_without_claiming_void(fake_db, monkeypatch, caplog):
    exam = _seq_exam(fake_db, active_section="done")
    u = str(uuid4())
    sit = {
        "id": str(uuid4()), "mock_exam_id": exam["id"], "user_id": u,
        "status": "registered", "sealed": True,
        "listening_submitted_at": NOW, "reading_submitted_at": NOW,
        "writing_submitted_at": None,
    }
    fake_db.seed("mock_exam_sittings", sit)

    # Simulate invigilator stamping writing right before CAS update runs.
    orig_get = svc.get_sitting

    def fake_retire(_s, _e):
        fake_db.table("mock_exam_sittings").update({"writing_submitted_at": NOW}).eq("id", sit["id"]).execute()
        return False

    monkeypatch.setattr(svc, "_retire_abandoned_sitting", fake_retire)
    with caplog.at_level(logging.INFO):
        out = svc.create_sitting(u, "MOCK-1274")
    assert out["created"] is False
    assert out["status"] == "registered"
    assert not any("retired" in r.getMessage() for r in caplog.records)
    assert orig_get(sit["id"])["writing_submitted_at"] == NOW


def test_failed_void_heals_on_next_open_or_sweep(fake_db, monkeypatch):
    exam = _seq_exam(fake_db, active_section="done")
    u = str(uuid4())
    sit = {
        "id": str(uuid4()), "mock_exam_id": exam["id"], "user_id": u,
        "status": "registered", "sealed": True,
        "listening_submitted_at": NOW, "reading_submitted_at": NOW,
        "writing_submitted_at": None,
    }
    fake_db.seed("mock_exam_sittings", sit)

    # First attempt: DB write raises -> _retire_abandoned_sitting returns False, row stays registered.
    orig_table = fake_db.table

    class _BoomUpdate:
        def __init__(self, real):
            self._real = real

        def update(self, payload):
            q = self._real.update(payload)
            orig_exec = q.execute

            def boom_exec():
                raise RuntimeError("transient db error")

            q.execute = boom_exec
            return q

        def __getattr__(self, name):
            return getattr(self._real, name)

    monkeypatch.setattr(fake_db, "table", lambda name: _BoomUpdate(orig_table(name)) if name == "mock_exam_sittings" else orig_table(name))
    assert svc._retire_abandoned_sitting(sit, exam) is False
    assert svc.get_sitting(sit["id"])["status"] == "registered"

    # Next open (resume branch) heals it and raises WindowClosedError.
    monkeypatch.setattr(fake_db, "table", orig_table)
    with pytest.raises(svc.WindowClosedError, match=ENDED_MSG):
        svc.create_sitting(u, "MOCK-1274")
    assert svc.get_sitting(sit["id"])["status"] == "void"


def test_exam_stopped_at_collected_is_not_voided(fake_db):
    exam = _seq_exam(fake_db, active_section="writing", collected_section="writing")
    sit = {
        "id": str(uuid4()), "mock_exam_id": exam["id"], "user_id": str(uuid4()),
        "status": "registered", "sealed": True,
        "listening_submitted_at": NOW, "reading_submitted_at": NOW,
        "writing_submitted_at": None,
    }
    fake_db.seed("mock_exam_sittings", sit)
    assert svc._is_abandoned(sit, exam) is False


def test_retake_exam_is_not_voided(fake_db):
    exam = _seq_exam(fake_db, active_section="done")
    fake_db.table("mock_exams").update({"exam_mode": "retake"}).eq("id", exam["id"]).execute()
    exam = fake_db.table("mock_exams").select("*").eq("id", exam["id"]).execute().data[0]
    sit = {
        "id": str(uuid4()), "mock_exam_id": exam["id"], "user_id": str(uuid4()),
        "status": "registered", "sealed": True,
        "listening_submitted_at": NOW, "reading_submitted_at": NOW,
        "writing_submitted_at": None,
    }
    fake_db.seed("mock_exam_sittings", sit)
    assert svc._is_abandoned(sit, exam) is False


def test_exam_requiring_speaking_is_not_voided(fake_db):
    exam = _seq_exam(fake_db, active_section="done", speaking=True)
    sit = {
        "id": str(uuid4()), "mock_exam_id": exam["id"], "user_id": str(uuid4()),
        "status": "registered", "sealed": True,
        "listening_submitted_at": NOW, "reading_submitted_at": NOW,
        "writing_submitted_at": None,
    }
    fake_db.seed("mock_exam_sittings", sit)
    assert svc._is_abandoned(sit, exam) is False


def _write_just_before_the_void(fake_db, monkeypatch, sitting_id, change):
    """Another writer lands between the "no work" check and the void statement."""
    real_table = fake_db.table

    class _Racing:
        def __init__(self, real):
            self._real = real

        def update(self, payload):
            query = self._real.update(payload)
            if payload.get("status") == "void":
                run = query.execute

                def execute():
                    real_table("mock_exam_sittings").update(change).eq("id", sitting_id).execute()
                    return run()

                query.execute = execute
            return query

        def __getattr__(self, name):
            return getattr(self._real, name)

    monkeypatch.setattr(
        fake_db, "table",
        lambda name: _Racing(real_table(name)) if name == "mock_exam_sittings" else real_table(name),
    )


@pytest.mark.parametrize("change", [
    {"writing_submitted_at": NOW},
    {"writing_submission": {"task1": "Saved while the void was on its way"}},
    {"reading_attempt_id": "11111111-1111-4111-8111-111111111111"},
    {"essay_task2_id": "11111111-1111-4111-8111-111111111111"},
], ids=lambda change: next(iter(change)))
def test_void_statement_itself_spares_a_paper_written_after_the_check(fake_db, monkeypatch, change):
    exam = _seq_exam(fake_db, active_section="done")
    sit = {
        "id": str(uuid4()), "mock_exam_id": exam["id"], "user_id": str(uuid4()),
        "status": "registered", "sealed": True,
        "listening_submitted_at": NOW, "reading_submitted_at": NOW,
        "writing_submitted_at": None,
    }
    fake_db.seed("mock_exam_sittings", sit)
    _write_just_before_the_void(fake_db, monkeypatch, sit["id"], change)

    assert svc.retire_abandoned_sittings()["retired"] == 0
    row = svc.get_sitting(sit["id"])
    assert row["status"] == "registered"
    assert "void_reason" not in (row.get("integrity") or {})


@pytest.mark.parametrize("change", [None, {"writing_submitted_at": NOW}], ids=["void_fails", "stamped_meanwhile"])
def test_after_insert_a_void_that_does_not_land_is_answered_from_the_reread_row(fake_db, monkeypatch, change):
    """Same door as an exam read as finished; a paper collected meanwhile is returned as it now is."""
    exam = _seq_exam(fake_db, active_section="writing")
    real_table = fake_db.table

    class _FinishBeforeInsert:
        def __init__(self, real):
            self._real = real

        def insert(self, payload):
            real_table("mock_exams").update(
                {"active_section": "done", "collected_section": None, "is_open": False},
            ).eq("id", exam["id"]).execute()
            return self._real.insert(payload)

        def __getattr__(self, name):
            return getattr(self._real, name)

    monkeypatch.setattr(
        fake_db, "table",
        lambda name: _FinishBeforeInsert(real_table(name)) if name == "mock_exam_sittings" else real_table(name),
    )

    def void_does_not_land(sitting, _exam):
        if change:
            real_table("mock_exam_sittings").update(change).eq("id", sitting["id"]).execute()
        return False

    monkeypatch.setattr(svc, "_retire_abandoned_sitting", void_does_not_land)
    if change is None:
        with pytest.raises(svc.WindowClosedError, match=ENDED_MSG):
            svc.create_sitting(str(uuid4()), "MOCK-1274")
    else:
        out = svc.create_sitting(str(uuid4()), "MOCK-1274")
        assert out["writing_submitted_at"] == NOW
