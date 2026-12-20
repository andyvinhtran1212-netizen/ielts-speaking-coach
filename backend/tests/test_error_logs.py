"""Tests for routers/error_logs.py + the global exception handler
extension in main.py (Sprint 12.3 — DEBT-ADMIN-IA-REFACTOR 3/8).

Surfaces under test:

  1. POST /api/error-logs — frontend ingress.
     - Anonymous (no auth) works; user_id stays NULL.
     - source=='backend' rejected at 422 (defense in depth).
     - level enum validated server-side.
     - Long message truncated to 1000 chars without crashing.
     - Long stack truncated to 5000 chars.

  2. GET /admin/error-logs — admin list with filters.
     - Requires admin auth.
     - level + source enum guards (422 on bad).
     - limit / offset bounds (422 on out-of-range).
     - dismissed=False returns only undismissed rows.
     - dismissed=True returns only dismissed rows.
     - user_id filter narrows correctly.
     - Returns rows ordered occurred_at DESC.

  3. POST /admin/error-logs/{id}/dismiss + .../undismiss
     - Admin only.
     - 404 on unknown id.
     - Idempotent (re-dismiss is OK).
     - Undismiss resets both timestamp + dismissed_by.

  4. GET /admin/error-logs/stats — Tổng quan dashboard.
     - Returns 4 counts (total + undismissed + 24h + 7d).
     - Admin only.

  5. POST /admin/error-logs/test — dogfood helper.
     - error_type='exception' raises so the global handler catches it.
     - 'warning' + 'info' INSERT directly.
     - Bad error_type → 422.
"""

from __future__ import annotations

from datetime import datetime, timezone, timedelta
from uuid import uuid4
from unittest.mock import AsyncMock, patch

import pytest
from fastapi.testclient import TestClient


def test_backend_traceback_bound_preserves_root_cause_tail():
    from main import _bounded_traceback

    trace = "REQUEST-FRAME\n" + ("middle\n" * 1000) + "ROOT-CAUSE-CALLSITE"
    bounded = _bounded_traceback(trace)

    assert len(bounded) == 5000
    assert bounded.startswith("REQUEST-FRAME")
    assert bounded.endswith("ROOT-CAUSE-CALLSITE")
    assert "traceback truncated; tail preserved" in bounded


def test_short_backend_traceback_is_unchanged():
    from main import _bounded_traceback

    assert _bounded_traceback("short trace") == "short trace"


# ── In-memory Supabase fake (extends Sprint 12.2 pattern with .is_/.gte) ─


class _Resp:
    def __init__(self, data, count=None):
        self.data = data
        # PostgREST exposes the exact row count (Content-Range) on .count when
        # the query was built with count="exact"; None otherwise.
        self.count = count


class _IsNot:
    """Helper class implementing `.not_.is_(col, 'null')` chaining."""
    def __init__(self, parent):
        self._parent = parent

    def is_(self, field, value):
        # Translate `not_.is_(col, 'null')` into "col IS NOT NULL".
        if value == "null":
            self._parent.filters.append((field, "not_null", None))
        else:
            self._parent.filters.append((field, "ne", value))
        return self._parent


