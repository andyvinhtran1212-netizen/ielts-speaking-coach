"""W-4 — /instructor/* cross-tenant isolation MATRIX + meta-gate + grep-test.

The merge-gate against OWASP #1 (cross-tenant leak). Two instructors A and B each
own a full resource set; authed-as-B must NOT read or write ANY of A's objects.

  • MATRIX: every /instructor/* route, B-on-A → 403 / 404 / empty (read + write).
  • META-GATE: every /instructor/* route in the live app MUST appear in the
    ROUTES registry (⇒ has isolation coverage) — a new untested route fails CI.
  • GREP-TEST: routers/instructor.py never touches a registry owner-table via
    supabase_admin directly (must go through the accessor).
  • Plus: claim-time essay-owner check, essay-ownership-scoped queue, write-leaves-
    A-unchanged, PermissionError→403 (generic), require_instructor gate.

A *filtering* fake Supabase is used so .eq/.in_/.is_ actually scope rows — an
accessor that forgot its owner filter would FAIL these tests.
"""

from __future__ import annotations

from tests._route_inventory import iter_app_routes
import contextlib
import re
import uuid
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest
from fastapi.testclient import TestClient

import instructor_give_fake


# ── valid-UUID fixtures (routes type ids as UUID — keep that strong typing) ───

def _u(n: int) -> str:
    return f"00000000-0000-0000-0000-{n:012d}"

A, B = _u(1), _u(2)
PA, PB = _u(11), _u(12)        # prompts
AA, AB = _u(21), _u(22)        # assignments
CA, CB = _u(31), _u(32)        # cohorts
SA, SB = _u(41), _u(42)        # students
EA, EB = _u(51), _u(52)        # essays
RA, RB = _u(61), _u(62)        # reviews
KA, KB = _u(71), _u(72)        # access codes (issued_by)
ADM = _u(80)                   # an admin (impersonation tests)
SU  = _u(81)                   # a non-instructor user (role=student)


# ── filtering fake supabase ──────────────────────────────────────────────────

class _Result:
    def __init__(self, data):
        self.data = data


class _Q:
    def __init__(self, table, store):
        self.table = table
        self.store = store
        self._filters: list = []
        self._op = "select"
        self._payload = None
        self._neg = False

    @property
    def not_(self):
        self._neg = True
        return self

    def select(self, *c, **k): self._op = "select"; return self
    def insert(self, p): self._op = "insert"; self._payload = p; return self
    def update(self, p): self._op = "update"; self._payload = p; return self
    def delete(self): self._op = "delete"; return self
    def eq(self, c, v): self._filters.append(("eq", c, v)); return self
    def neq(self, c, v): self._filters.append(("neq", c, v)); return self
    def gte(self, c, v): self._filters.append(("gte", c, v)); return self
    def lt(self, c, v): self._filters.append(("lt", c, v)); return self
    def in_(self, c, vals): self._filters.append(("in", c, [str(x) for x in vals])); return self
    def is_(self, c, v):
        neg, self._neg = self._neg, False
        self._filters.append(("notis" if neg else "is", c, v)); return self
    def limit(self, *a, **k): return self
    def order(self, *a, **k): return self
    def range(self, *a, **k): return self

    def _match(self, row):
        for op, c, v in self._filters:
            if "->>" in c:   # PostgREST JSON path `col->>key`
                col, key = c.split("->>", 1)
                rv = (row.get(col) or {}).get(key)
            else:
                rv = row.get(c)
            if op == "eq" and str(rv) != str(v): return False
            if op == "neq" and str(rv) == str(v): return False
            if op == "in" and str(rv) not in v: return False
            if op == "is" and v == "null" and rv is not None: return False
            if op == "notis" and v == "null" and rv is None: return False
            if op == "gte" and (rv is None or str(rv) < str(v)): return False
            if op == "lt" and (rv is None or str(rv) >= str(v)): return False
        return True

    def execute(self):
        rows = self.store.setdefault(self.table, [])
        if self._op == "insert":
            items = self._payload if isinstance(self._payload, list) else [self._payload]
            created = []
            for it in items:
                r = dict(it)
                r.setdefault("id", _u(900 + len(rows) + len(created)))
                created.append(r)
            rows.extend(created)
            return _Result([dict(r) for r in created])
        matched = [r for r in rows if self._match(r)]
        if self._op == "select":
            return _Result([dict(r) for r in matched])
        if self._op == "update":
            for r in matched:
                r.update(self._payload)
            return _Result([dict(r) for r in matched])
        if self._op == "delete":
            self.store[self.table] = [r for r in rows if not self._match(r)]
            return _Result([dict(r) for r in matched])
        return _Result([])


class _FakeSB:
    def __init__(self, store):
        self.store = store

    def table(self, name):
        return _Q(name, self.store)

    def rpc(self, name, params):
        # INSTRUCTORGIVE-0044: the give routes write through mig 360's RPC.
        return instructor_give_fake.rpc(self, name, params)


def _rid() -> str:
    """A fresh give request_id (INSTRUCTORGIVE-0044)."""
    return str(uuid.uuid4())


