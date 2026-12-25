"""Mục 1006 · D-1290: 3 known-bug reproduction tests on staging @ 9cbf5a980.

These tests assert the CORRECT learner-preserving behavior, so they are
EXPECTED TO FAIL (RED) on unpatched `staging @ 9cbf5a980` — proving the
1006 harness catches `743`, `787`, and `1009` directly via real admin handlers.
Do NOT skip or xfail these tests, and do NOT merge this red branch to staging.
"""

from __future__ import annotations

import json

import pytest

import routers.admin as admin
import routers.admin.sessions as admin_sessions
import routers.sessions as learner_sessions


class _Res:
    def __init__(self, data):
        self.data = data
        self.count = len(data)


class _Query:
    def __init__(self, db: "_FakeDB", table: str):
        self._db = db
        self._table = table
        self._filters = []
        self._payload = None
        self._action = "select"
        self._limit = None
        self._negate = False

    def select(self, *_a, **_k):
        return self

    def update(self, payload):
        self._action = "update"
        self._payload = payload
        return self

    def insert(self, payload):
        self._action = "insert"
        self._payload = payload
        return self

    def upsert(self, payload, **_k):
        self._action = "upsert"
        self._payload = payload
        return self

    def _add(self, pred):
        if self._negate:
            self._filters.append(lambda r, p=pred: not p(r))
            self._negate = False
        else:
            self._filters.append(pred)
        return self

    @property
    def not_(self):
        self._negate = True
        return self

    def eq(self, k, v):
        return self._add(lambda r: r.get(k) == v)

    def neq(self, k, v):
        return self._add(lambda r: r.get(k) != v)

    def in_(self, k, vs):
        vals = set(vs)
        return self._add(lambda r: r.get(k) in vals)

    def is_(self, k, v):
        if v == "null":
            return self._add(lambda r: r.get(k) is None)
        return self._add(lambda r: r.get(k) is v)

    def gt(self, *_a, **_k):
        return self

    gte = lt = lte = order = range = gt

    def limit(self, n):
        self._limit = n
        return self

    def execute(self):
        table = self._db.setdefault(self._table, [])
        if self._action == "insert":
            rows = self._payload if isinstance(self._payload, list) else [self._payload]
            table.extend(dict(r) for r in rows)
            return _Res([dict(r) for r in rows])
        matched = [r for r in table if all(f(r) for f in self._filters)]
        if self._action == "update":
            for r in matched:
                r.update(self._payload)
        sliced = [dict(r) for r in matched]
        if self._limit is not None:
            sliced = sliced[: self._limit]
        return _Res(sliced)


class _FakeDB(dict):
    def table(self, name: str) -> _Query:
        return _Query(self, name)


def _fb(band: float) -> str:
    return json.dumps({"band_fc": band, "band_lr": band, "band_gra": band, "band_p": None})


def _patch_deps(monkeypatch, db: _FakeDB):
    async def _admin(*_a, **_k):
        return {"id": "admin-1", "email": "admin@example.test", "role": "admin"}

    for mod in (admin, admin_sessions, learner_sessions):
        if hasattr(mod, "supabase_admin"):
            monkeypatch.setattr(mod, "supabase_admin", db)
        if hasattr(mod, "require_admin"):
            monkeypatch.setattr(mod, "require_admin", _admin)


