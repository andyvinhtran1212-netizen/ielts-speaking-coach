"""Tests for `user_has_resumable_attempt` on `GET /api/listening/tests` (LIS-RESUME-CARD-1 / D-070)."""

from __future__ import annotations

import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

from fastapi.testclient import TestClient

from main import app
from models.listening_programmes import ListeningTestListResponse
from routers import listening as listening_router


class _Resp:
    def __init__(self, data, count=None):
        self.data = data
        self.count = count


class _Not:
    def __init__(self, q):
        self._q = q

    def in_(self, col, vals):
        bad = set(vals)
        self._q._preds.append(lambda r, c=col, b=bad: r.get(c) not in b)
        return self._q


class _Query:
    def __init__(self, fake, table_name):
        self._fake = fake
        self._table = table_name
        self._preds = []
        self._range = None
        self._order = None
        self.not_ = _Not(self)

    def select(self, columns="*", **_kw):
        self._fake.selects.append((self._table, columns))
        return self

    def eq(self, col, val):
        if "->>" in col:
            outer, inner = col.split("->>", 1)
            self._preds.append(lambda r, o=outer, i=inner, v=val: (r.get(o) or {}).get(i) == v)
        else:
            self._preds.append(lambda r, c=col, v=val: r.get(c) == v)
        return self

    def in_(self, col, vals):
        allowed = set(vals)
        self._preds.append(lambda r, c=col, s=allowed: r.get(c) in s)
        return self

    def is_(self, col, val):
        want_null = str(val).lower() == "null"
        self._preds.append(lambda r, c=col, w=want_null: (r.get(c) is None) if w else (r.get(c) is not None))
        return self

    def or_(self, *_args):
        return self

    def order(self, col, desc=False):
        self._order = (col, desc)
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def execute(self):
        rows = list(self._fake.tables.get(self._table, []))
        matched = [r for r in rows if all(p(r) for p in self._preds)]
        if self._order:
            col, desc = self._order
            matched.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        count = len(matched)
        if self._range:
            s, e = self._range
            matched = matched[s : e + 1]
        return _Resp(matched, count=count)


class _FakeSupabase:
    def __init__(self):
        self.tables = {
            "listening_public_practice_catalog": [],
            "listening_test_attempts": [],
        }
        self.selects: list[tuple[str, str]] = []

    def table(self, name):
        return _Query(self, name)


def _setup(monkeypatch, *, user_id="user-1"):
    fake = _FakeSupabase()
    monkeypatch.setattr(listening_router, "supabase_admin", fake)
    monkeypatch.setattr(listening_router, "_hidden_listening_ids", lambda _u: (frozenset(), frozenset()))
    monkeypatch.setattr(
        listening_router.cambridge_access_gate,
        "hidden_cambridge_ids",
        lambda *_a, **_kw: frozenset(),
    )

    async def _auth(_authorization):
        return {"id": user_id, "email": "learner@example.com"}

    monkeypatch.setattr(listening_router, "_require_auth", _auth)
    return fake


def _seed_test(
    fake: _FakeSupabase,
    test_uuid: str,
    *,
    test_type: str = "full",
    programme_id: str = "ielts",
    metadata: dict | None = None,
):
    fake.tables["listening_public_practice_catalog"].append(
        {
            "id": test_uuid,
            "test_id": f"CODE-{test_uuid}",
            "title": f"Test {test_uuid}",
            "status": "published",
            "is_public": True,
            "test_type": test_type,
            "programme_id": programme_id,
            "scoring_policy": "report_only" if programme_id != "ielts" else "diagnostic",
            "full_audio_storage_path": f"audio/{test_uuid}.mp3",
            "metadata": metadata if metadata is not None else ({"drill_type": "form"} if test_type == "drill" else {}),
            "created_at": "2026-12-01T00:00:00Z",
        }
    )


def _iso(delta_hours: float) -> str:
    return (datetime.now(timezone.utc) + timedelta(hours=delta_hours)).isoformat()