def _seed():
    return {
        "users": [{"id": A, "role": "instructor"}, {"id": B, "role": "instructor"},
                  {"id": ADM, "role": "admin"}, {"id": SU, "role": "student"}],
        "writing_prompts": [
            {"id": PA, "created_by": A, "title": "A", "task_type": "task2", "prompt_text": "x"},
            {"id": PB, "created_by": B, "title": "B", "task_type": "task2", "prompt_text": "y"},
        ],
        "writing_assignments": [
            {"id": AA, "assigned_by": A, "essay_id": EA, "student_id": SA, "prompt_id": PA, "cohort_id": CA},
            {"id": AB, "assigned_by": B, "essay_id": EB, "student_id": SB, "prompt_id": PB, "cohort_id": CB},
        ],
        "cohorts": [
            {"id": CA, "created_by": A, "name": "Lop A", "instructor_id": A},
            {"id": CB, "created_by": B, "name": "Lop B", "instructor_id": B},
        ],
        # G09-T24/T03: class membership drives the shared staff scope.
        "student_cohort_memberships": [
            {"id": _u(91), "student_id": SA, "cohort_id": CA, "is_active": True},
            {"id": _u(92), "student_id": SB, "cohort_id": CB, "is_active": True},
        ],
        "students": [
            {"id": SA, "instructor_id": A, "cohort_id": CA, "full_name": "SA", "student_code": "SA", "user_id": None},
            {"id": SB, "instructor_id": B, "cohort_id": CB, "full_name": "SB", "student_code": "SB", "user_id": None},
        ],
        "writing_essays": [
            {"id": EA, "student_id": SA, "status": "graded", "deleted_at": None,
             "analysis_level": 3, "task_type": "task2", "created_at": "2026-01-01T00:00:00Z"},
            {"id": EB, "student_id": SB, "status": "graded", "deleted_at": None,
             "analysis_level": 3, "task_type": "task2", "created_at": "2026-01-01T00:00:00Z"},
        ],
        "writing_feedback": [],
        "access_codes": [
            {"id": KA, "issued_by": A, "code": "AAAA-AAAA", "is_used": False, "grants_role": None},
            {"id": KB, "issued_by": B, "code": "BBBB-BBBB", "is_used": False, "grants_role": None},
        ],
        "access_code_audit": [],
        "governance_audit": [],
        "instructor_reviews": [
            {"id": RA, "essay_id": EA, "status": "queued", "claimed_by": None,
             "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z"},
            {"id": RB, "essay_id": EB, "status": "queued", "claimed_by": None,
             "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z"},
        ],
    }


# ── route registry (drives matrix + meta-gate) ───────────────────────────────
# (method, path, kind, a_id, body, a_marker)
ROUTES = [
    ("GET",    "/instructor/prompts",                  "list",   None, None, PA),
    ("POST",   "/instructor/prompts",                  "create", None, {"title": "t", "task_type": "task2", "prompt_text": "p"}, None),
    ("GET",    "/instructor/prompts/{id}",             "read1",  PA, None, None),
    ("PATCH",  "/instructor/prompts/{id}",             "write1", PA, {"title": "hacked"}, None),
    ("DELETE", "/instructor/prompts/{id}",             "write1", PA, None, None),
    ("GET",    "/instructor/assignments",              "list",   None, None, AA),
    ("GET",    "/instructor/assignments/{id}",         "read1",  AA, None, None),
    ("PATCH",  "/instructor/assignments/{id}",         "write1", AA, {"instructions": "hacked"}, None),
    ("DELETE", "/instructor/assignments/{id}",         "write1", AA, None, None),
    ("POST",   "/instructor/assignments",              "action", None, {"request_id": _rid(), "prompt_id": PA, "student_id": SA}, None),
    ("POST",   "/instructor/assignments/fan-out",      "action", None, {"request_id": _rid(), "prompt_ids": [PA], "cohort_id": CA}, None),
    ("POST",   "/instructor/assignments/duplicates-preview", "action", None, {"prompt_ids": [PA], "cohort_id": CA}, None),
    ("GET",    "/instructor/essays",                   "list",   None, None, EA),
    ("GET",    "/instructor/essays/{id}",              "read1",  EA, None, None),
    ("PATCH",  "/instructor/essays/{id}/feedback",     "write1", EA, {"overall_band": 6}, None),
    ("PATCH",  "/instructor/essays/{id}/instructor-note", "write1", EA, {"instructor_note": "hacked"}, None),
    ("GET",    "/instructor/essays/{id}/status",        "read1",  EA, None, None),
    ("GET",    "/instructor/essays/{id}/render",        "read1",  EA, None, None),
    ("GET",    "/instructor/essays/{id}/export.docx",   "read1",  EA, None, None),
    ("GET",    "/instructor/essays/{id}/versions",      "read1",  EA, None, None),
    ("POST",   "/instructor/essays/{id}/compose",       "action", EA,
        {"base_version": 1, "mainCriterion": 1, "coherenceCohesion": 1,
         "lexicalResource": 1, "grammaticalRange": 1}, None),
    ("POST",   "/instructor/essays/{id}/regrade",       "action", EA, None, None),
    ("POST",   "/instructor/essays/{id}/revoke-delivery", "action", EA, None, None),
    ("GET",    "/instructor/cohorts",                  "list",   None, None, CA),
    ("POST",   "/instructor/cohorts",                  "create", None, {"name": "newlop"}, None),
    ("GET",    "/instructor/cohorts/{id}",             "read1",  CA, None, None),
    ("GET",    "/instructor/codes",                    "list",   None, None, KA),
    ("POST",   "/instructor/codes",                    "create", None, {}, None),
    ("GET",    "/instructor/students",                 "list",   None, None, SA),
    ("GET",    "/instructor/students/{id}",            "read1",  SA, None, None),
    ("GET",    "/instructor/students/{id}/summary",     "read1",  SA, None, None),
    ("GET",    "/instructor/reviews/queue",            "list",   None, None, RA),
    ("POST",   "/instructor/reviews/{id}/claim",       "action", RA, None, None),
    ("POST",   "/instructor/reviews/{id}/release",     "action", RA, None, None),
    ("POST",   "/instructor/reviews/{id}/deliver",     "action", RA,
        {"essay_id": EA, "instructor_note": "teacher note"}, None),
    # G09-T03: learner detail through services/staff_scope (path param is {ref}).
    ("GET",    "/instructor/learners/{id}",            "read1",  f"s-{SA}", None, None),
    # G09-T05: quick search through services/staff_scope; a_id is the query.
    ("POST",   "/instructor/search",                   "search", "SA", None, None),
    # G09-T06: Việc của tôi through services/staff_scope.
    ("GET",    "/instructor/attention",                "attention", None, None, None),
]


