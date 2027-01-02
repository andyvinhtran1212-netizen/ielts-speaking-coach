"""Mục 840 — `_retake_section_expired` must include `extra_seconds[section]` (Python only)."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from services import mock_exam_modes, mock_exam_service as svc


def _exam() -> dict:
    return {
        "id": "exam-840",
        "mode": "retake",
        "status": "published",
        "skills": ["reading", "listening"],
        "reading_minutes": 60,
        "listening_minutes": 30,
        "writing_minutes": 60,
    }


def _sitting(started_at: datetime, extra_seconds=None, *, include_extra: bool = True) -> dict:
    row = {
        "id": "sit-840",
        "mock_exam_id": "exam-840",
        "assigned_skills": ["reading", "listening"],
        "status": "lrw_in_progress",
        "reading_started_at": started_at.isoformat(),
        "listening_started_at": started_at.isoformat(),
        "reading_submitted_at": None,
        "listening_submitted_at": None,
        "retake_open_until": (started_at + timedelta(hours=5)).isoformat(),
    }
    if include_extra:
        row["extra_seconds"] = extra_seconds
    return row


def test_extra_600s_on_reading_survives_minute_61_and_expires_after_extra_plus_grace(monkeypatch):
    base = datetime(2026, 12, 25, 10, 0, 0, tzinfo=timezone.utc)
    exam = _exam()
    sitting = _sitting(base, extra_seconds={"reading": 600})

    # Minute 61 (3660s) with 60s grace: without extra_seconds this would be expired.
    monkeypatch.setattr(svc, "_now", lambda: base + timedelta(seconds=3660))
    assert svc._retake_section_expired(sitting, exam, "reading", 60) is False

    # Just before 3600 + 600 + 60 = 4260s -> still open.
    monkeypatch.setattr(svc, "_now", lambda: base + timedelta(seconds=4259))
    assert svc._retake_section_expired(sitting, exam, "reading", 60) is False

    # At extra + grace (4260s) -> expired and due for collection.
    monkeypatch.setattr(svc, "_now", lambda: base + timedelta(seconds=4260))
    assert svc._retake_section_expired(sitting, exam, "reading", 60) is True


def test_extra_seconds_on_reading_does_not_extend_listening(monkeypatch):
    base = datetime(2026, 12, 25, 10, 0, 0, tzinfo=timezone.utc)
    exam = _exam()
    sitting = _sitting(base, extra_seconds={"reading": 600})
    listening_limit = svc._section_duration_seconds(exam, "listening") + 60

    monkeypatch.setattr(svc, "_now", lambda: base + timedelta(seconds=listening_limit))
    assert svc._retake_section_expired(sitting, exam, "listening", 60) is True
    assert svc._retake_section_expired(sitting, exam, "reading", 60) is False


def test_missing_or_null_extra_seconds_defaults_to_zero(monkeypatch):
    base = datetime(2026, 12, 25, 10, 0, 0, tzinfo=timezone.utc)
    exam = _exam()
    monkeypatch.setattr(svc, "_now", lambda: base + timedelta(seconds=3660))

    assert mock_exam_modes.extra_section_seconds(_sitting(base, include_extra=False), "reading") == 0
    assert svc._retake_section_expired(_sitting(base, include_extra=False), exam, "reading", 60) is True
    assert svc._retake_section_expired(_sitting(base, extra_seconds=None), exam, "reading", 60) is True
    assert svc._retake_section_expired(_sitting(base, extra_seconds={"reading": -300}), exam, "reading", 60) is True


def test_reap_expired_retake_sittings_selects_extra_seconds_and_skips_extended_reading(monkeypatch):
    base = datetime(2026, 12, 25, 10, 0, 0, tzinfo=timezone.utc)
    exam = _exam()
    sitting = _sitting(base, extra_seconds={"reading": 600})
    sitting["listening_submitted_at"] = base.isoformat()
    seen_selects: list[str] = []
    collected: list[tuple[str, str]] = []

    class _Query:
        def __init__(self, table: str):
            self.table = table

        def select(self, cols: str):
            if self.table == "mock_exam_sittings":
                seen_selects.append(cols)
            return self

        def in_(self, *_a, **_k):
            return self

        def eq(self, *_a, **_k):
            return self

        def order(self, *_a, **_k):
            return self

        def limit(self, *_a, **_k):
            return self

        def range(self, start: int, _end: int):
            self._start = start
            return self

        def execute(self):
            if getattr(self, "_start", 0) > 0:
                return SimpleNamespace(data=[])
            if self.table == "mock_exams":
                return SimpleNamespace(data=[exam])
            if self.table == "mock_exam_sittings":
                return SimpleNamespace(data=[dict(sitting)])
            return SimpleNamespace(data=[])

    monkeypatch.setattr(svc, "supabase_admin", SimpleNamespace(table=lambda t: _Query(t)))
    monkeypatch.setattr(svc, "audiences_learner_enabled", lambda: False)
    monkeypatch.setattr(svc, "_unlinked_active_attempts_by_sitting", lambda *_a, **_k: {})
    monkeypatch.setattr(
        svc,
        "_collect_section_for_sitting",
        lambda s, sec, _e, **_k: collected.append((s["id"], sec)) or True,
    )
    monkeypatch.setattr(svc, "get_sitting", lambda _sid: dict(sitting))
    monkeypatch.setattr(svc, "reconcile_stalled_sittings", lambda: None)

    # At minute 61, reading has +600s extra so reaper MUST NOT collect it.
    monkeypatch.setattr(svc, "_now", lambda: base + timedelta(seconds=3660))
    svc.reap_expired_retake_sittings(grace_seconds=60)
    assert any(cols == "*" or "extra_seconds" in cols for cols in seen_selects)
    assert collected == []

    # At 3600 + 600 + 60 = 4260s, reaper MUST collect reading.
    monkeypatch.setattr(svc, "_now", lambda: base + timedelta(seconds=4260))
    svc.reap_expired_retake_sittings(grace_seconds=60)
    assert collected == [("sit-840", "reading")]