def test_resumable_attempt_eight_cases_and_response_model(monkeypatch):
    fake = _setup(monkeypatch)
    future = _iso(12)
    past = _iso(-1)
    earlier = _iso(-5)
    newer = _iso(-2)

    # 1. full: in_progress unexpired -> True
    _seed_test(fake, "t-active", test_type="full")
    fake.tables["listening_test_attempts"].append(
        {
            "id": "a1",
            "test_id": "t-active",
            "user_id": "user-1",
            "status": "in_progress",
            "created_at": earlier,
            "resume_expires_at": future,
            "sitting_id": None,
            "class_assignment_item_id": None,
        }
    )

    # 2. full: abandoned -> False
    _seed_test(fake, "t-abandoned", test_type="full")
    fake.tables["listening_test_attempts"].append(
        {
            "id": "a2",
            "test_id": "t-abandoned",
            "user_id": "user-1",
            "status": "abandoned",
            "created_at": earlier,
            "resume_expires_at": future,
            "sitting_id": None,
            "class_assignment_item_id": None,
        }
    )

    # 3. full: in_progress expired + missing/malformed expiry -> False
    _seed_test(fake, "t-expired", test_type="full")
    fake.tables["listening_test_attempts"].append(
        {
            "id": "a3",
            "test_id": "t-expired",
            "user_id": "user-1",
            "status": "in_progress",
            "created_at": earlier,
            "resume_expires_at": past,
            "sitting_id": None,
            "class_assignment_item_id": None,
        }
    )
    _seed_test(fake, "t-malformed-expiry", test_type="full")
    fake.tables["listening_test_attempts"].append(
        {
            "id": "a3b",
            "test_id": "t-malformed-expiry",
            "user_id": "user-1",
            "status": "in_progress",
            "created_at": earlier,
            "resume_expires_at": "not-a-timestamp",
            "sitting_id": None,
            "class_assignment_item_id": None,
        }
    )

    # 4. full: sitting_id set (mock sitting) -> False
    _seed_test(fake, "t-sitting", test_type="full")
    fake.tables["listening_test_attempts"].append(
        {
            "id": "a4",
            "test_id": "t-sitting",
            "user_id": "user-1",
            "status": "in_progress",
            "created_at": earlier,
            "resume_expires_at": future,
            "sitting_id": "sit-1",
            "class_assignment_item_id": None,
        }
    )

    # 6a. full: class_assignment_item_id set & unexpired -> True
    _seed_test(fake, "t-full-class", test_type="full")
    fake.tables["listening_test_attempts"].append(
        {
            "id": "a6a",
            "test_id": "t-full-class",
            "user_id": "user-1",
            "status": "in_progress",
            "created_at": earlier,
            "resume_expires_at": future,
            "sitting_id": None,
            "class_assignment_item_id": "cls-1",
        }
    )

    # 7. full: Black Eye metadata -> False even with valid in_progress attempt
    _seed_test(fake, "t-blackeye", test_type="full", metadata={"blackeye": {"unit": "U1"}})
    fake.tables["listening_test_attempts"].append(
        {
            "id": "a7",
            "test_id": "t-blackeye",
            "user_id": "user-1",
            "status": "in_progress",
            "created_at": earlier,
            "resume_expires_at": future,
            "sitting_id": None,
            "class_assignment_item_id": None,
        }
    )

    # 8. full: older in_progress unexpired, latest in_progress expired -> False
    _seed_test(fake, "t-latest-expired", test_type="full")
    fake.tables["listening_test_attempts"].extend(
        [
            {
                "id": "a8-old",
                "test_id": "t-latest-expired",
                "user_id": "user-1",
                "status": "in_progress",
                "created_at": earlier,
                "resume_expires_at": future,
                "sitting_id": None,
                "class_assignment_item_id": None,
            },
            {
                "id": "a8-new",
                "test_id": "t-latest-expired",
                "user_id": "user-1",
                "status": "in_progress",
                "created_at": newer,
                "resume_expires_at": past,
                "sitting_id": None,
                "class_assignment_item_id": None,
            },
        ]
    )

    client = TestClient(app)
    res = client.get("/api/listening/tests?test_type=full", headers={"Authorization": "Bearer fake"})
    assert res.status_code == 200
    body = res.json()
    validated = ListeningTestListResponse.model_validate(body)
    assert len(validated.items) == 8

    by_id = {item["id"]: item for item in body["items"]}
    assert by_id["t-active"]["user_has_resumable_attempt"] is True
    assert by_id["t-abandoned"]["user_has_resumable_attempt"] is False
    assert by_id["t-expired"]["user_has_resumable_attempt"] is False
    assert by_id["t-malformed-expiry"]["user_has_resumable_attempt"] is False
    assert by_id["t-sitting"]["user_has_resumable_attempt"] is False
    assert by_id["t-full-class"]["user_has_resumable_attempt"] is True
    assert by_id["t-blackeye"]["user_has_resumable_attempt"] is False
    assert by_id["t-latest-expired"]["user_has_resumable_attempt"] is False

    # Single query to listening_test_attempts must explicitly select resume_expires_at.
    attempt_selects = [cols for tbl, cols in fake.selects if tbl == "listening_test_attempts"]
    assert len(attempt_selects) == 1
    assert "resume_expires_at" in attempt_selects[0]