def _norm(path: str) -> str:
    return re.sub(r"\{[^}]+\}", "{}", path)


@contextlib.contextmanager
def _as(me, store):
    fake = _FakeSB(store)
    targets = [
        "routers.instructor.supabase_admin",
        "services.instructor_access.supabase_admin",
        "services.essay_service.supabase_admin",
        "services.instructor_workflow.supabase_admin",
        "services.staff_scope.supabase_admin",
        "services.admin_learner_directory.supabase_admin",
        "services.learner_attention.supabase_admin",
        "services.ops_thresholds.supabase_admin",
        "services.admin_search.supabase_admin",
        "services.staff_attention.supabase_admin",
        "services.test_data_visibility.supabase_admin",
    ]

    async def role_row(uid):
        return _Result([{"role": u["role"]} for u in store["users"] if u["id"] == uid])

    with contextlib.ExitStack() as es:
        es.enter_context(patch("routers.instructor.require_instructor",
                               new=AsyncMock(return_value={"id": me})))
        es.enter_context(patch("services.staff_scope.require_instructor",
                               new=AsyncMock(return_value={"id": me})))
        es.enter_context(patch("services.staff_scope._staff_role_row", new=role_row))
        for t in targets:
            es.enter_context(patch(t, fake))
        from main import app
        yield TestClient(app), store


def _call(client, method, path, a_id, body):
    if path.endswith("/search"):
        return client.request(method, path, json={"q": a_id}, headers={"Authorization": "Bearer x"})
    if a_id and "{id}" in path:
        path = path.replace("{id}", a_id)
    return client.request(method, path, json=body, headers={"Authorization": "Bearer x"})


# ── META-GATE ────────────────────────────────────────────────────────────────

def test_meta_gate_every_instructor_route_has_isolation_coverage():
    from main import app
    registry = {(m, _norm(p)) for (m, p, *_rest) in ROUTES}
    live = set()
    for r in iter_app_routes(app):
        path = getattr(r, "path", "")
        if not path.startswith("/instructor"):
            continue
        for m in (getattr(r, "methods", None) or set()):
            if m in ("HEAD", "OPTIONS"):
                continue
            live.add((m, _norm(path)))
    missing = live - registry
    assert not missing, f"/instructor routes WITHOUT isolation coverage (add to ROUTES + matrix): {missing}"
    stale = registry - live
    assert not stale, f"ROUTES entries with no live route (stale): {stale}"


# ── GREP-TEST ────────────────────────────────────────────────────────────────

def test_grep_no_direct_supabase_admin_on_owner_tables():
    from services.instructor_access import _OWNER_COLUMNS
    src = (Path(__file__).parent.parent / "routers" / "instructor.py").read_text(encoding="utf-8")
    for table in _OWNER_COLUMNS:
        bad = re.search(rf"supabase_admin\s*\.\s*table\(\s*['\"]{re.escape(table)}['\"]", src)
        assert not bad, f"routers/instructor.py touches owner-table {table!r} via supabase_admin — use the accessor"


# ── MATRIX: B-on-A → 403 / 404 / empty (read + write) ───────────────────────

@pytest.mark.parametrize("method,path,kind,a_id,body,a_marker", ROUTES,
                         ids=[f"{m}:{p}" for (m, p, *_r) in ROUTES])
def test_matrix_B_cannot_touch_A(method, path, kind, a_id, body, a_marker):
    store = _seed()
    with _as(B, store) as (client, st):
        resp = _call(client, method, path, a_id, body)

    if kind == "create":
        assert resp.status_code in (200, 201), resp.text   # self-owned creation
        return

    if kind == "search":
        _assert_search_hides_a(resp)
        return

    if kind == "attention":
        _assert_attention_hides_a(resp)
        return

    if kind == "list":
        assert resp.status_code == 200, resp.text
        ids = {row.get("id") for row in resp.json()}
        assert a_marker not in ids, f"LEAK: B's {path} returned A's object {a_marker}"
        return

    # read1 / write1 / action on an A-owned object → blocked.
    assert resp.status_code in (403, 404), f"{method} {path} on A-object returned {resp.status_code}: {resp.text}"

    if kind in ("write1", "action") and a_id in (PA, AA, CA):
        table = {PA: "writing_prompts", AA: "writing_assignments", CA: "cohorts"}[a_id]
        still = [r for r in store[table] if r["id"] == a_id]
        assert still, f"LEAK: B's {method} {path} deleted A's row"
        assert "hacked" not in str(still[0]), f"LEAK: B mutated A's row"


