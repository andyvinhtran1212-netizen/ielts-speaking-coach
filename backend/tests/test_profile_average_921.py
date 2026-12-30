"""Mục 921 · D-1193: trung bình ở trang hồ sơ dùng chung cách tính với trang Speaking."""
from __future__ import annotations

from unittest.mock import AsyncMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import auth as auth_router


class _FakeQuery:
    def __init__(self, table_name: str, db: "_FakeDB"):
        self.table_name = table_name
        self.db = db

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, *_args, **_kwargs):
        return self

    def in_(self, *_args, **_kwargs):
        return self

    def order(self, *_args, **_kwargs):
        return self

    def range(self, *_args, **_kwargs):
        return self

    def limit(self, *_args, **_kwargs):
        return self

    def execute(self):
        self.db.queries.append(self.table_name)
        if self.table_name == "users":
            return type("Resp", (), {"data": [self.db.user]})()
        if self.table_name == "sessions":
            return type("Resp", (), {"data": list(self.db.sessions)})()
        if self.table_name == "mock_exam_sittings":
            if self.db.sittings_error is not None:
                raise self.db.sittings_error
            return type("Resp", (), {"data": list(self.db.sittings)})()
        raise AssertionError(f"Unexpected table: {self.table_name}")


class _FakeDB:
    def __init__(self, sessions: list[dict], sittings: list[dict] | None = None, sittings_error: Exception | None = None):
        self.user = {
            "id": "u-1",
            "email": "learner@example.com",
            "display_name": "Learner",
            "role": "user",
            "is_active": True,
            "onboarding_completed": True,
            "joined_at": "2026-01-01T00:00:00Z",
        }
        self.sessions = sessions
        self.sittings = sittings if sittings is not None else []
        self.sittings_error = sittings_error
        self.queries: list[str] = []

    def table(self, name: str):
        return _FakeQuery(name, self)


def _fetch_profile(db: _FakeDB) -> dict:
    app = FastAPI()
    app.include_router(auth_router.router)
    client = TestClient(app)
    with (
        patch.object(auth_router, "get_supabase_user", AsyncMock(return_value={"id": "u-1", "email": "learner@example.com"})),
        patch.object(auth_router, "supabase_admin", db),
    ):
        resp = client.get("/auth/profile", headers={"Authorization": "Bearer tok"})
    assert resp.status_code == 200, resp.text
    return resp.json()


def test_profile_average_case_1():
    """Trung bình ở trang hồ sơ dùng chung cách tính với trang Speaking (case 1)."""
    db = _FakeDB(
        sessions=[
            {"id": "s-1", "overall_band": 5.0, "started_at": "2026-12-01T00:00:00Z", "sitting_id": None},
            {"id": "s-2", "overall_band": 9.0, "started_at": "2026-12-02T00:00:00Z", "sitting_id": "sit-1"},
        ],
        sittings=[{"id": "sit-1", "sealed": True}],
    )
    body = _fetch_profile(db)
    assert body["stats"]["avg_band"] == 5.0
    assert body["stats"]["total_sessions"] == 2
    # 1 query in learner_speaking_summary + 1 in avg_band (independent blocks).
    assert db.queries.count("mock_exam_sittings") == 2


def test_profile_average_case_2():
    """Trung bình ở trang hồ sơ dùng chung cách tính với trang Speaking (case 2)."""
    db = _FakeDB(
        sessions=[
            {"id": "s-1", "overall_band": 5.0, "started_at": "2026-12-01T00:00:00Z", "sitting_id": None},
            {"id": "s-2", "overall_band": 9.0, "started_at": "2026-12-02T00:00:00Z", "sitting_id": "sit-1"},
        ],
        sittings=[{"id": "sit-1", "sealed": False}],
    )
    body = _fetch_profile(db)
    assert body["stats"]["avg_band"] == 7.0
    assert body["stats"]["total_sessions"] == 2
    # 1 query in learner_speaking_summary + 1 in avg_band (independent blocks).
    assert db.queries.count("mock_exam_sittings") == 2


def test_profile_average_case_3():
    """Trung bình ở trang hồ sơ dùng chung cách tính với trang Speaking (case 3)."""
    db_err = _FakeDB(
        sessions=[
            {"id": "s-1", "overall_band": 5.0, "started_at": "2026-12-01T00:00:00Z", "sitting_id": None},
            {"id": "s-2", "overall_band": 9.0, "started_at": "2026-12-02T00:00:00Z", "sitting_id": "sit-1"},
        ],
        sittings_error=RuntimeError("read error"),
    )
    body_err = _fetch_profile(db_err)
    assert body_err["stats"]["avg_band"] == 5.0
    assert body_err["stats"]["total_sessions"] == 2

    db_missing = _FakeDB(
        sessions=[
            {"id": "s-1", "overall_band": 5.0, "started_at": "2026-12-01T00:00:00Z", "sitting_id": None},
            {"id": "s-2", "overall_band": 9.0, "started_at": "2026-12-02T00:00:00Z", "sitting_id": "sit-missing"},
        ],
        sittings=[],
    )
    body_missing = _fetch_profile(db_missing)
    assert body_missing["stats"]["avg_band"] == 5.0
    assert body_missing["stats"]["total_sessions"] == 2


def test_profile_average_case_4():
    """Trung bình ở trang hồ sơ dùng chung cách tính với trang Speaking (case 4)."""
    db = _FakeDB(
        sessions=[
            {"id": "s-2", "overall_band": 9.0, "started_at": "2026-12-02T00:00:00Z", "sitting_id": "sit-1"},
        ],
        sittings=[{"id": "sit-1", "sealed": True}],
    )
    body = _fetch_profile(db)
    assert body["stats"]["avg_band"] is None
    assert body["stats"]["total_sessions"] == 1


def test_profile_average_case_5():
    """Trung bình ở trang hồ sơ dùng chung cách tính với trang Speaking (case 5)."""
    db = _FakeDB(
        sessions=[
            {"id": "s-1", "overall_band": 5.0, "started_at": "2026-12-01T00:00:00Z", "sitting_id": None},
        ],
        sittings=[],
    )
    body = _fetch_profile(db)
    assert body["stats"]["avg_band"] == 5.0
    assert body["stats"]["total_sessions"] == 1
    assert db.queries.count("mock_exam_sittings") == 0
