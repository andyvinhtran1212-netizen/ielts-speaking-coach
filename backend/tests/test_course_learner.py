"""routers/course_learner.py — COURSELESSON-0064 FR-040..FR-046 (plan 5.2).

Fake database and fake access functions; the SQL of the progress write runs
against a real PostgreSQL in test_course_learner_postgres.py.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError

import main
from routers import admin as admin_pkg
from routers import course_learner as mod
from services import course_outline as outline
from services import entitlements as ent

COURSE = "11111111-0000-0000-0000-000000000001"
OTHER_COURSE = "11111111-0000-0000-0000-000000000009"
L1, L2, L3 = ("22222222-0000-0000-0000-00000000000%d" % i for i in (1, 2, 3))
USER = {"id": "33333333-0000-0000-0000-000000000003"}
AUTH = {"Authorization": "Bearer t"}
NOW = datetime.now(timezone.utc)


class _Resp:
    def __init__(self, data, count=None): self.data, self.count = data, count


class FakeDb:
    def __init__(self, lessons, progress=None):
        self.tables = {
            "courses": [{"id": COURSE, "code": "C1", "name": "Khoá 1"},
                        {"id": OTHER_COURSE, "code": "C2", "name": "Khoá 2"}],
            "course_lessons": lessons,
            "course_lesson_progress": progress or [],
        }
        self.writes = 0
        self.reads: list[str] = []

    def table(self, name): return _Q(self, name)


class _Q:
    def __init__(self, db, name):
        self.db, self.name, self.filters, self.orders, self._limit, self._range = db, name, [], [], None, None

    def select(self, *_a, **_k): self.db.reads.append(self.name); return self
    def eq(self, f, v): self.filters.append(("eq", f, v)); return self
    def gt(self, f, v): self.filters.append(("gt", f, v)); return self
    def in_(self, f, v): self.filters.append(("in", f, list(v))); return self
    def or_(self, expr): self.filters.append(("or", expr, None)); return self
    def limit(self, n=None, *_a): self._limit = n; return self
    def order(self, f, desc=False, **_k): self.orders.append((f, desc)); return self
    def range(self, a, b): self._range = (a, b); return self
    def insert(self, *_a, **_k): self.db.writes += 1; return self
    def upsert(self, *_a, **_k): self.db.writes += 1; return self
    def update(self, *_a, **_k): self.db.writes += 1; return self
    def delete(self, *_a, **_k): self.db.writes += 1; return self

    def execute(self):
        def _match_or(r, expr):
            for clause in expr.split(","):
                col, op, *rest = clause.split(".")
                val = ".".join(rest)
                if op == "is" and val == "null" and r.get(col) is None:
                    return True
                if op == "neq" and r.get(col) != val:
                    return True
            return False

        def _match(r):
            for k, f, v in self.filters:
                if k == "eq" and r.get(f) != v:
                    return False
                if k == "in" and r.get(f) not in v:
                    return False
                if k == "gt":
                    val = r.get(f)
                    if val is None or not (val > v):
                        return False
                if k == "or" and not _match_or(r, f):
                    return False
            return True

        rows = [r for r in self.db.tables.get(self.name, []) if _match(r)]
        for col, desc in reversed(self.orders):
            rows.sort(key=lambda r: (r.get(col) is None, r.get(col) or ""), reverse=desc)
        if self._range is not None:
            a, b = self._range
            rows = rows[a : b + 1]
        if self._limit is not None:
            rows = rows[: self._limit]
        return _Resp([dict(r) for r in rows])


def lesson(no, code=None, stage=1, **kw):
    base = {"id": "22222222-0000-0000-0000-00000000000%d" % no, "course_id": COURSE, "stage_no": stage,
            "stage_title": f"Chặng {stage}", "lesson_no": no, "lesson_code": code or f"B0{no}", "title": f"Bài {no}",
            "body_md": f"# Nội dung {no}", "video_source": None, "video_ref": None, "video_seconds": None,
            "practice_bank_id": None, "is_preview": False, "is_published": True}
    return {**base, **kw}


def access_item(*, status="active", expires=None, course=COURSE):  # default expiry is outside the renew window
    return ent.AccessItem(course_id=course, product_id="p1", kind="online", source="enrollment_order",
                          starts_at=NOW - timedelta(days=5), expires_at=expires or NOW + timedelta(days=90),
                          status=status, review_mode=None, features=(), entitlement_id="e1",
                          product={"kind": "online", "status": "open", "slug": "c1"})


@pytest.fixture
def env(monkeypatch):
    state = {"db": FakeDb([lesson(1), lesson(2, video_source="youtube", video_ref="dQw4w9WgXcQ", video_seconds=600),
                           lesson(3, stage=2, video_source="private_host", video_ref="p/x.mp4", video_seconds=60),
                           lesson(4, "B04", is_published=False, body_md="DRAFT")]),
             "has": True, "items": [access_item()], "access_error": False}
    db_proxy = type("P", (), {"table": lambda self, n: state["db"].table(n)})()
    monkeypatch.setattr(mod, "supabase_admin", db_proxy)
    monkeypatch.setattr(outline, "supabase_admin", db_proxy)
    monkeypatch.setattr(mod, "get_supabase_user", AsyncMock(return_value=USER))

    def has(uid, cid):
        if state["access_error"]:
            raise RuntimeError("db down")
        return state["has"]

    monkeypatch.setattr(ent, "has_course_access", has)
    monkeypatch.setattr(ent, "list_access", lambda uid: state["items"])
    monkeypatch.setattr(ent, "fetch_open_orders", lambda uid: {})
    return state


@pytest.fixture
def client(env):
    return TestClient(main.app)


def err(res):
    return res.json()["detail"]["error_code"]


# ── order of checks ──────────────────────────────────────────────────────


def test_unknown_course_is_404_before_any_access_check(client, env):
    res = client.get("/api/course/NOPE/lessons", headers=AUTH)
    assert res.status_code == 404 and err(res) == "course_not_found"


def test_no_access_is_403_and_carries_no_lesson_data(client, env):
    env["has"], env["items"] = False, []
    for path in ("/api/course/C1/lessons", "/api/course/C1/lessons/B01"):
        res = client.get(path, headers=AUTH)
        assert res.status_code == 403 and err(res) == "course_access_required"
        assert "Bài 1" not in res.text and "Nội dung" not in res.text and "title" not in res.json()["detail"]


def test_an_unknown_lesson_code_does_not_leak_to_a_caller_without_access(client, env):
    env["has"], env["items"] = False, []
    assert client.get("/api/course/C1/lessons/ZZZ", headers=AUTH).status_code == 403
    assert client.get("/api/course/C1/lessons/B01", headers=AUTH).status_code == 403


def test_expired_access_is_403_expired_with_can_renew(client, env):
    env["has"] = False
    env["items"] = [access_item(status="expired", expires=NOW - timedelta(days=1))]
    res = client.get("/api/course/C1/lessons", headers=AUTH)
    assert res.status_code == 403 and err(res) == "course_access_expired"
    assert res.json()["detail"]["can_renew"] is True
    assert "Bài 1" not in res.text


def test_an_access_read_failure_is_503_never_access(client, env):
    env["access_error"] = True
    for path in ("/api/course/C1/lessons", "/api/course/C1/lessons/B01"):
        res = client.get(path, headers=AUTH)
        assert res.status_code == 503 and err(res) == "course_access_unavailable"
        assert "Bài 1" not in res.text


def test_a_lesson_that_is_unknown_or_unpublished_is_404_for_a_caller_with_access(client, env):
    for code in ("ZZZ", "B04"):
        res = client.get(f"/api/course/C1/lessons/{code}", headers=AUTH)
        assert res.status_code == 404 and err(res) == "lesson_not_found"


# ── GET outline and lesson ───────────────────────────────────────────────


def test_outline_lists_published_lessons_by_stage_without_body_or_ref(client, env):
    res = client.get("/api/course/C1/lessons", headers=AUTH)
    body = res.json()
    assert res.status_code == 200 and body["coming_soon"] is False
    assert [(s["stage_no"], [l["lesson_code"] for l in s["lessons"]]) for s in body["stages"]] == [
        (1, ["B01", "B02"]), (2, ["B03"])]
    assert body["course"]["code"] == "C1" and body["course"]["access"]["can_renew"] is False
    assert "SECRET" not in res.text and "video_ref" not in res.text and "body_md" not in res.text
    assert "DRAFT" not in res.text
    kinds = {l["lesson_code"]: l["kind"] for s in body["stages"] for l in s["lessons"]}
    assert kinds == {"B01": "reading", "B02": "video", "B03": "video"}
    assert [l["state"] for s in body["stages"] for l in s["lessons"]] == ["next", "todo", "todo"]


def test_a_course_with_access_but_no_published_lesson_is_coming_soon(client, env):
    env["db"].tables["course_lessons"] = [lesson(1, is_published=False)]
    body = client.get("/api/course/C1/lessons", headers=AUTH).json()
    assert body["stages"] == [] and body["coming_soon"] is True


def test_lesson_detail_shape_prev_next_and_progress(client, env):
    env["db"].tables["course_lesson_progress"] = [
        {"user_id": USER["id"], "lesson_id": L2, "video_position_seconds": 125, "max_position_seconds": 300,
         "completed_at": None, "opened_at": NOW.isoformat()}]
    res = client.get("/api/course/C1/lessons/B02", headers=AUTH)
    body = res.json()
    assert res.status_code == 200
    assert body["video"] == {"source": "youtube", "ref": "dQw4w9WgXcQ", "seconds": 600, "available": True}
    assert body["progress"] == {"video_position_seconds": 125, "completed": False}
    assert body["prev"] == {"lesson_code": "B01", "title": "Bài 1"}
    assert body["next"] == {"lesson_code": "B03", "title": "Bài 3"}
    assert body["practice"] is None and body["stage"] == {"stage_no": 1, "title": "Chặng 1"}
    assert body["body_md"] == "# Nội dung 2"


def test_private_host_never_returns_a_ref(client, env):
    res = client.get("/api/course/C1/lessons/B03", headers=AUTH)
    assert res.json()["video"] == {"source": "private_host", "ref": None, "seconds": 60, "available": False}
    assert "p/x.mp4" not in res.text


def test_a_lesson_without_video_has_video_null_and_first_lesson_has_no_prev(client, env):
    body = client.get("/api/course/C1/lessons/B01", headers=AUTH).json()
    assert body["video"] is None and body["prev"] is None and body["next"]["lesson_code"] == "B02"


def test_get_routes_never_write(client, env):
    client.get("/api/course/C1/lessons", headers=AUTH)
    client.get("/api/course/C1/lessons/B02", headers=AUTH)
    assert env["db"].writes == 0


def test_one_learner_sees_only_their_own_progress(client, env):
    env["db"].tables["course_lesson_progress"] = [
        {"user_id": "someone-else", "lesson_id": L1, "video_position_seconds": 9, "max_position_seconds": 9,
         "completed_at": NOW.isoformat(), "opened_at": NOW.isoformat()}]
    states = [l["state"] for s in client.get("/api/course/C1/lessons", headers=AUTH).json()["stages"] for l in s["lessons"]]
    assert "done" not in states


# ── PATCH progress: guards, clamp, completion rule ───────────────────────


class FakeEngine:
    """Records the SQL parameters; returns what the real statement would for a fresh row."""
    def __init__(self, fail=False): self.calls, self.fail = [], fail

    def begin(self):
        engine = self

        class Ctx:
            async def __aenter__(self_inner): return self_inner
            async def __aexit__(self_inner, *exc): return False
            async def execute(self_inner, stmt, params):
                if engine.fail:
                    raise RuntimeError("write failed")
                engine.calls.append(params)

                class R:
                    def mappings(s): return s
                    def one(s):
                        pos = params["pos"] or 0  # a fresh row starts at 0 when no position is sent
                        return {"video_position_seconds": pos, "max_position_seconds": pos, "open_epoch": 1,
                                "completed": bool(params["manual"])}
                return R()
        return Ctx()


@pytest.fixture
def engine():
    fake = FakeEngine()
    with patch.object(admin_pkg, "_db_engine", fake):
        yield fake


_SEQ = iter(range(1_000, 10**9))


def patch_progress(client, lesson_id, body):
    if "video_position_seconds" in body and "position_seq" not in body:
        body = {**body, "position_epoch": 1, "position_seq": next(_SEQ)}  # a position always carries its page-session order
    return client.patch(f"/api/course/lessons/{lesson_id}/progress", json=body, headers=AUTH)


def test_a_learner_without_access_to_the_lessons_course_cannot_write(client, env, engine):
    env["has"], env["items"] = False, []
    res = patch_progress(client, L2, {"video_position_seconds": 10})
    assert res.status_code == 403 and err(res) == "course_access_required"
    assert engine.calls == []


def test_user_b_cannot_write_progress_for_a_lesson_of_a_course_they_do_not_own(client, env, engine):
    """The check is against the lesson's own course, whatever course the caller does own."""
    env["db"].tables["course_lessons"].append(lesson(7, "X01", course_id=OTHER_COURSE))
    seen = []

    def has(uid, cid):
        seen.append(cid)
        return cid == COURSE  # the caller owns COURSE only
    with patch.object(ent, "has_course_access", has):
        res = patch_progress(client, "22222222-0000-0000-0000-000000000007", {"video_position_seconds": 5})
    assert res.status_code == 403 and seen == [OTHER_COURSE] and engine.calls == []