def test_matrix_B_sees_own_objects():
    """Sanity: scoping isn't 'block everything' — B sees B's own list rows."""
    store = _seed()
    with _as(B, store) as (client, _st):
        for path, marker in [("/instructor/prompts", PB), ("/instructor/cohorts", CB),
                             ("/instructor/students", SB), ("/instructor/assignments", AB)]:
            r = client.get(path, headers={"Authorization": "Bearer x"})
            assert r.status_code == 200, r.text
            assert marker in {row.get("id") for row in r.json()}, f"{path} missing B's own"


def test_teacher_reads_a_learner_of_their_own_class():
    """G09-T03: the learner route is not "block everything" either."""
    store = _seed()
    with _as(B, store) as (client, _st):
        r = client.get(f"/instructor/learners/s-{SB}", headers={"Authorization": "Bearer x"})
    assert r.status_code == 200, r.text
    assert r.json()["summary"]["name"] == "SB" and r.json()["canonical_ref"] == f"s-{SB}"


def _assert_search_hides_a(resp):
    assert resp.status_code == 200, resp.text
    body = resp.json()
    text = str(body)
    for marker in ("SA", "Lop A", EA, CA, SA):
        assert marker not in text, f"LEAK: B's /instructor/search returned A's {marker}"
    assert set(body) == {"learners", "classes", "submissions", "sources_failed", "unavailable"}
    assert body["sources_failed"] == []


def _assert_attention_hides_a(resp):
    assert resp.status_code == 200, resp.text
    body = resp.json()
    text = str(body)
    for marker in ("Lop A", EA, CA, SA, RA):
        assert marker not in text, f"LEAK: B's /instructor/attention returned A's {marker}"
    assert "ops_week" not in body and "feedback_open" not in body["queues"]
    # B's own graded essay is B's to review; A's is not counted.
    assert body["queues"]["writing_review"]["count"] == 1


def test_search_teacher_of_class_b_gets_nothing_from_class_a():
    """G09-T05 (FR-102): a learner, class and essay of class A stay out of
    class B's teacher's search, and B still finds their own."""
    store = _seed()
    # Both essays are class work (writing_assignments.cohort_id).
    for row, cohort in zip(store["writing_assignments"], (CA, CB)):
        row["cohort_id"] = cohort
    with _as(B, store) as (client, _st):
        for q in ("SA", "lop", "sb"):
            r = client.post("/instructor/search", json={"q": q}, headers={"Authorization": "Bearer x"})
            _assert_search_hides_a(r)
        own = client.post("/instructor/search", json={"q": "sb"}, headers={"Authorization": "Bearer x"}).json()
        lop = client.post("/instructor/search", json={"q": "lop"}, headers={"Authorization": "Bearer x"}).json()
    assert [row["title"] for row in own["learners"]] == ["SB"]
    assert [row["href"] for row in own["submissions"]] == [f"/instructor/grade?essay_id={EB}"]
    assert [row["title"] for row in lop["classes"]] == ["Lop B"]


def test_search_teacher_without_a_class_gets_empty_groups_not_403():
    store = _seed()
    store["users"].append({"id": _u(3), "role": "instructor"})
    with _as(_u(3), store) as (client, _st):
        for q in ("SA", "SB", "lop"):
            r = client.post("/instructor/search", json={"q": q}, headers={"Authorization": "Bearer x"})
            assert r.status_code == 200, r.text
            body = r.json()
            assert body["learners"] == body["classes"] == body["submissions"] == [], body
            assert body["sources_failed"] == []


# ── focused: queue scoping + claim-time essay-owner + 403 shape ──────────────

def test_reviews_queue_scoped_to_owned_essays():
    store = _seed()
    with _as(B, store) as (client, _st):
        r = client.get("/instructor/reviews/queue", headers={"Authorization": "Bearer x"})
    assert r.status_code == 200, r.text
    ids = {(item.get("review_id") or item.get("id")) for item in r.json()}
    assert RA not in ids, "LEAK: B's queue shows A's review (essay eA)"


def test_claim_non_owned_review_is_403_and_not_claimed():
    store = _seed()
    with _as(B, store) as (client, st):
        r = client.post(f"/instructor/reviews/{RA}/claim", headers={"Authorization": "Bearer x"})
    assert r.status_code == 403, r.text
    assert r.json()["detail"] == "Bạn không có quyền với tài nguyên này."   # generic, no object name
    assert st["instructor_reviews"][0]["claimed_by"] is None                 # A's review untouched


def test_claim_owned_review_succeeds():
    store = _seed()
    with _as(B, store) as (client, st):
        r = client.post(f"/instructor/reviews/{RB}/claim", headers={"Authorization": "Bearer x"})
    assert r.status_code == 200, r.text
    assert st["instructor_reviews"][1]["claimed_by"] == B


def test_fan_out_cross_owner_prompt_is_403():
    store = _seed()
    with _as(B, store) as (client, _st):
        r = client.post("/instructor/assignments/fan-out",
                        json={"request_id": _rid(), "prompt_ids": [PA], "cohort_id": CA},
                        headers={"Authorization": "Bearer x"})
    assert r.status_code == 403, r.text


# ── BL-18: re-give preview (read-only, same overlap as the fan-out warning) ───