def test_resumable_attempt_drill_vs_mini_class_assignment(monkeypatch):
    fake = _setup(monkeypatch)
    future = _iso(12)
    earlier = _iso(-3)

    # 5. drill with class_assignment_item_id -> False
    _seed_test(fake, "t-drill-class", test_type="drill")
    fake.tables["listening_test_attempts"].append(
        {
            "id": "d1",
            "test_id": "t-drill-class",
            "user_id": "user-1",
            "status": "in_progress",
            "created_at": earlier,
            "resume_expires_at": future,
            "sitting_id": None,
            "class_assignment_item_id": "cls-drill-1",
        }
    )

    # 6b. mini with class_assignment_item_id unexpired -> True
    _seed_test(fake, "t-mini-class", test_type="mini")
    fake.tables["listening_test_attempts"].append(
        {
            "id": "m1",
            "test_id": "t-mini-class",
            "user_id": "user-1",
            "status": "in_progress",
            "created_at": earlier,
            "resume_expires_at": future,
            "sitting_id": None,
            "class_assignment_item_id": "cls-mini-1",
        }
    )

    client = TestClient(app)
    drill_res = client.get("/api/listening/tests?test_type=drill", headers={"Authorization": "Bearer fake"})
    assert drill_res.status_code == 200
    drill_item = drill_res.json()["items"][0]
    assert drill_item["id"] == "t-drill-class"
    assert drill_item["user_has_resumable_attempt"] is False

    mini_res = client.get("/api/listening/tests?test_type=mini", headers={"Authorization": "Bearer fake"})
    assert mini_res.status_code == 200
    mini_item = mini_res.json()["items"][0]
    assert mini_item["id"] == "t-mini-class"
    assert mini_item["user_has_resumable_attempt"] is True


def test_practice_list_offers_resume_only_for_a_standalone_attempt(monkeypatch):
    """The practice list and GET /attempts/in-progress use the same scope."""
    fake = _setup(monkeypatch)
    for tid, item, hours in (
        ("t-class-only", "cls-1", -3),
        ("t-both", None, -5),
        ("t-both", "cls-2", -1),
    ):
        if not any(t["id"] == tid for t in fake.tables["listening_public_practice_catalog"]):
            _seed_test(fake, tid, test_type="practice")
        fake.tables["listening_test_attempts"].append(
            {
                "id": f"{tid}-{item}",
                "test_id": tid,
                "user_id": "user-1",
                "status": "in_progress",
                "created_at": _iso(hours),
                "resume_expires_at": _iso(12),
                "sitting_id": None,
                "class_assignment_item_id": item,
            }
        )
    # The standalone attempt has expired, the newer class attempt has not.
    _seed_test(fake, "t-expired-own", test_type="practice")
    for item, hours, expires in ((None, -5, -1), ("cls-3", -1, 12)):
        fake.tables["listening_test_attempts"].append(
            {
                "id": f"t-expired-own-{item}",
                "test_id": "t-expired-own",
                "user_id": "user-1",
                "status": "in_progress",
                "created_at": _iso(hours),
                "resume_expires_at": _iso(expires),
                "sitting_id": None,
                "class_assignment_item_id": item,
            }
        )

    res = TestClient(app).get(
        "/api/listening/tests?test_type=practice", headers={"Authorization": "Bearer fake"}
    )
    assert res.status_code == 200
    assert {i["id"]: i["user_has_resumable_attempt"] for i in res.json()["items"]} == {
        "t-class-only": False,
        "t-both": True,
        "t-expired-own": False,
    }