def test_expired_access_is_403_and_never_writes(client, env, engine):
    env["has"] = False
    env["items"] = [access_item(status="expired", expires=NOW - timedelta(days=2))]
    res = patch_progress(client, L2, {"video_position_seconds": 10})
    assert res.status_code == 403 and err(res) == "course_access_expired" and engine.calls == []


def test_an_access_check_failure_is_503_and_never_writes(client, env, engine):
    env["access_error"] = True
    res = patch_progress(client, L2, {"video_position_seconds": 10})
    assert res.status_code == 503 and engine.calls == []


def test_unknown_unpublished_and_malformed_lesson_ids_are_404_and_never_write(client, env, engine):
    env["db"].tables["course_lessons"].append(lesson(5, "B05", is_published=False))
    for lid in ("22222222-0000-0000-0000-0000000000ff", "22222222-0000-0000-0000-000000000005", "not-a-uuid"):
        res = patch_progress(client, lid, {"video_position_seconds": 1})
        assert res.status_code == 404 and err(res) == "lesson_not_found"
    assert engine.calls == []


@pytest.mark.parametrize("body", [
    {"video_position_seconds": -1}, {"video_position_seconds": "5"}, {"video_position_seconds": 1.5},
    {"video_position_seconds": True}, {"video_position_seconds": 5_000_000_000}, {},
    {"video_position_seconds": 1, "completed": "yes"}, {"video_position_seconds": 1, "opened": 1},
    {"video_position_seconds": 1, "user_id": "x"},
])
def test_bad_bodies_are_422_before_any_check_or_write(client, env, engine, body):
    assert patch_progress(client, L2, body).status_code == 422 and engine.calls == []


