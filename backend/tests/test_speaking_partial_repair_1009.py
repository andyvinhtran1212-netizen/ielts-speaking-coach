"""Mục 1009 · D-1293: speaking partial repair must keep completed sessions visible.

Covers all requirements from Bản 1.1 & Phản biện (4 conditions):
- 3 buttons x 3 cases (1 failed response, 1 unanswered question, all responses failed)
- grading_failed with completed_at + 1 unanswered -> all 3 buttons restore completed & clear error_code
- learner completes mid-repair -> completed_at & class ledger hand-in timestamp preserved
- analysis_failed with failed response -> stays grading_failed (743 rule preserved)
- Full Test 3-part rebuild -> same rule
- Empty bands on completed session -> never overwrite existing band with None
"""

from __future__ import annotations

import json

import pytest

import routers.admin as admin
import routers.admin.sessions as admin_sessions


class _Res:
    def __init__(self, data):
        self.data = data
        self.count = len(data)


class _Query:
    def __init__(self, db: "_FakeDB", table: str):
        self._db = db
        self._table = table
        self._filters = []
        self._action = "select"
        self._payload = None
        self._limit = None
        self._negate = False

    def select(self, *_a, **_k):
        return self

    def update(self, payload):
        self._action = "update"
        self._payload = dict(payload)
        return self

    def insert(self, payload):
        self._action = "insert"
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
        rows = self._db.tables.setdefault(self._table, [])
        if self._action == "insert":
            items = self._payload if isinstance(self._payload, list) else [self._payload]
            rows.extend(dict(i) for i in items)
            return _Res([dict(i) for i in items])
        matched = [r for r in rows if all(f(r) for f in self._filters)]
        if self._action == "update":
            if self._db.on_session_update is not None and self._table == "sessions":
                hook = self._db.on_session_update
                self._db.on_session_update = None
                hook(self._db)
                # Re-evaluate conditional filters after concurrent mutation.
                matched = [r for r in rows if all(f(r) for f in self._filters)]
            for r in matched:
                r.update(self._payload)
        out = [dict(r) for r in matched]
        if self._limit is not None:
            out = out[: self._limit]
        return _Res(out)


class _FakeDB:
    def __init__(self, **tables):
        self.tables = tables
        self.on_session_update = None

    def table(self, name: str) -> _Query:
        return _Query(self, name)


def _fb(band: float) -> str:
    return json.dumps({"band_fc": band, "band_lr": band, "band_gra": band, "band_p": None})


def _make_session_db(
    *,
    status: str = "completed",
    completed_at: str | None = "2026-12-20T01:15:00+00:00",
    overall_band: float | None = 6.0,
    case: str = "one_failed",
    mode: str = "test_part",
    session_id: str = "s1",
    full_test_attempt_id: str | None = None,
    part: int = 1,
    class_assignment_item_id: str | None = None,
) -> _FakeDB:
    questions = [{"id": f"{session_id}-q{i}", "session_id": session_id, "question_text": f"Q{i}"} for i in (1, 2, 3)]
    if case == "one_failed":
        responses = [
            {
                "id": f"{session_id}-r{i}",
                "session_id": session_id,
                "question_id": f"{session_id}-q{i}",
                "transcript": "one two three four" if i < 3 else "",
                "audio_storage_path": None,
                "persisted_at": "2026-12-20T01:10:00+00:00",
                "grading_status": "completed" if i < 3 else "failed",
                "overall_band": 6.0 if i < 3 else None,
                "feedback": _fb(6.0) if i < 3 else None,
                "regrade_count": 0,
            }
            for i in (1, 2, 3)
        ]
    elif case == "one_unanswered":
        responses = [
            {
                "id": f"{session_id}-r{i}",
                "session_id": session_id,
                "question_id": f"{session_id}-q{i}",
                "transcript": "one two three four",
                "audio_storage_path": None,
                "persisted_at": "2026-12-20T01:10:00+00:00",
                "grading_status": "completed",
                "overall_band": 6.0,
                "feedback": _fb(6.0),
                "regrade_count": 0,
            }
            for i in (1, 2)
        ]
    elif case == "all_failed":
        responses = [
            {
                "id": f"{session_id}-r{i}",
                "session_id": session_id,
                "question_id": f"{session_id}-q{i}",
                "transcript": "",
                "audio_storage_path": None,
                "persisted_at": "2026-12-20T01:10:00+00:00",
                "grading_status": "failed",
                "overall_band": None,
                "feedback": None,
                "regrade_count": 0,
            }
            for i in (1, 2, 3)
        ]
    else:
        raise ValueError(case)

    return _FakeDB(
        sessions=[
            {
                "id": session_id,
                "user_id": "u1",
                "part": part,
                "mode": mode,
                "status": status,
                "topic": "t",
                "started_at": "2026-12-20T01:00:00+00:00",
                "completed_at": completed_at,
                "content_purged_at": None,
                "overall_band": overall_band,
                "band_fc": overall_band,
                "band_lr": overall_band,
                "band_gra": overall_band,
                "band_p": None,
                "error_code": "grading_failed" if status == "grading_failed" else None,
                "regrade_count": 0,
                "full_test_attempt_id": full_test_attempt_id,
                "class_assignment_item_id": class_assignment_item_id,
                "resume_expires_at": "2099-01-01T00:00:00+00:00",
            }
        ],
        questions=questions,
        responses=responses,
    )


