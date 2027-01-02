"""Tests for the 4-skill mock-exam backend (Phase 1).

Covers services/mock_exam_service.py + services/mock_review_workflow.py in
isolation with a stateful in-memory fake for `supabase_admin` (both modules
share one fake instance so the sitting written by the service is visible to the
review workflow).

What we pin:
  - create_sitting: gates (is_open, window, cohort), idempotent active-sitting return
  - advance_section: SEQUENTIAL admin-gated flow — not_started → listening →
    reading → writing → done, one shared classroom clock per section, force-
    collects stragglers of the section being closed
  - submit_section: per-section collection, gated on the exam's active_section,
    finalises the sitting once every configured section is in
  - terminal reconciliation is ORDER-INDEPENDENT (speaking before or after LRW)
  - all_submitted auto-creates a review (idempotent)
  - claim is atomic — concurrent claims, exactly one wins
  - final bands → overall via the verified 4-arg mean (never trusted from client)
  - release_results requires 'reviewed' and LIFTS THE SEAL on the sitting
  - is_sealed tracks sitting.sealed
"""

from __future__ import annotations

import threading
import copy
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest


# ── In-memory fake for supabase_admin (supports .not_.in_) ─────────────


class _Response:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, fake, table_name):
        self.fake = fake
        self.table_name = table_name
        self.op = None
        self.payload = None
        self.filters = []          # (field, op, value, negate)
        self.in_filters = []       # (field, [values], negate)
        self.limit_n = None
        self.order_by = None
        self.range_window = None
        self._negate_next = False

    @property
    def not_(self):
        self._negate_next = True
        return self

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def insert(self, payload):
        self.op = "insert"
        self.payload = payload
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = payload
        return self

    def delete(self):
        self.op = "delete"
        return self

    def eq(self, field, value):
        self.filters.append((field, "eq", value, self._negate_next))
        self._negate_next = False
        return self

    def neq(self, field, value):
        self.filters.append((field, "eq", value, True))   # negated eq
        return self

    def gte(self, field, value):
        self.filters.append((field, "gte", value, self._negate_next))
        self._negate_next = False
        return self

    def in_(self, field, values):
        self.in_filters.append((field, list(values), self._negate_next))
        self._negate_next = False
        return self

    def is_(self, field, value):
        self.filters.append((field, "is_", value, self._negate_next))
        self._negate_next = False
        return self

    def or_(self, _expr):
        # The service re-checks these columns in Python; a superset is enough here.
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def range(self, start, end):
        # PostgREST-style inclusive window. Modelled because a query that can
        # grow with the platform MUST page (PostgREST answers with one page and
        # no error past its row cap) — so the fake has to be able to say
        # "that's the last page" or the drain loop would never terminate.
        self.range_window = (start, end)
        return self

    def order(self, field, desc=False):
        self.order_by = (field, desc)
        return self

    @staticmethod
    def _resolve_field(row, field):
        if "->" not in field:
            return row.get(field)
        parts = field.replace("->>", "->").split("->")
        cur = row.get(parts[0])
        for key in parts[1:]:
            if not isinstance(cur, dict):
                return None
            cur = cur.get(key)
        return cur

    def _matches(self, row):
        for field, op, value, negate in self.filters:
            left = self._resolve_field(row, field)
            if op == "is_":
                is_null = left is None
                ok = is_null if value == "null" else (left == value)
            elif op == "gte":
                ok = left is not None and datetime.fromisoformat(
                    str(left).replace("Z", "+00:00"),
                ) >= datetime.fromisoformat(str(value).replace("Z", "+00:00"))
            else:
                ok = left == value
            if negate:
                ok = not ok
            if not ok:
                return False
        for field, values, negate in self.in_filters:
            ok = row.get(field) in values
            if negate:
                ok = not ok
            if not ok:
                return False
        return True

    def execute(self):
        rows = self.fake.tables.setdefault(self.table_name, [])
        if self.op in {"insert", "update", "delete"}:
            self.fake.writer_calls.append((self.table_name, self.op))

        if self.op == "insert":
            with self.fake.lock:
                if self.table_name == "mock_exam_reviews":
                    sid = self.payload.get("sitting_id")
                    if any(r.get("sitting_id") == sid for r in rows):
                        raise Exception(
                            'duplicate key value violates unique constraint '
                            '"one_review_per_sitting"'
                        )
                now = datetime.now(timezone.utc).isoformat()
                row = {"id": str(uuid4()), "created_at": now, "updated_at": now,
                       **self.payload}
                rows.append(row)
                return _Response([row])

        if self.op == "select":
            matched = [r for r in rows if self._matches(r)]
            if self.order_by:
                field, desc = self.order_by
                matched.sort(key=lambda r: r.get(field) or "", reverse=desc)
            if self.limit_n is not None:
                matched = matched[: self.limit_n]
            if self.range_window is not None:
                lo, hi = self.range_window
                matched = matched[lo:hi + 1]
            return _Response(matched)

        if self.op == "update":
            with self.fake.lock:
                changed = []
                for r in rows:
                    if self._matches(r):
                        r.update(self.payload)
                        r["updated_at"] = datetime.now(timezone.utc).isoformat()
                        changed.append(r)
                return _Response(changed)

        if self.op == "delete":
            with self.fake.lock:
                removed = [r for r in rows if self._matches(r)]
                self.fake.tables[self.table_name] = [
                    r for r in rows if not self._matches(r)
                ]
                return _Response(removed)

        raise AssertionError(f"Unsupported op: {self.op!r}")


class _RpcResult:
    def __init__(self, data): self.data = data
    def execute(self): return self


class FakeSupabase:
    def __init__(self):
        self.tables: dict[str, list[dict]] = {}
        self.lock = threading.Lock()
        self.mock_explanation_scope_error = None
        self.rpc_calls: list[tuple[str, dict]] = []
        self.writer_calls: list[tuple[str, str]] = []

    def table(self, name):
        return _Query(self, name)

    # Mig 163 — the integrity merge moved into a Postgres function so two
    # overlapping reports cannot lose a counter (or clobber void_reason). The
    # fake models the SAME semantics the SQL implements — GREATEST per counter,
    # jsonb-|| so untouched keys survive, and only a non-terminal sitting — so
    # these tests keep exercising real behaviour instead of a stub.
    def rpc(self, name, params):
        self.rpc_calls.append((name, copy.deepcopy(params)))
        if name == "fn_create_mock_exam_with_paper_policy":
            # The database contract returns one canonical row. These fixtures
            # check the caller's single-RPC boundary; rollback is tested on PG.
            if self.mock_explanation_scope_error:
                raise RuntimeError(self.mock_explanation_scope_error)
            payload = dict(params["p_payload"])
            linked_papers = []
            for kind in ("reading", "listening"):
                paper_id = payload.get(f"{kind}_test_id")
                if not paper_id:
                    continue
                paper = next((row for row in self.tables.get(f"{kind}_tests", [])
                              if row["id"] == paper_id), None)
                if paper is None or paper.get("status") != "published":
                    raise RuntimeError("mock_paper_policy:" + json.dumps({
                        "operation": "link", "reason": "paper_not_ready", "kind": kind,
                        "content_id": paper_id, "current_revision": None,
                        "dependencies": [], "next_actions": ["publish_paper"],
                    }))
                if paper.get("is_public") and payload.get(f"{kind}_is_public") is not False:
                    raise RuntimeError("mock_paper_policy:" + json.dumps({
                        "operation": "link", "reason": "public_overlap_unapproved", "kind": kind,
                        "content_id": paper_id, "current_revision": paper.get("policy_revision", 0),
                        "dependencies": [], "next_actions": ["review_visibility"],
                    }))
                linked_papers.append((kind, paper))
            with self.lock:
                for kind, paper in linked_papers:
                    if payload.get(f"{kind}_is_public") is False:
                        changed = paper.get("is_public") is not False
                        paper["is_public"] = False
                        paper["policy_revision"] = paper.get("policy_revision", 0) + int(changed)
                now = _now_iso_for_test()
                row = {
                    "id": str(uuid4()), "created_at": now, "updated_at": now,
                    "status": "draft", "active_section": "not_started",
                    **{key: value for key, value in payload.items()
                       if key not in {"reading_is_public", "listening_is_public"}},
                    "created_by": params["p_actor_id"],
                    "web_explanation_mode": payload.get("web_explanation_mode", "with_result"),
                }
                self.tables.setdefault("mock_exams", []).append(row)
            return _RpcResult(copy.deepcopy(row))
        if name == "fn_merge_sitting_integrity":
            row = next(
                (r for r in self.tables.get("mock_exam_sittings", [])
                 if str(r.get("id")) == str(params["p_sitting_id"])
                 and r.get("status") not in ("released", "void")),
                None,
            )
            if row is None:
                return _RpcResult(None)
            cur = dict(row.get("integrity") or {})
            for key in ("blur_count", "blur_seconds", "resumes", "offline_events"):
                incoming = params.get(f"p_{key}")
                cur[key] = max(int(cur.get(key) or 0), int(incoming or 0))
            cur["reported_at"] = "2026-01-01T00:00:00+00:00"
            row["integrity"] = cur
            return _RpcResult(cur)
        # fn_void_sitting (mig 168) — the void transition merges its audit keys
        # into the SAME column, so it must be atomic for the same reason: a
        # Python read-modify-write here erased counters committed in between.
        if name == "fn_void_sitting":
            row = next(
                (r for r in self.tables.get("mock_exam_sittings", [])
                 if str(r.get("id")) == str(params["p_sitting_id"])
                 and r.get("status") != "released"),
                None,
            )
            if row is None:
                return _RpcResult(None)
            merged = dict(row.get("integrity") or {})      # jsonb-|| semantics
            merged["void_reason"] = params.get("p_reason") or ""
            merged["voided_by"] = params.get("p_admin_id")
            merged["voided_at"] = "2026-01-01T00:00:00+00:00"
            row["status"] = "void"
            row["integrity"] = merged
            return _RpcResult(dict(row))
        # fn_set_exam_mode (mig 169) — the dependent check and the write have
        # to be ONE statement: as two PostgREST requests, a sitting inserted
        # between them is read under the wrong mode. Modelled here with the same
        # predicates the SQL uses so these tests exercise real behaviour.
        if name == "fn_set_exam_mode":
            mode = params["p_mode"]
            if mode not in ("sequential", "retake"):
                raise AssertionError(f"invalid exam_mode: {mode}")
            row = next(
                (r for r in self.tables.get("mock_exams", [])
                 if str(r.get("id")) == str(params["p_exam_id"])),
                None,
            )
            if row is None or (row.get("exam_mode") or "sequential") == mode:
                return _RpcResult(None)
            if any(str(r.get("mock_exam_id")) == str(row["id"])
                   and r.get("status") != "void"
                   for r in self.tables.get("mock_exam_sittings", [])):
                return _RpcResult(None)
            if any(str(r.get("exam_id")) == str(row["id"])
                   for r in self.tables.get("mock_exam_assignments", [])):
                return _RpcResult(None)
            row["exam_mode"] = mode
            return _RpcResult(dict(row))
        if name == "fn_update_mock_exam_with_explanation_approval":
            if self.mock_explanation_scope_error:
                raise RuntimeError(self.mock_explanation_scope_error)
            row = next(
                (r for r in self.tables.get("mock_exams", [])
                 if str(r.get("id")) == str(params["p_exam_id"])),
                None,
            )
            if row is None:
                raise RuntimeError("mock_exam_not_found")
            patch = dict(params.get("p_patch") or {})
            for kind in ("reading", "listening"):
                visibility = f"{kind}_is_public"
                paper_id = row.get(f"{kind}_test_id")
                if visibility in patch and paper_id:
                    paper = next(
                        (item for item in self.tables.get(f"{kind}_tests", [])
                         if str(item.get("id")) == str(paper_id)),
                        None,
                    )
                    if paper is None:
                        raise RuntimeError(f"mock_{kind}_visibility_update_failed")
                    paper.update({
                        "is_public": bool(patch[visibility]),
                    })
                patch.pop(visibility, None)
            row.update(patch)
            row["updated_at"] = datetime.now(timezone.utc).isoformat()
            return _RpcResult(dict(row))
        raise AssertionError(f"unexpected rpc: {name}")

    # test helpers
    def seed(self, name, row):
        self.tables.setdefault(name, []).append(row)

    def rows(self, name):
        return self.tables.get(name, [])


# ── Fixtures ──────────────────────────────────────────────────────────


@pytest.fixture
def fake_db(monkeypatch):
    fake = FakeSupabase()
    monkeypatch.setattr("services.mock_exam_service.supabase_admin", fake)
    monkeypatch.setattr("services.mock_review_workflow.supabase_admin", fake)
    # _promote_writing_essays calls into essay_service.create_essay_row_only,
    # which reads/writes through essay_service's OWN supabase_admin binding —
    # share the same fake so promoted essays land in the same in-memory DB.
    monkeypatch.setattr("services.essay_service.supabase_admin", fake)
    monkeypatch.setattr("services.mock_exam_assignment_service.supabase_admin", fake)
    return fake


@pytest.fixture
def svc():
    from services import mock_exam_service
    return mock_exam_service


@pytest.fixture
def wf():
    from services import mock_review_workflow
    return mock_review_workflow


def _now_iso_for_test():
    return datetime.now(timezone.utc).isoformat()


def _seed_answers(fake, skill, test_id, count=2):
    """Give a paper invented questions, each with an answer."""
    parent = str(uuid4())
    if skill == "reading":
        fake.seed("reading_passages", {
            "id": parent, "test_id": str(test_id), "library": "l3_test", "passage_order": 1})
        for q_num in range(1, count + 1):
            fake.seed("reading_questions", {
                "id": str(uuid4()), "passage_id": parent, "q_num": q_num, "question_type": "short_answer",
                "prompt": f"Fake question {q_num}", "payload": {}, "answer": {"answer": f"fake{q_num}"}})
    else:
        fake.seed("listening_content", {"id": parent, "test_id": str(test_id), "section_num": 1})
        fake.seed("listening_exercises", {"id": str(uuid4()), "content_id": parent, "payload": {
            "questions": [{"q_num": n, "prompt": f"Fake {n}"} for n in range(1, count + 1)],
            "answers": [{"q_num": n, "answer": f"fake{n}"} for n in range(1, count + 1)]}})


def _seed_exam(fake, *, cohort_id=None, open_from=None, open_until=None,
               speaking=False, is_open=True, listening=True, reading=True):
    exam = {
        "id": str(uuid4()), "code": "MOCK-TEST-A", "title": "Test",
        "status": "published", "is_open": is_open, "cohort_id": cohort_id,
        "open_from": open_from, "open_until": open_until,
        "total_minutes": 150, "reading_minutes": 60, "writing_minutes": 60,
        "active_section": "not_started",
        "listening_started_at": None, "reading_started_at": None,
        "writing_started_at": None,
        # speaking is required only when the exam defines a speaking component
        "speaking_topic_set": ({"part1": ["x"]} if speaking else {}),
    }
    if listening:
        exam["listening_test_id"] = str(uuid4())
        fake.seed("listening_tests", {
            "id": exam["listening_test_id"],
            "status": "published",
            "test_type": "full",
            "full_audio_storage_path": f"mock/{exam['listening_test_id']}.mp3",
            "full_audio_duration_seconds": 1800,
        })
        _seed_answers(fake, "listening", exam["listening_test_id"])
    if reading:
        exam["reading_test_id"] = str(uuid4())
        fake.seed("reading_tests", {
            "id": exam["reading_test_id"],
            "status": "published",
            "test_type": "full",
            "total_questions": 40,
        })
        _seed_answers(fake, "reading", exam["reading_test_id"])
    fake.seed("mock_exams", exam)
    return exam


# ── canonical content readiness gates ─────────────────────────────────


def test_mock_create_uses_one_canonical_rpc_and_only_explicit_visibility_command(fake_db, svc):
    reading_id, listening_id = str(uuid4()), str(uuid4())
    fake_db.seed("reading_tests", {"id": reading_id, "status": "published",
                                  "is_public": True, "exam_only": True, "policy_revision": 4})
    fake_db.seed("listening_tests", {"id": listening_id, "status": "published",
                                    "is_public": False, "exam_only": False, "policy_revision": 2})
    actor = str(uuid4())
    payload = {
        "code": "ATOMIC-CREATE", "title": "Atomic create", "status": "draft",
        "reading_test_id": reading_id, "listening_test_id": listening_id,
        "reading_is_public": False, "web_explanation_mode": "disabled",
        "id": "CLIENT-ID", "created_by": "CLIENT-ACTOR", "active_section": "reading",
    }
    result = svc.admin_create_exam(payload, actor)
    assert fake_db.rpc_calls == [("fn_create_mock_exam_with_paper_policy", {
        "p_payload": {key: value for key, value in payload.items()
                      if key not in {"id", "created_by", "active_section"}},
        "p_actor_id": actor,
    })]
    assert result["id"] != "CLIENT-ID"
    assert result["created_by"] == actor
    assert result["active_section"] == "not_started"
    assert fake_db.rows("reading_tests")[0]["is_public"] is False
    assert fake_db.rows("reading_tests")[0]["exam_only"] is True
    assert fake_db.rows("reading_tests")[0]["policy_revision"] == 5
    assert fake_db.rows("listening_tests")[0]["policy_revision"] == 2
    assert fake_db.writer_calls == []  # no Python insert, visibility writer, or delete fallback


def test_mock_create_policy_conflict_has_no_separate_insert_or_delete_fallback(fake_db, svc):
    from services.mock_paper_policy import PaperPolicyError

    paper_id = str(uuid4())
    fake_db.seed("reading_tests", {"id": paper_id, "status": "published", "is_public": True})
    before = copy.deepcopy(fake_db.tables)
    with pytest.raises(PaperPolicyError) as error:
        svc.admin_create_exam({"code": "PRIVATE-LINK", "title": "Private link",
                               "reading_test_id": paper_id, "web_explanation_mode": "disabled"}, str(uuid4()))
    assert error.value.status_code == 409
    assert error.value.detail["reason"] == "public_overlap_unapproved"
    assert fake_db.tables == before
    assert fake_db.writer_calls == []
    assert [name for name, _ in fake_db.rpc_calls] == ["fn_create_mock_exam_with_paper_policy"]


def test_mock_explanation_enable_uses_one_atomic_scope_rpc(monkeypatch, svc):
    calls = []

    class Call:
        def execute(self):
            return _Response({
                "id": "mock-1", "web_explanation_mode": "with_result",
                "web_explanation_content_version": "v1",
            })

    monkeypatch.setattr(svc, "supabase_admin", type("DB", (), {
        "rpc": staticmethod(lambda name, args: calls.append((name, args)) or Call()),
    })())

    result = svc._update_mock_with_explanation_approval(
        "mock-1",
        {"web_explanation_mode": "with_result", "reading_test_id": "reading-1"},
        "admin-1",
    )

    assert result["web_explanation_content_version"] == "v1"
    assert calls == [("fn_update_mock_exam_with_explanation_approval", {
        "p_exam_id": "mock-1",
        "p_patch": {
            "web_explanation_mode": "with_result",
            "reading_test_id": "reading-1",
        },
        "p_actor_id": "admin-1",
    })]


def test_mock_atomic_scope_rpc_failure_is_reported_without_fallback(fake_db, svc):
    exam = _seed_exam(fake_db)
    fake_db.mock_explanation_scope_error = "web_explanation_serving_blocked:q40"

    with pytest.raises(ValueError, match="q40"):
        svc.admin_update_exam(
            exam["id"], {"web_explanation_mode": "with_result"}, "admin-1",
        )

    assert fake_db.rows("mock_exams")[0].get("web_explanation_mode") is None


def test_publish_refuses_listening_without_playable_audio(fake_db, svc):
    exam_id = str(uuid4())
    listening_id = str(uuid4())
    fake_db.seed("mock_exams", {
        "id": exam_id, "code": "DRAFT-AUDIO", "title": "Draft",
        "status": "draft", "active_section": "not_started",
        "listening_test_id": listening_id,
        "reading_minutes": 60, "writing_minutes": 60,
    })
    fake_db.seed("listening_tests", {
        "id": listening_id, "status": "published", "test_type": "full",
        "full_audio_storage_path": None,
        "full_audio_duration_seconds": None,
    })
    _seed_answers(fake_db, "listening", listening_id)

    with pytest.raises(ValueError, match="audio phát được"):
        svc.admin_update_exam(exam_id, {"status": "published"})
    assert fake_db.rows("mock_exams")[0]["status"] == "draft"

    listening = fake_db.rows("listening_tests")[0]
    listening["full_audio_storage_path"] = "mock/ready.mp3"
    listening["full_audio_duration_seconds"] = 1800
    assert svc.admin_update_exam(exam_id, {"status": "published"})["status"] == "published"


def test_publish_refuses_an_unpublished_reading_paper(fake_db, svc):
    exam_id = str(uuid4())
    reading_id = str(uuid4())
    fake_db.seed("mock_exams", {
        "id": exam_id, "code": "DRAFT-READING", "title": "Draft",
        "status": "draft", "active_section": "not_started",
        "reading_test_id": reading_id,
        "reading_minutes": 60, "writing_minutes": 60,
    })
    fake_db.seed("reading_tests", {
        "id": reading_id, "status": "draft", "test_type": "full",
    })

    with pytest.raises(ValueError, match="Reading chưa được publish"):
        svc.admin_update_exam(exam_id, {"status": "published"})
    assert fake_db.rows("mock_exams")[0]["status"] == "draft"


@pytest.mark.parametrize("table,column", [
    ("listening_tests", "listening_test_id"),
    ("reading_tests", "reading_test_id"),
])
def test_publish_accepts_a_short_lrw_paper(fake_db, svc, table, column):
    """MOCK-CUSTOM-COMBO-1: an exam is any combination the teacher picks."""
    exam_id = str(uuid4())
    paper_id = str(uuid4())
    fake_db.seed("mock_exams", {
        "id": exam_id, "code": "DRAFT-MINI", "title": "Draft",
        "status": "draft", "active_section": "not_started",
        column: paper_id, "reading_minutes": 60, "writing_minutes": 60,
    })
    paper = {
        "id": paper_id, "status": "published", "test_type": "mini",
    }
    if table == "listening_tests":
        paper.update({
            "full_audio_storage_path": "mock/mini.mp3",
            "full_audio_duration_seconds": 600,
        })
    fake_db.seed(table, paper)
    _seed_answers(fake_db, table.split("_")[0], paper_id)

    svc.admin_update_exam(exam_id, {"status": "published"})
    assert fake_db.rows("mock_exams")[0]["status"] == "published"


@pytest.mark.parametrize("test_type", ["practice", "drill"])
def test_publish_still_refuses_a_self_study_listening_set(fake_db, svc, test_type):
    exam_id = str(uuid4())
    paper_id = str(uuid4())
    fake_db.seed("mock_exams", {
        "id": exam_id, "code": "DRAFT-DRILL", "title": "Draft",
        "status": "draft", "active_section": "not_started",
        "listening_test_id": paper_id, "reading_minutes": 60, "writing_minutes": 60,
    })
    fake_db.seed("listening_tests", {
        "id": paper_id, "status": "published", "test_type": test_type,
        "full_audio_storage_path": "mock/drill.mp3", "full_audio_duration_seconds": 60,
    })

    with pytest.raises(ValueError, match="Listening là bài luyện tập"):
        svc.admin_update_exam(exam_id, {"status": "published"})
    assert fake_db.rows("mock_exams")[0]["status"] == "draft"


def test_open_revalidates_audio_after_publish(fake_db, svc):
    exam = _seed_exam(fake_db, is_open=False, reading=False)
    listening = fake_db.rows("listening_tests")[0]
    listening["full_audio_storage_path"] = None

    with pytest.raises(svc.SittingConflictError, match="audio phát được"):
        svc.set_open(exam["id"], True, "admin")
    assert fake_db.rows("mock_exams")[0]["is_open"] is False


def test_close_remains_available_when_published_content_is_broken(fake_db, svc):
    exam = _seed_exam(fake_db, is_open=True, reading=False)
    fake_db.rows("listening_tests")[0]["full_audio_storage_path"] = None

    assert svc.set_open(exam["id"], False, "admin")["is_open"] is False


def test_reopen_midflight_ignores_a_broken_consumed_section(fake_db, svc):
    exam = _seed_exam(fake_db, is_open=False)
    stored = fake_db.rows("mock_exams")[0]
    stored.update({
        "active_section": "writing",
        "writing_started_at": "2026-08-22T10:00:00+00:00",
    })
    fake_db.rows("listening_tests")[0]["full_audio_storage_path"] = None

    reopened = svc.set_open(exam["id"], True, "admin")
    assert reopened["is_open"] is True
    assert reopened["active_section"] == "writing"
    assert reopened["writing_started_at"] == "2026-08-22T10:00:00+00:00"


def test_reopen_midflight_still_rejects_broken_active_section(fake_db, svc):
    exam = _seed_exam(fake_db, is_open=False, reading=False)
    stored = fake_db.rows("mock_exams")[0]
    stored.update({
        "active_section": "listening",
        "listening_started_at": "2026-08-22T10:00:00+00:00",
    })
    fake_db.rows("listening_tests")[0]["full_audio_storage_path"] = None

    with pytest.raises(svc.SittingConflictError, match="audio phát được"):
        svc.set_open(exam["id"], True, "admin")
    fresh = svc.get_published_exam_by_id(exam["id"])
    assert fresh["is_open"] is False
    assert fresh["active_section"] == "listening"
    assert fresh["listening_started_at"] == "2026-08-22T10:00:00+00:00"


def test_editing_future_content_does_not_revalidate_a_consumed_broken_section(fake_db, svc):
    exam = _seed_exam(fake_db)
    fake_db.rows("mock_exams")[0].update({
        "active_section": "reading",
        "collected_section": "reading",
        "collection_sweep_completed_section": "reading",
    })
    fake_db.rows("listening_tests")[0]["full_audio_storage_path"] = None
    prompt_id = str(uuid4())
    fake_db.seed("writing_prompts", {
        "id": prompt_id, "task_type": "task2", "prompt_text": "Discuss.",
    })

    updated = svc.admin_update_exam(exam["id"], {
        "writing_task2_prompt_id": prompt_id,
    })
    assert updated["writing_task2_prompt_id"] == prompt_id
    assert svc.advance_section(
        exam["id"], "admin", expected_section="reading",
    )["active_section"] == "writing"


def test_advance_does_not_start_a_clock_for_broken_audio(fake_db, svc):
    exam = _seed_exam(fake_db, reading=False)
    listening = fake_db.rows("listening_tests")[0]
    listening["full_audio_duration_seconds"] = None

    with pytest.raises(svc.SittingConflictError, match="thời lượng audio"):
        svc.advance_section(exam["id"], "admin", expected_section="not_started")
    fresh = svc.get_published_exam_by_id(exam["id"])
    assert fresh["active_section"] == "not_started"
    assert fresh.get("listening_started_at") is None


def test_mixed_mode_and_content_patch_validates_before_mode_rpc(fake_db, svc):
    exam = _seed_exam(fake_db, is_open=False, reading=False)
    listening = fake_db.rows("listening_tests")[0]
    listening["full_audio_duration_seconds"] = None

    with pytest.raises(ValueError, match="thời lượng audio"):
        svc.admin_update_exam(exam["id"], {
            "exam_mode": "retake",
            "listening_test_id": listening["id"],
        })

    fresh = svc.get_published_exam_by_id(exam["id"])
    assert (fresh.get("exam_mode") or "sequential") == "sequential"


@pytest.mark.parametrize("slots", [
    {"writing_task1_prompt_id": "task2"},                                             # one Task 2 only
    {"writing_task1_prompt_id": "task1_academic", "writing_task2_prompt_id": "task1_general"},  # two Task 1s
    {"writing_task1_prompt_id": "task2", "writing_task2_prompt_id": "task1_academic"},
])
def test_publish_accepts_any_task_type_in_either_writing_slot(fake_db, svc, slots):
    exam_id = str(uuid4())
    prompts = {column: str(uuid4()) for column in slots}
    fake_db.seed("mock_exams", {
        "id": exam_id, "code": "DRAFT-COMBO", "title": "Draft",
        "status": "draft", "active_section": "not_started",
        "reading_minutes": 60, "writing_minutes": 60, **prompts,
    })
    for column, task_type in slots.items():
        fake_db.seed("writing_prompts", {
            "id": prompts[column], "task_type": task_type, "prompt_text": "Invented prompt.",
        })

    svc.admin_update_exam(exam_id, {"status": "published"})
    assert fake_db.rows("mock_exams")[0]["status"] == "published"


def test_publish_rejects_a_writing_prompt_of_an_unknown_type(fake_db, svc):
    exam_id = str(uuid4())
    prompt_id = str(uuid4())
    fake_db.seed("mock_exams", {
        "id": exam_id, "code": "DRAFT-WRITING", "title": "Draft",
        "status": "draft", "active_section": "not_started",
        "writing_task1_prompt_id": prompt_id,
        "reading_minutes": 60, "writing_minutes": 60,
    })
    fake_db.seed("writing_prompts", {
        "id": prompt_id, "task_type": "diagram", "prompt_text": "Discuss.",
    })

    with pytest.raises(ValueError, match="không phải đề Task 1 hoặc Task 2"):
        svc.admin_update_exam(exam_id, {"status": "published"})
    assert fake_db.rows("mock_exams")[0]["status"] == "draft"


@pytest.mark.parametrize("slot,task_type", [
    ("writing_task1_prompt_id", "task1_academic"),
    ("writing_task2_prompt_id", "task2"),
])
def test_deactivated_writing_prompt_blocks_publish(fake_db, svc, slot, task_type):
    exam_id = str(uuid4())
    prompt_id = str(uuid4())
    fake_db.seed("mock_exams", {
        "id": exam_id, "code": "DRAFT-ARCHIVED", "title": "Draft",
        "status": "draft", "is_open": False, "active_section": "not_started",
        slot: prompt_id, "reading_minutes": 60, "writing_minutes": 60,
    })
    fake_db.seed("writing_prompts", {
        "id": prompt_id, "task_type": task_type, "prompt_text": "Discuss.",
        "is_active": False,
    })

    with pytest.raises(ValueError, match="đã bị vô hiệu hóa"):
        svc.admin_update_exam(exam_id, {"status": "published"})
    fresh = fake_db.rows("mock_exams")[0]
    assert fresh["status"] == "draft"
    assert fresh["active_section"] == "not_started"


@pytest.mark.parametrize("inactive_slot", [
    "writing_task1_prompt_id",
    "writing_task2_prompt_id",
])
def test_deactivated_writing_prompt_blocks_open_without_changing_state(
        fake_db, svc, inactive_slot):
    exam = _seed_exam(fake_db, is_open=False, listening=False, reading=False)
    prompts = {
        "writing_task1_prompt_id": (str(uuid4()), "task1_academic"),
        "writing_task2_prompt_id": (str(uuid4()), "task2"),
    }
    stored = fake_db.rows("mock_exams")[0]
    for slot, (prompt_id, task_type) in prompts.items():
        stored[slot] = prompt_id
        fake_db.seed("writing_prompts", {
            "id": prompt_id, "task_type": task_type, "prompt_text": "Discuss.",
            "is_active": slot != inactive_slot,
        })

    with pytest.raises(svc.SittingConflictError, match="đã bị vô hiệu hóa"):
        svc.set_open(exam["id"], True, "admin")
    fresh = svc.get_published_exam_by_id(exam["id"])
    assert fresh["is_open"] is False
    assert fresh["active_section"] == "not_started"
    assert fresh.get("writing_started_at") is None


@pytest.mark.parametrize("inactive_slot", [
    "writing_task1_prompt_id",
    "writing_task2_prompt_id",
])
def test_deactivated_writing_prompt_blocks_advance_without_starting_clock(
        fake_db, svc, inactive_slot):
    exam = _seed_exam(fake_db, listening=False, reading=False)
    prompts = {
        "writing_task1_prompt_id": (str(uuid4()), "task1_academic"),
        "writing_task2_prompt_id": (str(uuid4()), "task2"),
    }
    stored = fake_db.rows("mock_exams")[0]
    for slot, (prompt_id, task_type) in prompts.items():
        stored[slot] = prompt_id
        fake_db.seed("writing_prompts", {
            "id": prompt_id, "task_type": task_type, "prompt_text": "Discuss.",
            "is_active": slot != inactive_slot,
        })

    with pytest.raises(svc.SittingConflictError, match="đã bị vô hiệu hóa"):
        svc.advance_section(exam["id"], "admin", expected_section="not_started")
    fresh = svc.get_published_exam_by_id(exam["id"])
    assert fresh["active_section"] == "not_started"
    assert fresh.get("writing_started_at") is None


# ── create_sitting ────────────────────────────────────────────────────


def test_create_sitting_inserts_registered_sealed(fake_db, svc):
    _seed_exam(fake_db)
    s = svc.create_sitting(uuid4(), "MOCK-TEST-A")
    assert s["status"] == "registered"
    assert s["sealed"] is True


def test_create_sitting_idempotent_returns_active(fake_db, svc):
    _seed_exam(fake_db)
    u = uuid4()
    first = svc.create_sitting(u, "MOCK-TEST-A")
    second = svc.create_sitting(u, "MOCK-TEST-A")
    assert first["id"] == second["id"]
    assert len(fake_db.rows("mock_exam_sittings")) == 1


def test_create_sitting_window_closed_raises(fake_db, svc):
    past = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
    _seed_exam(fake_db, open_until=past)
    with pytest.raises(svc.WindowClosedError):
        svc.create_sitting(uuid4(), "MOCK-TEST-A")


def test_create_sitting_cohort_not_member_raises(fake_db, svc):
    exam = _seed_exam(fake_db, cohort_id=str(uuid4()))
    with pytest.raises(svc.NotEligibleError):
        svc.create_sitting(uuid4(), "MOCK-TEST-A")
    # a member is allowed
    u = uuid4()
    fake_db.seed("students", {"id": str(uuid4()), "user_id": str(u),
                              "cohort_id": exam["cohort_id"]})
    s = svc.create_sitting(u, "MOCK-TEST-A")
    assert s["status"] == "registered"


# ── advance_section (sequential, admin-gated) ──────────────────────────


def test_create_sitting_not_open_raises(fake_db, svc):
    """Live gate: a not-yet-opened exam can't be started."""
    _seed_exam(fake_db, is_open=False)
    with pytest.raises(svc.WindowClosedError):
        svc.create_sitting(uuid4(), "MOCK-TEST-A")


def test_create_sitting_resumes_after_gate_closed(fake_db, svc):
    """A mid-exam student can resume even after the admin closes the live gate."""
    exam = _seed_exam(fake_db, is_open=True)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    exam["is_open"] = False                          # admin closes the gate
    resumed = svc.create_sitting(u, "MOCK-TEST-A")   # refresh → resume, not locked
    assert resumed["id"] == s["id"]


def test_advance_section_walks_the_sequence(fake_db, svc):
    exam = _seed_exam(fake_db)   # listening + reading + writing all configured
    admin = str(uuid4())
    a = _advance_and_sweep(svc, exam["id"], admin)
    assert a["active_section"] == "listening"
    assert a["listening_started_at"] is not None
    b = _advance_and_sweep(svc, exam["id"], admin)
    assert b["active_section"] == "reading"
    assert b["reading_started_at"] is not None
    c = _advance_and_sweep(svc, exam["id"], admin)
    assert c["active_section"] == "writing"
    assert c["writing_started_at"] is not None
    d = _advance_and_sweep(svc, exam["id"], admin)
    assert d["active_section"] == "done"


def test_advance_section_skips_unconfigured_sections(fake_db, svc):
    """An exam with no Listening test skips straight to Reading."""
    exam = _seed_exam(fake_db, listening=False, reading=True)
    admin = str(uuid4())
    a = _advance_and_sweep(svc, exam["id"], admin)
    assert a["active_section"] == "reading"


def test_advance_section_past_done_raises(fake_db, svc):
    exam = _seed_exam(fake_db, listening=False, reading=False)   # writing-only
    admin = str(uuid4())
    _advance_and_sweep(svc, exam["id"], admin)   # → writing
    _advance_and_sweep(svc, exam["id"], admin)   # → done
    with pytest.raises(svc.SittingConflictError):
        _advance_and_sweep(svc, exam["id"], admin)


def _advance_and_sweep(svc, exam_id, admin):
    """Run the production two-step: coordinated collect, then Advance.

    The initial not_started transition has no paper to collect. Every LRW
    transition closes admissions, sweeps after the client flush/ACK grace, and
    publishes completion before the next clock may start.
    """
    current = (svc.get_published_exam_by_id(exam_id) or {}).get(
        "active_section") or "not_started"
    if current in ("listening", "reading", "writing"):
        assert svc.mark_section_collected(exam_id, current) is True
        svc._force_collect_section(exam_id, current, strict=True)
        assert svc.mark_collection_sweep_completed(exam_id, current) is True
    out = svc.advance_section(exam_id, admin)
    assert out.get("sweep_section") is None
    return out


def test_advance_section_force_collects_stragglers(fake_db, svc):
    """A student who never submitted Listening (disconnected) is force-collected
    when the admin advances past it — the sitting must not block forever."""
    exam = _seed_exam(fake_db)
    admin = str(uuid4())
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _advance_and_sweep(svc, exam["id"], admin)          # → listening (straggler never submits)
    _advance_and_sweep(svc, exam["id"], admin)          # → reading: force-collects listening
    sitting = svc.get_sitting(s["id"])
    assert sitting["listening_submitted_at"] is not None
    assert sitting["status"] == "lrw_in_progress"


def test_section_time_remaining_from_shared_clock(fake_db, svc):
    exam = _seed_exam(fake_db)
    admin = str(uuid4())
    updated = _advance_and_sweep(svc, exam["id"], admin)   # → listening
    left = svc.section_time_remaining_seconds(updated, "listening")
    # audio 1800s + 120s buffer, just started
    assert 0 < left <= 1920


def test_submit_section_rejects_before_clock_expires(fake_db, svc):
    """No early manual submit, enforced server-side (not just a hidden UI
    button) — a plain API call right after the section opens must be
    rejected, even though attach_attempt / active_section both check out."""
    exam = _seed_exam(fake_db, listening=False)   # single advance opens reading
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], str(uuid4()))   # → reading, clock just started
    aid = str(uuid4())
    fake_db.seed("reading_test_attempts", {
        "id": aid, "user_id": str(u), "test_id": exam["reading_test_id"],
        "status": "submitted", "sitting_id": None,
    })
    svc.attach_attempt(s["id"], u, "reading", aid)
    with pytest.raises(svc.SittingConflictError):
        svc.submit_section(s["id"], u, "reading")


def test_force_collect_grades_the_straggler_listening_attempt(fake_db, svc):
    """Codex P1: force-collecting a straggler must actually GRADE from
    whatever was persisted — not just flip status, which would leave the
    review draft blank for that skill."""
    exam = _seed_exam(fake_db)
    admin = str(uuid4())
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _advance_and_sweep(svc, exam["id"], admin)   # → listening
    aid = str(uuid4())
    fake_db.seed("listening_test_attempts", {
        "id": aid, "user_id": str(u), "test_id": exam["listening_test_id"],
        "status": "in_progress", "sitting_id": None,
        "answers": [{"q_num": 1, "user_answer": "beach"}],
    })
    svc.attach_attempt(s["id"], u, "listening", aid)
    fake_db.seed("listening_content", {"id": "c1", "test_id": exam["listening_test_id"]})
    fake_db.seed("listening_exercises", {"content_id": "c1", "payload": {
        "template_kind": "dictation_gap_fill",
        "answers": [{"q_num": 1, "answer": "beach", "alternatives": []}],
    }})
    _advance_and_sweep(svc, exam["id"], admin)   # → reading: force-collects listening (disconnected)
    attempt = fake_db.rows("listening_test_attempts")[0]
    assert attempt["status"] == "submitted"
    assert attempt["score"] == 1   # actually graded, not just a blind status flip
    assert attempt["grading_details"]  # per-question breakdown populated


def test_force_collect_grades_the_straggler_reading_attempt(fake_db, svc):
    exam = _seed_exam(fake_db, listening=False)   # single advance opens reading
    admin = str(uuid4())
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _advance_and_sweep(svc, exam["id"], admin)   # → reading
    aid = str(uuid4())
    fake_db.seed("reading_test_attempts", {
        "id": aid, "user_id": str(u), "test_id": exam["reading_test_id"],
        "status": "in_progress", "sitting_id": None,
    })
    svc.attach_attempt(s["id"], u, "reading", aid)
    fake_db.seed("reading_tests", {"id": exam["reading_test_id"], "module": "academic"})
    fake_db.seed("reading_passages", {"id": "p1", "test_id": exam["reading_test_id"],
                                      "library": "l3_test", "passage_order": 1})
    fake_db.seed("reading_questions", {"q_num": 1, "answer": {"answer": "TRUE", "alternatives": []},
                                       "skill_tag": "detail", "explanation": "", "passage_id": "p1"})
    fake_db.seed("reading_attempt_answers", {"attempt_id": aid, "q_num": 1, "user_answer": "TRUE"})
    _advance_and_sweep(svc, exam["id"], admin)   # → writing: force-collects reading (disconnected)
    attempt = fake_db.rows("reading_test_attempts")[0]
    assert attempt["status"] == "submitted"
    assert attempt["score"] == 1   # actually graded, not just a blind status flip
    assert attempt["grading_details"]  # per-question breakdown populated


def test_force_collect_refuses_to_orphan_an_unlinked_active_reading_attempt(fake_db, svc):
    """A missed client attach must not become a terminal blank Reading paper.

    Autosaves belong to the domain attempt, so the sitting link can still be
    NULL even though the learner has a complete recoverable answer set.  Keep
    the sitting claimable and surface the anomaly instead of stamping it in.
    """
    exam = _seed_exam(fake_db, listening=False)
    u = uuid4()
    sitting = svc.create_sitting(u, "MOCK-TEST-A")
    _advance_and_sweep(svc, exam["id"], "admin-1")  # → reading
    # Historical rows may precede the current one in storage.  Detection must
    # inspect the newest candidate, not truncate insertion order first.
    for days_old in (3, 2):
        fake_db.seed("reading_test_attempts", {
            "id": str(uuid4()), "user_id": str(u), "test_id": exam["reading_test_id"],
            "status": "in_progress", "sitting_id": None,
            "started_at": (datetime.now(timezone.utc) - timedelta(days=days_old)).isoformat(),
        })
    attempt_id = str(uuid4())
    fake_db.seed("reading_test_attempts", {
        "id": attempt_id, "user_id": str(u), "test_id": exam["reading_test_id"],
        "status": "in_progress", "sitting_id": None,
        "started_at": _now_iso_for_test(),
    })
    fake_db.seed("reading_attempt_answers", {
        "attempt_id": attempt_id, "q_num": 1, "user_answer": "TRUE",
    })

    assert svc._collect_section_for_sitting(
        svc.get_sitting(sitting["id"]), "reading", exam,
    ) is False
    assert svc.get_sitting(sitting["id"]).get("reading_submitted_at") is None
    current_attempt = next(
        row for row in fake_db.rows("reading_test_attempts") if row["id"] == attempt_id
    )
    assert current_attempt["status"] == "in_progress"


def test_force_collect_still_accepts_a_genuinely_blank_reading_paper(fake_db, svc):
    """An old standalone attempt is not work from this mock section."""
    exam = _seed_exam(fake_db, listening=False)
    u = uuid4()
    sitting = svc.create_sitting(u, "MOCK-TEST-A")
    _advance_and_sweep(svc, exam["id"], "admin-1")  # → reading
    fake_db.seed("reading_test_attempts", {
        "id": str(uuid4()), "user_id": str(u), "test_id": exam["reading_test_id"],
        "status": "in_progress", "sitting_id": None,
        "started_at": (datetime.now(timezone.utc) - timedelta(days=1)).isoformat(),
    })

    assert svc._collect_section_for_sitting(
        svc.get_sitting(sitting["id"]), "reading", exam,
    ) is True
    assert svc.get_sitting(sitting["id"])["reading_submitted_at"] is not None


def test_force_collect_does_not_stamp_blank_when_attempt_lookup_fails(fake_db, svc):
    """An unavailable attempt table cannot prove that the learner wrote nothing."""
    exam = _seed_exam(fake_db, listening=False)
    sitting = svc.create_sitting(uuid4(), "MOCK-TEST-A")
    _advance_and_sweep(svc, exam["id"], "admin-1")  # → reading
    real_table = fake_db.table

    def fail_attempt_lookup(name):
        if name == "reading_test_attempts":
            raise RuntimeError("attempt lookup unavailable")
        return real_table(name)

    fake_db.table = fail_attempt_lookup
    try:
        assert svc._collect_section_for_sitting(
            svc.get_sitting(sitting["id"]), "reading", exam,
        ) is False
    finally:
        fake_db.table = real_table

    assert svc.get_sitting(sitting["id"]).get("reading_submitted_at") is None


def test_collect_preflight_keeps_section_open_for_normal_orphan_attach(fake_db, svc):
    """A known orphan must be repairable through the normal attach path."""
    exam = _seed_exam(fake_db, listening=False)
    user_id = uuid4()
    sitting = svc.create_sitting(user_id, "MOCK-TEST-A")
    _advance_and_sweep(svc, exam["id"], "admin-1")  # → reading
    attempt_id = str(uuid4())
    fake_db.seed("reading_test_attempts", {
        "id": attempt_id, "user_id": str(user_id),
        "test_id": exam["reading_test_id"], "status": "in_progress",
        "sitting_id": None, "started_at": _now_iso_for_test(),
    })

    with pytest.raises(svc.SittingConflictError, match="chưa gắn"):
        svc.collect_preflight(exam["id"], "reading")
    assert svc.get_published_exam_by_id(exam["id"]).get("collected_section") is None

    svc.attach_attempt(sitting["id"], user_id, "reading", attempt_id)
    assert svc.collect_section(exam["id"], "admin-1", "reading")["collected"] == 1
    assert svc.get_sitting(sitting["id"])["reading_submitted_at"] is not None
    assert svc.get_published_exam_by_id(exam["id"])[
        "collection_sweep_completed_section"
    ] == "reading"


def test_late_orphan_blocks_advance_until_scoped_repair_and_resweep(fake_db, svc):
    """The close/preflight race cannot publish a completed sweep token."""
    exam = _seed_exam(fake_db, listening=False)
    user_id = uuid4()
    sitting = svc.create_sitting(user_id, "MOCK-TEST-A")
    _advance_and_sweep(svc, exam["id"], "admin-1")  # → reading
    assert svc.mark_section_collected(exam["id"], "reading")
    attempt_id = str(uuid4())
    fake_db.seed("reading_test_attempts", {
        "id": attempt_id, "user_id": str(user_id),
        "test_id": exam["reading_test_id"], "status": "in_progress",
        "sitting_id": None, "started_at": _now_iso_for_test(),
    })

    assert svc.collect_section(exam["id"], "admin-1", "reading")["collected"] == 0
    paused = svc.get_published_exam_by_id(exam["id"])
    assert paused["collected_section"] == "reading"
    assert paused.get("collection_sweep_completed_section") is None
    assert svc.get_sitting(sitting["id"]).get("reading_submitted_at") is None
    with pytest.raises(svc.SittingConflictError, match="thu đủ bài"):
        svc.advance_section(exam["id"], "admin-1", expected_section="reading")

    # An operator validates the exact sitting/learner/test/attempt and repairs
    # the two existing links; the next sweep, not the repair, owns collection.
    fake_db.table("mock_exam_sittings").update({
        "reading_attempt_id": attempt_id,
    }).eq("id", sitting["id"]).execute()
    fake_db.table("reading_test_attempts").update({
        "sitting_id": sitting["id"],
    }).eq("id", attempt_id).execute()
    assert svc.collect_section(exam["id"], "admin-1", "reading")["collected"] == 1
    assert svc.get_published_exam_by_id(exam["id"])[
        "collection_sweep_completed_section"
    ] == "reading"
    svc.advance_section(exam["id"], "admin-1", expected_section="reading")


@pytest.mark.parametrize("bad_clock", [None, "not-a-timestamp"])
def test_sequential_missing_section_clock_cannot_collect_blank(fake_db, svc, bad_clock):
    exam = _seed_exam(fake_db, listening=False)
    sitting = svc.create_sitting(uuid4(), "MOCK-TEST-A")
    _advance_and_sweep(svc, exam["id"], "admin-1")  # → reading
    fake_db.table("mock_exams").update({
        "reading_started_at": bad_clock,
    }).eq("id", exam["id"]).execute()

    with pytest.raises(svc.MockExamError, match="chưa thu bài"):
        svc.collect_preflight(exam["id"], "reading")
    assert svc.get_sitting(sitting["id"]).get("reading_submitted_at") is None
    assert svc.get_published_exam_by_id(exam["id"])["collected_section"] is None


def test_force_collect_skips_already_submitted_attempt(fake_db, svc):
    """The client's own submit beat the sweep — force-collect must not
    re-grade (idempotent, no wasted work / no risk of overwriting)."""
    exam = _seed_exam(fake_db, listening=False)
    admin = str(uuid4())
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _advance_and_sweep(svc, exam["id"], admin)   # → reading
    aid = str(uuid4())
    fake_db.seed("reading_test_attempts", {
        "id": aid, "user_id": str(u), "test_id": exam["reading_test_id"],
        "status": "submitted", "score": 7, "band_estimate": 6.5, "sitting_id": None,
    })
    svc.attach_attempt(s["id"], u, "reading", aid)
    _advance_and_sweep(svc, exam["id"], admin)   # → writing: sitting never called submit_section
    attempt = fake_db.rows("reading_test_attempts")[0]
    assert attempt["score"] == 7   # unchanged — not re-graded
    assert svc.get_sitting(s["id"])["reading_submitted_at"] is not None  # sitting still collected


def test_admin_section_progress_counts(fake_db, svc):
    """Powers the admin console's "đã nộp X/Y" readout that informs advance."""
    exam = _seed_exam(fake_db, listening=False, reading=False)   # writing-only
    admin = str(uuid4())
    u1, u2 = uuid4(), uuid4()
    s1 = svc.create_sitting(u1, "MOCK-TEST-A")
    s2 = svc.create_sitting(u2, "MOCK-TEST-A")
    _advance_and_sweep(svc, exam["id"], admin)   # → writing
    _expire_section(fake_db, exam["id"], "writing")
    svc.submit_section(s1["id"], u1, "writing", "one", "two")
    progress = svc.admin_section_progress(exam["id"])
    assert progress["active_section"] == "writing"
    assert progress["sections"]["writing"] == {"submitted": 1, "total": 2}
    assert progress["sections"]["listening"] == {"submitted": 0, "total": 2}
    # a voided sitting doesn't count toward total
    svc.void_sitting(s2["id"], admin, "tech")
    progress2 = svc.admin_section_progress(exam["id"])
    assert progress2["sections"]["writing"] == {"submitted": 1, "total": 1}


def test_list_open_exams_only_published_open(fake_db, svc):
    _seed_exam(fake_db, is_open=True)                       # published + open
    fake_db.seed("mock_exams", {"id": str(uuid4()), "code": "B", "title": "B",
                                "status": "published", "is_open": False})   # closed
    fake_db.seed("mock_exams", {"id": str(uuid4()), "code": "C", "title": "C",
                                "status": "draft", "is_open": True})        # not published
    codes = {e["code"] for e in svc.list_open_exams(str(uuid4()))}
    assert codes == {"MOCK-TEST-A"}


def test_set_open_toggles_exam(fake_db, svc):
    exam = _seed_exam(fake_db, is_open=False)
    svc.set_open(exam["id"], True, str(uuid4()))
    assert fake_db.rows("mock_exams")[0]["is_open"] is True


def test_reserved_test_ids_hides_mock_assigned(fake_db, svc):
    """Exclusivity: a test chosen for a mock is reserved (hidden from lists)."""
    exam = _seed_exam(fake_db)
    exam["reading_test_id"] = "R-123"
    exam["listening_test_id"] = "L-456"
    assert "R-123" in svc.reserved_test_ids("reading")
    assert "L-456" in svc.reserved_test_ids("listening")
    # an archived exam does not reserve its tests
    fake_db.seed("mock_exams", {"id": str(uuid4()), "status": "archived",
                                "reading_test_id": "R-999", "listening_test_id": None})
    assert "R-999" not in svc.reserved_test_ids("reading")


def test_available_reading_tests_includes_already_reserved(fake_db, svc):
    """A reading test may be reused across mock exams — the create-exam
    picker must NOT drop a test just because another mock exam already
    reserved it (2026-07-12: reservation only hides from student practice)."""
    # Mig 158 — test_type là cột thật; mini mới KHÔNG còn stamp metadata
    # (R-2 mô phỏng đúng row hậu-158: metadata rỗng, chỉ có cột).
    fake_db.seed("reading_tests", {"id": "R-1", "test_id": "ILR-RDG-001",
                                   "title": "Reused test", "status": "published",
                                   "test_type": "full", "metadata": {},
                                   "created_at": "2026-01-01T00:00:00+00:00"})
    fake_db.seed("reading_tests", {"id": "R-2", "test_id": "ILR-RDG-002",
                                   "title": "Mini test", "status": "published",
                                   "test_type": "mini", "metadata": {},
                                   "created_at": "2026-01-01T00:00:00+00:00"})
    fake_db.seed("reading_tests", {"id": "R-3", "test_id": "ILR-RDG-003",
                                   "title": "Draft test", "status": "draft",
                                   "test_type": "full",
                                   "metadata": {}, "created_at": "2026-01-01T00:00:00+00:00"})
    exam = _seed_exam(fake_db, reading=False)
    exam["reading_test_id"] = "R-1"  # already used by MOCK-TEST-A

    ids = {t["id"] for t in svc.admin_available_reading_tests()}
    assert ids == {"R-1", "R-2"}  # published papers of either size in, draft out


# ── terminal reconciliation (order-independent) ───────────────────────


def _attach_domain_submitted(svc, fake, exam, sitting_id, u, section):
    """Simulate a runner finishing a section: seed a SUBMITTED domain attempt
    for the exam's OWN configured test (attach_attempt rejects a mismatched
    test_id) + attach it to the sitting. Caller must have already advanced the
    exam so `section` is the currently-open one (attach_attempt gates on it)."""
    table = {"listening": "listening_test_attempts",
             "reading": "reading_test_attempts"}[section]
    test_id = exam.get(f"{section}_test_id")
    aid = str(uuid4())
    fake.seed(table, {"id": aid, "user_id": str(u), "test_id": test_id,
                      "status": "submitted", "sitting_id": None})
    svc.attach_attempt(sitting_id, str(u), section, aid)
    return aid


def _expire_section(fake, exam_id, section):
    """Fast-forward `section`'s shared clock into the past so submit_section's
    no-early-submit grace check (server-side, real wall clock) doesn't reject
    the test's simulated submit — mutates the SAME dict object the fake DB
    holds, mirroring how the other tests mutate a seeded row in place."""
    past = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
    for row in fake.rows("mock_exams"):
        if row["id"] == exam_id:
            row[f"{section}_started_at"] = past


def _reach_writing(svc, fake, exam, sitting_id, u):
    """Walk the admin-gated sequence through Listening + Reading (submitting
    each as the runner would) and open Writing — stops right before the
    student submits Writing, mirroring a mid-sequence sitting."""
    admin = str(uuid4())
    for section in svc._configured_sections(exam):
        _advance_and_sweep(svc, exam["id"], admin)   # admin opens `section`
        if section == "writing":
            return
        _expire_section(fake, exam["id"], section)
        _attach_domain_submitted(svc, fake, exam, sitting_id, u, section)
        svc.submit_section(sitting_id, u, section)


def _run_lrw(svc, fake, exam, sitting_id, u):
    """Drive a sitting through the FULL sequential flow: admin opens each
    configured section in order, the student submits it, until Writing is
    collected and the sitting finalises."""
    admin = str(uuid4())
    result = None
    for section in svc._configured_sections(exam):
        _advance_and_sweep(svc, exam["id"], admin)
        _expire_section(fake, exam["id"], section)
        if section == "writing":
            result = svc.submit_section(
                sitting_id, u, "writing", "task one essay", "task two essay",
            )
        else:
            _attach_domain_submitted(svc, fake, exam, sitting_id, u, section)
            result = svc.submit_section(sitting_id, u, section)
    return result


def _do_speaking(svc, fake, sitting_id, u, n=1):
    """Simulate speaking: seed n COMPLETED sessions linked to the sitting (as if
    created within it via bind_session_to_sitting), each with a graded response,
    then record completion."""
    ids = []
    for _ in range(n):
        sid = str(uuid4())
        fake.seed("sessions", {"id": sid, "user_id": str(u),
                               "sitting_id": str(sitting_id), "status": "completed"})
        fake.seed("responses", {"id": str(uuid4()), "session_id": sid})
        ids.append(sid)
    return svc.record_speaking(sitting_id, str(u), ids)


def test_lrw_only_exam_finalises_without_speaking(fake_db, svc):
    """No speaking_topic_set → the seated LRW mạch alone reaches all_submitted."""
    exam = _seed_exam(fake_db, speaking=False)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    final = _run_lrw(svc, fake_db, exam, s["id"], u)
    assert final["status"] == "all_submitted"
    assert len(fake_db.rows("mock_exam_reviews")) == 1


def test_lrw_then_speaking_reaches_all_submitted(fake_db, svc, wf):
    exam = _seed_exam(fake_db, speaking=True)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    after_lrw = _run_lrw(svc, fake_db, exam, s["id"], u)
    assert after_lrw["status"] == "speaking_pending"    # speaking required, not yet done
    final = _do_speaking(svc, fake_db, s["id"], u)
    assert final["status"] == "all_submitted"
    assert len(fake_db.rows("mock_exam_reviews")) == 1


def test_speaking_first_then_lrw_also_reaches_all_submitted(fake_db, svc):
    """Order independence: speaking taken BEFORE the LRW mạch."""
    exam = _seed_exam(fake_db, speaking=True)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    mid = _do_speaking(svc, fake_db, s["id"], u)
    assert mid["status"] == "registered"   # LRW not done yet → no premature advance
    final = _run_lrw(svc, fake_db, exam, s["id"], u)
    assert final["status"] == "all_submitted"
    assert len(fake_db.rows("mock_exam_reviews")) == 1


def test_all_submitted_creates_review_once(fake_db, svc, wf):
    exam = _seed_exam(fake_db, speaking=True)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _run_lrw(svc, fake_db, exam, s["id"], u)
    _do_speaking(svc, fake_db, s["id"], u)
    # idempotent: reconciling again doesn't create a second review
    svc._reconcile_terminal(s["id"])
    assert len(fake_db.rows("mock_exam_reviews")) == 1


def test_attach_attempt_sets_both_directions(fake_db, svc):
    exam = _seed_exam(fake_db, listening=False)   # a single advance opens Reading
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], str(uuid4()))
    attempt_id = str(uuid4())
    fake_db.seed("reading_test_attempts",
                 {"id": attempt_id, "user_id": str(u), "test_id": exam["reading_test_id"],
                  "status": "in_progress", "sitting_id": None})
    svc.attach_attempt(s["id"], u, "reading", attempt_id)
    sitting = svc.get_sitting(s["id"])
    assert sitting["reading_attempt_id"] == attempt_id
    assert fake_db.rows("reading_test_attempts")[0]["sitting_id"] == s["id"]


@pytest.mark.parametrize("terminal", ["collected", "released"])
def test_canonical_attach_retry_returns_same_binding_without_writes_after_collection(fake_db, svc, terminal):
    exam = _seed_exam(fake_db, listening=False)
    user_id = str(uuid4())
    sitting = svc.create_sitting(user_id, "MOCK-TEST-A")
    sitting = next(row for row in fake_db.rows("mock_exam_sittings") if row["id"] == sitting["id"])
    attempt_id = str(uuid4())
    exam.update({"active_section": "reading", "collected_section": "reading"})
    sitting.update({"reading_attempt_id": attempt_id, "reading_submitted_at": _now_iso_for_test(),
                    "status": "released" if terminal == "released" else "all_submitted"})
    fake_db.seed("reading_test_attempts", {
        "id": attempt_id, "user_id": user_id, "test_id": exam["reading_test_id"],
        "sitting_id": sitting["id"], "attempt_purpose": "mock_delivery", "status": "submitted",
    })
    fake_db.writer_calls.clear()
    result = svc.attach_attempt(sitting["id"], user_id, "reading", attempt_id)
    assert result == sitting
    assert fake_db.writer_calls == []


@pytest.mark.parametrize("mismatch", ["owner", "sitting", "purpose", "pointer"])
def test_canonical_attach_retry_does_not_accept_mismatched_binding(fake_db, svc, mismatch):
    exam = _seed_exam(fake_db, listening=False)
    user_id = str(uuid4())
    sitting = svc.create_sitting(user_id, "MOCK-TEST-A")
    sitting = next(row for row in fake_db.rows("mock_exam_sittings") if row["id"] == sitting["id"])
    attempt_id = str(uuid4())
    sitting.update({"reading_attempt_id": attempt_id, "status": "released"})
    attempt = {
        "id": attempt_id, "user_id": user_id, "test_id": exam["reading_test_id"],
        "sitting_id": sitting["id"], "attempt_purpose": "mock_delivery", "status": "submitted",
    }
    if mismatch == "owner":
        attempt["user_id"] = str(uuid4())
    elif mismatch == "sitting":
        attempt["sitting_id"] = str(uuid4())
    elif mismatch == "purpose":
        attempt["attempt_purpose"] = "practice"
    else:
        sitting["reading_attempt_id"] = str(uuid4())
    fake_db.seed("reading_test_attempts", attempt)
    fake_db.writer_calls.clear()
    with pytest.raises(svc.SittingConflictError):
        svc.attach_attempt(sitting["id"], user_id, "reading", attempt_id)
    assert fake_db.writer_calls == []


def test_attach_attempt_rejects_before_section_open(fake_db, svc):
    """A domain attempt can't be attached before the admin opens that section."""
    _seed_exam(fake_db)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    attempt_id = str(uuid4())
    fake_db.seed("reading_test_attempts",
                 {"id": attempt_id, "user_id": str(u), "test_id": None,
                  "status": "in_progress", "sitting_id": None})
    with pytest.raises(svc.SittingConflictError):
        svc.attach_attempt(s["id"], u, "reading", attempt_id)


def test_attach_attempt_rejects_foreign_attempt(fake_db, svc):
    """Finding 2: cannot attach an attempt owned by another user."""
    exam = _seed_exam(fake_db, listening=False)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], str(uuid4()))
    other_attempt = str(uuid4())
    fake_db.seed("reading_test_attempts",
                 {"id": other_attempt, "user_id": str(uuid4()), "test_id": None,
                  "status": "submitted", "sitting_id": None})
    with pytest.raises(PermissionError):
        svc.attach_attempt(s["id"], u, "reading", other_attempt)


def test_attach_attempt_rejects_wrong_test(fake_db, svc):
    """Finding 2: cannot attach an attempt of a different (easier) test."""
    exam = _seed_exam(fake_db, listening=False)
    exam["reading_test_id"] = "the-real-test"      # exam now pins a reading test
    fake_db.seed("reading_tests", {
        "id": "the-real-test", "status": "published", "test_type": "full",
    })
    _seed_answers(fake_db, "reading", "the-real-test")
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], str(uuid4()))
    wrong = str(uuid4())
    fake_db.seed("reading_test_attempts",
                 {"id": wrong, "user_id": str(u), "test_id": "some-other-test",
                  "status": "submitted", "sitting_id": None})
    with pytest.raises(svc.SittingConflictError):
        svc.attach_attempt(s["id"], u, "reading", wrong)


def test_attach_attempt_rejects_swap(fake_db, svc):
    """Finding 2: a section bound to a SUBMITTED attempt can't swap to another."""
    exam = _seed_exam(fake_db, listening=False)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], str(uuid4()))
    a1, a2 = str(uuid4()), str(uuid4())
    for a in (a1, a2):
        fake_db.seed("reading_test_attempts",
                     {"id": a, "user_id": str(u), "test_id": exam["reading_test_id"],
                      "status": "submitted", "sitting_id": None})
    svc.attach_attempt(s["id"], u, "reading", a1)
    with pytest.raises(svc.SittingConflictError):
        svc.attach_attempt(s["id"], u, "reading", a2)


def test_attach_attempt_allows_rebind_of_unsubmitted(fake_db, svc):
    """Finding 3 (round 3): a reload abandons the in_progress attempt and the
    runner mints a new one — re-binding must succeed (else the student is locked
    out), because the prior attempt was NOT submitted."""
    exam = _seed_exam(fake_db, listening=False)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], str(uuid4()))
    old, new = str(uuid4()), str(uuid4())
    fake_db.seed("reading_test_attempts",
                 {"id": old, "user_id": str(u), "test_id": exam["reading_test_id"],
                  "status": "in_progress", "sitting_id": None})
    fake_db.seed("reading_test_attempts",
                 {"id": new, "user_id": str(u), "test_id": exam["reading_test_id"],
                  "status": "in_progress", "sitting_id": None})
    svc.attach_attempt(s["id"], u, "reading", old)
    svc.attach_attempt(s["id"], u, "reading", new)   # resume — must not raise
    assert svc.get_sitting(s["id"])["reading_attempt_id"] == new


def test_submit_writing_stores_texts_with_word_counts(fake_db, svc):
    exam = _seed_exam(fake_db)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _reach_writing(svc, fake_db, exam, s["id"], u)
    out = svc.submit_writing(s["id"], u, "one two three", "alpha beta")
    ws = out["writing_submission"]
    assert ws["task1"]["word_count"] == 3
    assert ws["task2"]["word_count"] == 2
    assert ws["task1"]["text"] == "one two three"


def test_submit_writing_is_a_repeatable_draft_save(fake_db, svc):
    """A2 — the client autosaves through this endpoint every ~15s while the
    student writes. Each call must OVERWRITE the draft and must NOT stamp
    writing_submitted_at: stamping would finalise the section mid-sentence and
    lock the student out of their own essay."""
    exam = _seed_exam(fake_db)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _reach_writing(svc, fake_db, exam, s["id"], u)

    svc.submit_writing(s["id"], u, "first draft", "")
    out = svc.submit_writing(s["id"], u, "first draft much longer now", "task two")

    ws = out["writing_submission"]
    assert ws["task1"]["text"] == "first draft much longer now"
    assert ws["task2"]["text"] == "task two"
    # still collectable — the draft saves did not finalise the section
    assert svc.get_sitting(s["id"]).get("writing_submitted_at") is None


def test_late_autosave_cannot_overwrite_a_finalised_section(fake_db, svc):
    """Codex #835 (correct): submit_writing's check and its update are not
    atomic. If the section is finalised in between — admin advance, the reaper,
    another tab — a late draft overwrote writing_submission AFTER
    _promote_writing_essays had copied the older text, so the admin's word count
    disagreed with the essay actually graded."""
    exam = _seed_exam(fake_db)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _reach_writing(svc, fake_db, exam, s["id"], u)
    svc.submit_writing(s["id"], u, "the real essay", "task two")
    svc._force_collect_section(exam["id"], "writing")      # finalised

    with pytest.raises(svc.SittingConflictError):
        svc.submit_writing(s["id"], u, "late draft that should not land", "")

    after = svc.get_sitting(s["id"])
    assert after["writing_submission"]["task1"]["text"] == "the real essay"


def test_autosaved_draft_survives_a_force_collect(fake_db, svc):
    """The exact loss A2 fixes: a tab that dies before the clock runs out used
    to leave writing_submission EMPTY, so force-collect promoted nothing and the
    student was recorded as having written no essay at all."""
    exam = _seed_exam(fake_db)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _reach_writing(svc, fake_db, exam, s["id"], u)
    svc.submit_writing(s["id"], u, "an essay the student really wrote", "and task two")

    # student's browser is gone; invigilator sweeps the room
    svc._force_collect_section(exam["id"], "writing")

    after = svc.get_sitting(s["id"])
    assert after["writing_submitted_at"] is not None
    assert after["writing_submission"]["task1"]["word_count"] == 6


def test_submit_writing_rejected_after_lrw_submit(fake_db, svc):
    """Finding 1 (round 4): Writing text can't be overwritten after finalisation."""
    exam = _seed_exam(fake_db)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _run_lrw(svc, fake_db, exam, s["id"], u)          # sitting now past lrw_writing
    with pytest.raises(svc.SittingConflictError):
        svc.submit_writing(s["id"], u, "sneaky edit", "sneaky edit 2")


def test_submit_section_idempotent_no_status_regress(fake_db, svc, wf):
    """Finding 2 (round 4), carried into the sequential model: a stale
    submit_section retry after review started must not regress under_review
    back to lrw_submitted."""
    exam = _seed_exam(fake_db, speaking=False)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _run_lrw(svc, fake_db, exam, s["id"], u)          # → all_submitted, review queued
    review = wf.get_review_for_sitting(s["id"])
    wf.claim(review["id"], uuid4())             # → under_review
    assert svc.get_sitting(s["id"])["status"] == "under_review"
    svc.submit_section(s["id"], u, "writing")    # stale retry — must be a no-op
    assert svc.get_sitting(s["id"])["status"] == "under_review"


def test_void_keeps_sitting_sealed(fake_db, svc):
    """Finding 3 (round 4): voiding a not-yet-released sitting must not unseal
    (would expose scores/answer keys for a cancelled exam)."""
    _seed_exam(fake_db)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    svc.void_sitting(s["id"], str(uuid4()), "tech failure")
    assert svc.is_sealed(s["id"]) is True       # still sealed after void
    assert svc.get_sitting(s["id"])["status"] == "void"


def test_submit_section_before_open_raises(fake_db, svc):
    """A bare submit on a registered (nothing opened yet) sitting must not
    finalise or queue a review with no work."""
    _seed_exam(fake_db)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    with pytest.raises(svc.SittingConflictError):
        svc.submit_section(s["id"], u, "listening")
    assert len(fake_db.rows("mock_exam_reviews")) == 0


def test_submit_section_writing_before_open_raises(fake_db, svc):
    exam = _seed_exam(fake_db, listening=False, reading=False)   # writing-only
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    # exam still not_started — Writing never opened
    with pytest.raises(svc.SittingConflictError):
        svc.submit_section(s["id"], u, "writing", "essay one", "essay two")


def test_submit_section_writing_empty_text_still_accepted(fake_db, svc):
    """An empty essay (student wrote nothing before time ran out) is a valid,
    if weak, submission — not an error."""
    exam = _seed_exam(fake_db, listening=False, reading=False)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], str(uuid4()))   # → writing
    _expire_section(fake_db, exam["id"], "writing")
    result = svc.submit_section(s["id"], u, "writing")
    assert result["writing_submitted_at"] is not None


def test_writing_finalisation_is_one_write(fake_db, svc):
    """Codex #835 (correct, P1): submit_writing() wrote the payload and
    submit_section() stamped writing_submitted_at as a SEPARATE statement, so an
    autosave from another tab — or an older request the client no longer tracks
    — could pass the null-timestamp predicate in between and replace the final
    payload before _promote_writing_essays() read it. The student would submit
    one essay and have a stale draft graded."""
    exam = _seed_exam(fake_db, listening=False, reading=False)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], str(uuid4()))     # → writing
    _expire_section(fake_db, exam["id"], "writing")

    svc.submit_section(s["id"], u, "writing",
                       task1_text="final one", task2_text="final two")

    row = svc.get_sitting(s["id"])
    assert row["writing_submitted_at"], "the stamp must land"
    assert row["writing_submission"]["task1"]["text"] == "final one"
    # ...and a late draft can no longer overwrite what was graded
    with pytest.raises(svc.SittingConflictError):
        svc.submit_writing(s["id"], u, "late draft", "late draft")
    assert svc.get_sitting(s["id"])["writing_submission"]["task1"]["text"] == "final one"


def test_admin_record_speaking_reconciles_an_already_stamped_sitting(fake_db, svc, wf):
    """Codex #847 (correct): the speaking stamp and the terminal transition are
    separate writes. If the stamp committed and the transition then failed
    transiently, the idempotent early return reported success while the sitting
    stayed `speaking_pending` with no review row — and this admin recovery, the
    last-resort unstick, could never fix it."""
    exam = _seed_exam(fake_db, speaking=True, listening=False, reading=False)
    u = uuid4()
    sit = svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")            # → writing
    _expire_section(fake_db, exam["id"], "writing")
    svc.submit_section(sit["id"], u, "writing")

    # The half-finished state: speaking recorded, status never moved on.
    fake_db.table("mock_exam_sittings").update({
        "speaking_session_ids": [str(uuid4())],
        "speaking_completed_at": _now_iso_for_test(),
        "status": "speaking_pending",
    }).eq("id", sit["id"]).execute()

    out = svc.admin_record_speaking(sit["id"], "admin-1")

    assert out["status"] != "speaking_pending", out["status"]
    assert svc.get_sitting(sit["id"])["status"] != "speaking_pending"


def test_record_speaking_empty_raises(fake_db, svc):
    """Finding 2: an empty session list cannot mark Speaking complete."""
    _seed_exam(fake_db, speaking=True)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    with pytest.raises(svc.SittingConflictError):
        svc.record_speaking(s["id"], str(u), [])


def test_record_speaking_foreign_session_raises(fake_db, svc):
    """Finding 2: a session owned by another user cannot complete Speaking."""
    _seed_exam(fake_db, speaking=True)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    other = str(uuid4())
    fake_db.seed("sessions", {"id": other, "user_id": str(uuid4()),
                              "sitting_id": s["id"]})
    with pytest.raises(PermissionError):
        svc.record_speaking(s["id"], str(u), [other])


def test_record_speaking_unlinked_session_raises(fake_db, svc):
    """Finding 3: a session NOT created within the sitting (its per-response
    grading was never sealed) cannot be used to complete Speaking."""
    _seed_exam(fake_db, speaking=True)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    unlinked = str(uuid4())
    fake_db.seed("sessions", {"id": unlinked, "user_id": str(u), "sitting_id": None})
    with pytest.raises(svc.SittingConflictError):
        svc.record_speaking(s["id"], str(u), [unlinked])


def test_record_speaking_incomplete_session_raises(fake_db, svc):
    """Finding 2 (round 3): a linked but in_progress / response-less session (a
    bare shell, no actual speaking) can't complete Speaking."""
    _seed_exam(fake_db, speaking=True)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    shell = str(uuid4())
    # linked + owned, but in_progress and no responses
    fake_db.seed("sessions", {"id": shell, "user_id": str(u),
                              "sitting_id": s["id"], "status": "in_progress"})
    with pytest.raises(svc.SittingConflictError):
        svc.record_speaking(s["id"], str(u), [shell])


def test_bind_session_to_sitting_links_at_creation(fake_db, svc):
    """Finding 3: sessions are linked to the sitting at creation so per-response
    grading is sealed from the first answer."""
    _seed_exam(fake_db, speaking=True)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    sess = str(uuid4())
    fake_db.seed("sessions", {"id": sess, "user_id": str(u), "sitting_id": None})
    svc.bind_session_to_sitting(sess, str(u), s["id"])
    assert fake_db.rows("sessions")[0]["sitting_id"] == s["id"]


def test_is_sealed_tracks_flag(fake_db, svc):
    _seed_exam(fake_db)
    s = svc.create_sitting(uuid4(), "MOCK-TEST-A")
    assert svc.is_sealed(s["id"]) is True
    fake_db.rows("mock_exam_sittings")[0]["sealed"] = False
    assert svc.is_sealed(s["id"]) is False
    assert svc.is_sealed(uuid4()) is True    # a missing linked sitting cannot disclose scores


# ── review workflow: claim / final bands / release ────────────────────


def _sitting_at_all_submitted(fake_db, svc):
    # 4-skill exam so the review requires all four bands (see finding 5 tests).
    exam = _seed_exam(fake_db, speaking=True)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _run_lrw(svc, fake_db, exam, s["id"], u)
    _do_speaking(svc, fake_db, s["id"], u)
    return s["id"]


def test_review_created_queued(fake_db, svc, wf):
    sid = _sitting_at_all_submitted(fake_db, svc)
    review = wf.get_review_for_sitting(sid)
    assert review["status"] == "queued"


def test_claim_is_atomic(fake_db, svc, wf):
    sid = _sitting_at_all_submitted(fake_db, svc)
    review = wf.get_review_for_sitting(sid)
    results = {}
    barrier = threading.Barrier(2)

    def worker(name, admin):
        barrier.wait()
        try:
            wf.claim(review["id"], admin)
            results[name] = "ok"
        except wf.ConflictError:
            results[name] = "conflict"

    a = uuid4(); b = uuid4()
    t1 = threading.Thread(target=worker, args=("a", a))
    t2 = threading.Thread(target=worker, args=("b", b))
    t1.start(); t2.start(); t1.join(); t2.join()
    assert sorted(results.values()) == ["conflict", "ok"]
    # sitting mirrored to under_review
    assert svc.get_sitting(sid)["status"] == "under_review"


def test_claim_non_queued_raises_conflict(fake_db, svc, wf):
    sid = _sitting_at_all_submitted(fake_db, svc)
    review = wf.get_review_for_sitting(sid)
    wf.claim(review["id"], uuid4())
    with pytest.raises(wf.ConflictError):
        wf.claim(review["id"], uuid4())


def test_save_final_bands_computes_overall(fake_db, svc, wf):
    sid = _sitting_at_all_submitted(fake_db, svc)
    review = wf.get_review_for_sitting(sid)
    admin = uuid4()
    wf.claim(review["id"], admin)
    saved = wf.save_final_bands(
        review["id"], admin,
        {"listening": 7.0, "reading": 6.5, "writing": 6.0, "speaking": 6.5},
    )
    # mean = 6.5 → ielts_round → 6.5
    assert saved["final_bands"]["overall"] == 6.5
    assert saved["status"] == "reviewed"


def test_save_final_bands_rounds_quarter_up(fake_db, svc, wf):
    sid = _sitting_at_all_submitted(fake_db, svc)
    review = wf.get_review_for_sitting(sid)
    admin = uuid4()
    wf.claim(review["id"], admin)
    saved = wf.save_final_bands(
        review["id"], admin,
        {"listening": 7.0, "reading": 6.0, "writing": 6.0, "speaking": 6.0},
    )
    # mean = 6.25 → IELTS rounds .25 UP → 6.5
    assert saved["final_bands"]["overall"] == 6.5


def test_save_final_bands_missing_skill_raises(fake_db, svc, wf):
    sid = _sitting_at_all_submitted(fake_db, svc)
    review = wf.get_review_for_sitting(sid)
    admin = uuid4()
    wf.claim(review["id"], admin)
    with pytest.raises(wf.ValidationError):
        wf.save_final_bands(review["id"], admin,
                            {"listening": 7.0, "reading": 6.5, "writing": 6.0})


def test_save_final_bands_non_claimant_raises(fake_db, svc, wf):
    sid = _sitting_at_all_submitted(fake_db, svc)
    review = wf.get_review_for_sitting(sid)
    wf.claim(review["id"], uuid4())
    with pytest.raises(PermissionError):
        wf.save_final_bands(review["id"], uuid4(),
                            {"listening": 7.0, "reading": 6.5,
                             "writing": 6.0, "speaking": 6.5})


def test_release_requires_reviewed(fake_db, svc, wf):
    sid = _sitting_at_all_submitted(fake_db, svc)
    review = wf.get_review_for_sitting(sid)
    admin = uuid4()
    wf.claim(review["id"], admin)
    # not yet reviewed → cannot release
    with pytest.raises(wf.ConflictError):
        wf.release_results(review["id"], admin)


def test_release_lifts_seal_on_sitting(fake_db, svc, wf):
    sid = _sitting_at_all_submitted(fake_db, svc)
    review = wf.get_review_for_sitting(sid)
    admin = uuid4()
    wf.claim(review["id"], admin)
    wf.save_final_bands(review["id"], admin,
                        {"listening": 7.0, "reading": 6.5,
                         "writing": 6.0, "speaking": 6.5})
    released = wf.release_results(review["id"], admin, channel="in_app")
    assert released["status"] == "released"
    assert released["release_channel"] == "in_app"
    sitting = svc.get_sitting(sid)
    assert sitting["status"] == "released"
    assert sitting["sealed"] is False
    assert svc.is_sealed(sid) is False   # seal lifted → scores now visible


def test_save_final_bands_rejected_after_release(fake_db, svc, wf):
    """Finding 4 (round 3): a stale admin tab can't rewrite bands after release."""
    sid = _sitting_at_all_submitted(fake_db, svc)
    review = wf.get_review_for_sitting(sid)
    admin = uuid4()
    wf.claim(review["id"], admin)
    bands = {"listening": 7.0, "reading": 6.5, "writing": 6.0, "speaking": 6.5}
    wf.save_final_bands(review["id"], admin, bands)
    wf.release_results(review["id"], admin, channel="in_app")
    with pytest.raises(wf.ConflictError):
        wf.save_final_bands(review["id"], admin,
                            {"listening": 9.0, "reading": 9.0,
                             "writing": 9.0, "speaking": 9.0})


def test_lrw_only_review_needs_no_speaking_band(fake_db, svc, wf):
    """Finding 5: an LRW-only exam bands 3 skills; overall = mean of the 3,
    and no Speaking band is demanded."""
    exam = _seed_exam(fake_db, speaking=False)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _run_lrw(svc, fake_db, exam, s["id"], u)               # → all_submitted (no speaking)
    review = wf.get_review_for_sitting(s["id"])
    admin = uuid4()
    wf.claim(review["id"], admin)
    saved = wf.save_final_bands(
        review["id"], admin,
        {"listening": 7.0, "reading": 6.0, "writing": 5.0},   # no speaking
    )
    # mean(7,6,5) = 6.0
    assert saved["final_bands"]["overall"] == 6.0
    assert "speaking" not in saved["final_bands"]


def test_reading_writing_only_review_needs_no_listening_band(fake_db, svc, wf):
    """Codex P2: an exam with no Listening test configured must not force the
    reviewer to invent a Listening band — required_skills mirrors
    _configured_sections, not just "speaking present or not"."""
    exam = _seed_exam(fake_db, speaking=False, listening=False)   # reading+writing only
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _run_lrw(svc, fake_db, exam, s["id"], u)
    review = wf.get_review_for_sitting(s["id"])
    admin = uuid4()
    wf.claim(review["id"], admin)
    assert set(wf.required_skills_for_sitting(s["id"])) == {"reading", "writing"}
    saved = wf.save_final_bands(
        review["id"], admin, {"reading": 6.0, "writing": 5.0},   # no listening, no speaking
    )
    assert saved["final_bands"]["overall"] == 5.5   # mean(6,5)
    assert "listening" not in saved["final_bands"]
    assert "speaking" not in saved["final_bands"]


def test_save_final_bands_persists_retest_flags(fake_db, svc, wf):
    """mig 152 (2026-07-12): retest_flags is an independent pass/fail judgment
    saved alongside final_bands, restricted to the sitting's required skills."""
    exam = _seed_exam(fake_db, speaking=True)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _run_lrw(svc, fake_db, exam, s["id"], u)
    _do_speaking(svc, fake_db, s["id"], u)
    review = wf.get_review_for_sitting(s["id"])
    admin = uuid4()
    wf.claim(review["id"], admin)
    saved = wf.save_final_bands(
        review["id"], admin,
        {"listening": 5.0, "reading": 5.5, "writing": 4.0, "speaking": 6.0},
        retest_flags={"writing": True, "listening": False, "unknown_skill": False},
    )
    # an unticked unknown_skill is ignored — only keys for required skills
    # survive (a TICKED unknown key is refused: PC-J213, tests below)
    assert saved["retest_flags"] == {"writing": True, "listening": False}


# ── PC-J213: save_final_bands refuses out-of-sitting retest flags (422) ──
# It used to drop a ticked flag for a skill outside the banded set (or an
# unknown key) and answer 200 — the same silent-drop PC-J146 removed from the
# roster path. Both paths now share _refused_retest_skills and one 422 body.

_LRW_BANDS = {"listening": 6.0, "reading": 6.0, "writing": 6.0}


def _claimed_lrw_review(fake_db, svc, wf):
    sid = _lrw_sitting(fake_db, svc)
    review = wf.get_review_for_sitting(sid)
    admin = uuid4()
    wf.claim(review["id"], admin)
    rv = next(r for r in fake_db.rows("mock_exam_reviews") if r["id"] == review["id"])
    rv["retest_flags"] = {"reading": True}
    return sid, rv, admin


def _snapshot(fake_db, sid, rv):
    sit = next(s for s in fake_db.rows("mock_exam_sittings") if s["id"] == sid)
    return (rv["status"], dict(rv.get("final_bands") or {}),
            dict(rv.get("retest_flags") or {}), bool(sit.get("needs_retest")))


def test_save_final_bands_refuses_ticked_skill_outside_sitting(fake_db, svc, wf):
    sid, rv, admin = _claimed_lrw_review(fake_db, svc, wf)   # LRW, no speaking
    before = _snapshot(fake_db, sid, rv)
    with pytest.raises(wf.SkillNotInSittingError) as exc:
        wf.save_final_bands(rv["id"], admin, _LRW_BANDS,
                            retest_flags={"speaking": True})
    assert exc.value.skills == ["speaking"]
    assert str(exc.value) == "Kỹ năng Speaking không thuộc lượt thi này."
    # nothing written: status, final_bands, retest_flags, sitting needs_retest
    assert _snapshot(fake_db, sid, rv) == before
    assert before[0] == "claimed" and before[3] is False


def test_save_final_bands_refuses_ticked_unknown_key(fake_db, svc, wf):
    sid, rv, admin = _claimed_lrw_review(fake_db, svc, wf)
    before = _snapshot(fake_db, sid, rv)
    with pytest.raises(wf.SkillNotInSittingError) as exc:
        wf.save_final_bands(rv["id"], admin, _LRW_BANDS,
                            retest_flags={"writing": True, "unknown_skill": True})
    assert exc.value.skills == ["unknown_skill"]
    assert _snapshot(fake_db, sid, rv) == before


def test_save_final_bands_ignores_unticked_skill_outside_sitting(fake_db, svc, wf):
    """The detail form posts all four keys; false for a skill the sitting does
    not carry is not an error and is simply not stored."""
    sid, rv, admin = _claimed_lrw_review(fake_db, svc, wf)
    saved = wf.save_final_bands(rv["id"], admin, _LRW_BANDS, retest_flags={
        "listening": False, "reading": False, "writing": True, "speaking": False,
    })
    assert saved["status"] == "reviewed"
    assert saved["retest_flags"] == {"listening": False, "reading": False, "writing": True}


def test_save_final_bands_band_errors_and_conflict_keep_precedence(fake_db, svc, wf):
    """Released → 409 and a band ValidationError still win over a refused
    retest flag (existing check order kept)."""
    sid, rv, admin = _claimed_lrw_review(fake_db, svc, wf)
    with pytest.raises(wf.ValidationError) as exc:
        wf.save_final_bands(rv["id"], admin, {**_LRW_BANDS, "writing": 12.0},
                            retest_flags={"speaking": True})
    assert not isinstance(exc.value, wf.SkillNotInSittingError)
    rv["status"] = "released"
    with pytest.raises(wf.ConflictError) as conflict:
        wf.save_final_bands(rv["id"], admin, _LRW_BANDS, retest_flags={"speaking": True})
    assert "Kết quả đã công bố nên không đổi được nữa." in str(conflict.value)
    assert "thu hồi" not in str(conflict.value).lower()


def _post_final_bands(review_id, admin, body):
    from unittest.mock import AsyncMock, patch
    from fastapi.testclient import TestClient
    from main import app
    with patch("routers.admin_mock_reviews.require_admin",
               new=AsyncMock(return_value={"id": str(admin)})):
        return TestClient(app).post(
            f"/admin/mock-reviews/{review_id}/final-bands",
            json=body, headers={"Authorization": "Bearer faketoken"},
        )


def test_final_bands_route_422_for_skill_outside_sitting(fake_db, svc, wf):
    sid, rv, admin = _claimed_lrw_review(fake_db, svc, wf)
    before = _snapshot(fake_db, sid, rv)
    r = _post_final_bands(rv["id"], admin, {
        "final_bands": _LRW_BANDS,
        "retest_flags": {"listening": False, "reading": False,
                         "writing": False, "speaking": True},
    })
    assert r.status_code == 422, r.text
    assert r.json()["detail"] == {
        "error": "skill_not_in_sitting", "skills": ["speaking"],
        "message": "Kỹ năng Speaking không thuộc lượt thi này.",
    }
    assert _snapshot(fake_db, sid, rv) == before


def test_final_bands_route_other_validation_stays_400_and_released_409(fake_db, svc, wf):
    sid, rv, admin = _claimed_lrw_review(fake_db, svc, wf)
    r = _post_final_bands(rv["id"], admin, {"final_bands": {**_LRW_BANDS, "writing": 12.0},
                                            "retest_flags": {"speaking": True}})
    assert r.status_code == 400, r.text
    assert isinstance(r.json()["detail"], str)
    r = _post_final_bands(rv["id"], admin, {"final_bands": _LRW_BANDS,
                                            "retest_flags": {"writing": True}})
    assert r.status_code == 200, r.text
    rv["status"] = "released"
    r = _post_final_bands(rv["id"], admin, {"final_bands": _LRW_BANDS,
                                            "retest_flags": {"speaking": True}})
    assert r.status_code == 409, r.text


def test_skill_not_in_sitting_clips_a_long_unknown_key():
    from services import mock_review_workflow as wf
    e = wf.SkillNotInSittingError(["x" * 500])
    assert e.skills == ["x" * 64 + "…"]
    assert len(e.skills[0]) <= 65
    assert str(e) == f"Kỹ năng {'x' * 64}… không thuộc lượt thi này."


def test_skill_not_in_sitting_strips_control_chars_and_keeps_real_labels():
    from services import mock_review_workflow as wf
    e = wf.SkillNotInSittingError(["speaking", "listening\n", "a\r\nb\tc"])
    assert e.skills == ["speaking", "listening", "abc"]
    # only a real skill key gets the UI label — a look-alike unknown key does not
    assert str(e) == "Kỹ năng Speaking, listening, abc không thuộc lượt thi này."


def test_skill_not_in_sitting_caps_how_many_keys_are_echoed():
    from services import mock_review_workflow as wf
    keys = ["listening"] + [f"k{i:02d}" for i in range(49)]
    e = wf.SkillNotInSittingError(keys)
    assert e.skills == keys[:10]
    assert str(e) == ("Kỹ năng Listening, k00, k01, k02, k03 và 45 kỹ năng khác "
                      "không thuộc lượt thi này.")


def test_both_routes_clip_and_cap_unknown_keys(fake_db, svc, wf):
    """/final-bands and /retest-flags share the rule and the clipped body."""
    flags = {"y" * 500: True, **{f"bogus{i:02d}": True for i in range(49)}}
    expected_skills = ["y" * 64 + "…"] + [f"bogus{i:02d}" for i in range(9)]

    sid, rv, admin = _claimed_lrw_review(fake_db, svc, wf)
    r1 = _post_final_bands(rv["id"], admin, {"final_bands": _LRW_BANDS,
                                             "retest_flags": flags})
    _seed_retest_fixture(fake_db)
    r2 = _post_retest_flags(flags)
    for r in (r1, r2):
        assert r.status_code == 422, r.text
        detail = r.json()["detail"]
        assert detail["error"] == "skill_not_in_sitting"
        assert detail["skills"] == expected_skills
        assert detail["message"] == (
            f"Kỹ năng {'y' * 64}…, bogus00, bogus01, bogus02, bogus03 "
            "và 45 kỹ năng khác không thuộc lượt thi này."
        )
        assert len(r.text) < 2000


def test_retest_summary_counts_per_skill_and_lists_students(fake_db, svc, wf):
    """Two sittings SHARE one exam's clock (advance_section is a single admin
    action for the whole class) — mirrors test_admin_section_progress_counts'
    two-sitting-one-exam pattern, not _run_lrw (built for a solo sitting)."""
    exam = _seed_exam(fake_db, speaking=True)
    admin_id = str(uuid4())
    u1, u2, u3 = uuid4(), uuid4(), uuid4()
    fake_db.seed("users", {"id": str(u1), "display_name": "Học viên A", "email": "a@x.com"})
    fake_db.seed("users", {"id": str(u2), "display_name": "Học viên B", "email": "b@x.com"})
    # a third sitting reaches the review queue but is never claimed/banded —
    # Codex P2 (2026-07-12): a still-'queued' review must NOT count as
    # "đã duyệt", or it silently reports as a clean pass with no retest.
    fake_db.seed("users", {"id": str(u3), "display_name": "Học viên C", "email": "c@x.com"})
    s1 = svc.create_sitting(u1, "MOCK-TEST-A")
    s2 = svc.create_sitting(u2, "MOCK-TEST-A")
    s3 = svc.create_sitting(u3, "MOCK-TEST-A")

    for section in svc._configured_sections(exam):
        _advance_and_sweep(svc, exam["id"], admin_id)
        _expire_section(fake_db, exam["id"], section)
        for sid, u in ((s1["id"], u1), (s2["id"], u2), (s3["id"], u3)):
            if section == "writing":
                svc.submit_section(sid, u, "writing", "essay a", "essay b")
            else:
                _attach_domain_submitted(svc, fake_db, exam, sid, u, section)
                svc.submit_section(sid, u, section)
    _do_speaking(svc, fake_db, s1["id"], u1)
    _do_speaking(svc, fake_db, s2["id"], u2)
    _do_speaking(svc, fake_db, s3["id"], u3)

    r1 = wf.get_review_for_sitting(s1["id"])
    r2 = wf.get_review_for_sitting(s2["id"])
    r3 = wf.get_review_for_sitting(s3["id"])
    admin = uuid4()
    wf.claim(r1["id"], admin)
    wf.save_final_bands(
        r1["id"], admin,
        {"listening": 5.0, "reading": 5.0, "writing": 4.0, "speaking": 5.0},
        retest_flags={"writing": True},
    )
    wf.claim(r2["id"], admin)
    wf.save_final_bands(
        r2["id"], admin,
        {"listening": 7.0, "reading": 7.0, "writing": 6.5, "speaking": 7.0},
        retest_flags={"writing": False},   # no retest — clean pass
    )
    assert r3["status"] == "queued"   # never claimed/banded

    summary = wf.retest_summary(exam["id"])
    assert summary["total_sittings"] == 3
    assert summary["reviewed_sittings"] == 2   # s3's queued review excluded
    assert summary["needs_retest_count"] == 1
    assert summary["per_skill"]["writing"] == 1
    assert summary["per_skill"]["listening"] == 0
    assert summary["students"] == [
        {"sitting_id": s1["id"], "user_id": str(u1),
         "student_name": "Học viên A", "skills": ["writing"]},
    ]


def _stamp_attempt_score(fake, section, aid, *, score, total, band):
    """Write a machine grade onto a seeded L/R attempt so roster() has a
    correct-count/total to report (mirrors the real grader's writeback)."""
    table = {"listening": "listening_test_attempts",
             "reading": "reading_test_attempts"}[section]
    for row in fake.rows(table):
        if row["id"] == aid:
            row["score"] = score
            row["grading_details"] = [{"q_num": i} for i in range(total)]
            row["band_estimate"] = band


def _full_length_papers(monkeypatch, svc):
    """The seeded papers hold a few questions; their attempts carry a raw/40 band."""
    for name in ("_listening_total_questions", "_reading_total_questions"):
        monkeypatch.setattr(svc, name, lambda _tid, **_kw: 40)


def test_roster_lists_students_with_per_skill_snapshot(fake_db, svc, wf, monkeypatch):
    """P1 (2026-07-12): the review console shows a class grid — one row per
    sitting with a per-skill preliminary snapshot (L/R correct/total, Writing
    word counts, Speaking session count) + claim status. Two sittings share the
    one exam clock (advance_section is class-wide)."""
    exam = _seed_exam(fake_db, speaking=True)
    admin_id = str(uuid4())
    u1, u2 = uuid4(), uuid4()
    fake_db.seed("users", {"id": str(u1), "display_name": "An", "email": "an@x.com"})
    fake_db.seed("users", {"id": str(u2), "display_name": "Bình", "email": "binh@x.com"})
    s1 = svc.create_sitting(u1, "MOCK-TEST-A")
    s2 = svc.create_sitting(u2, "MOCK-TEST-A")

    for section in svc._configured_sections(exam):
        _advance_and_sweep(svc, exam["id"], admin_id)
        _expire_section(fake_db, exam["id"], section)
        for sid, u in ((s1["id"], u1), (s2["id"], u2)):
            if section == "writing":
                svc.submit_section(sid, u, "writing", "one two three", "a b c d e f")
            else:
                aid = _attach_domain_submitted(svc, fake_db, exam, sid, u, section)
                score = 30 if section == "reading" else 28
                _stamp_attempt_score(fake_db, section, aid, score=score, total=40, band=7.0)
                svc.submit_section(sid, u, section)
    _do_speaking(svc, fake_db, s1["id"], u1, n=2)
    _do_speaking(svc, fake_db, s2["id"], u2, n=1)

    _full_length_papers(monkeypatch, svc)
    rows = wf.roster(exam["id"])
    assert [r["student_name"] for r in rows] == ["An", "Bình"]   # sorted by name
    an = rows[0]
    assert an["listening"] == {"score": 28, "max": 40, "band": 7.0}
    assert an["reading"] == {"score": 30, "max": 40, "band": 7.0}
    assert an["writing"]["task1_wc"] == 3
    assert an["writing"]["task2_wc"] == 6
    assert an["speaking"]["count"] == 2
    assert rows[1]["speaking"]["count"] == 1
    # a fully-submitted sitting has a review row → clickable into detail, unclaimed
    assert an["review_id"] is not None
    assert an["review_status"] == "queued"
    assert an["claimed"] is False


def _seed_retest_fixture(fake_db):
    fake_db.seed("mock_exam_sittings", {"id": "sit-1", "mock_exam_id": "ex-1",
                                        "status": "submitted", "user_id": "u-1",
                                        "needs_retest": False,
                                        "writing_submission": {"task1": {"word_count": 180},
                                                               "task2": {"word_count": 260}}})
    fake_db.seed("mock_exam_reviews", {"id": "rv-1", "sitting_id": "sit-1",
                                       "status": "queued", "ai_draft": {},
                                       "final_bands": {}, "retest_flags": {}})


def test_roster_retest_flags_never_gate_grading(fake_db, svc, wf, monkeypatch):
    """The roster's skill picker RECORDS which skills must be retaken; it must
    never flip needs_retest, which makes Writing bulk-grade skip the sitting.
    The two were conflated — product decision 2026-07-15 separates them."""
    _seed_retest_fixture(fake_db)
    monkeypatch.setattr(wf, "_required_skills", lambda _sid: ("listening", "reading", "writing"))

    wf.set_retest_flags_for_sitting("sit-1", "admin-1", {"listening": True, "writing": False})

    rv = next(r for r in fake_db.rows("mock_exam_reviews") if r["id"] == "rv-1")
    # Only the skills the caller actually posted are stored (same contract as
    # save_final_bands): an omitted skill is simply not flagged.
    assert rv["retest_flags"] == {"listening": True, "writing": False}
    sit = next(s for s in fake_db.rows("mock_exam_sittings") if s["id"] == "sit-1")
    assert sit["needs_retest"] is False, "the picker must not gate grading"


def test_roster_retest_flags_released_conflict_has_no_recall_copy(fake_db, svc, wf, monkeypatch):
    """Mục 845 / D-1071: both released guards (pre-read and concurrent UPDATE
    miss) raise ConflictError without telling staff to recall the result."""
    _seed_retest_fixture(fake_db)
    monkeypatch.setattr(wf, "_required_skills", lambda _sid: ("listening", "reading", "writing"))
    rv = next(r for r in fake_db.rows("mock_exam_reviews") if r["id"] == "rv-1")
    rv["status"] = "released"
    with pytest.raises(wf.ConflictError) as pre_read:
        wf.set_retest_flags_for_sitting("sit-1", "admin-1", {"listening": True})
    assert "Kết quả đã công bố nên không đổi được nữa." in str(pre_read.value)
    assert "thu hồi" not in str(pre_read.value).lower()

    # Simulate a concurrent release landing between get_review_for_sitting and UPDATE.
    rv["status"] = "claimed"
    real_get = wf.get_review_for_sitting

    def release_before_update(sitting_id):
        snap = dict(real_get(sitting_id))
        rv["status"] = "released"
        return snap

    monkeypatch.setattr(wf, "get_review_for_sitting", release_before_update)
    with pytest.raises(wf.ConflictError) as race:
        wf.set_retest_flags_for_sitting("sit-1", "admin-1", {"listening": True})
    assert "Kết quả đã công bố nên không đổi được nữa." in str(race.value)
    assert "thu hồi" not in str(race.value).lower()


def test_roster_retest_flags_unticking_clears(fake_db, svc, wf, monkeypatch):
    """Unticking has to actually clear — the client posts the full picture, so a
    skill can always be un-flagged (a partial post would strand it on)."""
    _seed_retest_fixture(fake_db)
    monkeypatch.setattr(wf, "_required_skills", lambda _sid: ("listening", "reading", "writing"))
    wf.set_retest_flags_for_sitting("sit-1", "admin-1", {"listening": True})
    wf.set_retest_flags_for_sitting("sit-1", "admin-1",
                                    {"listening": False, "reading": False, "writing": False})
    rv = next(r for r in fake_db.rows("mock_exam_reviews") if r["id"] == "rv-1")
    assert not any(rv["retest_flags"].values())


def test_roster_retest_flags_refuse_ticking_unrequired_skills(fake_db, svc, wf, monkeypatch):
    """A stale client must not write a skill this exam doesn't even run — and
    ticking one is refused loudly, not dropped behind a 200 (PC-J146: the
    console then showed a generic error and a box that un-ticked itself)."""
    _seed_retest_fixture(fake_db)
    monkeypatch.setattr(wf, "_required_skills", lambda _sid: ("reading", "writing"))
    rv = next(r for r in fake_db.rows("mock_exam_reviews") if r["id"] == "rv-1")
    rv["retest_flags"] = {"reading": False}
    with pytest.raises(wf.SkillNotInSittingError) as exc:
        wf.set_retest_flags_for_sitting(
            "sit-1", "admin-1", {"listening": True, "reading": True, "bogus": True},
        )
    assert exc.value.skills == ["listening", "bogus"]
    assert str(exc.value) == "Kỹ năng Listening, bogus không thuộc lượt thi này."
    assert rv["retest_flags"] == {"reading": False}, "a refused post writes nothing"


def test_roster_retest_flags_ignore_unticked_unrequired_skills(fake_db, svc, wf, monkeypatch):
    """The console posts all four keys; an untick for a skill outside the
    sitting is not an error and is simply not stored."""
    _seed_retest_fixture(fake_db)
    monkeypatch.setattr(wf, "_required_skills", lambda _sid: ("reading",))
    wf.set_retest_flags_for_sitting("sit-1", "admin-1", {
        "listening": False, "reading": True, "writing": False, "speaking": False,
    })
    rv = next(r for r in fake_db.rows("mock_exam_reviews") if r["id"] == "rv-1")
    assert rv["retest_flags"] == {"reading": True}


def _seed_reading_only_retake(fake_db):
    """WM 2026-10-29 shape: a retake exam whose sitting was assigned Reading only."""
    _seed_retest_fixture(fake_db)
    fake_db.seed("mock_exams", {"id": "ex-1", "exam_mode": "retake",
                                "listening_test_id": "lt-1", "reading_test_id": "rt-1",
                                "speaking_topic_set": None})
    sit = next(s for s in fake_db.rows("mock_exam_sittings") if s["id"] == "sit-1")
    sit["assigned_skills"] = ["reading"]
    rv = next(r for r in fake_db.rows("mock_exam_reviews") if r["id"] == "rv-1")
    rv["retest_flags"] = {"reading": False}
    return rv


def _post_retest_flags(flags):
    from unittest.mock import AsyncMock, patch
    from fastapi.testclient import TestClient
    from main import app
    with patch("routers.admin_mock_exams.require_admin",
               new=AsyncMock(return_value={"id": "admin-1"})):
        return TestClient(app).post(
            "/admin/mock-exams/sittings/sit-1/retest-flags",
            json={"retest_flags": flags}, headers={"Authorization": "Bearer faketoken"},
        )


def test_retest_flags_route_422_for_skill_outside_reading_only_retake(fake_db, wf):
    rv = _seed_reading_only_retake(fake_db)
    r = _post_retest_flags({"listening": True, "reading": False,
                            "writing": False, "speaking": False})
    assert r.status_code == 422, r.text
    assert r.json()["detail"] == {
        "error": "skill_not_in_sitting", "skills": ["listening"],
        "message": "Kỹ năng Listening không thuộc lượt thi này.",
    }
    assert rv["retest_flags"] == {"reading": False}


def test_retest_flags_route_saves_the_sittings_own_skill(fake_db, wf):
    rv = _seed_reading_only_retake(fake_db)
    r = _post_retest_flags({"listening": False, "reading": True,
                            "writing": False, "speaking": False})
    assert r.status_code == 200, r.text
    assert r.json()["retest_flags"] == {"reading": True}
    assert rv["retest_flags"] == {"reading": True}


def test_retest_flags_route_released_stays_409(fake_db, wf):
    rv = _seed_reading_only_retake(fake_db)
    rv["status"] = "released"
    r = _post_retest_flags({"reading": True})
    assert r.status_code == 409, r.text
    assert rv["retest_flags"] == {"reading": False}


def test_roster_exposes_the_tickable_retest_skills(fake_db, svc, wf):
    """retest_skills is the same rule the write path enforces, so the console
    can disable every box the backend would refuse."""
    rv = _seed_reading_only_retake(fake_db)
    assert wf.roster("ex-1")[0]["retest_skills"] == ["reading"]
    # A live teacher-assessed Speaking makes Speaking tickable (#1849 boundary).
    rv["per_skill_notes"] = {"speaking": {"intro": "Giáo viên chấm trực tiếp."}}
    assert wf.roster("ex-1")[0]["retest_skills"] == ["reading", "speaking"]
    # No exam row → the same all-skills fallback _required_skills uses.
    fake_db.tables["mock_exams"] = []
    assert wf.roster("ex-1")[0]["retest_skills"] == ["listening", "reading", "writing", "speaking"]


def test_roster_retest_flags_keep_teacher_assessed_speaking_extra(
    fake_db, svc, wf, monkeypatch,
):
    """A live teacher assessment is the canonical permission for Speaking even
    when this classroom exam has no speaking_topic_set.  The band save path
    already honours that extra skill; the roster flag path must use the same
    boundary instead of silently dropping the checkbox value."""
    _seed_retest_fixture(fake_db)
    monkeypatch.setattr(wf, "_required_skills", lambda _sid: (
        "listening", "reading", "writing",
    ))
    rv = next(r for r in fake_db.rows("mock_exam_reviews") if r["id"] == "rv-1")
    rv["ai_draft"] = {"speaking": {"band": 4.5}}
    rv["per_skill_notes"] = {"speaking": {"intro": "Giáo viên chấm trực tiếp."}}

    wf.set_retest_flags_for_sitting(
        "sit-1", "admin-1", {"speaking": True, "writing": False},
    )

    assert rv["retest_flags"] == {"writing": False, "speaking": True}


def test_roster_retest_flags_frozen_after_release(fake_db, svc, wf, monkeypatch):
    """A released result is what the student already saw — a stale admin tab must
    not silently rewrite its retest decision."""
    _seed_retest_fixture(fake_db)
    rv = next(r for r in fake_db.rows("mock_exam_reviews") if r["id"] == "rv-1")
    rv["status"] = "released"
    monkeypatch.setattr(wf, "_required_skills", lambda _sid: ("listening", "reading", "writing"))
    with pytest.raises(wf.ConflictError):
        wf.set_retest_flags_for_sitting("sit-1", "admin-1", {"writing": True})


def test_roster_exposes_only_the_true_retest_flags(fake_db, svc, wf):
    """The roster ships the picker's state — trimmed to the flagged skills."""
    _seed_retest_fixture(fake_db)
    rv = next(r for r in fake_db.rows("mock_exam_reviews") if r["id"] == "rv-1")
    rv["retest_flags"] = {"listening": True, "reading": False, "writing": True}
    row = wf.roster("ex-1")[0]
    assert row["retest_flags"] == {"listening": True, "writing": True}


def _seed_for_bands(fake_db, admin, l_score=None, r_score=None, r_module="academic"):
    """Seed attempts the way the graders really persist them: score AND the
    band_estimate they stamped, module included. blankable reads that stored
    value — a fixture that only carried the score would be modelling the old
    recompute design, not the shipped one."""
    from services.listening_test_grader import band_estimate as _lb
    from services.reading_test_grader import band_estimate as _rb

    fake_db.seed("mock_exam_sittings", {"id": "sit-1", "mock_exam_id": "ex-1",
                                        "status": "submitted", "user_id": "u-1",
                                        "listening_attempt_id": "la-1" if l_score is not None else None,
                                        "reading_attempt_id": "ra-1" if r_score is not None else None})
    if l_score is not None:
        fake_db.seed("listening_test_attempts",
                     {"id": "la-1", "score": l_score, "band_estimate": _lb(l_score)})
    if r_score is not None:
        fake_db.seed("reading_test_attempts",
                     {"id": "ra-1", "score": r_score,
                      "band_estimate": _rb(r_score, module=r_module)})
    fake_db.seed("mock_exam_reviews", {"id": "rv-1", "sitting_id": "sit-1",
                                       "status": "claimed", "claimed_by": admin,
                                       "final_bands": {}, "ai_draft": {}, "retest_flags": {}})
    # Writing is blankable unless BOTH essays carry a band — these tests are about
    # the L/R rule, so give it a derivable Writing and keep it out of the way.
    fake_db.seed("writing_essays", {"id": "we-1", "sitting_id": "sit-1"})
    fake_db.seed("writing_essays", {"id": "we-2", "sitting_id": "sit-1"})
    fake_db.rows("mock_exam_sittings")[-1]["essay_task1_id"] = "we-1"
    fake_db.rows("mock_exam_sittings")[-1]["essay_task2_id"] = "we-2"
    fake_db.seed("writing_feedback_current", {"essay_id": "we-1", "overall_band_score": 6.0})
    fake_db.seed("writing_feedback_current", {"essay_id": "we-2", "overall_band_score": 6.0})


def test_final_bands_blank_when_the_raw_score_has_no_published_band(fake_db, svc, wf, monkeypatch):
    """L=0/40 is below the Cambridge table, so there IS no Listening band. Today
    compute_overall raises and the whole result cannot be saved — stranding a
    student who scored 6.5 on Reading. The skill and the overall go blank; the
    bands that DO exist are still published."""
    admin = "admin-1"
    _seed_for_bands(fake_db, admin, l_score=0, r_score=27)
    monkeypatch.setattr(wf, "_required_skills", lambda _s: ("listening", "reading", "writing"))

    out = wf.save_final_bands("rv-1", admin, {"reading": 6.5, "writing": 6.0})

    fb = out["final_bands"]
    assert "listening" not in fb              # no invented number
    assert fb["reading"] == 6.5 and fb["writing"] == 6.0
    assert fb["overall"] is None              # no mean over a hole
    assert out["status"] == "reviewed"        # …and it CAN be saved + released


def test_final_bands_still_reject_a_forgotten_writing_band(fake_db, svc, wf, monkeypatch):
    """Writing has no table to fall off — a blank there is a forgotten entry, and
    must keep failing rather than quietly publishing a gap."""
    admin = "admin-1"
    _seed_for_bands(fake_db, admin, l_score=30, r_score=27)
    monkeypatch.setattr(wf, "_required_skills", lambda _s: ("listening", "reading", "writing"))
    with pytest.raises(wf.ValidationError, match="Còn thiếu band Viết"):
        wf.save_final_bands("rv-1", admin, {"listening": 7.0, "reading": 6.5})


def test_final_bands_reject_a_blank_listening_that_DOES_convert(fake_db, svc, wf, monkeypatch):
    """30/40 has a published band (7.0) — leaving it blank is forgetfulness, not
    a missing table row, so the blanking rule must not cover it."""
    admin = "admin-1"
    _seed_for_bands(fake_db, admin, l_score=30, r_score=27)
    monkeypatch.setattr(wf, "_required_skills", lambda _s: ("listening", "reading", "writing"))
    with pytest.raises(wf.ValidationError, match="Còn thiếu band Nghe"):
        wf.save_final_bands("rv-1", admin, {"reading": 6.5, "writing": 6.0})


def test_final_bands_overall_still_computed_when_every_skill_is_present(fake_db, svc, wf, monkeypatch):
    admin = "admin-1"
    _seed_for_bands(fake_db, admin, l_score=0, r_score=27)
    monkeypatch.setattr(wf, "_required_skills", lambda _s: ("listening", "reading", "writing"))
    # examiner CHOSE to enter a Listening band anyway → the overall is real again
    out = wf.save_final_bands("rv-1", admin, {"listening": 4.0, "reading": 6.5, "writing": 6.0})
    assert out["final_bands"]["overall"] == 5.5     # mean(4.0, 6.5, 6.0) = 5.5


def test_unconvertible_honours_the_attempt_s_own_module(fake_db, svc, wf):
    """Codex P2 (PR #779): band_estimate is stamped WITH the attempt's module —
    Reading General Training has no table in Phase 1, so it is None at any score.
    Recomputing here defaulted to the Academic table, called GT 27/40 a 6.5, and
    refused the blank — while the roster (reading the stored value) showed the
    examiner no band to type. Read the persisted value, not a second guess."""
    _seed_for_bands(fake_db, "admin-1", l_score=30, r_score=27, r_module="general_training")
    assert wf.blankable_skills_for_sitting("sit-1") == {"reading"}     # GT → no band
    # …and the same score on Academic converts, so it is NOT blankable
    fake_db.rows("reading_test_attempts").clear()
    fake_db.rows("mock_exam_sittings").clear()
    _seed_for_bands(fake_db, "admin-1", l_score=30, r_score=27, r_module="academic")
    assert wf.blankable_skills_for_sitting("sit-1") == set()


def test_unconvertible_ignores_a_missing_attempt_rather_than_blanking_it(fake_db, svc, wf):
    """No attempt row is missing DATA, not an unconvertible score — blanking it
    would hide a broken attach behind a legitimate-looking gap."""
    _seed_for_bands(fake_db, "admin-1", l_score=None, r_score=27)
    assert wf._unconvertible_skills("sit-1") == set()


def _seed_releasable(fake_db, sid, rid, admin, status="reviewed", claimed_by=None):
    fake_db.seed("mock_exams", {"id": "ex-1", "exam_mode": "sequential"})
    fake_db.seed("mock_exam_sittings", {"id": sid, "mock_exam_id": "ex-1",
                                        "status": "submitted", "user_id": "u-" + sid,
                                        "sealed": True, "needs_retest": False})
    fake_db.seed("mock_exam_reviews", {"id": rid, "sitting_id": sid, "status": status,
                                       "claimed_by": claimed_by if claimed_by is not None else admin,
                                       "final_bands": {"writing": 6.0, "overall": 6.0},
                                       "ai_draft": {}, "retest_flags": {}})


def test_bulk_release_publishes_and_reports_each_refusal(fake_db, svc, wf, monkeypatch):
    """Công bố hàng loạt publishes to real students, so a partial batch must name
    what it refused — reporting only the success count would let the admin believe
    a blocked student was published."""
    admin = "admin-1"
    _seed_releasable(fake_db, "sit-ok", "rv-ok", admin)                       # publishes
    _seed_releasable(fake_db, "sit-queued", "rv-queued", admin, status="queued")   # no bands
    _seed_releasable(fake_db, "sit-other", "rv-other", admin, claimed_by="admin-2")  # not mine
    monkeypatch.setattr(wf, "_writing_pending_tasks", lambda _sid: [])

    out = wf.bulk_release_sittings(["sit-ok", "sit-queued", "sit-other", "sit-ghost"], admin)

    assert out["released"] == ["sit-ok"]
    reasons = {s["sitting_id"]: s["reason"] for s in out["skipped"]}
    assert set(reasons) == {"sit-queued", "sit-other", "sit-ghost"}
    assert "admin khác" in reasons["sit-other"]
    assert "hồ sơ duyệt" in reasons["sit-ghost"]          # no review row at all
    # the published one really is published — seal lifted
    sit = next(s for s in fake_db.rows("mock_exam_sittings") if s["id"] == "sit-ok")
    assert sit["status"] == "released" and sit["sealed"] is False
    # …and the refused ones are untouched
    for sid in ("sit-queued", "sit-other"):
        s = next(x for x in fake_db.rows("mock_exam_sittings") if x["id"] == sid)
        assert s["status"] == "submitted" and s["sealed"] is True


def test_bulk_release_never_relaxes_the_writing_gate(fake_db, svc, wf, monkeypatch):
    """A sitting whose Writing isn't graded+reviewed must not slip through just
    because it was published in a batch — the student would get a Writing band
    with no chữa bài."""
    admin = "admin-1"
    _seed_releasable(fake_db, "sit-1", "rv-1", admin)
    monkeypatch.setattr(wf, "_writing_pending_tasks", lambda _sid: ["Task 2"])

    out = wf.bulk_release_sittings(["sit-1"], admin)

    assert out["released"] == []
    assert "Task 2" in out["skipped"][0]["reason"]
    sit = next(s for s in fake_db.rows("mock_exam_sittings") if s["id"] == "sit-1")
    assert sit["sealed"] is True


def test_bulk_release_skips_an_already_published_sitting(fake_db, svc, wf, monkeypatch):
    admin = "admin-1"
    _seed_releasable(fake_db, "sit-1", "rv-1", admin, status="released")
    # Fully published: a sitting still locked is a half-finished release (874).
    next(r for r in fake_db.rows("mock_exam_sittings") if r["id"] == "sit-1").update(
        status="released", sealed=False,
    )
    monkeypatch.setattr(wf, "_writing_pending_tasks", lambda _sid: [])
    out = wf.bulk_release_sittings(["sit-1"], admin)
    assert out["released"] == []
    assert "Đã công bố" in out["skipped"][0]["reason"]


def test_bulk_release_one_bad_sitting_does_not_sink_the_batch(fake_db, svc, wf, monkeypatch):
    admin = "admin-1"
    _seed_releasable(fake_db, "sit-a", "rv-a", admin)
    _seed_releasable(fake_db, "sit-b", "rv-b", admin)
    monkeypatch.setattr(wf, "_writing_pending_tasks", lambda _sid: [])
    real = wf.release_results

    def boom(review_id, admin_id, channel="in_app"):
        if str(review_id) == "rv-a":
            raise RuntimeError("kaboom")
        return real(review_id, admin_id, channel)

    monkeypatch.setattr(wf, "release_results", boom)
    out = wf.bulk_release_sittings(["sit-a", "sit-b"], admin)
    assert out["released"] == ["sit-b"]                   # b still published
    assert out["skipped"][0]["reason"] == "Chưa xử lý được bài này. Tải lại bảng rồi thử lại."
    assert "kaboom" not in out["skipped"][0]["reason"]


def test_retest_summary_sees_a_queued_roster_decision(fake_db, svc, wf):
    """Codex P2 (PR #776): the summary filtered flags to reviewed/released because
    save_final_bands() used to be their only writer. The roster picker writes them
    on a QUEUED review and the client refreshes the summary straight after the
    POST — filtering made a just-saved decision invisible until final bands were
    entered. reviewed_sittings must stay strict, though: a queued review is not
    "đã duyệt", and counting it would misreport a clean pass."""
    fake_db.seed("mock_exam_sittings", {"id": "sit-1", "mock_exam_id": "ex-1",
                                        "status": "submitted", "user_id": "u-1",
                                        "needs_retest": False})
    fake_db.seed("mock_exam_reviews", {"id": "rv-1", "sitting_id": "sit-1",
                                       "status": "queued",
                                       "retest_flags": {"listening": True, "writing": True}})

    out = wf.retest_summary("ex-1")

    assert out["needs_retest_count"] == 1                 # the decision is visible…
    assert out["per_skill"]["listening"] == 1
    assert out["per_skill"]["writing"] == 1
    assert out["students"][0]["skills"] == ["listening", "writing"]
    assert out["reviewed_sittings"] == 0                  # …but it is NOT "đã duyệt"


def test_retest_summary_counts_only_completed_reviews_as_reviewed(fake_db, svc, wf):
    fake_db.seed("mock_exam_sittings", {"id": "sit-1", "mock_exam_id": "ex-1",
                                        "status": "submitted", "user_id": "u-1"})
    fake_db.seed("mock_exam_sittings", {"id": "sit-2", "mock_exam_id": "ex-1",
                                        "status": "submitted", "user_id": "u-2"})
    fake_db.seed("mock_exam_reviews", {"id": "rv-1", "sitting_id": "sit-1",
                                       "status": "reviewed", "retest_flags": {}})
    fake_db.seed("mock_exam_reviews", {"id": "rv-2", "sitting_id": "sit-2",
                                       "status": "claimed", "retest_flags": {}})
    out = wf.retest_summary("ex-1")
    assert out["reviewed_sittings"] == 1
    assert out["needs_retest_count"] == 0


def test_roster_writing_band_absent_suggested_then_confirmed(fake_db, svc, wf):
    """The roster's Writing cell carries a band the way Listening/Reading do —
    but it must say WHICH KIND, or the examiner reads an unconfirmed suggestion
    as a settled score. Three states, one row, in order."""
    fake_db.seed("mock_exam_sittings", {"id": "sit-1", "mock_exam_id": "ex-1",
                                        "status": "submitted", "user_id": "u-1",
                                        "writing_submission": {"task1": {"word_count": 180},
                                                               "task2": {"word_count": 260}}})
    fake_db.seed("mock_exam_reviews", {"id": "rv-1", "sitting_id": "sit-1",
                                       "status": "queued", "ai_draft": {}, "final_bands": {}})

    # 1. nothing yet → no band, and the word counts still render
    w = wf.roster("ex-1")[0]["writing"]
    assert w["band"] is None and w["band_is_final"] is False
    assert (w["task1_wc"], w["task2_wc"]) == (180, 260)

    # 2. sync landed a suggestion → surfaced, but flagged as NOT final
    rv = next(r for r in fake_db.rows("mock_exam_reviews") if r["id"] == "rv-1")
    rv["ai_draft"] = {"writing": {"band": 6.5, "task1_band": 6.0, "task2_band": 7.0}}
    w = wf.roster("ex-1")[0]["writing"]
    assert w["band"] == 6.5 and w["band_is_final"] is False

    # 3. examiner confirmed a DIFFERENT band → the confirmed one wins outright.
    #    (If the draft ever won here the roster would contradict the result the
    #    student is given.)
    rv["final_bands"] = {"writing": 7.0, "overall": 7.0}
    w = wf.roster("ex-1")[0]["writing"]
    assert w["band"] == 7.0 and w["band_is_final"] is True


def test_roster_excludes_void_and_handles_in_progress(fake_db, svc, wf):
    """Roster includes still-in-progress sittings (no attempts yet → None cells,
    no review to click) but excludes voided ones."""
    exam = _seed_exam(fake_db, speaking=False)
    u1, u2 = uuid4(), uuid4()
    fake_db.seed("users", {"id": str(u1), "display_name": "Chi", "email": "chi@x.com"})
    fake_db.seed("users", {"id": str(u2), "display_name": "Dũng", "email": "dung@x.com"})
    s1 = svc.create_sitting(u1, "MOCK-TEST-A")   # in-progress, nothing submitted
    s2 = svc.create_sitting(u2, "MOCK-TEST-A")
    # void s2 directly (void_sitting needs an admin id; the roster only reads status)
    for row in fake_db.rows("mock_exam_sittings"):
        if row["id"] == s2["id"]:
            row["status"] = "void"

    rows = wf.roster(exam["id"])
    assert [r["student_name"] for r in rows] == ["Chi"]   # Dũng (void) excluded
    chi = rows[0]
    assert chi["listening"] == {"score": None, "max": None, "band": None}
    assert chi["reading"] == {"score": None, "max": None, "band": None}
    assert chi["writing"]["task1_wc"] is None
    assert chi["speaking"]["count"] == 0
    assert chi["review_id"] is None        # nothing to review yet
    assert chi["claimed"] is False
    assert chi["needs_retest"] is False    # default, not flagged


def test_set_sitting_retest_toggles_and_roster_reflects_it(fake_db, svc, wf):
    """P4 (2026-07-12): admin marks a student 'cần test lại' EARLY from the
    roster; the flag round-trips (set → roster shows it → clear → gone)."""
    exam = _seed_exam(fake_db, speaking=False)
    u = uuid4()
    fake_db.seed("users", {"id": str(u), "display_name": "Em", "email": "em@x.com"})
    s = svc.create_sitting(u, "MOCK-TEST-A")
    admin = str(uuid4())

    svc.set_sitting_retest(s["id"], admin, True, reason="trượt L/R")
    assert wf.roster(exam["id"])[0]["needs_retest"] is True
    sitting = svc.get_sitting(s["id"])
    assert sitting["needs_retest_by"] == admin
    assert sitting["needs_retest_reason"] == "trượt L/R"

    svc.set_sitting_retest(s["id"], admin, False)
    row = wf.roster(exam["id"])[0]
    assert row["needs_retest"] is False
    assert svc.get_sitting(s["id"])["needs_retest_at"] is None   # stamp cleared


def test_retest_summary_counts_early_sitting_flag(fake_db, svc, wf):
    """An early needs_retest flag (no completed review yet) still counts toward
    the class 'cần test lại' total, with empty per-skill detail."""
    exam = _seed_exam(fake_db, speaking=False)
    u = uuid4()
    fake_db.seed("users", {"id": str(u), "display_name": "Phúc", "email": "p@x.com"})
    s = svc.create_sitting(u, "MOCK-TEST-A")
    svc.set_sitting_retest(s["id"], str(uuid4()), True)

    summary = wf.retest_summary(exam["id"])
    assert summary["needs_retest_count"] == 1
    assert summary["students"] == [
        {"sitting_id": s["id"], "user_id": str(u), "student_name": "Phúc", "skills": []},
    ]
    assert summary["per_skill"] == {k: 0 for k in wf._SKILLS}   # no skill detail


def test_save_final_bands_syncs_sitting_needs_retest(fake_db, svc, wf):
    """save_final_bands with a per-skill flag also flips the sitting-level
    needs_retest, so roster/summary stay consistent whichever path set it."""
    exam = _seed_exam(fake_db, speaking=False)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _run_lrw(svc, fake_db, exam, s["id"], u)
    review = wf.get_review_for_sitting(s["id"])
    admin = uuid4()
    wf.claim(review["id"], admin)
    wf.save_final_bands(
        review["id"], admin,
        {"listening": 6.0, "reading": 6.0, "writing": 4.0},
        retest_flags={"writing": True},
    )
    assert svc.get_sitting(s["id"])["needs_retest"] is True


def test_save_final_bands_does_not_clear_early_retest_flag(fake_db, svc, wf):
    """Codex P2 (2026-07-12): the review form always posts a full retest_flags
    object (unchecked = false). Saving bands with NO per-skill flag must NOT
    wipe an EARLIER early-toggle retake decision — the sitting-level flag is
    only ever set true here, never cleared (clearing is the explicit toggle)."""
    exam = _seed_exam(fake_db, speaking=False)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _run_lrw(svc, fake_db, exam, s["id"], u)
    svc.set_sitting_retest(s["id"], str(uuid4()), True)   # early decision

    review = wf.get_review_for_sitting(s["id"])
    admin = uuid4()
    wf.claim(review["id"], admin)
    wf.save_final_bands(
        review["id"], admin,
        {"listening": 6.0, "reading": 6.0, "writing": 6.0},
        retest_flags={"writing": False, "listening": False, "reading": False},
    )
    # early flag survives — admin never explicitly cleared it
    assert svc.get_sitting(s["id"])["needs_retest"] is True


def test_get_queue_scoped_to_one_exam_with_student_name(fake_db, svc, wf):
    """Codex-adjacent (2026-07-12): duyệt theo từng đề, not a cross-exam batch —
    mock_exam_id scopes the queue, and each row carries a resolved
    student_name (display_name, falling back to email) instead of a bare
    user_id."""
    exam_a = _seed_exam(fake_db, speaking=True)
    exam_b = _seed_exam(fake_db, speaking=True)
    exam_b["code"] = "MOCK-TEST-B"

    u_a = uuid4()
    fake_db.seed("users", {"id": str(u_a), "display_name": "Nguyen Van A", "email": "a@x.com"})
    s_a = svc.create_sitting(u_a, "MOCK-TEST-A")
    _run_lrw(svc, fake_db, exam_a, s_a["id"], u_a)
    _do_speaking(svc, fake_db, s_a["id"], u_a)

    u_b = uuid4()
    fake_db.seed("users", {"id": str(u_b), "display_name": None, "email": "b@x.com"})
    s_b = svc.create_sitting(u_b, "MOCK-TEST-B")
    _run_lrw(svc, fake_db, exam_b, s_b["id"], u_b)
    _do_speaking(svc, fake_db, s_b["id"], u_b)

    queue_a = wf.get_queue(mock_exam_id=exam_a["id"])
    assert len(queue_a) == 1
    assert queue_a[0]["sitting_id"] == s_a["id"]
    assert queue_a[0]["student_name"] == "Nguyen Van A"

    queue_b = wf.get_queue(mock_exam_id=exam_b["id"])
    assert len(queue_b) == 1
    assert queue_b[0]["sitting_id"] == s_b["id"]
    assert queue_b[0]["student_name"] == "b@x.com"  # no display_name → falls back to email


def test_promote_writing_essays_creates_pending_rows(fake_db, svc):
    """P1.1 (2026-07-12): a submitted Writing section's raw JSON becomes real
    writing_essays rows (status='pending', no job scheduled) — the same rows
    grade.html/queue.html already manage, instead of a bespoke JSON display."""
    exam = _seed_exam(fake_db, speaking=False)
    prompt1, prompt2 = str(uuid4()), str(uuid4())
    exam["writing_task1_prompt_id"] = prompt1
    exam["writing_task2_prompt_id"] = prompt2
    fake_db.seed("writing_prompts", {"id": prompt1, "task_type": "task1_academic",
                                     "prompt_text": "Describe the chart.", "title": "T1",
                                     "prompt_image_url": "https://img/x.png"})
    fake_db.seed("writing_prompts", {"id": prompt2, "task_type": "task2",
                                     "prompt_text": "Discuss both views.", "title": "T2"})
    u = uuid4()
    student_id = str(uuid4())
    fake_db.seed("students", {"id": student_id, "user_id": str(u)})
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _run_lrw(svc, fake_db, exam, s["id"], u)

    sitting = svc.get_sitting(s["id"])
    essays = fake_db.rows("writing_essays")
    assert len(essays) == 2
    assert {e["status"] for e in essays} == {"pending"}
    essay_ids = {e["id"] for e in essays}
    assert sitting["essay_task1_id"] in essay_ids
    assert sitting["essay_task2_id"] in essay_ids
    t1 = next(e for e in essays if e["id"] == sitting["essay_task1_id"])
    assert t1["task_type"] == "task1_academic"
    assert t1["student_id"] == student_id
    assert t1["prompt_text"] == "Describe the chart."
    assert not fake_db.rows("writing_jobs")   # no job auto-scheduled

    # idempotent — re-running (e.g. a stray force-collect) must not duplicate
    svc._promote_writing_essays(s["id"])
    assert len(fake_db.rows("writing_essays")) == 2


def test_promote_writing_essays_snapshots_reviewed_task1_facts(fake_db, svc):
    """Codex P2 (2026-07-12): mock Task 1 essays have no writing_assignments
    row, so the grading-time fallback (reviewed_prompt_facts_for_essay) can
    never find facts for them — the submit-time snapshot must happen here,
    mirroring routers/writing_student.py's prompt_image_analysis_reviewed gate.
    A REVIEWED extraction is copied onto the essay; an unreviewed one is not."""
    exam = _seed_exam(fake_db, speaking=False)
    prompt1, prompt2 = str(uuid4()), str(uuid4())
    exam["writing_task1_prompt_id"] = prompt1
    exam["writing_task2_prompt_id"] = prompt2
    fake_db.seed("writing_prompts", {
        "id": prompt1, "task_type": "task1_academic",
        "prompt_text": "Describe the chart.", "title": "T1",
        "prompt_image_url": "https://img/x.png",
        "prompt_image_analysis": {"facts": ["bar A peaks in 2020"]},
        "prompt_image_analysis_reviewed": True,
    })
    fake_db.seed("writing_prompts", {
        "id": prompt2, "task_type": "task2",
        "prompt_text": "Describe the other chart.", "title": "T2",
        "prompt_image_url": "https://img/y.png",
        "prompt_image_analysis": {"facts": ["should not appear"]},
        "prompt_image_analysis_reviewed": False,   # unreviewed — must NOT be copied
    })
    u = uuid4()
    student_id = str(uuid4())
    fake_db.seed("students", {"id": student_id, "user_id": str(u)})
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _run_lrw(svc, fake_db, exam, s["id"], u)

    sitting = svc.get_sitting(s["id"])
    essays = fake_db.rows("writing_essays")
    t1 = next(e for e in essays if e["id"] == sitting["essay_task1_id"])
    t2 = next(e for e in essays if e["id"] == sitting["essay_task2_id"])
    assert t1["prompt_image_analysis"] == {"facts": ["bar A peaks in 2020"]}
    assert t2.get("prompt_image_analysis") is None


def test_promote_writing_essays_skips_empty_task(fake_db, svc):
    """An empty essay text must not create a writing_essays row for that task."""
    exam = _seed_exam(fake_db, speaking=False)
    prompt1 = str(uuid4())
    exam["writing_task1_prompt_id"] = prompt1
    exam["writing_task2_prompt_id"] = None
    fake_db.seed("writing_prompts", {"id": prompt1, "task_type": "task1_academic",
                                     "prompt_text": "Describe the chart.", "title": "T1"})
    u = uuid4()
    fake_db.seed("students", {"id": str(uuid4()), "user_id": str(u)})
    s = svc.create_sitting(u, "MOCK-TEST-A")
    admin = str(uuid4())
    for section in svc._configured_sections(exam):
        _advance_and_sweep(svc, exam["id"], admin)
        _expire_section(fake_db, exam["id"], section)
        if section == "writing":
            svc.submit_section(s["id"], u, "writing", "", "")   # both blank
        else:
            _attach_domain_submitted(svc, fake_db, exam, s["id"], u, section)
            svc.submit_section(s["id"], u, section)

    assert fake_db.rows("writing_essays") == []
    sitting = svc.get_sitting(s["id"])
    assert sitting.get("essay_task1_id") is None
    assert sitting.get("essay_task2_id") is None


# ── auto-grade helper + word-count gate (2026-07-14) ─────────────────

def test_writing_meets_min_words_thresholds(svc):
    """Task 1 needs ≥150 words, Task 2 needs ≥250; missing count fails."""
    assert svc.writing_meets_min_words({"task_type": "task1_academic", "word_count": 150})
    assert not svc.writing_meets_min_words({"task_type": "task1_general", "word_count": 149})
    assert svc.writing_meets_min_words({"task_type": "task2", "word_count": 250})
    assert not svc.writing_meets_min_words({"task_type": "task2", "word_count": 249})
    assert not svc.writing_meets_min_words({"task_type": "task2", "word_count": None})


def _seed_essay(fake_db, eid, task_type, word_count, status="pending", sitting_id="sit-x"):
    fake_db.seed("writing_essays", {
        "id": eid, "task_type": task_type, "word_count": word_count,
        "status": status, "sitting_id": sitting_id,
    })


@pytest.fixture
def grading_scheduler(fake_db, monkeypatch):
    """Observe scheduling while retaining real job inserts in the shared fake."""
    from services import essay_service
    scheduler = Mock(wraps=essay_service.schedule_grading_job)
    monkeypatch.setattr(essay_service, "schedule_grading_job", scheduler)
    return scheduler


def test_claim_pending_for_grading_rejects_skipped(fake_db, svc, grading_scheduler):
    from services import essay_service
    _seed_essay(fake_db, "e1", "task2", 40)
    svc.skip_mock_writing_grading("e1", admin_id="admin-1")
    before = copy.deepcopy(fake_db.rows("writing_essays")[0])

    out = essay_service.claim_pending_for_grading(
        "e1", grading_tier="standard", analysis_level=3,
    )

    assert out is None
    assert fake_db.rows("writing_essays")[0] == before
    grading_scheduler.assert_not_called()
    assert fake_db.rows("writing_jobs") == []


@pytest.mark.parametrize("status", ["pending", "grading"])
def test_claim_pending_for_grading_status_guard(fake_db, grading_scheduler, status):
    from services import essay_service
    _seed_essay(fake_db, "e1", "task2", 300, status=status)
    fake_db.rows("writing_essays")[0]["grading_skipped_at"] = None

    out = essay_service.claim_pending_for_grading(
        "e1", grading_tier="instructor", analysis_level=4,
    )

    if status == "pending":
        grading_scheduler.assert_called_once_with(
            essay_id="e1", grading_tier="instructor", analysis_level=4,
            selected_model="gemini-2.5-pro",
        )
        assert len(fake_db.rows("writing_jobs")) == 1
        assert out["job_id"] == fake_db.rows("writing_jobs")[0]["id"]
        assert fake_db.rows("writing_essays")[0]["grading_tier"] == "instructor"
    else:
        assert out is None
        grading_scheduler.assert_not_called()
        assert fake_db.rows("writing_jobs") == []
    assert fake_db.rows("writing_essays")[0]["status"] == "grading"
    assert fake_db.rows("writing_essays")[0]["grading_skipped_at"] is None


def test_claim_pending_for_grading_concurrent_claims(fake_db, grading_scheduler):
    from services import essay_service
    _seed_essay(fake_db, "e1", "task2", 300)
    barrier = threading.Barrier(2)

    def claim():
        # Both callers see independent pending snapshots before either UPDATE.
        with fake_db.lock:
            essay = copy.deepcopy(fake_db.table("writing_essays").select("*")
                                  .eq("id", "e1").execute().data[0])
        barrier.wait(timeout=5)
        out = essay_service.claim_pending_for_grading(
            essay["id"], grading_tier="standard", analysis_level=3,
        )
        assert essay["status"] == "pending"
        return out

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: claim(), range(2)))

    assert sum(result is not None for result in results) == 1
    grading_scheduler.assert_called_once()
    assert len(fake_db.rows("writing_jobs")) == 1
    assert fake_db.rows("writing_essays")[0]["status"] == "grading"


@pytest.mark.parametrize("skipped", [True, False])
def test_start_grading_skipped_claim_guard(
    fake_db, svc, grading_scheduler, monkeypatch, skipped,
):
    from fastapi import BackgroundTasks
    from fastapi.testclient import TestClient
    from main import app
    from routers import admin_writing
    from services import essay_service

    _seed_essay(fake_db, "e1", "task2", 40)
    if skipped:
        svc.skip_mock_writing_grading("e1", admin_id="admin-1")
    before = copy.deepcopy(fake_db.rows("writing_essays")[0])
    monkeypatch.setattr(admin_writing, "supabase_admin", fake_db)
    monkeypatch.setattr(admin_writing, "require_admin", AsyncMock(return_value={"id": "admin-1"}))
    monkeypatch.setattr(admin_writing, "observe_writing_batch", AsyncMock())
    add_task = Mock()
    monkeypatch.setattr(BackgroundTasks, "add_task", add_task)

    response = TestClient(app).post(
        "/admin/writing/essays/e1/start-grading", json={},
        headers={"Authorization": "Bearer fake.admin.jwt"},
    )

    if skipped:
        assert response.status_code == 409, response.text
        assert response.json()["detail"] == (
            "Essay đang ở trạng thái 'pending' — chỉ chấm được essay 'pending'."
        )
        assert fake_db.rows("writing_essays")[0] == before
        grading_scheduler.assert_not_called()
        add_task.assert_not_called()
        assert fake_db.rows("writing_jobs") == []
    else:
        assert response.status_code == 202, response.text
        grading_scheduler.assert_called_once()
        assert len(fake_db.rows("writing_jobs")) == 1
        add_task.assert_called_once_with(
            essay_service._bg_grade_essay, "e1", response.json()["job_id"],
        )
        assert fake_db.rows("writing_essays")[0]["status"] == "grading"


@pytest.mark.parametrize("word_count", [40, 300])
@pytest.mark.parametrize("options", [{}, {"analysis_level": 5, "selected_model": "gemini-2.5-flash"}])
def test_claim_mock_writing_grading_rejects_skipped(
    fake_db, svc, grading_scheduler, word_count, options,
):
    _seed_essay(fake_db, "e1", "task2", word_count)
    # Also exercise a stamped row that passes the word gate: rejection must
    # come from the atomic claim, rather than only the existing short-word gate.
    fake_db.rows("writing_essays")[0].update({
        "grading_skipped_at": "2026-10-31T00:00:00Z",
        "grading_skipped_by": "admin-1",
    })
    before = copy.deepcopy(fake_db.rows("writing_essays")[0])

    out = svc.claim_mock_writing_grading(["e1"], **options)

    assert out["queued"] == []
    assert set(out) == {"queued", "short", "skipped", "failed"}
    assert out["short"] + out["skipped"] == ["e1"]
    assert fake_db.rows("writing_essays")[0] == before
    grading_scheduler.assert_not_called()
    assert fake_db.rows("writing_jobs") == []


def test_claim_mock_writing_grading_gates_short_and_claims_long(fake_db, svc, monkeypatch):
    """Only pending essays MEETING the word minimum are claimed; too-short ones
    are reported in `short` (held for admin), non-pending ones in `skipped`."""
    from services import essay_service
    _seed_essay(fake_db, "e1", "task1_academic", 200)              # long → queued
    _seed_essay(fake_db, "e2", "task2", 100)                       # short → short
    _seed_essay(fake_db, "e3", "task2", 300, status="graded")      # not pending → skipped
    calls = []

    def fake_claim(essay_id, **kw):
        calls.append((essay_id, kw))
        return {"job_id": "j-" + essay_id, "eta_seconds": 1}

    monkeypatch.setattr(essay_service, "claim_pending_for_grading", fake_claim)
    monkeypatch.setattr(essay_service, "default_grading_model", lambda level: "model-L%d" % level)

    out = svc.claim_mock_writing_grading(["e1", "e2", None, "e3"])
    assert out["queued"] == [("e1", "j-e1")]
    assert out["short"] == ["e2"]
    assert out["skipped"] == ["e3"]
    assert [c[0] for c in calls] == ["e1"]                         # only the long, pending one
    assert calls[0][1]["grading_tier"] == "standard"
    assert calls[0][1]["analysis_level"] == 3
    assert calls[0][1]["selected_model"] == "model-L3"


def test_claim_mock_writing_grading_threads_level_and_model(fake_db, svc, monkeypatch):
    """Codex P2: a caller-supplied analysis_level + selected_model reach the
    grading job (bulk-grade's depth/model choice isn't silently dropped)."""
    from services import essay_service
    _seed_essay(fake_db, "e1", "task1_academic", 200)
    calls = []
    monkeypatch.setattr(essay_service, "claim_pending_for_grading",
                        lambda eid, **kw: (calls.append(kw) or {"job_id": "j", "eta_seconds": 1}))
    monkeypatch.setattr(essay_service, "default_grading_model", lambda level: "should-not-be-used")

    svc.claim_mock_writing_grading(["e1"], analysis_level=5, selected_model="gemini-2.5-flash")
    assert calls[0]["analysis_level"] == 5
    assert calls[0]["selected_model"] == "gemini-2.5-flash"   # explicit model wins over default


def test_claim_mock_writing_grading_swallows_claim_error(fake_db, svc, monkeypatch):
    """A claim error is logged, never raised — auto-grade must not fail submit."""
    from services import essay_service
    _seed_essay(fake_db, "e1", "task2", 300)

    def boom(essay_id, **kw):
        raise RuntimeError("db down")

    monkeypatch.setattr(essay_service, "claim_pending_for_grading", boom)
    monkeypatch.setattr(essay_service, "default_grading_model", lambda level: "m")
    out = svc.claim_mock_writing_grading(["e1"])
    assert out == {"queued": [], "short": [], "skipped": [], "failed": ["e1"]}       # no raise


def test_skip_mock_writing_grading_marks_skipped(fake_db, svc):
    """Admin skips a too-short mock essay → grading_skipped_at stamped."""
    _seed_essay(fake_db, "e1", "task1_academic", 40, sitting_id="sit-1")
    out = svc.skip_mock_writing_grading("e1", admin_id="admin-1")
    assert out["grading_skipped"] is True
    row = next(r for r in fake_db.rows("writing_essays") if r["id"] == "e1")
    assert row["grading_skipped_at"]
    assert row["grading_skipped_by"] == "admin-1"


def test_skip_mock_writing_grading_rejects_non_mock_essay(fake_db, svc):
    """A normal self-submit essay (no sitting_id) can't be skipped via this path."""
    _seed_essay(fake_db, "e1", "task2", 40, sitting_id=None)
    with pytest.raises(svc.SittingConflictError):
        svc.skip_mock_writing_grading("e1", admin_id="admin-1")


def test_skip_mock_writing_grading_rejects_reviewed_essay(fake_db, svc):
    """A reviewed/delivered essay has a real grade — can't be overwritten by skip."""
    _seed_essay(fake_db, "e1", "task2", 300, status="reviewed", sitting_id="sit-1")
    with pytest.raises(svc.SittingConflictError):
        svc.skip_mock_writing_grading("e1", admin_id="admin-1")


def test_skip_mock_writing_grading_rejects_long_pending_essay(fake_db, svc):
    """Codex P2: a normal-length (≥ minimum) essay must be graded, not skipped —
    else it could be published with no feedback."""
    _seed_essay(fake_db, "e1", "task2", 300, status="pending", sitting_id="sit-1")
    with pytest.raises(svc.SittingConflictError):
        svc.skip_mock_writing_grading("e1", admin_id="admin-1")


def test_skip_mock_writing_grading_rejects_in_flight_essay(fake_db, svc):
    """Codex P2: an in-flight (grading) or graded essay isn't skippable — only a
    still-pending, too-short one is."""
    _seed_essay(fake_db, "e1", "task1_academic", 40, status="grading", sitting_id="sit-1")
    with pytest.raises(svc.SittingConflictError):
        svc.skip_mock_writing_grading("e1", admin_id="admin-1")


# ── band flow-back: reviewed essays → mock review Writing band ────────

def test_sync_writing_band_computes_weighted_and_stores(fake_db, svc, wf):
    """Both task essays graded → Writing band = ielts_round((T1 + 2·T2)/3) is
    merged into the sitting's review ai_draft (existing draft keys preserved)."""
    fake_db.seed("writing_essays", {"id": "e1", "sitting_id": "sit-1", "task_type": "task1_academic"})
    fake_db.seed("writing_essays", {"id": "e2", "sitting_id": "sit-1", "task_type": "task2"})
    fake_db.seed("mock_exam_sittings", {"id": "sit-1", "essay_task1_id": "e1", "essay_task2_id": "e2"})
    fake_db.seed("writing_feedback_current", {"essay_id": "e1", "overall_band_score": 6.0})
    fake_db.seed("writing_feedback_current", {"essay_id": "e2", "overall_band_score": 7.0})
    fake_db.seed("mock_exam_reviews", {"id": "rv-1", "sitting_id": "sit-1",
                                       "ai_draft": {"listening": {"band": 6.5}}})

    wf.sync_writing_band_for_essay("e1")

    rv = next(r for r in fake_db.rows("mock_exam_reviews") if r["id"] == "rv-1")
    assert rv["ai_draft"]["writing"]["band"] == 6.5     # (6 + 2·7)/3 = 6.667 → 6.5
    assert rv["ai_draft"]["writing"]["task1_band"] == 6.0
    assert rv["ai_draft"]["writing"]["task2_band"] == 7.0
    assert rv["ai_draft"]["listening"] == {"band": 6.5}  # existing draft untouched


def test_sync_writing_band_noop_for_non_mock_essay(fake_db, svc, wf):
    """A normal self-submit essay (no sitting_id) is a no-op — no review touched."""
    fake_db.seed("writing_essays", {"id": "e9", "sitting_id": None, "task_type": "task2"})
    wf.sync_writing_band_for_essay("e9")
    assert fake_db.rows("mock_exam_reviews") == []


def test_sync_writing_band_noop_when_a_task_ungraded(fake_db, svc, wf):
    """One task without a band (ungraded/skipped) → no suggestion yet (examiner
    sets Writing manually)."""
    fake_db.seed("writing_essays", {"id": "e1", "sitting_id": "sit-1", "task_type": "task1_academic"})
    fake_db.seed("mock_exam_sittings", {"id": "sit-1", "essay_task1_id": "e1", "essay_task2_id": "e2"})
    fake_db.seed("writing_feedback_current", {"essay_id": "e1", "overall_band_score": 6.0})
    fake_db.seed("mock_exam_reviews", {"id": "rv-1", "sitting_id": "sit-1", "ai_draft": {}})
    wf.sync_writing_band_for_essay("e1")
    rv = next(r for r in fake_db.rows("mock_exam_reviews") if r["id"] == "rv-1")
    assert "writing" not in (rv.get("ai_draft") or {})


# ── student home: my-sittings (resume targets + released results) ────

def test_list_my_sittings_flags_released_with_overall(fake_db, svc):
    u = str(uuid4())
    fake_db.seed("mock_exams", {"id": "ex-1", "code": "MOCK-1", "title": "Mid-term"})
    fake_db.seed("mock_exam_sittings", {"id": "s1", "user_id": u, "mock_exam_id": "ex-1",
                                        "status": "released", "created_at": "2026-07-15T00:00:00Z"})
    fake_db.seed("mock_exam_sittings", {"id": "s2", "user_id": u, "mock_exam_id": "ex-1",
                                        "status": "all_submitted", "created_at": "2026-07-14T00:00:00Z"})
    fake_db.seed("mock_exam_sittings", {"id": "s3", "user_id": u, "mock_exam_id": "ex-1",
                                        "status": "void", "created_at": "2026-07-13T00:00:00Z"})
    fake_db.seed("mock_exam_reviews", {"id": "rv1", "sitting_id": "s1",
                                       "final_bands": {"overall": 6.5, "writing": 6.0},
                                       "released_at": "2026-07-15T01:00:00Z"})

    out = svc.list_my_sittings(u)
    assert {s["sitting_id"] for s in out} == {"s1", "s2"}     # void excluded
    r = next(s for s in out if s["sitting_id"] == "s1")
    assert r["released"] is True and r["overall"] == 6.5
    assert r["code"] == "MOCK-1" and r["released_at"]
    p = next(s for s in out if s["sitting_id"] == "s2")
    assert p["released"] is False and p["overall"] is None    # unreleased → no band leak


def test_list_my_sittings_reports_overall_readiness(fake_db, svc):
    # G02-T05 (FR-02-004): the Home tile draws an Overall only once enough of the
    # four skills carry a band; the stored overall itself is left untouched.
    u = str(uuid4())
    fake_db.seed("mock_exams", {"id": "ex-1", "code": "MOCK-1", "title": "Mid-term"})
    fake_db.seed("mock_exam_sittings", {"id": "s1", "user_id": u, "mock_exam_id": "ex-1",
                                        "status": "released", "created_at": "2026-07-15T00:00:00Z"})
    fake_db.seed("mock_exam_sittings", {"id": "s2", "user_id": u, "mock_exam_id": "ex-1",
                                        "status": "released", "created_at": "2026-07-14T00:00:00Z"})
    fake_db.seed("mock_exam_sittings", {"id": "s3", "user_id": u, "mock_exam_id": "ex-1",
                                        "status": "all_submitted", "created_at": "2026-07-13T00:00:00Z"})
    fake_db.seed("mock_exam_reviews", {"id": "rv1", "sitting_id": "s1",
                                       "final_bands": {"writing": 9.0, "overall": 9.0}})
    fake_db.seed("mock_exam_reviews", {"id": "rv2", "sitting_id": "s2", "final_bands": {
        "listening": 6.0, "reading": 7.0, "writing": 6.0, "speaking": 6.5, "overall": 6.5}})

    out = {s["sitting_id"]: s for s in svc.list_my_sittings(u)}
    assert (out["s1"]["banded_skill_count"], out["s1"]["overall_min_skills"]) == (1, 4)
    assert out["s1"]["overall"] == 9.0  # stored value unchanged; the UI decides
    assert (out["s2"]["banded_skill_count"], out["s2"]["overall_min_skills"]) == (4, 4)
    assert out["s3"]["banded_skill_count"] == 0  # unreleased → nothing counted


@pytest.mark.parametrize("configured, expected", [(4, 4), (3, 3), (0, 1), (9, 4)])
def test_overall_readiness_threshold_is_clamped(svc, monkeypatch, configured, expected):
    from config import settings
    monkeypatch.setattr(settings, "MOCK_OVERALL_MIN_SKILLS", configured)
    got = svc.overall_readiness({"listening": 5.0, "reading": None, "overall": 5.0})
    assert got == {"overall_min_skills": expected, "banded_skill_count": 1}


def test_list_my_sittings_empty(fake_db, svc):
    assert svc.list_my_sittings(str(uuid4())) == []


# ── backfill promote (pre-#720 cohort: text captured, essays never created) ──

def _seed_unpromoted_sitting(fake_db, exam, *, status="all_submitted",
                             t1="task one essay text", t2="task two essay text",
                             essay1=None, essay2=None):
    u = uuid4()
    fake_db.seed("students", {"id": str(uuid4()), "user_id": str(u)})
    sid = str(uuid4())
    fake_db.seed("mock_exam_sittings", {
        "id": sid, "mock_exam_id": exam["id"], "user_id": str(u), "status": status,
        "essay_task1_id": essay1, "essay_task2_id": essay2,
        "writing_submission": {"task1": {"text": t1, "word_count": len(t1.split())},
                               "task2": {"text": t2, "word_count": len(t2.split())}},
    })
    return sid


def _seed_writing_exam(fake_db):
    exam = _seed_exam(fake_db, speaking=False)
    p1, p2 = str(uuid4()), str(uuid4())
    exam["writing_task1_prompt_id"] = p1
    exam["writing_task2_prompt_id"] = p2
    fake_db.seed("writing_prompts", {"id": p1, "task_type": "task1_academic", "prompt_text": "x", "title": "T1"})
    fake_db.seed("writing_prompts", {"id": p2, "task_type": "task2", "prompt_text": "y", "title": "T2"})
    return exam


def test_backfill_promote_writing_creates_missing_essays(fake_db, svc):
    """A sitting whose Writing was collected but never promoted gets its 2 essays
    created + stamped on the sitting; idempotent re-run reports 'already'."""
    exam = _seed_writing_exam(fake_db)
    sid = _seed_unpromoted_sitting(fake_db, exam)

    out = svc.backfill_promote_writing(exam["id"])
    assert out["promoted"] == [sid]
    assert out["already"] == [] and out["no_writing"] == [] and out["failed"] == []
    sitting = svc.get_sitting(sid)
    assert sitting["essay_task1_id"] and sitting["essay_task2_id"]
    assert len(fake_db.rows("writing_essays")) == 2

    out2 = svc.backfill_promote_writing(exam["id"])   # idempotent
    assert out2["already"] == [sid] and out2["promoted"] == []
    assert len(fake_db.rows("writing_essays")) == 2


def test_backfill_promote_writing_backfills_partial_sitting(fake_db, svc):
    """Codex P2: a sitting with only Task 1 already promoted still gets Task 2
    backfilled (per-task completeness) — NOT skipped as 'already'."""
    exam = _seed_writing_exam(fake_db)
    sid = _seed_unpromoted_sitting(fake_db, exam, essay1="pre-existing-e1", essay2=None)

    out = svc.backfill_promote_writing(exam["id"])
    assert out["promoted"] == [sid] and out["already"] == []
    sitting = svc.get_sitting(sid)
    assert sitting["essay_task1_id"] == "pre-existing-e1"   # untouched
    assert sitting["essay_task2_id"]                        # Task 2 created now
    assert len(fake_db.rows("writing_essays")) == 1         # only the missing task


def test_backfill_promote_writing_classifies_and_excludes_void(fake_db, svc):
    """both tasks promoted → 'already'; empty writing → 'no_writing'; void sitting
    is excluded from the sweep entirely."""
    exam = _seed_writing_exam(fake_db)
    done = _seed_unpromoted_sitting(fake_db, exam, essay1="e-x", essay2="e-y")  # fully done
    empty = _seed_unpromoted_sitting(fake_db, exam, t1="", t2="   ")           # no real text
    voided = _seed_unpromoted_sitting(fake_db, exam, status="void")

    out = svc.backfill_promote_writing(exam["id"])
    assert out["already"] == [done]
    assert out["no_writing"] == [empty]
    assert out["total"] == 2                                          # void excluded
    for bucket in ("already", "promoted", "no_writing", "failed"):
        assert voided not in out[bucket]


def _seed_mock_writing(fake_db, svc):
    """A 4-skill-less (LRW) exam with both Writing prompts + a student, driven
    to all_submitted so 2 pending essays are promoted. Returns (exam, u, s)."""
    exam = _seed_exam(fake_db, speaking=False)
    p1, p2 = str(uuid4()), str(uuid4())
    exam["writing_task1_prompt_id"] = p1
    exam["writing_task2_prompt_id"] = p2
    fake_db.seed("writing_prompts", {"id": p1, "task_type": "task1_academic",
                                     "prompt_text": "x", "title": "T1"})
    fake_db.seed("writing_prompts", {"id": p2, "task_type": "task2",
                                     "prompt_text": "y", "title": "T2"})
    u = uuid4()
    fake_db.seed("students", {"id": str(uuid4()), "user_id": str(u)})
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _run_lrw(svc, fake_db, exam, s["id"], u)   # promotes 2 pending essays
    return exam, u, s


def _set_essay_status(fake_db, essay_id, status):
    for row in fake_db.rows("writing_essays"):
        if row["id"] == essay_id:
            row["status"] = status


def test_release_delivers_reviewed_writing_essays(fake_db, svc, wf):
    """P2 (2026-07-12): CÔNG BỐ is the one action that unlocks everything —
    release also flips the sitting's REVIEWED writing essays to 'delivered'
    (so the student can open writing-result.html, which gates on 'delivered').
    Both essays must be reviewed before release is allowed (2026-07-14 block)."""
    exam, u, s = _seed_mock_writing(fake_db, svc)
    sitting = svc.get_sitting(s["id"])
    e1, e2 = sitting["essay_task1_id"], sitting["essay_task2_id"]
    _set_essay_status(fake_db, e1, "reviewed")   # admin approved both
    _set_essay_status(fake_db, e2, "reviewed")

    review = wf.get_review_for_sitting(s["id"])
    admin = uuid4()
    wf.claim(review["id"], admin)
    wf.save_final_bands(review["id"], admin,
                        {"listening": 6.0, "reading": 6.0, "writing": 6.0})
    wf.release_results(review["id"], admin)

    by_id = {r["id"]: r for r in fake_db.rows("writing_essays")}
    for e in (e1, e2):
        assert by_id[e]["status"] == "delivered"
        assert by_id[e].get("delivered_at")
        # delivery_method must be a value allowed by the writing_essays CHECK
        # (migration 033) — else Postgres rejects the update in prod and the
        # essay silently stays 'reviewed'.
        assert by_id[e]["delivery_method"] == "web_view"


def test_release_blocked_when_a_writing_essay_not_reviewed(fake_db, svc, wf):
    """2026-07-14 hard block: publishing while any promoted Writing essay is
    still pending/grading/graded would give the student a Writing band with NO
    deliverable feedback — so release raises ConflictError and NOTHING is
    published (seal intact, the reviewed essay is NOT prematurely delivered)."""
    exam, u, s = _seed_mock_writing(fake_db, svc)
    sitting = svc.get_sitting(s["id"])
    e1, e2 = sitting["essay_task1_id"], sitting["essay_task2_id"]
    _set_essay_status(fake_db, e1, "reviewed")   # admin approved Task 1…
    _set_essay_status(fake_db, e2, "graded")     # …but Task 2 only AI-graded

    review = wf.get_review_for_sitting(s["id"])
    admin = uuid4()
    wf.claim(review["id"], admin)
    wf.save_final_bands(review["id"], admin,
                        {"listening": 6.0, "reading": 6.0, "writing": 6.0})
    with pytest.raises(wf.ConflictError):
        wf.release_results(review["id"], admin)

    # Atomic: the block fires BEFORE any state changes.
    assert svc.get_sitting(s["id"])["status"] != "released"
    assert svc.is_sealed(s["id"]) is True
    by_id = {r["id"]: r for r in fake_db.rows("writing_essays")}
    assert by_id[e1]["status"] == "reviewed"   # not delivered — release didn't run
    assert by_id[e2]["status"] == "graded"


def test_release_blocked_when_writing_essay_still_pending(fake_db, svc, wf):
    """A never-graded (pending) essay also blocks release."""
    exam, u, s = _seed_mock_writing(fake_db, svc)   # both essays start 'pending'
    review = wf.get_review_for_sitting(s["id"])
    admin = uuid4()
    wf.claim(review["id"], admin)
    wf.save_final_bands(review["id"], admin,
                        {"listening": 6.0, "reading": 6.0, "writing": 6.0})
    with pytest.raises(wf.ConflictError):
        wf.release_results(review["id"], admin)
    assert svc.is_sealed(s["id"]) is True


def test_release_allowed_when_writing_task_unanswered(fake_db, svc, wf):
    """An EMPTY (unanswered) Writing task promotes no essay, so it has nothing to
    deliver and must NOT block release — otherwise a blank Writing answer would
    permanently wedge publishing."""
    exam = _seed_exam(fake_db, speaking=False)
    p1, p2 = str(uuid4()), str(uuid4())
    exam["writing_task1_prompt_id"] = p1
    exam["writing_task2_prompt_id"] = p2
    fake_db.seed("writing_prompts", {"id": p1, "task_type": "task1_academic",
                                     "prompt_text": "x", "title": "T1"})
    fake_db.seed("writing_prompts", {"id": p2, "task_type": "task2",
                                     "prompt_text": "y", "title": "T2"})
    u = uuid4()
    fake_db.seed("students", {"id": str(uuid4()), "user_id": str(u)})
    s = svc.create_sitting(u, "MOCK-TEST-A")
    # Drive LRW but submit EMPTY writing → no essays promoted.
    admin = str(uuid4())
    for section in svc._configured_sections(exam):
        _advance_and_sweep(svc, exam["id"], admin)
        _expire_section(fake_db, exam["id"], section)
        if section == "writing":
            svc.submit_section(s["id"], u, "writing", "", "")
        else:
            _attach_domain_submitted(svc, fake_db, exam, s["id"], u, section)
            svc.submit_section(s["id"], u, section)

    sitting = svc.get_sitting(s["id"])
    assert sitting.get("essay_task1_id") is None
    assert sitting.get("essay_task2_id") is None
    review = wf.get_review_for_sitting(s["id"])
    rid_admin = uuid4()
    wf.claim(review["id"], rid_admin)
    wf.save_final_bands(review["id"], rid_admin,
                        {"listening": 6.0, "reading": 6.0, "writing": 6.0})
    released = wf.release_results(review["id"], rid_admin)   # must NOT raise
    assert released["status"] == "released"


def test_release_allowed_for_needs_retest_sitting_with_ungraded_writing(fake_db, svc, wf):
    """Codex P2: a sitting flagged needs_retest has its Writing intentionally
    left ungraded (bulk-grade skips needs_retest sittings), so the Writing gate
    must NOT block publishing the retest decision even though the essays are
    still pending."""
    exam, u, s = _seed_mock_writing(fake_db, svc)   # 2 pending essays
    for row in fake_db.rows("mock_exam_sittings"):
        if row["id"] == s["id"]:
            row["needs_retest"] = True              # pre-grading retake toggle
    review = wf.get_review_for_sitting(s["id"])
    admin = uuid4()
    wf.claim(review["id"], admin)
    wf.save_final_bands(review["id"], admin,
                        {"listening": 6.0, "reading": 6.0, "writing": 6.0})
    released = wf.release_results(review["id"], admin)   # must NOT raise
    assert released["status"] == "released"


def test_writing_gate_runs_regardless_of_prefetched_review_status(fake_db, svc, wf):
    """Codex P2 (race): the Writing gate must not be skipped just because the
    review isn't 'reviewed' at pre-read time. _writing_pending_tasks itself is
    unconditional on review status — a sitting with a pending essay reports it
    whether or not final bands are saved yet (closes the claimed→reviewed race
    window before the atomic release UPDATE)."""
    exam, u, s = _seed_mock_writing(fake_db, svc)   # 2 pending essays, review still 'queued'
    review = wf.get_review_for_sitting(s["id"])
    assert review["status"] == "queued"             # NOT reviewed
    assert wf._writing_pending_tasks(s["id"]) == ["Task 1", "Task 2"]


def test_release_allowed_when_short_essay_is_skipped(fake_db, svc, wf):
    """A too-short essay the admin SKIPPED (grading_skipped_at set) counts as
    resolved — it never reaches 'reviewed' but must not block release."""
    exam, u, s = _seed_mock_writing(fake_db, svc)   # 2 pending essays
    sitting = svc.get_sitting(s["id"])
    e1, e2 = sitting["essay_task1_id"], sitting["essay_task2_id"]
    _set_essay_status(fake_db, e1, "reviewed")      # Task 1 graded + approved
    for row in fake_db.rows("writing_essays"):      # Task 2 too short → skipped
        if row["id"] == e2:
            row["grading_skipped_at"] = "2026-07-14T00:00:00Z"
    assert wf._writing_pending_tasks(s["id"]) == []   # neither blocks
    review = wf.get_review_for_sitting(s["id"])
    admin = uuid4()
    wf.claim(review["id"], admin)
    wf.save_final_bands(review["id"], admin,
                        {"listening": 6.0, "reading": 6.0, "writing": 6.0})
    released = wf.release_results(review["id"], admin)   # must NOT raise
    assert released["status"] == "released"


# D3 (2026-07-25) — assign() now REQUIRES a closing bound: without one the
# reaper never collects a student who doesn't start, so the sitting sticks in
# `registered` forever and (after C3) locks them out of every other exam. These
# tests pre-date that rule and were written against the open-ended contract, so
# they carry a real window now. The rule itself is pinned separately by
# test_retake_assign_requires_a_closing_bound.
# Relative on purpose: a fixed date turned these tests red the day it passed.
_WINDOW = {"open_from": None,
           "open_until": (datetime.now(timezone.utc) + timedelta(days=30)).isoformat()}


def test_retake_assign_scopes_skills_and_is_idempotent(fake_db):
    """PR A (retake): assign() creates one row per (exam, user) with skills
    scoped to v1 L/R/W (drops unknown/speaking), shares one group_id, and is
    idempotent per user — re-assigning updates the row, no duplicate."""
    from services import mock_exam_assignment_service as a
    exam_id, admin = str(uuid4()), str(uuid4())
    u1, u2 = str(uuid4()), str(uuid4())

    res = a.assign(exam_id, [
        {"user_id": u1, "skills": ["writing", "speaking", "bogus"], **_WINDOW},   # speaking/bogus dropped
        {"user_id": u2, "skills": ["listening", "reading"], **_WINDOW},
        {"user_id": str(uuid4()), "skills": [], **_WINDOW},             # no valid skill → skipped
    ], created_by=admin, source_exam_id="src-1")

    assert set(res["assigned"]) == {u1, u2}
    assert len(res["skipped"]) == 1
    rows = fake_db.rows("mock_exam_assignments")
    assert len(rows) == 2
    by_uid = {r["user_id"]: r for r in rows}
    assert by_uid[u1]["skills"] == ["writing"]          # speaking/bogus stripped
    assert by_uid[u2]["skills"] == ["listening", "reading"]
    assert by_uid[u1]["assignment_group_id"] == res["group_id"]
    assert by_uid[u1]["source_exam_id"] == "src-1"

    # re-assign u1 with a different skill set → UPDATE, not a duplicate row
    a.assign(exam_id, [{"user_id": u1, "skills": ["reading"], **_WINDOW}], created_by=admin)
    rows2 = fake_db.rows("mock_exam_assignments")
    assert len(rows2) == 2
    assert next(r for r in rows2 if r["user_id"] == u1)["skills"] == ["reading"]


def test_retake_assign_coalesces_duplicate_user(fake_db):
    """Codex P2 (2026-07-13): retest_summary is per-sitting, so a user with >1
    flagged sitting arrives twice in one request. assign() must coalesce (union
    skills, one row) — NOT let the second occurrence hit UNIQUE(exam,user)."""
    from services import mock_exam_assignment_service as a
    exam_id, admin, u = str(uuid4()), str(uuid4()), str(uuid4())
    res = a.assign(exam_id, [
        {"user_id": u, "skills": ["writing"], **_WINDOW},
        {"user_id": u, "skills": ["reading"], **_WINDOW},   # same user, second sitting
    ], created_by=admin)
    assert res["assigned"] == [u]                # one, not two
    rows = fake_db.rows("mock_exam_assignments")
    assert len(rows) == 1
    assert rows[0]["skills"] == ["writing", "reading"]   # union


def test_retake_assign_rejects_inverted_window(fake_db):
    """Codex P2 (2026-07-13): open_until earlier than open_from would lock the
    student out — reject it (400 at the router) instead of persisting."""
    from services import mock_exam_assignment_service as a
    with pytest.raises(a.InvalidWindowError):
        a.assign(str(uuid4()), [{
            "user_id": str(uuid4()), "skills": ["writing"],
            "open_from": "2026-07-20T10:00:00Z", "open_until": "2026-07-20T09:00:00Z",
        }], created_by=str(uuid4()))
    # a valid (from <= until) window is fine
    a.assign(str(uuid4()), [{
        "user_id": str(uuid4()), "skills": ["writing"],
        "open_from": "2026-07-20T09:00:00Z", "open_until": "2026-07-20T10:00:00Z",
    }], created_by=str(uuid4()))


# ── B4: collect is separate from advance ──────────────────────────────


def test_collection_flush_ack_is_canonical_per_sitting(fake_db, svc):
    exam = _seed_exam(fake_db)
    user_id = uuid4()
    sitting = svc.create_sitting(user_id, "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")
    svc.mark_section_collected(exam["id"], "listening")

    out = svc.acknowledge_collection_flush(
        sitting["id"], str(user_id), "listening",
    )

    assert out == {
        "section": "listening", "acknowledged": True, "settled": False,
    }
    persisted = svc.get_sitting(sitting["id"])
    assert persisted["collection_flush_acks"]["listening"]
    assert svc._pending_collection_flush_ids(exam["id"], "listening") == []


def test_collection_flush_ack_rejects_wrong_owner_or_open_section(fake_db, svc):
    exam = _seed_exam(fake_db)
    user_id = uuid4()
    sitting = svc.create_sitting(user_id, "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")

    with pytest.raises(PermissionError):
        svc.acknowledge_collection_flush(
            sitting["id"], str(uuid4()), "listening",
        )
    with pytest.raises(svc.SittingConflictError):
        svc.acknowledge_collection_flush(
            sitting["id"], str(user_id), "listening",
        )


def test_collection_flush_wait_releases_on_ack(svc, monkeypatch):
    snapshots = iter([["sitting-1"], []])
    sleeps = []
    monkeypatch.setattr(
        svc, "_pending_collection_flush_ids", lambda *_a: next(snapshots),
    )
    monkeypatch.setattr(svc.time, "sleep", lambda seconds: sleeps.append(seconds))

    assert svc.wait_for_collection_flush(
        "exam-1", "reading", grace_seconds=15, poll_seconds=0.25,
    ) == []
    assert sleeps == [0.25]


def test_collection_flush_wait_is_bounded_for_offline_tabs(svc, monkeypatch):
    times = iter([0.0, 0.0, 2.0])
    monkeypatch.setattr(svc.time, "monotonic", lambda: next(times))
    monkeypatch.setattr(svc.time, "sleep", lambda _seconds: None)
    monkeypatch.setattr(
        svc, "_pending_collection_flush_ids", lambda *_a: ["offline-sitting"],
    )

    assert svc.wait_for_collection_flush(
        "exam-1", "reading", grace_seconds=1, poll_seconds=0.25,
    ) == ["offline-sitting"]


def test_collection_sweep_waits_before_force_collect(svc, monkeypatch):
    events = []
    monkeypatch.setattr(
        svc, "wait_for_collection_flush",
        lambda exam_id, section: events.append(("wait", exam_id, section)),
    )
    monkeypatch.setattr(
        svc, "collect_section",
        lambda exam_id, admin_id, section: events.append(
            ("collect", exam_id, admin_id, section),
        ) or {"section": section, "collected": 1},
    )

    out = svc.collect_section_after_flush_grace("exam-1", "admin-1", "reading")

    assert out == {"section": "reading", "collected": 1}
    assert events == [
        ("wait", "exam-1", "reading"),
        ("collect", "exam-1", "admin-1", "reading"),
    ]


def test_collect_takes_papers_without_opening_the_next_section(fake_db, svc):
    """B4 — the whole point: papers in, class to the waiting room, and NO clock
    running until the admin decides to advance."""
    exam = _seed_exam(fake_db)
    u = uuid4()
    svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")            # → listening

    out = svc.collect_section(exam["id"], "admin-1")

    assert out == {"section": "listening", "collected": 1}
    after = svc.get_published_exam_by_id(exam["id"])
    assert after["active_section"] == "listening"          # did NOT advance
    assert after.get("reading_started_at") is None         # no clock started
    # the student's paper is in, so the runner's isOpenSection goes false and
    # they land in the waiting room
    sitting = [s for s in fake_db.rows("mock_exam_sittings")][0]
    assert sitting["listening_submitted_at"] is not None


def test_collect_then_advance_is_the_normal_two_step(fake_db, svc):
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")
    svc.collect_section(exam["id"], "admin-1")
    svc.advance_section(exam["id"], "admin-1")
    assert svc.get_published_exam_by_id(exam["id"])["active_section"] == "reading"


def test_advance_waits_for_the_coordinated_collection_sweep(fake_db, svc):
    """The accepted collect marker closes the paper immediately, but opening
    the next one is forbidden until the ACK-gated sweep publishes completion."""
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")
    assert svc.mark_section_collected(exam["id"], "listening") is True

    with pytest.raises(svc.SittingConflictError, match="đang chờ lưu"):
        svc.advance_section(exam["id"], "admin-1", "listening")
    assert svc.get_published_exam_by_id(exam["id"])["active_section"] == "listening"

    svc._force_collect_section(exam["id"], "listening", strict=True)
    assert svc.mark_collection_sweep_completed(exam["id"], "listening") is True
    svc.advance_section(exam["id"], "admin-1", "listening")
    assert svc.get_published_exam_by_id(exam["id"])["active_section"] == "reading"


def test_direct_advance_cannot_bypass_collect_and_flush_grace(fake_db, svc):
    """A live LRW paper must first enter the same ACK-gated collection flow.

    This pins the direct API/admin-button path: without a collected marker it
    cannot transition or manufacture a sweep after the next clock has started.
    """
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")

    with pytest.raises(svc.SittingConflictError, match="Phải thu"):
        svc.advance_section(exam["id"], "admin-1", "listening")

    after = svc.get_published_exam_by_id(exam["id"])
    assert after["active_section"] == "listening"
    assert after.get("collected_section") is None
    assert fake_db.rows("mock_exam_sittings")[0].get("listening_submitted_at") is None


def test_collect_rejects_a_stale_screen(fake_db, svc):
    """Codex #843 (correct): a monitor still showing Listening — because another
    invigilator advanced during the confirm dialog or inside the 5s poll —
    carried no section identity, so collect re-read the canonical active_section
    and swept READING, irreversibly submitting every Reading paper the moment it
    opened."""
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")     # → listening
    svc.collect_section(exam["id"], "admin-1")     # coordinated pause complete
    svc.advance_section(exam["id"], "admin-1")     # → reading (other invigilator)

    with pytest.raises(svc.SittingConflictError):
        svc.collect_section(exam["id"], "admin-2", from_section="listening")
    # the matching screen still works
    assert svc.collect_section(exam["id"], "admin-2", from_section="reading")["section"] == "reading"


def test_collect_is_idempotent(fake_db, svc):
    """Bấm lại sau khi đã thu đủ phải vô hại — nothing left to sweep."""
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")
    assert svc.collect_section(exam["id"], "admin-1")["collected"] == 1
    assert svc.collect_section(exam["id"], "admin-1")["collected"] == 0


def test_collect_counts_only_papers_actually_taken(fake_db, svc, monkeypatch):
    """Codex #843 (correct): _collect_section_for_sitting swallows every
    exception, but the counter incremented regardless — so /collect reported a
    paper as collected when the update had failed, and the next poll silently
    contradicted the success message."""
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")

    monkeypatch.setattr(svc, "_collect_section_for_sitting", lambda *a, **k: False)
    assert svc.collect_section(exam["id"], "admin-1")["collected"] == 0


def test_late_entrant_during_the_pause_stays_in_the_waiting_room(fake_db, svc):
    """Codex #843 (correct, P1): collecting only stamped the sittings that
    already EXISTED. `active_section` and `is_open` were untouched, so an
    eligible student who had not opened the exam yet could create a sitting
    during the pause — and their brand-new row has no submission stamp, so
    get_sitting_state() reports the still-active section and the runner hands
    them the paper the room already turned in, with the class clock running."""
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")            # → listening
    svc.collect_section(exam["id"], "admin-1")

    # the pause is now a CANONICAL fact on the exam row, not an emergent one
    assert svc.get_published_exam_by_id(exam["id"])["collected_section"] == "listening"

    late = svc.create_sitting(uuid4(), "MOCK-TEST-A")
    assert late["listening_submitted_at"] is not None, (
        "a sitting created during the pause must be born with the collected "
        "section already in — otherwise the runner opens it")


@pytest.mark.parametrize("join_at,missed", [("reading", ["listening"]),
                                            ("writing", ["listening", "reading"])])
def test_joining_after_a_section_is_over_still_reaches_the_review_queue(fake_db, svc, join_at, missed):
    """A learner who first opens the exam after Listening (or Reading) was
    collected does the rest, and the paper must still reach the reviewer. A
    missed section is never swept again, so it has to be stamped at the door."""
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    for section in ("listening", "reading", "writing"):
        svc.advance_section(exam["id"], "admin-1")        # → section
        if section == join_at:
            late = svc.create_sitting(uuid4(), "MOCK-TEST-A")
            assert [s for s in ("listening", "reading", "writing")
                    if late.get(f"{s}_submitted_at")] == missed
        svc.collect_section(exam["id"], "admin-1")
    svc.advance_section(exam["id"], "admin-1")            # → done

    assert svc.get_sitting(late["id"])["status"] == "all_submitted"
    assert [r for r in fake_db.tables["mock_exam_reviews"]
            if str(r["sitting_id"]) == str(late["id"])]


def test_advancing_ends_the_pause(fake_db, svc):
    """Otherwise every sitting created after the advance would still be born
    with the PREVIOUS section stamped submitted."""
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")
    svc.collect_section(exam["id"], "admin-1")
    svc.advance_section(exam["id"], "admin-1")            # → reading

    after = svc.get_published_exam_by_id(exam["id"])
    assert after["active_section"] == "reading"
    assert after["collected_section"] is None
    fresh = svc.create_sitting(uuid4(), "MOCK-TEST-A")
    assert fresh.get("reading_submitted_at") is None      # reading really is open


def test_collect_reports_a_lookup_failure_instead_of_zero_success(fake_db, svc, monkeypatch):
    """Codex #843 (correct, P1): returning 0 on a lookup failure made /collect
    answer successfully and the console say "Đã thu bài … 0 bài" while every
    student might still be working. Best-effort is right for the advance safety
    net, wrong for the explicit collect action."""
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")

    real_table = fake_db.table

    def boom(name):
        if name == "mock_exam_sittings":
            raise RuntimeError("db down")
        return real_table(name)

    # Save/restore the ONE attribute rather than monkeypatch.undo(): pytest
    # shares a single monkeypatch instance with the fake_db fixture, so undo()
    # would restore the real Supabase client and later calls would silently go
    # to the network (and "fail" in a way that made this assertion pass for the
    # wrong reason).
    fake_db.table = boom
    try:
        with pytest.raises(svc.MockExamError):
            svc.collect_section(exam["id"], "admin-1", from_section="listening")
        # the advance safety net stays best-effort — the class must still move on
        assert svc._force_collect_section(exam["id"], "listening") == 0
    finally:
        fake_db.table = real_table


def test_a_second_sweep_cannot_grade_the_same_paper_twice(fake_db, svc, monkeypatch):
    """Codex #844 (correct, P1): the sweep is a background task, so an admin who
    presses "Thu bài" again — or advances — before the first finishes queues a
    SECOND sweep over the same rows. Each snapshots the rows with a null
    submitted stamp, so without a compare-and-set both proceed to grade the same
    attempt, and two concurrent Writing sweeps each promote essays before either
    has stored essay_task*_id."""
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")            # → listening
    row = fake_db.rows("mock_exam_sittings")[0]

    promoted = []
    monkeypatch.setattr(svc, "_promote_writing_essays", lambda sid: promoted.append(sid))

    # BOTH sweeps hold the same pre-collection snapshot of the row — exactly
    # what two overlapping background tasks see.
    snapshot = dict(row)
    assert svc._collect_section_for_sitting(snapshot, "listening") is True
    assert svc._collect_section_for_sitting(snapshot, "listening") is False, (
        "the second sweep must lose the claim, not redo the work")


def test_the_writing_sweep_promotes_essays_exactly_once(fake_db, svc, monkeypatch):
    """The duplicate-essay case specifically: promotion happens only for the
    task that WON the submitted-stamp claim."""
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    for _ in range(3):
        _advance_and_sweep(svc, exam["id"], "admin-1")   # → writing
    row = dict(fake_db.rows("mock_exam_sittings")[0])

    promoted = []
    monkeypatch.setattr(svc, "_promote_writing_essays", lambda sid: promoted.append(sid))
    svc._collect_section_for_sitting(row, "writing")
    svc._collect_section_for_sitting(row, "writing")
    assert len(promoted) == 1, promoted


def test_a_failed_sweep_releases_its_claim(fake_db, svc, monkeypatch):
    """Codex #844 (correct, P1): the stamp is written BEFORE grading, Writing
    promotion and terminal reconciliation. A failure after it left the paper
    looking submitted to every later sweep — which select only null stamps —
    while nothing had been graded: the monitor showed it in, the recovery button
    never offered it, and the attempt stayed ungraded forever."""
    exam = _seed_exam(fake_db)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")            # → listening
    aid = str(uuid4())
    fake_db.table("mock_exam_sittings").update(
        {"listening_attempt_id": aid}).eq("id", s["id"]).execute()

    def explode(_attempt_id):
        raise RuntimeError("grading died mid-sweep")

    # NOT monkeypatch.undo(): pytest gives ONE monkeypatch instance per test,
    # and fake_db uses it to patch supabase_admin — undoing here would restore
    # the REAL Supabase client mid-test and every later call would hit the
    # network. Save and restore just this attribute.
    real_grade = svc._grade_and_finalize_listening
    svc._grade_and_finalize_listening = explode
    try:
        row = svc.get_sitting(s["id"])
        assert svc._collect_section_for_sitting(row, "listening") is False
    finally:
        svc._grade_and_finalize_listening = real_grade

    assert svc.get_sitting(s["id"])["listening_submitted_at"] is None, (
        "a failed sweep must leave the paper claimable, not falsely submitted")
    # ...and the recovery sweep can now take it
    assert svc._force_collect_section(exam["id"], "listening") == 1
    assert svc.get_sitting(s["id"])["listening_submitted_at"] is not None


def test_the_final_advance_keeps_a_grace_anchor(fake_db, svc):
    """Codex #844 (correct): with no anchor for 'done', _sweep_grace_elapsed
    returned True immediately — so a poll taken while the healthy FINAL sweep
    was still running labelled every unprocessed paper 'missed' and offered a
    recollect that would race it."""
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    for _ in range(4):                                    # → done
        _advance_and_sweep(svc, exam["id"], "admin-1")

    after = svc.get_published_exam_by_id(exam["id"])
    assert after["active_section"] == "done"
    assert after["done_at"], "the final transition must record its own time"
    assert svc._sweep_grace_elapsed(after, "done") is False

    # ...and the verdict is NOT suppressed forever: an old exam that reached
    # 'done' before mig 167 has no anchor and still reports elapsed.
    assert svc._sweep_grace_elapsed({**after, "done_at": None}, "done") is True


def test_preflight_fails_loudly_when_the_pending_count_cannot_be_read(fake_db, svc, monkeypatch):
    """Codex #844 (correct): returning 0 turned "we don't know" into a valid
    count — /collect answered 202 and the console said it was collecting ZERO
    papers, while the queued sweep hit the same failing database."""
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")

    real_table = fake_db.table

    def boom(name):
        if name == "mock_exam_sittings":
            raise RuntimeError("db down")
        return real_table(name)

    monkeypatch.setattr(fake_db, "table", boom)
    with pytest.raises(svc.MockExamError):
        svc.collect_preflight(exam["id"])

def test_a_sitting_born_during_the_sweep_is_still_stamped(fake_db, svc, monkeypatch):
    """Codex #843 (correct, P1): create_sitting() decided from an exam row read
    BEFORE the insert, while /collect sets collected_section and sweeps the
    sittings as separate queries. A student who started opening the exam before
    the marker was set but whose row landed after the sweep was neither swept
    NOR born submitted — so the runner handed them the collected paper."""
    exam = _seed_exam(fake_db)
    svc.advance_section(exam["id"], "admin-1")            # → listening

    # Stage the window: the pre-insert read sees no pause, the post-insert
    # re-read sees one.
    real_get = svc.get_published_exam_by_id
    calls = {"n": 0}

    def pause_after_first_read(exam_id):
        row = real_get(exam_id)
        calls["n"] += 1
        if calls["n"] == 1 and row:
            return {**row, "collected_section": None}
        return row

    fake_db.table("mock_exams").update(
        {"collected_section": "listening"}).eq("id", exam["id"]).execute()
    # Save/restore rather than monkeypatch.undo(): pytest shares one monkeypatch
    # instance with fake_db, so undo() would restore the REAL Supabase client.
    svc.get_published_exam_by_id = pause_after_first_read
    try:
        late = svc.create_sitting(uuid4(), "MOCK-TEST-A")
    finally:
        svc.get_published_exam_by_id = real_get

    assert late["listening_submitted_at"] is not None, (
        "a sitting inserted during the pause must still be born submitted")


def test_attach_is_refused_once_the_section_is_collected(fake_db, svc):
    """Codex #843 (correct, P1): the pause deliberately leaves active_section
    alone, so the sequential gate cannot see it. An attempt whose creation
    finished after the sweep still attached — but the sitting was already
    stamped and skipped for grading (nothing was bound yet), later sweeps skip
    it, and the attempt is never graded."""
    exam = _seed_exam(fake_db)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")            # → listening
    svc.collect_section(exam["id"], "admin-1", from_section="listening")

    aid = str(uuid4())
    fake_db.seed("listening_test_attempts", {
        "id": aid, "user_id": str(u), "test_id": exam["listening_test_id"],
        "status": "in_progress", "answers": [],
    })
    with pytest.raises(svc.SittingConflictError):
        svc.attach_attempt(s["id"], u, "listening", aid)


def test_live_monitor_reports_the_pause_and_stops_the_clock(fake_db, svc):
    """Codex #843 (correct): active_section does not change during the break, so
    without the canonical marker the console kept rendering and ticking the
    collected section's clock."""
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")
    svc.collect_section(exam["id"], "admin-1", from_section="listening")

    ex = svc.admin_live_monitor(exam["id"])["exam"]
    assert ex["active_section"] == "listening"            # unchanged, by design
    assert ex["collected_section"] == "listening"
    assert ex["section_time_left_seconds"] is None, "no clock runs during the pause"


def test_collect_rejected_before_the_exam_starts(fake_db, svc):
    exam = _seed_exam(fake_db)
    with pytest.raises(svc.SittingConflictError):
        svc.collect_section(exam["id"], "admin-1")


def test_a_failed_sweep_cannot_erase_a_students_real_submit(fake_db, svc):
    """Codex adversarial review (correct, high): the sweep claimed with a CAS
    but the student's own submit wrote the stamp BLINDLY, so the two writers
    were never serialised. Sweep claims → student submit overwrites with its own
    timestamp → sweep's grading fails → the unconditional rollback deletes a
    REAL submission. The guard added to save a paper became the thing that loses
    one."""
    exam = _seed_exam(fake_db)
    u = uuid4()
    sit = svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")            # → listening
    aid = str(uuid4())
    fake_db.table("mock_exam_sittings").update(
        {"listening_attempt_id": aid}).eq("id", sit["id"]).execute()

    snapshot = svc.get_sitting(sit["id"])                 # what the sweep holds

    real_grade = svc._grade_and_finalize_listening

    def die_after_someone_else_wrote(_attempt_id):
        # The student's submit lands between our claim and our failure.
        fake_db.table("mock_exam_sittings").update(
            {"listening_submitted_at": "2099-01-01T00:00:00+00:00"},
        ).eq("id", sit["id"]).execute()
        raise RuntimeError("grading died after the student submitted")

    svc._grade_and_finalize_listening = die_after_someone_else_wrote
    try:
        assert svc._collect_section_for_sitting(snapshot, "listening") is False
    finally:
        svc._grade_and_finalize_listening = real_grade

    assert svc.get_sitting(sit["id"])["listening_submitted_at"] == "2099-01-01T00:00:00+00:00", (
        "the rollback must only clear the stamp IT wrote")


def test_student_submit_uses_the_same_claim_as_the_sweep(fake_db, svc):
    """The existing idempotency guard (`if sitting.get(col): return`) is a READ
    followed by a WRITE, so a sweep landing between the two still slipped
    through and overwrote the collected stamp. Staged by stamping the row from
    inside _assert_prior_section_submitted — the last call before the write."""
    exam = _seed_exam(fake_db)
    u = uuid4()
    sit = svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")
    _expire_section(fake_db, exam["id"], "listening")
    # submit_section requires this section's own attempt to exist + be submitted
    aid = str(uuid4())
    fake_db.seed("listening_test_attempts", {
        "id": aid, "user_id": str(u), "test_id": exam["listening_test_id"],
        "status": "submitted", "answers": [],
    })
    fake_db.table("mock_exam_sittings").update(
        {"status": "lrw_in_progress", "listening_attempt_id": aid},
    ).eq("id", sit["id"]).execute()

    swept = "2098-01-01T00:00:00+00:00"
    real_assert = svc._assert_prior_section_submitted

    def sweep_lands_now(sitting, section):
        real_assert(sitting, section)
        fake_db.table("mock_exam_sittings").update(
            {"listening_submitted_at": swept}).eq("id", sit["id"]).execute()

    svc._assert_prior_section_submitted = sweep_lands_now
    try:
        svc.submit_section(sit["id"], u, "listening")     # must not raise
    finally:
        svc._assert_prior_section_submitted = real_assert

    assert svc.get_sitting(sit["id"])["listening_submitted_at"] == swept, (
        "a submit that loses the claim must not overwrite the collected stamp")


def test_a_failure_after_the_terminal_transition_keeps_the_stamp(fake_db, svc):
    """An all_submitted row with a cleared final stamp and no review row is
    unreachable by every repair path — _reconcile_terminal does not come back
    from all_submitted. Better a stamped row a retry can finish."""
    exam = _seed_exam(fake_db, listening=False, reading=False)
    u = uuid4()
    sit = svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")            # → writing

    real_rec = svc._reconcile_terminal
    svc._reconcile_terminal = lambda sid, exam=None: (_ for _ in ()).throw(RuntimeError("boom"))
    try:
        svc._collect_section_for_sitting(svc.get_sitting(sit["id"]), "writing")
    finally:
        svc._reconcile_terminal = real_rec

    assert svc.get_sitting(sit["id"])["writing_submitted_at"] is not None, (
        "never roll back once the terminal transition has started")


def test_pause_closes_the_paper_before_the_sweep_reaches_the_sitting(fake_db, svc, monkeypatch):
    """Codex adversarial review (correct, high): /collect sets collected_section
    SYNCHRONOUSLY and sweeps the sittings in the BACKGROUND, and deliberately
    leaves active_section alone. Between the two, a student whose row had not
    been swept yet still saw an open section with a running clock — while the
    invigilator had just been told the class was in a clock-free break."""
    exam = _seed_exam(fake_db)
    u = uuid4()
    sit = svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")            # → listening

    # Mark the pause WITHOUT running the sweep — exactly the window the router
    # accepts the request in.
    svc.mark_section_collected(exam["id"], "listening")

    row = svc.get_sitting(sit["id"])
    assert row.get("listening_submitted_at") is None, "this row is deliberately unswept"

    ex = svc.get_published_exam_by_id(exam["id"])
    # the clock the student endpoint would report
    assert ex["collected_section"] == ex["active_section"]
    # ...and neither write path may accept anything more for it
    with pytest.raises(svc.SittingConflictError):
        svc.submit_section(sit["id"], u, "listening")


def test_pause_also_closes_the_writing_draft(fake_db, svc):
    """The autosave endpoint is the one a student's browser keeps hitting, so
    without the same guard the essay could keep changing after collection — and
    _promote_writing_essays() may already have copied the older text."""
    exam = _seed_exam(fake_db, listening=False, reading=False)
    u = uuid4()
    sit = svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")            # → writing
    # submit_writing gates on lrw_in_progress; the runner reaches it by starting
    # the section, which is not what this test is about.
    fake_db.table("mock_exam_sittings").update(
        {"status": "lrw_in_progress"}).eq("id", sit["id"]).execute()
    svc.submit_writing(sit["id"], u, "đang viết", "")     # draft works while open

    svc.mark_section_collected(exam["id"], "writing")
    with pytest.raises(svc.SittingConflictError):
        svc.submit_writing(sit["id"], u, "viết thêm sau khi thu bài", "")
    assert svc.get_sitting(sit["id"])["writing_submission"]["task1"]["text"] == "đang viết"


def test_advance_rejected_for_a_retake_exam(fake_db, svc):
    """Codex adversarial review (correct, high): collect_preflight refused
    retake but advance_section did NOT — half the gate was missing. The console
    hides the button, but a UI is not a guard: a direct API call or a stale
    admin tab could walk a retake exam through the sequential state machine and
    then queue a sweep over it, stamping students' papers outside their own
    self-timed flow."""
    exam = _seed_exam(fake_db)
    fake_db.table("mock_exams").update({"exam_mode": "retake"}).eq(
        "id", exam["id"]).execute()
    with pytest.raises(svc.SittingConflictError):
        svc.advance_section(exam["id"], "admin-1")
    assert svc.get_published_exam_by_id(exam["id"])["active_section"] == "not_started"


def test_sweep_refuses_a_section_the_sitting_does_not_own(fake_db, svc):
    """Second layer: what a sitting OWES is a property of the sitting (assigned
    skills for a retake), not of whatever section the caller aimed at."""
    exam = _seed_exam(fake_db)
    fake_db.table("mock_exams").update({"exam_mode": "retake"}).eq(
        "id", exam["id"]).execute()
    u = str(uuid4())
    fake_db.seed("mock_exam_assignments", {
        "id": str(uuid4()), "exam_id": exam["id"], "user_id": u,
        "skills": ["writing"], "open_from": None,
        "open_until": _WINDOW["open_until"],
    })
    sit = svc.create_sitting(u, "MOCK-TEST-A")

    # Listening was never assigned to this student.
    assert svc._collect_section_for_sitting(svc.get_sitting(sit["id"]), "listening") is False
    assert svc.get_sitting(sit["id"]).get("listening_submitted_at") is None
    # ...but the skill they DO owe is still sweepable.
    assert svc._collect_section_for_sitting(svc.get_sitting(sit["id"]), "writing") is True


def test_collect_rejected_for_a_retake_exam(fake_db, svc):
    """Retake is self-timed per student — there is no shared section to collect,
    and pretending otherwise would sweep papers on someone else's clock."""
    exam = _seed_exam(fake_db)
    fake_db.table("mock_exams").update(
        {"exam_mode": "retake", "active_section": "listening"}).eq(
        "id", exam["id"]).execute()
    with pytest.raises(svc.SittingConflictError):
        svc.collect_section(exam["id"], "admin-1")


# ── B2: advance is win-once ───────────────────────────────────────────


def test_advance_is_win_once_under_concurrency(fake_db, svc):
    """B2 — two invigilators, two tabs, or a double-click all reach here with
    the SAME `current`. Without the optimistic guard both writes land: the class
    either skips a whole section, or {next}_started_at is re-stamped and the
    countdown RESETS, quietly handing everyone extra time."""
    exam = _seed_exam(fake_db)
    svc.advance_section(exam["id"], "admin-1")            # not_started → listening
    first = svc.get_published_exam_by_id(exam["id"])
    assert first["active_section"] == "listening"
    started = first["listening_started_at"]

    # A second caller that still believes the exam is at not_started.
    with pytest.raises(svc.SittingConflictError):
        svc._advance_from(exam["id"], "admin-2", "not_started")

    after = svc.get_published_exam_by_id(exam["id"])
    assert after["active_section"] == "listening"          # did not skip ahead
    assert after["listening_started_at"] == started        # clock NOT reset


def test_advance_rejects_a_click_from_a_stale_screen(fake_db, svc):
    """Codex #842 (correct): the compare-and-set alone only catches requests
    whose DB READS overlap. Two clicks where the first has already committed
    both read the NEW section and both advance — so the class still skips one.
    Comparing against the section the admin was LOOKING AT closes that."""
    exam = _seed_exam(fake_db)
    svc.advance_section(exam["id"], "admin-1")            # → listening
    started = svc.get_published_exam_by_id(exam["id"])["listening_started_at"]

    # a second tab still showing "not_started" clicks after the first committed
    with pytest.raises(svc.SittingConflictError):
        svc.advance_section(exam["id"], "admin-2", expected_section="not_started")

    after = svc.get_published_exam_by_id(exam["id"])
    assert after["active_section"] == "listening"          # did not skip to reading
    assert after["listening_started_at"] == started        # clock not reset


def test_advance_accepts_a_click_from_a_current_screen(fake_db, svc):
    exam = _seed_exam(fake_db)
    svc.advance_section(exam["id"], "admin-1", expected_section="not_started")
    assert svc.get_published_exam_by_id(exam["id"])["active_section"] == "listening"


def test_advance_conflict_message_names_the_current_section(fake_db, svc):
    """The admin needs to know what actually holds, not just that it failed."""
    exam = _seed_exam(fake_db)
    svc.advance_section(exam["id"], "admin-1")
    with pytest.raises(svc.SittingConflictError) as exc:
        svc._advance_from(exam["id"], "admin-2", "not_started")
    assert "listening" in str(exc.value)


def test_advance_still_walks_the_configured_sequence(fake_db, svc):
    """The coordinated two-step still walks the configured sequence."""
    exam = _seed_exam(fake_db)
    for expected in ("listening", "reading", "writing", "done"):
        _advance_and_sweep(svc, exam["id"], "admin-1")
        assert svc.get_published_exam_by_id(exam["id"])["active_section"] == expected


# ── C3: one live sitting per student, across ALL exams ────────────────


def _seed_second_exam(fake, code="MOCK-TEST-B", cohort_id=None):
    exam = {
        "id": str(uuid4()), "code": code, "title": "Second", "status": "published",
        "is_open": True, "cohort_id": cohort_id, "open_from": None, "open_until": None,
        "total_minutes": 150, "reading_minutes": 60, "writing_minutes": 60,
        "active_section": "not_started", "speaking_topic_set": {},
        "listening_started_at": None, "reading_started_at": None, "writing_started_at": None,
    }
    fake.seed("mock_exams", exam)
    return exam


def test_second_exam_blocked_while_one_is_in_progress(fake_db, svc):
    """C3 — _user_in_cohort matches ANY students row, so a student in two
    cohorts really can see two open exams. uq_mock_sitting_active is per
    (exam, user) and never stopped them opening one of each."""
    _seed_exam(fake_db)
    b = _seed_second_exam(fake_db)
    u = uuid4()
    svc.create_sitting(u, "MOCK-TEST-A")

    with pytest.raises(svc.SittingConflictError):
        svc.create_sitting(u, "MOCK-TEST-B")
    assert [s for s in fake_db.rows("mock_exam_sittings")
            if str(s["mock_exam_id"]) == b["id"]] == []


def test_student_can_always_resume_their_own_live_sitting(fake_db, svc):
    """The block must never fire on the student's OWN exam: create_sitting
    resumes before the gates precisely so a mid-exam refresh cannot lock someone
    out of their own paper."""
    _seed_exam(fake_db)
    u = uuid4()
    first = svc.create_sitting(u, "MOCK-TEST-A")
    again = svc.create_sitting(u, "MOCK-TEST-A")
    assert again["id"] == first["id"]


def test_speaking_pending_does_not_block_another_exam(fake_db, svc):
    """speaking_pending waits on a viva appointment and can last days. Treating
    it as a seating conflict would lock a student out of an unrelated exam for a
    week over something that is not a conflict at all."""
    exam = _seed_exam(fake_db)
    _seed_second_exam(fake_db)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    fake_db.table("mock_exam_sittings").update(
        {"status": "speaking_pending"}).eq("id", s["id"]).execute()

    other = svc.create_sitting(u, "MOCK-TEST-B")     # must not raise
    assert other["status"] == "registered"


def test_finished_sitting_frees_the_student(fake_db, svc):
    _seed_exam(fake_db)
    _seed_second_exam(fake_db)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    fake_db.table("mock_exam_sittings").update(
        {"status": "released"}).eq("id", s["id"]).execute()

    assert svc.create_sitting(u, "MOCK-TEST-B")["status"] == "registered"


def test_voiding_a_stuck_sitting_frees_the_student(fake_db, svc):
    """The escape hatch D4 added must actually work: voiding is how an admin
    unsticks a student who would otherwise be locked out of every exam."""
    _seed_exam(fake_db)
    _seed_second_exam(fake_db)
    u = uuid4()
    stuck = svc.create_sitting(u, "MOCK-TEST-A")
    with pytest.raises(svc.SittingConflictError):
        svc.create_sitting(u, "MOCK-TEST-B")

    svc.void_sitting(stuck["id"], "admin-1", reason="kẹt")

    assert svc.create_sitting(u, "MOCK-TEST-B")["status"] == "registered"


def test_open_exam_list_reports_what_is_blocking(fake_db, svc):
    """The entry page must be able to explain itself and link back, instead of
    offering a button whose only outcome is a 409."""
    a = _seed_exam(fake_db)
    b = _seed_second_exam(fake_db)
    u = uuid4()
    mine = svc.create_sitting(u, "MOCK-TEST-A")

    by_id = {e["id"]: e for e in svc.list_open_exams(u)}
    assert by_id[a["id"]]["blocked_by_sitting_id"] is None
    assert by_id[a["id"]]["my_sitting_id"] == str(mine["id"])
    assert by_id[b["id"]]["blocked_by_sitting_id"] == str(mine["id"])
    assert by_id[b["id"]]["my_sitting_id"] is None


def test_own_exam_stays_listed_after_the_gate_closes(fake_db, svc):
    """Codex #841 (correct): an admin closing the live toggle to block late
    entrants dropped the exam from the list BEFORE my_sitting_id could be
    attached — so the entry page showed the empty state instead of the promised
    resume link, to precisely the student who is mid-exam."""
    exam = _seed_exam(fake_db)
    u = uuid4()
    mine = svc.create_sitting(u, "MOCK-TEST-A")
    svc.set_open(exam["id"], False, "admin-1")          # block late entrants

    listed = {e["id"]: e for e in svc.list_open_exams(u)}
    assert exam["id"] in listed
    assert listed[exam["id"]]["my_sitting_id"] == str(mine["id"])


def test_closed_exam_stays_hidden_from_everyone_else(fake_db, svc):
    """The relaxation is for the ONE person holding a sitting, nobody else."""
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    svc.set_open(exam["id"], False, "admin-1")
    assert svc.list_open_exams(uuid4()) == []


def test_retake_assign_requires_a_closing_bound(fake_db):
    """D3 — an open-ended retake never finishes.

    reap_expired_retake_sittings only collects a section that has STARTED, or
    everything once retake_open_until has passed. With no closing bound a
    student who never presses "Bắt đầu" leaves the sitting in `registered`
    forever: never collected, never reviewed, and permanently holding the
    uq_mock_sitting_active slot. Merely annoying while that blocked one exam;
    after C3 the same stuck row locks them out of EVERY exam.
    """
    from services import mock_exam_assignment_service as a
    with pytest.raises(a.InvalidWindowError):
        a.assign(str(uuid4()), [{
            "user_id": str(uuid4()), "skills": ["writing"],
            "open_from": "2026-07-20T09:00:00Z", "open_until": None,
        }], created_by=str(uuid4()))
    # nothing persisted — the whole batch is rejected before any write
    assert fake_db.rows("mock_exam_assignments") == []


def test_skill_less_row_is_skipped_not_fatal_to_the_batch(fake_db):
    """Codex #839 (correct): validating the window of a row that is documented
    to be SKIPPED aborted the whole request, so valid students in the same batch
    went unassigned."""
    from services import mock_exam_assignment_service as a
    exam_id = str(uuid4())
    good, empty = str(uuid4()), str(uuid4())
    res = a.assign(exam_id, [
        {"user_id": good,  "skills": ["writing"], **_WINDOW},
        {"user_id": empty, "skills": [], "open_until": None},   # skipped, not fatal
    ], created_by=str(uuid4()))

    assert res["assigned"] == [good]
    assert res["skipped"] == [empty]
    assert len(fake_db.rows("mock_exam_assignments")) == 1


def test_retake_assign_rejects_open_ended_before_writing_any_row(fake_db):
    """One bad window fails the request cleanly instead of persisting a subset
    then raising mid-batch (the pre-existing validate-up-front contract)."""
    from services import mock_exam_assignment_service as a
    good, bad = str(uuid4()), str(uuid4())
    with pytest.raises(a.InvalidWindowError):
        a.assign(str(uuid4()), [
            {"user_id": good, "skills": ["writing"], **_WINDOW},
            {"user_id": bad, "skills": ["reading"], "open_until": None},
        ], created_by=str(uuid4()))
    assert fake_db.rows("mock_exam_assignments") == []


def test_integrity_counters_are_monotonic(fake_db, svc):
    """The column has been reserved since mig 146 and never written.

    Counters are absolute totals kept in the client's localStorage (so they
    survive a reload) and merged with MAX — which makes a retry idempotent and,
    more importantly, makes the record UN-DECREASABLE by the client. That is the
    whole reason it lives server-side instead of being reported at submit."""
    _seed_exam(fake_db)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")

    svc.record_integrity(s["id"], u, {"blur_count": 3, "offline_events": 1})
    svc.record_integrity(s["id"], u, {"blur_count": 5, "offline_events": 1})
    svc.record_integrity(s["id"], u, {"blur_count": 2, "offline_events": 0})   # cannot walk it back

    got = svc.get_sitting(s["id"])["integrity"]
    assert got["blur_count"] == 5
    assert got["offline_events"] == 1


def test_integrity_rejects_a_foreign_sitting(fake_db, svc):
    _seed_exam(fake_db)
    s = svc.create_sitting(uuid4(), "MOCK-TEST-A")
    with pytest.raises(PermissionError):
        svc.record_integrity(s["id"], uuid4(), {"blur_count": 99})


def test_integrity_ignores_junk_without_failing(fake_db, svc):
    """A soft signal must never break the exam — bad input is dropped, not
    raised, and the write still lands for the fields that were valid."""
    _seed_exam(fake_db)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    svc.record_integrity(s["id"], u, {"blur_count": "abc", "resumes": -4, "offline_events": 2})
    got = svc.get_sitting(s["id"])["integrity"]
    # Since mig 163 the merge happens in SQL, which writes all four counters
    # (COALESCE → 0) rather than omitting the ones the caller skipped. Assert
    # the MEANING — junk did not increment anything — not the key layout. 0 is
    # falsy, so the live console still shows nothing for these.
    assert got["blur_count"] == 0 and got["resumes"] == 0
    assert got["offline_events"] == 2


def test_void_reports_the_truth_when_the_rpc_guard_refuses(fake_db, svc, monkeypatch):
    """Codex #849 (correct): if a release commits between the read and the RPC,
    the RPC's status guard returns null. Fabricating a void response there
    logged success and answered the admin 200 while the persisted row said
    `released`."""
    _seed_exam(fake_db)
    u = uuid4()
    sit = svc.create_sitting(u, "MOCK-TEST-A")

    real_rpc = fake_db.rpc

    class _NullRpc:
        data = None

        def execute(self):
            return self

    def refuse_void(name, params):
        if name == "fn_void_sitting":
            return _NullRpc()
        return real_rpc(name, params)

    fake_db.rpc = refuse_void
    try:
        with pytest.raises(svc.SittingConflictError):
            svc.void_sitting(sit["id"], "admin-1", reason="máy hỏng")
    finally:
        fake_db.rpc = real_rpc

    assert svc.get_sitting(sit["id"])["status"] != "void"


def test_voiding_preserves_counters_committed_in_between(fake_db, svc):
    """Codex #849 (correct): mig 163 made the COUNTER path atomic, but
    void_sitting() was still a Python read-modify-write of the same column —
    read integrity, add void_reason/voided_by, write the whole document back. A
    report committing between that read and that write had its counters erased,
    breaking the monotonic guarantee from the other side."""
    _seed_exam(fake_db)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    svc.record_integrity(s["id"], u, {"blur_count": 3, "offline_events": 1})

    svc.void_sitting(s["id"], "admin-1", reason="máy hỏng")

    got = svc.get_sitting(s["id"])["integrity"]
    assert got["blur_count"] == 3 and got["offline_events"] == 1   # not clobbered
    assert got["void_reason"] == "máy hỏng"
    assert got["voided_by"] == "admin-1"


def test_integrity_surfaces_on_the_live_console(fake_db, svc):
    """Written-and-forgotten is exactly the criticism that produced the pacing
    page — these have to be readable somewhere."""
    _seed_exam(fake_db)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    svc.record_integrity(s["id"], u, {"blur_count": 4, "blur_seconds": 120})

    row = [r for r in svc.admin_live_monitor(
        svc.get_sitting(s["id"])["mock_exam_id"])["students"]][0]
    assert row["integrity"]["blur_count"] == 4
    assert "reported_at" not in row["integrity"]     # counters only, no noise


def test_admin_can_unstick_a_speaking_pending_sitting(fake_db, svc, wf):
    """A5 — the student's report call is fire-and-forget. If it failed the
    sitting stayed `speaking_pending` forever: no review row, never released,
    and nobody could fix it. The speaking work was fine; only the last hop was
    lost."""
    exam = _seed_exam(fake_db, speaking=True)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _run_lrw(svc, fake_db, exam, s["id"], u)
    assert svc.get_sitting(s["id"])["status"] == "speaking_pending"

    # sessions were bound + graded; only the report call never landed
    sess = str(uuid4())
    fake_db.seed("sessions", {"id": sess, "user_id": str(u),
                              "sitting_id": str(s["id"]), "status": "submitted"})
    fake_db.seed("responses", {"id": str(uuid4()), "session_id": sess})

    out = svc.admin_record_speaking(s["id"], "admin-1", allow_partial=True)

    assert out["status"] == "all_submitted"
    assert svc.get_sitting(s["id"])["speaking_session_ids"] == [sess]
    assert wf.get_review_for_sitting(s["id"]) is not None   # review now exists


def test_admin_unstick_refuses_when_there_is_no_speaking_work(fake_db, svc):
    """It ratifies what the student actually did — it must never fabricate a
    completion for a sitting with no finished speaking sessions."""
    exam = _seed_exam(fake_db, speaking=True)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _run_lrw(svc, fake_db, exam, s["id"], u)
    with pytest.raises(svc.SittingConflictError):
        svc.admin_record_speaking(s["id"], "admin-1")


def test_admin_unstick_ignores_an_unfinished_session(fake_db, svc):
    """A bare in_progress shell, or a session with no responses, is not work."""
    exam = _seed_exam(fake_db, speaking=True)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _run_lrw(svc, fake_db, exam, s["id"], u)
    fake_db.seed("sessions", {"id": str(uuid4()), "user_id": str(u),
                              "sitting_id": str(s["id"]), "status": "in_progress"})
    no_resp = str(uuid4())
    fake_db.seed("sessions", {"id": no_resp, "user_id": str(u),
                              "sitting_id": str(s["id"]), "status": "submitted"})
    with pytest.raises(svc.SittingConflictError):
        svc.admin_record_speaking(s["id"], "admin-1")


def test_admin_unstick_is_idempotent(fake_db, svc):
    exam = _seed_exam(fake_db, speaking=True)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _run_lrw(svc, fake_db, exam, s["id"], u)
    sess = str(uuid4())
    fake_db.seed("sessions", {"id": sess, "user_id": str(u),
                              "sitting_id": str(s["id"]), "status": "submitted"})
    fake_db.seed("responses", {"id": str(uuid4()), "session_id": sess})
    svc.admin_record_speaking(s["id"], "admin-1", allow_partial=True)
    svc.admin_record_speaking(s["id"], "admin-1")       # must not raise
    assert svc.get_sitting(s["id"])["speaking_session_ids"] == [sess]


def test_reaper_ignores_sequential_exams_entirely(fake_db, svc):
    """D5 — the sweep used to pull EVERY live sitting on the platform and then
    do one exam lookup per row just to discard the sequential ones. It now
    narrows at the database, so a sequential sitting is never even fetched —
    and, more importantly, is never collected by the wrong mechanism."""
    exam = _seed_exam(fake_db)                      # sequential
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _advance_and_sweep(svc, exam["id"], str(uuid4()))   # → listening, clock running

    assert svc.reap_expired_retake_sittings(grace_seconds=0)["collected"] == 0
    # the sequential straggler is the admin advance-sweep's job, not the reaper's
    assert svc.get_sitting(s["id"])["status"] in ("registered", "lrw_in_progress")


def test_reaper_no_retake_exams_is_a_cheap_noop(fake_db, svc):
    _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    assert svc.reap_expired_retake_sittings() == {"collected": 0, "sittings": 0}


def test_reassign_updates_a_sitting_that_has_not_started(fake_db, svc):
    """D2 — create_sitting SNAPSHOTS assigned_skills + window onto the sitting,
    and assign() only ever wrote mock_exam_assignments. So correcting a wrong
    skill set after the student had opened (but not started) the exam was
    SILENTLY IGNORED: they sat the old skills on the old window."""
    from services import mock_exam_assignment_service as a
    exam = _seed_exam(fake_db)
    fake_db.table("mock_exams").update({
        "exam_mode": "retake",
        "writing_task1_prompt_id": str(uuid4()),
    }).eq("id", exam["id"]).execute()
    u = str(uuid4())
    a.assign(exam["id"], [{"user_id": u, "skills": ["listening"], **_WINDOW}],
             created_by=str(uuid4()))
    sitting = svc.create_sitting(u, "MOCK-TEST-A")
    assert sitting["assigned_skills"] == ["listening"]

    res = a.assign(exam["id"], [{"user_id": u, "skills": ["writing"], **_WINDOW}],
                   created_by=str(uuid4()))

    assert res["refreshed"] == [u]
    assert svc.get_sitting(sitting["id"])["assigned_skills"] == ["writing"]


def test_reassign_will_not_rewrite_a_sitting_mid_exam(fake_db, svc):
    """Once a clock is running, changing the skill set is WORSE than the stale
    snapshot — the student could lose a section they are actively working on.
    Report it as locked rather than doing either thing silently."""
    from services import mock_exam_assignment_service as a
    exam = _seed_exam(fake_db)
    fake_db.table("mock_exams").update({
        "exam_mode": "retake",
        "writing_task1_prompt_id": str(uuid4()),
    }).eq("id", exam["id"]).execute()
    u = str(uuid4())
    a.assign(exam["id"], [{"user_id": u, "skills": ["listening"], **_WINDOW}],
             created_by=str(uuid4()))
    sitting = svc.create_sitting(u, "MOCK-TEST-A")
    svc.start_section(sitting["id"], u, "listening")     # clock now running

    res = a.assign(exam["id"], [{"user_id": u, "skills": ["writing"], **_WINDOW}],
                   created_by=str(uuid4()))

    assert res["locked"] == [u]
    assert res["refreshed"] == []
    assert svc.get_sitting(sitting["id"])["assigned_skills"] == ["listening"]


def test_reassign_reports_a_failed_refresh_separately(fake_db, svc, monkeypatch):
    """Codex #845 (correct): returning 'none' for a DB error made it identical
    to "this student never opened the exam", so the admin was told the edit
    applied while the open sitting kept its old skills and window."""
    from services import mock_exam_assignment_service as a
    exam = _seed_exam(fake_db)
    fake_db.table("mock_exams").update({
        "exam_mode": "retake",
        "writing_task1_prompt_id": str(uuid4()),
    }).eq("id", exam["id"]).execute()
    u = str(uuid4())
    a.assign(exam["id"], [{"user_id": u, "skills": ["listening"], **_WINDOW}],
             created_by=str(uuid4()))
    svc.create_sitting(u, "MOCK-TEST-A")

    monkeypatch.setattr(a, "_refresh_open_sitting", lambda *args, **kw: "failed")
    res = a.assign(exam["id"], [{"user_id": u, "skills": ["writing"], **_WINDOW}],
                   created_by=str(uuid4()))

    assert res["refresh_failed"] == [u]
    assert res["refreshed"] == [] and res["locked"] == []


def test_reassign_loses_the_race_when_the_student_starts_mid_write(fake_db, svc, monkeypatch):
    """Codex #845 (correct): the guard SELECT and the UPDATE are two round
    trips. A student who presses "Bắt đầu" in between has start_section() stamp
    their clock, and the unconditional update still replaced the skill set —
    potentially removing the very section they are actively sitting.

    Staged by making the GUARD read stale (via the _sitting_started seam) while
    the row in the database really has a clock running. That is precisely what
    the racing caller sees, and reproducing it with real threads against a fake
    database would be flaky theatre."""
    from services import mock_exam_assignment_service as a
    exam = _seed_exam(fake_db)
    fake_db.table("mock_exams").update({
        "exam_mode": "retake",
        "writing_task1_prompt_id": str(uuid4()),
    }).eq("id", exam["id"]).execute()
    u = str(uuid4())
    a.assign(exam["id"], [{"user_id": u, "skills": ["listening"], **_WINDOW}],
             created_by=str(uuid4()))
    sitting = svc.create_sitting(u, "MOCK-TEST-A")
    svc.start_section(sitting["id"], u, "listening")     # clock IS running

    monkeypatch.setattr(a, "_sitting_started", lambda s: False)   # stale read
    res = a.assign(exam["id"], [{"user_id": u, "skills": ["writing"], **_WINDOW}],
                   created_by=str(uuid4()))

    assert res["locked"] == [u], res
    assert res["refreshed"] == []
    assert svc.get_sitting(sitting["id"])["assigned_skills"] == ["listening"], (
        "the section the student is actively sitting must not be taken away")


def test_start_section_rolls_back_when_reassigned_mid_start(fake_db, svc, monkeypatch):
    """Codex #845 (correct, P1): the CAS added last round covers the ordering
    where the student started FIRST. The mirror image — start_section() reads
    the old assigned_skills, the admin's refresh commits while every clock is
    still null, and then start_section writes — left the sitting with a running
    clock for a skill the refreshed snapshot no longer includes.

    Staged by dropping the skill between start_section's read and its write."""
    from services import mock_exam_assignment_service as a
    exam = _seed_exam(fake_db)
    fake_db.table("mock_exams").update({
        "exam_mode": "retake",
        "writing_task1_prompt_id": str(uuid4()),
    }).eq("id", exam["id"]).execute()
    u = str(uuid4())
    a.assign(exam["id"], [{"user_id": u, "skills": ["listening", "writing"], **_WINDOW}],
             created_by=str(uuid4()))
    sit = svc.create_sitting(u, "MOCK-TEST-A")

    real_get = svc.get_sitting
    fired = {"done": False}

    def drop_skill_after_the_read(sitting_id):
        row = real_get(sitting_id)
        if row and not fired["done"] and str(row["id"]) == str(sit["id"]):
            fired["done"] = True                     # only the FIRST read
        elif row and fired["done"] and str(row["id"]) == str(sit["id"]):
            # the admin's refresh has landed by the time we look again
            fake_db.table("mock_exam_sittings").update(
                {"assigned_skills": ["writing"]}).eq("id", sit["id"]).execute()
            return real_get(sitting_id)
        return row

    svc.get_sitting = drop_skill_after_the_read
    try:
        with pytest.raises(svc.SittingConflictError):
            svc.start_section(sit["id"], u, "listening")
    finally:
        svc.get_sitting = real_get

    assert svc.get_sitting(sit["id"])["listening_started_at"] is None, (
        "a clock started for a skill the student no longer has must be rolled back")


def test_first_assign_with_no_sitting_reports_neither(fake_db):
    from services import mock_exam_assignment_service as a
    res = a.assign(str(uuid4()), [{"user_id": str(uuid4()), "skills": ["writing"], **_WINDOW}],
                   created_by=str(uuid4()))
    assert res["refreshed"] == [] and res["locked"] == []


def test_unassign_voids_the_sitting_the_student_already_opened(fake_db, svc):
    """D4 — deleting the assignment alone did NOT revoke access.

    create_sitting resumes an existing non-terminal sitting BEFORE the
    eligibility gates (deliberate, so a mid-exam refresh can't lock a student
    out of their own paper), so an un-assigned student who had already opened
    the exam kept full access. Voiding is also what frees the
    uq_mock_sitting_active slot — which matters far more once one live sitting
    per student is enforced across all exams.
    """
    from services import mock_exam_assignment_service as a
    exam = _seed_exam(fake_db)
    fake_db.table("mock_exams").update({
        "exam_mode": "retake",
        "writing_task1_prompt_id": str(uuid4()),
    }).eq("id", exam["id"]).execute()
    u = str(uuid4())
    a.assign(exam["id"], [{"user_id": u, "skills": ["writing"], **_WINDOW}],
             created_by=str(uuid4()))
    sitting = svc.create_sitting(u, "MOCK-TEST-A")
    assert sitting["status"] == "registered"

    out = a.remove(exam["id"], u, admin_id="admin-1")

    assert out["voided"] == [str(sitting["id"])]
    after = svc.get_sitting(sitting["id"])
    assert after["status"] == "void"
    # A voided sitting stays SEALED — a cancelled exam never publishes results.
    assert after["sealed"] is True


def test_void_rejects_a_released_sitting(fake_db, svc):
    """Codex #840 (correct): void_sitting had no terminal guard, so an
    invigilator could cancel a PUBLISHED result — erasing what the student can
    already see and leaving a `void` row whose seal was lifted at release."""
    exam = _seed_exam(fake_db)
    sid = str(uuid4())
    fake_db.seed("mock_exam_sittings", {
        "id": sid, "mock_exam_id": exam["id"], "user_id": str(uuid4()),
        "status": "released", "sealed": False,
    })
    with pytest.raises(svc.SittingConflictError):
        svc.void_sitting(sid, "admin-1", reason="nhầm")
    assert svc.get_sitting(sid)["status"] == "released"


def test_unassign_reports_when_revocation_failed(fake_db, svc, monkeypatch):
    """Codex #840 (correct): swallowing the void failure and still answering
    ok:true was the dangerous half — the assignment vanishes from the admin's
    list while the sitting stays usable (create_sitting resumes it BEFORE the
    eligibility gates), so the UI shows access revoked when it is not."""
    from services import mock_exam_assignment_service as a
    exam = _seed_exam(fake_db)
    fake_db.table("mock_exams").update({
        "exam_mode": "retake",
        "writing_task1_prompt_id": str(uuid4()),
    }).eq("id", exam["id"]).execute()
    u = str(uuid4())
    a.assign(exam["id"], [{"user_id": u, "skills": ["writing"], **_WINDOW}],
             created_by=str(uuid4()))
    svc.create_sitting(u, "MOCK-TEST-A")

    def boom(*_a, **_k):
        raise RuntimeError("db down")
    monkeypatch.setattr(svc, "void_sitting", boom)

    with pytest.raises(a.RevocationError):
        a.remove(exam["id"], u, admin_id="admin-1")


def test_voiding_blocks_a_stale_release(fake_db, svc, wf, monkeypatch):
    """Codex #840 (correct): void cancelled the exam but left the review row
    alone, so an admin holding an already-open review page could still release —
    and release flips the sitting back to 'released' with sealed=False,
    PUBLISHING an exam that was explicitly cancelled."""
    exam = _seed_exam(fake_db)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    rid = str(uuid4())
    _seed_releasable(fake_db, s["id"], rid, "admin-1", claimed_by="admin-1")
    monkeypatch.setattr(wf, "_writing_pending_tasks", lambda _sid: [])

    svc.void_sitting(s["id"], "admin-1", reason="lỗi kỹ thuật")

    with pytest.raises(wf.ConflictError):
        wf.release_results(rid, "admin-1")
    after = svc.get_sitting(s["id"])
    assert after["status"] == "void" and after["sealed"] is True


def test_unassign_catches_a_sitting_opened_mid_request(fake_db, svc, monkeypatch):
    """Codex #840 (correct): a student pressing "Bắt đầu" concurrently could
    read the still-present assignment and insert their sitting AFTER the scan
    but BEFORE the delete — so the new sitting was never voided, later refreshes
    resumed it before the eligibility gates, and the endpoint still reported a
    successful revocation.

    Staged by making the racing sitting appear while the first pass is running:
    void_sitting() seeds it on its first call, so it exists only in time for the
    second pass to find."""
    from services import mock_exam_assignment_service as a
    exam = _seed_exam(fake_db)
    fake_db.table("mock_exams").update({
        "exam_mode": "retake",
        "writing_task1_prompt_id": str(uuid4()),
    }).eq("id", exam["id"]).execute()
    u = str(uuid4())
    a.assign(exam["id"], [{"user_id": u, "skills": ["writing"], **_WINDOW}],
             created_by=str(uuid4()))
    first = svc.create_sitting(u, "MOCK-TEST-A")

    racing = str(uuid4())
    orig_void = svc.void_sitting
    spawned = {"done": False}

    def void_then_spawn(sitting_id, admin_id, reason=""):
        out = orig_void(sitting_id, admin_id, reason=reason)
        if not spawned["done"]:
            spawned["done"] = True
            fake_db.seed("mock_exam_sittings", {
                "id": racing, "mock_exam_id": exam["id"], "user_id": u,
                "status": "registered", "sealed": True,
                "assigned_skills": ["writing"],
                "listening_submitted_at": None, "reading_submitted_at": None,
                "writing_submitted_at": None,
                "listening_attempt_id": None, "reading_attempt_id": None,
                "speaking_session_ids": [], "writing_submission": {},
                "integrity": {},
            })
        return out

    monkeypatch.setattr(svc, "void_sitting", void_then_spawn)
    out = a.remove(exam["id"], u, admin_id="admin-1")

    assert str(first["id"]) in out["voided"]
    assert racing in out["voided"], "the sitting opened mid-request must be voided too"
    assert svc.get_sitting(racing)["status"] == "void"


def test_unassign_deletes_the_assignment_before_scanning(fake_db, svc):
    """Order matters: once the assignment row is gone create_sitting() refuses,
    which closes the window from the other side. Scanning first left it open."""
    import pathlib as _pl
    from services import mock_exam_assignment_service as a
    body = _pl.Path(a.__file__).read_text(encoding="utf-8")
    body = body[body.index("def remove("):]
    assert body.index('table("mock_exam_assignments").delete()') \
        < body.index("def _open_sittings()")


def test_unassign_is_a_noop_without_an_assignment(fake_db, svc):
    """A stale DELETE for a sequential exam (or a user with no assignment) must
    not cancel that student's live sitting — it was a harmless no-op before."""
    from services import mock_exam_assignment_service as a
    exam = _seed_exam(fake_db)
    u = str(uuid4())
    sitting = svc.create_sitting(u, "MOCK-TEST-A")

    assert a.remove(exam["id"], u, admin_id="admin-1")["voided"] == []
    assert svc.get_sitting(sitting["id"])["status"] != "void"


def test_unassign_leaves_a_finished_sitting_alone(fake_db, svc):
    """Only NON-TERMINAL sittings are voided. A released result is a record of
    something that really happened and must not be rewritten by an un-assign."""
    from services import mock_exam_assignment_service as a
    exam = _seed_exam(fake_db)
    fake_db.table("mock_exams").update({
        "writing_task1_prompt_id": str(uuid4()),
    }).eq("id", exam["id"]).execute()
    u = str(uuid4())
    sid = str(uuid4())
    fake_db.seed("mock_exam_sittings", {
        "id": sid, "mock_exam_id": exam["id"], "user_id": u,
        "status": "released", "sealed": False,
    })
    a.assign(exam["id"], [{"user_id": u, "skills": ["writing"], **_WINDOW}],
             created_by=str(uuid4()))

    assert a.remove(exam["id"], u)["voided"] == []
    assert svc.get_sitting(sid)["status"] == "released"


def test_retake_list_and_remove_assignments(fake_db):
    from services import mock_exam_assignment_service as a
    exam_id = str(uuid4())
    u1 = str(uuid4())
    fake_db.seed("users", {"id": u1, "display_name": "Học viên X", "email": "x@x.com"})
    a.assign(exam_id, [{"user_id": u1, "skills": ["writing"], **_WINDOW}], created_by=str(uuid4()))

    listed = a.list_assignments(exam_id)
    assert len(listed) == 1
    assert listed[0]["student_name"] == "Học viên X"

    a.remove(exam_id, u1)
    assert a.list_assignments(exam_id) == []


def _seed_retake(fake, u, skills, *, open_from=None, open_until=None):
    """A published retake exam + one assignment for user `u`. Returns the exam."""
    exam = _seed_exam(fake, speaking=False)
    exam["exam_mode"] = "retake"
    p1, p2 = str(uuid4()), str(uuid4())
    exam["writing_task1_prompt_id"] = p1
    exam["writing_task2_prompt_id"] = p2
    fake.seed("writing_prompts", {"id": p1, "task_type": "task1_academic",
                                  "prompt_text": "x", "title": "T1"})
    fake.seed("writing_prompts", {"id": p2, "task_type": "task2",
                                  "prompt_text": "y", "title": "T2"})
    fake.seed("students", {"id": str(uuid4()), "user_id": str(u)})
    fake.seed("mock_exam_assignments", {
        "exam_id": exam["id"], "user_id": str(u), "skills": skills,
        "open_from": open_from, "open_until": open_until,
    })
    return exam


def test_retake_sitting_flow_writing_only(fake_db, svc, wf):
    """PR B: a retaker assigned only Writing enters via assignment (no cohort /
    no admin advance), starts the section on their own clock, submits early
    (self-paced), and finalises to all_submitted on the ASSIGNED skill alone."""
    u = uuid4()
    exam = _seed_retake(fake_db, u, ["writing"])

    s = svc.create_sitting(u, "MOCK-TEST-A")
    assert s["assigned_skills"] == ["writing"]
    assert s["status"] == "registered"

    s2 = svc.start_section(s["id"], u, "writing")
    assert s2["writing_started_at"]
    assert s2["status"] == "lrw_in_progress"
    active, tl = svc.retake_active_section(svc.get_sitting(s["id"]), exam)
    assert active == "writing"
    assert tl is not None and tl > 0

    # submit bypasses the sequential active_section gate; only-assigned skill
    # done → all_submitted + review queued + writing promoted (pipeline reused).
    result = svc.submit_section(s["id"], u, "writing", "essay a", "essay b")
    assert result["status"] == "all_submitted"
    assert len(fake_db.rows("mock_exam_reviews")) == 1
    assert len(fake_db.rows("writing_essays")) == 2


def test_retake_create_sitting_requires_assignment(fake_db, svc):
    exam = _seed_exam(fake_db, speaking=False)
    exam["exam_mode"] = "retake"
    with pytest.raises(svc.NotEligibleError):
        svc.create_sitting(uuid4(), "MOCK-TEST-A")   # no assignment


def test_retake_create_sitting_respects_window(fake_db, svc):
    u = uuid4()
    future = (datetime.now(timezone.utc) + timedelta(hours=2)).isoformat()
    _seed_retake(fake_db, u, ["writing"], open_from=future)
    with pytest.raises(svc.WindowClosedError):
        svc.create_sitting(u, "MOCK-TEST-A")         # before open_from


def test_retake_start_section_rejects_unassigned(fake_db, svc):
    u = uuid4()
    _seed_retake(fake_db, u, ["writing"])            # only writing assigned
    s = svc.create_sitting(u, "MOCK-TEST-A")
    with pytest.raises(svc.SittingConflictError):
        svc.start_section(s["id"], u, "reading")     # reading not assigned


def test_retake_review_requires_only_assigned_skills(fake_db, svc, wf):
    """Codex P1 (2026-07-13): a writing-only retake on a FULL mock must not force
    Listening/Reading/Speaking bands with no submissions — the reviewer bands
    only the sitting's assigned skills, so the result can actually be saved."""
    u = uuid4()
    _seed_retake(fake_db, u, ["writing"])            # exam has L/R config, but
    s = svc.create_sitting(u, "MOCK-TEST-A")         # this student only does W
    svc.start_section(s["id"], u, "writing")
    svc.submit_section(s["id"], u, "writing", "essay a", "essay b")

    assert wf.required_skills_for_sitting(s["id"]) == ["writing"]
    review = wf.get_review_for_sitting(s["id"])
    admin = uuid4()
    wf.claim(review["id"], admin)
    saved = wf.save_final_bands(review["id"], admin, {"writing": 6.5})   # no L/R/S needed
    assert saved["final_bands"]["writing"] == 6.5


@pytest.mark.parametrize("skills,band,blankable", [
    (["listening"], 8.5, []),
    (["reading"], 8.5, []),
    (["writing"], None, ["writing"]),
    (["listening", "writing"], 8.5, ["writing"]),
    (["listening"], None, ["listening"]),
])
def test_retake_review_detail_blankable_is_subset_of_assigned_skills(
    fake_db, svc, wf, monkeypatch, skills, band, blankable,
):
    """A retake without essays must not advertise unassigned Writing to the UI."""
    import asyncio
    from unittest.mock import AsyncMock
    from routers import admin_mock_reviews

    if band is not None:
        _full_length_papers(monkeypatch, svc)
    user_id, review_id = uuid4(), uuid4()
    _seed_retake(fake_db, user_id, skills)
    sitting = svc.create_sitting(user_id, "MOCK-TEST-A")
    stored_sitting = next(s for s in fake_db.rows("mock_exam_sittings")
                          if s["id"] == sitting["id"])
    stored_sitting["status"] = "all_submitted"
    for skill in ("listening", "reading"):
        if skill in skills:
            attempt_id = str(uuid4())
            stored_sitting[f"{skill}_attempt_id"] = attempt_id
            fake_db.seed(f"{skill}_test_attempts", {
                "id": attempt_id, "score": 39, "band_estimate": band,
            })
    fake_db.seed("mock_exam_reviews", {
        "id": str(review_id), "sitting_id": sitting["id"], "status": "claimed",
    })
    authorize = AsyncMock(return_value={"id": str(uuid4())})
    monkeypatch.setattr(admin_mock_reviews, "require_admin", authorize)

    # Pin the actual failing backend condition, rather than mocking its result:
    # with no essays the workflow considers Writing unconvertible even when the
    # retake only assigned Listening or Reading.
    assert "writing" in wf.blankable_skills_for_sitting(sitting["id"])
    detail = asyncio.run(admin_mock_reviews.get_review(review_id, "Bearer qa"))

    authorize.assert_awaited_once_with("Bearer qa")
    assert detail["review"]["id"] == str(review_id)
    assert detail["review"]["sitting_id"] == detail["sitting"]["id"] == sitting["id"]
    assert detail["required_skills"] == skills
    assert detail["blankable_skills"] == blankable
    assert set(detail["blankable_skills"]) <= set(detail["required_skills"])


def test_retake_start_section_blocks_second_concurrent(fake_db, svc):
    """Codex P2 (2026-07-13): only one per-sitting clock may run at a time —
    starting a second assigned section while one is in progress is rejected (a
    hidden clock would bleed time / be reaped unseen)."""
    u = uuid4()
    _seed_retake(fake_db, u, ["reading", "writing"])
    s = svc.create_sitting(u, "MOCK-TEST-A")
    svc.start_section(s["id"], u, "writing")          # writing clock running
    with pytest.raises(svc.SittingConflictError):
        svc.start_section(s["id"], u, "reading")      # a 2nd concurrent start
    # re-entering the SAME in-progress section stays idempotent-OK
    assert svc.start_section(s["id"], u, "writing")["writing_started_at"]


def _backdate_sitting(fake, sitting_id, **cols):
    for row in fake.rows("mock_exam_sittings"):
        if row["id"] == sitting_id:
            row.update(cols)


def test_retake_reaper_pages_past_the_postgrest_row_cap(fake_db, svc, monkeypatch):
    """Codex #846 (correct): PostgREST answers with ONE page and no error when a
    query outgrows its row cap. Unpaginated, the exam lookup silently returned
    only the first page once historical retake definitions passed it — so an
    active sitting whose exam id fell off the end was never fetched and never
    finalised. The generated `in.(...)` URL grows without bound too.

    A 1000-row fixture would be slow theatre; shrinking the page size and the id
    chunk proves the drain loop and the chunking instead."""
    monkeypatch.setattr(svc, "_PAGE", 2)
    monkeypatch.setattr(svc, "_ID_CHUNK", 2)

    past = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
    n_exams = 5
    for _ in range(n_exams):
        exam = _seed_exam(fake_db)
        fake_db.table("mock_exams").update({"exam_mode": "retake"}).eq(
            "id", exam["id"]).execute()
        fake_db.seed("mock_exam_sittings", {
            "id": str(uuid4()), "mock_exam_id": exam["id"], "user_id": str(uuid4()),
            "status": "registered", "sealed": True, "assigned_skills": ["writing"],
            "retake_open_until": past,
            "listening_submitted_at": None, "reading_submitted_at": None,
            "writing_submitted_at": None,
            "listening_attempt_id": None, "reading_attempt_id": None,
            "speaking_session_ids": [], "writing_submission": {},
        })

    # Every exam AND every sitting must be reached — a single-page lookup would
    # find at most _PAGE of each, whichever ones sorted first.
    out = svc.reap_expired_retake_sittings()
    assert out["sittings"] == n_exams, out


def test_retake_reaper_collects_expired_started_section(fake_db, svc, wf):
    """PR C: a started section whose per-sitting clock ran out (+grace) is
    collected even though the student's browser never submitted — and the
    sitting finalises on its assigned skill alone."""
    u = uuid4()
    _seed_retake(fake_db, u, ["writing"])
    s = svc.create_sitting(u, "MOCK-TEST-A")
    svc.start_section(s["id"], u, "writing")
    # writing limit = 60min; back-date the start well past limit + grace.
    past = (datetime.now(timezone.utc) - timedelta(seconds=3600 + 120)).isoformat()
    _backdate_sitting(fake_db, s["id"], writing_started_at=past)

    res = svc.reap_expired_retake_sittings(grace_seconds=30)
    assert res["collected"] == 1
    sit = svc.get_sitting(s["id"])
    assert sit["writing_submitted_at"]
    assert sit["status"] == "all_submitted"           # only-assigned skill done
    assert len(fake_db.rows("mock_exam_reviews")) == 1


def test_retake_reaper_batches_orphan_check_and_counts_only_collected(fake_db, svc):
    """One orphan does not count as collected; blank peers share one lookup."""
    orphan_user, blank_user = uuid4(), uuid4()
    exam = _seed_retake(fake_db, orphan_user, ["reading"])
    fake_db.seed("students", {"id": str(uuid4()), "user_id": str(blank_user)})
    fake_db.seed("mock_exam_assignments", {
        "exam_id": exam["id"], "user_id": str(blank_user),
        "skills": ["reading"], "open_from": None, "open_until": None,
    })
    orphan_sitting = svc.create_sitting(orphan_user, "MOCK-TEST-A")
    blank_sitting = svc.create_sitting(blank_user, "MOCK-TEST-A")
    past = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
    for sitting, user in ((orphan_sitting, orphan_user), (blank_sitting, blank_user)):
        svc.start_section(sitting["id"], user, "reading")
        _backdate_sitting(fake_db, sitting["id"], reading_started_at=past)
    fake_db.seed("reading_test_attempts", {
        "id": str(uuid4()), "user_id": str(orphan_user),
        "test_id": exam["reading_test_id"], "status": "in_progress",
        "sitting_id": None,
        "started_at": (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat(),
    })

    real_table = fake_db.table
    orphan_lookups = []
    void_sweep_lookups = []
    def counted_table(name):
        query = real_table(name)
        if name == "reading_test_attempts":
            real_is = query.is_
            def tracked_is(field, value):
                if field == "sitting_id" and value == "null":
                    # Distinguish the orphan check (sitting_id IS NULL) from the
                    # 1129 void-attempt sweep (sitting_id IS NOT NULL).
                    if query._negate_next:
                        void_sweep_lookups.append(name)
                    else:
                        orphan_lookups.append(name)
                return real_is(field, value)
            query.is_ = tracked_is
        return query
    fake_db.table = counted_table
    try:
        out = svc.reap_expired_retake_sittings(grace_seconds=0)
    finally:
        fake_db.table = real_table

    assert out["collected"] == 1
    assert len(orphan_lookups) == 1
    assert len(void_sweep_lookups) == 1
    assert svc.get_sitting(orphan_sitting["id"]).get("reading_submitted_at") is None
    assert svc.get_sitting(blank_sitting["id"])["reading_submitted_at"] is not None


def test_retake_malformed_section_clock_cannot_collect_blank(fake_db, svc):
    user_id = uuid4()
    exam = _seed_retake(fake_db, user_id, ["reading"])
    sitting = svc.create_sitting(user_id, "MOCK-TEST-A")
    svc.start_section(sitting["id"], user_id, "reading")
    _backdate_sitting(fake_db, sitting["id"],
                      reading_started_at="not-a-timestamp",
                      retake_open_until=(datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat())

    result = svc.reap_expired_retake_sittings(grace_seconds=0)
    assert result["collected"] == 0
    assert svc.get_sitting(sitting["id"]).get("reading_submitted_at") is None
    assert svc.get_sitting(sitting["id"])["status"] != "all_submitted"


def test_retake_window_closure_finalizes_never_starter_and_expired_peer(fake_db, svc):
    """A null clock is normal when an assigned section was never opened."""
    never_user, started_user = uuid4(), uuid4()
    future = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
    exam = _seed_retake(fake_db, never_user, ["reading"], open_until=future)
    fake_db.seed("students", {"id": str(uuid4()), "user_id": str(started_user)})
    fake_db.seed("mock_exam_assignments", {
        "exam_id": exam["id"], "user_id": str(started_user),
        "skills": ["reading"], "open_from": None, "open_until": future,
    })
    never = svc.create_sitting(never_user, "MOCK-TEST-A")
    started = svc.create_sitting(started_user, "MOCK-TEST-A")
    svc.start_section(started["id"], started_user, "reading")
    past = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
    closed = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
    _backdate_sitting(fake_db, never["id"], retake_open_until=closed)
    _backdate_sitting(fake_db, started["id"],
                      retake_open_until=closed, reading_started_at=past)

    result = svc.reap_expired_retake_sittings(grace_seconds=0)
    assert result == {"collected": 2, "sittings": 2}
    for user_id, sitting in ((never_user, never), (started_user, started)):
        final = svc.get_sitting(sitting["id"])
        assert final["reading_submitted_at"] is not None
        assert final["status"] == "all_submitted"
        assert svc.live_sitting_for_user(user_id) is None


def test_retake_never_started_orphan_uses_sitting_creation_anchor(fake_db, svc):
    """Preserve a new orphan while a blank peer still releases their seat."""
    user_id, blank_user = uuid4(), uuid4()
    future = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
    exam = _seed_retake(fake_db, user_id, ["reading"], open_until=future)
    fake_db.seed("students", {"id": str(uuid4()), "user_id": str(blank_user)})
    fake_db.seed("mock_exam_assignments", {
        "exam_id": exam["id"], "user_id": str(blank_user),
        "skills": ["reading"], "open_from": None, "open_until": future,
    })
    sitting = svc.create_sitting(user_id, "MOCK-TEST-A")
    blank = svc.create_sitting(blank_user, "MOCK-TEST-A")
    fake_db.seed("reading_test_attempts", {
        "id": str(uuid4()), "user_id": str(user_id),
        "test_id": exam["reading_test_id"], "status": "in_progress",
        "sitting_id": None,
        "started_at": datetime.now(timezone.utc).isoformat(),
    })
    fake_db.seed("reading_test_attempts", {
        "id": str(uuid4()), "user_id": str(blank_user),
        "test_id": exam["reading_test_id"], "status": "in_progress",
        "sitting_id": None,
        "started_at": (datetime.now(timezone.utc) - timedelta(days=1)).isoformat(),
    })
    closed = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
    _backdate_sitting(fake_db, sitting["id"], retake_open_until=closed)
    _backdate_sitting(fake_db, blank["id"], retake_open_until=closed)

    assert svc.reap_expired_retake_sittings(grace_seconds=0)["collected"] == 1
    assert svc.get_sitting(sitting["id"]).get("reading_submitted_at") is None
    assert svc.get_sitting(blank["id"])["status"] == "all_submitted"
    assert svc.live_sitting_for_user(blank_user) is None


def test_retake_reaper_skips_section_still_in_time(fake_db, svc):
    u = uuid4()
    _seed_retake(fake_db, u, ["writing"])
    s = svc.create_sitting(u, "MOCK-TEST-A")
    svc.start_section(s["id"], u, "writing")           # just started — plenty of time
    assert svc.reap_expired_retake_sittings(grace_seconds=30)["collected"] == 0
    assert not svc.get_sitting(s["id"]).get("writing_submitted_at")


def test_retake_reaper_finalizes_past_window(fake_db, svc):
    """Once the availability window closes, an unstarted assigned section is
    collected so the sitting finalises (student never came back)."""
    u = uuid4()
    future = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
    _seed_retake(fake_db, u, ["writing"], open_until=future)
    s = svc.create_sitting(u, "MOCK-TEST-A")           # entered in-window
    past = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
    _backdate_sitting(fake_db, s["id"], retake_open_until=past)   # window now closed

    assert svc.reap_expired_retake_sittings()["collected"] == 1
    sit = svc.get_sitting(s["id"])
    assert sit["writing_submitted_at"]
    assert sit["status"] == "all_submitted"


def test_retake_reaper_ignores_sequential_sittings(fake_db, svc):
    _seed_exam(fake_db, speaking=False)                # sequential (no assigned_skills)
    s = svc.create_sitting(uuid4(), "MOCK-TEST-A")
    assert not s.get("assigned_skills")
    assert svc.reap_expired_retake_sittings()["collected"] == 0


def test_retake_reaper_reconciles_fully_stamped_orphan(fake_db, svc, wf):
    """Codex P2 (2026-07-13): a prior pass stamped every assigned section but
    died before finalising (e.g. a grade write raised after submitted_at). The
    next sweep must re-run the terminal transition, not `continue` past a
    fully-stamped sitting and strand it with no review."""
    u = uuid4()
    _seed_retake(fake_db, u, ["writing"])
    s = svc.create_sitting(u, "MOCK-TEST-A")
    svc.start_section(s["id"], u, "writing")
    # Simulate the crash aftermath: writing IS stamped submitted, but the sitting
    # is still lrw_in_progress and NO review was ever created.
    _backdate_sitting(fake_db, s["id"],
                      writing_submitted_at=datetime.now(timezone.utc).isoformat(),
                      status="lrw_in_progress")
    assert not fake_db.rows("mock_exam_reviews")

    svc.reap_expired_retake_sittings()
    assert svc.get_sitting(s["id"])["status"] == "all_submitted"
    assert len(fake_db.rows("mock_exam_reviews")) == 1


def test_compute_overall_pure():
    from services import mock_review_workflow as wf
    assert wf.compute_overall(
        {"listening": 8.0, "reading": 8.0, "writing": 7.0, "speaking": 7.0}) == 7.5
    # mean 7.25 → IELTS rounds .25 UP → 7.5
    assert wf.compute_overall(
        {"listening": 7.0, "reading": 7.0, "writing": 7.0, "speaking": 8.0}) == 7.5
    # LRW-only: mean of 3 skills, IELTS-rounded
    assert wf.compute_overall(
        {"listening": 7.0, "reading": 6.0, "writing": 6.0},
        skills=("listening", "reading", "writing")) == 6.5


# ── endpoint seal helper (the guarantee the domain endpoints rely on) ──


def test_listening_endpoint_seal_helper(monkeypatch):
    """The listening submit/result/review endpoints gate on _mock_sealed. Pin it:
    no sitting_id → not sealed; sitting_id + is_sealed True → sealed."""
    from routers import listening
    monkeypatch.setattr(
        "services.mock_exam_service.is_sealed",
        lambda sid: str(sid) == "sealed-one",
    )
    assert listening._mock_sealed({"sitting_id": None}) is False
    assert listening._mock_sealed({}) is False
    assert listening._mock_sealed({"sitting_id": "sealed-one"}) is True
    assert listening._mock_sealed({"sitting_id": "other"}) is False


# ── Writing band blankable when it cannot be computed (2026-07-15) ────
#
# 5 of 15 production reviews were unsaveable here: required_skills demands
# writing, but sync_writing_band_for_essay only computes a band when BOTH tasks
# carry one. No essays / one ungraded / one skipped → no band to give, and the
# whole sitting was stuck. The student still gets the graded task's feedback.

def _seed_writing_case(fake_db, t1_band=None, t2_band=None, stamp_ids=True):
    fake_db.seed("mock_exam_sittings", {
        "id": "sit-w", "mock_exam_id": "ex-1", "status": "submitted", "user_id": "u-w",
        "essay_task1_id": "e1" if stamp_ids else None,
        "essay_task2_id": "e2" if stamp_ids else None,
    })
    if t1_band is not None:
        fake_db.seed("writing_feedback_current", {"essay_id": "e1", "overall_band_score": t1_band})
    if t2_band is not None:
        fake_db.seed("writing_feedback_current", {"essay_id": "e2", "overall_band_score": t2_band})


def test_writing_blankable_when_no_essays_at_all(fake_db, svc, wf):
    _seed_writing_case(fake_db, stamp_ids=False)
    assert "writing" in wf._unconvertible_skills("sit-w")


def test_writing_blankable_when_only_one_task_is_graded(fake_db, svc, wf):
    """The exact production shape: T1 graded, T2 held pending (too short)."""
    _seed_writing_case(fake_db, t1_band=7.0, t2_band=None)
    assert "writing" in wf._unconvertible_skills("sit-w")
    assert wf._writing_band_derivable("sit-w") is False


def test_writing_NOT_blankable_once_both_tasks_carry_a_band(fake_db, svc, wf):
    """Mirrors sync_writing_band_for_essay's own precondition — if it would
    compute a band, the examiner must not skip it."""
    _seed_writing_case(fake_db, t1_band=6.0, t2_band=7.0)
    assert "writing" not in wf._unconvertible_skills("sit-w")
    assert wf._writing_band_derivable("sit-w") is True


def test_writing_blank_leaves_the_overall_blank_and_saves(fake_db, svc, wf, monkeypatch):
    """The point of the change: the sitting becomes saveable, the bands that DO
    exist are kept, and the overall is blank rather than a mean over a hole."""
    admin = "admin-1"
    _seed_writing_case(fake_db, t1_band=7.0, t2_band=None)
    fake_db.seed("mock_exam_reviews", {"id": "rv-w", "sitting_id": "sit-w", "status": "claimed",
                                       "claimed_by": admin, "final_bands": {}, "ai_draft": {},
                                       "retest_flags": {}})
    monkeypatch.setattr(wf, "_required_skills", lambda _s: ("listening", "reading", "writing"))
    monkeypatch.setattr(wf, "_unconvertible_skills", lambda _s: {"writing"})

    out = wf.save_final_bands("rv-w", admin, {"listening": 6.0, "reading": 6.5})

    fb = out["final_bands"]
    assert "writing" not in fb
    assert fb["listening"] == 6.0 and fb["reading"] == 6.5
    assert fb["overall"] is None
    assert out["status"] == "reviewed"


# ── Release gate vs a blank Writing band (2026-07-15) ─────────────────
#
# #783 let an uncomputable Writing band be left blank, but the release gate still
# refused to publish while an essay was unresolved — so abe94da8 sat 'reviewed'
# and unpublishable over a skill it was never scored on. The gate exists to stop a
# BAND reaching the student with no chữa bài; with no band there is nothing to
# protect.

def _seed_release(fake_db, admin, final_bands):
    fake_db.seed("mock_exams", {"id": "ex-1", "exam_mode": "sequential"})
    fake_db.seed("mock_exam_sittings", {"id": "sit-r", "mock_exam_id": "ex-1",
                                        "status": "submitted", "user_id": "u-r",
                                        "sealed": True, "needs_retest": False})
    fake_db.seed("mock_exam_reviews", {"id": "rv-r", "sitting_id": "sit-r",
                                       "status": "reviewed", "claimed_by": admin,
                                       "final_bands": final_bands, "ai_draft": {},
                                       "retest_flags": {}})


def test_release_allowed_when_the_writing_band_is_blank(fake_db, svc, wf, monkeypatch):
    """The production shape: L/R banded, Writing blank, Task 1 still pending."""
    admin = "admin-1"
    _seed_release(fake_db, admin, {"listening": 4.0, "reading": 3.5, "overall": None})
    monkeypatch.setattr(wf, "_writing_pending_tasks", lambda _s: ["Task 1"])

    wf.release_results("rv-r", admin)

    sit = next(s for s in fake_db.rows("mock_exam_sittings") if s["id"] == "sit-r")
    assert sit["status"] == "released" and sit["sealed"] is False


def test_release_still_blocked_when_a_writing_band_IS_published(fake_db, svc, wf, monkeypatch):
    """The gate's whole point — a band with no chữa bài behind it stays blocked."""
    admin = "admin-1"
    _seed_release(fake_db, admin, {"listening": 6.0, "reading": 6.5, "writing": 6.0, "overall": 6.0})
    monkeypatch.setattr(wf, "_writing_pending_tasks", lambda _s: ["Task 2"])

    with pytest.raises(wf.ConflictError, match="Task 2"):
        wf.release_results("rv-r", admin)

    sit = next(s for s in fake_db.rows("mock_exam_sittings") if s["id"] == "sit-r")
    assert sit["sealed"] is True


def test_release_not_gated_at_all_when_writing_is_resolved(fake_db, svc, wf, monkeypatch):
    admin = "admin-1"
    _seed_release(fake_db, admin, {"listening": 6.0, "reading": 6.5, "writing": 6.0, "overall": 6.0})
    monkeypatch.setattr(wf, "_writing_pending_tasks", lambda _s: [])
    wf.release_results("rv-r", admin)
    sit = next(s for s in fake_db.rows("mock_exam_sittings") if s["id"] == "sit-r")
    assert sit["sealed"] is False


# ── Bulk nhận / chốt band (2026-07-16) ────────────────────────────────
#
# The pipeline is queued → claimed → reviewed → released, and #778 gave only the
# last hop a bulk action. A 13-student class still cost 13 claims and 13 saves by
# hand, which is what the admin actually complained about.


def _seed_bulk(fake_db, sid, rid, admin, status="queued", claimed_by=None,
               ai_draft=None, final_bands=None, speaking=False):
    fake_db.seed("mock_exams", {"id": "ex-" + sid, "exam_mode": "sequential",
                                "listening_test_id": "lt-1", "reading_test_id": "rt-1",
                                "speaking_topic_set": "ts-1" if speaking else None})
    fake_db.seed("mock_exam_sittings", {"id": sid, "mock_exam_id": "ex-" + sid,
                                        "status": "submitted", "user_id": "u-" + sid,
                                        "sealed": True, "needs_retest": False})
    fake_db.seed("mock_exam_reviews", {
        "id": rid, "sitting_id": sid, "status": status,
        "claimed_by": (claimed_by if claimed_by is not None
                       else (None if status == "queued" else admin)),
        "final_bands": final_bands if final_bands is not None else {},
        # What assemble_ai_draft persists at review creation: L/R off the
        # attempt's Cambridge-table band_estimate, Writing rolled up later from
        # the two admin-reviewed essays.
        "ai_draft": ai_draft if ai_draft is not None else {
            "listening": {"raw": 30, "band": 7.0},
            "reading": {"raw": 27, "band": 6.5},
            "writing": {"band": 6.0},
        },
        "retest_flags": {},
    })


def test_bulk_claim_takes_only_queued_and_names_every_refusal(fake_db, svc, wf):
    """claim() only takes a 'queued' row, so the bulk action cannot lift another
    admin's review — and a batch that refused something must say which one."""
    admin = "admin-1"
    _seed_bulk(fake_db, "sit-q", "rv-q", admin, status="queued")
    _seed_bulk(fake_db, "sit-mine", "rv-mine", admin, status="claimed")
    _seed_bulk(fake_db, "sit-other", "rv-other", admin, status="claimed", claimed_by="admin-2")

    out = wf.bulk_claim_sittings(["sit-q", "sit-mine", "sit-other", "sit-ghost"], admin)

    assert out["claimed"] == ["sit-q"]
    reasons = {s["sitting_id"]: s["reason"] for s in out["skipped"]}
    assert set(reasons) == {"sit-mine", "sit-other", "sit-ghost"}
    assert "Admin khác" in reasons["sit-other"]
    assert "hồ sơ duyệt" in reasons["sit-ghost"]
    # the claimed one really is claimed, and the other admin's row is untouched
    rv = next(r for r in fake_db.rows("mock_exam_reviews") if r["id"] == "rv-q")
    assert rv["status"] == "claimed" and rv["claimed_by"] == admin
    other = next(r for r in fake_db.rows("mock_exam_reviews") if r["id"] == "rv-other")
    assert other["claimed_by"] == "admin-2"


def test_bulk_claim_one_bad_sitting_does_not_sink_the_batch(fake_db, svc, wf, monkeypatch):
    admin = "admin-1"
    _seed_bulk(fake_db, "sit-a", "rv-a", admin)
    _seed_bulk(fake_db, "sit-b", "rv-b", admin)
    real = wf.claim

    def boom(review_id, admin_id):
        if str(review_id) == "rv-a":
            raise RuntimeError("kaboom")
        return real(review_id, admin_id)

    monkeypatch.setattr(wf, "claim", boom)
    out = wf.bulk_claim_sittings(["sit-a", "sit-b"], admin)
    assert out["claimed"] == ["sit-b"]
    assert out["skipped"][0]["sitting_id"] == "sit-a"


def test_bulk_save_bands_uses_the_values_the_console_would_prefill(fake_db, svc, wf):
    """The client posts no bands — the server re-derives the same L/R/W the form
    pre-fills, and save_final_bands still recomputes the overall itself."""
    admin = "admin-1"
    _seed_bulk(fake_db, "sit-1", "rv-1", admin, status="claimed")

    out = wf.bulk_save_final_bands(["sit-1"], admin)

    assert out["saved"] == ["sit-1"] and out["skipped"] == []
    rv = next(r for r in fake_db.rows("mock_exam_reviews") if r["id"] == "rv-1")
    assert rv["status"] == "reviewed"
    assert rv["final_bands"]["listening"] == 7.0
    assert rv["final_bands"]["reading"] == 6.5
    assert rv["final_bands"]["writing"] == 6.0
    # overall is the verified mean, computed server-side — never posted
    assert rv["final_bands"]["overall"] == 6.5


def test_bulk_save_bands_never_signs_off_a_band_it_cannot_derive(fake_db, svc, wf):
    """Speaking has NO draft source (assemble_ai_draft never touches it), so a
    Speaking exam must land in `skipped` — not be signed off with a number no
    examiner chose. This is the whole safety of the feature."""
    admin = "admin-1"
    _seed_bulk(fake_db, "sit-s", "rv-s", admin, status="claimed", speaking=True)

    out = wf.bulk_save_final_bands(["sit-s"], admin)

    assert out["saved"] == []
    assert "Speaking" in out["skipped"][0]["reason"]
    rv = next(r for r in fake_db.rows("mock_exam_reviews") if r["id"] == "rv-s")
    assert rv["status"] == "claimed"          # untouched, still awaiting a human
    assert rv["final_bands"] == {}


def test_bulk_save_bands_never_overwrites_a_band_the_examiner_typed(fake_db, svc, wf):
    """A saved final band is an examiner's own judgement; the draft is a
    suggestion. Bulk must not quietly replace the first with the second."""
    admin = "admin-1"
    _seed_bulk(fake_db, "sit-1", "rv-1", admin, status="claimed",
               final_bands={"writing": 7.5})

    wf.bulk_save_final_bands(["sit-1"], admin)

    rv = next(r for r in fake_db.rows("mock_exam_reviews") if r["id"] == "rv-1")
    assert rv["final_bands"]["writing"] == 7.5      # kept, not reset to the 6.0 draft


def test_bulk_save_bands_skips_unclaimed_and_released_rows(fake_db, svc, wf):
    admin = "admin-1"
    _seed_bulk(fake_db, "sit-q", "rv-q", admin, status="queued")
    _seed_bulk(fake_db, "sit-r", "rv-r", admin, status="released",
               final_bands={"listening": 7.0, "reading": 6.5, "writing": 6.0, "overall": 6.5})

    out = wf.bulk_save_final_bands(["sit-q", "sit-r"], admin)

    assert out["saved"] == []
    reasons = {s["sitting_id"]: s["reason"] for s in out["skipped"]}
    assert "Chưa nhận" in reasons["sit-q"]
    assert "Đã công bố" in reasons["sit-r"]
    assert "thu hồi" not in reasons["sit-r"].lower()
    assert "kết quả không đổi được nữa." in reasons["sit-r"]


def test_bulk_save_bands_will_not_band_another_admins_review(fake_db, svc, wf):
    """save_final_bands filters the UPDATE on claimed_by — the loop must report
    that as a refusal, not swallow it into a success count."""
    admin = "admin-1"
    _seed_bulk(fake_db, "sit-o", "rv-o", admin, status="claimed", claimed_by="admin-2")

    out = wf.bulk_save_final_bands(["sit-o"], admin)

    assert out["saved"] == []
    assert "admin khác" in out["skipped"][0]["reason"]
    rv = next(r for r in fake_db.rows("mock_exam_reviews") if r["id"] == "rv-o")
    assert rv["status"] == "claimed" and rv["final_bands"] == {}


# ── Bulk routes are scoped to the exam in the path (Codex, PR #787) ────
#
# The path's exam_id is the admin's stated scope. A sitting from outside it did
# not come from this roster — it came from a stale tab or a hand-made call, and
# a per-exam action must not reach into another exam's work. writing/bulk-grade
# has always enforced this; the bulk claim/band/release routes did not.


def _seed_two_exams(fake_db):
    for sid, exam in (("sit-mine", "ex-1"), ("sit-foreign", "ex-2")):
        fake_db.seed("mock_exam_sittings", {"id": sid, "mock_exam_id": exam,
                                            "status": "submitted", "user_id": "u-" + sid})


def test_sittings_in_exam_returns_only_this_exams_sittings(fake_db, svc):
    _seed_two_exams(fake_db)
    assert svc.sittings_in_exam("ex-1", ["sit-mine", "sit-foreign"]) == {"sit-mine"}
    assert svc.sittings_in_exam("ex-2", ["sit-mine", "sit-foreign"]) == {"sit-foreign"}
    # an id that exists nowhere is nobody's
    assert svc.sittings_in_exam("ex-1", ["sit-ghost"]) == set()
    # no ids → no query, no rows
    assert svc.sittings_in_exam("ex-1", []) == set()


def test_scope_to_exam_reports_the_stray_rather_than_dropping_it(fake_db, svc):
    """A bulk action handed an id it will not act on must SAY so — silently
    dropping it would report success over a student nobody touched."""
    from routers import admin_mock_exams as r

    _seed_two_exams(fake_db)
    ids, foreign = r._scope_to_exam("ex-1", ["sit-mine", "sit-foreign"])

    assert ids == ["sit-mine"]
    assert foreign == [{"sitting_id": "sit-foreign", "reason": "Không thuộc đề này."}]


def test_every_bulk_route_scopes_to_its_exam_id():
    """The finding was not "the helper is wrong" — it was "the route ignores
    exam_id entirely". A correct helper nobody calls fixes nothing, so pin the
    call site of all three bulk routes, including bulk-release, which has had the
    gap since #778 and is the one that PUBLISHES to real students."""
    import inspect

    from routers import admin_mock_exams as r

    for route in (r.bulk_claim, r.bulk_final_bands, r.bulk_release):
        src = inspect.getsource(route)
        assert "_scope_to_exam(exam_id" in src, f"{route.__name__} ignores exam_id"
        # and the strays it found must reach the caller, not be dropped
        assert 'out["skipped"] = out["skipped"] + foreign' in src, (
            f"{route.__name__} drops out-of-exam ids silently"
        )


def test_the_sweep_loads_its_exam_once_however_big_the_class(fake_db, svc):
    """Codex #851 (correct, P2): the scope guard added a per-sitting exam
    lookup to a timer-driven background sweep, on top of the one the terminal
    check already did. Every row in a sweep resolves to the SAME exam, so the
    cost was pure N+1 — a class of 30 paid 60 round-trips inside a task with a
    finite execution window, and a sweep that runs out of window leaves papers
    uncollected. The query count must not grow with the class."""
    def lookups_for(class_size, code):
        exam = _seed_exam(fake_db)
        fake_db.table("mock_exams").update({"code": code}).eq(
            "id", exam["id"]).execute()
        for _ in range(class_size):
            svc.create_sitting(uuid4(), code)
        svc.advance_section(exam["id"], "admin-1")        # → listening
        calls = []
        attempt_calls = []
        real = svc.get_published_exam_by_id
        real_table = fake_db.table
        svc.get_published_exam_by_id = lambda eid: (calls.append(str(eid)), real(eid))[1]
        def counted_table(name):
            if name == "listening_test_attempts":
                attempt_calls.append(name)
            return real_table(name)
        fake_db.table = counted_table
        try:
            assert svc._force_collect_section(exam["id"], "listening") == class_size
        finally:
            svc.get_published_exam_by_id = real
            fake_db.table = real_table
        return len(calls), len(attempt_calls)

    # The number itself is an implementation detail (the sweep's own snapshot
    # plus the janitor's); what must hold is that it does not track the class.
    small, big = lookups_for(3, 'MOCK-SMALL'), lookups_for(9, 'MOCK-BIG')
    assert small == big, (
        f"{small} lookups for 3 students but {big} for 9 — the sweep is back to N+1")
    assert small[1] == 1, "blank sittings need one batched attempt lookup"


def test_the_reaper_does_not_reload_the_exam_it_already_holds(fake_db, svc, monkeypatch):
    """Same guarantee on the retake path, where the reaper sweeps MANY exams and
    already keys its own snapshot by exam id."""
    exam = _seed_exam(fake_db)
    fake_db.table("mock_exams").update({"exam_mode": "retake"}).eq(
        "id", exam["id"]).execute()
    for _ in range(4):
        u = str(uuid4())
        fake_db.seed("mock_exam_assignments", {
            "id": str(uuid4()), "exam_id": exam["id"], "user_id": u,
            "skills": ["writing"], "open_from": None,
            "open_until": _WINDOW["open_until"],
        })
        s = svc.create_sitting(u, "MOCK-TEST-A")
        # window shut → every assigned section is due for collection
        fake_db.table("mock_exam_sittings").update(
            {"retake_open_until": "2020-01-01T00:00:00+00:00"}).eq(
            "id", s["id"]).execute()

    calls = []
    real = svc.get_published_exam_by_id
    monkeypatch.setattr(svc, "get_published_exam_by_id",
                        lambda eid: (calls.append(str(eid)), real(eid))[1])

    out = svc.reap_expired_retake_sittings()
    assert out["collected"] == 4
    assert len(calls) <= 1, (
        f"{len(calls)} exam lookups — the reaper is re-fetching an exam it holds")


def test_the_advance_write_itself_refuses_a_retake_row(fake_db, svc):
    """Codex #851 (correct, P2): advance_section checks the mode, then
    _advance_from re-reads and writes. exam_mode is admin-writable, so a PATCH
    landing inside that gap let a request that was accepted as sequential
    advance an exam that had BECOME a retake. Staged by handing the guard a
    stale sequential snapshot while the row is already retake: the write itself
    must refuse."""
    exam = _seed_exam(fake_db)
    stale = dict(svc.get_published_exam_by_id(exam["id"]))   # exam_mode absent → sequential
    fake_db.table("mock_exams").update({"exam_mode": "retake"}).eq(
        "id", exam["id"]).execute()

    # The guard sees sequential (the snapshot taken before the flip); only the
    # compare-and-set can still catch it.
    #
    # NOT monkeypatch.setattr + undo(): pytest hands the test and the fixtures
    # ONE monkeypatch instance, and fake_db uses it to patch supabase_admin —
    # undoing here restores the REAL client and the assertions below go to the
    # network. Save and restore just this attribute.
    real = svc.get_published_exam_by_id
    svc.get_published_exam_by_id = lambda eid, _s=stale: dict(_s)
    try:
        with pytest.raises(svc.SittingConflictError):
            svc._advance_from(exam["id"], "admin-1", "not_started")
    finally:
        svc.get_published_exam_by_id = real

    fresh = svc.get_published_exam_by_id(exam["id"])
    assert fresh["active_section"] == "not_started", (
        "a retake exam was advanced through the sequential state machine")
    assert fresh.get("listening_started_at") is None


def test_a_mode_flip_is_reported_as_a_mode_flip(fake_db, svc, monkeypatch):
    """The lost compare-and-set has two causes now. Blaming a mode change on
    'someone else advanced' sends the admin looking for a second invigilator
    who does not exist."""
    exam = _seed_exam(fake_db)
    stale = dict(svc.get_published_exam_by_id(exam["id"]))
    fake_db.table("mock_exams").update({"exam_mode": "retake"}).eq(
        "id", exam["id"]).execute()
    real = svc.get_published_exam_by_id
    seen = {"n": 0}

    def stale_once(eid):
        # stale for the guard, truthful for the post-failure diagnosis
        seen["n"] += 1
        return dict(stale) if seen["n"] == 1 else real(eid)

    monkeypatch.setattr(svc, "get_published_exam_by_id", stale_once)
    with pytest.raises(svc.SittingConflictError) as ei:
        svc._advance_from(exam["id"], "admin-1", "not_started")
    assert "test lại" in str(ei.value), str(ei.value)


# ── Stranded sittings: the paper is all in, finalisation never landed ──
#
# Codex #853 (correct, P1). Collecting is a stamp, then a status write, then a
# review insert — three calls, no transaction. A failure between them leaves a
# row that NOTHING can reach afterwards: _force_collect_section selects only
# NULL stamps, _collect_section_for_sitting returns early on a stamped row, and
# _reconcile_terminal used to bail on the status. Not the student (their section
# is stamped), not the sweep, not the admin. Result released to nobody, ever.


def _stall_after_stamp(svc, fake_db, sit_id, *, at):
    """Run the writing sweep with `at` blown up — the real failure window."""
    real = getattr(svc, at)
    setattr(svc, at, lambda *a, **k: (_ for _ in ()).throw(RuntimeError("boom")))
    try:
        svc._collect_section_for_sitting(svc.get_sitting(sit_id), "writing")
    finally:
        setattr(svc, at, real)


def _writing_only_sitting(fake_db, svc):
    exam = _seed_exam(fake_db, listening=False, reading=False)
    u = uuid4()
    sit = svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")            # → writing
    return exam, sit


def test_shape_A_a_stalled_status_write_is_repaired(fake_db, svc):
    """The stamp landed, the status write did not — the row still reads
    lrw_in_progress with every section in. Seeded as the end state, because
    that is what an operator actually finds; how it got there does not change
    the fact that nothing reaches it."""
    exam, sit = _writing_only_sitting(fake_db, svc)
    svc._collect_section_for_sitting(svc.get_sitting(sit["id"]), "writing")
    fake_db.tables["mock_exam_reviews"].clear()
    fake_db.table("mock_exam_sittings").update(
        {"status": "lrw_in_progress"}).eq("id", sit["id"]).execute()

    row = svc.get_sitting(sit["id"])
    assert row["writing_submitted_at"] is not None, "precondition: the paper IS in"

    assert svc.reconcile_stalled_sittings(exam["id"])["repaired"] == 1
    assert svc.get_sitting(sit["id"])["status"] == "all_submitted"
    assert len(fake_db.rows("mock_exam_reviews")) == 1


def test_shape_B_a_stalled_reconcile_is_repaired(fake_db, svc):
    """The real failure window, run for real: the sweep stamps, flips to
    lrw_submitted, and the reconcile blows up. #853 deliberately keeps the stamp
    (clearing it strands the row worse) — which only holds up if something can
    still finish the job."""
    exam, sit = _writing_only_sitting(fake_db, svc)
    _stall_after_stamp(svc, fake_db, sit["id"], at="_reconcile_terminal")

    row = svc.get_sitting(sit["id"])
    assert row["writing_submitted_at"] is not None
    assert row["status"] == "lrw_submitted"
    assert len(fake_db.rows("mock_exam_reviews")) == 0

    assert svc.reconcile_stalled_sittings(exam["id"])["repaired"] == 1
    assert svc.get_sitting(sit["id"])["status"] == "all_submitted"
    assert len(fake_db.rows("mock_exam_reviews")) == 1


def test_shape_C_a_terminal_row_with_no_review_is_repaired(fake_db, svc):
    """The worst one: status reached all_submitted but the review insert failed.
    _reconcile_terminal did not come back from all_submitted, so the sitting was
    finished as far as the state machine knew and absent from the admin queue."""
    exam, sit = _writing_only_sitting(fake_db, svc)
    import services.mock_review_workflow as wf_mod
    real = wf_mod.create_review
    wf_mod.create_review = lambda *a, **k: (_ for _ in ()).throw(RuntimeError("boom"))
    try:
        svc._collect_section_for_sitting(svc.get_sitting(sit["id"]), "writing")
    finally:
        wf_mod.create_review = real

    assert svc.get_sitting(sit["id"])["status"] == "all_submitted"
    assert len(fake_db.rows("mock_exam_reviews")) == 0, "precondition: no review"

    assert svc.reconcile_stalled_sittings(exam["id"])["repaired"] == 1
    assert len(fake_db.rows("mock_exam_reviews")) == 1
    assert svc.get_sitting(sit["id"])["status"] == "all_submitted", "never downgraded"


def test_shape_D_speaking_is_in_but_the_row_never_moved(fake_db, svc):
    """Same three-call gap on the Speaking path: the stamp is in, the transition
    out of speaking_pending is not."""
    exam = _seed_exam(fake_db, speaking=True, listening=False, reading=False)
    u = uuid4()
    sit = svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")            # → writing
    svc._collect_section_for_sitting(svc.get_sitting(sit["id"]), "writing")
    assert svc.get_sitting(sit["id"])["status"] == "speaking_pending"

    # Speaking lands, but the reconcile that should follow it never ran.
    fake_db.table("mock_exam_sittings").update(
        {"speaking_completed_at": "2026-07-26T00:00:00+00:00"}).eq(
        "id", sit["id"]).execute()

    assert svc.reconcile_stalled_sittings(exam["id"])["repaired"] == 1
    assert svc.get_sitting(sit["id"])["status"] == "all_submitted"
    assert len(fake_db.rows("mock_exam_reviews")) == 1


def test_a_healthy_exam_is_left_completely_alone(fake_db, svc):
    """The janitor runs on a timer and after every sweep, so it must be a no-op
    on healthy data — including the two states that LOOK stalled: a terminal
    row already queued for review, and a row genuinely waiting on Speaking."""
    exam = _seed_exam(fake_db, speaking=True, listening=False, reading=False)
    waiting = svc.create_sitting(uuid4(), "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")            # → writing
    svc._collect_section_for_sitting(svc.get_sitting(waiting["id"]), "writing")
    assert svc.get_sitting(waiting["id"])["status"] == "speaking_pending"

    done = svc.create_sitting(uuid4(), "MOCK-TEST-A")
    svc._collect_section_for_sitting(svc.get_sitting(done["id"]), "writing")
    fake_db.table("mock_exam_sittings").update(
        {"speaking_completed_at": "2026-07-26T00:00:00+00:00"}).eq(
        "id", done["id"]).execute()
    svc._reconcile_terminal(done["id"])
    assert svc.get_sitting(done["id"])["status"] == "all_submitted"
    assert len(fake_db.rows("mock_exam_reviews")) == 1

    assert svc.reconcile_stalled_sittings(exam["id"])["repaired"] == 0
    assert len(fake_db.rows("mock_exam_reviews")) == 1, "no duplicate review"
    assert svc.get_sitting(waiting["id"])["status"] == "speaking_pending", (
        "a student still owing Speaking must not be finalised behind their back")


def test_a_review_lookup_failure_does_not_re_drive_healthy_sittings(fake_db, svc):
    """'Which terminal rows already have a review' decides what gets touched. If
    that lookup fails, reading it as 'none of them do' would re-drive every
    healthy finished sitting on the platform."""
    exam = _seed_exam(fake_db, listening=False, reading=False)
    s = svc.create_sitting(uuid4(), "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")
    svc._collect_section_for_sitting(svc.get_sitting(s["id"]), "writing")
    assert svc.get_sitting(s["id"])["status"] == "all_submitted"

    real_paged = svc._paged
    calls = {"n": 0}

    def flaky(build):
        calls["n"] += 1
        if calls["n"] > 1:                # the sittings page is fine, reviews blow up
            raise RuntimeError("postgrest down")
        return real_paged(build)

    svc._paged = flaky
    try:
        assert svc.reconcile_stalled_sittings(exam["id"])["repaired"] == 0
    finally:
        svc._paged = real_paged


def test_every_sweep_settles_what_an_earlier_one_stranded(fake_db, svc):
    """The wiring, not just the function: a stranded row is invisible to the
    next sweep's own query, so pressing 'Thu bài'/'Thu lại' has to repair it as
    a side effect or nothing an admin can press ever will."""
    exam, sit = _writing_only_sitting(fake_db, svc)
    _stall_after_stamp(svc, fake_db, sit["id"], at="_reconcile_terminal")
    assert len(fake_db.rows("mock_exam_reviews")) == 0

    # The sweep's own query finds NOTHING to collect — the stamp is already
    # there — yet the sitting must still come out finalised.
    assert svc._force_collect_section(exam["id"], "writing") == 0
    assert svc.get_sitting(sit["id"])["status"] == "all_submitted"
    assert len(fake_db.rows("mock_exam_reviews")) == 1


def test_the_reaper_settles_stranded_sequential_sittings_too(fake_db, svc):
    """A sequential exam has no timer of its own. If the reaper's janitor pass
    were scoped to the retake rows it just swept, a stranded classroom sitting
    would wait for an admin who has no reason to press anything again."""
    exam, sit = _writing_only_sitting(fake_db, svc)
    _stall_after_stamp(svc, fake_db, sit["id"], at="_reconcile_terminal")

    svc.reap_expired_retake_sittings()
    assert svc.get_sitting(sit["id"])["status"] == "all_submitted"
    assert len(fake_db.rows("mock_exam_reviews")) == 1


# ── Retake: a skill you are assigned must be a skill you can OPEN ──────
#
# The skills come off the SOURCE exam's retest flags but are sat on the TARGET
# exam, and nothing tied the two together. Assigning Listening on a retake exam
# with no listening_test_id gave the student a "Bắt đầu Listening" button that
# stamped their per-section clock and then loaded an iframe with `id=undefined`:
# the time drained against a blank panel, the reaper collected the empty paper,
# and a band was computed from it.


def _retake_exam(fake_db, svc, **kw):
    exam = _seed_exam(fake_db, **kw)
    fake_db.table("mock_exams").update({"exam_mode": "retake"}).eq(
        "id", exam["id"]).execute()
    return exam


def test_assigning_a_skill_the_exam_has_no_paper_for_is_refused(fake_db, svc):
    """Loud and whole-request. It is a SETUP mistake — the target exam is
    missing a test — so it hits every student flagged for that skill at once,
    and the admin can only fix it if they are told which skill."""
    from services import mock_exam_assignment_service as a
    exam = _retake_exam(fake_db, svc, listening=False)     # reading + writing only
    with pytest.raises(a.UnservableSkillError) as ei:
        a.assign(exam["id"], [{
            "user_id": str(uuid4()), "skills": ["listening"], **_WINDOW,
        }], created_by=str(uuid4()))
    assert "Listening" in str(ei.value)
    assert not fake_db.rows("mock_exam_assignments"), (
        "nothing may be written when the batch is refused")


def test_the_servable_skills_of_the_batch_still_go_through(fake_db, svc):
    """A retake exam that HAS the paper assigns exactly as before — the guard
    must not become a reason students stop being assigned."""
    from services import mock_exam_assignment_service as a
    exam = _retake_exam(fake_db, svc)                      # listening + reading + writing prompt
    fake_db.table("mock_exams").update({
        "writing_task1_prompt_id": str(uuid4()),
    }).eq("id", exam["id"]).execute()
    u = str(uuid4())
    res = a.assign(exam["id"], [{
        "user_id": u, "skills": ["listening", "writing"], **_WINDOW,
    }], created_by=str(uuid4()))
    assert res["assigned"] == [u]
    assert fake_db.rows("mock_exam_assignments")[0]["skills"] == ["listening", "writing"]


def test_promptless_retake_refuses_new_writing_but_keeps_servable(fake_db, svc):
    """D-1654 (1261): a new Writing assignment on a promptless retake exam is
    refused with UnservableSkillError, while servable_skills() keeps 'writing'
    so learners assigned before the guard can still open the section."""
    from services import mock_exam_assignment_service as a
    exam = _retake_exam(fake_db, svc, listening=False, reading=False)
    u_new = str(uuid4())
    with pytest.raises(a.UnservableSkillError, match="Writing"):
        a.assign(exam["id"], [{
            "user_id": u_new, "skills": ["writing"], **_WINDOW,
        }], created_by=str(uuid4()))
    assert fake_db.rows("mock_exam_assignments") == []
    assert "writing" in a.servable_skills(exam)

    u_old = str(uuid4())
    fake_db.seed("mock_exam_assignments", {
        "id": str(uuid4()), "exam_id": exam["id"], "user_id": u_old,
        "skills": ["writing"], "open_from": None,
        "open_until": _WINDOW["open_until"],
    })
    sit = svc.create_sitting(u_old, "MOCK-TEST-A")
    svc.start_section(sit["id"], u_old, "writing")
    assert svc.get_sitting(sit["id"])["writing_started_at"] is not None


def test_a_student_cannot_start_a_section_the_exam_cannot_render(fake_db, svc):
    """Second layer, for the assignments made BEFORE the check existed — and for
    an exam that loses a test to a later PATCH. The clock must not start."""
    exam = _retake_exam(fake_db, svc, listening=False)
    u = str(uuid4())
    fake_db.seed("mock_exam_assignments", {
        "id": str(uuid4()), "exam_id": exam["id"], "user_id": u,
        "skills": ["listening", "writing"], "open_from": None,
        "open_until": _WINDOW["open_until"],
    })
    sit = svc.create_sitting(u, "MOCK-TEST-A")

    with pytest.raises(svc.SittingConflictError) as ei:
        svc.start_section(sit["id"], u, "listening")
    assert "chưa có đề" in str(ei.value)
    assert svc.get_sitting(sit["id"]).get("listening_started_at") is None, (
        "the clock must NOT be running on a section that cannot be rendered")

    # ...and the skill that IS servable still starts normally.
    svc.start_section(sit["id"], u, "writing")
    assert svc.get_sitting(sit["id"])["writing_started_at"] is not None


# ── The live console must survive a denominator it cannot get ─────────
#
# 2026-07-26, PROD OUTAGE. admin_live_monitor selected `total_questions` from
# `listening_tests` — a column that has never existed (mig 065 defines the
# bundle; the `total_questions` in mig 056 belongs to listening_sessions, a
# different table). PostgREST answers a missing column with error 42703, which
# raises, so the invigilator console returned 500 for EVERY exam that had a
# listening test. The board showed nothing at all because a "12/40" could not be
# turned into a "12".


class _MissingColumn(Exception):
    """What PostgREST raises for `column ... does not exist` (SQLSTATE 42703)."""


class _StrictSchema:
    """Wraps the fake so a select of a column prod does NOT have raises, the way
    the real database does. The fake stores loose dicts and would happily return
    a row missing the key, which is exactly why this bug reached production with
    a green suite."""

    def __init__(self, inner, missing):
        self._inner, self._missing = inner, missing   # {table: {column, ...}}

    def __getattr__(self, item):
        return getattr(self._inner, item)

    def table(self, name):
        q = self._inner.table(name)
        gone = self._missing.get(name)
        if not gone:
            return q
        real_select = q.select

        def select(*cols, **kw):
            for c in cols:
                for part in str(c).split(","):
                    if part.strip() in gone:
                        raise _MissingColumn(
                            f"column {name}.{part.strip()} does not exist")
            return real_select(*cols, **kw)

        q.select = select
        return q


def test_the_live_board_survives_a_listening_test_with_no_question_count(fake_db, svc):
    """The regression guard. `listening_tests` has no total_questions in prod,
    and asking for one is an EXCEPTION, not an empty result."""
    exam = _seed_exam(fake_db)
    fake_db.rows("listening_exercises").clear()
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    strict = _StrictSchema(fake_db, {"listening_tests": {"total_questions"}})

    real = svc.supabase_admin
    svc.supabase_admin = strict
    try:
        out = svc.admin_live_monitor(exam["id"])
    finally:
        svc.supabase_admin = real

    assert out["students"], "the board must still list the class"
    # Degraded, not dead: no denominator is better than no console.
    assert out["students"][0]["sections"]["listening"]["total"] is None


@pytest.mark.parametrize("self_check_count", [0, 2, 10])
def test_the_listening_total_comes_from_the_graders_own_answer_key(fake_db, svc, self_check_count):
    """Counted from the SAME key the grader scores against, so the denominator
    can never disagree with the graded total — and a 20-question mini-test is
    not reported as 40."""
    exam = _seed_exam(fake_db)
    fake_db.rows("listening_exercises").clear()
    tid = exam["listening_test_id"]
    svc.create_sitting(uuid4(), "MOCK-TEST-A")  # pre-existing sitting, before paper revision
    fake_db.seed("listening_content", {"id": "sec-1", "test_id": tid})
    fake_db.seed("listening_content", {"id": "sec-2", "test_id": tid})
    fake_db.seed("listening_exercises", {"id": "ex-1", "content_id": "sec-1", "payload": {
        "template_kind": "gap_fill",
        "answers": [{"q_num": n, "accepted": ["x"],
                     **({"scoring": "self_check"} if n <= self_check_count else {})}
                    for n in range(1, 7)]}})
    fake_db.seed("listening_exercises", {"id": "ex-2", "content_id": "sec-2", "payload": {
        "template_kind": "gap_fill",
        "answers": [{"q_num": n, "accepted": ["x"],
                     **({"scoring": "self_check"} if n <= self_check_count else {})}
                    for n in range(7, 11)]}})

    expected_total = (10 - self_check_count) or None
    assert svc._listening_total_questions(tid) == expected_total
    if self_check_count == 10:
        with pytest.raises(svc.SittingConflictError, match="chỉ tự đối chiếu"):
            svc.create_sitting(uuid4(), "MOCK-TEST-A")
    out = svc.admin_live_monitor(exam["id"])
    assert out["students"][0]["sections"]["listening"]["total"] == expected_total


@pytest.mark.parametrize("marked_q", [1, 2])
def test_live_listening_total_excludes_entire_partially_marked_mcq_multi_group(fake_db, svc, marked_q):
    from services import listening_test_grader as grader

    exam = _seed_exam(fake_db)
    tid = exam["listening_test_id"]
    fake_db.seed("listening_content", {"id": "sec-1", "test_id": tid})
    rows = [
        {"id": "ex-1", "content_id": "sec-1", "payload": {
            "template_kind": "mcq_multi",
            "answers": [
                {"q_num": n, "answer": answer,
                 **({"scoring": "self_check"} if n == marked_q else {})}
                for n, answer in [(1, "A"), (2, "B")]],
        }},
        {"id": "ex-2", "content_id": "sec-1", "payload": {
            "template_kind": "gap_fill",
            "answers": [{"q_num": 3, "answer": "x"}],
        }},
    ]
    for row in rows:
        fake_db.seed("listening_exercises", row)

    key = grader.collect_answer_key(rows)
    expected_total = grader.grade_attempt([], key)["max_score"]
    assert expected_total == 1
    assert svc._listening_total_questions(tid) == expected_total
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    out = svc.admin_live_monitor(exam["id"])
    assert out["students"][0]["sections"]["listening"]["total"] == expected_total


def test_the_pacing_page_reads_the_same_source(fake_db, svc):
    """_section_total made the SAME phantom read, only swallowed — so Listening
    silently fell through to the graded length (0 while the student is still
    working) instead of failing loudly. Same bug, quieter symptom."""
    exam = _seed_exam(fake_db)
    fake_db.rows("listening_exercises").clear()
    tid = exam["listening_test_id"]
    fake_db.seed("listening_content", {"id": "sec-1", "test_id": tid})
    fake_db.seed("listening_exercises", {"id": "ex-1", "content_id": "sec-1", "payload": {
        "template_kind": "gap_fill",
        "answers": [{"q_num": n, "accepted": ["x"]} for n in range(1, 21)]}})
    assert svc._section_total(exam, "listening", fallback=3) == 20


def test_nothing_asks_listening_tests_for_a_question_count(fake_db, svc):
    """Source sentinel. The fake cannot model a missing column, so only reading
    the source stops this from being re-introduced by the next person who wants
    a denominator."""
    import inspect
    src = inspect.getsource(svc)
    for fn in ("admin_live_monitor", "_section_total"):
        body = src[src.index(f"def {fn}("):]
        body = body[:body.index("\ndef ", 1)]
        assert 'table("listening_tests")' not in body, (
            f"{fn} queries listening_tests directly — it has no question count")


# ── One live seat: it must not be held by a row that can never progress ──
#
# PROD 2026-07-26. Mig 162 (C3) enforces one live sitting per student across ALL
# exams with a partial unique index on status IN ('registered','lrw_in_progress').
# That turned a harmless leak into a lockout: a student rostered onto an exam
# they never opened keeps a `registered` row after the exam finishes, nothing
# collects it (the advance sweep stamps sections; the reaper only does retake),
# and every future exam then answers "Bạn đang có một bài thi chưa hoàn thành.
# Hãy hoàn thành bài đó trước." — about an exam that ended weeks ago. Two real
# students were blocked from a retake by empty rows on an exam done 2026-07-12.


def _finished_exam_with_empty_sitting(fake_db, svc, code="MOCK-OLD"):
    old = _seed_exam(fake_db)
    fake_db.table("mock_exams").update({"code": code}).eq("id", old["id"]).execute()
    u = uuid4()
    sit = svc.create_sitting(u, code)
    fake_db.table("mock_exams").update({"active_section": "done"}).eq(
        "id", old["id"]).execute()
    return old, u, sit


def test_a_finished_exam_stops_holding_the_students_seat(fake_db, svc):
    """The reported bug, end to end: the student must be able to enter the new
    exam instead of being told to finish one that is over."""
    old, u, sit = _finished_exam_with_empty_sitting(fake_db, svc)
    new = _seed_exam(fake_db)
    fake_db.table("mock_exams").update({"code": "MOCK-NEW"}).eq("id", new["id"]).execute()

    fresh = svc.create_sitting(u, "MOCK-NEW")
    assert fresh["mock_exam_id"] == new["id"]
    assert svc.get_sitting(sit["id"])["status"] == "void"
    assert svc.get_sitting(sit["id"])["integrity"]["voided_by"] == "system"


def test_a_live_exam_still_holds_the_seat(fake_db, svc):
    """The C3 rule itself must survive: an exam that has NOT finished still
    blocks a second seat, and the message still applies."""
    old = _seed_exam(fake_db)
    fake_db.table("mock_exams").update({"code": "MOCK-LIVE"}).eq("id", old["id"]).execute()
    u = uuid4()
    svc.create_sitting(u, "MOCK-LIVE")          # exam left at not_started
    new = _seed_exam(fake_db)
    fake_db.table("mock_exams").update({"code": "MOCK-NEW"}).eq("id", new["id"]).execute()

    with pytest.raises(svc.SittingConflictError) as ei:
        svc.create_sitting(u, "MOCK-NEW")
    assert "chưa hoàn thành" in str(ei.value)


_WORK_SAMPLE = {
    "lrw_started_at":         "2026-07-12T02:00:00+00:00",
    "listening_started_at":   "2026-07-12T02:00:00+00:00",
    "reading_started_at":     "2026-07-12T02:00:00+00:00",
    "writing_started_at":     "2026-07-12T02:00:00+00:00",
    "listening_submitted_at": "2026-07-12T02:00:00+00:00",
    "reading_submitted_at":   "2026-07-12T02:00:00+00:00",
    "writing_submitted_at":   "2026-07-12T02:00:00+00:00",
    "listening_attempt_id":   "11111111-1111-1111-1111-111111111111",
    "reading_attempt_id":     "22222222-2222-2222-2222-222222222222",
    "essay_task1_id":         "33333333-3333-3333-3333-333333333333",
    "essay_task2_id":         "44444444-4444-4444-4444-444444444444",
    "writing_submission":     {"task1": {"text": "draft", "word_count": 12}},
    "speaking_completed_at":  "2026-07-12T02:00:00+00:00",
    "speaking_session_ids":   ["s1"],
}


_REAL_WORK_SAMPLE = {
    k: v for k, v in _WORK_SAMPLE.items()
    if k not in ("listening_submitted_at", "reading_submitted_at", "writing_submitted_at")
}


@pytest.mark.parametrize("col", list(_REAL_WORK_SAMPLE))
def test_any_single_trace_of_work_blocks_retirement(fake_db, svc, col):
    """Table-driven ON PURPOSE. Every real-work column blocks retirement
    (Mục 1274 · D-1670 moved bare partial *_submitted_at stamps at done into
    the narrow late-open-at-done void path)."""
    old, u, sit = _finished_exam_with_empty_sitting(fake_db, svc)
    fake_db.table("mock_exam_sittings").update({col: _REAL_WORK_SAMPLE[col]}).eq(
        "id", sit["id"]).execute()

    assert svc.retire_abandoned_sittings()["retired"] == 0, f"{col} was ignored"
    assert svc.get_sitting(sit["id"])["status"] == "registered"


@pytest.mark.parametrize("col", ["listening_submitted_at", "reading_submitted_at", "writing_submitted_at"])
def test_partial_submitted_stamps_without_real_work_retire_at_done(fake_db, svc, col):
    """Mục 1274 (D-1670): a single submitted stamp with zero real work and at
    least one section still missing at active_section='done' is voided."""
    old, u, sit = _finished_exam_with_empty_sitting(fake_db, svc)
    fake_db.table("mock_exam_sittings").update({col: _WORK_SAMPLE[col]}).eq(
        "id", sit["id"]).execute()

    assert svc.retire_abandoned_sittings()["retired"] == 1
    assert svc.get_sitting(sit["id"])["status"] == "void"


def test_the_check_and_the_write_agree_on_what_work_is(fake_db, svc):
    """The compare-and-set has to enforce the same list the branch reads.
    speaking_session_ids is JSONB NOT NULL DEFAULT '[]', so predicating
    `.is_(…, "null")` on it would match nothing and silently disable the whole
    statement — stricter-looking, and doing less."""
    assert set(svc._WORK_BEARING_NULLABLE_COLS) | {"speaking_session_ids"} \
        == set(svc._WORK_BEARING_COLS)
    assert set(_WORK_SAMPLE) == set(svc._WORK_BEARING_COLS), (
        "a work-bearing column has no test case")
    # ...and the statement still works at all
    assert svc.retire_abandoned_sittings()["retired"] == 0


def test_a_sequential_student_mid_exam_is_never_retired(fake_db, svc):
    """The exact production shape Codex found: sequential, still `registered`
    (status only flips at submit), no per-sitting clock (that is retake-only),
    but a bound attempt holding real answers."""
    exam = _seed_exam(fake_db)
    u = uuid4()
    sit = svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")           # listening opens
    aid = str(uuid4())
    fake_db.seed("listening_test_attempts", {
        "id": aid, "status": "in_progress",
        "answers": [{"q_num": n, "user_answer": "cat"} for n in range(1, 31)]})
    fake_db.table("mock_exam_sittings").update(
        {"listening_attempt_id": aid}).eq("id", sit["id"]).execute()

    row = svc.get_sitting(sit["id"])
    assert row["status"] == "registered", "precondition: sequential does not flip yet"
    assert row.get("listening_started_at") is None, "precondition: retake-only column"

    # The admin walks the exam to the end; the straggler sweep runs in the
    # BACKGROUND, so the janitor can tick first.
    fake_db.table("mock_exams").update({"active_section": "done"}).eq(
        "id", exam["id"]).execute()
    assert svc.retire_abandoned_sittings()["retired"] == 0
    assert svc.get_sitting(sit["id"])["status"] != "void", "a real paper was voided"


def test_a_student_waiting_between_sections_is_not_retired(fake_db, svc):
    """`is_open=false` is NOT the signal. An invigilator closes the toggle
    mid-session to block late entrants, and a student in the waiting room is
    registered with nothing started — cancelling them there would void someone
    sitting in the room."""
    exam = _seed_exam(fake_db)
    u = uuid4()
    sit = svc.create_sitting(u, "MOCK-TEST-A")
    fake_db.table("mock_exams").update(
        {"is_open": False, "active_section": "listening"}).eq(
        "id", exam["id"]).execute()

    assert svc.retire_abandoned_sittings()["retired"] == 0
    assert svc.get_sitting(sit["id"])["status"] == "registered"


def test_the_janitor_sweeps_them_platform_wide(fake_db, svc):
    """Not only on the blocked student's next click: the admin console must stop
    listing phantom 'registered' students on an exam that ended."""
    _finished_exam_with_empty_sitting(fake_db, svc, code="MOCK-OLD-1")
    _finished_exam_with_empty_sitting(fake_db, svc, code="MOCK-OLD-2")
    assert svc.retire_abandoned_sittings()["retired"] == 2
    # ...and it is idempotent
    assert svc.retire_abandoned_sittings()["retired"] == 0


def test_a_retake_sitting_is_left_to_the_reaper(fake_db, svc):
    """Retake retires itself: the reaper force-collects every assigned section
    once the window closes. Voiding one here would cancel a paper the reaper is
    about to collect and grade."""
    exam = _seed_exam(fake_db)
    fake_db.table("mock_exams").update(
        {"exam_mode": "retake", "active_section": "done"}).eq(
        "id", exam["id"]).execute()
    u = str(uuid4())
    fake_db.seed("mock_exam_assignments", {
        "id": str(uuid4()), "exam_id": exam["id"], "user_id": u,
        "skills": ["writing"], "open_from": None,
        "open_until": _WINDOW["open_until"],
    })
    sit = svc.create_sitting(u, "MOCK-TEST-A")
    assert svc.retire_abandoned_sittings()["retired"] == 0
    assert svc.get_sitting(sit["id"])["status"] == "registered"


# ── The pause stops autosaves, not the student's own final submit ─────
#
# Codex adversarial review 2026-07-26. The collected_section guard rejected BOTH
# the autosave and the final submit, and the runner treats a 409 during the
# pause as "already collected, done". The final submit is the one request
# carrying everything typed since the last 15s autosave — so an admin pressing
# "Thu bài" mid-submit silently dropped that text and the sweep promoted the
# OLDER draft. The guard meant to protect the paper was the thing losing it.


def _writing_open(fake_db, svc):
    exam = _seed_exam(fake_db, listening=False, reading=False)
    u = uuid4()
    sit = svc.create_sitting(u, "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")            # → writing
    # Mid-exam state: submit_writing gates on lrw_in_progress, and only
    # submit_section flips it (at the FIRST section submitted).
    fake_db.table("mock_exam_sittings").update(
        {"status": "lrw_in_progress"}).eq("id", sit["id"]).execute()
    # ...and the Writing clock has run out, which is when the runner fires its
    # auto-submit — the same moment the invigilator reaches for "Thu bài".
    fake_db.table("mock_exams").update({
        "writing_started_at": (datetime.now(timezone.utc)
                               - timedelta(minutes=61)).isoformat(),
    }).eq("id", exam["id"]).execute()
    return exam, u, sit


def test_the_final_writing_submit_survives_the_collect_pause(fake_db, svc):
    """The reported loss: text typed after the last autosave must still land."""
    exam, u, sit = _writing_open(fake_db, svc)
    svc.submit_writing(sit["id"], u, "bản nháp cũ", "", finalize=False)
    svc.mark_section_collected(exam["id"], "writing")     # admin presses Thu bài

    svc.submit_section(sit["id"], u, "writing",
                       task1_text="bản cuối dài hơn hẳn", task2_text="task 2")

    row = svc.get_sitting(sit["id"])
    assert row["writing_submission"]["task1"]["text"] == "bản cuối dài hơn hẳn"
    assert row["writing_submitted_at"] is not None


def test_a_background_autosave_is_still_refused_during_the_pause(fake_db, svc):
    """Only the FINAL submit gets through. A stale tab's autosave has nothing
    the student is waiting on, and letting it run keeps the essay changing after
    the invigilator was told the papers were in."""
    exam, u, sit = _writing_open(fake_db, svc)
    svc.submit_writing(sit["id"], u, "bản nháp", "", finalize=False)
    svc.mark_section_collected(exam["id"], "writing")

    with pytest.raises(svc.SittingConflictError):
        svc.submit_writing(sit["id"], u, "gõ thêm sau khi đã thu", "", finalize=False)
    assert svc.get_sitting(sit["id"])["writing_submission"]["task1"]["text"] == "bản nháp"


def test_a_submit_after_the_sweep_claimed_it_cannot_rewrite_the_graded_text(fake_db, svc):
    """The boundary is the STAMP, not the pause marker. Once the sweep has
    claimed the sitting, _promote_writing_essays has (or is about to) read that
    payload — a late submit must not change what gets graded."""
    exam, u, sit = _writing_open(fake_db, svc)
    svc.submit_writing(sit["id"], u, "văn bản được chấm", "", finalize=False)
    svc.mark_section_collected(exam["id"], "writing")
    svc._collect_section_for_sitting(svc.get_sitting(sit["id"]), "writing")
    assert svc.get_sitting(sit["id"])["writing_submitted_at"] is not None

    with pytest.raises(svc.SittingConflictError):
        svc.submit_writing(sit["id"], u, "gửi muộn", "", finalize=True)
    assert svc.get_sitting(sit["id"])["writing_submission"]["task1"]["text"] \
        == "văn bản được chấm"


# ── The invigilator collects Writing before the clock runs out (item 568) ──
#
# The "no early submit" check also refused the submit that a collection asks
# for, so with time left on the clock neither a draft nor a submit was accepted
# and the paper kept the last autosave.


def _writing_open_with_time_left(fake_db, svc, minutes_left=30):
    exam, u, sit = _writing_open(fake_db, svc)
    fake_db.table("mock_exams").update({
        "writing_started_at": (datetime.now(timezone.utc)
                               - timedelta(minutes=60 - minutes_left)).isoformat(),
    }).eq("id", exam["id"]).execute()
    return exam, u, sit


def test_an_early_collection_accepts_the_full_writing_text(fake_db, svc):
    exam, u, sit = _writing_open_with_time_left(fake_db, svc)
    svc.submit_writing(sit["id"], u, "bản nháp cũ", "", finalize=False)
    svc.mark_section_collected(exam["id"], "writing")

    # The pause still refuses a background draft; only the final submit lands.
    with pytest.raises(svc.SittingConflictError):
        svc.submit_writing(sit["id"], u, "nháp gửi muộn", "", finalize=False)
    svc.submit_section(sit["id"], u, "writing",
                       task1_text="bản đủ chữ", task2_text="task 2 đủ chữ")

    row = svc.get_sitting(sit["id"])
    assert row["writing_submission"]["task1"]["text"] == "bản đủ chữ"
    assert row["writing_submission"]["task2"]["text"] == "task 2 đủ chữ"
    assert row["writing_submitted_at"] is not None


def test_an_early_collected_submit_releases_the_invigilator_wait(fake_db, svc):
    """The submit is the final save, so the collect request stops waiting for it."""
    exam, u, sit = _writing_open_with_time_left(fake_db, svc)
    svc.mark_section_collected(exam["id"], "writing")
    svc.submit_section(sit["id"], u, "writing", task1_text="đủ chữ", task2_text="")

    assert svc.acknowledge_collection_flush(sit["id"], u, "writing")["settled"] is True


def test_an_early_writing_submit_without_a_collection_is_still_refused(fake_db, svc):
    _exam, u, sit = _writing_open_with_time_left(fake_db, svc)
    with pytest.raises(svc.SittingConflictError, match="Chưa hết giờ"):
        svc.submit_section(sit["id"], u, "writing", task1_text="nộp sớm", task2_text="")
    assert svc.get_sitting(sit["id"]).get("writing_submitted_at") is None


def test_an_early_submit_is_refused_once_the_sweep_has_completed(fake_db, svc):
    exam, u, sit = _writing_open_with_time_left(fake_db, svc)
    svc.mark_section_collected(exam["id"], "writing")
    assert svc.mark_collection_sweep_completed(exam["id"], "writing") is True
    with pytest.raises(svc.SittingConflictError, match="Chưa hết giờ"):
        svc.submit_section(sit["id"], u, "writing", task1_text="gửi muộn", task2_text="")


def test_a_submit_after_the_early_sweep_keeps_the_swept_text(fake_db, svc):
    exam, u, sit = _writing_open_with_time_left(fake_db, svc)
    svc.submit_writing(sit["id"], u, "văn bản được chấm", "", finalize=False)
    svc.mark_section_collected(exam["id"], "writing")
    svc._collect_section_for_sitting(svc.get_sitting(sit["id"]), "writing")

    reply = svc.submit_section(sit["id"], u, "writing", task1_text="gửi muộn", task2_text="")

    # The reply carries the text that was kept, which is how the page tells a
    # late submit from its own.
    assert reply["writing_submission"]["task1"]["text"] == "văn bản được chấm"
    assert svc.get_sitting(sit["id"])["writing_submission"]["task1"]["text"] \
        == "văn bản được chấm"


def test_a_second_early_collected_submit_keeps_the_first(fake_db, svc):
    exam, u, sit = _writing_open_with_time_left(fake_db, svc)
    svc.mark_section_collected(exam["id"], "writing")
    svc.submit_section(sit["id"], u, "writing", task1_text="bản đầu", task2_text="")
    svc.submit_section(sit["id"], u, "writing", task1_text="ghi đè", task2_text="")
    assert svc.get_sitting(sit["id"])["writing_submission"]["task1"]["text"] == "bản đầu"


def test_another_user_cannot_submit_during_an_early_collection(fake_db, svc):
    exam, _u, sit = _writing_open_with_time_left(fake_db, svc)
    svc.mark_section_collected(exam["id"], "writing")
    with pytest.raises(PermissionError):
        svc.submit_section(sit["id"], uuid4(), "writing", task1_text="của người khác", task2_text="")
    assert svc.get_sitting(sit["id"]).get("writing_submitted_at") is None


@pytest.mark.parametrize("section", ["listening", "reading"])
@pytest.mark.parametrize("collected", [False, True])
def test_reading_and_listening_with_time_left_are_still_refused(fake_db, svc, section, collected):
    exam = _seed_exam(fake_db)
    u = uuid4()
    sit = svc.create_sitting(u, "MOCK-TEST-A")
    fake_db.table("mock_exams").update({
        "active_section": section,
        f"{section}_started_at": datetime.now(timezone.utc).isoformat(),
    }).eq("id", exam["id"]).execute()
    if collected:
        svc.mark_section_collected(exam["id"], section)
    with pytest.raises(svc.SittingConflictError):
        svc.submit_section(sit["id"], u, section)
    assert svc.get_sitting(sit["id"]).get(f"{section}_submitted_at") is None


# ── A finished exam must not seat anyone ──────────────────────────────
#
# Codex adversarial review 2026-07-26. The sequential entry path gated on
# `is_open` alone — a manual toggle the invigilator can forget after the final
# advance. A student arriving then got a `registered` sitting on an exam with no
# section left to open: a dead row that holds their ONE live seat (mig 162) and
# locks them out of every future exam until the janitor runs.


def test_a_finished_exam_refuses_a_new_sitting(fake_db, svc):
    exam = _seed_exam(fake_db)
    fake_db.table("mock_exams").update(
        {"active_section": "done", "is_open": True}).eq(   # toggle left on
        "id", exam["id"]).execute()
    with pytest.raises(svc.WindowClosedError) as ei:
        svc.create_sitting(uuid4(), "MOCK-TEST-A")
    assert "kết thúc" in str(ei.value)
    assert not fake_db.rows("mock_exam_sittings"), "no dead row may be created"


def test_the_final_advance_closes_the_room(fake_db, svc):
    """So the invigilator cannot forget: reaching `done` turns the toggle off."""
    exam = _seed_exam(fake_db)
    fake_db.table("mock_exams").update({"is_open": True}).eq(
        "id", exam["id"]).execute()
    for _ in range(4):                       # → listening → reading → writing → done
        _advance_and_sweep(svc, exam["id"], "admin-1")
    fresh = svc.get_published_exam_by_id(exam["id"])
    assert fresh["active_section"] == "done"
    assert fresh["is_open"] is False


def test_a_finished_exam_is_not_offered_to_enter(fake_db, svc):
    """The entry list must not show a button that can only produce a dead row."""
    exam = _seed_exam(fake_db, cohort_id="c-1")
    u = str(uuid4())
    fake_db.seed("students", {"id": str(uuid4()), "user_id": u, "cohort_id": "c-1"})
    fake_db.table("mock_exams").update({"is_open": True}).eq(
        "id", exam["id"]).execute()
    assert [e["code"] for e in svc.list_open_exams(u)] == ["MOCK-TEST-A"]

    fake_db.table("mock_exams").update({"active_section": "done"}).eq(
        "id", exam["id"]).execute()
    assert svc.list_open_exams(u) == []
    # ...and the response never leaks the new internal field
    fake_db.table("mock_exams").update({"active_section": "listening"}).eq(
        "id", exam["id"]).execute()
    assert "active_section" not in svc.list_open_exams(u)[0]


def test_a_student_mid_exam_still_sees_their_own_finished_exam(fake_db, svc):
    """The `is_mine` relaxation must survive: someone who is IN the exam when it
    finishes still needs the link back to their own sitting."""
    exam = _seed_exam(fake_db, cohort_id="c-1")
    u = str(uuid4())
    fake_db.seed("students", {"id": str(uuid4()), "user_id": u, "cohort_id": "c-1"})
    fake_db.table("mock_exams").update({"is_open": True}).eq(
        "id", exam["id"]).execute()
    sit = svc.create_sitting(u, "MOCK-TEST-A")
    fake_db.table("mock_exams").update({"active_section": "done"}).eq(
        "id", exam["id"]).execute()

    mine = svc.list_open_exams(u)
    assert len(mine) == 1 and mine[0]["my_sitting_id"] == sit["id"]


def test_a_finished_exam_cannot_be_reopened(fake_db, svc):
    """Codex #858: set_open wrote is_open unconditionally, so an admin could
    press "Mở kỳ" on a finished exam, be told it worked, and have is_open=true
    persisted — while all three student gates kept turning everyone away. An
    admin console reporting a state the system does not honour is worse than one
    that refuses."""
    exam = _seed_exam(fake_db)
    # The state the final advance leaves behind: done, and the room closed.
    fake_db.table("mock_exams").update(
        {"active_section": "done", "is_open": False}).eq("id", exam["id"]).execute()
    with pytest.raises(svc.SittingConflictError) as ei:
        svc.set_open(exam["id"], True, "admin-1")
    assert "kết thúc" in str(ei.value)
    assert svc.get_published_exam_by_id(exam["id"])["is_open"] is False


def test_closing_a_finished_exam_is_always_allowed(fake_db, svc):
    """Closing is the safe direction and must never be blocked — an exam left
    open by an older build still has to be closable."""
    exam = _seed_exam(fake_db)
    fake_db.table("mock_exams").update(
        {"active_section": "done", "is_open": True}).eq("id", exam["id"]).execute()
    assert svc.set_open(exam["id"], False, "admin-1")["is_open"] is False


def test_a_live_exam_still_opens_normally(fake_db, svc):
    exam = _seed_exam(fake_db)
    assert svc.set_open(exam["id"], True, "admin-1")["is_open"] is True

# ── exam_mode is a contract, not a setting ────────────────────────────
#
# Codex adversarial review 2026-07-26. Nothing stores the mode on the sitting:
# _sitting_sections() resolves it from the EXAM on every read. So flipping a
# sequential exam that has live sittings to retake makes those rows resolve to
# an EMPTY skill set — empty retake menu for the student, skipped by the reaper,
# papers that can never be collected. PR #851 guarded the advance write path
# against a mid-request flip; that protected the transition, not the invariant.


def test_mode_cannot_change_once_a_sitting_exists(fake_db, svc):
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    with pytest.raises(ValueError) as ei:
        svc.admin_update_exam(exam["id"], {"exam_mode": "retake"})
    assert "chế độ" in str(ei.value)
    assert svc.get_published_exam_by_id(exam["id"]).get("exam_mode") in (None, "sequential")


def test_mode_cannot_change_once_a_retake_is_assigned(fake_db, svc):
    """The other direction: retake sittings would suddenly owe the exam's whole
    configured sequence, including sections nobody assigned them."""
    exam = _seed_exam(fake_db)
    fake_db.table("mock_exams").update({"exam_mode": "retake"}).eq(
        "id", exam["id"]).execute()
    fake_db.seed("mock_exam_assignments", {
        "id": str(uuid4()), "exam_id": exam["id"], "user_id": str(uuid4()),
        "skills": ["writing"], "open_from": None, "open_until": _WINDOW["open_until"],
    })
    with pytest.raises(ValueError):
        svc.admin_update_exam(exam["id"], {"exam_mode": "sequential"})


def test_mode_is_still_editable_on_a_fresh_exam(fake_db, svc):
    """The guard must not make a draft exam unconfigurable — that is the whole
    point at which the admin is meant to choose."""
    exam = _seed_exam(fake_db)
    out = svc.admin_update_exam(exam["id"], {"exam_mode": "retake"})
    assert out["exam_mode"] == "retake"


def test_a_voided_sitting_leaves_the_door_open(fake_db, svc):
    """A cancelled row is a closed record nothing reads a skill set out of, so
    the admin has a real way through: void the sittings, then convert."""
    exam = _seed_exam(fake_db)
    sit = svc.create_sitting(uuid4(), "MOCK-TEST-A")
    fake_db.table("mock_exam_sittings").update({"status": "void"}).eq(
        "id", sit["id"]).execute()
    assert svc.admin_update_exam(exam["id"], {"exam_mode": "retake"})["exam_mode"] == "retake"


def test_rewriting_the_same_mode_is_not_a_change(fake_db, svc):
    """The admin console PATCHes the whole form, so it resends exam_mode on every
    edit. Treating an unchanged value as a mode change would make a live exam
    uneditable — the title could never be fixed again."""
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    out = svc.admin_update_exam(
        exam["id"], {"exam_mode": "sequential", "title": "Tên mới"})
    assert out["title"] == "Tên mới"
    # ...and a patch of nothing BUT the unchanged mode is a clean no-op
    assert svc.admin_update_exam(exam["id"], {"exam_mode": "sequential"})["title"] == "Tên mới"


def test_the_mode_change_is_one_statement_not_a_read_then_write(fake_db, svc):
    """The whole point of mig 169. As two PostgREST requests, a sitting inserted
    between the dependent check and the PATCH is read under the WRONG mode."""
    import inspect
    src = inspect.getsource(svc.admin_update_exam)
    assert 'rpc("fn_set_exam_mode"' in src
    assert "_exam_has_dependents" not in src, "the read-then-write path is back"


def test_an_unprovable_change_refuses_the_flip(fake_db, svc):
    """Fail CLOSED. If we cannot prove the exam is unused, guessing 'unused' is
    how a live classroom loses its papers."""
    exam = _seed_exam(fake_db)
    real = svc.supabase_admin

    class _Broken:
        def __getattr__(self, item):
            return getattr(real, item)

        def rpc(self, name, params):
            raise RuntimeError("postgrest down")

    svc.supabase_admin = _Broken()
    try:
        with pytest.raises(ValueError):
            svc.admin_update_exam(exam["id"], {"exam_mode": "retake"})
    finally:
        svc.supabase_admin = real
    assert svc.get_published_exam_by_id(exam["id"]).get("exam_mode") in (None, "sequential")


# ── Band NGOÀI required: Speaking thi trực tiếp với giáo viên ──────────
#
# C2-FINAL-20260726: exam has NO speaking_topic_set (speaking happened live,
# off-platform, 13/14 students). Making speaking *required* would block the
# 14th review from ever saving — but the old save filtered `stored` to the
# required set, so an entered speaking band was DROPPED SILENTLY: the examiner
# saved 4 numbers and the student's TRF showed 3.


def _lrw_sitting(fake_db, svc):
    exam = _seed_exam(fake_db, speaking=False)
    u = uuid4()
    s = svc.create_sitting(u, "MOCK-TEST-A")
    _run_lrw(svc, fake_db, exam, s["id"], u)
    return s["id"]


def test_extra_speaking_band_is_stored_not_dropped(fake_db, svc, wf):
    sid = _lrw_sitting(fake_db, svc)
    review = wf.get_review_for_sitting(sid)
    # the live-assessment import stamps the draft — that marker is the licence
    wf._merge_review_ai_draft(sid, {"speaking": {"band": 4.0}})
    admin = uuid4()
    wf.claim(review["id"], admin)
    saved = wf.save_final_bands(
        review["id"], admin,
        {"listening": 6.0, "reading": 6.0, "writing": 6.0, "speaking": 4.0},
    )
    assert saved["final_bands"]["speaking"] == 4.0, \
        "an entered band must never vanish between save and the student's TRF"
    # overall averages the FOUR entered bands: (6+6+6+4)/4 = 5.5. A mean over
    # only the 3 required skills would say 6.0 — so this line alone catches a
    # regression that silently drops the extra from the mean.
    assert saved["final_bands"]["overall"] == 5.5


def test_final_band_save_keeps_live_speaking_retest_flag(fake_db, svc, wf):
    """Roster decision -> final-band save -> reload must retain live Speaking.

    An LRW classroom exam can carry a direct teacher assessment without a
    speaking_topic_set.  Saving final bands used to rebuild retest_flags from
    required LRW only and silently erase the already-selected Speaking flag.
    """
    sid = _lrw_sitting(fake_db, svc)
    review = wf.get_review_for_sitting(sid)
    wf._merge_review_ai_draft(sid, {"speaking": {"band": 4.5}})
    admin = uuid4()
    wf.claim(review["id"], admin)
    wf.set_retest_flags_for_sitting(sid, admin, {"speaking": True})

    saved = wf.save_final_bands(
        review["id"], admin,
        {"listening": 6.0, "reading": 6.0, "writing": 6.0, "speaking": 4.5},
        retest_flags={
            "listening": False, "reading": False,
            "writing": False, "speaking": True,
        },
    )

    assert saved["retest_flags"] == {
        "listening": False, "reading": False,
        "writing": False, "speaking": True,
    }


def test_extra_speaking_still_optional(fake_db, svc, wf):
    """The 14th student (no live speaking) must still save and release on LRW
    alone — that is WHY speaking cannot simply be made required."""
    sid = _lrw_sitting(fake_db, svc)
    review = wf.get_review_for_sitting(sid)
    admin = uuid4()
    wf.claim(review["id"], admin)
    saved = wf.save_final_bands(
        review["id"], admin, {"listening": 6.0, "reading": 6.0, "writing": 6.0},
    )
    assert "speaking" not in saved["final_bands"]
    assert saved["final_bands"]["overall"] == 6.0


def test_required_skills_still_enforced_with_extra_present(fake_db, svc, wf):
    sid = _lrw_sitting(fake_db, svc)
    review = wf.get_review_for_sitting(sid)
    admin = uuid4()
    wf.claim(review["id"], admin)
    wf._merge_review_ai_draft(sid, {"speaking": {"band": 5.0}})
    import pytest as _pytest
    with _pytest.raises(Exception):
        # speaking present but a REQUIRED skill missing → still an error
        wf.save_final_bands(review["id"], admin,
                            {"listening": 6.0, "writing": 6.0, "speaking": 5.0})


def test_extra_band_without_live_assessment_is_refused_loudly(fake_db, svc, wf):
    """A stale tab posting Listening bands onto a writing-only-style sitting
    must ERROR, not be stored — and not be silently dropped either (a silent
    drop is how the original bug shipped)."""
    sid = _lrw_sitting(fake_db, svc)
    review = wf.get_review_for_sitting(sid)
    admin = uuid4()
    wf.claim(review["id"], admin)
    import pytest as _pytest
    with _pytest.raises(Exception):
        wf.save_final_bands(
            review["id"], admin,
            {"listening": 6.0, "reading": 6.0, "writing": 6.0, "speaking": 5.0})


def test_live_assessed_speaking_cannot_be_left_blank(fake_db, svc, wf):
    """Once the review carries a live Speaking assessment, releasing a 3-skill
    overall while the TRF shows full Speaking feedback is a contradiction —
    the blank is a forgotten entry, not a choice (Codex, #872)."""
    sid = _lrw_sitting(fake_db, svc)
    review = wf.get_review_for_sitting(sid)
    wf._merge_review_ai_draft(sid, {"speaking": {"band": 5.0}})
    admin = uuid4()
    wf.claim(review["id"], admin)
    import pytest as _pytest
    with _pytest.raises(Exception):
        wf.save_final_bands(
            review["id"], admin,
            {"listening": 6.0, "reading": 6.0, "writing": 6.0})


def test_save_speaking_assessment_stamps_notes_and_draft(fake_db, svc, wf):
    """Form console: một lần lưu phải ghi CẢ per_skill_notes.speaking (khối TRF)
    lẫn ai_draft.speaking (ô điền sẵn + giấy phép nhận band ngoài required)."""
    sid = _lrw_sitting(fake_db, svc)
    review = wf.get_review_for_sitting(sid)
    out = wf.save_speaking_assessment(review["id"], uuid4(), {
        "bands": {"fc": 5, "lr": 4, "gra": 5, "p": 5},
        "intro": "nói ổn",
        "sections": [{"title": "1. FC", "body": "x", "advice": "y"}],
    })
    assert out["overall"] == 5.0   # (5+4+5+5)/4 = 4.75 → IELTS .75 lên → 5.0
    r = wf.get_review(review["id"])
    assert r["per_skill_notes"]["speaking"]["bands"]["overall"] == 5.0
    assert r["ai_draft"]["speaking"] == {"band": 5.0}
    # ...và giờ save_final_bands NHẬN speaking nhờ đúng giấy phép đó
    admin = uuid4()
    wf.claim(review["id"], admin)
    saved = wf.save_final_bands(review["id"], admin,
        {"listening": 6.0, "reading": 6.0, "writing": 6.0, "speaking": 5.0})
    assert saved["final_bands"]["speaking"] == 5.0


def test_save_speaking_assessment_refused_after_release(fake_db, svc, wf):
    sid = _sitting_at_all_submitted(fake_db, svc)
    review = wf.get_review_for_sitting(sid)
    admin = uuid4()
    wf.claim(review["id"], admin)
    wf.save_final_bands(review["id"], admin,
        {"listening": 7.0, "reading": 6.5, "writing": 6.0, "speaking": 6.5})
    wf.release_results(review["id"], admin)
    import pytest as _pytest
    with _pytest.raises(Exception):
        wf.save_speaking_assessment(review["id"], admin,
            {"bands": {"fc": 5, "lr": 5, "gra": 5, "p": 5}})


@pytest.mark.parametrize("mode,checks", [("self_check_only", 40), ("scored", 0), ("mixed", 4)])
def test_mock_listening_attachment_reuses_grader_group_flags(fake_db, svc, mode, checks):
    paper_id = str(uuid4())
    fake_db.seed("listening_tests", {"id": paper_id, "test_id": "SYNTHETIC", "status": "published"})
    fake_db.seed("listening_content", {"id": "content-guard", "test_id": paper_id})
    fake_db.seed("listening_exercises", {"id": "exercise-guard", "content_id": "content-guard", "payload": {"answers": [
        {"q_num": n, "answer": "blue", **({"scoring": "self_check"} if n <= checks else {})}
        for n in range(1, 41)]}})
    assert svc._listening_score_modes([paper_id]) == {paper_id: mode}
    if mode == "self_check_only":
        for call in (lambda: svc.admin_create_exam({"listening_test_id": paper_id}, "admin"),
                     lambda: svc.admin_update_exam("exam", {"listening_test_id": paper_id})):
            with pytest.raises(ValueError, match="chỉ tự đối chiếu"):
                call()
        exam = _seed_exam(fake_db)
        exam["listening_test_id"] = paper_id
        with pytest.raises(svc.SittingConflictError, match="chỉ tự đối chiếu"):
            svc.create_sitting(str(uuid4()), exam["code"])
        assert fake_db.rows("mock_exam_sittings") == []
    else:
        # A standard 40-question paper and mixed paper both pass the attach guard.
        svc._guard_listening_attachment({"listening_test_id": paper_id})


@pytest.mark.parametrize("skills", [["reading"], ["listening"]], ids=["reading-only", "listening-assigned"])
def test_retake_listening_guard_uses_assigned_skills(fake_db, svc, skills):
    """A legacy self-check Listening paper only blocks retakers assigned it."""
    user_id = str(uuid4())
    exam = _seed_retake(fake_db, user_id, skills)
    paper_id = exam["listening_test_id"]
    fake_db.seed("listening_content", {"id": "retake-guard-content", "test_id": paper_id})
    fake_db.seed("listening_exercises", {
        "id": "retake-guard-exercise", "content_id": "retake-guard-content",
        "payload": {"answers": [
            {"q_num": n, "answer": "blue", "scoring": "self_check"}
            for n in range(1, 41)
        ]},
    })
    assert svc._listening_score_modes([paper_id]) == {paper_id: "self_check_only"}

    if "listening" in skills:
        with pytest.raises(svc.SittingConflictError, match="chỉ tự đối chiếu"):
            svc.create_sitting(user_id, exam["code"])
        assert fake_db.rows("mock_exam_sittings") == []
    else:
        sitting = svc.create_sitting(user_id, exam["code"])
        assert sitting["created"] is True
        assert sitting["status"] == "registered"
        persisted = svc.get_sitting(sitting["id"])
        assert persisted["assigned_skills"] == ["reading"]
        assert svc._sitting_sections(persisted, exam) == ["reading"]


def test_mock_listening_guard_fails_closed_on_lookup_error(fake_db, monkeypatch, svc):
    monkeypatch.setattr(svc, "_listening_score_modes", lambda ids: (_ for _ in ()).throw(RuntimeError("lookup failed")))
    with pytest.raises(RuntimeError, match="lookup failed"):
        svc._guard_listening_attachment({"listening_test_id": "paper"})


def test_speaking_band_math_empty_list_returns_none():
    from services.speaking_band_math import canonical_average, compute_speaking_machine_bands

    assert canonical_average([], "band_fc") is None
    assert compute_speaking_machine_bands([]) is None


@pytest.mark.parametrize(
    ("session_bands", "review_status", "expected"),
    [
        # (a) 3/3 sessions have all criterion bands -> full numbers
        (
            [
                {"band_fc": 7.0, "band_lr": 6.0, "band_gra": 6.5, "band_p": 7.0},
                {"band_fc": 6.5, "band_lr": 7.0, "band_gra": 6.5, "band_p": 6.5},
                {"band_fc": 7.0, "band_lr": 6.5, "band_gra": 6.5, "band_p": 7.0},
            ],
            "claimed",
            {"fc": 7.0, "lr": 6.5, "gra": 6.5, "p": 7.0, "overall": 7.0, "session_count": 3},
        ),
        # (b) 2/3 sessions have band_p -> p and overall become None
        (
            [
                {"band_fc": 7.0, "band_lr": 6.5, "band_gra": 6.5, "band_p": 7.0},
                {"band_fc": 7.0, "band_lr": 6.5, "band_gra": 6.5, "band_p": 7.0},
                {"band_fc": 7.0, "band_lr": 6.5, "band_gra": 6.5, "band_p": None},
            ],
            "claimed",
            {"fc": 7.0, "lr": 6.5, "gra": 6.5, "p": None, "overall": None, "session_count": 3},
        ),
        # (c) direct speaking / no sessions -> None
        ([], "claimed", None),
        # (d) released/published review still returns machine bands to admin
        (
            [
                {"band_fc": 6.0, "band_lr": 6.5, "band_gra": 6.0, "band_p": 6.5},
                {"band_fc": 6.5, "band_lr": 6.5, "band_gra": 6.5, "band_p": 6.5},
                {"band_fc": 6.5, "band_lr": 6.5, "band_gra": 6.5, "band_p": 6.5},
            ],
            "released",
            {"fc": 6.5, "lr": 6.5, "gra": 6.5, "p": 6.5, "overall": 6.5, "session_count": 3},
        ),
    ],
    ids=["full-3-of-3", "partial-2-of-3-null-criterion", "no-sessions", "released-still-visible"],
)
def test_admin_get_review_speaking_machine_bands(
    fake_db, svc, monkeypatch, session_bands, review_status, expected
):
    import asyncio
    from unittest.mock import AsyncMock
    from routers import admin_mock_reviews

    exam = _seed_exam(fake_db)
    user_id = str(uuid4())
    sitting = svc.create_sitting(user_id, exam["code"])
    stored_sitting = next(
        s for s in fake_db.rows("mock_exam_sittings") if s["id"] == sitting["id"]
    )
    stored_sitting["status"] = "all_submitted"
    session_ids = []
    for bands in session_bands:
        sid = str(uuid4())
        session_ids.append(sid)
        fake_db.seed("sessions", {"id": sid, "user_id": user_id, **bands})
    stored_sitting["speaking_session_ids"] = session_ids

    review_id = uuid4()
    fake_db.seed("mock_exam_reviews", {
        "id": str(review_id),
        "sitting_id": sitting["id"],
        "status": review_status,
    })
    authorize = AsyncMock(return_value={"id": str(uuid4())})
    monkeypatch.setattr(admin_mock_reviews, "require_admin", authorize)

    detail = asyncio.run(admin_mock_reviews.get_review(review_id, "Bearer qa"))

    authorize.assert_awaited_once_with("Bearer qa")
    assert detail["speaking_machine_bands"] == expected


def test_nobody_is_seated_once_the_last_section_is_collected(fake_db, svc):
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    for section in ("listening", "reading", "writing"):
        svc.advance_section(exam["id"], "admin-1")
        svc.collect_section(exam["id"], "admin-1")
    with pytest.raises(svc.WindowClosedError):
        svc.create_sitting(uuid4(), "MOCK-TEST-A")


def test_advance_racing_the_insert_still_stamps_the_finished_section(fake_db, svc, monkeypatch):
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")
    real = svc._assert_window_open
    def slow(e):
        monkeypatch.setattr(svc, "_assert_window_open", real)
        svc.collect_section(exam["id"], "admin-1"); svc.advance_section(exam["id"], "admin-1")
        return real(e)
    monkeypatch.setattr(svc, "_assert_window_open", slow)
    late = svc.create_sitting(uuid4(), "MOCK-TEST-A")
    assert late.get("listening_submitted_at")


def test_a_sitting_born_while_the_room_moves_on_owes_nothing_from_before(fake_db, svc, monkeypatch):
    """The room can also move on between the first read of the exam and the
    insert. The new row then missed the sweep of the section that just ended."""
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")            # → listening
    stale = {**svc.get_published_exam("MOCK-TEST-A")}
    svc.collect_section(exam["id"], "admin-1")
    svc.advance_section(exam["id"], "admin-1")            # → reading

    monkeypatch.setattr(svc, "get_published_exam", lambda _code: stale)
    late = svc.create_sitting(uuid4(), "MOCK-TEST-A")

    assert late["listening_submitted_at"] is not None
    assert late.get("reading_submitted_at") is None


def test_a_late_sitting_is_stamped_only_for_sections_the_exam_has(fake_db, svc):
    exam = _seed_exam(fake_db, listening=False)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    svc.advance_section(exam["id"], "admin-1")            # → reading
    svc.collect_section(exam["id"], "admin-1")
    svc.advance_section(exam["id"], "admin-1")            # → writing

    late = svc.create_sitting(uuid4(), "MOCK-TEST-A")

    assert late["reading_submitted_at"] is not None
    assert late.get("listening_submitted_at") is None
    assert late.get("writing_submitted_at") is None


def test_seated_as_the_last_section_is_collected_still_reaches_the_review_queue(fake_db, svc, monkeypatch):
    exam = _seed_exam(fake_db)
    svc.create_sitting(uuid4(), "MOCK-TEST-A")
    for section in ("listening", "reading", "writing"):
        svc.advance_section(exam["id"], "admin-1")
        if section != "writing":
            svc.collect_section(exam["id"], "admin-1")
    stale = {**svc.get_published_exam("MOCK-TEST-A")}
    svc.collect_section(exam["id"], "admin-1")
    monkeypatch.setattr(svc, "get_published_exam", lambda _code: stale)
    late = svc.create_sitting(uuid4(), "MOCK-TEST-A")
    assert late["writing_submitted_at"]
    svc.reconcile_stalled_sittings(exam["id"])
    assert svc.get_sitting(late["id"])["status"] == "all_submitted"