def test_opened_and_completed_updates_carry_no_position(client, env, engine):
    """Repo Guard HOLD on 9fb3acc: only a real player position may move the resume point."""
    assert patch_progress(client, L2, {"opened": True}).status_code == 200
    assert engine.calls[-1]["pos"] is None and engine.calls[-1]["opened"] is True
    env["db"].tables["course_lessons"].append(
        lesson(5, "B05", video_source="youtube", video_ref="dQw4w9WgXcQ", video_seconds=None))
    L5 = str(env["db"].tables["course_lessons"][-1]["id"])
    assert patch_progress(client, L5, {"completed": True}).status_code == 200
    call = engine.calls[-1]
    assert call["pos"] is None and call["manual"] is True and call["threshold"] is None
    assert patch_progress(client, L2, {"video_position_seconds": 0}).status_code == 200
    assert engine.calls[-1]["pos"] == 0, "an explicit 0 is a real position (rewind to the start)"


@pytest.mark.parametrize("body", [
    {"video_position_seconds": 5}, {"position_seq": 5}, {"position_epoch": 1}, {"opened": True, "position_seq": 5},
    {"video_position_seconds": 5, "position_seq": 1}, {"video_position_seconds": 5, "position_epoch": 1},
    {"video_position_seconds": 5, "position_epoch": 0, "position_seq": 1},
    {"video_position_seconds": 5, "position_epoch": 1, "position_seq": -1},
    {"video_position_seconds": 5, "position_epoch": "1", "position_seq": 1},
    {"video_position_seconds": 5, "position_epoch": 1, "position_seq": 9_000_000_000_000_001},
])
def test_a_position_its_epoch_and_its_sequence_go_together(client, env, engine, body):
    res = client.patch(f"/api/course/lessons/{L2}/progress", json=body, headers=AUTH)
    assert res.status_code == 422 and engine.calls == []


