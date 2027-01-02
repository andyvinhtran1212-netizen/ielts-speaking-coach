"""G09-T07 (ADMINIA-0074 FR-070, FR-071): incident grouping and the inbox API —
services/error_log_grouping.py, services/incident_inbox.py, routers/admin_incidents.py.

The database is a small in-memory fake service client; its
``fn_incident_group_transition`` follows the SQL contract of migration 451,
whose SQL itself runs on PostgreSQL in test_migration_451_incident_groups.py.
"""

from __future__ import annotations

import copy
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from routers import admin_incidents
from services import error_log_grouping as grouping
from services import incident_inbox

ADMIN = {"id": "11111111-1111-1111-1111-111111111111"}
U1 = "aaaaaaaa-0000-0000-0000-000000000001"
U2 = "aaaaaaaa-0000-0000-0000-000000000002"
NOW = datetime.now(timezone.utc)


def ago(hours: float) -> str:
    return (NOW - timedelta(hours=hours)).isoformat()


# ── fake service client ──────────────────────────────────────────────────


class _Res:
    def __init__(self, data, count=None):
        self.data, self.count = data, count


class _Query:
    def __init__(self, db, table):
        self.db, self.table, self.filters = db, table, []
        self.orders, self.rng, self.limit_n, self.patch, self.head, self._negate = [], None, None, None, False, False

    # chain
    def select(self, *_a, count=None, head=False):
        self.head = head
        return self

    def update(self, patch):
        self.patch = patch
        return self

    @property
    def not_(self):
        self._negate = True
        return self

    def _add(self, fn):
        negate, self._negate = self._negate, False
        self.filters.append((lambda r: not fn(r)) if negate else fn)
        return self

    def eq(self, col, val):
        return self._add(lambda r: r.get(col) == val)

    def neq(self, col, val):
        return self._add(lambda r: r.get(col) != val)

    def in_(self, col, vals):
        vals = set(vals)
        return self._add(lambda r: r.get(col) in vals)

    def lte(self, col, val):
        return self._add(lambda r: r.get(col) is not None
                         and incident_inbox._parse(r.get(col)) <= incident_inbox._parse(val))

    def is_(self, col, val):
        assert val == "null"
        return self._add(lambda r: r.get(col) is None)

    def order(self, col, desc=False):
        self.orders.append((col, desc))
        return self

    def range(self, a, b):
        self.rng = (a, b)
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def execute(self):
        self.db.queries.append(self.table)
        if self.table in self.db.fail:
            raise RuntimeError("db down")
        rows = [r for r in self.db.tables.setdefault(self.table, []) if all(f(r) for f in self.filters)]
        if self.patch is not None:
            self.db.updates.append((self.table, len(rows)))
            for r in rows:
                r.update(self.patch)
            return _Res(copy.deepcopy(rows))
        for col, desc in reversed(self.orders):
            rows.sort(key=lambda r: (r.get(col) is None, str(r.get(col) or "")), reverse=desc)
        if self.rng:
            rows = rows[self.rng[0]:self.rng[1] + 1]
        if self.limit_n is not None:
            rows = rows[: self.limit_n]
        if self.head:
            return _Res([], count=len(rows))
        return _Res(copy.deepcopy(rows))


class _Rpc:
    def __init__(self, db, name, params):
        self.db, self.name, self.params = db, name, params

    def execute(self):
        assert self.name == "fn_incident_group_transition"
        if "incident_groups" in self.db.fail:
            raise RuntimeError("db down")
        p = self.params
        if p["p_last_seen"] is None and (p["p_closed_before"] or p["p_action"] in ("resolve", "ignore")):
            raise RuntimeError("incident_group_watermark_required")
        groups = self.db.tables.setdefault("incident_groups", [])
        g = next((r for r in groups if r["source"] == p["p_source"] and r["fingerprint"] == p["p_fingerprint"]), None)
        if g is None:
            closed = p["p_closed_before"]
            g = {"source": p["p_source"], "fingerprint": p["p_fingerprint"],
                 "status": "resolved" if closed else "new", "claimed_by": None, "claimed_at": None,
                 "resolved_by": None, "resolved_at": self.db.tick() if closed else None,
                 "last_seen_at": p["p_last_seen"]}
            groups.append(g)
        current, reopened = g["status"], False
        seen = incident_inbox._parse(g["last_seen_at"])
        if current in ("resolved", "ignored") and p["p_last_seen"] and incident_inbox._parse(p["p_last_seen"]) > seen:
            current, reopened = "new", True
        target = {"claim": "in_review" if current == "new" else None,
                  "resolve": "resolved" if current != "resolved" else None,
                  "ignore": "ignored" if current != "ignored" else None,
                  "reopen": "new" if current in ("resolved", "ignored") else None}[p["p_action"]]
        notes = self.db.tables.setdefault("incident_group_notes", [])

        def note(body, auto, actor):
            notes.append({"id": len(notes) + 1, "source": g["source"], "fingerprint": g["fingerprint"],
                          "body": body, "auto": auto, "actor_id": actor, "created_at": NOW.isoformat()})
        if reopened and target:
            note("Tự mở lại: có ghi nhận mới sau khi nhóm được đóng.", True, None)
        if target:
            g["status"] = target
            if target == "in_review":
                g["claimed_by"], g["claimed_at"] = p["p_actor"], NOW.isoformat()
            g["resolved_at"] = self.db.tick() if target in ("resolved", "ignored") else None
            if p["p_last_seen"] and (not g["last_seen_at"] or incident_inbox._parse(p["p_last_seen"])
                                     > incident_inbox._parse(g["last_seen_at"])):
                g["last_seen_at"] = p["p_last_seen"]
            note({"in_review": "Nhận xử lý.", "resolved": "Đánh dấu đã xử lý.",
                  "ignored": "Bỏ qua nhóm.", "new": "Mở lại nhóm."}[target], True, p["p_actor"])
        if p["p_note"]:
            note(p["p_note"], False, p["p_actor"])
        return _Res({"status": target or current, "changed": target is not None, "reopened": reopened})


