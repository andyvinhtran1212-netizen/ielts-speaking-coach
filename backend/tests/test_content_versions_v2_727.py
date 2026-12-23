"""Unit & route-level tests for mục 727 PR V2 (CONTENT-VERSIONS-1, D-863, D-873).

Verifies:
- Diff classification (identical / answer_key_only per Luật 2a / structural).
- Rule 1: depublished (draft) paper with submitted attempts NEVER falls back to overwrite.
- Rule 5 & 6: replacement draft inherits course_level, cohorts, and access flags
  (NO password/share) and forces web_explanation_mode='disabled' BEFORE RPC.
- Dry-run warning wording: "Sẽ thay bản n, bản cũ vào lịch sử, giữ x bài nộp."
- Blocked replace returns 409 while keeping the replacement draft saved.
- History endpoint NEVER exposes content_change_log.before.
- Reuse endpoint invokes fn_replace_content_version(mode='reuse').
- Learner lists & admin pickers hide non-current content_versions while keeping
  unversioned rows visible.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from uuid import uuid4

import pytest
from fastapi import HTTPException

from services import content_versions as cv


class _FakeQuery:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.payload = None
        self.filters: list = []
        self.count_mode = None
        self.limit_n = None
        self.not_mode = False
        self.db.queries.append(self)

    @property
    def not_(self):
        self.not_mode = True
        return self

    def select(self, cols="*", count=None):
        self.op = "select"
        self.count_mode = count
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

    def eq(self, col, val):
        self.filters.append(("eq", col, val, self.not_mode))
        self.not_mode = False
        return self

    def neq(self, col, val):
        self.filters.append(("neq", col, val, self.not_mode))
        self.not_mode = False
        return self

    def in_(self, col, vals):
        self.filters.append(("in", col, list(vals), self.not_mode))
        self.not_mode = False
        return self

    def is_(self, col, val):
        self.filters.append(("is", col, val, self.not_mode))
        self.not_mode = False
        return self

    def gt(self, col, val):
        self.filters.append(("gt", col, val, self.not_mode))
        self.not_mode = False
        return self

    def or_(self, expr):
        self.filters.append(("or", expr, None, self.not_mode))
        self.not_mode = False
        return self

    def order(self, col, desc=False, nullsfirst=None):
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def range(self, start, end):
        return self

    def _matches(self, row: dict) -> bool:
        for kind, col, val, neg in self.filters:
            if kind == "or":
                continue
            rval = row.get(col)
            if kind == "eq":
                ok = str(rval) == str(val) if rval is not None else val is None
            elif kind == "neq":
                ok = str(rval) != str(val)
            elif kind == "in":
                ok = str(rval) in {str(v) for v in val}
            elif kind == "is":
                ok = (rval is None) if val in ("null", None) else (rval == val)
            elif kind == "gt":
                ok = str(rval or "") > str(val)
            else:
                ok = True
            if neg:
                ok = not ok
            if not ok:
                return False
        return True

    def execute(self):
        rows = self.db.tables.setdefault(self.table, [])
        if self.op == "select":
            matched = [dict(r) for r in rows if self._matches(r)]
            total = len(matched)
            if self.limit_n == 0:
                return SimpleNamespace(data=[], count=total)
            if self.limit_n is not None:
                matched = matched[: self.limit_n]
            return SimpleNamespace(data=matched, count=total)
        if self.op == "insert":
            items = self.payload if isinstance(self.payload, list) else [self.payload]
            inserted = []
            for item in items:
                row = dict(item)
                row.setdefault("id", str(uuid4()))
                rows.append(row)
                inserted.append(dict(row))
            self.db.events.append(("insert", self.table, inserted))
            return SimpleNamespace(data=inserted, count=len(inserted))
        if self.op == "update":
            updated = []
            for r in rows:
                if self._matches(r):
                    r.update(self.payload)
                    updated.append(dict(r))
            self.db.events.append(("update", self.table, updated))
            return SimpleNamespace(data=updated, count=len(updated))
        if self.op == "delete":
            kept = [r for r in rows if not self._matches(r)]
            deleted = [r for r in rows if self._matches(r)]
            self.db.tables[self.table] = kept
            self.db.events.append(("delete", self.table, deleted))
            return SimpleNamespace(data=deleted, count=len(deleted))
        raise AssertionError(f"Unsupported op {self.op}")


class _FakeRPC:
    def __init__(self, db: _FakeDB, name: str, params: dict):
        self.db = db
        self.name = name
        self.params = params

    def execute(self):
        self.db.events.append(("rpc", self.name, dict(self.params)))
        handler = self.db.rpc_handlers.get(self.name)
        if handler is None:
            return SimpleNamespace(data=[])
        result = handler(self.params, self.db)
        return SimpleNamespace(data=result)


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]] | None = None, rpc_handlers: dict | None = None):
        self.tables = {k: [dict(r) for r in v] for k, v in (tables or {}).items()}
        self.rpc_handlers = rpc_handlers or {}
        self.queries: list[_FakeQuery] = []
        self.events: list = []

    def table(self, name: str):
        return _FakeQuery(self, name)

    def rpc(self, name: str, params: dict):
        return _FakeRPC(self, name, params)


def test_classify_reading_diff_identical_answer_only_and_structural():
    passages = [{"id": "p1", "slug": "t-p1", "passage_order": 1, "title": "P1", "body_markdown": "Hello"}]
    questions = [{
        "id": "q1",
        "passage_id": "p1",
        "q_num": 1,
        "question_type": "completion",
        "prompt": "Gap {{1}}",
        "payload": {"template": {"image_storage_path": "img/1.png", "word_limit": "ONE WORD ONLY"}},
        "answer": {"value": "cat"},
    }]
    plan_same = {
        "passage_rows": [{"slug": "t-p1", "passage_order": 1, "title": "P1", "body_markdown": "Hello"}],
        "passage_questions": [("t-p1", [{
            "q_num": 1,
            "question_type": "completion",
            "prompt": "Gap {{1}}",
            "payload": {"template": {"word_limit": "ONE WORD ONLY"}},
            "answer": {"value": "cat"},
        }])],
    }
    assert cv.classify_reading_import_diff(passages, questions, plan_same)["mode"] == "identical"

    plan_ans = {
        "passage_rows": plan_same["passage_rows"],
        "passage_questions": [("t-p1", [{
            **plan_same["passage_questions"][0][1][0],
            "answer": {"value": "dog"},
        }])],
    }
    diff_ans = cv.classify_reading_import_diff(passages, questions, plan_ans)
    assert diff_ans["mode"] == "answer_key_only"
    assert diff_ans["updates"] == [{"id": "q1", "answer": {"value": "dog"}}]

    # Adding 1 question becomes structural (NOT answer_key_only!)
    plan_struct = {
        "passage_rows": plan_same["passage_rows"],
        "passage_questions": [("t-p1", [
            plan_same["passage_questions"][0][1][0],
            {"q_num": 2, "question_type": "completion", "prompt": "Gap {{2}}", "payload": {}, "answer": {"value": "x"}},
        ])],
    }
    assert cv.classify_reading_import_diff(passages, questions, plan_struct)["mode"] == "structural"


def test_classify_listening_diff_answer_only_vs_structural():
    ex_sec = [{"id": "c1", "section_num": 1, "transcript": "Hello world"}]
    ex_ex = [{
        "id": "e1",
        "content_id": "c1",
        "exercise_type": "mcq",
        "order_num": 1,
        "payload": {"questions": [{"q_num": 1, "prompt": "Who?", "answer": "A"}]},
    }]
    in_ans = [{
        "content_row": {"section_num": 1, "transcript": "Hello world"},
        "exercise_rows": [{
            "exercise_type": "mcq",
            "order_num": 1,
            "payload": {"questions": [{"q_num": 1, "prompt": "Who?", "answer": "B"}]},
        }],
    }]
    diff = cv.classify_listening_import_diff(ex_sec, ex_ex, in_ans)
    assert diff["mode"] == "answer_key_only"
    assert diff["updates"][0]["id"] == "e1"

    in_struct = [{
        "content_row": {"section_num": 1, "transcript": "Changed transcript"},
        "exercise_rows": in_ans[0]["exercise_rows"],
    }]
    assert cv.classify_listening_import_diff(ex_sec, ex_ex, in_struct)["mode"] == "structural"


def test_should_replace_depublished_draft_with_attempts_never_overwrites():
    assert cv.should_replace_instead_of_overwrite({"status": "published"}, has_attempts=False, has_deps=False) is True
    assert cv.should_replace_instead_of_overwrite({"status": "draft"}, has_attempts=True, has_deps=False) is True
    assert cv.should_replace_instead_of_overwrite({"status": "draft"}, has_attempts=False, has_deps=True) is True
    assert cv.should_replace_instead_of_overwrite({"status": "draft"}, has_attempts=False, has_deps=False) is False


def test_inherit_policy_fields_copies_level_visibility_and_disables_explanations():
    inherited = cv.build_inherit_policy_fields({
        "course_level": "B2",
        "is_public": True,
        "exam_only": False,
        "public_practice_enabled": True,
        "web_explanation_mode": "with_result",
        "metadata": {"lock": {"hash": "secret"}, "share": {"token": "tok"}},
    })
    assert inherited == {
        "course_level": "B2",
        "is_public": True,
        "exam_only": False,
        "public_practice_enabled": True,
        "web_explanation_mode": "disabled",
    }


def test_reading_commit_answer_key_fix_and_replace_inherit_and_blocked_keeps_draft():
    from routers import admin_reading

    old_id = str(uuid4())
    p1_id = str(uuid4())
    q1_id = str(uuid4())
    cohort_id = str(uuid4())

    db = _FakeDB(
        tables={
            "reading_tests": [{
                "id": old_id,
                "test_id": "RDG-727",
                "title": "Old",
                "status": "draft",  # depublished!
                "course_level": "C1",
                "is_public": True,
                "exam_only": False,
                "public_practice_enabled": True,
                "web_explanation_mode": "with_result",
                "metadata": {"lock": {"password_hash": "h"}, "share": {"token": "t"}},
            }],
            "reading_passages": [{
                "id": p1_id,
                "test_id": old_id,
                "passage_order": 1,
                "title": "P1",
                "slug": "rdg-727-p1",
                "body_markdown": "Body",
                "library": "l3_test",
            }],
            "reading_questions": [{
                "id": q1_id,
                "passage_id": p1_id,
                "q_num": 1,
                "question_type": "completion",
                "prompt": "Gap {{1}}",
                "payload": {},
                "answer": {"value": "A"},
            }],
            "reading_test_attempts": [
                {"id": str(uuid4()), "test_id": old_id, "status": "submitted"},
                {"id": str(uuid4()), "test_id": old_id, "status": "submitted"},
                {"id": str(uuid4()), "test_id": old_id, "status": "submitted"},
            ],
            "exam_content_cohorts": [
                {"content_kind": "reading", "content_id": old_id, "cohort_id": cohort_id},
            ],
            "content_versions": [],
            "content_change_log": [{"id": "log-secret", "kind": "reading_test", "entity_id": old_id, "before": {"secret_answer": "X"}}],
        },
        rpc_handlers={
            "fn_mock_paper_dependencies": lambda params, _db: [],
            "fn_apply_content_in_place_edit": lambda params, _db: {"log_id": "log-1", "updated_count": len(params["p_updates"])},
            "fn_replace_content_version": lambda params, _db: {
                "old_code": "RDG-727-V1",
                "new_version_no": 2,
                "new_entity_id": params["p_new_entity_id"],
            },
        },
    )

    parsed = SimpleNamespace(
        test_id="RDG-727",
        time_limit_minutes_explicit=False,
        as_preview=lambda: {"test_id": "RDG-727"},
    )
    ans_plan = {
        "test_row": {"test_id": "RDG-727", "title": "Old", "module": "academic", "metadata": {}},
        "passage_rows": [{"slug": "rdg-727-p1", "passage_order": 1, "title": "P1", "body_markdown": "Body", "library": "l3_test"}],
        "passage_questions": [("rdg-727-p1", [{"q_num": 1, "question_type": "completion", "prompt": "Gap {{1}}", "payload": {}, "answer": {"value": "B"}}])],
    }

    with patch.object(admin_reading, "supabase_admin", db), \
         patch.object(admin_reading, "validate_reading_test", return_value=[]), \
         patch.object(admin_reading, "build_reading_test_payloads", return_value=ans_plan), \
         patch.object(admin_reading, "_reading_test_dup_warnings", return_value=[]):
        # 1) Luật 2a dry-run + commit
        dry_ans = asyncio.run(admin_reading._commit_l3_parsed(parsed, True, {"id": "admin-1"}))
        assert any("Luật 2a" in w for w in dry_ans["warnings"])
        res_ans = asyncio.run(admin_reading._commit_l3_parsed(parsed, False, {"id": "admin-1"}))
        assert res_ans["action"] == "answer_key_fixed"
        assert res_ans["log_id"] == "log-1"

        # 2) Structural change on depublished draft WITH 3 submitted attempts -> REPLACE (NOT overwrite!)
        struct_plan = {
            "test_row": {"test_id": "RDG-727", "title": "New", "module": "academic", "metadata": {"lock": {"x": 1}, "share": {"token": "t"}}},
            "passage_rows": [{"slug": "rdg-727-p1", "passage_order": 1, "title": "P1", "body_markdown": "Changed body", "library": "l3_test"}],
            "passage_questions": ans_plan["passage_questions"],
        }
        with patch.object(admin_reading, "build_reading_test_payloads", return_value=struct_plan):
            dry_rep = asyncio.run(admin_reading._commit_l3_parsed(parsed, True, {"id": "admin-1"}))
            assert "Sẽ thay bản 1, bản cũ vào lịch sử, giữ 3 bài nộp." in dry_rep["warnings"]
            assert "Bản mới chưa có lời giải web." in dry_rep["warnings"]

            res_rep = asyncio.run(admin_reading._commit_l3_parsed(parsed, False, {"id": "admin-1"}))
            assert res_rep["action"] == "replaced"
            draft_id = res_rep["committed_id"]
            assert draft_id != old_id
            # Verify draft inherited course_level, visibility, cohorts BEFORE RPC call, with NO password/share and disabled explanations.
            draft_row = next(r for r in db.tables["reading_tests"] if r["id"] == draft_id)
            assert draft_row["course_level"] == "C1"
            assert draft_row["is_public"] is True and draft_row["exam_only"] is False
            assert draft_row["public_practice_enabled"] is True
            assert draft_row["web_explanation_mode"] == "disabled"
            assert "lock" not in draft_row["metadata"] and "share" not in draft_row["metadata"]
            cohort_links = [r for r in db.tables["exam_content_cohorts"] if r["content_id"] == draft_id]
            assert [r["cohort_id"] for r in cohort_links] == [cohort_id]
            # Order check: cohort copy happened BEFORE fn_replace_content_version RPC
            ev_cohort = next(i for i, e in enumerate(db.events) if e[0] == "insert" and e[1] == "exam_content_cohorts")
            ev_rpc = next(i for i, e in enumerate(db.events) if e[0] == "rpc" and e[1] == "fn_replace_content_version")
            assert ev_cohort < ev_rpc

            # 3) Blocked replace raises 409 AND keeps the draft saved!
            db.rpc_handlers["fn_replace_content_version"] = lambda _p, _d: (_ for _ in ()).throw(RuntimeError("content_version_blocked"))
            with pytest.raises(HTTPException) as exc:
                asyncio.run(admin_reading._commit_l3_parsed(parsed, False, {"id": "admin-1"}))
            assert exc.value.status_code == 409
            assert exc.value.detail["action"] == "draft_saved"
            saved_draft_id = exc.value.detail["draft_id"]
            assert any(r["id"] == saved_draft_id for r in db.tables["reading_tests"])


def test_history_never_returns_before_and_reuse_calls_rpc_mode_reuse():
    from routers import admin_reading

    fam_id = str(uuid4())
    v1_id = str(uuid4())
    v2_id = str(uuid4())
    db = _FakeDB(
        tables={
            "reading_tests": [
                {"id": v1_id, "test_id": "H-1-V1", "title": "V1", "status": "archived"},
                {"id": v2_id, "test_id": "H-1", "title": "V2", "status": "published"},
            ],
            "content_versions": [
                {"kind": "reading_test", "entity_id": v1_id, "family_id": fam_id, "version_no": 1, "role": "old"},
                {"kind": "reading_test", "entity_id": v2_id, "family_id": fam_id, "version_no": 2, "role": "current"},
            ],
            "reading_test_attempts": [
                {"id": str(uuid4()), "test_id": v1_id, "status": "submitted"},
            ],
            "content_change_log": [
                {"id": "l1", "kind": "reading_test", "entity_id": v2_id, "before": {"answer": "TOP-SECRET"}},
            ],
        },
        rpc_handlers={
            "fn_replace_content_version": lambda params, _db: {"mode": params["p_mode"], "old": params["p_old_entity_id"], "new": params["p_new_entity_id"]},
        },
    )

    with patch.object(admin_reading, "supabase_admin", db), \
         patch.object(admin_reading, "require_admin", return_value={"id": "admin-1"}):
        hist = asyncio.run(admin_reading.list_reading_test_versions("H-1", "Bearer x"))
        assert "before" not in str(hist)
        assert [v["version_no"] for v in hist["versions"]] == [2, 1]
        assert hist["versions"][1]["submitted_attempt_count"] == 1

        reuse = asyncio.run(admin_reading.reuse_reading_test_version("H-1", v1_id, "Bearer x"))
        assert reuse == {"mode": "reuse", "old": v2_id, "new": v1_id}


def test_fetch_non_current_ids_excludes_only_explicit_non_current():
    old_id, copy_id, cur_id = str(uuid4()), str(uuid4()), str(uuid4())
    db = _FakeDB(tables={
        "content_versions": [
            {"id": "1", "kind": "reading_test", "entity_id": old_id, "role": "old"},
            {"id": "2", "kind": "reading_test", "entity_id": copy_id, "role": "exam_copy"},
            {"id": "3", "kind": "reading_test", "entity_id": cur_id, "role": "current"},
        ]
    })
    assert cv.fetch_non_current_entity_ids(db, "reading_test") == {old_id, copy_id}