def test_epoch_and_sequence_reach_the_sql_and_the_epoch_comes_back(client, env, engine):
    res = client.patch(f"/api/course/lessons/{L2}/progress",
                       json={"video_position_seconds": 5, "position_epoch": 7, "position_seq": 3}, headers=AUTH)
    assert res.status_code == 200 and res.json()["epoch"] == 1
    assert (engine.calls[-1]["epoch"], engine.calls[-1]["seq"]) == (7, 3)
    client.patch(f"/api/course/lessons/{L2}/progress", json={"opened": True}, headers=AUTH)
    assert engine.calls[-1]["epoch"] is None and engine.calls[-1]["seq"] is None and engine.calls[-1]["pos"] is None


def test_a_lesson_id_with_a_trailing_newline_is_404_and_never_writes(client, env, engine):
    res = patch_progress(client, L2 + "%0A", {"video_position_seconds": 5})
    assert res.status_code == 404 and engine.calls == []


def test_position_is_clamped_on_the_server(client, env, engine):
    patch_progress(client, L2, {"video_position_seconds": 999_999})
    assert engine.calls[-1]["pos"] == 600
    patch_progress(client, L1, {"video_position_seconds": 50})  # no video -> 0
    assert engine.calls[-1]["pos"] == 0
    patch_progress(client, L3, {"video_position_seconds": 50})  # private_host is not playable -> 0
    assert engine.calls[-1]["pos"] == 0