class FakeDB:
    def __init__(self):
        self.tables: dict[str, list] = {"users": [
            {"id": ADMIN["id"], "display_name": "Andy", "email": "a@example.test"},
            {"id": U1, "display_name": "Minh Anh", "email": "u1@example.test"},
            {"id": U2, "display_name": "", "email": "u2@example.test"},
        ]}
        self.fail: set[str] = set()
        self.updates: list = []
        self.queries: list[str] = []
        self.ticks = 0

    def tick(self) -> str:
        """The database clock: every closing gets its own time."""
        self.ticks += 1
        return (NOW + timedelta(seconds=self.ticks)).isoformat()

    def table(self, name):
        return _Query(self, name)

    def rpc(self, name, params):
        return _Rpc(self, name, params)


@pytest.fixture
def db(monkeypatch):
    fake = FakeDB()
    monkeypatch.setattr(incident_inbox, "supabase_admin", fake)

    async def _admin(_authorization):
        return ADMIN

    async def _thresholds():
        return {"incident_unclaimed_hours": 24, "feedback_unanswered_hours": 72}

    monkeypatch.setattr(admin_incidents, "require_admin", _admin)
    monkeypatch.setattr(admin_incidents.ops_thresholds, "get", _thresholds)
    return fake


@pytest.fixture
def client(db):
    app = FastAPI()
    app.include_router(admin_incidents.router)
    return TestClient(app)


def err(i, message, url="/practice/session?session_id=x", user=U1, at=None, dismissed=None, level="error"):
    return {"id": f"e{i:05d}", "occurred_at": at or ago(1 + i / 1000), "level": level, "source": "frontend",
            "message": message, "url": url, "user_id": user, "dismissed_at": dismissed}


# ── grouping rules ───────────────────────────────────────────────────────


def test_two_errors_that_differ_only_in_ids_share_a_group():
    a = err(1, "Session 3f1c2a9e-1b2c-4d5e-8f90-1234567890ab not found (code 42)",
            url="https://www.averlearning.com/classes/12/lessons/3f1c2a9e-1b2c-4d5e-8f90-1234567890ab?x=1")
    b = err(2, "Session 9a8b7c6d-1b2c-4d5e-8f90-abcdefabcdef not found (code 7)",
            url="/classes/99/lessons/9a8b7c6d-1b2c-4d5e-8f90-abcdefabcdef")
    c = err(3, "Session 9a8b7c6d-1b2c-4d5e-8f90-abcdefabcdef not found (code 7)", url="/v2/other")
    groups = grouping.group_errors([a, b, c])
    assert len(groups) == 2
    shared = next(g for g in groups.values() if g.count == 2)
    assert shared.technical["path"] == "/classes/:id/lessons/:id"
    assert shared.technical["message"] == "Session ? not found (code ?)"
    assert len(shared.fingerprint) == 40 and shared.learner_ids == {U1}
    assert grouping.normalize_path("/api/v2/x") == "/api/v2/x"     # digits inside a segment stay


def test_quoted_strings_are_replaced_and_level_splits_groups():
    assert grouping.normalize_message("Cannot read 'title' of \"undefined\" at 12") == "Cannot read ? of ? at ?"
    groups = grouping.group_errors([err(1, "boom"), err(2, "boom", level="warning")])
    assert len(groups) == 2


def test_feedback_groups_skip_answer_reports_and_good_ratings():
    rows = [
        {"id": "f1", "type": "report", "skill": "reading", "test_id": "T1", "status": "new", "created_at": ago(1)},
        {"id": "f2", "type": "rating", "skill": "reading", "test_id": "T1", "rating_de": 5, "status": "new",
         "created_at": ago(1)},
        {"id": "f3", "type": "rating", "skill": "reading", "test_id": "T1", "rating_de": 2, "status": "new",
         "created_by": U1, "created_at": ago(2)},
        {"id": "f4", "type": "rating", "skill": "listening", "test_id": "L1", "rating_de": 4, "rating_audio": 1,
         "status": "new", "created_by": U2, "created_at": ago(3)},
        {"id": "f5", "type": "flag", "skill": "reading", "test_id": "T1", "status": "resolved",
         "created_at": ago(4)},
    ]
    groups = grouping.group_feedback(rows)
    reasons = sorted((g.technical["skill"], g.technical["reason"], g.count) for g in groups.values())
    assert reasons == [("listening", "rating_low", 1), ("reading", "flag", 1), ("reading", "rating_low", 1)]


def test_grading_groups_by_step_and_kind():
    s1 = {"id": "s1", "user_id": U1, "mode": "practice", "part": 2, "error_code": "stt_failed",
          "failed_step": "transcribe", "last_error_at": ago(2)}
    s2 = {"id": "s2", "user_id": U2, "mode": "practice", "part": 2, "error_code": "stt_failed",
          "failed_step": "transcribe", "last_error_at": ago(1)}
    s3 = {"id": "s3", "user_id": U1, "mode": "test_full", "part": 1, "status": "grading_failed", "started_at": ago(5)}
    groups = grouping.group_grading([s1, s2, s3], [({"id": "r1", "stt_status": "ok"}, s3)])
    by = {(g.technical["step"], g.technical["kind"]): g for g in groups.values()}
    assert by[("transcribe", "practice:part2")].count == 2
    assert by[("transcribe", "practice:part2")].area == "Chấm Speaking · Luyện tập · Part 2"
    assert by[("grading_failed", "test_full:part1")].count == 1
    assert by[("grading", "test_full:part1")].count == 1


# ── list ─────────────────────────────────────────────────────────────────


def test_list_groups_counts_learners_and_defaults_to_open(client, db):
    db.tables["error_logs"] = [err(1, "boom 1", user=U1), err(2, "boom 2", user=U2), err(3, "other", user=None),
                               err(4, "old", dismissed=ago(1))]
    db.tables["user_feedback"] = [
        {"id": "f1", "type": "report", "skill": "reading", "test_id": "T1", "status": "new", "created_at": ago(1)},
        {"id": "f2", "type": "report", "skill": "reading", "test_id": "T1", "status": "resolved", "created_at": ago(1)},
    ]
    body = client.get("/admin/incidents/groups").json()
    assert body["counts"] == {"errors": 2, "grading": 0, "feedback": 0}
    assert body["review_items_open"] == 1
    assert body["sources_failed"] == [] and body["truncated"] is False
    first = body["items"][0]
    assert (first["count"], first["learners"], first["status"]) == (2, 2, "new")
    # A group whose every row was dismissed one by one on the old page is closed.
    assert body["total"] == 2
    closed = client.get("/admin/incidents/groups?status=resolved").json()
    assert [i["title"] for i in closed["items"]] == ["old"]