def test_duplicates_preview_reports_class_members_who_already_hold_the_prompt():
    store = _seed()
    before = [dict(r) for r in store["writing_assignments"]]
    with _as(A, store) as (client, st):
        r = client.post("/instructor/assignments/duplicates-preview",
                        json={"prompt_ids": [PA], "cohort_id": CA},
                        headers={"Authorization": "Bearer x"})
    assert r.status_code == 200, r.text
    # SA (class CA) already holds PA via assignment AA.
    assert r.json() == {"student_count": 1, "duplicate_student_ids": [SA]}
    assert st["writing_assignments"] == before          # preview writes nothing


def test_duplicates_preview_matches_the_fan_out_duplicates_warning():
    store = _seed()
    with _as(A, store) as (client, _st):
        preview = client.post("/instructor/assignments/duplicates-preview",
                              json={"prompt_ids": [PA], "cohort_id": CA},
                              headers={"Authorization": "Bearer x"}).json()
        given = client.post("/instructor/assignments/fan-out",
                            json={"request_id": _rid(), "prompt_ids": [PA], "cohort_id": CA},
                            headers={"Authorization": "Bearer x"})
    assert given.status_code == 201, given.text
    assert preview["duplicate_student_ids"] == given.json()["duplicates_warning"]
    assert preview["student_count"] == given.json()["student_count"]


def test_duplicates_preview_counts_gives_from_other_assigners():
    """The fan-out warning reads every give (an admin's too), not only mine."""
    store = _seed()
    store["writing_assignments"] = [{"id": AB, "assigned_by": ADM, "student_id": SA, "prompt_id": PA}]
    with _as(A, store) as (client, _st):
        r = client.post("/instructor/assignments/duplicates-preview",
                        json={"prompt_ids": [PA], "cohort_id": CA},
                        headers={"Authorization": "Bearer x"})
    assert r.status_code == 200, r.text
    assert r.json()["duplicate_student_ids"] == [SA]


def test_duplicates_preview_with_no_prior_give_is_empty():
    store = _seed()
    store["writing_assignments"] = []
    with _as(A, store) as (client, _st):
        r = client.post("/instructor/assignments/duplicates-preview",
                        json={"prompt_ids": [PA], "cohort_id": CA},
                        headers={"Authorization": "Bearer x"})
    assert r.status_code == 200, r.text
    assert r.json() == {"student_count": 1, "duplicate_student_ids": []}


# ── W-05: an ADMIN teaching from /instructor gets the instructor grade loop ────
#
# Staging bug: a users.role='admin' teacher fanned out from /instructor; the
# student's essay graded 'standard' (tier keyed on role only) → no review row →
# "Chấm bài" empty while the matrix said "Đã nộp".

CADM, PADM, SADM, EADM = _u(131), _u(111), _u(141), _u(151)


def _seed_admin_teacher():
    store = _seed()
    store["cohorts"].append({"id": CADM, "created_by": ADM, "name": "Lop ADM"})
    store["writing_prompts"].append(
        {"id": PADM, "created_by": ADM, "title": "ADM", "task_type": "task2", "prompt_text": "z"})
    store["students"].append(
        {"id": SADM, "instructor_id": ADM, "cohort_id": CADM, "full_name": "SADM",
         "student_code": "SADM", "user_id": None})
    store["writing_essays"].append(
        {"id": EADM, "student_id": SADM, "status": "graded", "deleted_at": None,
         "analysis_level": 3, "task_type": "task2", "created_at": "2026-01-01T00:00:00Z"})
    store["writing_assignment_requests"] = []
    return store


class _ReviewDefaultsSB(_FakeSB):
    """Applies instructor_reviews' DB column defaults on insert (the plain fake
    stores the payload verbatim; create_review's model needs the timestamps)."""

    def table(self, name):
        q = _Q(name, self.store)
        if name == "instructor_reviews":
            insert = q.insert
            q.insert = lambda p: insert({
                "claimed_by": None, "created_at": "2026-01-02T00:00:00Z",
                "updated_at": "2026-01-02T00:00:00Z", **p,
            })
        return q


def _tier_for(store, assignment):
    from routers import writing_student
    with patch("routers.writing_student.supabase_admin", _FakeSB(store)):
        return writing_student._assignment_grading_tier(assignment)


@pytest.mark.parametrize("path,body", [
    ("/instructor/assignments/fan-out", {"request_id": _rid(), "prompt_ids": [PADM], "cohort_id": CADM}),
    ("/instructor/assignments", {"request_id": _rid(), "prompt_id": PADM, "student_id": SADM}),
])
def test_w05_admin_role_instructor_give_grades_instructor_and_reaches_queue(path, body):
    store = _seed_admin_teacher()
    with _as(ADM, store) as (client, st):
        r = client.post(path, json=body, headers={"Authorization": "Bearer x"})
        assert r.status_code == 201, r.text
        rows = [w for w in st["writing_assignments"] if w["assigned_by"] == ADM]
        assert len(rows) == 1 and rows[0]["student_id"] == SADM
        # INSTRUCTORGIVE-0044: the /instructor receipt goes to its own ledger,
        # never to the admin-tools ledger that W-05 reads as "admin tools".
        assert st["writing_assignment_requests"] == []
        assert [q["assigned_by"] for q in st["instructor_writing_assignment_requests"]] == [ADM]

        # Submit-time tier: role is 'admin', but the give came from /instructor.
        assert _tier_for(st, rows[0]) == "instructor"

        # Grade hook (tier == INSTRUCTOR) → review row → this admin's queue.
        rows[0]["essay_id"] = EADM
        from services import instructor_workflow
        with patch("services.instructor_workflow.supabase_admin", _ReviewDefaultsSB(st)):
            instructor_workflow.create_review(EADM)
        q = client.get("/instructor/reviews/queue", headers={"Authorization": "Bearer x"})
    assert q.status_code == 200, q.text
    assert EADM in {item["essay_id"] for item in q.json()}