def test_a_youtube_lesson_without_a_duration_saves_position_and_can_be_completed_by_hand(client, env, engine):
    """Codex P2 on a0c6230e: video_seconds NULL must not pin the position at 0 or block completion."""
    env["db"].tables["course_lessons"].append(
        lesson(5, "B05", video_source="youtube", video_ref="dQw4w9WgXcQ", video_seconds=None))
    L5 = str(env["db"].tables["course_lessons"][-1]["id"])
    patch_progress(client, L5, {"video_position_seconds": 123})
    call = engine.calls[-1]
    assert call["pos"] == 123 and call["threshold"] is None and call["manual"] is False
    patch_progress(client, L5, {"video_position_seconds": 9_999_999})
    assert engine.calls[-1]["pos"] == 86_400
    patch_progress(client, L5, {"video_position_seconds": 123, "completed": True})
    assert engine.calls[-1]["manual"] is True


def test_writes_use_the_callers_id_from_the_token(client, env, engine):
    patch_progress(client, L2, {"video_position_seconds": 5, "opened": True})
    call = engine.calls[-1]
    assert call["uid"] == USER["id"] and call["lid"] == L2 and call["opened"] is True


def test_completion_rule_follows_video_source_from_the_database(client, env, engine):
    # youtube: completed:true is ignored before the threshold, the threshold is ratio x seconds
    patch_progress(client, L2, {"video_position_seconds": 10, "completed": True})
    assert engine.calls[-1]["manual"] is False and engine.calls[-1]["threshold"] == 540
    # reading lesson and private_host lesson: the button is honoured
    patch_progress(client, L1, {"video_position_seconds": 0, "completed": True})
    assert engine.calls[-1]["manual"] is True and engine.calls[-1]["threshold"] is None
    patch_progress(client, L3, {"video_position_seconds": 0, "completed": True})
    assert engine.calls[-1]["manual"] is True and engine.calls[-1]["threshold"] is None
    patch_progress(client, L1, {"video_position_seconds": 0})
    assert engine.calls[-1]["manual"] is False