def test_one_failed_source_still_returns_the_others(client, db):
    db.tables["error_logs"] = [err(1, "boom")]
    db.fail.add("user_feedback")
    res = client.get("/admin/incidents/groups")
    assert res.status_code == 200
    body = res.json()
    assert body["sources_failed"] == ["feedback"]
    assert body["counts"]["feedback"] is None and body["counts"]["errors"] == 1
    assert body["review_items_open"] is None


def test_scan_stops_at_the_limit_and_says_truncated(client, db, monkeypatch):
    monkeypatch.setattr(incident_inbox, "SCAN_LIMIT", 5)
    monkeypatch.setattr(incident_inbox, "_READ_PAGE", 2)
    db.tables["error_logs"] = [err(i, "boom") for i in range(7)]
    body = client.get("/admin/incidents/groups").json()
    assert body["truncated"] is True and body["sources_truncated"] == ["errors"]
    assert body["items"][0]["count"] == 5


def test_overdue_follows_the_unclaimed_threshold(client, db):
    db.tables["error_logs"] = [err(1, "new one", at=ago(2)), err(2, "stale", at=ago(30))]
    items = {i["title"]: i for i in client.get("/admin/incidents/groups").json()["items"]}
    assert items["new one"]["overdue"] is False and items["stale"]["overdue"] is True


# ── bulk + state ─────────────────────────────────────────────────────────


def _only(client, **params):
    items = client.get("/admin/incidents/groups", params=params).json()["items"]
    assert len(items) == 1
    return items[0]


def test_resolved_group_with_a_new_record_reopens_and_keeps_notes(client, db):
    db.tables["error_logs"] = [err(1, "boom", at=ago(3)), err(2, "boom", at=ago(2))]
    group = _only(client)
    ref = {"source": "errors", "fingerprint": group["fingerprint"], "expected_count": 2}
    res = client.post("/admin/incidents/groups/bulk",
                      json={"groups": [ref], "action": "resolve", "note": "Đã sửa"})
    assert res.status_code == 200 and res.json() == {"changed": 1, "conflicts": [], "dismiss_failed": []}
    assert client.get("/admin/incidents/groups").json()["items"] == []
    # Every undismissed row of the group was dismissed with the group.
    assert all(r["dismissed_at"] for r in db.tables["error_logs"])

    # Older than the click, newer than the newest record the resolve was checked against.
    db.tables["error_logs"].append(err(3, "boom", at=ago(1)))
    reopened = _only(client)
    assert reopened["status"] == "new" and reopened["count"] == 3
    detail = client.get(f"/admin/incidents/groups/errors/{group['fingerprint']}").json()
    assert [n["body"] for n in detail["notes"]] == ["Đã sửa", "Đánh dấu đã xử lý."]   # newest first
    assert detail["notes"][1]["actor_name"] == "Andy" and detail["notes"][1]["auto"] is True


def test_reopening_a_group_closed_row_by_row_on_the_old_page(client, db):
    db.tables["error_logs"] = [err(1, "old", dismissed=ago(1))]
    group = _only(client, status="resolved")
    res = client.post("/admin/incidents/groups/bulk", json={
        "groups": [{"source": "errors", "fingerprint": group["fingerprint"], "expected_count": 1}],
        "action": "reopen"})
    assert res.json()["changed"] == 1
    assert _only(client)["status"] == "new"


def test_count_changed_is_a_409_and_nothing_changes(client, db):
    db.tables["error_logs"] = [err(1, "boom"), err(2, "boom")]
    fp = _only(client)["fingerprint"]
    res = client.post("/admin/incidents/groups/bulk", json={
        "groups": [{"source": "errors", "fingerprint": fp, "expected_count": 1}], "action": "resolve"})
    assert res.status_code == 409
    assert res.json()["conflicts"] == [{"source": "errors", "fingerprint": fp, "status": 409,
                                        "code": "count_changed", "expected_count": 1, "actual_count": 2,
                                        "expected_last_at": None, "actual_last_at": ago(1.001)}]
    assert db.tables.get("incident_groups", []) == []
    assert not any(r["dismissed_at"] for r in db.tables["error_logs"])


def test_mixed_bulk_changes_the_matching_groups_and_reports_the_rest(client, db):
    db.tables["error_logs"] = [err(1, "a"), err(2, "b")]
    items = client.get("/admin/incidents/groups").json()["items"]
    refs = [{"source": "errors", "fingerprint": i["fingerprint"], "expected_count": i["count"]} for i in items]
    refs[1]["expected_count"] = 9
    refs.append({"source": "errors", "fingerprint": "f" * 40, "expected_count": 1})
    res = client.post("/admin/incidents/groups/bulk", json={"groups": refs, "action": "claim"})
    assert res.status_code == 200
    body = res.json()
    assert body["changed"] == 1
    assert sorted(c["code"] for c in body["conflicts"]) == ["count_changed", "not_found"]
    claimed = client.get("/admin/incidents/groups?status=in_review").json()["items"]
    assert len(claimed) == 1 and claimed[0]["claimed_by_name"] == "Andy"


def test_resolve_dismisses_error_rows_in_batches_of_200(client, db):
    db.tables["error_logs"] = [err(i, "boom") for i in range(450)]
    fp = _only(client)["fingerprint"]
    client.post("/admin/incidents/groups/bulk", json={
        "groups": [{"source": "errors", "fingerprint": fp, "expected_count": 450}], "action": "resolve"})
    assert db.updates == [("error_logs", 200), ("error_logs", 200), ("error_logs", 50)]