class _TableQuery:
    def __init__(self, fake, table_name):
        self.fake = fake
        self.table_name = table_name
        self._mode = "select"
        self._payload = None
        self._update = None
        self.filters: list[tuple[str, str, object]] = []
        self.in_filter: tuple[str, list] | None = None
        self.limit_n = None
        self._range = None
        self._order_field = None
        self._order_desc = False
        self._count_mode = None
        self._head = False

    @property
    def not_(self):
        return _IsNot(self)

    def select(self, *_args, **_kw):
        self._mode = "select"
        self._count_mode = _kw.get("count")
        self._head = bool(_kw.get("head", False))
        return self

    def insert(self, payload):
        self._mode = "insert"
        self._payload = payload
        return self

    def update(self, payload):
        self._mode = "update"
        self._update = payload
        return self

    def eq(self, field, value):
        self.filters.append((field, "eq", value))
        return self

    def gte(self, field, value):
        self.filters.append((field, "gte", value))
        return self

    def is_(self, field, value):
        # `.is_("col", "null")` → "col IS NULL"
        if value == "null":
            self.filters.append((field, "is_null", None))
        else:
            self.filters.append((field, "eq", value))
        return self

    def in_(self, field, values):
        self.in_filter = (field, list(values))
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def range(self, start, end):
        # Supabase `.range(offset, offset + limit - 1)` semantics.
        self._range = (start, end)
        return self

    def order(self, field, desc=False):
        self._order_field = field
        self._order_desc = bool(desc)
        return self

    def execute(self):
        rows = self.fake.tables.setdefault(self.table_name, [])

        if self._mode == "insert":
            new_rows = self._payload if isinstance(self._payload, list) else [self._payload]
            inserted = []
            for r in new_rows:
                row = dict(r)
                row.setdefault("id", str(uuid4()))
                row.setdefault("occurred_at", datetime.now(timezone.utc).isoformat())
                row.setdefault("dismissed_at", None)
                row.setdefault("dismissed_by", None)
                rows.append(row)
                inserted.append(row)
            return _Resp(inserted)

        matched = [r for r in rows if self._matches(r)]

        if self._mode == "update":
            for r in matched:
                r.update(self._update or {})
            return _Resp(matched)

        # select — exact count reflects ALL rows matching the filters, before
        # range/limit paging (mirrors PostgREST's Content-Range count).
        count = len(matched) if self._count_mode else None
        if self._order_field:
            matched = sorted(
                matched,
                key=lambda r: r.get(self._order_field) or "",
                reverse=self._order_desc,
            )
        if self._range is not None:
            start, end = self._range
            matched = matched[start:end + 1]
        elif self.limit_n is not None:
            matched = matched[: self.limit_n]
        # head=True → count only, no row payload (as PostgREST returns).
        data = [] if self._head else matched
        return _Resp(data, count)

    def _matches(self, row):
        for field, op, value in self.filters:
            row_val = row.get(field)
            if op == "eq" and row_val != value:
                return False
            if op == "ne" and row_val == value:
                return False
            if op == "gte" and (row_val is None or row_val < value):
                return False
            if op == "is_null" and row_val is not None:
                return False
            if op == "not_null" and row_val is None:
                return False
        if self.in_filter:
            field, values = self.in_filter
            if row.get(field) not in values:
                return False
        return True


class _FakeSupabase:
    def __init__(self):
        self.tables: dict[str, list[dict]] = {
            "error_logs": [],
            "users": [],
        }

    def table(self, name: str):
        return _TableQuery(self, name)


# ── Fixtures ──────────────────────────────────────────────────────────


_ADMIN_USER = {"id": "00000000-0000-0000-0000-00000000aaaa", "email": "admin@x"}
_ADMIN_AUTH = {"Authorization": "Bearer fake.admin.jwt"}


@pytest.fixture
def fake_db(monkeypatch):
    fake = _FakeSupabase()
    monkeypatch.setattr("routers.error_logs.supabase_admin", fake)
    monkeypatch.setattr("routers.admin.supabase_admin", fake)
    monkeypatch.setattr("main.supabase_admin", fake)
    return fake


@pytest.fixture
def client(fake_db):
    from main import app
    with patch("routers.error_logs.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin.require_admin", new=AsyncMock(return_value=_ADMIN_USER)):
        with TestClient(app) as c:
            yield c


# ── POST /api/error-logs (frontend ingress) ──────────────────────────


class TestFrontendIngress:
    def test_anonymous_report_ok(self, client, fake_db):
        r = client.post(
            "/api/error-logs",
            json={
                "level": "error",
                "source": "frontend",
                "message": "TypeError: cannot read property 'x' of undefined",
                "url": "/pages/home.html",
            },
        )
        assert r.status_code == 200, r.text
        assert r.json() == {"received": True}
        assert len(fake_db.tables["error_logs"]) == 1
        assert fake_db.tables["error_logs"][0]["user_id"] is None
        assert fake_db.tables["error_logs"][0]["source"] == "frontend"

    def test_rejects_source_backend(self, client):
        r = client.post(
            "/api/error-logs",
            json={"level": "error", "source": "backend", "message": "x"},
        )
        assert r.status_code == 422
        assert "frontend" in r.text.lower()

    def test_rejects_bad_level(self, client):
        r = client.post(
            "/api/error-logs",
            json={"level": "critical", "source": "frontend", "message": "x"},
        )
        assert r.status_code == 422

    def test_rejects_empty_message(self, client):
        # Pydantic min_length=1 fires before our level guard.
        r = client.post(
            "/api/error-logs",
            json={"level": "error", "source": "frontend", "message": ""},
        )
        assert r.status_code == 422

    def test_rejects_unknown_top_level_field(self, client, fake_db):
        # F10: anonymous ingress — a caller cannot smuggle columns such as
        # user_id; unknown fields are a 422 with no INSERT.
        r = client.post(
            "/api/error-logs",
            json={"level": "error", "source": "frontend", "message": "x",
                  "user_id": str(uuid4())},
        )
        assert r.status_code == 422
        assert fake_db.tables.get("error_logs", []) == []

    @pytest.mark.parametrize("raw", [
        b'{"message":"x","extra":{"ms":1e309}}',        # overflows to inf
        b'{"message":"x","extra":{"ms":[-Infinity]}}',
        b'{"message":NaN}',                             # wrong type
    ])
    def test_non_finite_number_is_a_serializable_422(self, client, fake_db, raw):
        # F10 (#1754), PC-J188: malformed numbers stay a 422 without reflecting
        # rejected input or creating a backend exception log.
        r = client.post("/api/error-logs", content=raw,
                        headers={"content-type": "application/json"})
        assert r.status_code == 422
        assert r.json()["detail"]
        assert all(set(error) == {"loc", "msg", "type"} for error in r.json()["detail"])
        assert fake_db.tables.get("error_logs", []) == []

    def test_truncates_long_message(self, client, fake_db):
        long = "x" * 2000  # Pydantic max_length=2000 accepts; router slices to 1000.
        r = client.post(
            "/api/error-logs",
            json={"level": "error", "source": "frontend", "message": long},
        )
        assert r.status_code == 200, r.text
        stored = fake_db.tables["error_logs"][0]["message"]
        assert len(stored) == 1000

    def test_propagates_request_id_and_extra(self, client, fake_db):
        req_id = str(uuid4())
        r = client.post(
            "/api/error-logs",
            json={
                "level": "warning",
                "source": "frontend",
                "message": "Slow render",
                "request_id": req_id,
                "extra": {"component": "PracticePage", "ms": 4500},
            },
        )
        assert r.status_code == 200, r.text
        row = fake_db.tables["error_logs"][0]
        assert row["request_id"] == req_id
        assert row["extra"]["component"] == "PracticePage"