def test_a_write_failure_is_500_with_a_plain_message(client, env):
    with patch.object(admin_pkg, "_db_engine", FakeEngine(fail=True)):
        res = patch_progress(client, L2, {"video_position_seconds": 5})
    assert res.status_code == 500 and err(res) == "progress_save_failed" and "write failed" not in res.text


def test_without_the_sql_engine_the_route_is_a_500_never_a_non_atomic_write(client, env):
    with patch.object(admin_pkg, "_db_engine", None):
        assert patch_progress(client, L2, {"video_position_seconds": 5}).status_code == 500
    assert env["db"].writes == 0


def test_patch_body_model_forbids_extra_fields():
    with pytest.raises(ValidationError):
        mod.ProgressPatch(video_position_seconds=1, user_id="x")


# ── practice bank visibility & last_score (D-022) ────────────────────────


def test_practice_block_requires_openable_bank_and_returns_latest_completed_score(client, env):
    bank_open = "44444444-0000-0000-0000-000000000001"
    bank_draft = "44444444-0000-0000-0000-000000000002"
    bank_course = "44444444-0000-0000-0000-000000000003"
    env["db"].tables["course_lessons"] = [
        lesson(1, "B01", practice_bank_id=bank_open),
        lesson(2, "B02", practice_bank_id=bank_draft),
        lesson(3, "B03", practice_bank_id=bank_course),
    ]
    env["db"].tables["quiz_banks"] = [
        {"id": bank_open, "code": "Q-GRAM-1", "skill_area": "grammar", "is_published": True},
        {"id": bank_draft, "code": "Q-DRAFT", "skill_area": "vocab", "is_published": False},
        {"id": bank_course, "code": "Q-COURSE", "skill_area": "course", "is_published": True},
    ]
    env["db"].tables["quiz_questions"] = [{"id": f"q{i}", "bank_id": bank_open} for i in range(12)]
    env["db"].tables["quiz_sessions"] = [
        {"id": "s1", "user_id": USER["id"], "bank_id": bank_open, "total_correct": 7, "total_questions": 12,
         "ended_at": "2026-12-01T08:00:00+00:00", "ended_by": "completed"},
        {"id": "s2", "user_id": USER["id"], "bank_id": bank_open, "total_correct": 10, "total_questions": 12,
         "ended_at": "2026-12-02T09:00:00+00:00", "ended_by": "completed"},
        {"id": "s3", "user_id": USER["id"], "bank_id": bank_open, "total_correct": 0, "total_questions": 0,
         "ended_at": "2026-12-02T12:00:00+00:00", "ended_by": "completed",
         "grammar_admission_kind": "review"},  # managed ungraded review must not replace scored score
        {"id": "s4", "user_id": USER["id"], "bank_id": bank_open, "total_correct": 0, "total_questions": 0,
         "ended_at": "2026-12-02T14:00:00+00:00", "ended_by": "completed",
         "grammar_admission_kind": None},  # unmanaged review (0/0) must not replace scored score
        {"id": "s5", "user_id": USER["id"], "bank_id": bank_open, "total_correct": 5, "total_questions": 5,
         "ended_at": "2026-12-02T15:00:00+00:00", "ended_by": "completed",
         "grammar_admission_kind": None},  # 0 persisted quiz_attempts must not replace scored score
        {"id": "s6", "user_id": USER["id"], "bank_id": bank_open, "total_correct": 1, "total_questions": 12,
         "ended_at": "2026-12-03T10:00:00+00:00", "ended_by": "paused"},  # paused must not override
        {"id": "s7", "user_id": "someone-else", "bank_id": bank_open, "total_correct": 12, "total_questions": 12,
         "ended_at": "2026-12-04T10:00:00+00:00", "ended_by": "completed"},
    ]
    env["db"].tables["quiz_attempts"] = [
        {"id": "a1", "session_id": "s1", "user_id": USER["id"]},
        {"id": "a2", "session_id": "s2", "user_id": USER["id"]},
        {"id": "a7", "session_id": "s7", "user_id": "someone-else"},
    ]

    outline_body = client.get("/api/course/C1/lessons", headers=AUTH).json()
    has_by_code = {l["lesson_code"]: l["has_practice"] for s in outline_body["stages"] for l in s["lessons"]}
    assert has_by_code == {"B01": True, "B02": False, "B03": False}

    b01 = client.get("/api/course/C1/lessons/B01", headers=AUTH).json()
    assert b01["practice"] == {
        "bank_id": bank_open,
        "bank_slug": "Q-GRAM-1",
        "question_count": 12,
        "last_score": {"score": 10, "total": 12, "attempted_at": "2026-12-02T09:00:00+00:00"},
    }
    assert client.get("/api/course/C1/lessons/B02", headers=AUTH).json()["practice"] is None
    assert client.get("/api/course/C1/lessons/B03", headers=AUTH).json()["practice"] is None
    assert env["db"].writes == 0