def test_a_failed_dismissal_is_reported_not_swallowed(client, db, monkeypatch):
    db.tables["error_logs"] = [err(1, "boom")]
    fp = _only(client)["fingerprint"]

    def boom(*_a):
        raise RuntimeError("db down")
    monkeypatch.setattr(incident_inbox, "dismiss_error_rows", boom)
    body = client.post("/admin/incidents/groups/bulk", json={
        "groups": [{"source": "errors", "fingerprint": fp, "expected_count": 1}], "action": "resolve"}).json()
    assert body["changed"] == 1 and body["dismiss_failed"] == [fp]


def test_grading_groups_are_not_dismissed_row_by_row(client, db):
    db.tables["sessions"] = [{"id": "s1", "user_id": U1, "mode": "practice", "part": 2, "error_code": "stt_failed",
                              "failed_step": "transcribe", "last_error_at": ago(1), "started_at": ago(2),
                              "status": "failed"}]
    db.tables["responses"] = [{"id": "r1", "session_id": "s1", "stt_status": "failed", "grading_status": "failed",
                               "recorded_at": ago(1)}]
    group = _only(client, source="grading")
    assert group["count"] == 1        # the response of an already listed session is not counted twice
    client.post("/admin/incidents/groups/bulk", json={
        "groups": [{"source": "grading", "fingerprint": group["fingerprint"], "expected_count": 1}],
        "action": "ignore"})
    assert db.updates == []
    assert client.get("/admin/incidents/groups?source=grading&status=ignored").json()["total"] == 1


# ── closing a feedback group closes its rows ─────────────────────────────


def flag(i, at=None, test_id="R-1", **extra):
    return {"id": f"f{i:05d}", "type": "flag", "skill": "reading", "test_id": test_id, "status": "new",
            "created_by": U1, "created_at": at or ago(96 + i / 1000), "resolved_at": None,
            "resolved_by": None, **extra}


def _feedback_waiting(monkeypatch, db) -> dict:
    """The "Phản hồi" line of Việc cần làm."""
    from services import staff_attention

    monkeypatch.setattr(staff_attention, "supabase_admin", db)
    return staff_attention.q_feedback_open(staff_attention._Ctx(
        now=NOW, thresholds={"feedback_unanswered_hours": 72}, cohort_ids=None, viewer_id=None,
        hide_test=False))


def _act(client, action, test_id="R-1"):
    groups = client.get("/admin/incidents/groups?source=feedback&status=all").json()["items"]
    group = next(g for g in groups if g["title"].endswith(test_id))
    return client.post("/admin/incidents/groups/bulk", json={
        "groups": [{"source": "feedback", "fingerprint": group["fingerprint"],
                    "expected_count": group["count"], "expected_last_at": group["last_at"]}],
        "action": action})


def _statuses(db) -> dict:
    return {r["id"]: r["status"] for r in db.tables["user_feedback"]}


@pytest.mark.parametrize("action", ["resolve", "ignore"])
def test_closing_a_feedback_group_clears_it_from_the_work_list(client, db, monkeypatch, action):
    by_hand = {"status": "resolved", "resolved_at": ago(50), "resolved_by": U2}
    db.tables["user_feedback"] = [flag(1), flag(2), flag(3, **by_hand), flag(4, test_id="R-2"),
                                  flag(5, type="report")]
    assert _feedback_waiting(monkeypatch, db)["count"] == 4

    out = _act(client, action).json()

    assert (out["changed"], out["dismiss_failed"]) == (1, [])
    assert _statuses(db) == {"f00001": "resolved", "f00002": "resolved", "f00003": "resolved",
                             "f00004": "new", "f00005": "new"}
    closed_at = db.tables["incident_groups"][0]["resolved_at"]
    rows = {r["id"]: r for r in db.tables["user_feedback"]}
    assert (rows["f00001"]["resolved_at"], rows["f00001"]["resolved_by"]) == (closed_at, ADMIN["id"])
    assert {k: rows["f00003"][k] for k in by_hand} == by_hand
    assert _feedback_waiting(monkeypatch, db)["count"] == 2   # the other test and the answer report


@pytest.mark.parametrize("action", ["resolve", "ignore"])
def test_undo_opens_the_rows_the_group_closed_and_no_other(client, db, monkeypatch, action):
    by_hand = {"status": "resolved", "resolved_at": ago(50), "resolved_by": U2}
    db.tables["user_feedback"] = [flag(1), flag(2), flag(3, **by_hand)]
    _act(client, action)

    assert _act(client, "reopen").json()["changed"] == 1

    rows = {r["id"]: r for r in db.tables["user_feedback"]}
    for row_id in ("f00001", "f00002"):
        assert (rows[row_id]["status"], rows[row_id]["resolved_at"], rows[row_id]["resolved_by"]) == ("new", None, None)
    assert {k: rows["f00003"][k] for k in by_hand} == by_hand
    waiting = _feedback_waiting(monkeypatch, db)
    assert (waiting["count"], waiting["overdue"]) == (2, True)


def test_claiming_a_feedback_group_touches_no_row(client, db):
    db.tables["user_feedback"] = [flag(1)]
    for changed in (1, 0):
        assert _act(client, "claim").json() == {"changed": changed, "conflicts": [], "dismiss_failed": []}
    assert db.updates == []


def test_new_feedback_reopens_the_group_and_is_counted(client, db, monkeypatch):
    db.tables["user_feedback"] = [flag(1)]
    _act(client, "resolve")
    db.tables["user_feedback"].append(flag(2, at=ago(1)))

    assert _only(client, source="feedback")["status"] == "new"
    assert _feedback_waiting(monkeypatch, db)["count"] == 1
    # The group reads as open already, so reopening it changes nothing.
    assert _act(client, "reopen").json()["changed"] == 0
    assert _statuses(db) == {"f00001": "resolved", "f00002": "new"}
    # Closing again and undoing brings back only what this closing closed.
    _act(client, "resolve")
    _act(client, "reopen")
    assert _statuses(db) == {"f00001": "resolved", "f00002": "new"}