# ── GET /admin/error-logs (admin list) ───────────────────────────────


def _seed(fake_db, **overrides):
    row = {
        "id": str(uuid4()),
        "occurred_at": datetime.now(timezone.utc).isoformat(),
        "level": "error",
        "source": "frontend",
        "message": "test",
        "stack": None,
        "user_id": None,
        "url": None,
        "user_agent": None,
        "request_id": None,
        "extra": None,
        "dismissed_at": None,
        "dismissed_by": None,
    }
    row.update(overrides)
    fake_db.tables["error_logs"].append(row)
    return row


class TestAdminList:
    def test_returns_undismissed_only_when_filtered(self, client, fake_db):
        a = _seed(fake_db, message="undismissed-a")
        b = _seed(fake_db, message="dismissed-b", dismissed_at=datetime.now(timezone.utc).isoformat())
        r = client.get("/admin/error-logs?dismissed=false", headers=_ADMIN_AUTH)
        assert r.status_code == 200, r.text
        msgs = [it["message"] for it in r.json()["items"]]
        assert "undismissed-a" in msgs
        assert "dismissed-b" not in msgs

    def test_returns_dismissed_only_when_filtered(self, client, fake_db):
        _seed(fake_db, message="undismissed-a")
        _seed(fake_db, message="dismissed-b", dismissed_at=datetime.now(timezone.utc).isoformat())
        r = client.get("/admin/error-logs?dismissed=true", headers=_ADMIN_AUTH)
        assert r.status_code == 200, r.text
        msgs = [it["message"] for it in r.json()["items"]]
        assert "dismissed-b" in msgs
        assert "undismissed-a" not in msgs

    def test_filter_by_level(self, client, fake_db):
        _seed(fake_db, message="err", level="error")
        _seed(fake_db, message="warn", level="warning")
        r = client.get("/admin/error-logs?level=warning", headers=_ADMIN_AUTH)
        assert r.status_code == 200
        msgs = [it["message"] for it in r.json()["items"]]
        assert msgs == ["warn"]

    def test_filter_by_source(self, client, fake_db):
        _seed(fake_db, message="fe", source="frontend")
        _seed(fake_db, message="be", source="backend")
        r = client.get("/admin/error-logs?source=backend", headers=_ADMIN_AUTH)
        assert r.status_code == 200
        msgs = [it["message"] for it in r.json()["items"]]
        assert msgs == ["be"]

    def test_filter_by_user_id(self, client, fake_db):
        u1 = str(uuid4())
        u2 = str(uuid4())
        _seed(fake_db, message="for-u1", user_id=u1)
        _seed(fake_db, message="for-u2", user_id=u2)
        r = client.get(f"/admin/error-logs?user_id={u1}", headers=_ADMIN_AUTH)
        assert r.status_code == 200
        msgs = [it["message"] for it in r.json()["items"]]
        assert msgs == ["for-u1"]

    def test_rejects_bad_level_filter(self, client):
        r = client.get("/admin/error-logs?level=critical", headers=_ADMIN_AUTH)
        assert r.status_code == 422

    def test_rejects_bad_source_filter(self, client):
        r = client.get("/admin/error-logs?source=server", headers=_ADMIN_AUTH)
        assert r.status_code == 422

    def test_rejects_limit_over_200(self, client):
        r = client.get("/admin/error-logs?limit=300", headers=_ADMIN_AUTH)
        assert r.status_code == 422

    def test_pagination_via_range(self, client, fake_db):
        # Seed 10 rows; request page 2 (offset=5, limit=3).
        for i in range(10):
            _seed(fake_db, message=f"row-{i:02d}",
                  occurred_at=f"2026-05-19T0{i}:00:00Z")
        r = client.get("/admin/error-logs?limit=3&offset=5", headers=_ADMIN_AUTH)
        assert r.status_code == 200, r.text
        items = r.json()["items"]
        assert len(items) == 3

    def test_ordering_desc_by_occurred_at(self, client, fake_db):
        _seed(fake_db, message="older", occurred_at="2026-05-18T00:00:00Z")
        _seed(fake_db, message="newer", occurred_at="2026-05-19T00:00:00Z")
        r = client.get("/admin/error-logs", headers=_ADMIN_AUTH)
        assert r.status_code == 200
        msgs = [it["message"] for it in r.json()["items"]]
        assert msgs[0] == "newer"