def test_practice_block_outline_and_today_gate_pre_516(client, env, monkeypatch):
    bank_open = "44444444-0000-0000-0000-000000000001"
    env["db"].tables["course_lessons"] = [lesson(1, "B01", practice_bank_id=bank_open)]
    env["db"].tables["quiz_banks"] = [{"id": bank_open, "code": "V-BANK", "skill_area": "vocab", "is_published": True}]
    env["db"].tables["quiz_questions"] = [{"id": "q1", "bank_id": bank_open}]

    class _Pre516Error(Exception):
        code = "PGRST204"
        message = "Could not find the 'course_lesson_id' column of 'quiz_sessions' in the schema cache"

    orig_table = env["db"].table

    class _Pre516Probe:
        def select(self, *_a, **_k): return self
        def limit(self, *_a, **_k): return self
        def execute(self): raise _Pre516Error("PGRST204: course_lesson_id missing")

    monkeypatch.setattr(env["db"], "table", lambda name: _Pre516Probe() if name == "quiz_sessions" else orig_table(name))
    outline.clear_course_lesson_binding_cache()
    try:
        outline_body = client.get("/api/course/C1/lessons", headers=AUTH).json()
        assert outline_body["stages"][0]["lessons"][0]["has_practice"] is False
        assert client.get("/api/course/C1/lessons/B01", headers=AUTH).json()["practice"] is None
        assert outline.next_lesson(USER["id"])["practice_items"] is None

        # Post-516 readiness activates cleanly once cache clears / TTL passes.
        monkeypatch.setattr(env["db"], "table", orig_table)
        outline.clear_course_lesson_binding_cache()
        assert client.get("/api/course/C1/lessons/B01", headers=AUTH).json()["practice"]["question_count"] == 1
        assert outline.next_lesson(USER["id"])["practice_items"] == 1
    finally:
        outline.clear_course_lesson_binding_cache()