def test_a_failed_row_closing_is_reported_and_pressing_again_repairs_it(client, db, monkeypatch):
    db.tables["user_feedback"] = [flag(1)]
    real = incident_inbox.close_feedback_rows
    monkeypatch.setattr(incident_inbox, "close_feedback_rows",
                        lambda *_a: (_ for _ in ()).throw(RuntimeError("db down")))
    out = _act(client, "resolve").json()
    assert (out["changed"], len(out["dismiss_failed"])) == (1, 1)
    assert db.tables["incident_groups"][0]["status"] == "resolved"
    assert _statuses(db) == {"f00001": "new"}

    monkeypatch.setattr(incident_inbox, "close_feedback_rows", real)
    out = _act(client, "resolve").json()
    assert (out["changed"], out["dismiss_failed"]) == (0, [])
    assert _statuses(db) == {"f00001": "resolved"}
    # The repaired row carries the group's time too, so undo still finds it.
    _act(client, "reopen")
    assert _statuses(db) == {"f00001": "new"}


def test_a_failed_row_opening_leaves_the_group_closed(client, db, monkeypatch):
    db.tables["user_feedback"] = [flag(1)]
    _act(client, "resolve")
    real = incident_inbox.reopen_feedback_rows
    monkeypatch.setattr(incident_inbox, "reopen_feedback_rows",
                        lambda *_a: (_ for _ in ()).throw(RuntimeError("db down")))
    response = _act(client, "reopen")
    assert response.status_code == 503
    assert response.json()["conflicts"][0]["code"] == "write_failed"
    assert db.tables["incident_groups"][0]["status"] == "resolved"

    monkeypatch.setattr(incident_inbox, "reopen_feedback_rows", real)
    assert _act(client, "reopen").json()["changed"] == 1
    assert _statuses(db) == {"f00001": "new"}


def test_a_row_closed_by_hand_meanwhile_keeps_its_own_person_and_time(client, db, monkeypatch):
    db.tables["user_feedback"] = [flag(1), flag(2)]
    by_hand = {"status": "resolved", "resolved_at": ago(0), "resolved_by": U2}
    real = incident_inbox.transition

    def transition(*args):
        db.tables["user_feedback"][0].update(by_hand)
        return real(*args)

    monkeypatch.setattr(incident_inbox, "transition", transition)
    _act(client, "resolve")
    assert {k: db.tables["user_feedback"][0][k] for k in by_hand} == by_hand
    assert _statuses(db)["f00002"] == "resolved"


def test_rows_stay_closed_after_resolved_was_changed_to_ignored(client, db):
    db.tables["user_feedback"] = [flag(1)]
    _act(client, "resolve")
    _act(client, "ignore")
    _act(client, "reopen")
    assert _statuses(db) == {"f00001": "resolved"}


def test_feedback_rows_are_written_200_at_a_time(client, db):
    db.tables["user_feedback"] = [flag(i) for i in range(450)]
    _act(client, "resolve")
    assert db.updates == [("user_feedback", 200), ("user_feedback", 200), ("user_feedback", 50)]
    db.updates.clear()
    _act(client, "reopen")
    # Mục 1275 (D-1671): reopen runs both before and after transition() in 200-row chunks.
    assert db.updates == [
        ("user_feedback", 200), ("user_feedback", 200), ("user_feedback", 50),
        ("user_feedback", 0), ("user_feedback", 0), ("user_feedback", 0),
    ]


def test_ignoring_an_errors_group_still_dismisses_no_row(client, db):
    db.tables["error_logs"] = [err(1, "TypeError: x is undefined")]
    group = _only(client, source="errors")
    client.post("/admin/incidents/groups/bulk", json={
        "groups": [{"source": "errors", "fingerprint": group["fingerprint"], "expected_count": 1}],
        "action": "ignore"})
    assert db.updates == []


# ── detail ───────────────────────────────────────────────────────────────


def test_detail_links_learners_and_404s_an_unknown_group(client, db):
    db.tables["error_logs"] = [err(1, "boom", user=U1), err(2, "boom", user=U2)]
    fp = _only(client)["fingerprint"]
    detail = client.get(f"/admin/incidents/groups/errors/{fp}").json()
    assert sorted((l["ref"], l["name"]) for l in detail["learner_list"]) == [
        (f"u-{U1}", "Minh Anh"), (f"u-{U2}", "u2@example.test")]
    assert detail["technical"]["path"] == "/practice/session"
    assert "2 lần ghi nhận, 2 học viên" in detail["description"]
    assert detail["notes"] == []
    assert client.get(f"/admin/incidents/groups/errors/{'0' * 40}").status_code == 404


def test_bulk_refuses_a_malformed_fingerprint(client, db):
    res = client.post("/admin/incidents/groups/bulk", json={
        "groups": [{"source": "errors", "fingerprint": "nope", "expected_count": 1}], "action": "claim"})
    assert res.status_code == 422


def test_every_route_awaits_the_admin_guard(monkeypatch, db):
    async def refuse(_authorization):
        raise HTTPException(403, "admin only")
    monkeypatch.setattr(admin_incidents, "require_admin", refuse)
    app = FastAPI()
    app.include_router(admin_incidents.router)
    c = TestClient(app)
    assert c.get("/admin/incidents/groups").status_code == 403
    assert c.get(f"/admin/incidents/groups/errors/{'a' * 40}").status_code == 403
    assert c.post("/admin/incidents/groups/bulk", json={
        "groups": [{"source": "errors", "fingerprint": "a" * 40, "expected_count": 0}],
        "action": "claim"}).status_code == 403


# ── CR R1 (#2516) ────────────────────────────────────────────────────────


def test_a_record_written_between_the_check_and_the_resolve_reopens(client, db, monkeypatch):
    """B1: the watermark is the checked snapshot's newest record, not now()."""
    db.tables["error_logs"] = [err(1, "boom", at=ago(3))]
    fp = _only(client)["fingerprint"]
    real = incident_inbox.transition

    def racing(*args, **kwargs):
        db.tables["error_logs"].append(err(2, "boom", at=ago(0.5)))   # lands after the count check
        return real(*args, **kwargs)
    monkeypatch.setattr(incident_inbox, "transition", racing)
    res = client.post("/admin/incidents/groups/bulk", json={
        "groups": [{"source": "errors", "fingerprint": fp, "expected_count": 1}], "action": "ignore"})
    assert res.json()["changed"] == 1
    stored = db.tables["incident_groups"][0]
    assert stored["last_seen_at"] == ago(3) and stored["resolved_at"] > ago(0.5)
    group = _only(client)
    assert (group["status"], group["count"]) == ("new", 2)