def _wire(monkeypatch, db: _FakeDB, handins: list | None = None):
    async def _admin(*_a, **_k):
        return {"id": "admin-1", "email": "admin@example.test", "role": "admin"}

    async def _fake_regrade(resp, *_a, **_k):
        if resp.get("grading_status") == "failed":
            raise admin_sessions.HTTPException(422, "cannot hear voice")
        return {"overall_band": 6.0, "re_transcribed": False}

    for mod in (admin, admin_sessions):
        monkeypatch.setattr(mod, "supabase_admin", db)
        monkeypatch.setattr(mod, "require_admin", _admin)
    monkeypatch.setattr(admin_sessions, "_run_regrade_response", _fake_regrade)
    monkeypatch.setattr(admin_sessions, "sync_class_item_score", lambda *_a, **_k: None)
    if handins is not None:
        monkeypatch.setattr(
            admin_sessions,
            "_record_repaired_class_handin",
            lambda sess, band, completed_at: handins.append((sess.get("id"), band, completed_at)),
        )
    else:
        monkeypatch.setattr(admin_sessions, "_record_repaired_class_handin", lambda *_a, **_k: None)


async def _invoke(button: str, sid: str = "s1"):
    if button == "rebuild_summary":
        return await admin_sessions.admin_rebuild_summary(sid, p2_id=None, p3_id=None, authorization="Bearer x")
    if button == "regrade_session":
        return await admin_sessions.admin_regrade_session(sid, force=False, authorization="Bearer x")
    if button == "regrade_response":
        return await admin_sessions.admin_regrade_response(f"{sid}-r1", authorization="Bearer x")
    raise ValueError(button)


@pytest.mark.asyncio
@pytest.mark.parametrize("button", ["rebuild_summary", "regrade_session", "regrade_response"])
@pytest.mark.parametrize("case", ["one_failed", "one_unanswered", "all_failed"])
async def test_completed_session_never_downgrades_across_3x3_matrix(monkeypatch, button, case):
    db = _make_session_db(status="completed", overall_band=6.0, case=case)
    _wire(monkeypatch, db)
    if button == "regrade_response" and case == "all_failed":
        with pytest.raises(admin_sessions.HTTPException) as exc:
            await _invoke(button)
        assert exc.value.status_code == 422
    else:
        await _invoke(button)
    sess = db.tables["sessions"][0]
    assert sess["status"] == "completed", f"{button}/{case}: got {sess['status']}"
    if case == "one_unanswered":
        assert sess["error_code"] is None
        assert sess["overall_band"] == 6.0
    elif case == "one_failed":
        assert sess["error_code"] == "grading_failed"
        assert sess["overall_band"] == 6.0
    elif case == "all_failed":
        # Condition 3: never overwrite existing band with empty bands.
        assert sess["overall_band"] == 6.0
        if button == "regrade_response":
            # 422 raised before session write; session stays completed with old band.
            assert sess["status"] == "completed"
        else:
            assert sess["error_code"] == "grading_failed"


@pytest.mark.asyncio
@pytest.mark.parametrize("button", ["rebuild_summary", "regrade_session", "regrade_response"])
async def test_grading_failed_with_completed_at_and_unanswered_restores_completed(monkeypatch, button):
    db = _make_session_db(status="grading_failed", completed_at="2026-12-20T01:15:00+00:00", case="one_unanswered")
    _wire(monkeypatch, db)
    await _invoke(button)
    sess = db.tables["sessions"][0]
    assert sess["status"] == "completed"
    assert sess["error_code"] is None
    assert sess["completed_at"] == "2026-12-20T01:15:00+00:00"


@pytest.mark.asyncio
async def test_learner_completes_mid_repair_preserves_completed_at_and_ledger(monkeypatch):
    """Condition 4b: concurrent learner completion between read and write keeps learner's completed_at."""
    learner_ts = "2026-12-20T01:22:33+00:00"
    db = _make_session_db(
        status="analysis_failed",
        completed_at=None,
        overall_band=None,
        case="one_unanswered",
        class_assignment_item_id="item-1",
    )
    handins: list = []
    _wire(monkeypatch, db, handins=handins)

    def _learner_finishes(d: _FakeDB):
        s = d.tables["sessions"][0]
        s["status"] = "completed"
        s["completed_at"] = learner_ts
        s["overall_band"] = 6.0

    db.on_session_update = _learner_finishes
    await admin_sessions.admin_rebuild_summary("s1", p2_id=None, p3_id=None, authorization="Bearer x")
    sess = db.tables["sessions"][0]
    assert sess["status"] == "completed"
    assert sess["completed_at"] == learner_ts
    assert handins and handins[-1][2] == learner_ts