# ── Dismiss / Undismiss ──────────────────────────────────────────────


class TestDismiss:
    def test_dismiss_sets_timestamp_and_admin(self, client, fake_db):
        row = _seed(fake_db, message="x")
        r = client.post(f"/admin/error-logs/{row['id']}/dismiss", headers=_ADMIN_AUTH)
        assert r.status_code == 200, r.text
        assert r.json() == {"dismissed": True}
        assert fake_db.tables["error_logs"][0]["dismissed_at"] is not None
        assert fake_db.tables["error_logs"][0]["dismissed_by"] == _ADMIN_USER["id"]

    def test_dismiss_404_unknown(self, client):
        r = client.post("/admin/error-logs/nope/dismiss", headers=_ADMIN_AUTH)
        assert r.status_code == 404

    def test_dismiss_idempotent(self, client, fake_db):
        row = _seed(fake_db, message="x", dismissed_at="2026-05-19T00:00:00Z",
                    dismissed_by="old-admin")
        r = client.post(f"/admin/error-logs/{row['id']}/dismiss", headers=_ADMIN_AUTH)
        assert r.status_code == 200
        # Updated to the new admin + fresh timestamp.
        assert fake_db.tables["error_logs"][0]["dismissed_by"] == _ADMIN_USER["id"]


class TestUndismiss:
    def test_undismiss_resets_both_fields(self, client, fake_db):
        row = _seed(fake_db, message="x",
                    dismissed_at="2026-05-19T00:00:00Z",
                    dismissed_by="some-admin")
        r = client.post(f"/admin/error-logs/{row['id']}/undismiss", headers=_ADMIN_AUTH)
        assert r.status_code == 200
        assert r.json() == {"undismissed": True}
        assert fake_db.tables["error_logs"][0]["dismissed_at"] is None
        assert fake_db.tables["error_logs"][0]["dismissed_by"] is None

    def test_undismiss_404_unknown(self, client):
        r = client.post("/admin/error-logs/nope/undismiss", headers=_ADMIN_AUTH)
        assert r.status_code == 404


# ── Stats ────────────────────────────────────────────────────────────


class TestStats:
    def test_stats_counts_4_metrics(self, client, fake_db):
        now = datetime.now(timezone.utc)
        # 5 total: 3 in last 24h, 1 in last 7d (not 24h), 1 older
        _seed(fake_db, message="a", occurred_at=now.isoformat())
        _seed(fake_db, message="b", occurred_at=now.isoformat())
        _seed(fake_db, message="c", occurred_at=now.isoformat(),
              dismissed_at=now.isoformat())  # dismissed → not undismissed
        _seed(fake_db, message="d",
              occurred_at=(now - timedelta(days=3)).isoformat())  # in last 7d not 24h
        _seed(fake_db, message="e",
              occurred_at=(now - timedelta(days=30)).isoformat())  # older

        r = client.get("/admin/error-logs/stats", headers=_ADMIN_AUTH)
        assert r.status_code == 200, r.text
        stats = r.json()
        assert stats["total"] == 5
        assert stats["undismissed"] == 4
        assert stats["last_24h"] == 3
        assert stats["last_7d"] == 4

    def test_stats_zero_when_empty(self, client):
        r = client.get("/admin/error-logs/stats", headers=_ADMIN_AUTH)
        assert r.status_code == 200
        stats = r.json()
        assert stats == {
            "total": 0,
            "undismissed": 0,
            "last_24h": 0,
            "last_7d": 0,
            "backend_5xx_24h": {
                "routes_affected": 0,
                "severity": "none",
                "top_routes": [],
                "truncated": False,
                "lookup_failed": False,
            },
        }