def test_a_response_failure_carries_the_responses_own_time(client, db):
    """B2: not the session's last_error_at/started_at."""
    session = {"id": "s9", "user_id": U1, "mode": "practice", "part": 1, "status": "completed",
               "started_at": ago(300), "last_error_at": None, "error_code": None}
    groups = grouping.group_grading([], [({"id": "r9", "stt_status": "ok", "recorded_at": ago(2)}, session)])
    assert next(iter(groups.values())).times == [ago(2)]
    regraded = grouping.group_grading([], [({"id": "r9", "stt_status": "ok", "recorded_at": ago(50),
                                             "last_regraded_at": ago(1)}, session)])
    assert next(iter(regraded.values())).times == [ago(1)]
    persisted = grouping.group_grading([], [({"id": "r9", "stt_status": "ok", "persisted_at": ago(3)}, session)])
    assert next(iter(persisted.values())).times == [ago(3)]
    db.tables["sessions"] = [session]
    db.tables["responses"] = [{"id": "r9", "session_id": "s9", "stt_status": "ok", "grading_status": "failed",
                               "recorded_at": ago(2)}]
    item = _only(client, source="grading")
    assert item["last_at"] == ago(2) and item["overdue"] is False   # 300 h old session, 2 h old failure


def test_a_truncated_source_checks_the_last_record_not_the_count(client, db, monkeypatch):
    """M1: past the scan limit a group's count shifts as other rows push it out."""
    monkeypatch.setattr(incident_inbox, "SCAN_LIMIT", 4)
    db.tables["error_logs"] = [err(1, "a", at=ago(1)), err(2, "a", at=ago(2)),
                               err(3, "b", at=ago(3)), err(4, "b", at=ago(4)), err(5, "b", at=ago(5))]
    items = {i["title"]: i for i in client.get("/admin/incidents/groups").json()["items"]}
    b = items["b"]
    assert b["count"] == 2
    db.tables["error_logs"].append(err(6, "a", at=ago(0.5)))     # pushes one "b" out of the window
    ref = {"source": "errors", "fingerprint": b["fingerprint"], "expected_count": 2,
           "expected_last_at": b["last_at"]}
    res = client.post("/admin/incidents/groups/bulk", json={"groups": [ref], "action": "claim"})
    assert res.status_code == 200 and res.json()["changed"] == 1
    a = items["a"]
    ref = {"source": "errors", "fingerprint": a["fingerprint"], "expected_count": a["count"] + 1,
           "expected_last_at": a["last_at"]}
    res = client.post("/admin/incidents/groups/bulk", json={"groups": [ref], "action": "claim"})
    assert res.status_code == 409
    conflict = res.json()["conflicts"][0]
    assert conflict["code"] == "count_changed" and conflict["actual_last_at"] == ago(0.5)


def test_resolving_a_truncated_errors_group_dismisses_rows_past_the_window(client, db, monkeypatch):
    """Nit c: every undismissed row of the group, not only the scanned ones."""
    monkeypatch.setattr(incident_inbox, "SCAN_LIMIT", 3)
    db.tables["error_logs"] = [err(i, "boom", at=ago(i)) for i in range(1, 7)]
    g = _only(client)
    client.post("/admin/incidents/groups/bulk", json={"groups": [
        {"source": "errors", "fingerprint": g["fingerprint"], "expected_count": 3,
         "expected_last_at": g["last_at"]}], "action": "resolve"})
    assert all(r["dismissed_at"] for r in db.tables["error_logs"])


def test_staff_accounts_are_not_counted_as_learners(client, db):
    """Nit a."""
    db.tables["users"][0]["role"] = "admin"
    db.tables["error_logs"] = [err(1, "boom", user=U1), err(2, "boom", user=ADMIN["id"])]
    item = _only(client)
    assert (item["count"], item["learners"]) == (2, 1)


def test_http_status_codes_split_groups():
    """Nit b: a 500 and a 404 are different incidents; other numbers still merge."""
    assert grouping.normalize_message("Request failed with status code 500") != \
        grouping.normalize_message("Request failed with status code 404")
    assert grouping.normalize_message("HTTP 503 for item 12") == "HTTP 503 for item ?"
    assert grouping.normalize_message("404 Not Found") == "404 Not Found"
    assert grouping.normalize_message("took 250 ms") == "took ? ms"


def test_react_error_codes_split_and_args_merge():
    """Mục 1399: React #418 and #310 split with codes kept; differing ?args[]= merge."""
    r418_a = err(
        1,
        "Minified React error #418; visit https://react.dev/errors/418?args[]=HTML&args[]=text for the full message",
        url="/dashboard",
    )
    r418_b = err(
        2,
        "Minified React error #418; visit https://react.dev/errors/418?args[]=text&args[]=SVG for the full message",
        url="/dashboard",
    )
    r310 = err(
        3,
        "Minified React error #310; visit https://react.dev/errors/310 for the full message",
        url="/dashboard",
    )
    groups = grouping.group_errors([r418_a, r418_b, r310])
    assert len(groups) == 2
    by_count = sorted(groups.values(), key=lambda g: g.count)
    assert by_count[0].count == 1
    assert "#310" in by_count[0].title
    assert "react.dev/errors/310" in by_count[0].technical["message"]
    assert by_count[1].count == 2
    assert "#418" in by_count[1].title
    assert "react.dev/errors/418" in by_count[1].technical["message"]
    assert "args[]=" not in by_count[1].technical["message"]

    # Non-React messages keep existing masking and query tails unchanged.
    assert grouping.normalize_message("error #12") == "error #?"
    assert grouping.normalize_message("status 500") == "status 500"
    assert grouping.normalize_message("Request 123 failed") == "Request ? failed"
    assert grouping.normalize_message("https://example.com/errors/418?args[]=HTML") == \
        "https://example.com/errors/??args[]=HTML"
    assert grouping.normalize_message("https://react.dev/errors/418?other=123") == \
        "https://react.dev/errors/418?other=?"