@pytest.mark.asyncio
async def test_bug_743_rebuild_summary_must_preserve_completed_at_for_class_ledger(monkeypatch):
    """743: rebuilding an analysis_failed session must record completed_at (not leave None)."""
    db = _FakeDB(
        sessions=[
            {
                "id": "s743",
                "user_id": "u1",
                "part": 1,
                "mode": "test_part",
                "status": "analysis_failed",
                "topic": "t",
                "started_at": "2026-12-20T01:00:00+00:00",
                "completed_at": None,
                "overall_band": None,
                "regrade_count": 0,
                "class_assignment_item_id": "item-1",
                "resume_expires_at": "2026-12-20T02:00:00+00:00",
            }
        ],
        questions=[{"id": "q1", "session_id": "s743", "question_text": "Q1"}],
        responses=[
            {
                "id": "r1",
                "session_id": "s743",
                "question_id": "q1",
                "transcript": "one two three four",
                "persisted_at": "2026-12-20T01:10:00+00:00",
                "grading_status": "completed",
                "overall_band": 6.0,
                "feedback": _fb(6.0),
                "regrade_count": 0,
            }
        ],
    )
    _patch_deps(monkeypatch, db)

    await admin_sessions.admin_rebuild_summary("s743", p2_id=None, p3_id=None, authorization="Bearer x")
    sess = db["sessions"][0]
    assert sess["status"] == "completed"
    assert sess["completed_at"] == "2026-12-20T01:10:00+00:00", (
        f"Bug 743 reproduced: status={sess['status']} but completed_at={sess['completed_at']!r}"
    )


@pytest.mark.asyncio
async def test_bug_787_rebuild_summary_must_refuse_purged_session_with_409(monkeypatch):
    """787: rebuilding a session with content_purged_at set must return 409 and keep old band."""
    db = _FakeDB(
        sessions=[
            {
                "id": "s787",
                "user_id": "u1",
                "part": 1,
                "mode": "test_part",
                "status": "completed",
                "topic": "t",
                "started_at": "2026-10-01T01:00:00+00:00",
                "completed_at": "2026-10-01T01:10:00+00:00",
                "content_purged_at": "2026-12-01T00:00:00+00:00",
                "overall_band": 6.5,
                "regrade_count": 0,
            }
        ],
        questions=[{"id": "q1", "session_id": "s787", "question_text": "Q1"}],
        responses=[
            {
                "id": "r1",
                "session_id": "s787",
                "question_id": "q1",
                "transcript": "",
                "grading_status": "failed",
                "overall_band": None,
                "feedback": None,
                "regrade_count": 0,
            }
        ],
    )
    _patch_deps(monkeypatch, db)

    with pytest.raises(admin_sessions.HTTPException) as exc:
        await admin_sessions.admin_rebuild_summary("s787", p2_id=None, p3_id=None, authorization="Bearer x")
    assert exc.value.status_code == 409
    assert db["sessions"][0]["overall_band"] == 6.5


@pytest.mark.asyncio
async def test_bug_1009_rebuild_summary_must_keep_completed_when_one_response_failed(monkeypatch):
    """1009: completed 3-q session with 2 graded (6.0) + 1 failed must stay completed."""
    db = _FakeDB(
        sessions=[
            {
                "id": "s1009",
                "user_id": "u1",
                "part": 1,
                "mode": "test_part",
                "status": "completed",
                "topic": "t",
                "started_at": "2026-12-20T01:00:00+00:00",
                "completed_at": "2026-12-20T01:15:00+00:00",
                "overall_band": 6.0,
                "regrade_count": 0,
                "resume_expires_at": "2099-01-01T00:00:00+00:00",
            }
        ],
        questions=[{"id": f"q{i}", "session_id": "s1009", "question_text": "Q"} for i in (1, 2, 3)],
        responses=[
            {
                "id": f"r{i}",
                "session_id": "s1009",
                "question_id": f"q{i}",
                "transcript": "one two three four" if i < 3 else "",
                "audio_storage_path": None,
                "grading_status": "completed" if i < 3 else "failed",
                "overall_band": 6.0 if i < 3 else None,
                "feedback": _fb(6.0) if i < 3 else None,
                "regrade_count": 0,
            }
            for i in (1, 2, 3)
        ],
    )
    _patch_deps(monkeypatch, db)

    await admin_sessions.admin_rebuild_summary("s1009", p2_id=None, p3_id=None, authorization="Bearer x")
    sess = db["sessions"][0]
    assert sess["status"] == "completed", (
        f"Bug 1009 reproduced: completed session downgraded to {sess['status']!r}"
    )