class TestBackend5xxByRoute:
    def test_is_learner_route_exclusion_contract(self):
        from routers.error_logs import is_learner_route

        assert is_learner_route.__doc__ is not None
        assert "/api/error-logs" in is_learner_route.__doc__

        for learner_url in (
            "/reading/tests",
            "/api/reading/tests/{test_id}",
            "/listening/tests",
            "/writing/practice",
            "/practice",
            "/sessions/{session_id}",
            "/api/error-logs",
            "/",
        ):
            assert is_learner_route(learner_url) is True, learner_url

        for non_learner_url in (
            "/admin",
            "/admin/cohorts",
            "/instructor",
            "/instructor/queue",
            "/api/admin",
            "/api/admin/users",
            "/internal",
            "/internal/cron",
            "/health",
            "/health/ready",
            "<unmatched-route>",
            "",
            "   ",
            None,
        ):
            assert is_learner_route(non_learner_url) is False, non_learner_url

    def test_excludes_warning_frontend_and_rows_older_than_24h(self, client, fake_db):
        now = datetime.now(timezone.utc)
        for minute in range(12):
            ts = (now - timedelta(minutes=minute)).isoformat()
            # Intentional 503 feature gate logs level='warning' -> excluded.
            _seed(
                fake_db,
                source="backend",
                level="warning",
                url="/api/reading/tests",
                extra={"status_code": 503, "error_code": "feature_disabled"},
                occurred_at=ts,
            )
            # Frontend errors -> excluded.
            _seed(
                fake_db,
                source="frontend",
                level="error",
                url="/reading/tests",
                occurred_at=ts,
            )
        # Backend 5xx older than 24h -> excluded.
        _seed(
            fake_db,
            source="backend",
            level="error",
            url="/api/reading/tests",
            extra={"status_code": 503, "error_code": "cambridge_unavailable"},
            occurred_at=(now - timedelta(hours=25)).isoformat(),
        )

        r = client.get("/admin/error-logs/stats", headers=_ADMIN_AUTH)
        assert r.status_code == 200
        b5xx = r.json()["backend_5xx_24h"]
        assert b5xx["routes_affected"] == 0
        assert b5xx["severity"] == "none"
        assert b5xx["top_routes"] == []
        assert b5xx["lookup_failed"] is False

    def test_groups_unhandled_500_and_counts_distinct_minutes(self, client, fake_db):
        now = datetime.now(timezone.utc).replace(second=10, microsecond=0)
        # 5 sampled rows within only 2 distinct minutes, missing extra/error_code.
        for sec in (5, 15, 25):
            _seed(
                fake_db,
                source="backend",
                level="error",
                url="/api/writing/submit",
                extra=None,
                occurred_at=(now - timedelta(minutes=10)).replace(second=sec).isoformat(),
            )
        for sec in (10, 40):
            _seed(
                fake_db,
                source="backend",
                level="error",
                url="/api/writing/submit",
                extra={"handled": False},
                occurred_at=(now - timedelta(minutes=5)).replace(second=sec).isoformat(),
            )

        r = client.get("/admin/error-logs/stats", headers=_ADMIN_AUTH)
        assert r.status_code == 200
        b5xx = r.json()["backend_5xx_24h"]
        assert b5xx["routes_affected"] == 1
        assert b5xx["severity"] == "none"
        assert len(b5xx["top_routes"]) == 1
        top = b5xx["top_routes"][0]
        assert top["url"] == "/api/writing/submit"
        assert top["error_code"] == "unhandled"
        assert top["status_code"] == 500
        assert top["rows"] == 5
        assert top["minutes"] == 2
        assert top["is_learner"] is True

    def test_unmatched_route_never_escalates_to_learner_danger(self, client, fake_db):
        now = datetime.now(timezone.utc).replace(second=0, microsecond=0)
        # 12 distinct minutes on <unmatched-route> -> capped at warning, never danger.
        for minute in range(12):
            _seed(
                fake_db,
                source="backend",
                level="error",
                url="<unmatched-route>",
                extra=None,
                occurred_at=(now - timedelta(minutes=minute)).isoformat(),
            )

        r = client.get("/admin/error-logs/stats", headers=_ADMIN_AUTH)
        b5xx = r.json()["backend_5xx_24h"]
        assert b5xx["severity"] == "warning"
        assert b5xx["top_routes"][0]["is_learner"] is False

        # 2 learner routes + <unmatched-route> in 1h (1 minute each) must NOT hit >=3 learner routes danger.
        fake_db.tables["error_logs"].clear()
        for url in ("/api/reading/tests", "/api/listening/tests", "<unmatched-route>"):
            _seed(
                fake_db,
                source="backend",
                level="error",
                url=url,
                extra={"status_code": 503, "error_code": "upstream_down"},
                occurred_at=(now - timedelta(minutes=5)).isoformat(),
            )
        r2 = client.get("/admin/error-logs/stats", headers=_ADMIN_AUTH)
        assert r2.json()["backend_5xx_24h"]["severity"] == "none"

    def test_learner_route_3_minutes_warning_and_10_minutes_danger(self, client, fake_db):
        now = datetime.now(timezone.utc).replace(second=0, microsecond=0)
        for minute in range(3):
            _seed(
                fake_db,
                source="backend",
                level="error",
                url="/reading/tests",
                extra={"status_code": 503, "error_code": "cambridge_unavailable"},
                occurred_at=(now - timedelta(hours=3, minutes=minute)).isoformat(),
            )

        r_warn = client.get("/admin/error-logs/stats", headers=_ADMIN_AUTH)
        assert r_warn.json()["backend_5xx_24h"]["severity"] == "warning"

        for minute in range(3, 10):
            _seed(
                fake_db,
                source="backend",
                level="error",
                url="/reading/tests",
                extra={"status_code": 503, "error_code": "cambridge_unavailable"},
                occurred_at=(now - timedelta(hours=3, minutes=minute)).isoformat(),
            )

        r_danger = client.get("/admin/error-logs/stats", headers=_ADMIN_AUTH)
        b5xx = r_danger.json()["backend_5xx_24h"]
        assert b5xx["severity"] == "danger"
        assert b5xx["top_routes"][0]["minutes"] == 10

    def test_three_learner_routes_in_last_hour_is_danger(self, client, fake_db):
        now = datetime.now(timezone.utc).replace(second=0, microsecond=0)
        # Outside 1h window (2h ago): 3 routes x 1 minute each -> none.
        for idx in range(3):
            _seed(
                fake_db,
                source="backend",
                level="error",
                url=f"/api/learner/route-{idx}",
                extra={"status_code": 500, "error_code": "db_err"},
                occurred_at=(now - timedelta(hours=2, minutes=idx)).isoformat(),
            )
        assert client.get("/admin/error-logs/stats", headers=_ADMIN_AUTH).json()["backend_5xx_24h"]["severity"] == "none"

        # Inside 1h window (20m ago): 3 learner routes x 1 minute each -> danger.
        fake_db.tables["error_logs"].clear()
        for idx in range(3):
            _seed(
                fake_db,
                source="backend",
                level="error",
                url=f"/api/learner/route-{idx}",
                extra={"status_code": 500, "error_code": "db_err"},
                occurred_at=(now - timedelta(minutes=20 + idx)).isoformat(),
            )
        b5xx = client.get("/admin/error-logs/stats", headers=_ADMIN_AUTH).json()["backend_5xx_24h"]
        assert b5xx["routes_affected"] == 3
        assert b5xx["severity"] == "danger"

    def test_six_learner_routes_1_min_each_in_same_hour_danger_even_with_top_5_cut(self, client, fake_db):
        now = datetime.now(timezone.utc).replace(second=0, microsecond=0)
        # Also seed 5 admin routes with 4 minutes each (6h ago) so none of the 1-minute
        # learner routes even appear in top_routes[:5], proving thresholds run BEFORE top-5 slice!
        for admin_idx in range(5):
            for minute in range(4):
                _seed(
                    fake_db,
                    source="backend",
                    level="error",
                    url=f"/admin/heavy-{admin_idx}",
                    extra={"status_code": 500, "error_code": "admin_err"},
                    occurred_at=(now - timedelta(hours=6, minutes=minute)).isoformat(),
                )
        for learner_idx in range(6):
            _seed(
                fake_db,
                source="backend",
                level="error",
                url=f"/reading/route-{learner_idx}",
                extra={"status_code": 503, "error_code": "cambridge_503"},
                occurred_at=(now - timedelta(minutes=10)).isoformat(),
            )

        b5xx = client.get("/admin/error-logs/stats", headers=_ADMIN_AUTH).json()["backend_5xx_24h"]
        assert len(b5xx["top_routes"]) == 5
        assert all(item["url"].startswith("/admin/") for item in b5xx["top_routes"])
        assert b5xx["routes_affected"] == 11
        assert b5xx["severity"] == "danger"

    def test_admin_route_at_10_plus_minutes_capped_at_warning(self, client, fake_db):
        now = datetime.now(timezone.utc).replace(second=0, microsecond=0)
        for url in ("/admin/cohorts", "/instructor/queue", "/api/admin/users"):
            for minute in range(12):
                _seed(
                    fake_db,
                    source="backend",
                    level="error",
                    url=url,
                    extra={"status_code": 500, "error_code": "internal_error"},
                    occurred_at=(now - timedelta(minutes=minute)).isoformat(),
                )

        b5xx = client.get("/admin/error-logs/stats", headers=_ADMIN_AUTH).json()["backend_5xx_24h"]
        assert b5xx["routes_affected"] == 3
        assert b5xx["severity"] == "warning"

    def test_pagination_5001_rows_sets_truncated_true(self, client, fake_db):
        now = datetime.now(timezone.utc).replace(second=0, microsecond=0)
        ts = (now - timedelta(minutes=5)).isoformat()
        for _ in range(5000):
            _seed(
                fake_db,
                source="backend",
                level="error",
                url="/reading/tests",
                extra={"status_code": 503, "error_code": "cambridge_unavailable"},
                occurred_at=ts,
            )

        b5xx_exact = client.get("/admin/error-logs/stats", headers=_ADMIN_AUTH).json()["backend_5xx_24h"]
        assert b5xx_exact["truncated"] is False
        assert b5xx_exact["top_routes"][0]["rows"] == 5000

        _seed(
            fake_db,
            source="backend",
            level="error",
            url="/reading/tests",
            extra={"status_code": 503, "error_code": "cambridge_unavailable"},
            occurred_at=ts,
        )
        b5xx_trunc = client.get("/admin/error-logs/stats", headers=_ADMIN_AUTH).json()["backend_5xx_24h"]
        assert b5xx_trunc["truncated"] is True
        assert b5xx_trunc["top_routes"][0]["rows"] == 5000

    def test_lookup_failed_on_db_error_never_returns_zero(self, client, fake_db, monkeypatch):
        orig_execute = _TableQuery.execute

        def _flaky_execute(query_self):
            if not query_self._head and query_self._mode == "select":
                raise RuntimeError("simulated postgrest timeout")
            return orig_execute(query_self)

        monkeypatch.setattr(_TableQuery, "execute", _flaky_execute)
        r = client.get("/admin/error-logs/stats", headers=_ADMIN_AUTH)
        assert r.status_code == 200
        body = r.json()
        assert body["total"] == 0
        assert body["backend_5xx_24h"] == {
            "routes_affected": None,
            "severity": "none",
            "top_routes": [],
            "truncated": False,
            "lookup_failed": True,
        }