def test_closing_a_group_with_no_record_time_is_refused_before_writing(client, db):
    db.tables["incident_groups"] = [{"source": "errors", "fingerprint": "c" * 40, "status": "in_review",
                                     "resolved_at": None, "last_seen_at": None}]
    res = client.post("/admin/incidents/groups/bulk", json={
        "groups": [{"source": "errors", "fingerprint": "c" * 40, "expected_count": 0}], "action": "resolve"})
    assert res.status_code == 409 and res.json()["conflicts"][0]["code"] == "not_found"
    assert db.tables["incident_groups"][0]["status"] == "in_review"


def test_a_truncated_resolve_dismisses_old_rows_but_not_one_after_the_check(client, db, monkeypatch):
    """B3 (R2): rows past the scan window up to the watermark are dismissed; a row
    that lands after the check stays open and the group reads new."""
    monkeypatch.setattr(incident_inbox, "SCAN_LIMIT", 2)
    db.tables["error_logs"] = [err(i, "boom", at=ago(i)) for i in range(1, 5)]   # 3 and 4: outside the window
    g = _only(client)
    real = incident_inbox.transition

    def racing(*args, **kwargs):
        db.tables["error_logs"].append(err(9, "boom", at=ago(0.5)))
        return real(*args, **kwargs)
    monkeypatch.setattr(incident_inbox, "transition", racing)
    res = client.post("/admin/incidents/groups/bulk", json={"groups": [
        {"source": "errors", "fingerprint": g["fingerprint"], "expected_count": 2,
         "expected_last_at": g["last_at"]}], "action": "resolve"})
    assert res.json()["changed"] == 1
    open_ids = [r["id"] for r in db.tables["error_logs"] if not r["dismissed_at"]]
    assert open_ids == ["e00009"]
    assert _only(client)["status"] == "new"


def test_list_groups_filters_by_origin_and_level(client, db):
    """PRRT_kwDOR6Uds87GqzUm: origin=backend&level=error excludes frontend and warning/info rows."""
    db.tables["error_logs"] = [
        {**err(1, "backend boom", url="/api/quiz/sessions/1/progress", level="error"), "source": "backend"},
        {**err(2, "backend warn", url="/api/quiz/sessions/1/progress", level="warning"), "source": "backend"},
        {**err(3, "frontend boom", url="/quiz", level="error"), "source": "frontend"},
    ]
    db.tables["speaking_sessions"] = [
        {"id": "s1", "user_id": U1, "mode": "practice", "part": 2, "error_code": "stt_failed",
         "failed_step": "transcribe", "last_error_at": ago(1), "status": "grading_failed"},
    ]

    res = client.get("/admin/incidents/groups?source=errors&origin=backend&level=error")
    assert res.status_code == 200
    body = res.json()
    assert [it["title"] for it in body["items"]] == ["backend boom"]
    assert body["total"] == 1
    # Tab badges stay unfiltered open totals per source.
    assert body["counts"]["errors"] == 3

    bad = client.get("/admin/incidents/groups?origin=server")
    assert bad.status_code == 422
    bad_level = client.get("/admin/incidents/groups?level=critical")
    assert bad_level.status_code == 422


# ── Mục 686 (D-807): INCIDENT-SPEAKING-RECOVERED-1 ───────────────────────


def _stt_session(sid, user=U1, *, status="completed", band=6.5, error_code="stt_failed",
                 failed_step="whisper", at=None, mode="practice", part=2):
    ts = at or ago(2)
    return {
        "id": sid, "user_id": user, "mode": mode, "part": part,
        "error_code": error_code, "failed_step": failed_step,
        "last_error_at": ts, "started_at": ts,
        "status": status, "overall_band": band,
    }


def _seed_q_and_r(db, sid, count=1, *, graded=True, grading_status="completed", resp_band=6.5):
    qs = db.tables.setdefault("questions", [])
    rs = db.tables.setdefault("responses", [])
    for idx in range(count):
        qid = f"{sid}-q{idx}"
        qs.append({"id": qid, "session_id": sid})
        if graded:
            rs.append({
                "id": f"{sid}-r{idx}", "session_id": sid, "question_id": qid,
                "grading_status": grading_status, "overall_band": resp_band,
            })


def test_speaking_recovered_session_auto_resolves_and_stays_in_all_filter(client, db):
    ts = ago(3)
    db.tables["sessions"] = [_stt_session("s1", at=ts)]
    _seed_q_and_r(db, "s1", count=2)

    open_res = client.get("/admin/incidents/groups?source=grading&status=open")
    assert open_res.status_code == 200
    assert open_res.json()["items"] == []

    all_res = client.get("/admin/incidents/groups?source=grading&status=all")
    assert all_res.status_code == 200
    item = all_res.json()["items"][0]
    assert item["status"] == "resolved"
    assert item["count"] == 1
    assert item["learners"] == 1
    assert item["last_at"] == ts
    assert item["overdue"] is False

    detail = client.get(f"/admin/incidents/groups/grading/{item['fingerprint']}")
    assert detail.status_code == 200
    assert "Trong đó 1 lần học viên đã làm lại được và có điểm." in detail.json()["description"]


@pytest.mark.parametrize(
    "case,session_kw,graded,grading_status,resp_band",
    [
        ("missing_response", {}, False, None, None),
        ("no_questions", {}, False, None, None),
        ("resp_failed", {}, True, "failed", 6.5),
        ("resp_grading_failed", {}, True, "grading_failed", 6.5),
        ("resp_in_progress", {}, True, "in_progress", 6.5),
        ("resp_completed_no_band", {}, True, "completed", None),
        ("session_grading_failed", {"error_code": "grading_failed"}, True, "completed", 6.5),
        ("session_in_progress", {"status": "in_progress"}, True, "completed", 6.5),
        ("session_no_band", {"band": None}, True, "completed", 6.5),
    ],
)
def test_speaking_incomplete_or_non_stt_sessions_stay_open(
    client, db, case, session_kw, graded, grading_status, resp_band,
):
    db.tables["sessions"] = [_stt_session("s1", **session_kw)]
    if case != "no_questions":
        _seed_q_and_r(db, "s1", count=1, graded=graded, grading_status=grading_status, resp_band=resp_band)

    item = _only(client, source="grading")
    assert item["status"] == "new", case
    assert item["count"] == 1


