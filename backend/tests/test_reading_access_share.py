"""reading-access-tracking Part B — shareable links + ANONYMOUS attempts.

Security-first. The invariants pinned here:
  • A valid, unexpired share token bypasses the F1 password lock for public
    practice, but cannot override a protected mock reservation. The boot
    bundle still strips answer keys + solution during the test.
  • An expired / rotated / unknown share token is rejected (403 / 404).
  • An anonymous attempt is owned ONLY by its secret anon_id capability token:
    a different anon_id (or none) is 403'd on review — not "any anonymous".
  • anon_src is a SALTED hash of the client IP — the raw IP is NEVER persisted;
    READING_ANON_SALT fails LOUD in production when unset.
  • The post-submit review reveals the solution to the owning anon_id only.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from config import settings

_ADMIN_AUTH = {"Authorization": "Bearer fake.admin.jwt"}
_ADMIN = {"id": "00000000-0000-0000-0000-00000000aaaa", "email": "a@x"}


def _client():
    from main import app
    return TestClient(app, raise_server_exceptions=False)


# ── A flexible table-routing DB mock (records inserts/updates) ─────────

class _Q:
    def __init__(self, db, table):
        self._db = db
        self._table = table

    def select(self, *a, **k): return self
    def eq(self, *a, **k): return self
    def neq(self, *a, **k): return self
    def is_(self, *a, **k): return self
    def in_(self, *a, **k): return self
    def order(self, *a, **k): return self
    def limit(self, *a, **k): return self

    def insert(self, payload):
        self._db.inserts.append((self._table, payload))
        return self

    def update(self, payload):
        self._db.updates.append((self._table, payload))
        return self

    def execute(self):
        return MagicMock(data=list(self._db.data.get(self._table, [])))


class _DB:
    def __init__(self, data):
        self.data = data
        self.inserts: list[tuple] = []
        self.updates: list[tuple] = []
        self.rpc_calls: list[tuple[str, dict]] = []

    def table(self, name):
        return _Q(self, name)

    def rpc(self, name, params):
        assert name == "fn_resolve_mock_paper_access"
        assert params["p_skill"] == "reading"
        assert params["p_purpose"] == "practice"
        assert params["p_user_id"] is None
        assert params["p_sitting_id"] is None
        assert params["p_allow_admission"] is False
        self.rpc_calls.append((name, dict(params)))
        paper = next((row for row in self.data.get("reading_tests", [])
                      if row.get("id") == params["p_test_id"]), None)
        reserved = any(
            exam.get("reading_test_id") == params["p_test_id"]
            and (exam.get("status") == "draft"
                 or (exam.get("status") == "published" and exam.get("active_section") != "done"))
            for exam in self.data.get("mock_exams", [])
        )
        if not paper or paper.get("status") != "published" or not paper.get("is_public") or reserved:
            result = {"allowed": False, "reason": "denied"}
        else:
            result = {
                "allowed": True, "attempt_purpose": "practice",
                "paper_revision": paper["mock_content_revision"],
                "policy_revision": paper["policy_revision"],
            }
        return MagicMock(execute=MagicMock(return_value=MagicMock(data=result)))


# ── Fixtures ───────────────────────────────────────────────────────────

def _shared_test(token="TOK", days=1, locked=False):
    md = {
        "share": {
            "token":      token,
            "expires_at": (datetime.now(timezone.utc) + timedelta(days=days)).isoformat(),
        }
    }
    if locked:
        md["access"] = {"locked": True, "password": "PW-9999"}
    return {
        "id": "t-uuid", "test_id": "T1", "title": "Mock", "module": "academic",
        "time_limit_minutes": 60, "passage_count": 1, "total_questions": 1,
        "band_target": None, "status": "published", "updated_at": None,
        "is_public": True, "policy_revision": 0, "mock_content_revision": 0,
        "metadata": md,
    }


def _passage():
    return {"id": "p1", "slug": "s", "title": "t", "body_markdown": "body",
            "passage_order": 1, "word_count": 10, "estimated_minutes": 2,
            "topic_tags": []}


def _question_with_solution():
    return {"id": "q1", "q_num": 1, "question_type": "mcq_single", "prompt": "P",
            "payload": {"options": ["a", "b"], "solution": {"steps": "SECRET_SOLUTION_STEP"}},
            "skill_tag": "detail", "sub_skill": None, "order_num": 1, "passage_id": "p1"}


# ── _hash_anon_src: privacy + fail-loud ────────────────────────────────

def test_hash_anon_src_dev_fallback_never_contains_raw_ip():
    from routers.reading_student import _hash_anon_src
    with patch.object(settings, "ENVIRONMENT", "development"), \
         patch.object(settings, "READING_ANON_SALT", ""):
        h = _hash_anon_src("203.0.113.7")
    assert h and len(h) == 16
    assert "203.0.113.7" not in h            # raw IP never present


def test_hash_anon_src_fails_loud_in_production_without_salt():
    from routers.reading_student import _hash_anon_src
    with patch.object(settings, "ENVIRONMENT", "production"), \
         patch.object(settings, "READING_ANON_SALT", ""):
        with pytest.raises(HTTPException) as e:
            _hash_anon_src("203.0.113.7")
    assert e.value.status_code == 500


def test_hash_anon_src_salted_deterministic_and_salt_sensitive():
    from routers.reading_student import _hash_anon_src
    with patch.object(settings, "READING_ANON_SALT", "salt-a"):
        a1 = _hash_anon_src("1.2.3.4")
        a2 = _hash_anon_src("1.2.3.4")
    with patch.object(settings, "READING_ANON_SALT", "salt-b"):
        b = _hash_anon_src("1.2.3.4")
    assert a1 == a2          # deterministic for a given salt
    assert a1 != b           # different salt → different hash
    assert _hash_anon_src(None) is None


# ── _resolve_share: expiry + unknown token ─────────────────────────────

def test_resolve_share_expired_token_403():
    db = _DB({"reading_tests": [_shared_test(days=-1)]})
    with patch("routers.reading_student.supabase_admin", db):
        from routers.reading_student import _resolve_share
        with pytest.raises(HTTPException) as e:
            _resolve_share("TOK", by_token=True)
    assert e.value.status_code == 403


def test_resolve_share_unknown_token_404():
    db = _DB({"reading_tests": []})
    with patch("routers.reading_student.supabase_admin", db):
        from routers.reading_student import _resolve_share
        with pytest.raises(HTTPException) as e:
            _resolve_share("NOPE", by_token=True)
    assert e.value.status_code == 404


# ── share-boot: bypasses the lock, strips the solution ─────────────────

def test_share_boot_bypasses_lock_and_strips_solution():
    db = _DB({
        "reading_tests":     [_shared_test(locked=True)],   # LOCKED test
        "reading_passages":  [_passage()],
        "reading_questions": [_question_with_solution()],
    })
    with patch("routers.reading_student.supabase_admin", db):
        r = _client().get("/api/reading/test/share/TOK/boot")     # NO auth
    assert r.status_code == 200
    body = r.json()
    assert body["test"]["locked"] is False         # the valid share token IS the grant
    assert "metadata" not in body["test"]          # never leaks password / share token
    assert "SECRET_SOLUTION_STEP" not in r.text    # solution stripped DURING the test
    assert body["in_progress"] is None             # no anon header → no resume


def test_share_boot_expired_token_403():
    db = _DB({"reading_tests": [_shared_test(days=-1)]})
    with patch("routers.reading_student.supabase_admin", db):
        r = _client().get("/api/reading/test/share/TOK/boot")
    assert r.status_code == 403


def test_valid_share_cannot_boot_or_start_a_paper_reserved_for_future_mock():
    db = _DB({
        "reading_tests": [_shared_test(locked=True)],
        "mock_exams": [{"id": "future-exam", "status": "draft", "reading_test_id": "t-uuid"}],
        "reading_test_attempts": [],
    })
    with patch("routers.reading_student.supabase_admin", db):
        boot = _client().get("/api/reading/test/share/TOK/boot")
        start = _client().post("/api/reading/test/share/TOK/attempts")
    assert boot.status_code == start.status_code == 404
    assert db.inserts == []
    assert db.updates == []
    assert len(db.rpc_calls) == 2
    assert all(params["p_purpose"] == "practice" and params["p_test_id"] == "t-uuid"
               for _, params in db.rpc_calls)


# ── anonymous start: mints anon_id, salted anon_src, user_id NULL ──────

def test_share_start_mints_anon_id_and_salted_src_no_raw_ip():
    db = _DB({"reading_tests": [_shared_test(locked=True)], "reading_test_attempts": []})
    with patch("routers.reading_student.supabase_admin", db), \
         patch.object(settings, "READING_ANON_SALT", "salt-x"):
        r = _client().post("/api/reading/test/share/TOK/attempts",
                           headers={"X-Forwarded-For": "203.0.113.9"})
    assert r.status_code == 200
    body = r.json()
    assert body["anon_id"] and len(body["anon_id"]) >= 20     # unguessable capability token
    inserted = [p for (t, p) in db.inserts if t == "reading_test_attempts"]
    assert len(inserted) == 1
    row = inserted[0]
    assert row["user_id"] is None                 # anonymous
    assert row["anon_id"] == body["anon_id"]
    assert row["share_token"] == "TOK"
    assert row["status"] == "in_progress"
    assert row["anon_src"] and "203.0.113.9" not in row["anon_src"]   # salted, not raw IP


def _anon_src_for(headers):
    db = _DB({"reading_tests": [_shared_test(locked=True)], "reading_test_attempts": []})
    with patch("routers.reading_student.supabase_admin", db), \
         patch.object(settings, "READING_ANON_SALT", "salt-x"):
        r = _client().post("/api/reading/test/share/TOK/attempts", headers=headers)
    assert r.status_code == 200
    return [p for (t, p) in db.inserts if t == "reading_test_attempts"][0]["anon_src"]


def test_share_start_anon_src_ignores_caller_supplied_forwarded_hops():
    # PC-J39/PC-J520: the shared order is X-Real-IP (Railway's edge sets it
    # to the source) → rightmost untrusted XFF hop → socket peer. Neither the
    # edge PoP hop nor caller hops to its left change anon_src.
    from routers.reading_student import _hash_anon_src
    with patch.object(settings, "READING_ANON_SALT", "salt-x"):
        last_hop = _hash_anon_src("52.95.110.30")
        real_ip = _hash_anon_src("198.51.100.30")
        peer = _hash_anon_src("testclient")       # TestClient's socket peer
    assert _anon_src_for({"X-Forwarded-For": "1.1.1.1, 52.95.110.30"}) == last_hop
    assert _anon_src_for({"X-Forwarded-For": "2.2.2.2, 52.95.110.30"}) == last_hop
    for pop in ("152.233.68.98", "152.233.15.121"):
        assert _anon_src_for({"X-Real-IP": "198.51.100.30",
                              "X-Forwarded-For": f"198.51.100.30, {pop}"}) == real_ip
    assert _anon_src_for({"X-Real-IP": "198.51.100.31",
                          "X-Forwarded-For": "198.51.100.31, 152.233.68.98"}) != real_ip
    assert _anon_src_for({"X-Real-IP": "198.51.100.30"}) == real_ip
    assert _anon_src_for({}) == peer


def test_share_start_claim_v1_leaves_affinity_for_first_player_claim():
    db = _DB({"reading_tests": [_shared_test()], "reading_test_attempts": []})
    with patch("routers.reading_student.supabase_admin", db), \
         patch.object(settings, "READING_ANON_SALT", "salt-x"):
        r = _client().post(
            "/api/reading/test/share/TOK/attempts",
            json={"renderer_affinity_protocol": "claim-v1"},
        )
    assert r.status_code == 200
    assert r.json()["renderer_affinity"] is None
    row = [p for (t, p) in db.inserts if t == "reading_test_attempts"][0]
    assert "renderer_affinity" in row
    assert row["renderer_affinity"] is None


def test_share_start_unversioned_client_uses_database_legacy_default():
    db = _DB({"reading_tests": [_shared_test()], "reading_test_attempts": []})
    with patch("routers.reading_student.supabase_admin", db), \
         patch.object(settings, "READING_ANON_SALT", "salt-x"):
        r = _client().post("/api/reading/test/share/TOK/attempts")
    assert r.status_code == 200
    assert r.json()["renderer_affinity"] == "legacy"
    row = [p for (t, p) in db.inserts if t == "reading_test_attempts"][0]
    assert "renderer_affinity" not in row


# ── _fetch_attempt_owned: capability-token ownership ───────────────────

def test_fetch_attempt_owned_anon_match_and_mismatch():
    from routers.reading_student import _fetch_attempt_owned
    row = {"id": "a1", "user_id": None, "anon_id": "SECRET", "test_id": "t", "status": "submitted"}
    db = _DB({"reading_test_attempts": [row]})
    with patch("routers.reading_student.supabase_admin", db):
        assert _fetch_attempt_owned("a1", None, "SECRET")["id"] == "a1"   # match → ok
        with pytest.raises(HTTPException) as e_wrong:
            _fetch_attempt_owned("a1", None, "OTHER")    # wrong anon_id → 403
        assert e_wrong.value.status_code == 403
        with pytest.raises(HTTPException) as e_none:
            _fetch_attempt_owned("a1", None, None)       # NO credential at all → 401
        assert e_none.value.status_code == 401


def test_fetch_attempt_owned_authed_requires_user_match():
    from routers.reading_student import _fetch_attempt_owned
    row = {"id": "a2", "user_id": "U1", "anon_id": None, "test_id": "t", "status": "submitted"}
    db = _DB({"reading_test_attempts": [row]})
    with patch("routers.reading_student.supabase_admin", db):
        assert _fetch_attempt_owned("a2", {"id": "U1"}, None)["id"] == "a2"
        with pytest.raises(HTTPException) as e1:
            _fetch_attempt_owned("a2", {"id": "U2"}, None)       # wrong user
        assert e1.value.status_code == 403
        with pytest.raises(HTTPException) as e2:
            _fetch_attempt_owned("a2", None, "anything")         # anon can't claim an authed attempt
        assert e2.value.status_code == 403


# ── anonymous review gated by anon_id (other anon_id → 403) ────────────

def test_share_review_gated_by_anon_id_and_reveals_solution_to_owner():
    attempt_id = "11111111-1111-4111-8111-111111111102"
    attempt = {
        "id": attempt_id, "user_id": None, "anon_id": "SECRET", "test_id": "t-uuid",
        "status": "submitted", "score": 0, "band_estimate": 4.0,
        "skill_breakdown": {}, "answers": [],
        "grading_details": [{"q_num": 1, "correct": False, "passage_order": 1}],
    }
    db = _DB({
        "reading_test_attempts": [attempt],
        "reading_tests":     [{"test_id": "T1", "title": "Mock", "module": "academic"}],
        "reading_passages":  [{"id": "p1", "slug": "s", "title": "t",
                               "body_markdown": "b", "passage_order": 1, "metadata": {}}],
        "reading_questions": [_question_with_solution()],
    })
    with patch("routers.reading_student.supabase_admin", db):
        bad = _client().get(f"/api/reading/test/attempts/{attempt_id}/review",
                            headers={"X-Reading-Anon": "OTHER"})
        ok = _client().get(f"/api/reading/test/attempts/{attempt_id}/review",
                           headers={"X-Reading-Anon": "SECRET"})
    assert bad.status_code == 403                       # foreign anon_id can't review
    assert ok.status_code == 200
    assert "SECRET_SOLUTION_STEP" in ok.text            # solution revealed post-submit to the owner


# ── admin: generate / rotate / revoke the share link ───────────────────

def test_admin_share_generate_writes_token_and_preserves_metadata():
    db = _DB({"reading_tests": [{"id": "t-uuid", "metadata": {"translation_vi": "keep me"}}]})
    with patch("routers.admin_reading.require_admin", new=AsyncMock(return_value=_ADMIN)), \
         patch("routers.admin_reading.supabase_admin", db):
        r = _client().post("/admin/reading/content/tests/T1/share",
                           headers=_ADMIN_AUTH, json={"expires_in_days": 14})
    assert r.status_code == 200
    share = r.json()["share"]
    assert share["token"] and share["expires_in_days"] == 14
    written = [p for (t, p) in db.updates if t == "reading_tests"][0]["metadata"]
    assert written["share"]["token"] == share["token"]
    assert written["translation_vi"] == "keep me"       # other metadata preserved


def test_admin_share_rotation_replaces_token_old_dies():
    db = _DB({"reading_tests": [{"id": "t-uuid", "metadata": {"share": {"token": "OLD"}}}]})
    with patch("routers.admin_reading.require_admin", new=AsyncMock(return_value=_ADMIN)), \
         patch("routers.admin_reading.supabase_admin", db):
        r = _client().post("/admin/reading/content/tests/T1/share",
                           headers=_ADMIN_AUTH, json={"expires_in_days": 7})
    new_token = r.json()["share"]["token"]
    assert new_token != "OLD"                            # fresh token
    written = [p for (t, p) in db.updates if t == "reading_tests"][0]["metadata"]
    assert written["share"]["token"] == new_token        # only the new token survives (old dies)


def test_admin_share_revoke_drops_share():
    db = _DB({"reading_tests": [{"id": "t-uuid", "metadata": {"share": {"token": "OLD"}, "x": 1}}]})
    with patch("routers.admin_reading.require_admin", new=AsyncMock(return_value=_ADMIN)), \
         patch("routers.admin_reading.supabase_admin", db):
        r = _client().post("/admin/reading/content/tests/T1/share",
                           headers=_ADMIN_AUTH, json={"revoke": True})
    assert r.status_code == 200 and r.json()["share"] is None
    written = [p for (t, p) in db.updates if t == "reading_tests"][0]["metadata"]
    assert "share" not in written and written["x"] == 1  # share gone, rest preserved


def test_admin_share_requires_admin():
    assert _client().post("/admin/reading/content/tests/T1/share",
                          json={"expires_in_days": 7}).status_code == 401


def test_admin_share_rejects_out_of_range_days():
    db = _DB({"reading_tests": [{"id": "t-uuid", "metadata": {}}]})
    with patch("routers.admin_reading.require_admin", new=AsyncMock(return_value=_ADMIN)), \
         patch("routers.admin_reading.supabase_admin", db):
        r = _client().post("/admin/reading/content/tests/T1/share",
                           headers=_ADMIN_AUTH, json={"expires_in_days": 999})
    assert r.status_code == 422