# ── Dogfood test endpoint ────────────────────────────────────────────


class TestDogfoodEndpoint:
    @pytest.fixture(autouse=True)
    def _no_railway_tier(self, monkeypatch):
        # The guard reads RAILWAY_ENVIRONMENT_NAME too; a value in the
        # caller's shell must not decide these tests (CR delta nit, #2655).
        monkeypatch.delenv("RAILWAY_ENVIRONMENT_NAME", raising=False)

    def test_warning_inserts_row(self, client, fake_db):
        r = client.post("/admin/error-logs/test?error_type=warning", headers=_ADMIN_AUTH)
        assert r.status_code == 200
        assert r.json() == {"generated": "warning"}
        assert fake_db.tables["error_logs"][0]["level"] == "warning"
        assert fake_db.tables["error_logs"][0]["source"] == "backend"

    def test_info_inserts_row(self, client, fake_db):
        r = client.post("/admin/error-logs/test?error_type=info", headers=_ADMIN_AUTH)
        assert r.status_code == 200
        assert fake_db.tables["error_logs"][0]["level"] == "info"

    def test_rejects_bad_error_type(self, client):
        r = client.post("/admin/error-logs/test?error_type=weird", headers=_ADMIN_AUTH)
        assert r.status_code == 422

    @pytest.mark.parametrize(
        ("environment", "railway"),
        [
            ("production", None),
            (" Production ", None),
            # Railway production sets no ENVIRONMENT: the config default stays.
            ("development", "production"),
            ("", "production"),
            # A Railway environment that is neither staging nor production.
            ("development", "pr-2655"),
            ("qa", None),
        ],
    )
    def test_refused_outside_staging_and_development(self, client, fake_db, monkeypatch, environment, railway):
        # ADMINIA-0074 FR-073: the server blocks the dogfood helper on
        # Production and fails closed on an unknown tier.
        monkeypatch.setattr("routers.error_logs.settings.ENVIRONMENT", environment)
        if railway is None:
            monkeypatch.delenv("RAILWAY_ENVIRONMENT_NAME", raising=False)
        else:
            monkeypatch.setenv("RAILWAY_ENVIRONMENT_NAME", railway)
        for error_type in ("warning", "exception"):
            r = client.post(f"/admin/error-logs/test?error_type={error_type}", headers=_ADMIN_AUTH)
            assert r.status_code == 403
        assert fake_db.tables.get("error_logs", []) == []

    @pytest.mark.parametrize(
        ("environment", "railway"),
        [("staging", None), ("development", "staging"), ("development", None), ("test", None)],
    )
    def test_allowed_on_staging_and_development(self, client, fake_db, monkeypatch, environment, railway):
        monkeypatch.setattr("routers.error_logs.settings.ENVIRONMENT", environment)
        if railway is None:
            monkeypatch.delenv("RAILWAY_ENVIRONMENT_NAME", raising=False)
        else:
            monkeypatch.setenv("RAILWAY_ENVIRONMENT_NAME", railway)
        r = client.post("/admin/error-logs/test?error_type=warning", headers=_ADMIN_AUTH)
        assert r.status_code == 200