def test_speaking_mixed_group_computes_overdue_from_open_record_only(client, db):
    recovered_at = ago(40)
    stuck_at = ago(2)
    db.tables["sessions"] = [
        _stt_session("s-rec", user=U1, at=recovered_at),
        _stt_session("s-stuck", user=U2, at=stuck_at, status="in_progress"),
    ]
    _seed_q_and_r(db, "s-rec", count=1)

    item = _only(client, source="grading")
    assert item["status"] == "new"
    assert item["count"] == 2
    assert item["learners"] == 2
    assert item["overdue"] is False  # threshold is 24h; stuck record is only 2h old
    assert item["last_at"] == stuck_at

    detail = client.get(f"/admin/incidents/groups/grading/{item['fingerprint']}")
    assert "Trong đó 1 lần học viên đã làm lại được và có điểm." in detail.json()["description"]


def test_speaking_closed_group_ignores_newer_recovered_but_reopens_for_newer_stuck(client, db):
    old_at, rec_at, stuck_at = ago(10), ago(3), ago(1)
    db.tables["sessions"] = [
        _stt_session("s-old", user=U1, at=old_at, status="in_progress"),
        _stt_session("s-rec", user=U2, at=rec_at),
    ]
    _seed_q_and_r(db, "s-rec", count=1)
    fp = next(iter(grouping.group_grading(db.tables["sessions"], [])))
    db.tables["incident_groups"] = [{
        "source": "grading", "fingerprint": fp, "status": "resolved",
        "claimed_by": None, "claimed_at": None, "resolved_by": ADMIN["id"],
        "resolved_at": old_at, "last_seen_at": old_at,
    }]

    all_res = client.get("/admin/incidents/groups?source=grading&status=all")
    item = all_res.json()["items"][0]
    assert item["status"] == "resolved"
    # Condition 5 (Bản 1.1): group.last_at keeps the newest record including recovered.
    assert item["last_at"] == rec_at

    db.tables["sessions"].append(_stt_session("s-stuck", user=U2, at=stuck_at, status="in_progress"))
    open_item = _only(client, source="grading")
    assert open_item["status"] == "new"
    assert open_item["last_at"] == stuck_at


def test_speaking_recovery_pages_over_1000_questions(client, db):
    db.tables["sessions"] = [_stt_session("s1", at=ago(2))]
    _seed_q_and_r(db, "s1", count=1050)

    assert client.get("/admin/incidents/groups?source=grading&status=open").json()["items"] == []
    item = client.get("/admin/incidents/groups?source=grading&status=all").json()["items"][0]
    assert item["status"] == "resolved"


def test_speaking_recovery_truncation_after_scan_limit_keeps_entire_chunk_open(db, caplog):
    db.tables["sessions"] = [
        _stt_session("s-small", user=U1, at=ago(2)),
        _stt_session("s-huge", user=U2, at=ago(3)),
    ]
    _seed_q_and_r(db, "s-small", count=1)
    # Exceed SCAN_LIMIT (5,000) in the same 200-session chunk.
    _seed_q_and_r(db, "s-huge", count=incident_inbox.SCAN_LIMIT + 1)

    with caplog.at_level("WARNING"):
        recovered = incident_inbox._recovered_session_ids(db.tables["sessions"])
    assert recovered == set()
    assert any("truncated" in rec.message for rec in caplog.records)


def test_speaking_recovery_supplementary_read_failure_keeps_all_open(client, db):
    db.tables["sessions"] = [_stt_session("s1", at=ago(2))]
    _seed_q_and_r(db, "s1", count=1)
    db.fail.add("questions")

    res = client.get("/admin/incidents/groups?source=grading&status=open")
    assert res.status_code == 200
    body = res.json()
    assert body["sources_failed"] == []
    assert body["items"][0]["status"] == "new"


@pytest.mark.parametrize("session_count,expected_per_table", [(1, 1), (200, 1), (201, 2)])
def test_speaking_recovery_db_call_count_by_chunk(db, session_count, expected_per_table):
    sessions = [_stt_session(f"s-{i:04d}", at=ago(2)) for i in range(session_count)]
    db.tables["sessions"] = sessions
    for s in sessions:
        _seed_q_and_r(db, s["id"], count=1)
    db.queries.clear()

    recovered = incident_inbox._recovered_session_ids(sessions)
    assert len(recovered) == session_count
    assert db.queries.count("questions") == expected_per_table
    assert db.queries.count("responses") == expected_per_table


def test_speaking_in_review_with_only_recovered_records_has_null_opened_at_and_attention_ok(client, db):
    from services import staff_attention

    db.tables["sessions"] = [_stt_session("s1", at=ago(40))]
    _seed_q_and_r(db, "s1", count=1)
    fp = next(iter(grouping.group_grading(db.tables["sessions"], [])))
    db.tables["incident_groups"] = [{
        "source": "grading", "fingerprint": fp, "status": "in_review",
        "claimed_by": ADMIN["id"], "claimed_at": ago(5),
        "resolved_by": None, "resolved_at": None, "last_seen_at": None,
    }]

    snap = incident_inbox.snapshot(("grading",))
    group = snap.groups[("grading", fp)]
    stored = db.tables["incident_groups"][0]
    status, reopened = incident_inbox.effective_status(group, stored)
    assert (status, reopened) == ("in_review", False)
    assert incident_inbox.opened_at(group, stored, reopened) is None
    assert incident_inbox.is_overdue(
        group, stored, status, reopened, {"incident_unclaimed_hours": 24}, NOW,
    ) is False

    ctx = staff_attention._Ctx(
        now=NOW,
        thresholds={"incident_unclaimed_hours": 24, "feedback_unanswered_hours": 72},
        cohort_ids=None, viewer_id=None, hide_test=False,
    )
    out = staff_attention.q_incident_groups_open(ctx)
    assert out == {
        "count": 1, "oldest_at": None, "overdue": False, "error": False, "unavailable": False,
    }