def test_w05_admin_tools_give_stays_standard():
    """Admin writing tools (idempotent RPC → receipt with the group_id) keep the
    standard path even for the admin's own class; so does the late-joiner copy
    (same assignment_group_id)."""
    store = _seed_admin_teacher()
    group = _u(990)
    store["writing_assignment_requests"].append(
        {"id": _u(991), "assigned_by": ADM, "receipt": {"group_id": group}})
    give = {"id": _u(992), "assigned_by": ADM, "student_id": SADM,
            "cohort_id": CADM, "assignment_group_id": group}
    assert _tier_for(store, give) == "standard"


def test_w05_role_instructor_unchanged():
    store = _seed()
    assert _tier_for(store, {"id": AA, "assigned_by": A, "student_id": SA}) == "instructor"
    # role instructor does not depend on ownership/receipt lookups at all
    assert _tier_for(store, {"id": AA, "assigned_by": A}) == "instructor"


# ── require_instructor gate (defense — W-2 covers depth) ─────────────────────

def test_non_instructor_blocked():
    import asyncio
    from fastapi import HTTPException
    from routers.admin import require_instructor

    fake = _FakeSB({"users": [{"id": "u", "role": "student"}]})
    with patch("routers.admin.get_supabase_user", new=AsyncMock(return_value={"id": "u"})), \
         patch("routers.admin.supabase_admin", fake):
        with pytest.raises(HTTPException) as ei:
            asyncio.new_event_loop().run_until_complete(require_instructor("Bearer x"))
    assert ei.value.status_code == 403


# ── W-6a: AI-immutability + teacher-comment + Bucket-C owner-success ──────────

def test_feedback_route_rejects_ai_edit_immutability():
    """Even the OWNER (and API-direct) cannot mutate AI feedback → 403."""
    store = _seed()
    with _as(A, store) as (client, st):
        r = client.patch(f"/instructor/essays/{EA}/feedback",
                         json={"overall_band": 9}, headers={"Authorization": "Bearer x"})
    assert r.status_code == 403, r.text
    assert "bất biến" in r.json()["detail"]
    # AI feedback untouched (no admin_edits_json written).
    assert "admin_edits_json" not in st["writing_essays"][0]


def test_instructor_note_sets_teacher_comment_without_touching_ai():
    """Teacher-comment writes instructor_note (student-visible) + graded→reviewed,
    and leaves AI feedback (admin_edits_json) untouched (immutable)."""
    store = _seed()
    with _as(A, store) as (client, st):
        r = client.patch(f"/instructor/essays/{EA}/instructor-note",
                         json={"instructor_note": "Good intro, fix conclusion."},
                         headers={"Authorization": "Bearer x"})
    assert r.status_code == 200, r.text
    row = [e for e in st["writing_essays"] if e["id"] == EA][0]
    assert row["instructor_note"] == "Good intro, fix conclusion."
    assert row["status"] == "reviewed"                 # graded → reviewed
    assert "admin_edits_json" not in row               # AI untouched


def test_revoke_owner_delivered_to_reviewed():
    store = _seed()
    store["writing_essays"][0]["status"] = "delivered"   # EA delivered
    with _as(A, store) as (client, st):
        r = client.post(f"/instructor/essays/{EA}/revoke-delivery",
                        headers={"Authorization": "Bearer x"})
    assert r.status_code == 200, r.text
    assert [e for e in st["writing_essays"] if e["id"] == EA][0]["status"] == "reviewed"


def test_regrade_owner_preserves_teacher_comment():
    """Regrade clears AI/admin_edits → status grading, but PRESERVES instructor_note."""
    from unittest.mock import AsyncMock
    store = _seed()
    store["writing_essays"][0]["instructor_note"] = "keep me"   # teacher-comment
    with _as(A, store) as (client, st), \
         patch("services.essay_service._bg_grade_essay", new=AsyncMock()):
        r = client.post(f"/instructor/essays/{EA}/regrade",
                        json={"analysis_level": 5}, headers={"Authorization": "Bearer x"})
    assert r.status_code == 202, r.text
    row = [e for e in st["writing_essays"] if e["id"] == EA][0]
    assert row["status"] == "grading"
    assert row["analysis_level"] == 5
    assert row.get("instructor_note") == "keep me"     # teacher-comment survives regrade
    assert row.get("admin_edits_json") is None         # AI edits cleared
    # Fix-3 (D1) — regrade audit fields bumped so the #regraded metric counts
    # instructor regrades, attributed to the GV. (AI/comment untouched above.)
    assert row.get("regrade_count") == 1               # 0/absent → 1
    assert row.get("last_regraded_by") == A            # attributed to this instructor
    assert row.get("last_regraded_at")                 # stamped


# ── W-6b-1: /instructor/codes (student-enroll only) ──────────────────────────

def test_codes_list_scoped_to_me():
    store = _seed()
    with _as(B, store) as (client, _st):
        r = client.get("/instructor/codes", headers={"Authorization": "Bearer x"})
    assert r.status_code == 200, r.text
    ids = {row.get("id") for row in r.json()}
    assert KA not in ids and KB in ids        # B sees only B's codes