def test_expired_timed_course_409_does_not_log_backend_error_or_count_as_5xx(client, fake_db, monkeypatch):
    """PRRT_kwDOR6Uds87GqzUf: expected timed-course 409 conflicts must not inflate backend_5xx_24h."""
    from fastapi import HTTPException
    from types import SimpleNamespace
    import services.quiz_service.sessions as quiz_sessions

    class _FailingRpc:
        def rpc(self, *_a, **_k):
            return self

        def execute(self):
            raise RuntimeError("timed_course_progress_expired")

    monkeypatch.setattr(quiz_sessions, "supabase_admin", _FailingRpc())
    monkeypatch.setattr(quiz_sessions, "_owned_session", lambda *_a, **_k: {
        "id": "11111111-1111-1111-1111-111111111111",
        "user_id": "u1",
        "bank_id": "b1",
        "class_assignment_item_id": "item-1",
        "grammar_reset_at": None,
    })
    monkeypatch.setattr(quiz_sessions, "_assert_quiz_progress_writable", lambda *_a, **_k: {
        "timed": True,
        "completion_mode": "single_attempt",
    })
    monkeypatch.setattr(quiz_sessions, "_grammar_bank_for_session", lambda *_a, **_k: None)
    logged: list[dict] = []
    monkeypatch.setattr(quiz_sessions, "_log_backend_error", lambda **kw: logged.append(kw))

    with pytest.raises(HTTPException) as exc_info:
        quiz_sessions.log_progress(
            user_id="u1",
            session_id="11111111-1111-1111-1111-111111111111",
            attempts=[{"item_key": "q1", "is_correct": True}],
            word_stats=[],
        )

    assert exc_info.value.status_code == 409
    assert logged == []

    now = datetime.now(timezone.utc)
    # Explicit 4xx row is skipped; unhandled legacy row (no status_code/error_code) still counts as 500.
    _seed(
        fake_db,
        source="backend",
        level="error",
        url="/api/quiz/sessions/11111111-1111-1111-1111-111111111111/progress",
        extra={"stage": "attempts", "status_code": 409},
        occurred_at=(now - timedelta(minutes=2)).isoformat(),
    )
    _seed(
        fake_db,
        source="backend",
        level="error",
        url="/api/quiz/sessions/22222222-2222-2222-2222-222222222222/progress",
        extra={"stage": "attempts"},
        occurred_at=(now - timedelta(minutes=1)).isoformat(),
    )
    r = client.get("/admin/error-logs/stats", headers=_ADMIN_AUTH)
    assert r.status_code == 200
    agg = r.json()["backend_5xx_24h"]
    assert agg["routes_affected"] == 1
    assert agg["top_routes"][0]["url"] == "/api/quiz/sessions/:id/progress"
    assert agg["top_routes"][0]["rows"] == 1
    assert agg["top_routes"][0]["status_code"] == 500


def test_backend_5xx_canonicalizes_concrete_session_ids_to_one_route(client, fake_db):
    """PRRT_kwDOR6Uds87GqzUi: concrete UUID session paths collapse to one route template."""
    now = datetime.now(timezone.utc)
    session_ids = [
        "11111111-1111-1111-1111-111111111111",
        "22222222-2222-2222-2222-222222222222",
        "33333333-3333-3333-3333-333333333333",
    ]
    for idx, sid in enumerate(session_ids):
        _seed(
            fake_db,
            source="backend",
            level="error",
            url=f"/api/quiz/sessions/{sid}/progress",
            extra={"stage": "attempts"},
            occurred_at=(now - timedelta(minutes=idx + 1)).isoformat(),
        )

    r = client.get("/admin/error-logs/stats", headers=_ADMIN_AUTH)
    assert r.status_code == 200
    agg = r.json()["backend_5xx_24h"]
    assert agg["routes_affected"] == 1
    assert agg["severity"] == "warning"
    assert agg["top_routes"][0]["url"] == "/api/quiz/sessions/:id/progress"
    assert agg["top_routes"][0]["rows"] == 3
    assert agg["top_routes"][0]["minutes"] == 3
