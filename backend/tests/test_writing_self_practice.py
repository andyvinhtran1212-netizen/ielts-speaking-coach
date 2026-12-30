"""WRITINGSELF-0106 (D-020 K-D20c) backend unit, concurrency, credit, isolation & contract tests."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from main import app
from routers import admin_writing, writing_student
from services import (
    admin_search,
    credits,
    essay_service,
    instructor_access,
    staff_attention,
    test_data_visibility,
    writing_self_practice,
)

U1 = "11111111-1111-1111-1111-111111111111"
S1 = "22222222-2222-2222-2222-222222222222"
P_OK = "33333333-3333-3333-3333-333333333333"
P_INACTIVE = "33333333-3333-3333-3333-333333333334"
P_EXAM = "33333333-3333-3333-3333-333333333335"
P_TEST = "33333333-3333-3333-3333-333333333336"


class _FakeAPIError(Exception):
    pass


class _FakeTableQuery:
    def __init__(self, store: "_FakeStore", table: str):
        self.store = store
        self.table = table
        self._op = "select"
        self._cols = "*"
        self._payload = None
        self._filters: list[tuple[str, str, object]] = []
        self._order: tuple[str, bool] | None = None
        self._limit: int | None = None
        self._range: tuple[int, int] | None = None

    def select(self, cols="*", count=None, **_kw):
        self._op = "select"
        self._cols = cols
        self._count = count
        self._head = bool(_kw.get("head", False))
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = payload
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = payload
        return self

    def delete(self):
        self._op = "delete"
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def neq(self, col, val):
        self._filters.append(("neq", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in", col, list(vals)))
        return self

    def is_(self, col, val):
        self._filters.append(("is", col, val))
        return self

    @property
    def not_(self):
        return self

    def or_(self, expr):
        self._filters.append(("or", expr, None))
        return self

    def gt(self, col, val):
        self._filters.append(("gt", col, val))
        return self

    def gte(self, col, val):
        self._filters.append(("gte", col, val))
        return self

    def lt(self, col, val):
        self._filters.append(("lt", col, val))
        return self

    def lte(self, col, val):
        self._filters.append(("lte", col, val))
        return self

    def order(self, col, desc=False):
        self._order = (col, bool(desc))
        return self

    def limit(self, n):
        self._limit = int(n)
        return self

    def range(self, start, end):
        self._range = (int(start), int(end))
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self._filters:
            rv = row.get(col, True) if col == "self_practice_committed" else row.get(col)
            if op == "eq" and str(rv) != str(val) and rv != val:
                return False
            if op == "neq":
                if isinstance(val, bool) and bool(rv) == val and rv is not None:
                    return False
                if not isinstance(val, bool) and rv == val:
                    return False
            if op == "in" and rv not in val and str(rv) not in {str(x) for x in val}:
                return False
            if op == "is":
                if val == "null" and rv is not None:
                    return False
                if val == "not.null" and rv is None:
                    return False
            if op == "gt" and (rv is None or str(rv) <= str(val)):
                return False
            if op == "gte" and (rv is None or str(rv) < str(val)):
                return False
            if op == "lt" and (rv is None or str(rv) >= str(val)):
                return False
            if op == "lte" and (rv is None or str(rv) > str(val)):
                return False
            if op == "or" and "self_practice_committed.is.true" in str(col):
                if row.get("is_self_practice") is True and row.get("self_practice_committed") is not True:
                    return False
        return True

    def execute(self):
        self.store.calls.append({
            "table": self.table,
            "op": self._op,
            "select": self._cols,
            "payload": self._payload,
            "filters": list(self._filters),
        })
        if self.store.simulate_pre_515 and self.table == "writing_essays":
            for missing_col in ("is_self_practice", "self_practice_committed"):
                if missing_col in (self._cols or "") or any(missing_col in str(c) for _, c, _ in self._filters):
                    if self._head:
                        raise _FakeAPIError("JSON could not be generated (empty HEAD 400)")
                    raise _FakeAPIError(f"42703: column writing_essays.{missing_col} does not exist")
        if self.store.fail_table == (self.table, self._op):
            raise RuntimeError(f"Injected failure on {self.table}.{self._op}")

        rows = self.store.tables.setdefault(self.table, [])
        if self._op == "insert":
            items = self._payload if isinstance(self._payload, list) else [self._payload]
            inserted = []
            for item in items:
                rec = dict(item)
                rec.setdefault("id", str(uuid4()))
                now_iso = datetime.now(timezone.utc).isoformat()
                rec.setdefault("created_at", now_iso)
                rec.setdefault("updated_at", now_iso)
                if self.table == "writing_essays":
                    rec.setdefault("self_practice_committed", True)
                if self.table == "writing_self_practice_sessions":
                    if any(
                        r["student_id"] == rec["student_id"]
                        and r["prompt_id"] == rec["prompt_id"]
                        and r.get("status") in ("in_progress", "submitting")
                        for r in rows
                    ):
                        raise _FakeAPIError("23505 duplicate key uq_writing_self_practice_in_progress")
                    dt = (rec.get("draft_text") or "").strip()
                    rec["word_count"] = len(dt.split()) if dt else 0
                    rec.setdefault("submit_lease_generation", 0)
                if self.table == "writing_jobs" and rec.get("job_type") == "analyze" and rec.get("status") in ("queued", "running"):
                    if any(
                        r["essay_id"] == rec["essay_id"]
                        and r.get("job_type") == "analyze"
                        and r.get("status") in ("queued", "running")
                        for r in rows
                    ):
                        raise _FakeAPIError("23505 duplicate key uq_writing_jobs_active_analyze")
                rows.append(rec)
                inserted.append(dict(rec))
            return SimpleNamespace(data=inserted)

        if self._op == "update":
            updated = []
            for r in rows:
                if self._matches(r):
                    r.update(dict(self._payload))
                    r["updated_at"] = datetime.now(timezone.utc).isoformat()
                    if self.table == "writing_self_practice_sessions":
                        dt = (r.get("draft_text") or "").strip()
                        r["word_count"] = len(dt.split()) if dt else 0
                    updated.append(dict(r))
            return SimpleNamespace(data=updated)

        if self._op == "delete":
            kept, deleted = [], []
            for r in rows:
                if self._matches(r):
                    deleted.append(dict(r))
                else:
                    kept.append(r)
            self.store.tables[self.table] = kept
            return SimpleNamespace(data=deleted)

        matched = [dict(r) for r in rows if self._matches(r)]
        total_count = len(matched) if getattr(self, "_count", None) == "exact" else None
        if self._cols and self._cols.strip() != "*" and "(" not in self._cols:
            wanted = {c.strip() for c in self._cols.split(",") if c.strip()}
            matched = [{k: v for k, v in r.items() if k in wanted} for r in matched]
        if self._order:
            col, desc = self._order
            matched.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        if self._range:
            s, e = self._range
            matched = matched[s:e + 1]
        if self._limit is not None:
            matched = matched[:self._limit]
        return SimpleNamespace(data=matched, count=total_count)


class _FakeStore:
    def __init__(self):
        self.simulate_pre_515 = False
        self.fail_table: tuple[str, str] | None = None
        self.fail_rpc: str | None = None
        self.rpc_handlers: dict = {}
        self.calls: list[dict] = []
        self.tables: dict[str, list[dict]] = {
            "students": [{
                "id": S1,
                "user_id": U1,
                "full_name": "Minh Thu",
                "student_code": "MT-01",
                "target_band": 7.0,
                "archived_at": None,
                "instructor_id": "inst-1",
            }],
            "writing_prompts": [
                {
                    "id": P_OK,
                    "task_type": "task2",
                    "title": "Urban greenery",
                    "prompt_text": "Some people think parks are essential in cities.",
                    "prompt_image_url": None,
                    "prompt_image_analysis": None,
                    "prompt_image_analysis_reviewed": False,
                    "is_active": True,
                    "exam_only": False,
                },
                {
                    "id": P_INACTIVE,
                    "task_type": "task2",
                    "title": "Retired prompt",
                    "prompt_text": "Old prompt text",
                    "is_active": False,
                    "exam_only": False,
                },
                {
                    "id": P_EXAM,
                    "task_type": "task2",
                    "title": "Mock exam prompt",
                    "prompt_text": "Confidential exam text",
                    "is_active": True,
                    "exam_only": True,
                },
                {
                    "id": P_TEST,
                    "task_type": "task2",
                    "title": "TEST_INTERNAL smoke prompt",
                    "prompt_text": "Smoke prompt text",
                    "is_active": True,
                    "exam_only": False,
                },
            ],
            "writing_self_practice_sessions": [],
            "writing_self_practice_daily_quota": [],
            "writing_self_practice_quota_events": [],
            "writing_essays": [],
            "writing_jobs": [],
            "writing_assignments": [],
            "writing_drafts": [],
            "writing_feedback": [],
            "writing_feedback_current": [],
            "essay_regrade_requests": [],
            "student_cohort_memberships": [],
            "cohorts": [],
            "instructor_reviews": [],
        }

    def table(self, name: str):
        return _FakeTableQuery(self, name)

    def rpc(self, name: str, params: dict):
        self.calls.append({"table": name, "op": "rpc", "payload": params})

        def _exec():
            if self.fail_rpc == name:
                raise RuntimeError(f"Injected RPC error: {name}")
            if name in self.rpc_handlers:
                return SimpleNamespace(data=self.rpc_handlers[name](params))
            if name == "fn_writing_self_practice_reserve":
                return SimpleNamespace(data=self._rpc_reserve(params))
            if name == "fn_writing_self_practice_stage_essay":
                return SimpleNamespace(data=self._rpc_stage_essay(params))
            if name == "fn_writing_self_practice_commit":
                return SimpleNamespace(data=self._rpc_commit(params))
            if name == "fn_writing_self_practice_release":
                return SimpleNamespace(data=self._rpc_release(params))
            if name == "fn_writing_self_practice_claim_flagged":
                return SimpleNamespace(data=self._rpc_claim_flagged(params))
            if name == "fn_writing_self_practice_stage_flagged":
                return SimpleNamespace(data=self._rpc_stage_flagged(params))
            if name == "fn_writing_self_practice_commit_flagged":
                return SimpleNamespace(data=self._rpc_commit_flagged(params))
            if name == "fn_writing_self_practice_reap_orphan":
                return SimpleNamespace(data=self._rpc_reap_orphan(params))
            if name == "fn_writing_self_practice_reap_expired_reservations":
                return SimpleNamespace(data=self._rpc_reap_expired_reservations(params))
            if name == "fn_credit_release_for_resource":
                rid = str(params.get("p_resource_id") or "")
                rtype = str(params.get("p_resource_type") or "")
                for cr in self.tables.setdefault("credit_reservations", []):
                    if cr.get("resource_type") == rtype and str(cr.get("resource_id")) == rid and cr.get("status") == "open":
                        cr["status"] = "released"
                        return SimpleNamespace(data={"status": "released"})
                return SimpleNamespace(data={"status": "none"})
            if name == "fn_deliver_writing_essay_instant":
                eid = str(params["p_essay_id"])
                for e in self.tables["writing_essays"]:
                    if str(e["id"]) == eid and e["status"] == "graded" and e.get("review_mode") == "ai_instant":
                        e["status"] = "delivered"
                        e["delivered_at"] = datetime.now(timezone.utc).isoformat()
                        return SimpleNamespace(data={"status": "delivered"})
                return SimpleNamespace(data={"status": "not_instant"})
            raise KeyError(f"Unexpected RPC {name}")

        return SimpleNamespace(execute=_exec)

    def _quota_date(self) -> str:
        return writing_self_practice._saigon_window()[0]

    def _get_quota_row(self, user_id: str, qdate: str) -> dict:
        for q in self.tables["writing_self_practice_daily_quota"]:
            if str(q["user_id"]) == str(user_id) and q["quota_date"] == qdate:
                return q
        row = {"user_id": str(user_id), "quota_date": qdate, "used_count": 0}
        self.tables["writing_self_practice_daily_quota"].append(row)
        return row

    def _rpc_reserve(self, p: dict) -> dict:
        uid, sid, rid = str(p["p_user_id"]), str(p["p_session_id"]), str(p["p_request_id"])
        limit = max(int(p.get("p_daily_limit") or 3), 1)
        sess = next((s for s in self.tables["writing_self_practice_sessions"] if str(s["id"]) == sid and str(s["user_id"]) == uid), None)
        if not sess:
            return {"status": "session_not_found"}
        if sess["status"] == "submitted":
            if str(sess.get("submit_request_id")) == rid:
                return {"status": "already_committed", "essay_id": sess.get("essay_id"), "quota_date": self._quota_date()}
            return {"status": "session_already_submitted"}
        if sess["status"] == "submitting":
            if str(sess.get("submit_request_id")) == rid:
                return {"status": "submission_in_progress", "lease_generation": sess["submit_lease_generation"]}
            return {"status": "session_submitting_conflict"}
        evt = next((e for e in self.tables["writing_self_practice_quota_events"] if str(e["request_id"]) == rid), None)
        if evt and evt["state"] == "committed":
            return {"status": "replay", "essay_id": evt["essay_id"], "quota_date": evt["quota_date"]}
        qdate = self._quota_date()
        qrow = self._get_quota_row(uid, qdate)
        if qrow["used_count"] >= limit:
            return {"status": "limit_reached", "used_count": qrow["used_count"], "quota_date": qdate}
        qrow["used_count"] += 1
        gen = int(sess.get("submit_lease_generation") or 0) + 1
        sess["status"] = "submitting"
        sess["submit_request_id"] = rid
        sess["submit_lease_generation"] = gen
        if evt:
            evt.update({"state": "reserved", "lease_generation": gen, "quota_date": qdate, "essay_id": None, "provisional_essay_id": None, "refunded_at": None})
        else:
            self.tables["writing_self_practice_quota_events"].append({
                "request_id": rid, "user_id": uid, "session_id": sid, "quota_date": qdate,
                "lease_generation": gen, "essay_id": None, "provisional_essay_id": None, "state": "reserved",
            })
        return {"status": "reserved", "lease_owner": True, "lease_generation": gen, "used_count": qrow["used_count"], "quota_date": qdate, "reclaimed_essay_id": None}

    def _rpc_stage_essay(self, p: dict) -> dict:
        rid, gen, eid = str(p["p_request_id"]), int(p["p_lease_generation"]), str(p["p_essay_id"])
        evt = next((e for e in self.tables["writing_self_practice_quota_events"] if str(e["request_id"]) == rid), None)
        essay = next((e for e in self.tables["writing_essays"] if str(e["id"]) == eid), None)
        if (
            not evt
            or evt["state"] != "reserved"
            or int(evt["lease_generation"]) != gen
            or (essay is not None and (essay.get("deleted_at") is not None or essay.get("self_practice_committed") is True))
        ):
            return {"status": "stale_lease"}
        evt["provisional_essay_id"] = eid
        return {"status": "staged"}

    def _rpc_claim_flagged(self, p: dict) -> dict:
        uid, sid, rid = str(p["p_user_id"]), str(p["p_session_id"]), str(p["p_request_id"])
        sess = next((s for s in self.tables["writing_self_practice_sessions"] if str(s["id"]) == sid and str(s["user_id"]) == uid), None)
        if not sess:
            return {"status": "not_owner"}
        if sess["status"] == "submitted":
            if str(sess.get("submit_request_id")) == rid:
                return {"status": "already_committed", "essay_id": sess.get("essay_id")}
            return {"status": "session_already_submitted"}
        if sess["status"] == "submitting":
            if str(sess.get("submit_request_id")) == rid:
                return {"status": "submission_in_progress", "same_request": True}
            return {"status": "session_submitting_conflict", "same_request": False}
        gen = int(sess.get("submit_lease_generation") or 0) + 1
        sess["status"] = "submitting"
        sess["submit_request_id"] = rid
        sess["submit_lease_generation"] = gen
        sess["provisional_essay_id"] = None
        return {"status": "claimed", "lease_owner": True, "lease_generation": gen, "reclaimed_essay_id": None}

    def _rpc_stage_flagged(self, p: dict) -> dict:
        sid, rid, gen, eid = str(p["p_session_id"]), str(p["p_request_id"]), int(p["p_lease_generation"]), str(p["p_essay_id"])
        sess = next((s for s in self.tables["writing_self_practice_sessions"] if str(s["id"]) == sid), None)
        if not sess:
            return {"status": "not_found"}
        if sess.get("status") != "submitting" or str(sess.get("submit_request_id")) != rid or int(sess.get("submit_lease_generation") or 0) != gen:
            return {"status": "stale_lease"}
        sess["provisional_essay_id"] = eid
        return {"status": "staged"}

    def _rpc_commit_flagged(self, p: dict) -> dict:
        sid, rid, gen, eid = str(p["p_session_id"]), str(p["p_request_id"]), int(p["p_lease_generation"]), str(p["p_essay_id"])
        sess = next((s for s in self.tables["writing_self_practice_sessions"] if str(s["id"]) == sid), None)
        if not sess:
            return {"status": "not_found"}
        if (
            sess.get("status") != "submitting"
            or str(sess.get("submit_request_id")) != rid
            or int(sess.get("submit_lease_generation") or 0) != gen
            or str(sess.get("provisional_essay_id") or "") != eid
        ):
            return {"status": "stale_lease", "session_status": sess.get("status"), "winning_essay_id": sess.get("essay_id"), "same_request": str(sess.get("submit_request_id")) == rid}
        for e in self.tables["writing_essays"]:
            if str(e["id"]) == eid:
                e["self_practice_committed"] = True
        sess["status"] = "submitted"
        sess["essay_id"] = eid
        sess["provisional_essay_id"] = None
        sess["submit_text_sha256"] = p.get("p_text_sha256")
        return {"status": "committed", "essay_id": eid}

    def _rpc_commit(self, p: dict) -> dict:
        sid, rid, gen = str(p["p_session_id"]), str(p["p_request_id"]), int(p["p_lease_generation"])
        eid = str(p["p_essay_id"])
        sess = next((s for s in self.tables["writing_self_practice_sessions"] if str(s["id"]) == sid), None)
        evt = next((e for e in self.tables["writing_self_practice_quota_events"] if str(e["request_id"]) == rid), None)
        if (
            not sess
            or not evt
            or evt["state"] != "reserved"
            or int(evt["lease_generation"]) != gen
            or int(sess["submit_lease_generation"]) != gen
            or str(evt.get("provisional_essay_id") or "") != eid
        ):
            return {"status": "stale_lease"}
        for e in self.tables["writing_essays"]:
            if str(e["id"]) == eid:
                e["self_practice_committed"] = True
        sess["status"] = "submitted"
        sess["essay_id"] = eid
        sess["submit_text_sha256"] = p.get("p_text_sha256")
        evt["state"] = "committed"
        evt["essay_id"] = eid
        evt["provisional_essay_id"] = None
        job_id = str(uuid4())
        self.tables["writing_jobs"].append({
            "id": job_id, "essay_id": eid, "job_type": "analyze", "status": "queued",
            "attempt_count": 0, "max_attempts": int(p.get("p_max_attempts") or 3),
        })
        return {"status": "committed", "essay_id": eid, "job_id": job_id, "quota_date": evt["quota_date"]}

    def _rpc_release(self, p: dict) -> dict:
        rid = p.get("p_request_id")
        gen = p.get("p_lease_generation")
        eid = p.get("p_essay_id")
        evt = None
        if rid:
            evt = next((e for e in self.tables["writing_self_practice_quota_events"] if str(e["request_id"]) == str(rid)), None)
        elif eid:
            evt = next((e for e in self.tables["writing_self_practice_quota_events"] if str(e.get("essay_id")) == str(eid)), None)
        if not evt:
            return {"status": "not_found"}
        if evt["state"] == "refunded":
            return {"status": "already_refunded"}
        if gen is not None:
            if evt["state"] != "reserved" or int(evt["lease_generation"]) != int(gen):
                return {"status": "stale_lease"}
            sess = next((s for s in self.tables["writing_self_practice_sessions"] if str(s["id"]) == str(evt["session_id"])), None)
            if not sess or int(sess.get("submit_lease_generation") or 0) != int(gen):
                return {"status": "stale_lease"}
            if sess["status"] == "submitting":
                sess["status"] = "in_progress"
                sess["submit_request_id"] = None
                sess["submit_lease_expires_at"] = None
        elif eid is not None:
            if evt["state"] != "committed" or str(evt.get("essay_id")) != str(eid):
                return {"status": "stale_lease"}
        else:
            return {"status": "stale_lease"}
        evt["state"] = "refunded"
        qrow = self._get_quota_row(evt["user_id"], evt["quota_date"])
        qrow["used_count"] = max(qrow["used_count"] - 1, 0)
        return {"status": "refunded", "quota_date": evt["quota_date"]}

    def _rpc_reap_orphan(self, p: dict) -> dict:
        eid = str(p["p_essay_id"])
        cutoff = p.get("p_cutoff")
        essay = next((e for e in self.tables["writing_essays"] if str(e["id"]) == eid), None)
        if not essay:
            return {"status": "not_found"}
        if essay.get("is_self_practice") is not True or essay.get("self_practice_committed") is True:
            return {"status": "already_committed"}
        if cutoff and str(essay.get("created_at") or "") >= str(cutoff):
            return {"status": "not_expired"}
        evt = next((ev for ev in self.tables["writing_self_practice_quota_events"] if str(ev.get("provisional_essay_id") or "") == eid), None)
        sess = None
        if evt and evt.get("session_id"):
            sess = next((s for s in self.tables["writing_self_practice_sessions"] if str(s["id"]) == str(evt["session_id"])), None)
        if not sess:
            sess = next((s for s in self.tables["writing_self_practice_sessions"] if str(s.get("provisional_essay_id") or "") == eid), None)
        same_attempt = bool(sess and (str(sess.get("provisional_essay_id") or "") == eid or (evt and str(sess.get("submit_request_id") or "") == str(evt["request_id"]))))
        if same_attempt and sess.get("status") == "submitting" and sess.get("submit_lease_expires_at"):
            exp = datetime.fromisoformat(str(sess["submit_lease_expires_at"]).replace("Z", "+00:00"))
            if exp > datetime.now(timezone.utc):
                return {"status": "lease_active"}
        if evt and evt.get("state") == "reserved":
            evt["state"] = "refunded"
            evt["provisional_essay_id"] = None
            qrow = self._get_quota_row(evt["user_id"], evt["quota_date"])
            qrow["used_count"] = max(qrow["used_count"] - 1, 0)
        if same_attempt and sess:
            if sess.get("status") == "submitting":
                sess["status"] = "in_progress"
                sess["submit_request_id"] = None
                sess["submit_lease_expires_at"] = None
            sess["provisional_essay_id"] = None
        if not essay.get("deleted_at"):
            essay["deleted_at"] = datetime.now(timezone.utc).isoformat()
        return {"status": "reaped", "essay_id": eid}

    def _rpc_reap_expired_reservations(self, _p: dict) -> dict:
        refunded = 0
        eids: list[str] = []
        now = datetime.now(timezone.utc)
        for evt in self.tables["writing_self_practice_quota_events"]:
            if evt.get("state") != "reserved":
                continue
            sess = next((s for s in self.tables["writing_self_practice_sessions"] if str(s["id"]) == str(evt.get("session_id"))), None)
            if sess and sess.get("status") == "submitting" and str(sess.get("submit_request_id")) == str(evt["request_id"]) and sess.get("submit_lease_expires_at"):
                exp = datetime.fromisoformat(str(sess["submit_lease_expires_at"]).replace("Z", "+00:00"))
                if exp > now:
                    continue
            pid = evt.get("provisional_essay_id")
            if pid:
                eids.append(str(pid))
            evt["state"] = "refunded"
            evt["provisional_essay_id"] = None
            qrow = self._get_quota_row(evt["user_id"], evt["quota_date"])
            qrow["used_count"] = max(qrow["used_count"] - 1, 0)
            if sess and sess.get("status") == "submitting" and str(sess.get("submit_request_id")) == str(evt["request_id"]):
                sess["status"] = "in_progress"
                sess["submit_request_id"] = None
                sess["submit_lease_expires_at"] = None
                sess["provisional_essay_id"] = None
            refunded += 1
        return {"refunded_count": refunded, "essay_ids": eids}


@pytest.fixture
def env(monkeypatch):
    store = _FakeStore()
    state = SimpleNamespace(
        store=store,
        user={"id": U1, "email": "learner@example.test", "user_metadata": {"display_name": "Minh Thu"}},
        has_writing_code=True,
        has_assignment_bridge=True,
        metering=False,
        legacy_code=False,
        credit_reserve_error=None,
        grader_calls=0,
    )

    async def fake_user(authorization=None):
        if not authorization:
            from fastapi import HTTPException
            raise HTTPException(401, "Missing auth")
        return state.user

    monkeypatch.setattr("config.settings.WRITING_SELF_PRACTICE_ENABLED", True)
    monkeypatch.setattr("config.settings.WRITING_PROMPT_BANK_ENABLED", True)
    monkeypatch.setattr("config.settings.WRITING_SELF_PRACTICE_DAILY_LIMIT", 3)

    monkeypatch.setattr(writing_student, "get_supabase_user", fake_user)
    monkeypatch.setattr(writing_student, "supabase_admin", store)
    monkeypatch.setattr(writing_self_practice, "supabase_admin", store)
    monkeypatch.setattr(essay_service, "supabase_admin", store)
    monkeypatch.setattr(credits, "supabase_admin", store)
    monkeypatch.setattr(instructor_access, "supabase_admin", store)
    monkeypatch.setattr(staff_attention, "supabase_admin", store)
    monkeypatch.setattr(admin_search, "supabase_admin", store)
    monkeypatch.setattr("services.writing_assignment_status_sync.supabase_admin", store)

    monkeypatch.setattr(
        writing_self_practice.activation_gate, "ensure_account_active", lambda _uid: None
    )
    monkeypatch.setattr(
        writing_self_practice,
        "get_user_access_code_permissions",
        lambda _uid: ["writing", "speaking_part1"] if state.has_writing_code else ["speaking_part1"],
    )
    monkeypatch.setattr(
        writing_student,
        "student_has_writing_assignment",
        lambda _sid: state.has_assignment_bridge,
    )
    monkeypatch.setattr(
        test_data_visibility,
        "hide_for",
        lambda *, email=None, user_id=None, is_admin=None: not (email or "").endswith("@aver.admin"),
    )
    monkeypatch.setattr(test_data_visibility, "is_test_label", lambda title: (title or "").startswith("TEST_"))

    async def fake_charge_plan(_uid, _feat, **_kw):
        if not state.metering:
            return credits.ChargePlan(False, "flag_off")
        if state.legacy_code:
            return credits.ChargePlan(False, "legacy_code")
        return credits.ChargePlan(True, "entitlement")

    async def fake_reserve_credit(uid, essay_id, idem_key, **_kw):
        store.calls.append({"table": "fn_credit_reserve", "op": "rpc", "payload": {"essay_id": essay_id}})
        if state.credit_reserve_error is not None:
            raise state.credit_reserve_error
        return credits.CreditHold(reservation_id="res-1")

    released_holds: list[str] = []

    async def fake_release_if_open(hold, reason):
        if hold and hold.reservation_id:
            released_holds.append(f"{hold.reservation_id}:{reason}")

    monkeypatch.setattr(credits, "acharge_plan", fake_charge_plan)
    monkeypatch.setattr(credits, "_metering_on_or_unknown", lambda: state.metering)
    monkeypatch.setattr(credits, "commit_for_resource", lambda res_type, eid: (store.calls.append({"table": "fn_credit_commit_for_resource", "op": "rpc", "payload": {"essay_id": eid}}), "committed")[1])
    monkeypatch.setattr(credits, "release_for_resource", lambda res_type, eid, reason: (store.calls.append({"table": "fn_credit_release_for_resource", "op": "rpc", "payload": {"essay_id": eid, "reason": reason}}), "released")[1])
    monkeypatch.setattr(credits, "release_if_open", fake_release_if_open)
    monkeypatch.setattr(essay_service, "reserve_writing_credit", fake_reserve_credit)
    monkeypatch.setattr(essay_service, "get_recurring_patterns", lambda _sid: None)
    monkeypatch.setattr(essay_service, "get_band_trajectory", lambda _sid, **_kw: None)
    monkeypatch.setattr(essay_service, "get_sentence_structure_history", lambda _sid: None)
    async def fake_observe_bg(_eid):
        return None

    monkeypatch.setattr(essay_service, "observe_writing_background", fake_observe_bg)

    class _FakeGrader:
        async def grade_essay(self, _cfg):
            state.grader_calls += 1
            fb = SimpleNamespace(
                mistakeAnalysis=[],
                criteriaFeedback=SimpleNamespace(
                    mainCriterion=SimpleNamespace(bandScore=7.0),
                    coherenceCohesion=SimpleNamespace(bandScore=7.0),
                    lexicalResource=SimpleNamespace(bandScore=7.0),
                    grammaticalRange=SimpleNamespace(bandScore=7.0),
                ),
                overallBandScore=7.0,
                model_dump=lambda mode="json": {
                    "overallBandScoreSummary": "Good job",
                    "overallBandScore": 7.0,
                    "criteriaFeedback": {},
                    "mistakeAnalysis": [],
                },
            )
            return SimpleNamespace(
                feedback=fb,
                prompt_version="v1.0",
                tokens_input=100,
                tokens_output=50,
                grading_duration_ms=10,
                model_used="gemini-3.5-flash",
                grading_tier=SimpleNamespace(value="standard"),
                fallback_used=False,
                cost_usd=0.0,
                warnings=[],
                tier_metadata=None,
            )

    monkeypatch.setattr(essay_service, "get_grader", lambda: _FakeGrader())
    state.released_holds = released_holds
    return state


_AUTH = {"Authorization": "Bearer tok"}
_VALID_TEXT = (
    "Urban green spaces play a crucial role in modern city planning because they improve air quality and cool down crowded neighbourhoods. "
    "First, trees absorb carbon dioxide and filter fine dust produced by heavy traffic, which directly lowers respiratory illness among residents. "
    "Second, public parks encourage daily walking, cycling, and social interaction across different age groups, strengthening community wellbeing. "
    "Although commercial developers often prefer office towers or shopping centres for higher short-term revenue, ignoring natural spaces harms long-term livability. "
    "For instance, cities that preserve lakeside promenades and tree-lined streets consistently report lower urban heat islands and higher citizen satisfaction. "
    "Moreover, rainwater gardens inside parks reduce flood risks during extreme tropical storms, saving municipal infrastructure costs over time. "
    "In conclusion, investing in accessible green zones brings measurable environmental, health, and economic benefits that outweigh commercial land-use pressures."
)


def test_eligibility_strict_fr001_never_uses_assignment_bridge(env):
    with TestClient(app) as client:
        assert client.get("/api/writing/self-practice/eligibility").status_code == 401
        r_ok = client.get("/api/writing/self-practice/eligibility", headers=_AUTH)
        assert r_ok.status_code == 200
        body = r_ok.json()
        assert body["enabled"] is True and body["eligible"] is True
        assert body["limit"] == 3 and body["used"] == 0 and body["remaining"] == 3
        assert body["timezone"] == "Asia/Saigon"

        # Student with assignment bridge ONLY (no Writing code) MUST be denied
        env.has_writing_code = False
        env.has_assignment_bridge = True
        r_no_code = client.get("/api/writing/self-practice/eligibility", headers=_AUTH)
        assert r_no_code.status_code == 200
        assert r_no_code.json()["eligible"] is False
        assert r_no_code.json()["reason"] == "writing_permission_required"

        r_post = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK})
        assert r_post.status_code == 403


def test_feature_disabled_blocks_self_practice_cleanly(env, monkeypatch):
    monkeypatch.setattr("config.settings.WRITING_SELF_PRACTICE_ENABLED", False)
    with TestClient(app) as client:
        el = client.get("/api/writing/self-practice/eligibility", headers=_AUTH).json()
        assert el["enabled"] is False and el["eligible"] is False
        assert client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK}).status_code == 403


def test_session_create_reuse_draft_and_fr003_validation(env):
    with TestClient(app) as client:
        assert client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_INACTIVE}).status_code == 409
        assert client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_EXAM}).status_code == 409
        assert client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_TEST}).status_code == 404

        r1 = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK})
        assert r1.status_code == 200
        d1 = r1.json()
        assert d1["reused"] is False
        sid = d1["session_id"]

        patch_r = client.patch(
            f"/api/writing/self-practice/sessions/{sid}/draft",
            headers=_AUTH,
            json={"draft_text": "One two three four", "elapsed_seconds": 42},
        )
        assert patch_r.status_code == 200 and patch_r.json()["word_count"] == 4

        r2 = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK})
        assert r2.status_code == 200 and r2.json()["reused"] is True
        assert r2.json()["session_id"] == sid and r2.json()["elapsed_seconds"] == 42
        assert env.store.tables["writing_assignments"] == []
        assert env.store.tables["writing_drafts"] == []


def test_credit_metering_full_deliver_orphan_rollback_and_daily_quota_zero_ai_calls(env, monkeypatch):
    env.metering = True
    with TestClient(app) as client:
        # 1) Credit reserve refused -> orphan essay rolled back, quota released, draft preserved
        env.credit_reserve_error = credits.CreditRefused("insufficient_credits", "online", 0)
        s1 = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK}).json()["session_id"]
        req_retry = str(uuid4())
        r_402 = client.post(
            f"/api/writing/self-practice/sessions/{s1}/submit",
            headers=_AUTH,
            json={"essay_text": _VALID_TEXT, "request_id": req_retry},
        )
        assert r_402.status_code == 402
        assert env.store.tables["writing_essays"] == []
        assert env.store.tables["writing_self_practice_daily_quota"][0]["used_count"] == 0
        assert env.grader_calls == 0

        # Retry with SAME request_id succeeds cleanly -> 1 essay, 1 credit hold, 1 delivered essay
        env.credit_reserve_error = None
        for idx in range(3):
            sid = s1 if idx == 0 else client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK}).json()["session_id"]
            rid = req_retry if idx == 0 else str(uuid4())
            res = client.post(
                f"/api/writing/self-practice/sessions/{sid}/submit",
                headers=_AUTH,
                json={"essay_text": _VALID_TEXT, "request_id": rid},
            )
            assert res.status_code == 200, res.text
        assert len(env.store.tables["writing_essays"]) == 3
        assert all(e["status"] == "delivered" and e["is_self_practice"] is True for e in env.store.tables["writing_essays"])
        assert env.grader_calls == 3
        assert env.store.tables["writing_assignments"] == []
        assert env.store.tables["writing_drafts"] == []

        # 4th submit -> 429 daily_limit_reached, ZERO AI grader calls, ZERO credit reserve!
        calls_before = env.grader_calls
        credits_before = sum(1 for c in env.store.calls if c["table"] == "fn_credit_reserve")
        s4 = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK}).json()["session_id"]
        r4 = client.post(
            f"/api/writing/self-practice/sessions/{s4}/submit",
            headers=_AUTH,
            json={"essay_text": _VALID_TEXT, "request_id": str(uuid4())},
        )
        assert r4.status_code == 429 and r4.json()["detail"]["error_code"] == "daily_limit_reached"
        assert env.grader_calls == calls_before
        assert sum(1 for c in env.store.calls if c["table"] == "fn_credit_reserve") == credits_before

        # Increasing WRITING_SELF_PRACTICE_DAILY_LIMIT to 4 unblocks 4th cleanly
        monkeypatch.setattr("config.settings.WRITING_SELF_PRACTICE_DAILY_LIMIT", 4)
        r4_ok = client.post(
            f"/api/writing/self-practice/sessions/{s4}/submit",
            headers=_AUTH,
            json={"essay_text": _VALID_TEXT, "request_id": str(uuid4())},
        )
        assert r4_ok.status_code == 200


def test_used_up_turns_still_open_and_save_a_draft_and_only_submit_is_refused(env):
    """Item 961: the UI keeps "Tiếp tục nháp" open on this promise."""
    base = "/api/writing/self-practice"
    with TestClient(app) as client:
        first = client.post(f"{base}/sessions", headers=_AUTH, json={"prompt_id": P_OK}).json()
        sid = first["session_id"]
        env.store.tables["writing_self_practice_daily_quota"].append(
            {"user_id": U1, "quota_date": first["quota"]["quota_date"], "used_count": 3}
        )

        elig = client.get(f"{base}/eligibility", headers=_AUTH).json()
        assert elig["remaining"] == 0
        assert [s["prompt_id"] for s in elig["active_sessions"]] == [P_OK]

        opened = client.post(f"{base}/sessions", headers=_AUTH, json={"prompt_id": P_OK})
        assert opened.status_code == 200 and opened.json()["reused"] is True
        assert opened.json()["session_id"] == sid and opened.json()["quota"]["remaining"] == 0

        saved = client.patch(f"{base}/sessions/{sid}/draft", headers=_AUTH, json={"draft_text": "Still writing today"})
        assert saved.status_code == 200
        again = client.post(f"{base}/sessions", headers=_AUTH, json={"prompt_id": P_OK}).json()
        assert again["draft_text"] == "Still writing today"

        refused = client.post(
            f"{base}/sessions/{sid}/submit", headers=_AUTH, json={"essay_text": _VALID_TEXT, "request_id": str(uuid4())},
        )
        assert refused.status_code == 429 and refused.json()["detail"]["error_code"] == "daily_limit_reached"
        assert env.grader_calls == 0


@pytest.mark.asyncio
async def test_concurrent_submit_commit_transport_recovery_and_cas_dispatch(env):
    env.metering = True
    with TestClient(app) as client:
        sid = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK}).json()["session_id"]

    # Case A: Same request_id when reserve reports submission_in_progress -> 202 with zero side effects
    real_reserve = env.store.rpc_handlers.get("fn_writing_self_practice_reserve")
    env.store.rpc_handlers["fn_writing_self_practice_reserve"] = lambda _p: {"status": "submission_in_progress", "lease_generation": 1}
    with TestClient(app) as client:
        r_202 = client.post(
            f"/api/writing/self-practice/sessions/{sid}/submit",
            headers=_AUTH,
            json={"essay_text": _VALID_TEXT, "request_id": str(uuid4())},
        )
    assert r_202.status_code == 202 and r_202.json()["status"] == "submitting"
    assert env.store.tables["writing_essays"] == [] and env.grader_calls == 0
    env.store.rpc_handlers.pop("fn_writing_self_practice_reserve", None)

    # Case B: Transport error on commit AFTER DB actually committed -> canonical readback recovers!
    req_rec = str(uuid4())

    def commit_writes_then_raises(params):
        res = env.store._rpc_commit(params)
        raise RuntimeError(f"Simulated response drop after commit {res['essay_id']}")

    env.store.rpc_handlers["fn_writing_self_practice_commit"] = commit_writes_then_raises
    with TestClient(app) as client:
        r_rec = client.post(
            f"/api/writing/self-practice/sessions/{sid}/submit",
            headers=_AUTH,
            json={"essay_text": _VALID_TEXT, "request_id": req_rec},
        )
    assert r_rec.status_code == 200, r_rec.text
    assert len(env.store.tables["writing_essays"]) == 1
    assert env.released_holds == []
    assert env.grader_calls == 1
    env.store.rpc_handlers.pop("fn_writing_self_practice_commit", None)

    # Case C: Double CAS dispatch on the same queued job -> only 1 AI grade executes
    eid2 = str(uuid4())
    jid2 = str(uuid4())
    env.store.tables["writing_essays"].append({
        "id": eid2, "student_id": S1, "task_type": "task2", "prompt_text": "P",
        "essay_text": _VALID_TEXT, "analysis_level": 3, "form_of_address": "em",
        "selected_model": "gemini-3.5-flash", "grading_tier": "standard", "status": "pending",
        "review_mode": "ai_instant", "is_self_practice": True,
    })
    env.store.tables["writing_jobs"].append({
        "id": jid2, "essay_id": eid2, "job_type": "analyze", "status": "queued", "attempt_count": 0, "max_attempts": 3,
    })
    before = env.grader_calls
    await asyncio.gather(
        essay_service._bg_grade_essay(eid2, jid2, cas_queued=True),
        essay_service._bg_grade_essay(eid2, jid2, cas_queued=True),
    )
    assert env.grader_calls - before == 1


def test_commit_unknown_readback_failure_preserves_essay_credit_and_job_until_reconcile(env):
    env.metering = True
    with TestClient(app) as client:
        sid = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK}).json()["session_id"]

    # 1. Commit succeeds in PG then response drops AND first readback fails -> outcome='unknown'.
    #    Must keep essay + credit hold + writing_jobs intact and return 202 for request_id reconciliation.
    req_unknown = str(uuid4())

    def commit_writes_then_raises(params):
        res = env.store._rpc_commit(params)
        raise RuntimeError(f"Simulated commit response drop {res['essay_id']}")

    env.store.rpc_handlers["fn_writing_self_practice_commit"] = commit_writes_then_raises
    env.store.fail_table = ("writing_self_practice_quota_events", "select")
    with TestClient(app) as client:
        r_unknown = client.post(
            f"/api/writing/self-practice/sessions/{sid}/submit",
            headers=_AUTH,
            json={"essay_text": _VALID_TEXT, "request_id": req_unknown},
        )
    assert r_unknown.status_code == 202, r_unknown.text
    assert r_unknown.json()["status"] == "submitting"
    assert len(env.store.tables["writing_essays"]) == 1
    assert len(env.store.tables["writing_jobs"]) == 1
    assert env.released_holds == []
    assert env.store.tables["writing_self_practice_daily_quota"][0]["used_count"] == 1
    committed_essay_id = env.store.tables["writing_essays"][0]["id"]

    # 2. Next reconciliation read succeeds -> resolves the same committed essay, credit hold, and job.
    env.store.fail_table = None
    env.store.rpc_handlers.pop("fn_writing_self_practice_commit", None)
    with TestClient(app) as client:
        r_reconcile = client.get(
            f"/api/writing/self-practice/sessions/{sid}/submission",
            params={"request_id": req_unknown},
            headers=_AUTH,
        )
    assert r_reconcile.status_code == 200, r_reconcile.text
    assert r_reconcile.json()["essay_id"] == committed_essay_id
    assert len(env.store.tables["writing_essays"]) == 1
    assert len(env.store.tables["writing_jobs"]) == 1
    assert env.released_holds == []
    assert env.grader_calls == 1

    # 3. Confirmed uncommitted (commit aborted before write, lease revoked by guarded release) -> cleans up cleanly.
    with TestClient(app) as client:
        sid2 = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK}).json()["session_id"]

    def commit_aborts_before_write(_params):
        raise RuntimeError("Simulated pre-commit transport failure")

    env.store.rpc_handlers["fn_writing_self_practice_commit"] = commit_aborts_before_write
    with TestClient(app) as client:
        r_uncommitted = client.post(
            f"/api/writing/self-practice/sessions/{sid2}/submit",
            headers=_AUTH,
            json={"essay_text": _VALID_TEXT, "request_id": str(uuid4())},
        )
    assert r_uncommitted.status_code == 500
    assert len(env.store.tables["writing_essays"]) == 1  # only essay from case 1 remains
    assert len(env.released_holds) == 1
    assert env.store.tables["writing_self_practice_daily_quota"][0]["used_count"] == 1
    env.store.rpc_handlers.pop("fn_writing_self_practice_commit", None)


def test_stale_lease_rolls_back_orphan_and_terminal_fail_refunds_quota(env, monkeypatch):
    env.metering = True
    with TestClient(app) as client:
        sid = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK}).json()["session_id"]

    # Stale commit returns stale_lease -> orphan essay removed & credit released
    env.store.rpc_handlers["fn_writing_self_practice_commit"] = lambda _p: {"status": "stale_lease"}
    with TestClient(app) as client:
        r_stale = client.post(
            f"/api/writing/self-practice/sessions/{sid}/submit",
            headers=_AUTH,
            json={"essay_text": _VALID_TEXT, "request_id": str(uuid4())},
        )
    assert r_stale.status_code == 409 and r_stale.json()["detail"]["error_code"] == "stale_lease"
    assert env.store.tables["writing_essays"] == []
    assert len(env.released_holds) == 1
    env.store.rpc_handlers.pop("fn_writing_self_practice_commit", None)

    # Normal commit then terminal grader failure -> refunds both credit & daily quota once
    env.store.tables["writing_self_practice_sessions"] = []
    env.store.tables["writing_self_practice_daily_quota"] = []
    env.store.tables["writing_self_practice_quota_events"] = []
    monkeypatch.setattr("config.settings.WRITING_GRADING_MAX_ATTEMPTS", 1)
    with TestClient(app) as client:
        sid2 = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK}).json()["session_id"]
        with patch("services.essay_service.get_grader", side_effect=RuntimeError("AI down")):
            r_sub = client.post(
                f"/api/writing/self-practice/sessions/{sid2}/submit",
                headers=_AUTH,
                json={"essay_text": _VALID_TEXT, "request_id": str(uuid4())},
            )
    assert r_sub.status_code == 200
    assert env.store.tables["writing_self_practice_daily_quota"][0]["used_count"] == 0
    assert any(c["table"] == "fn_credit_release_for_resource" for c in env.store.calls)


def test_isolation_my_essays_retry_fallback_and_pre515_safety(env):
    e_sp = str(uuid4())
    e_class = str(uuid4())
    e_exam = str(uuid4())
    env.store.tables["writing_essays"] = [
        {
            "id": e_sp, "student_id": S1, "task_type": "task2", "prompt_text": "SP",
            "essay_text": _VALID_TEXT, "status": "delivered", "created_at": "2026-12-04T01:00:00Z",
            "is_self_practice": True, "self_practice_prompt_id": P_OK, "analysis_level": 3,
            "selected_model": "gemini-3.5-flash", "word_count": 60, "deleted_at": None,
        },
        {
            "id": e_class, "student_id": S1, "task_type": "task2", "prompt_text": "Class",
            "essay_text": _VALID_TEXT, "status": "delivered", "created_at": "2026-12-04T02:00:00Z",
            "is_self_practice": False, "self_practice_prompt_id": None, "analysis_level": 3,
            "selected_model": "gemini-3.5-flash", "word_count": 60, "deleted_at": None,
        },
        {
            "id": e_exam, "student_id": S1, "task_type": "task2", "prompt_text": "Exam",
            "essay_text": _VALID_TEXT, "status": "delivered", "created_at": "2026-12-04T03:00:00Z",
            "is_self_practice": False, "self_practice_prompt_id": None, "analysis_level": 3,
            "selected_model": "gemini-3.5-flash", "word_count": 60, "deleted_at": None,
        },
    ]
    env.store.tables["writing_assignments"] = [
        {"id": str(uuid4()), "essay_id": e_class, "student_id": S1, "prompt_id": P_OK, "assigned_by": "inst-1"},
        {"id": str(uuid4()), "essay_id": e_exam, "student_id": S1, "prompt_id": P_EXAM, "assigned_by": "inst-1"},
    ]

    # Instructor & staff attention MUST exclude self-practice essay
    owned_ids = instructor_access.instructor_owned_essay_ids("inst-1")
    assert e_sp not in owned_ids and e_class in owned_ids
    assert instructor_access._essay_owned_by("inst-1", e_sp) is False
    assert e_sp not in {r["id"] for r in essay_service.list_essays(owner_id="inst-1")}

    ctx = staff_attention._Ctx(
        now=datetime.now(timezone.utc), thresholds={"review_hours": 24, "regrade_hours": 24},
        cohort_ids=None, viewer_id="admin-1", hide_test=False,
    )
    env.store.tables["writing_essays"][0]["status"] = "graded"
    assert e_sp not in {r["id"] for r in staff_attention.review_essays(ctx)}
    env.store.tables["writing_essays"][0]["status"] = "delivered"

    # /my-essays & /my-essays/{id} retry resolution (without mutating class assignment!)
    with TestClient(app) as client:
        listed = client.get("/api/writing/my-essays", headers=_AUTH).json()
        by_id = {x["id"]: x for x in listed["essays"]}
        # The prompt bank reads which prompts were answered; class work is not one of them.
        assert listed["self_practice_prompts_known"] is True
        assert by_id[e_sp]["self_practice_prompt_id"] == P_OK
        assert by_id[e_class]["self_practice_prompt_id"] is None
        assert by_id[e_sp]["is_self_practice"] is True and by_id[e_class]["is_self_practice"] is False

        d_class = client.get(f"/api/writing/my-essays/{e_class}", headers=_AUTH).json()["essay"]
        assert d_class["is_self_practice"] is False and d_class["retry_eligible"] is True
        assert d_class["retry_prompt_id"] == P_OK

        d_exam = client.get(f"/api/writing/my-essays/{e_exam}", headers=_AUTH).json()["essay"]
        assert d_exam["retry_eligible"] is False and d_exam["retry_prompt_id"] is None

    # Pre-515 DB simulation: queries degrade gracefully without 500 AND
    # ai_instant class delivery still transitions graded -> delivered with metering on.
    env.store.simulate_pre_515 = True
    env.metering = True
    e_pre515 = str(uuid4())
    env.store.tables["writing_essays"].append({
        "id": e_pre515, "student_id": S1, "task_type": "task2", "prompt_text": "Pre515",
        "essay_text": _VALID_TEXT, "status": "graded", "review_mode": "ai_instant",
        "created_at": "2026-12-04T04:00:00Z", "analysis_level": 3,
        "selected_model": "gemini-3.5-flash", "word_count": 60, "deleted_at": None,
    })
    assert instructor_access.instructor_owned_essay_ids("inst-1")
    with TestClient(app) as client:
        pre515 = client.get("/api/writing/my-essays", headers=_AUTH)
        assert pre515.status_code == 200
        # Not readable is said as such, never as "no prompt was answered".
        assert pre515.json()["self_practice_prompts_known"] is False
        assert all(x["self_practice_prompt_id"] is None for x in pre515.json()["essays"])
    essay_service._settle_writing_credit_after_grade(e_pre515)
    assert next(e for e in env.store.tables["writing_essays"] if e["id"] == e_pre515)["status"] == "delivered"

    # Also verify pre-515 ai_instant delivery when WRITING_SELF_PRACTICE_ENABLED=False
    from config import settings as cfg_settings
    prev_sp = cfg_settings.WRITING_SELF_PRACTICE_ENABLED
    cfg_settings.WRITING_SELF_PRACTICE_ENABLED = False
    try:
        e_pre515_off = str(uuid4())
        env.store.tables["writing_essays"].append({
            "id": e_pre515_off, "student_id": S1, "task_type": "task2", "prompt_text": "Pre515Off",
            "essay_text": _VALID_TEXT, "status": "graded", "review_mode": "ai_instant",
            "created_at": "2026-12-04T04:05:00Z", "analysis_level": 3,
            "selected_model": "gemini-3.5-flash", "word_count": 60, "deleted_at": None,
        })
        essay_service._settle_writing_credit_after_grade(e_pre515_off)
        assert next(e for e in env.store.tables["writing_essays"] if e["id"] == e_pre515_off)["status"] == "delivered"
    finally:
        cfg_settings.WRITING_SELF_PRACTICE_ENABLED = prev_sp


def test_flagged_spam_legacy_code_and_admin_queue_filters(env):
    env.metering = True
    env.legacy_code = True

    with TestClient(app) as client:
        # 1) Spam/too-short essay locks session as delivered flagged essay, 0 quota burned, 0 AI calls
        s_flag = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK}).json()["session_id"]
        r_flag = client.post(
            f"/api/writing/self-practice/sessions/{s_flag}/submit",
            headers=_AUTH,
            json={"essay_text": "short spam", "request_id": str(uuid4())},
        )
        assert r_flag.status_code == 200 and r_flag.json()["is_flagged"] is True
        assert env.grader_calls == 0
        assert env.store.tables["writing_self_practice_daily_quota"] == []

        # 2) Legacy code user pays 0 credits yet receives instant AI delivery
        s_leg = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK}).json()["session_id"]
        r_leg = client.post(
            f"/api/writing/self-practice/sessions/{s_leg}/submit",
            headers=_AUTH,
            json={"essay_text": _VALID_TEXT, "request_id": str(uuid4())},
        )
        assert r_leg.status_code == 200
        assert env.grader_calls == 1
        assert not any(c["table"] == "fn_credit_reserve" for c in env.store.calls)
        delivered_sp = [e for e in env.store.tables["writing_essays"] if e["id"] == r_leg.json()["essay_id"]]
        assert delivered_sp and delivered_sp[0]["status"] == "delivered"

    # 3) Admin queue /essay-queue?self_practice=true & /essays?self_practice=true/false
    e_id = r_leg.json()["essay_id"]
    e_regular = str(uuid4())
    env.store.tables["writing_essays"].append({
        "id": e_regular, "student_id": S1, "task_type": "task2", "prompt_text": "Class Essay",
        "essay_text": _VALID_TEXT, "analysis_level": 3, "selected_model": "gemini-3.5-flash",
        "word_count": 100, "status": "graded", "created_at": "2026-12-03T00:00:00Z",
        "delivered_at": None, "error_message": None, "sitting_id": None, "grading_skipped_at": None,
        "is_self_practice": False, "deleted_at": None,
    })
    env.store.rpc_handlers["fn_admin_writing_queue_page_v2"] = lambda params: {
        "essay_ids": [e_id] if params.get("p_self_practice") is True else [],
        "essay_rows": [
            {
                "id": e_id, "student_id": S1, "task_type": "task2", "status": "delivered",
                "analysis_level": 3, "selected_model": "gemini-3.5-flash", "word_count": 120,
                "created_at": "2026-12-04T00:00:00Z", "delivered_at": "2026-12-04T00:01:00Z",
                "error_message": None, "sitting_id": None, "grading_skipped_at": None,
                "is_self_practice": True, "student_full_name": "Minh Thu", "student_code": "MT-01",
                "deadline": None,
            }
        ] if params.get("p_self_practice") is True else [],
        "total": 1 if params.get("p_self_practice") is True else 0,
    }
    with patch.object(admin_writing, "supabase_admin", env.store), \
         patch("routers.admin_writing.require_admin", new=AsyncMock(return_value={"id": "admin-1"})):
        with TestClient(app) as client:
            r_adm = client.get("/admin/writing/essay-queue?self_practice=true", headers=_AUTH)
            assert r_adm.status_code == 200
            assert len(r_adm.json()["items"]) == 1 and r_adm.json()["items"][0]["is_self_practice"] is True
            r_list = client.get("/admin/writing/essays?self_practice=true", headers=_AUTH)
            assert r_list.status_code == 200
            assert len(r_list.json()) == 2 and all(r["is_self_practice"] is True for r in r_list.json())
            r_reg = client.get("/admin/writing/essays?self_practice=false", headers=_AUTH)
            assert r_reg.status_code == 200 and [r["id"] for r in r_reg.json()] == [e_regular]


def test_r1_c1_flagged_fencing_and_m1_superseded_commit_recovery(env):
    env.metering = True
    with TestClient(app) as client:
        # C1: Stale flagged executor returns 409 without deleting committed winner essay.
        s_flag = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK}).json()["session_id"]
        winner_flag_id = str(uuid4())
        env.store.tables["writing_essays"].append({
            "id": winner_flag_id, "student_id": S1, "task_type": "task2", "prompt_text": "Winner Flag",
            "essay_text": "spam", "status": "delivered", "is_flagged": True,
            "is_self_practice": True, "self_practice_committed": True, "deleted_at": None,
        })
        sess_flag_row = next(s for s in env.store.tables["writing_self_practice_sessions"] if s["id"] == s_flag)

        def _fake_claim_and_steal(params):
            sess_flag_row["status"] = "submitted"
            sess_flag_row["submit_request_id"] = str(uuid4())
            sess_flag_row["submit_lease_generation"] = 2
            sess_flag_row["essay_id"] = winner_flag_id
            return {"status": "claimed", "lease_owner": True, "lease_generation": 1}

        env.store.rpc_handlers["fn_writing_self_practice_claim_flagged"] = _fake_claim_and_steal
        r_stale_flag = client.post(
            f"/api/writing/self-practice/sessions/{s_flag}/submit",
            headers=_AUTH,
            json={"essay_text": "short spam", "request_id": str(uuid4())},
        )
        assert r_stale_flag.status_code == 409
        assert any(e["id"] == winner_flag_id for e in env.store.tables["writing_essays"])

        # M1: Gen-1 commit RPC drops response; lease expires; Gen-2 wins with SAME request_id and distinct essay_B.
        env.store.rpc_handlers.pop("fn_writing_self_practice_claim_flagged", None)
        s_m1 = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK}).json()["session_id"]
        shared_req = str(uuid4())
        winner_essay_id = str(uuid4())
        env.store.tables["writing_essays"].append({
            "id": winner_essay_id, "student_id": S1, "task_type": "task2", "prompt_text": "Winner B",
            "essay_text": _VALID_TEXT, "status": "pending", "is_flagged": False,
            "is_self_practice": True, "self_practice_committed": True, "deleted_at": None,
        })

        def _commit_drop_after_gen2_wins(params):
            sess_row = next(s for s in env.store.tables["writing_self_practice_sessions"] if s["id"] == s_m1)
            evt_row = next(e for e in env.store.tables["writing_self_practice_quota_events"] if e["request_id"] == shared_req)
            sess_row["status"] = "submitted"
            sess_row["submit_lease_generation"] = 2
            sess_row["essay_id"] = winner_essay_id
            evt_row["state"] = "committed"
            evt_row["lease_generation"] = 2
            evt_row["essay_id"] = winner_essay_id
            raise RuntimeError("commit RPC transport timeout after gen-2 win")

        env.store.rpc_handlers["fn_writing_self_practice_commit"] = _commit_drop_after_gen2_wins
        r_m1 = client.post(
            f"/api/writing/self-practice/sessions/{s_m1}/submit",
            headers=_AUTH,
            json={"essay_text": _VALID_TEXT, "request_id": shared_req},
        )
        assert r_m1.status_code == 200
        assert r_m1.json()["essay_id"] == winner_essay_id
        assert any("res-1:request_failed" == h for h in env.released_holds)
        sp_essays = [e for e in env.store.tables["writing_essays"] if e.get("is_self_practice") and not e.get("self_practice_committed")]
        assert sp_essays == []
        assert any(e["id"] == winner_essay_id for e in env.store.tables["writing_essays"])


def test_r1_m2_reaper_cas_m3_uncommitted_visibility_m4_pre515_m5_cohort_m6_flag_off(env):
    from routers import admin_writing, admin_writing_cohorts
    from services import cohort_progress_aggregator
    from config import settings as cfg_settings

    # M3: Provisional uncommitted self-practice essay is hidden from student & admin & start-grading (404).
    e_prov = str(uuid4())
    env.store.tables["writing_essays"].append({
        "id": e_prov, "student_id": S1, "task_type": "task2", "prompt_text": "Provisional SP",
        "essay_text": _VALID_TEXT, "status": "pending", "created_at": "2026-12-04T01:00:00Z",
        "analysis_level": 3, "selected_model": "gemini-3.5-flash", "word_count": 60,
        "is_self_practice": True, "self_practice_committed": False, "deleted_at": None,
    })
    e_comm = str(uuid4())
    env.store.tables["writing_essays"].append({
        "id": e_comm, "student_id": S1, "task_type": "task2", "prompt_text": "Committed SP",
        "essay_text": _VALID_TEXT, "status": "graded", "review_mode": "ai_instant",
        "created_at": "2026-12-04T02:00:00Z", "analysis_level": 3, "selected_model": "gemini-3.5-flash",
        "word_count": 60, "is_self_practice": True, "self_practice_committed": True, "deleted_at": None,
    })
    with TestClient(app) as client:
        my_list = client.get("/api/writing/my-essays", headers=_AUTH).json()["essays"]
        assert [e["id"] for e in my_list] == [e_comm]
        assert client.get(f"/api/writing/my-essays/{e_prov}", headers=_AUTH).status_code == 404

    with patch.object(admin_writing, "supabase_admin", env.store), \
         patch("routers.admin_writing.require_admin", new=AsyncMock(return_value={"id": "admin-1"})):
        with TestClient(app) as client:
            assert [r["id"] for r in client.get("/admin/writing/essays?self_practice=true", headers=_AUTH).json()] == [e_comm]
            assert client.post(f"/admin/writing/essays/{e_prov}/start-grading", headers=_AUTH, json={}).status_code == 404
            assert client.post(f"/admin/writing/essays/{e_comm}/start-grading", headers=_AUTH, json={}).status_code == 409

    # M3: Credit rejection during submit leaves 0 essays & 0 jobs.
    env.metering = True
    env.credit_reserve_error = credits.CreditRefused("insufficient_credits", "online", balance=0)
    before_essays = len(env.store.tables["writing_essays"])
    before_jobs = len(env.store.tables["writing_jobs"])
    with TestClient(app) as client:
        s_cr = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK}).json()["session_id"]
        assert client.post(
            f"/api/writing/self-practice/sessions/{s_cr}/submit",
            headers=_AUTH,
            json={"essay_text": _VALID_TEXT, "request_id": str(uuid4())},
        ).status_code == 402
    assert len(env.store.tables["writing_essays"]) == before_essays
    assert len(env.store.tables["writing_jobs"]) == before_jobs
    env.credit_reserve_error = None

    # M4: Pre-515 admin queue degrades gracefully across only / exclude / all.
    def _missing_v2(_params):
        raise _FakeAPIError("PGRST202: Could not find the function public.fn_admin_writing_queue_page_v2")

    env.store.rpc_handlers["fn_admin_writing_queue_page_v2"] = _missing_v2
    env.store.rpc_handlers["fn_admin_writing_queue_page"] = lambda _p: {"essay_ids": [], "essay_rows": [], "total": 0}
    only_page = essay_service.list_essays_page(self_practice=True, limit=10, offset=0)
    excl_page = essay_service.list_essays_page(self_practice=False, limit=10, offset=0)
    assert only_page["items"] == [] and only_page["total"] == 0
    assert excl_page["items"] == [] and excl_page["total"] == 0

    # M5: Cohort progress & cohort student drill-down exclude self-practice essays.
    cohort_id = str(uuid4())
    e_cls = str(uuid4())
    env.store.tables["writing_essays"].append({
        "id": e_cls, "student_id": S1, "task_type": "task2", "prompt_text": "Class",
        "essay_text": _VALID_TEXT, "status": "delivered", "is_flagged": False,
        "created_at": "2026-12-04T03:00:00Z", "is_self_practice": False, "deleted_at": None,
    })
    env.store.tables["writing_feedback_current"].append({"essay_id": e_cls, "overall_band_score": 6.5})
    env.store.tables["writing_feedback_current"].append({"essay_id": e_comm, "overall_band_score": 8.5})
    with patch.object(admin_writing_cohorts, "supabase_admin", env.store), \
         patch.object(admin_writing_cohorts, "student_is_active_in_cohort", return_value=True), \
         patch.object(admin_writing_cohorts, "require_admin", new=AsyncMock(return_value={"id": "admin-1"})):
        with TestClient(app) as client:
            drill = client.get(f"/admin/writing/cohorts/{cohort_id}/students/{S1}/essays", headers=_AUTH).json()["essays"]
            assert [r["id"] for r in drill] == [e_cls]

    e_rows = cohort_progress_aggregator._fetch_by_ids(
        env.store, "writing_essays", "id, student_id, created_at, status, is_self_practice",
        "student_id", [S1], extra=lambda q: q.is_("deleted_at", "null"),
    )
    assert any(r.get("is_self_practice") for r in e_rows)
    with patch.object(
        cohort_progress_aggregator,
        "active_students_for_cohort",
        return_value=[{"id": S1, "student_code": "MT-01", "full_name": "Minh Thu", "user_id": U1, "target_band": 7.0}],
    ):
        env.store.tables.setdefault("sessions", [])
        env.store.tables.setdefault("reading_test_attempts", [])
        env.store.tables.setdefault("listening_test_attempts", [])
        env.store.tables.setdefault("dictation_sessions", [])
        env.store.tables.setdefault("class_assignments", [])
        prog = cohort_progress_aggregator.cohort_progress(env.store, cohort_id)
        stu_row = next(s for s in prog["students"] if s["student_id"] == S1)
        assert stu_row["skills"]["writing"]["attempts"] == 1
        assert stu_row["skills"]["writing"]["last_band"] == 6.5

    # M6: WRITING_SELF_PRACTICE_ENABLED=False AND metering=False mid-flight still delivers committed ai_instant self-practice essay.
    env.metering = False
    prev_sp = cfg_settings.WRITING_SELF_PRACTICE_ENABLED
    cfg_settings.WRITING_SELF_PRACTICE_ENABLED = False
    try:
        essay_service._settle_writing_credit_after_grade(e_comm)
        assert next(e for e in env.store.tables["writing_essays"] if e["id"] == e_comm)["status"] == "delivered"
    finally:
        cfg_settings.WRITING_SELF_PRACTICE_ENABLED = prev_sp

    # M2: Real CAS update execution (zero swallowed AttributeErrors) across requeue & exhausted branches + _bg_grade_essay CAS.
    class _RealCasQuery:
        def __init__(self, store, table):
            self._store = store
            self._table = table
            self._op = "select"
            self._payload = None
            self._filters = []
            self._cols = "*"

        def select(self, cols="*", **_k): self._op = "select"; self._cols = cols; return self
        def update(self, payload): self._op = "update"; self._payload = payload; return self
        def delete(self): self._op = "delete"; return self
        def insert(self, payload): self._op = "insert"; self._payload = payload; return self
        def eq(self, c, v): self._filters.append(("eq", c, v)); return self
        def in_(self, c, vs): self._filters.append(("in", c, set(vs))); return self
        def is_(self, c, v): self._filters.append(("is", c, v)); return self
        def lt(self, c, v): self._filters.append(("lt", c, v)); return self
        def limit(self, _n): return self

        def _match(self, row):
            for op, c, v in self._filters:
                rv = row.get(c)
                if op == "eq" and rv != v and str(rv) != str(v):
                    return False
                if op == "in" and rv not in v:
                    return False
                if op == "is" and ((v == "null" and rv is not None) or (v == "not.null" and rv is None)):
                    return False
                if op == "lt" and (rv is None or str(rv) >= str(v)):
                    return False
            return True

        def execute(self):
            rows = self._store[self._table]
            if self._op == "select":
                res = [dict(r) for r in rows if self._match(r)]
                if self._table == "writing_jobs" and self._store.get("mutate_on_select"):
                    # Simulate a racing worker claiming/finishing the job right after candidate read.
                    for r in rows:
                        r.update(self._store["mutate_on_select"])
                    self._store["mutate_on_select"] = None
                return SimpleNamespace(data=res)
            if self._op == "update":
                self._store["update_calls"].append((self._table, list(self._filters), dict(self._payload)))
                matched = []
                for r in rows:
                    if self._match(r):
                        r.update(self._payload)
                        matched.append(dict(r))
                return SimpleNamespace(data=matched)
            if self._op == "delete":
                kept, deleted = [], []
                for r in rows:
                    if self._match(r):
                        deleted.append(dict(r))
                    else:
                        kept.append(r)
                self._store[self._table] = kept
                return SimpleNamespace(data=deleted)
            return SimpleNamespace(data=[])

    class _RealCasDB:
        def __init__(self, tables, mutate_on_select=None):
            self._s = {**tables, "update_calls": [], "mutate_on_select": mutate_on_select}

        def table(self, name):
            return _RealCasQuery(self._s, name)

    # 2a) Requeue branch CAS skip when live worker advances status='running', attempt_count=1.
    requeue_job = {
        "id": str(uuid4()), "essay_id": e_cls, "job_type": "analyze", "status": "queued",
        "created_at": "2026-01-01T00:00:00+00:00", "started_at": "2026-01-01T00:00:00+00:00",
        "attempt_count": 0, "max_attempts": 3, "job_payload": {},
    }
    cas_db_req = _RealCasDB(
        {
            "writing_jobs": [dict(requeue_job)],
            "writing_essays": [{"id": e_cls, "status": "grading", "grading_tier": "standard", "selected_model": "gemini-2.5-pro", "deleted_at": None}],
        },
        mutate_on_select={"status": "running", "attempt_count": 1},
    )
    requeue_mock = AsyncMock()
    with patch.object(essay_service, "supabase_admin", cas_db_req), \
         patch.object(essay_service, "_schedule_requeue", requeue_mock), \
         patch.object(essay_service, "_record_attempt_failure", lambda *_a, **_k: None):
        reap_summary = asyncio.run(essay_service.reap_stuck_grading_jobs(now=datetime(2026, 6, 29, 12, 0, 0, tzinfo=timezone.utc)))
    assert len(cas_db_req._s["update_calls"]) == 1
    assert reap_summary["skipped"] == 1 and reap_summary["requeued"] == 0
    requeue_mock.assert_not_called()

    # 2b) Exhausted branch CAS skip when live worker already finished job (status='succeeded'), keeping essay 'delivered'.
    ex_job = {
        "id": str(uuid4()), "essay_id": e_cls, "job_type": "analyze", "status": "running",
        "created_at": "2026-01-01T00:00:00+00:00", "started_at": "2026-01-01T00:00:00+00:00",
        "attempt_count": 3, "max_attempts": 3, "job_payload": {},
    }
    cas_db_ex = _RealCasDB(
        {
            "writing_jobs": [dict(ex_job)],
            "writing_essays": [{"id": e_cls, "status": "grading", "grading_tier": "standard", "selected_model": "gemini-2.5-pro", "deleted_at": None}],
        },
        mutate_on_select={"status": "succeeded"},
    )
    with patch.object(essay_service, "supabase_admin", cas_db_ex), \
         patch.object(essay_service, "_record_attempt_failure", lambda *_a, **_k: None):
        ex_summary = asyncio.run(essay_service.reap_stuck_grading_jobs(now=datetime(2026, 6, 29, 12, 0, 0, tzinfo=timezone.utc)))
    assert len(cas_db_ex._s["update_calls"]) == 1 and cas_db_ex._s["update_calls"][0][0] == "writing_jobs"
    assert cas_db_ex._s["writing_essays"][0]["status"] == "grading"
    assert ex_summary["skipped"] == 1 and ex_summary["failed"] == 0

    # 2c) _bg_grade_essay(..., cas_queued=True) fences on attempt_count as well as status='queued'.
    bg_job_id = str(uuid4())
    cas_db_bg = _RealCasDB(
        {
            "writing_jobs": [{"id": bg_job_id, "essay_id": e_cls, "status": "queued", "attempt_count": 2, "max_attempts": 3, "job_payload": {}}],
            "writing_essays": [{"id": e_cls, "status": "pending", "deleted_at": None}],
        }
    )
    # Simulate stale dispatch reading attempt_count=2 while another claim already ran attempt_count=2->3->requeued:
    orig_bg_exec = _RealCasQuery.execute

    def _bump_before_claim(self):
        res = orig_bg_exec(self)
        if self._table == "writing_jobs" and self._op == "select":
            self._store["writing_jobs"][0]["attempt_count"] = 3
        return res

    with patch.object(essay_service, "supabase_admin", cas_db_bg), \
         patch.object(_RealCasQuery, "execute", _bump_before_claim):
        asyncio.run(essay_service._bg_grade_essay(e_cls, bg_job_id, cas_queued=True))
    assert all(tbl != "writing_essays" for tbl, _, _ in cas_db_bg._s["update_calls"])


def test_r2_m1_all_read_paths_orphan_reaper_and_m3_paste_validation(env):
    from routers import admin_writing, admin_writing_cohorts, writing_student as ws_router
    from services import (
        admin_learner_attempts,
        admin_learner_profile,
        student_home_aggregator,
        student_skill_hub,
        student_today,
    )

    # Seed committed class essay + uncommitted provisional normal AND flagged ('delivered') essays!
    e_cls_deliv = str(uuid4())
    e_prov_pend = str(uuid4())
    e_prov_flag = str(uuid4())
    e_prov_deliv = str(uuid4())
    env.store.tables["students"][0]["archived_at"] = None
    env.store.tables["writing_essays"] = [
        {
            "id": e_cls_deliv, "student_id": S1, "task_type": "task2", "prompt_text": "Class delivered",
            "essay_text": _VALID_TEXT, "status": "delivered", "is_flagged": False,
            "created_at": "2026-12-04T01:00:00Z", "delivered_at": "2026-12-04T02:00:00Z",
            "student_first_viewed_at": None, "sitting_id": None, "admin_reviewed_at": "2026-12-04T01:30:00Z",
            "is_self_practice": False, "self_practice_committed": True, "hide_subbands": False, "deleted_at": None,
            "writing_feedback": {"overall_band_score": 7.0},
        },
        {
            "id": e_prov_pend, "student_id": S1, "task_type": "task2", "prompt_text": "Uncommitted pending",
            "essay_text": _VALID_TEXT, "status": "pending", "is_flagged": False,
            "created_at": "2026-12-04T05:00:00Z", "delivered_at": None,
            "student_first_viewed_at": None, "sitting_id": None,
            "is_self_practice": True, "self_practice_committed": False, "deleted_at": None,
        },
        {
            "id": e_prov_flag, "student_id": S1, "task_type": "task2", "prompt_text": "Uncommitted flagged",
            "essay_text": "spam", "status": "delivered", "is_flagged": True,
            "created_at": "2026-12-04T06:00:00Z", "delivered_at": "2026-12-04T06:00:00Z",
            "student_first_viewed_at": None, "sitting_id": None,
            "is_self_practice": True, "self_practice_committed": False, "deleted_at": None,
        },
        {
            "id": e_prov_deliv, "student_id": S1, "task_type": "task2", "prompt_text": "Uncommitted delivered",
            "essay_text": _VALID_TEXT, "status": "delivered", "is_flagged": False,
            "created_at": "2026-12-04T07:00:00Z", "delivered_at": "2026-12-04T07:00:00Z",
            "student_first_viewed_at": None, "sitting_id": None,
            "is_self_practice": True, "self_practice_committed": False, "deleted_at": None,
            "writing_feedback": {"overall_band_score": 4.0},
        },
    ]
    env.store.tables["writing_feedback_current"] = [
        {"essay_id": e_cls_deliv, "overall_band_score": 7.0},
        {"essay_id": e_prov_deliv, "overall_band_score": 4.0},
    ]
    env.store.tables["writing_feedback"] = [{"essay_id": e_cls_deliv, "grading_duration_ms": 1000, "created_at": "2026-12-04T01:10:00Z", "cost_usd": 0.01, "tokens_input": 10, "tokens_output": 10}]
    env.store.tables["users"] = [{"id": U1, "today_seen_at": "2026-12-04T00:00:00Z", "today_seen_key": ""}]
    env.store.tables["student_cohort_memberships"] = []
    env.store.tables["essay_regrade_requests"] = []

    # 1) Student home aggregator counts ONLY e_cls_deliv (not e_prov_pend or e_prov_flag 'delivered'!).
    env.store.tables["students"][0]["updated_at"] = "2026-12-04T00:00:00Z"
    w_home = student_home_aggregator._build_writing(env.store, U1)
    assert w_home["essays_count"] == 1
    assert w_home["essays_in_progress"] == 0
    assert w_home["new_feedback_count"] == 1
    assert w_home["last_band"] == 7.0

    # 2) Student skill hub & today exclude uncommitted essays.
    hub_w = student_skill_hub._attempts_for(env.store, U1, "writing")
    assert [x["key"] for x in hub_w] == [e_cls_deliv]
    today_res = student_today.build_new_results(env.store, U1, datetime(2026, 12, 4, 10, 0, tzinfo=timezone.utc))
    assert [it["key"] for it in today_res["new_results"]] == [f"writing:{e_cls_deliv}"]

    # 3) Admin learner attempts & learner profile exclude uncommitted essays.
    person = admin_learner_profile.Person(user={"id": U1, "email": "u@example.test"}, student=env.store.tables["students"][0])
    with patch.object(admin_learner_attempts, "supabase_admin", env.store), \
         patch.object(admin_learner_profile, "supabase_admin", env.store):
        att_rows = admin_learner_attempts._writing(person, [S1])
        assert [r["id"] for r in att_rows] == [e_cls_deliv]
        env.store.tables.setdefault("grammar_sessions", [])
        env.store.tables.setdefault("quiz_sessions", [])
        env.store.tables.setdefault("sessions", [])
        env.store.tables.setdefault("mock_exam_sittings", [])
        prof_series = admin_learner_profile.scores(person)
        assert len(prof_series["writing"]) == 1

    # 4) Admin writing stats excludes uncommitted essays, export/regrade return 404 on uncommitted, cohort drill-down pushes is_self_practice=False to DB query.
    with patch.object(admin_writing, "supabase_admin", env.store), \
         patch("routers.admin_writing.require_admin", new=AsyncMock(return_value={"id": "admin-1"})), \
         patch.object(admin_writing_cohorts, "supabase_admin", env.store), \
         patch.object(admin_writing_cohorts, "student_is_active_in_cohort", return_value=True), \
         patch.object(admin_writing_cohorts, "require_admin", new=AsyncMock(return_value={"id": "admin-1"})), \
         patch.object(ws_router, "_content_window_closed", new=AsyncMock(return_value=False)):
        with TestClient(app) as client:
            stats = client.get("/admin/writing/stats", headers=_AUTH).json()
            assert stats["volume"]["total_live_essays"] == 1
            assert client.get(f"/api/writing/my-essays/{e_prov_flag}/export.docx", headers=_AUTH).status_code == 404
            assert client.get(f"/api/writing/my-essays/{e_prov_deliv}/export.docx", headers=_AUTH).status_code == 404
            assert client.post(f"/api/writing/essays/{e_prov_flag}/regrade-request", headers=_AUTH, json={"reason": "need detailed review of this essay " * 2}).status_code == 404
            assert client.post(f"/api/writing/essays/{e_prov_deliv}/regrade-request", headers=_AUTH, json={"reason": "need detailed review of this essay " * 2}).status_code == 404
            c_drill = client.get(f"/admin/writing/cohorts/{uuid4()}/students/{S1}/essays", headers=_AUTH).json()["essays"]
            assert [r["id"] for r in c_drill] == [e_cls_deliv]
            cohort_select_calls = [c for c in env.store.calls if c["table"] == "writing_essays" and c["op"] == "select" and ("eq", "is_self_practice", False) in c["filters"]]
            assert cohort_select_calls

    # 5) M1 reaper orphan sweep deletes aged (>15m) uncommitted rows & releases credit hold, keeping fresh (<15m) ones,
    #    refuses release when commit won ('already_committed'), and retains tombstone for retry if credit release returns None.
    e_aged = str(uuid4())
    e_fresh = str(uuid4())
    e_race_commit = str(uuid4())
    e_retry_cred = str(uuid4())
    now_t = datetime(2026, 12, 4, 12, 0, tzinfo=timezone.utc)
    env.store.tables["writing_essays"] = [
        {"id": e_aged, "student_id": S1, "created_at": "2026-12-04T11:30:00+00:00", "is_self_practice": True, "self_practice_committed": False, "deleted_at": None},
        {"id": e_fresh, "student_id": S1, "created_at": "2026-12-04T11:55:00+00:00", "is_self_practice": True, "self_practice_committed": False, "deleted_at": None},
        {"id": e_race_commit, "student_id": S1, "created_at": "2026-12-04T11:31:00+00:00", "is_self_practice": True, "self_practice_committed": False, "deleted_at": None},
    ]
    env.store.tables["writing_jobs"] = []

    def _racy_reap_rpc(params):
        if str(params.get("p_essay_id")) == e_race_commit:
            # Simulate concurrent commit winning inside DB before reap executes.
            for row in env.store.tables["writing_essays"]:
                if row["id"] == e_race_commit:
                    row["self_practice_committed"] = True
            return {"status": "already_committed"}
        return env.store._rpc_reap_orphan(params)

    env.store.rpc_handlers["fn_writing_self_practice_reap_orphan"] = _racy_reap_rpc
    asyncio.run(essay_service.reap_stuck_grading_jobs(now=now_t))
    remaining_ids = [e["id"] for e in env.store.tables["writing_essays"]]
    assert e_aged not in remaining_ids and e_fresh in remaining_ids and e_race_commit in remaining_ids
    released_eids = [c["payload"]["essay_id"] for c in env.store.calls if c["table"] == "fn_credit_release_for_resource"]
    assert e_aged in released_eids and e_race_commit not in released_eids

    # Retryability when credit release fails transiently (returns None while metering=True -> keeps tombstone -> retries on next pass):
    env.store.rpc_handlers.pop("fn_writing_self_practice_reap_orphan", None)
    env.store.calls.clear()
    env.metering = True
    env.store.tables["writing_essays"] = [
        {"id": e_retry_cred, "student_id": S1, "created_at": "2026-12-04T11:20:00+00:00", "is_self_practice": True, "self_practice_committed": False, "deleted_at": None},
    ]
    with patch.object(essay_service.credits, "release_for_resource", side_effect=[None, "released"]) as mock_rel:
        asyncio.run(essay_service.reap_stuck_grading_jobs(now=now_t))
        assert len(env.store.tables["writing_essays"]) == 1
        assert env.store.tables["writing_essays"][0]["deleted_at"] is not None
        asyncio.run(essay_service.reap_stuck_grading_jobs(now=now_t))
        assert env.store.tables["writing_essays"] == []
        assert mock_rel.call_count == 2
    env.metering = False

    # Metering-off vs ON->OFF flag-flip orphan cleanup (using real credits.release_for_resource):
    e_no_meter = str(uuid4())
    e_flip_hold = str(uuid4())
    env.store.tables["writing_essays"] = [
        {"id": e_no_meter, "student_id": S1, "created_at": "2026-12-04T11:10:00+00:00", "is_self_practice": True, "self_practice_committed": False, "deleted_at": None},
        {"id": e_flip_hold, "student_id": S1, "created_at": "2026-12-04T11:11:00+00:00", "is_self_practice": True, "self_practice_committed": False, "deleted_at": None},
    ]
    env.store.tables["credit_reservations"] = [
        {"id": str(uuid4()), "resource_type": "writing_essay", "resource_id": e_flip_hold, "status": "open"},
    ]
    env.store.calls.clear()
    env.metering = False
    # Restore genuine _settle_for_resource behavior for this check (returns None immediately when metering=False):
    with patch.object(credits, "release_for_resource", lambda rt, rid, rs: credits._settle_for_resource("fn_credit_release_for_resource", {"p_resource_type": rt, "p_resource_id": str(rid), "p_reason": rs})):
        env.store.fail_rpc = "fn_credit_release_for_resource"
        asyncio.run(essay_service.reap_stuck_grading_jobs(now=now_t))
        # e_no_meter (metering OFF, no hold) deletes immediately; e_flip_hold keeps tombstone when direct RPC fails.
        assert [e["id"] for e in env.store.tables["writing_essays"]] == [e_flip_hold]
        assert env.store.tables["writing_essays"][0]["deleted_at"] is not None
        assert env.store.tables["credit_reservations"][0]["status"] == "open"
        env.store.fail_rpc = None
        asyncio.run(essay_service.reap_stuck_grading_jobs(now=now_t))
    # Retry succeeds: open hold from prior metering=ON window is released & tombstone is deleted!
    assert env.store.tables["writing_essays"] == []
    assert env.store.tables["credit_reservations"][0]["status"] == "released"

    # 6) M3: Unvalidated paste_events payload returns 422 instead of crashing submit with 500 TypeError.
    with TestClient(app) as client:
        s_p = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK}).json()["session_id"]
        bad_patch = client.patch(
            f"/api/writing/self-practice/sessions/{s_p}/draft",
            headers=_AUTH,
            json={"draft_text": "hello", "paste_events": [{"char_count": "x"}]},
        )
        assert bad_patch.status_code == 422


def test_r4_m1_readers_m2_cas_m3_limit_and_quota_cleanup(env):
    from unittest.mock import MagicMock
    from fastapi import HTTPException
    from routers import admin_overview, admin_writing
    from services import (
        admin_learner_attempts,
        admin_learner_cost,
        admin_learner_directory,
        student_home_aggregator,
        student_service,
        student_skill_hub,
    )

    # 1) [M1-readers]: Uncommitted essay beyond 50-row limit on student_home + all remaining essay readers.
    committed_rows = [
        {
            "id": str(uuid4()), "student_id": S1, "task_type": "task2", "prompt_text": f"Essay {i}",
            "essay_text": _VALID_TEXT, "status": "delivered", "is_flagged": False,
            "created_at": f"2026-12-01T00:{i:02d}:00Z", "delivered_at": f"2026-12-01T01:{i:02d}:00Z",
            "student_first_viewed_at": "2026-12-01T02:00:00Z", "sitting_id": None,
            "is_self_practice": False, "self_practice_committed": True, "hide_subbands": False, "deleted_at": None,
            "analysis_level": 3, "grading_tier": "standard", "selected_model": "gemini-2.5-pro",
            "regrade_count": 0, "is_manually_edited": False, "last_regraded_at": None,
            "writing_feedback": {"overall_band_score": 7.0},
        }
        for i in range(55)
    ]
    e_oldest_prov = str(uuid4())
    e_prov_single = str(uuid4())
    committed_rows.extend([
        {
            "id": e_oldest_prov, "student_id": S1, "task_type": "task2", "prompt_text": "Oldest uncommitted past limit 50",
            "essay_text": _VALID_TEXT, "status": "pending", "is_flagged": False,
            "created_at": "2026-11-30T00:00:00Z", "delivered_at": None,
            "student_first_viewed_at": None, "sitting_id": None,
            "is_self_practice": True, "self_practice_committed": False, "deleted_at": None,
            "analysis_level": 3, "grading_tier": "standard", "selected_model": "gemini-2.5-pro",
            "writing_feedback": {"overall_band_score": 3.0},
        },
        {
            "id": e_prov_single, "student_id": S1, "task_type": "task2", "prompt_text": "Recent uncommitted",
            "essay_text": _VALID_TEXT, "status": "delivered", "is_flagged": False,
            "created_at": "2026-12-04T09:00:00Z", "delivered_at": "2026-12-04T09:00:00Z",
            "student_first_viewed_at": None, "sitting_id": None,
            "is_self_practice": True, "self_practice_committed": False, "deleted_at": None,
            "analysis_level": 3, "grading_tier": "standard", "selected_model": "gemini-2.5-pro",
            "writing_feedback": {"overall_band_score": 3.5},
        },
    ])
    env.store.tables["writing_essays"] = committed_rows
    env.store.tables["writing_feedback_current"] = [{"essay_id": committed_rows[0]["id"], "overall_band_score": 7.0}]
    env.store.tables["writing_feedback"] = [{"essay_id": committed_rows[0]["id"], "feedback_json": {"mistakeAnalysis": []}}]
    env.store.tables["writing_grade_ratings"] = []
    env.store.tables["writing_jobs"] = []
    env.store.tables["writing_assignments"] = []
    env.store.tables["student_cohort_memberships"] = []

    w_home = student_home_aggregator._build_writing(env.store, U1)
    assert w_home["essays_count"] == 55

    with patch.object(essay_service, "supabase_admin", env.store), \
         patch.object(student_service, "supabase_admin", env.store), \
         patch.object(student_service, "_listening_summary", return_value=None), \
         patch.object(admin_learner_directory, "supabase_admin", env.store), \
         patch.object(admin_learner_cost, "supabase_admin", env.store), \
         patch.object(admin_learner_attempts, "supabase_admin", env.store), \
         patch.object(admin_writing, "supabase_admin", env.store), \
         patch("routers.admin_writing.require_admin", new=AsyncMock(return_value={"id": "admin-1"})), \
         patch.object(admin_overview, "supabase_admin", env.store):
        for fn in (essay_service.get_essay_with_feedback, essay_service.get_essay_render_context, essay_service.get_essay_status):
            with pytest.raises(HTTPException) as exc_nf:
                fn(e_prov_single)
            assert exc_nf.value.status_code == 404

        with TestClient(app) as client:
            r_reg = client.post(f"/admin/writing/essays/{e_prov_single}/regrade", headers=_AUTH, json={})
            assert r_reg.status_code == 404

        hist = student_service.get_student_with_history(S1)["essay_history"]
        assert e_prov_single not in {r["id"] for r in hist} and len(hist) == 50
        det = essay_service.get_student_summary(S1)
        assert det["stats"]["total_essays"] == 20 and e_prov_single not in {r["id"] for r in det["recent_essays"]}
        hub_hist = student_skill_hub._history_for(env.store, U1, "writing")
        assert all(it.get("href") != f"/writing/result?essay_id={e_prov_single}" for it in hub_hist)
        assert admin_learner_directory._writing_bands(S1) == [7.0, 7.0, 7.0, 7.0]

        class _Person:
            student_id = S1
            user = {"id": U1}
        cost_eids = admin_learner_cost._essay_ids(_Person())
        assert e_prov_single not in cost_eids and e_oldest_prov not in cost_eids

    # 2) [M3-limit]: Draft > 10,000 chars saved via /draft MUST fail POST /submit (essay_text=None) with 422 before reserve!
    env.store.tables["writing_essays"] = []
    with TestClient(app) as client:
        sid_lim = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK}).json()["session_id"]
        r_big_draft = client.patch(
            f"/api/writing/self-practice/sessions/{sid_lim}/draft",
            headers=_AUTH,
            json={"draft_text": "w" * 12000, "elapsed_seconds": 30},
        )
        assert r_big_draft.status_code == 200
        r_sub_lim = client.post(
            f"/api/writing/self-practice/sessions/{sid_lim}/submit",
            headers=_AUTH,
            json={"essay_text": None, "request_id": str(uuid4())},
        )
        assert r_sub_lim.status_code == 422
        assert env.store.tables["writing_self_practice_quota_events"] == []
        assert env.store.tables["writing_essays"] == []

    # 3) [R3-quota-commit]: Non-committed commit RPC calls _release_quota_lease AND tombstones when credit release fails.
    env.store.tables["writing_self_practice_sessions"] = []
    env.store.tables["writing_self_practice_daily_quota"] = []
    env.store.tables["writing_self_practice_quota_events"] = []
    env.store.tables["writing_essays"] = []
    env.metering = True
    req_nc = str(uuid4())
    with TestClient(app) as client:
        sid_nc = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK}).json()["session_id"]
    with patch.object(credits, "release_for_resource_verified", return_value="failed") as mock_rv:
        env.store.rpc_handlers["fn_writing_self_practice_commit"] = lambda _p: {"status": "stale_lease"}
        with TestClient(app) as client:
            r_nc = client.post(
                f"/api/writing/self-practice/sessions/{sid_nc}/submit",
                headers=_AUTH,
                json={"essay_text": _VALID_TEXT, "request_id": req_nc},
            )
        assert r_nc.status_code == 409
        assert mock_rv.call_count == 1
    env.store.rpc_handlers.pop("fn_writing_self_practice_commit", None)
    assert env.store.tables["writing_self_practice_quota_events"][0]["state"] == "refunded"
    assert env.store.tables["writing_self_practice_daily_quota"][0]["used_count"] == 0
    assert len(env.store.tables["writing_essays"]) == 1
    assert env.store.tables["writing_essays"][0]["deleted_at"] is not None
    env.metering = False

    # 4) [M2-cas]: Stale worker paused post-_owns_job + 2 reapers on queued job + _mark_failed essay write failure.
    e_cas = str(uuid4())
    j_cas = str(uuid4())
    cas_state = {
        "writing_essays": [{"id": e_cas, "student_id": S1, "task_type": "task2", "prompt_text": "P", "essay_text": _VALID_TEXT, "analysis_level": 3, "grading_tier": "standard", "instructor_ai_tier": "standard", "form_of_address": "em", "selected_model": "gemini-2.5-pro", "status": "pending", "is_self_practice": False, "deleted_at": None}],
        "writing_jobs": [{"id": j_cas, "essay_id": e_cas, "job_type": "analyze", "status": "queued", "attempt_count": 0, "max_attempts": 3, "started_at": None, "created_at": "2026-12-04T00:00:00Z"}],
        "writing_feedback": [],
        "students": [{"id": S1, "user_id": U1}],
        "update_calls": [],
        "fail_essay_update": False,
    }

    class _StatefulQuery:
        def __init__(self, tbl):
            self._t = tbl
            self._op = "select"
            self._p = None
            self._f = []

        def select(self, *_a, **_k): self._op = "select"; return self
        def insert(self, p): self._op = "insert"; self._p = p; return self
        def update(self, p): self._op = "update"; self._p = p; return self
        def delete(self): self._op = "delete"; return self
        def eq(self, c, v): self._f.append(("eq", c, v)); return self
        def neq(self, c, v): self._f.append(("neq", c, v)); return self
        def in_(self, c, vs): self._f.append(("in_", c, set(vs))); return self
        def is_(self, c, v): self._f.append(("is_", c, v)); return self
        def lt(self, c, v): self._f.append(("lt", c, v)); return self
        def order(self, *_a, **_k): return self
        def limit(self, *_a, **_k): return self

        def _match(self, r):
            for op, c, v in self._f:
                rv = r.get(c)
                if op == "eq" and rv != v: return False
                if op == "neq" and rv == v: return False
                if op == "in_" and rv not in v: return False
                if op == "is_" and ((v == "null" and rv is not None) or (v != "null" and rv != v)): return False
                if op == "lt" and not (rv is not None and str(rv) < str(v)): return False
            return True

        def execute(self):
            rows = cas_state.get(self._t, [])
            if self._op == "insert":
                rec = dict(self._p)
                rec.setdefault("id", str(uuid4()))
                rows.append(rec)
                return SimpleNamespace(data=[rec])
            if self._op == "update":
                cas_state["update_calls"].append((self._t, dict(self._p), list(self._f)))
                if self._t == "writing_essays" and (
                    cas_state["fail_essay_update"] is True
                    or (isinstance(cas_state["fail_essay_update"], str) and self._p.get("status") == cas_state["fail_essay_update"])
                ):
                    raise RuntimeError("Injected essay write failure")
                out = []
                for r in rows:
                    if self._match(r):
                        r.update(dict(self._p))
                        out.append(dict(r))
                return SimpleNamespace(data=out)
            return SimpleNamespace(data=[dict(r) for r in rows if self._match(r)])

    class _StatefulDB:
        def table(self, name):
            if name == "writing_feedback_current":
                name = "writing_feedback"
            return _StatefulQuery(name)
        def rpc(self, *_a, **_k):
            return SimpleNamespace(execute=lambda: SimpleNamespace(data=[]))

    db_m2 = _StatefulDB()
    # 4a) Race 2 reapers on a stuck 'queued' job (started_at=None) -> only 1st dispatches!
    now_r = datetime(2026, 12, 4, 12, 0, tzinfo=timezone.utc)
    requeue_mock = MagicMock()
    with patch.object(essay_service, "supabase_admin", db_m2), \
         patch.object(essay_service, "_schedule_requeue", requeue_mock), \
         patch.object(essay_service, "observe_writing_batch", new=AsyncMock()):
        s1 = asyncio.run(essay_service.reap_stuck_grading_jobs(now=now_r))
        s2 = asyncio.run(essay_service.reap_stuck_grading_jobs(now=now_r))
    assert s1["requeued"] == 1 and s2["requeued"] == 0 and s2["skipped"] == 1
    assert requeue_mock.call_count == 1

    # 4b) Stale worker paused AFTER _owns_job -> reaper bumps attempt_count=2 -> stale worker's CAS loses before writing essay!
    cas_state["writing_jobs"][0].update({"status": "queued", "attempt_count": 0, "started_at": None})
    cas_state["writing_essays"][0]["status"] = "pending"
    cas_state["update_calls"].clear()

    class _MockGrader(essay_service.GraderTier if False else object):
        async def grade_essay(self, _cfg):
            from models.writing_feedback import WritingFeedback
            fb = WritingFeedback(
                overallBandScore=7.0, overallBandScoreSummary="OK",
                keyTakeaways={"strengths": ["s"], "areasForImprovement": ["a"]},
                criteriaFeedback={
                    "mainCriterion": {"title": "TR", "explanation": ".", "feedback": ".", "bandScore": 7},
                    "coherenceCohesion": {"title": "CC", "explanation": ".", "feedback": ".", "bandScore": 7},
                    "lexicalResource": {"title": "LR", "explanation": ".", "feedback": ".", "bandScore": 7},
                    "grammaticalRange": {"title": "GRA", "explanation": ".", "feedback": ".", "bandScore": 7},
                },
                mistakeAnalysis=[], aiContentAnalysis={"likelihood": 5, "explanation": "ok"}, improvedEssay="imp",
            )
            return SimpleNamespace(
                feedback=fb, model_used="gemini-2.5-pro", grading_tier="standard",
                tier_metadata={}, prompt_version="v1", tokens_input=10, tokens_output=10,
                cost_usd=0.01, grading_duration_ms=100,
            )

    _orig_owns_4b = essay_service._owns_job

    def _seize_after_owns_4b(jid: str, att: int) -> bool:
        ok = _orig_owns_4b(jid, att)
        if ok:
            cas_state["writing_jobs"][0].update({"status": "running", "attempt_count": 2, "started_at": "2026-12-04T12:50:00+00:00"})
        return ok

    with patch.object(essay_service, "supabase_admin", db_m2), \
         patch.object(essay_service, "get_grader", return_value=_MockGrader()), \
         patch.object(essay_service, "_owns_job", side_effect=_seize_after_owns_4b), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory", return_value=None), \
         patch.object(essay_service, "observe_writing_background", new=AsyncMock()):
        asyncio.run(essay_service._bg_grade_essay(e_cas, j_cas, cas_queued=True))
    assert cas_state["writing_essays"][0]["status"] == "grading"
    assert all(p.get("status") != "completed" for _, p, _ in cas_state["update_calls"])

    # 4c) Essay write error inside _mark_failed MUST leave writing_jobs in 'running' (not 'failed') so reaper can recover!
    cas_state["writing_jobs"][0].update({"status": "running", "attempt_count": 3, "started_at": "2026-12-04T00:00:00+00:00"})
    cas_state["fail_essay_update"] = True
    with patch.object(essay_service, "supabase_admin", db_m2):
        ok_fail = essay_service._mark_failed(
            e_cas, j_cas, RuntimeError("boom"), kind="UnexpectedError",
            expected_job_status="running", expected_attempt_count=3,
            expected_started_at="2026-12-04T00:00:00+00:00", enforce_cas=True,
        )
    assert ok_fail is False
    assert cas_state["writing_jobs"][0]["status"] == "running"
    cas_state["fail_essay_update"] = False
    with patch.object(essay_service, "supabase_admin", db_m2), \
         patch.object(essay_service, "observe_writing_batch", new=AsyncMock()):
        rec_sum = asyncio.run(essay_service.reap_stuck_grading_jobs(now=datetime.now(timezone.utc) + timedelta(hours=1)))
    assert rec_sum["failed"] == 1
    assert cas_state["writing_essays"][0]["status"] == "failed"
    assert cas_state["writing_jobs"][0]["status"] == "failed"

    # 4d) Persist failure AFTER _fence_running_job_for_persist (retryable attempt 1 < max 3)
    # MUST preserve ownership using updated persist_ts so requeue succeeds instead of CAS loss!
    cas_state["writing_jobs"][0].update({"status": "queued", "attempt_count": 0, "max_attempts": 3, "started_at": None})
    cas_state["writing_essays"][0]["status"] = "pending"
    cas_state["writing_feedback"] = []
    cas_state["update_calls"].clear()
    cas_state["fail_essay_update"] = "graded"
    requeue_4d = MagicMock()
    with patch.object(essay_service, "supabase_admin", db_m2), \
         patch.object(essay_service, "get_grader", return_value=_MockGrader()), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory", return_value=None), \
         patch.object(essay_service, "_schedule_requeue", requeue_4d), \
         patch.object(essay_service, "observe_writing_background", new=AsyncMock()):
        asyncio.run(essay_service._bg_grade_essay(e_cas, j_cas, cas_queued=True))
    assert cas_state["writing_jobs"][0]["status"] == "queued"
    assert requeue_4d.call_count == 1
    job_updates_4d = [(p, f) for t, p, f in cas_state["update_calls"] if t == "writing_jobs"]
    fence_updates_4d = [(p, f) for p, f in job_updates_4d if set(p.keys()) == {"started_at"}]
    assert len(fence_updates_4d) == 1
    persist_ts_4d = fence_updates_4d[0][0]["started_at"]
    assert ("eq", "started_at", persist_ts_4d) in job_updates_4d[-1][1]

    # 4e) Persist failure AFTER _fence_running_job_for_persist (exhausted attempt 3 >= max 3)
    # MUST pass updated persist_ts to _mark_failed so essay+job cleanly settle to 'failed'.
    cas_state["writing_jobs"][0].update({"status": "queued", "attempt_count": 2, "max_attempts": 3, "started_at": None})
    cas_state["writing_essays"][0]["status"] = "pending"
    cas_state["writing_feedback"] = []
    cas_state["update_calls"].clear()
    cas_state["fail_essay_update"] = "graded"
    with patch.object(essay_service, "supabase_admin", db_m2), \
         patch.object(essay_service, "get_grader", return_value=_MockGrader()), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory", return_value=None), \
         patch.object(essay_service, "observe_writing_background", new=AsyncMock()):
        asyncio.run(essay_service._bg_grade_essay(e_cas, j_cas, cas_queued=True))
    assert cas_state["writing_essays"][0]["status"] == "failed"
    assert cas_state["writing_jobs"][0]["status"] == "failed"
    cas_state["fail_essay_update"] = False


def test_r5_pre515_head_limit_filter_feedback_terminal_cas(env):
    from routers import admin_overview
    from services import admin_learner_directory, student_home_aggregator, student_service, student_skill_hub

    # 1) [M1-pre515-head] Pre-515 schema (where HEAD throws empty 400): GET fallback works cleanly;
    #    non-column DB errors still surface instead of turning into 0.
    env.store.tables["writing_essays"] = [
        {"id": str(uuid4()), "student_id": S1, "task_type": "task2", "status": "delivered",
         "created_at": "2026-12-01T00:00:00Z", "delivered_at": "2026-12-01T01:00:00Z",
         "student_first_viewed_at": None, "deleted_at": None, "sitting_id": None},
    ]
    env.store.simulate_pre_515 = True
    assert writing_self_practice.count_uncommitted_essays(env.store) == 0
    assert student_home_aggregator._build_writing(env.store, U1)["essays_count"] == 1
    with patch.object(admin_overview, "supabase_admin", env.store), \
         patch("routers.admin_overview.require_admin", new=AsyncMock(return_value={"id": "admin-1"})):
        with TestClient(app) as client:
            r_ov = client.get("/admin/overview", headers=_AUTH)
            assert r_ov.status_code == 200
            assert r_ov.json()["partial_failures"] == []
            assert r_ov.json()["skills"]["writing"]["essays_total"] == 1
    env.store.simulate_pre_515 = False

    env.store.fail_table = ("writing_essays", "select")
    with pytest.raises(RuntimeError):
        writing_self_practice.count_uncommitted_essays(env.store)
    env.store.fail_table = None

    # 2) [M1-limit-before-filter] 11 newer provisional rows above 50 committed rows -> ALL 50 committed rows kept!
    committed_50 = [
        {
            "id": str(uuid4()), "student_id": S1, "task_type": "task2", "prompt_text": f"C{i}",
            "essay_text": _VALID_TEXT, "status": "delivered", "is_flagged": False,
            "created_at": f"2026-12-01T00:{i:02d}:00Z", "delivered_at": f"2026-12-01T01:{i:02d}:00Z",
            "student_first_viewed_at": None, "deleted_at": None, "sitting_id": None,
            "is_self_practice": False, "self_practice_committed": True,
            "analysis_level": 3, "grading_tier": "standard", "selected_model": "gemini-2.5-pro",
            "writing_feedback": {"overall_band_score": 7.5},
        }
        for i in range(50)
    ]
    provisional_11 = [
        {
            "id": str(uuid4()), "student_id": S1, "task_type": "task2", "prompt_text": f"P{i}",
            "essay_text": _VALID_TEXT, "status": "pending", "is_flagged": False,
            "created_at": f"2026-12-04T12:{i:02d}:00Z", "delivered_at": None,
            "student_first_viewed_at": None, "deleted_at": None, "sitting_id": None,
            "is_self_practice": True, "self_practice_committed": False,
            "analysis_level": 3, "grading_tier": "standard", "selected_model": "gemini-2.5-pro",
        }
        for i in range(11)
    ]
    env.store.tables["writing_essays"] = provisional_11 + committed_50
    env.store.tables["writing_feedback_current"] = [
        {"essay_id": e["id"], "overall_band_score": 7.5} for e in committed_50
    ]
    with patch.object(writing_self_practice, "count_uncommitted_essays", side_effect=AssertionError("must filter in single query")):
        w_home = student_home_aggregator._build_writing(env.store, U1)
        assert w_home["essays_count"] == 50
    with patch.object(student_service, "supabase_admin", env.store), \
         patch.object(student_service, "_listening_summary", return_value=None), \
         patch.object(admin_learner_directory, "supabase_admin", env.store), \
         patch.object(essay_service, "supabase_admin", env.store), \
         patch.object(admin_overview, "supabase_admin", env.store), \
         patch("routers.admin_overview.require_admin", new=AsyncMock(return_value={"id": "admin-1"})):
        assert len(student_service.get_student_with_history(S1)["essay_history"]) == 50
        assert len(student_skill_hub._history_for(env.store, U1, "writing")) == student_skill_hub.HISTORY_LIMIT
        assert essay_service.get_student_summary(S1)["stats"]["total_essays"] == 20
        assert admin_learner_directory._writing_bands(S1) == [7.5, 7.5, 7.5, 7.5]
        with TestClient(app) as client:
            ov = client.get("/admin/overview", headers=_AUTH).json()
            assert ov["skills"]["writing"]["essays_total"] == 50
            assert ov["skills"]["writing"]["feedback_pending"] == 0

    # 3) [M2-feedback-cas] Job taken over immediately after _owns_job / during grader ->
    #    ZERO writing_feedback writes or GCs and ZERO writing_essays pointer changes!
    e_fb = str(uuid4())
    j_fb = str(uuid4())
    fb_state = {
        "writing_essays": [{
            "id": e_fb, "student_id": S1, "task_type": "task2", "prompt_text": "P",
            "essay_text": _VALID_TEXT, "analysis_level": 3, "grading_tier": "standard",
            "instructor_ai_tier": "standard", "form_of_address": "em", "selected_model": "gemini-2.5-pro",
            "status": "pending", "is_self_practice": True, "deleted_at": None, "current_version": 1,
        }],
        "writing_jobs": [{
            "id": j_fb, "essay_id": e_fb, "job_type": "analyze", "status": "queued",
            "attempt_count": 0, "max_attempts": 3, "started_at": None, "created_at": "2026-12-04T00:00:00Z",
        }],
        "writing_feedback": [{
            "id": str(uuid4()), "essay_id": e_fb, "version": 1, "overall_band_score": 6.5, "provenance": {"job_id": "prior"},
        }],
        "students": [{"id": S1, "user_id": U1}],
        "fb_writes": [],
        "essay_writes": [],
        "fail_final_job_update": False,
        "zero_final_job_update": False,
    }

    class _CASQuery:
        def __init__(self, tbl):
            self._t, self._op, self._p, self._f = tbl, "select", None, []
        def select(self, *_a, **_k): self._op = "select"; return self
        def insert(self, p): self._op = "insert"; self._p = p; return self
        def update(self, p): self._op = "update"; self._p = p; return self
        def delete(self): self._op = "delete"; return self
        def eq(self, c, v): self._f.append(("eq", c, v)); return self
        def in_(self, c, vs): self._f.append(("in_", c, set(vs))); return self
        def is_(self, c, v): self._f.append(("is_", c, v)); return self
        def lt(self, c, v): self._f.append(("lt", c, v)); return self
        def order(self, *_a, **_k): return self
        def limit(self, *_a, **_k): return self
        def _match(self, r):
            for op, c, v in self._f:
                rv = r.get(c)
                if op == "eq" and rv != v: return False
                if op == "in_" and rv not in v: return False
                if op == "is_" and ((v == "null" and rv is not None) or (v != "null" and rv != v)): return False
                if op == "lt" and not (rv is not None and str(rv) < str(v)): return False
            return True
        def execute(self):
            rows = fb_state.get(self._t, [])
            if self._t == "writing_feedback" and self._op in ("insert", "update", "delete"):
                fb_state["fb_writes"].append((self._op, dict(self._p or {})))
            if self._t == "writing_essays" and self._op == "update":
                fb_state["essay_writes"].append(dict(self._p or {}))
            if self._t == "writing_jobs" and self._op == "update" and (self._p or {}).get("status") == "failed":
                if fb_state["fail_final_job_update"]:
                    raise RuntimeError("Injected final job write failure")
                if fb_state["zero_final_job_update"]:
                    return SimpleNamespace(data=[])
            if self._op == "insert":
                rec = dict(self._p); rows.append(rec); return SimpleNamespace(data=[rec])
            if self._op == "update":
                out = []
                for r in rows:
                    if self._match(r):
                        r.update(dict(self._p)); out.append(dict(r))
                return SimpleNamespace(data=out)
            if self._op == "delete":
                kept, deleted = [], []
                for r in rows:
                    (deleted if self._match(r) else kept).append(r)
                fb_state[self._t] = kept
                return SimpleNamespace(data=deleted)
            return SimpleNamespace(data=[dict(r) for r in rows if self._match(r)])

    class _CASDB:
        def __init__(self):
            self.rpcs: list[tuple[str, dict]] = []
        def table(self, name):
            if name == "writing_feedback_current":
                name = "writing_feedback"
            return _CASQuery(name)
        def rpc(self, fn, params):
            self.rpcs.append((fn, dict(params)))
            return SimpleNamespace(execute=lambda: SimpleNamespace(data={"status": "released"}))

    db_r5 = _CASDB()

    class _TakeoverGrader:
        async def grade_essay(self, _cfg):
            from models.writing_feedback import WritingFeedback
            fb = WritingFeedback(
                overallBandScore=7.0, overallBandScoreSummary="OK",
                keyTakeaways={"strengths": ["s"], "areasForImprovement": ["a"]},
                criteriaFeedback={
                    "mainCriterion": {"title": "TR", "explanation": ".", "feedback": ".", "bandScore": 7},
                    "coherenceCohesion": {"title": "CC", "explanation": ".", "feedback": ".", "bandScore": 7},
                    "lexicalResource": {"title": "LR", "explanation": ".", "feedback": ".", "bandScore": 7},
                    "grammaticalRange": {"title": "GRA", "explanation": ".", "feedback": ".", "bandScore": 7},
                },
                mistakeAnalysis=[], aiContentAnalysis={"likelihood": 5, "explanation": "ok"}, improvedEssay="imp",
            )
            return SimpleNamespace(
                feedback=fb, model_used="gemini-2.5-pro", grading_tier="standard",
                tier_metadata={}, prompt_version="v1", tokens_input=10, tokens_output=10,
                cost_usd=0.01, grading_duration_ms=100,
            )

    _orig_owns = essay_service._owns_job

    def _seize_after_owns(jid: str, att: int) -> bool:
        ok = _orig_owns(jid, att)
        if ok:
            fb_state["writing_jobs"][0].update({"attempt_count": 2, "started_at": "2026-12-04T13:50:00+00:00"})
        return ok

    with patch.object(essay_service, "supabase_admin", db_r5), \
         patch.object(essay_service, "get_grader", return_value=_TakeoverGrader()), \
         patch.object(essay_service, "_owns_job", side_effect=_seize_after_owns), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory", return_value=None), \
         patch.object(essay_service, "observe_writing_background", new=AsyncMock()):
        asyncio.run(essay_service._bg_grade_essay(e_fb, j_fb, cas_queued=True))
    assert fb_state["fb_writes"] == []
    assert fb_state["essay_writes"] == [{"status": "grading"}]
    assert fb_state["writing_essays"][0]["current_version"] == 1

    # 4a) [M2-terminal-cas] Exception on final writing_jobs write -> credit and quota were already returned (item 874:
    #     refund BEFORE closing the job) and the job stays open; the reaper settles again (both releases are
    #     idempotent in the database) and closes it.
    fb_state["writing_essays"][0]["status"] = "grading"
    fb_state["writing_jobs"][0].update({"status": "running", "attempt_count": 3, "started_at": "2026-12-04T00:00:00+00:00"})
    fb_state["fail_final_job_update"] = True
    rel_calls: list[tuple] = []

    def _release(*args):
        rel_calls.append(args)
        return "released" if len(rel_calls) == 1 else "no_hold"

    quota = ["fn_writing_self_practice_release"]
    with patch.object(essay_service, "supabase_admin", db_r5), \
         patch.object(credits, "release_for_resource_verified", side_effect=_release):
        ok_term = essay_service._mark_failed(
            e_fb, j_fb, RuntimeError("boom"), kind="UnexpectedError",
            expected_job_status="running", expected_attempt_count=3,
            expected_started_at="2026-12-04T00:00:00+00:00", enforce_cas=True,
        )
    assert ok_term is False
    assert fb_state["writing_essays"][0]["status"] == "failed"
    assert fb_state["writing_jobs"][0]["status"] == "running"
    assert len(rel_calls) == 1
    assert [fn for fn, _ in db_r5.rpcs] == quota

    fb_state["fail_final_job_update"] = False
    with patch.object(essay_service, "supabase_admin", db_r5), \
         patch.object(essay_service, "observe_writing_batch", new=AsyncMock()), \
         patch.object(credits, "release_for_resource_verified", side_effect=_release):
        rec_r5 = asyncio.run(essay_service.reap_stuck_grading_jobs(now=datetime.now(timezone.utc) + timedelta(hours=1)))
    assert rec_r5["failed"] == 1
    assert fb_state["writing_jobs"][0]["status"] == "failed"
    assert len(rel_calls) == 2
    assert [fn for fn, _ in db_r5.rpcs if fn == quota[0]] == quota * 2

    # 4b) [M2-terminal-cas] 0-row final_q response (job closed by someone else between fence and final) -> False, settled once.
    fb_state["writing_essays"][0]["status"] = "grading"
    fb_state["writing_jobs"][0].update({"status": "running", "attempt_count": 3, "started_at": "2026-12-04T00:00:00+00:00"})
    fb_state["zero_final_job_update"] = True
    rel_calls.clear()
    db_r5.rpcs.clear()
    with patch.object(essay_service, "supabase_admin", db_r5), \
         patch.object(credits, "release_for_resource_verified", side_effect=_release):
        ok_zero = essay_service._mark_failed(
            e_fb, j_fb, RuntimeError("boom"), kind="UnexpectedError",
            expected_job_status="running", expected_attempt_count=3,
            expected_started_at="2026-12-04T00:00:00+00:00", enforce_cas=True,
        )
    assert ok_zero is False
    assert len(rel_calls) == 1
    assert [fn for fn, _ in db_r5.rpcs] == quota


def test_k_d20d_r5_followups_overview_probe_reaper_release_and_completion_cas(env):
    from routers import admin_overview
    from services import instructor_workflow

    # 1) [R5-M1] admin_overview._has_committed_essay_cols_sync propagates non-column DB/network errors
    #    and get_admin_overview fails closed on essays_* + records partial_failures (never reads unfiltered).
    env.store.tables["writing_essays"] = [
        {
            "id": str(uuid4()), "student_id": S1, "task_type": "task2", "status": "pending",
            "created_at": "2026-12-04T05:00:00Z", "delivered_at": None,
            "student_first_viewed_at": None, "deleted_at": None, "sitting_id": None,
            "is_self_practice": True, "self_practice_committed": False,
        },
    ]
    with patch.object(
        writing_self_practice,
        "has_committed_essay_columns",
        side_effect=RuntimeError("503 Service Unavailable"),
    ):
        with patch.object(admin_overview, "supabase_admin", env.store):
            with pytest.raises(RuntimeError, match="503 Service Unavailable"):
                admin_overview._has_committed_essay_cols_sync()
        with patch.object(admin_overview, "supabase_admin", env.store), \
             patch("routers.admin_overview.require_admin", new=AsyncMock(return_value={"id": "admin-1"})):
            with TestClient(app) as client:
                ov_503 = client.get("/admin/overview", headers=_AUTH)
                assert ov_503.status_code == 200
                body_503 = ov_503.json()
                assert body_503["skills"]["writing"]["essays_total"] == 0
                assert body_503["skills"]["writing"]["essays_7d"] == 0
                assert body_503["skills"]["writing"]["feedback_pending"] == 0
                assert {"essays_recent", "essays_total", "essays_pending"}.issubset(
                    set(body_503["partial_failures"])
                )

    # 2) [R5-M2] Committed self-practice essay fails grading & writing_jobs='failed', while
    #    _mark_failed's fn_writing_self_practice_release raises transiently -> reaper reconciles
    #    quota_events(state='committed') via compensating fn_writing_self_practice_release once.
    req_id_r5 = str(uuid4())
    sid_r5 = str(uuid4())
    # Force _mark_failed's best-effort RPC to fail after setting essay & job to 'failed'.
    essay_id_r5 = str(uuid4())
    job_id_r5 = str(uuid4())
    env.store.tables["writing_self_practice_quota_events"] = [{
        "request_id": req_id_r5,
        "user_id": U1,
        "session_id": sid_r5,
        "essay_id": essay_id_r5,
        "quota_date": writing_self_practice._saigon_window()[0],
        "state": "committed",
        "lease_generation": 1,
        "created_at": "2026-12-04T09:00:00+00:00",
    }]
    env.store.tables["writing_self_practice_daily_quota"] = [{
        "user_id": U1,
        "quota_date": writing_self_practice._saigon_window()[0],
        "used_count": 1,
    }]
    env.store.tables["writing_essays"] = [{
        "id": essay_id_r5,
        "student_id": S1,
        "task_type": "task2",
        "prompt_text": "P",
        "essay_text": _VALID_TEXT,
        "status": "grading",
        "is_self_practice": True,
        "self_practice_committed": True,
        "deleted_at": None,
        "created_at": "2026-12-04T09:00:00+00:00",
    }]
    env.store.tables["writing_jobs"] = [{
        "id": job_id_r5,
        "essay_id": essay_id_r5,
        "job_type": "analyze",
        "status": "running",
        "attempt_count": 3,
        "max_attempts": 3,
        "started_at": "2026-12-04T09:00:00+00:00",
        "created_at": "2026-12-04T09:00:00+00:00",
    }]
    env.store.fail_rpc = "fn_writing_self_practice_release"
    with patch.object(essay_service, "supabase_admin", env.store), \
         patch.object(credits, "release_for_resource", return_value=None):
        marked = essay_service._mark_failed(
            essay_id_r5, job_id_r5, RuntimeError("grader down"), kind="UnexpectedError",
            expected_job_status="running", expected_attempt_count=3,
            expected_started_at="2026-12-04T09:00:00+00:00", enforce_cas=True,
        )
    assert marked is True
    assert env.store.tables["writing_jobs"][0]["status"] == "failed"
    assert env.store.tables["writing_essays"][0]["status"] == "failed"
    assert env.store.tables["writing_self_practice_quota_events"][0]["state"] == "committed"
    assert env.store.tables["writing_self_practice_daily_quota"][0]["used_count"] == 1

    env.store.fail_rpc = None
    env.store.calls.clear()
    with patch.object(essay_service, "supabase_admin", env.store), \
         patch.object(essay_service, "observe_writing_batch", new=AsyncMock()):
        asyncio.run(essay_service.reap_stuck_grading_jobs(now=datetime.now(timezone.utc) + timedelta(hours=1)))
    assert env.store.tables["writing_self_practice_quota_events"][0]["state"] == "refunded"
    assert env.store.tables["writing_self_practice_daily_quota"][0]["used_count"] == 0
    release_rpcs = [c for c in env.store.calls if c["table"] == "fn_writing_self_practice_release" and c["op"] == "rpc"]
    assert len(release_rpcs) == 1
    assert release_rpcs[0]["payload"]["p_essay_id"] == essay_id_r5

    # Idempotent on subsequent sweep: already refunded -> zero extra RPC calls.
    env.store.calls.clear()
    with patch.object(essay_service, "supabase_admin", env.store), \
         patch.object(essay_service, "observe_writing_batch", new=AsyncMock()):
        asyncio.run(essay_service.reap_stuck_grading_jobs(now=datetime.now(timezone.utc) + timedelta(hours=2)))
    assert [c for c in env.store.calls if c["table"] == "fn_writing_self_practice_release"] == []

    # 2b) [R5-M2 / PRRT_kwDOR6Uds86_0tSf] Pagination past 100 newer already-refunded failed essays:
    #     100 newer failed self-practice essays ('refunded') + 1 oldest failed essay still 'committed'
    #     -> reaper paginates to page 2 and refunds the 101st essay cleanly.
    env.store.tables["writing_jobs"] = []
    oldest_failed_id = str(uuid4())
    newest_100_essays = []
    newest_100_evts = []
    for idx in range(100):
        eid_i = str(uuid4())
        ts_i = f"2026-12-04T10:{idx // 60:02d}:{idx % 60:02d}+00:00"
        newest_100_essays.append({
            "id": eid_i,
            "student_id": S1,
            "task_type": "task2",
            "prompt_text": f"P-{idx}",
            "essay_text": _VALID_TEXT,
            "status": "failed",
            "is_self_practice": True,
            "self_practice_committed": True,
            "deleted_at": None,
            "created_at": ts_i,
        })
        newest_100_evts.append({
            "request_id": str(uuid4()),
            "user_id": U1,
            "session_id": sid_r5,
            "essay_id": eid_i,
            "quota_date": writing_self_practice._saigon_window()[0],
            "state": "refunded",
            "lease_generation": 1,
            "created_at": ts_i,
        })
    oldest_essay = {
        "id": oldest_failed_id,
        "student_id": S1,
        "task_type": "task2",
        "prompt_text": "P-oldest",
        "essay_text": _VALID_TEXT,
        "status": "failed",
        "is_self_practice": True,
        "self_practice_committed": True,
        "deleted_at": None,
        "created_at": "2026-12-04T08:00:00+00:00",
    }
    oldest_evt = {
        "request_id": str(uuid4()),
        "user_id": U1,
        "session_id": sid_r5,
        "essay_id": oldest_failed_id,
        "quota_date": writing_self_practice._saigon_window()[0],
        "state": "committed",
        "lease_generation": 1,
        "created_at": "2026-12-04T08:00:00+00:00",
    }
    env.store.tables["writing_essays"] = newest_100_essays + [oldest_essay]
    env.store.tables["writing_self_practice_quota_events"] = newest_100_evts + [oldest_evt]
    env.store.tables["writing_self_practice_daily_quota"] = [{
        "user_id": U1,
        "quota_date": writing_self_practice._saigon_window()[0],
        "used_count": 2,
    }]
    env.store.calls.clear()
    with patch.object(essay_service, "supabase_admin", env.store), \
         patch.object(essay_service, "observe_writing_batch", new=AsyncMock()):
        asyncio.run(essay_service.reap_stuck_grading_jobs(now=datetime.now(timezone.utc) + timedelta(hours=3)))
    assert oldest_evt["state"] == "refunded"
    assert env.store.tables["writing_self_practice_daily_quota"][0]["used_count"] == 1
    paginated_rpcs = [c for c in env.store.calls if c["table"] == "fn_writing_self_practice_release" and c["op"] == "rpc"]
    assert [c["payload"]["p_essay_id"] for c in paginated_rpcs] == [oldest_failed_id]

    # 3) [R5-M3] Completion CAS guard: if final writing_jobs completion update returns 0 rows
    #    after claim+fence (reaper/worker superseded right before comp_q), skip assignment sync,
    #    credit settlement, and instructor review creation.
    e_comp = str(uuid4())
    j_comp = str(uuid4())
    comp_state = {
        "writing_essays": [{
            "id": e_comp, "student_id": S1, "task_type": "task2", "prompt_text": "P",
            "essay_text": _VALID_TEXT, "analysis_level": 3, "grading_tier": "instructor",
            "instructor_ai_tier": "standard", "form_of_address": "em", "selected_model": "gemini-2.5-pro",
            "status": "pending", "is_self_practice": False, "deleted_at": None, "current_version": 0,
        }],
        "writing_jobs": [{
            "id": j_comp, "essay_id": e_comp, "job_type": "analyze", "status": "queued",
            "attempt_count": 0, "max_attempts": 3, "started_at": None, "created_at": "2026-12-04T00:00:00Z",
        }],
        "writing_feedback": [],
        "students": [{"id": S1, "user_id": U1}],
    }

    class _CompLossQuery:
        def __init__(self, tbl):
            self._t, self._op, self._p, self._f = tbl, "select", None, []
        def select(self, *_a, **_k): self._op = "select"; return self
        def insert(self, p): self._op = "insert"; self._p = p; return self
        def update(self, p): self._op = "update"; self._p = p; return self
        def delete(self): self._op = "delete"; return self
        def eq(self, c, v): self._f.append(("eq", c, v)); return self
        def in_(self, c, vs): self._f.append(("in_", c, set(vs))); return self
        def is_(self, c, v): self._f.append(("is_", c, v)); return self
        def lt(self, c, v): self._f.append(("lt", c, v)); return self
        def order(self, *_a, **_k): return self
        def limit(self, *_a, **_k): return self
        def _match(self, r):
            for op, c, v in self._f:
                rv = r.get(c)
                if op == "eq" and rv != v: return False
                if op == "in_" and rv not in v: return False
                if op == "is_" and ((v == "null" and rv is not None) or (v != "null" and rv != v)): return False
            return True
        def execute(self):
            rows = comp_state.get(self._t, [])
            # 1231 (D-1601): ownership loss is now caught at Step 1's started_at
            # fence after current_version is written, before any side effect.
            if (
                self._t == "writing_jobs"
                and self._op == "update"
                and (
                    (self._p or {}).get("status") == "completed"
                    or (
                        "started_at" in (self._p or {})
                        and comp_state["writing_essays"][0].get("current_version") == 1
                    )
                )
            ):
                return SimpleNamespace(data=[])
            if self._op == "insert":
                rec = dict(self._p); rows.append(rec); return SimpleNamespace(data=[rec])
            if self._op == "update":
                out = []
                for r in rows:
                    if self._match(r):
                        r.update(dict(self._p)); out.append(dict(r))
                return SimpleNamespace(data=out)
            if self._op == "delete":
                return SimpleNamespace(data=[])
            return SimpleNamespace(data=[dict(r) for r in rows if self._match(r)])

    class _CompLossDB:
        def table(self, name):
            return _CompLossQuery("writing_feedback" if name == "writing_feedback_current" else name)

    class _GraderOk:
        async def grade_essay(self, _cfg):
            from models.writing_feedback import WritingFeedback
            fb = WritingFeedback(
                overallBandScore=7.0, overallBandScoreSummary="OK",
                keyTakeaways={"strengths": ["s"], "areasForImprovement": ["a"]},
                criteriaFeedback={
                    "mainCriterion": {"title": "TR", "explanation": ".", "feedback": ".", "bandScore": 7},
                    "coherenceCohesion": {"title": "CC", "explanation": ".", "feedback": ".", "bandScore": 7},
                    "lexicalResource": {"title": "LR", "explanation": ".", "feedback": ".", "bandScore": 7},
                    "grammaticalRange": {"title": "GRA", "explanation": ".", "feedback": ".", "bandScore": 7},
                },
                mistakeAnalysis=[], aiContentAnalysis={"likelihood": 5, "explanation": "ok"}, improvedEssay="imp",
            )
            return SimpleNamespace(
                feedback=fb, model_used="gemini-2.5-pro", grading_tier="instructor",
                tier_metadata={}, prompt_version="v1", tokens_input=10, tokens_output=10,
                cost_usd=0.01, grading_duration_ms=100,
            )

    side_effects: list[str] = []
    with patch.object(essay_service, "supabase_admin", _CompLossDB()), \
         patch.object(essay_service, "get_grader", return_value=_GraderOk()), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory", return_value=None), \
         patch.object(essay_service.writing_assignment_status_sync, "mark_assignment_graded", side_effect=lambda *a: side_effects.append("assign") or True), \
         patch.object(essay_service, "_settle_writing_credit_after_grade", side_effect=lambda *a, **k: side_effects.append("credit") or True), \
         patch.object(instructor_workflow, "create_review", side_effect=lambda *a: side_effects.append("review")), \
         patch.object(essay_service, "observe_writing_background", new=AsyncMock()):
        asyncio.run(essay_service._bg_grade_essay(e_comp, j_comp, cas_queued=True))
    assert side_effects == []


def test_prompt_is_visible_uses_real_hide_for_keyword_signature(monkeypatch):
    monkeypatch.setattr(test_data_visibility.settings, "ENVIRONMENT", "staging")
    monkeypatch.setattr(test_data_visibility.settings, "HIDE_TEST_DATA", True)

    real_prompt = {"id": "p-real", "title": "Task 2: Urban transport"}
    qa_prompt = {"id": "p-qa", "title": "QA Task 2 synthetic prompt"}

    assert writing_self_practice._prompt_is_visible(real_prompt, "learner@example.com") is True
    assert writing_self_practice._prompt_is_visible(qa_prompt, "learner@example.com") is False
    assert writing_self_practice._prompt_is_visible(qa_prompt, "suite@staging-e2e.averlearning.com") is True


def test_943_hidden_prompt_allows_resume_and_submit_once(env):
    with TestClient(app) as client:
        start = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK})
        assert start.status_code == 200
        sid = start.json()["session_id"]

        patched = client.patch(
            f"/api/writing/self-practice/sessions/{sid}/draft",
            headers=_AUTH,
            json={"draft_text": _VALID_TEXT, "elapsed_seconds": 30},
        )
        assert patched.status_code == 200

        # Hide prompt mid-attempt
        next(p for p in env.store.tables["writing_prompts"] if p["id"] == P_OK)["is_active"] = False

        reopen = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK})
        assert reopen.status_code == 200
        rdata = reopen.json()
        assert rdata["reused"] is True
        assert rdata["session_id"] == sid
        assert rdata["draft_text"] == _VALID_TEXT

        sub = client.post(
            f"/api/writing/self-practice/sessions/{sid}/submit",
            headers=_AUTH,
            json={"essay_text": _VALID_TEXT, "request_id": str(uuid4())},
        )
        assert sub.status_code == 200
        assert len(env.store.tables["writing_essays"]) == 1
        assert env.store.tables["writing_self_practice_daily_quota"][0]["used_count"] == 1

        # Closed prompt is NOT eligible for retry
        retry = writing_self_practice.resolve_essay_retry_metadata_sync(
            env.store.tables["writing_essays"][0]["id"],
            user_id=U1,
            viewer_email="learner@example.com",
            db=env.store,
        )
        assert retry["retry_eligible"] is False
        assert retry["retry_prompt_id"] is None


def test_943_exam_only_prompt_reopens_but_blocks_submit_without_quota_or_ai(env):
    expected_msg = "Đề này đã được giữ lại cho kỳ thi nên chưa chấm được. Bài bạn viết vẫn còn nguyên."
    with TestClient(app) as client:
        start = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK})
        assert start.status_code == 200
        sid = start.json()["session_id"]

        patched = client.patch(
            f"/api/writing/self-practice/sessions/{sid}/draft",
            headers=_AUTH,
            json={"draft_text": _VALID_TEXT, "elapsed_seconds": 55},
        )
        assert patched.status_code == 200

        prompt_row = next(p for p in env.store.tables["writing_prompts"] if p["id"] == P_OK)
        prompt_row["exam_only"] = True

        # Reopen sees full draft
        reopen = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK})
        assert reopen.status_code == 200
        assert reopen.json()["reused"] is True
        assert reopen.json()["draft_text"] == _VALID_TEXT

        # Submit returns 409 with exact message, 0 essays, 0 quota, 0 grader calls
        sub = client.post(
            f"/api/writing/self-practice/sessions/{sid}/submit",
            headers=_AUTH,
            json={"essay_text": _VALID_TEXT, "request_id": str(uuid4())},
        )
        assert sub.status_code == 409
        detail = sub.json()["detail"]
        assert detail["error_code"] == "prompt_exam_only"
        assert detail["message"] == expected_msg
        assert env.store.tables["writing_essays"] == []
        assert env.store.tables["writing_self_practice_daily_quota"] == []
        assert env.grader_calls == 0

        # Both hidden AND exam_only still blocks submit with the exam-only message
        prompt_row["is_active"] = False
        sub2 = client.post(
            f"/api/writing/self-practice/sessions/{sid}/submit",
            headers=_AUTH,
            json={"essay_text": _VALID_TEXT, "request_id": str(uuid4())},
        )
        assert sub2.status_code == 409
        assert sub2.json()["detail"]["error_code"] == "prompt_exam_only"
        assert sub2.json()["detail"]["message"] == expected_msg
        assert env.store.tables["writing_essays"] == []
        assert env.store.tables["writing_self_practice_daily_quota"] == []
        assert env.grader_calls == 0


def test_943_submitting_empty_draft_reopens_but_empty_in_progress_and_missing_stay_409(env):
    other_student = "99999999-9999-9999-9999-999999999999"
    other_user = "88888888-8888-8888-8888-888888888888"
    other_sid = str(uuid4())
    env.store.tables["writing_self_practice_sessions"].append({
        "id": other_sid,
        "student_id": other_student,
        "user_id": other_user,
        "prompt_id": P_INACTIVE,
        "status": "in_progress",
        "draft_text": "Other learner draft",
        "word_count": 3,
        "paste_events": [],
        "elapsed_seconds": 10,
        "essay_id": None,
        "started_at": datetime.now(timezone.utc).isoformat(),
        "submitted_at": None,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "updated_at": datetime.now(timezone.utc).isoformat(),
    })

    with TestClient(app) as client:
        # Other learner's session cannot be read/submitted or unlock closed prompt
        assert client.get(f"/api/writing/self-practice/sessions/{other_sid}", headers=_AUTH).status_code == 404
        assert client.post(
            f"/api/writing/self-practice/sessions/{other_sid}/submit",
            headers=_AUTH,
            json={"essay_text": _VALID_TEXT, "request_id": str(uuid4())},
        ).status_code == 404
        r_no_sess = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_INACTIVE})
        assert r_no_sess.status_code == 409
        assert r_no_sess.json()["detail"]["error_code"] == "prompt_inactive"

        # Empty/whitespace in_progress session on hidden prompt -> still 409
        empty_sid = str(uuid4())
        env.store.tables["writing_self_practice_sessions"].append({
            "id": empty_sid,
            "student_id": S1,
            "user_id": U1,
            "prompt_id": P_INACTIVE,
            "status": "in_progress",
            "draft_text": "   ",
            "word_count": 0,
            "paste_events": [],
            "elapsed_seconds": 5,
            "essay_id": None,
            "started_at": datetime.now(timezone.utc).isoformat(),
            "submitted_at": None,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "updated_at": datetime.now(timezone.utc).isoformat(),
        })
        r_empty = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_INACTIVE})
        assert r_empty.status_code == 409
        assert r_empty.json()["detail"]["error_code"] == "prompt_inactive"

        # Submitting session with EMPTY draft_text on hidden prompt -> 200 reused
        for s_row in env.store.tables["writing_self_practice_sessions"]:
            if s_row["id"] == empty_sid:
                s_row["status"] = "submitting"
                s_row["draft_text"] = ""
        r_sub_in = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_INACTIVE})
        assert r_sub_in.status_code == 200
        assert r_sub_in.json()["reused"] is True
        assert r_sub_in.json()["session_id"] == empty_sid
        assert r_sub_in.json()["status"] == "submitting"

        # Submitting session with EMPTY draft_text on exam_only prompt -> 200 reused
        exam_sub_sid = str(uuid4())
        env.store.tables["writing_self_practice_sessions"].append({
            "id": exam_sub_sid,
            "student_id": S1,
            "user_id": U1,
            "prompt_id": P_EXAM,
            "status": "submitting",
            "draft_text": "",
            "word_count": 0,
            "paste_events": [],
            "elapsed_seconds": 5,
            "essay_id": None,
            "started_at": datetime.now(timezone.utc).isoformat(),
            "submitted_at": None,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "updated_at": datetime.now(timezone.utc).isoformat(),
        })
        r_sub_exam = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_EXAM})
        assert r_sub_exam.status_code == 200
        assert r_sub_exam.json()["reused"] is True
        assert r_sub_exam.json()["session_id"] == exam_sub_sid

        # Hidden test prompt still 404 BEFORE resume lookup even with a draft
        env.store.tables["writing_self_practice_sessions"].append({
            "id": str(uuid4()),
            "student_id": S1,
            "user_id": U1,
            "prompt_id": P_TEST,
            "status": "in_progress",
            "draft_text": "Should stay hidden behind 404",
            "word_count": 5,
            "paste_events": [],
            "elapsed_seconds": 5,
            "essay_id": None,
            "started_at": datetime.now(timezone.utc).isoformat(),
            "submitted_at": None,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "updated_at": datetime.now(timezone.utc).isoformat(),
        })
        r_test = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_TEST})
        assert r_test.status_code == 404

        # Missing prompt still 404
        assert client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": str(uuid4())}).status_code == 404

        # Exam-only prompt is NOT eligible for retry
        exam_retry_essay_id = str(uuid4())
        env.store.tables["writing_essays"].append({
            "id": exam_retry_essay_id,
            "student_id": S1,
            "user_id": U1,
            "is_self_practice": True,
            "self_practice_prompt_id": P_EXAM,
            "self_practice_committed": True,
            "task_type": "task2",
            "status": "completed",
        })
        retry_exam = writing_self_practice.resolve_essay_retry_metadata_sync(
            exam_retry_essay_id,
            user_id=U1,
            viewer_email="learner@example.com",
            db=env.store,
        )
        assert retry_exam["retry_eligible"] is False
        assert retry_exam["retry_prompt_id"] is None


def test_943_maintenance_allows_resuming_active_session_and_blocks_new(env, monkeypatch):
    from services import maintenance_guard

    with TestClient(app) as client:
        # 1) Maintenance OFF: resume predicate must NOT run (0 extra reads)
        monkeypatch.setattr(maintenance_guard, "in_maintenance", lambda: False)
        orig_check = writing_self_practice.has_active_session_for_prompt_sync
        check_calls = 0

        def _counting_check(auth_user, prompt_id):
            nonlocal check_calls
            check_calls += 1
            return orig_check(auth_user, prompt_id)

        monkeypatch.setattr(writing_self_practice, "has_active_session_for_prompt_sync", _counting_check)
        r_off = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK})
        assert r_off.status_code == 200
        assert check_calls == 0
        sid_ok = r_off.json()["session_id"]

        # 2) Maintenance ON: existing EMPTY in_progress session still reopens (200)
        monkeypatch.setattr(maintenance_guard, "in_maintenance", lambda: True)
        r_empty = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK})
        assert r_empty.status_code == 200
        assert r_empty.json()["reused"] is True
        assert r_empty.json()["session_id"] == sid_ok
        assert check_calls == 1

        # Save draft text, then reopen under maintenance -> 200 with full draft
        env.store.tables["writing_self_practice_sessions"][0]["draft_text"] = _VALID_TEXT
        r_draft = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK})
        assert r_draft.status_code == 200
        assert r_draft.json()["draft_text"] == _VALID_TEXT

        # 3) Maintenance ON: submitting session reopens (200)
        env.store.tables["writing_self_practice_sessions"][0]["status"] = "submitting"
        r_sub = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK})
        assert r_sub.status_code == 200
        assert r_sub.json()["reused"] is True

        # 4) Maintenance ON: other learner's session on P_INACTIVE does NOT unlock door -> 503 maintenance
        other_sid = str(uuid4())
        env.store.tables["writing_self_practice_sessions"].append({
            "id": other_sid,
            "student_id": "99999999-9999-9999-9999-999999999999",
            "user_id": "88888888-8888-8888-8888-888888888888",
            "prompt_id": P_INACTIVE,
            "status": "in_progress",
            "draft_text": "Other user draft",
            "word_count": 3,
            "paste_events": [],
            "elapsed_seconds": 10,
            "essay_id": None,
            "started_at": datetime.now(timezone.utc).isoformat(),
            "submitted_at": None,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "updated_at": datetime.now(timezone.utc).isoformat(),
        })
        count_before = len(env.store.tables["writing_self_practice_sessions"])
        r_503 = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_INACTIVE})
        assert r_503.status_code == 503
        assert r_503.json()["detail"]["error_code"] == "maintenance"
        assert r_503.json()["detail"]["code"] == "maintenance"
        assert len(env.store.tables["writing_self_practice_sessions"]) == count_before

        # 5) Maintenance ON: own empty in_progress on hidden prompt passes maintenance, then hits 409 prompt_inactive
        env.store.tables["writing_self_practice_sessions"].append({
            "id": str(uuid4()),
            "student_id": S1,
            "user_id": U1,
            "prompt_id": P_INACTIVE,
            "status": "in_progress",
            "draft_text": "",
            "word_count": 0,
            "paste_events": [],
            "elapsed_seconds": 1,
            "essay_id": None,
            "started_at": datetime.now(timezone.utc).isoformat(),
            "submitted_at": None,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "updated_at": datetime.now(timezone.utc).isoformat(),
        })
        r_hidden_empty = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_INACTIVE})
        assert r_hidden_empty.status_code == 409
        assert r_hidden_empty.json()["detail"]["error_code"] == "prompt_inactive"

        # 6) Maintenance ON: own draft on hidden prompt returns 200 with full draft
        env.store.tables["writing_self_practice_sessions"][-1]["draft_text"] = "Kept across maintenance"
        r_hidden_draft = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_INACTIVE})
        assert r_hidden_draft.status_code == 200
        assert r_hidden_draft.json()["draft_text"] == "Kept across maintenance"

        # 7) Maintenance ON: DB error in resume check fails open (does not 503)
        def _boom(_auth_user, _prompt_id):
            raise RuntimeError("db unavailable")

        monkeypatch.setattr(writing_self_practice, "has_active_session_for_prompt_sync", _boom)
        r_open = client.post("/api/writing/self-practice/sessions", headers=_AUTH, json={"prompt_id": P_OK})
        assert r_open.status_code == 200