def test_last_quiz_score_scans_past_20_newer_review_and_zero_attempt_sessions(client, env):
    bank_open = "44444444-0000-0000-0000-000000000002"
    env["db"].tables["course_lessons"] = [lesson(1, "B01", practice_bank_id=bank_open)]
    env["db"].tables["quiz_banks"] = [{"id": bank_open, "code": "G-BANK", "skill_area": "grammar", "is_published": True}]
    env["db"].tables["quiz_questions"] = [{"id": f"q{i}", "bank_id": bank_open} for i in range(10)]

    sessions = [
        {
            "id": "valid-scored",
            "user_id": USER["id"],
            "bank_id": bank_open,
            "total_correct": 8,
            "total_questions": 10,
            "ended_at": "2026-12-01T08:00:00+00:00",
            "ended_by": "completed",
            "grammar_admission_kind": None,
        },
    ]
    attempts = [{"id": "att-valid", "session_id": "valid-scored", "user_id": USER["id"]}]

    # Add 25 newer completed review sessions (with and without attempts) and 25 newer
    # non-review completed sessions lacking persisted quiz_attempts rows.
    for idx in range(25):
        rev_id = f"rev-{idx:02d}"
        sessions.append({
            "id": rev_id,
            "user_id": USER["id"],
            "bank_id": bank_open,
            "total_correct": 10,
            "total_questions": 10,
            "ended_at": f"2026-12-02T{idx % 24:02d}:{idx:02d}:00+00:00",
            "ended_by": "completed",
            "grammar_admission_kind": "review",
        })
        attempts.append({"id": f"att-rev-{idx}", "session_id": rev_id, "user_id": USER["id"]})
        sessions.append({
            "id": f"empty-{idx:02d}",
            "user_id": USER["id"],
            "bank_id": bank_open,
            "total_correct": 9,
            "total_questions": 10,
            "ended_at": f"2026-12-03T{idx % 24:02d}:{idx:02d}:00+00:00",
            "ended_by": "completed",
            "grammar_admission_kind": None,
        })

    env["db"].tables["quiz_sessions"] = sessions
    env["db"].tables["quiz_attempts"] = attempts

    b01 = client.get("/api/course/C1/lessons/B01", headers=AUTH).json()
    assert b01["practice"]["last_score"] == {
        "score": 8,
        "total": 10,
        "attempted_at": "2026-12-01T08:00:00+00:00",
    }


def test_last_quiz_score_probes_per_session_immune_to_1000_row_cap(client, env, monkeypatch):
    bank_open = "44444444-0000-0000-0000-000000000003"
    env["db"].tables["course_lessons"] = [lesson(1, "B01", practice_bank_id=bank_open)]
    env["db"].tables["quiz_banks"] = [{"id": bank_open, "code": "G-CAP", "skill_area": "grammar", "is_published": True}]
    env["db"].tables["quiz_questions"] = [{"id": f"q{i}", "bank_id": bank_open} for i in range(10)]
    env["db"].tables["quiz_sessions"] = [
        {"id": "older-huge", "user_id": USER["id"], "bank_id": bank_open,
         "total_correct": 1, "total_questions": 10,
         "ended_at": "2026-12-01T08:00:00+00:00", "ended_by": "completed"},
        {"id": "newer-valid", "user_id": USER["id"], "bank_id": bank_open,
         "total_correct": 9, "total_questions": 10,
         "ended_at": "2026-12-02T08:00:00+00:00", "ended_by": "completed"},
    ]
    env["db"].tables["quiz_attempts"] = [
        *[{"id": f"old-{i}", "session_id": "older-huge", "user_id": USER["id"]} for i in range(1000)],
        {"id": "new-1", "session_id": "newer-valid", "user_id": USER["id"]},
    ]

    orig_table = env["db"].table

    class _Postgrest1000CapTable:
        def __init__(self, inner):
            self._inner = inner

        def __getattr__(self, name):
            attr = getattr(self._inner, name)
            if callable(attr):
                def _wrap(*a, **kw):
                    res = attr(*a, **kw)
                    return self if res is self._inner else res
                return _wrap
            return attr

        def execute(self):
            resp = self._inner.execute()
            resp.data = resp.data[:1000]
            return resp

    monkeypatch.setattr(
        env["db"],
        "table",
        lambda name: _Postgrest1000CapTable(orig_table(name)) if name == "quiz_attempts" else orig_table(name),
    )
    b01 = client.get("/api/course/C1/lessons/B01", headers=AUTH).json()
    assert b01["practice"]["last_score"] == {
        "score": 9,
        "total": 10,
        "attempted_at": "2026-12-02T08:00:00+00:00",
    }