def test_mint_code_stamps_issued_by_caller_grants_role_null():
    store = _seed()
    with _as(B, store) as (client, st):
        r = client.post("/instructor/codes", json={"count": 1}, headers={"Authorization": "Bearer x"})
    assert r.status_code == 201, r.text
    minted = [c for c in st["access_codes"] if c.get("issued_by") == B and c["id"] not in (KA, KB)]
    assert len(minted) == 1
    assert minted[0].get("grants_role") is None        # student-enroll only
    assert minted[0]["issued_by"] == B                 # from auth-context, not body
    assert "all" not in minted[0]["permissions"] and "admin" not in minted[0]["permissions"]


def test_mint_code_rejects_grants_role_escalation():
    store = _seed()
    before = len(store["access_codes"])
    with _as(B, store) as (client, st):
        r = client.post("/instructor/codes", json={"grants_role": "instructor"},
                        headers={"Authorization": "Bearer x"})
    assert r.status_code == 403, r.text
    assert len(st["access_codes"]) == before           # nothing minted
    rej = [a for a in st["access_code_audit"] if a["action"] == "code_mint_escalation_rejected"]
    assert len(rej) == 1


def test_mint_code_rejects_cross_tenant_cohort():
    store = _seed()
    before = len(store["access_codes"])
    with _as(B, store) as (client, st):
        r = client.post("/instructor/codes", json={"cohort_id": CA},   # A's cohort
                        headers={"Authorization": "Bearer x"})
    assert r.status_code == 403, r.text
    assert len(st["access_codes"]) == before           # nothing minted


def test_mint_code_allows_own_cohort():
    store = _seed()
    with _as(B, store) as (client, st):
        r = client.post("/instructor/codes", json={"cohort_id": CB},   # B's cohort
                        headers={"Authorization": "Bearer x"})
    assert r.status_code == 201, r.text
    minted = [c for c in st["access_codes"] if c.get("issued_by") == B and c.get("cohort_id") == CB]
    assert len(minted) == 1


# ── W-6b-2: assign (single + fan-out deadline) ───────────────────────────────

def test_assign_own_prompt_and_student_with_deadline():
    store = _seed()
    with _as(B, store) as (client, st):
        r = client.post("/instructor/assignments",
                        json={"request_id": _rid(), "prompt_id": PB, "student_id": SB,
                              "deadline": "2026-12-01T00:00:00+00:00"},
                        headers={"Authorization": "Bearer x"})
    assert r.status_code == 201, r.text
    rows = [a for a in st["writing_assignments"] if a.get("prompt_id") == PB and a.get("student_id") == SB]
    assert rows and rows[-1]["assigned_by"] == B           # stamped from auth-context
    assert rows[-1]["deadline"].startswith("2026-12-01")   # deadline persisted


def test_assign_single_student_persists_name():
    # W-06: the single-student give carries the label the student sees.
    store = _seed()
    with _as(B, store) as (client, st):
        r = client.post("/instructor/assignments",
                        json={"request_id": _rid(), "prompt_id": PB, "student_id": SB, "name": "Buổi 5 — Task 2"},
                        headers={"Authorization": "Bearer x"})
    assert r.status_code == 201, r.text
    rows = [a for a in st["writing_assignments"] if a.get("prompt_id") == PB and a.get("student_id") == SB]
    assert rows and rows[-1]["name"] == "Buổi 5 — Task 2"
    # /writing/dashboard renders `name` on group headers only, so a named
    # single give carries its own fresh group (never shared with another give).
    gid = rows[-1]["assignment_group_id"]
    assert gid and sum(a.get("assignment_group_id") == gid for a in st["writing_assignments"]) == 1


def test_assign_without_name_keeps_null_and_rejects_overlong_name():
    store = _seed()
    with _as(B, store) as (client, st):
        ok = client.post("/instructor/assignments", json={"request_id": _rid(), "prompt_id": PB, "student_id": SB},
                         headers={"Authorization": "Bearer x"})
        before = len(st["writing_assignments"])
        too_long = client.post("/instructor/assignments",
                               json={"request_id": _rid(), "prompt_id": PB, "student_id": SB, "name": "x" * 201},
                               headers={"Authorization": "Bearer x"})
        fan_too_long = client.post("/instructor/assignments/fan-out",
                                   json={"request_id": _rid(), "prompt_ids": [PB], "cohort_id": CB, "name": "x" * 201},
                                   headers={"Authorization": "Bearer x"})
    assert ok.status_code == 201, ok.text
    assert ok.json().get("name") is None
    assert ok.json().get("assignment_group_id") is None   # unnamed single give renders as before
    assert too_long.status_code == 422 and fan_too_long.status_code == 422
    assert len(st["writing_assignments"]) == before     # nothing inserted on 422


def test_fanout_persists_name_on_every_row():
    store = _seed()
    with _as(B, store) as (client, st):
        r = client.post("/instructor/assignments/fan-out",
                        json={"request_id": _rid(), "prompt_ids": [PB], "cohort_id": CB, "name": "Buổi 5"},
                        headers={"Authorization": "Bearer x"})
    assert r.status_code == 201, r.text
    group = r.json()["group_id"]
    created = [a for a in st["writing_assignments"] if a.get("assignment_group_id") == group]
    assert created and all(a["name"] == "Buổi 5" for a in created)