@pytest.mark.asyncio
async def test_analysis_failed_without_completed_at_still_uses_743_rule(monkeypatch):
    db = _make_session_db(
        status="analysis_failed",
        completed_at=None,
        overall_band=None,
        case="one_failed",
    )
    db.tables["sessions"][0]["resume_expires_at"] = "2020-01-01T00:00:00+00:00"
    _wire(monkeypatch, db)
    await admin_sessions.admin_rebuild_summary("s1", p2_id=None, p3_id=None, authorization="Bearer x")
    assert db.tables["sessions"][0]["status"] == "grading_failed"


@pytest.mark.asyncio
async def test_full_test_three_part_rebuild_keeps_completed(monkeypatch):
    d1 = _make_session_db(status="completed", case="one_unanswered", mode="test_full", session_id="p1", full_test_attempt_id="ft1", part=1)
    d2 = _make_session_db(status="completed", case="one_failed", mode="test_full", session_id="p2", full_test_attempt_id="ft1", part=2)
    d3 = _make_session_db(status="completed", case="one_unanswered", mode="test_full", session_id="p3", full_test_attempt_id="ft1", part=3)
    db = _FakeDB(
        sessions=d1.tables["sessions"] + d2.tables["sessions"] + d3.tables["sessions"],
        questions=d1.tables["questions"] + d2.tables["questions"] + d3.tables["questions"],
        responses=d1.tables["responses"] + d2.tables["responses"] + d3.tables["responses"],
    )
    _wire(monkeypatch, db)
    await admin_sessions.admin_rebuild_summary("p1", p2_id="p2", p3_id="p3", authorization="Bearer x")
    by_id = {s["id"]: s for s in db.tables["sessions"]}
    assert by_id["p1"]["status"] == "completed" and by_id["p1"]["error_code"] is None
    assert by_id["p2"]["status"] == "completed" and by_id["p2"]["error_code"] == "grading_failed"
    assert by_id["p3"]["status"] == "completed" and by_id["p3"]["error_code"] is None


@pytest.mark.asyncio
@pytest.mark.parametrize("button", ["rebuild_summary", "regrade_session", "regrade_response"])
async def test_blank_question_on_finished_session_still_updates_class_ledger(monkeypatch, button):
    db = _make_session_db(case="one_unanswered", class_assignment_item_id="item-1")
    handins: list = []
    synced: list = []
    _wire(monkeypatch, db, handins=handins)
    monkeypatch.setattr(admin_sessions, "sync_class_item_score", lambda _db, sid: synced.append(sid))
    result = await _invoke(button)
    assert handins == [("s1", 6.0, "2026-12-20T01:15:00+00:00")]
    assert synced == ["s1"]
    if button == "regrade_session":
        assert result["ok"] is True
        assert result["partial_failure"] is False
        assert result["failed"] == 0


@pytest.mark.asyncio
async def test_full_regrade_with_one_failed_call_keeps_ledger_in_step(monkeypatch):
    """The failed call left its row with the old band, so the written band is complete."""
    db = _make_session_db(case="one_unanswered", class_assignment_item_id="item-1")
    synced: list = []
    _wire(monkeypatch, db, handins=[])
    monkeypatch.setattr(admin_sessions, "sync_class_item_score", lambda _db, sid: synced.append(sid))

    async def _one_call_fails(resp, *_a, **_k):
        if resp["id"] == "s1-r2":
            raise admin_sessions.HTTPException(502, "provider down")
        db.tables["responses"][0].update(overall_band=7.0, feedback=_fb(7.0))
        return {"overall_band": 7.0, "re_transcribed": False}

    monkeypatch.setattr(admin_sessions, "_run_regrade_response", _one_call_fails)
    result = await admin_sessions.admin_regrade_session("s1", force=True, authorization="Bearer x")
    sess = db.tables["sessions"][0]
    assert sess["status"] == "completed"
    assert sess["error_code"] is None
    assert sess["overall_band"] == 6.5
    assert synced == ["s1"]
    # Staff still learn that one call failed.
    assert result["partial_failure"] is True
    assert result["failed"] == 1


@pytest.mark.asyncio
async def test_status_changing_twice_tells_staff_to_retry(monkeypatch):
    db = _make_session_db(status="analysis_failed", completed_at=None, case="one_unanswered")
    _wire(monkeypatch, db)

    def _flip(d: _FakeDB):
        s = d.tables["sessions"][0]
        s["status"] = "submitted" if s["status"] == "analysis_failed" else "analysis_failed"
        d.on_session_update = _flip

    db.on_session_update = _flip
    with pytest.raises(admin_sessions.HTTPException) as exc:
        await _invoke("rebuild_summary")
    assert exc.value.status_code == 409
    assert exc.value.detail == admin_sessions._STATUS_CHANGED_CONFLICT_DETAIL