def test_assign_cross_tenant_student_403():
    store = _seed()
    with _as(B, store) as (client, st):
        r = client.post("/instructor/assignments",
                        json={"request_id": _rid(), "prompt_id": PB, "student_id": SA},   # B's prompt, A's student
                        headers={"Authorization": "Bearer x"})
    assert r.status_code == 403, r.text
    # B created nothing for A's student (the pre-existing seed row AA is A's own).
    assert not any(a.get("assigned_by") == B and a.get("student_id") == SA
                   for a in st["writing_assignments"])


def test_fanout_deadline_is_wired():
    store = _seed()
    with _as(B, store) as (client, st):
        r = client.post("/instructor/assignments/fan-out",
                        json={"request_id": _rid(), "prompt_ids": [PB], "cohort_id": CB,    # B's prompt + B's cohort
                              "deadline": "2026-11-15T00:00:00+00:00"},
                        headers={"Authorization": "Bearer x"})
    assert r.status_code == 201, r.text
    created = [a for a in st["writing_assignments"] if a.get("prompt_id") == PB and a.get("deadline")]
    assert created and created[0]["deadline"].startswith("2026-11-15")  # deadline now flows through fan-out


# ── W-8-core: impersonation (seam-3) — single override + mandatory audit ──────

def test_admin_impersonation_acts_as_target_and_audits_each_request():
    store = _seed()
    with _as(ADM, store) as (client, st):     # caller resolved to ADM (admin)
        r = client.get('/instructor/students?as_instructor=' + A,
                       headers={'Authorization': 'Bearer x'})
    assert r.status_code == 200, r.text
    ids = {row.get('id') for row in r.json()}
    assert SA in ids and SB not in ids        # sees A's roster (acting as A)
    aud = st['governance_audit']
    assert len(aud) == 1                       # EXACTLY one audit row per impersonated request
    assert aud[0]['action'] == 'impersonate'
    assert aud[0]['admin_id'] == ADM and aud[0]['target_instructor'] == A
    assert aud[0]['detail'] == '/instructor/students'   # forensic path


def test_non_admin_as_instructor_param_is_ignored_acts_as_self():
    store = _seed()
    with _as(B, store) as (client, st):       # caller is instructor B (not admin)
        r = client.get('/instructor/students?as_instructor=' + A,
                       headers={'Authorization': 'Bearer x'})
    assert r.status_code == 200, r.text        # NOT 500
    ids = {row.get('id') for row in r.json()}
    assert SB in ids and SA not in ids         # acted as SELF (B), not A
    assert st['governance_audit'] == []        # no impersonation → no audit


def test_admin_impersonate_non_instructor_403():
    store = _seed()
    with _as(ADM, store) as (client, st):
        r = client.get('/instructor/students?as_instructor=' + SU,   # SU = student role
                       headers={'Authorization': 'Bearer x'})
    assert r.status_code == 403, r.text
    assert st['governance_audit'] == []        # rejected → no audit


def test_admin_impersonate_missing_user_403():
    store = _seed()
    with _as(ADM, store) as (client, st):
        r = client.get('/instructor/students?as_instructor=' + _u(999),  # not in users
                       headers={'Authorization': 'Bearer x'})
    assert r.status_code == 403, r.text
    assert st['governance_audit'] == []


@pytest.mark.parametrize('query', ['as_instructor=', f'as_instructor={A}&as_instructor={B}'])
def test_admin_blank_or_duplicate_as_instructor_403(query):
    store = _seed()
    with _as(ADM, store) as (client, st):
        r = client.get('/instructor/students?' + query, headers={'Authorization': 'Bearer x'})
    assert r.status_code == 403, r.text
    assert st['governance_audit'] == []


@pytest.mark.parametrize('query', ['as_instructor=', f'as_instructor={A}&as_instructor={B}', f'as_instructor={A}'])
def test_role_lookup_failure_with_as_instructor_param_fails_closed_503(query):
    import routers.instructor as ins_r
    store = _seed()

    class _BoomTable:
        def select(self, *_a, **_k): return self
        def eq(self, *_a, **_k): return self
        def limit(self, *_a, **_k): return self
        def execute(self): raise RuntimeError('db unavailable')

    class _FailingRoleSB(_FakeSB):
        def table(self, name):
            if name == 'users':
                return _BoomTable()
            return super().table(name)

    with _as(ADM, store) as (client, st):
        with patch.object(ins_r, 'supabase_admin', _FailingRoleSB(store)):
            r = client.get('/instructor/students?' + query, headers={'Authorization': 'Bearer x'})
    assert r.status_code == 503, r.text
    assert st['governance_audit'] == []


def test_admin_impersonate_non_uuid_as_instructor_returns_403_not_503():
    store = _seed()
    with _as(ADM, store) as (client, st):
        r = client.get('/instructor/students?as_instructor=not-a-uuid', headers={'Authorization': 'Bearer x'})
    assert r.status_code == 403, r.text
    assert st['governance_audit'] == []


def test_me_blocks_instructor_promoted_to_admin_impersonation_without_aal2(monkeypatch):
    import routers.instructor as ins_r
    from config import settings

    store = _seed()
    monkeypatch.setattr(settings, 'ADMIN_AAL2_ENFORCE', True)
    with _as(A, store) as (client, st):
        # Role flips A -> admin between require_instructor and _role_of(caller) inside _me.
        next(u for u in store['users'] if u['id'] == A)['role'] = 'admin'
        r = client.get(f'/instructor/students?as_instructor={B}', headers={'Authorization': 'Bearer x'})
    assert r.status_code == 403, r.text
    assert r.json()['detail']['code'] == 'mfa_required'
    assert st['governance_audit'] == []
