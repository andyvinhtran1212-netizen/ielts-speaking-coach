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

    def like(self, col, pattern):
        self.filters.append(("like", col, pattern, self.not_mode))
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
        self.range_bounds = (int(start), int(end))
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
            elif kind == "like":
                prefix = str(val).rstrip("%").replace("\\%", "%").replace("\\_", "_").replace("\\\\", "\\")
                ok = str(rval or "").startswith(prefix)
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
            bounds = getattr(self, "range_bounds", None)
            if bounds is not None:
                s, e = bounds
                matched = matched[s:e + 1]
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
                "module": "academic",
                "status": "published",
                "course_level": "C1",
                "is_public": True,
                "exam_only": False,
                "public_practice_enabled": True,
                "web_explanation_mode": "with_result",
                "metadata": {"access": {"locked": True, "password": "secret"}, "share": {"token": "t"}},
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
            assert any("mật khẩu" in w for w in dry_rep["warnings"])

            # D2: locked paper MUST 409 without confirm_unlock=True!
            with pytest.raises(HTTPException) as lock_exc:
                asyncio.run(admin_reading._commit_l3_parsed(parsed, False, {"id": "admin-1"}))
            assert lock_exc.value.status_code == 409
            assert "mật khẩu" in str(lock_exc.value.detail)

            res_rep = asyncio.run(
                admin_reading._commit_l3_parsed(parsed, False, {"id": "admin-1"}, confirm_unlock=True)
            )
            assert res_rep["action"] == "replaced"
            draft_id = res_rep["committed_id"]
            assert draft_id != old_id
            # Verify draft inherited course_level, visibility, cohorts BEFORE RPC call, with NO password/share and disabled explanations.
            draft_row = next(r for r in db.tables["reading_tests"] if r["id"] == draft_id)
            assert draft_row["course_level"] == "C1"
            assert draft_row["is_public"] is True and draft_row["exam_only"] is False
            assert draft_row["public_practice_enabled"] is True
            assert draft_row["web_explanation_mode"] == "disabled"
            assert "access" not in draft_row["metadata"] and "lock" not in draft_row["metadata"] and "share" not in draft_row["metadata"]
            cohort_links = [r for r in db.tables["exam_content_cohorts"] if r["content_id"] == draft_id]
            assert [r["cohort_id"] for r in cohort_links] == [cohort_id]
            # Order check: cohort copy happened BEFORE fn_replace_content_version RPC
            ev_cohort = next(i for i, e in enumerate(db.events) if e[0] == "insert" and e[1] == "exam_content_cohorts")
            ev_rpc = next(i for i, e in enumerate(db.events) if e[0] == "rpc" and e[1] == "fn_replace_content_version")
            assert ev_cohort < ev_rpc

            # 3) Blocked replace raises 409 AND keeps the draft saved!
            db.rpc_handlers["fn_replace_content_version"] = lambda _p, _d: (_ for _ in ()).throw(RuntimeError("content_version_blocked"))
            with pytest.raises(HTTPException) as exc:
                asyncio.run(admin_reading._commit_l3_parsed(parsed, False, {"id": "admin-1"}, confirm_unlock=True))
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


# ── Review round 1 regressions (B1-B6, C1-C4, D1-D4, E) ──────────────────────


def test_b1_b3_b4_reading_diff_catches_all_fields_unchanged_and_in_place():
    from services.content_versions import classify_reading_import_diff

    ex_test = {
        "title": "Demo",
        "module": "academic",
        "time_limit_minutes": 60,
        "passage_count": 1,
        "total_questions": 1,
        "band_target": 6.5,
    }
    ex_passages = [{
        "id": "p1",
        "slug": "p-1",
        "passage_order": 1,
        "title": "P1",
        "body_markdown": "Body",
        "word_count": 100,
        "estimated_minutes": 20,
        "topic_tags": ["tech"],
        "metadata": {"translation_vi": "Dich cu"},
    }]
    ex_questions = [{
        "id": "q1",
        "passage_id": "p1",
        "q_num": 1,
        "question_type": "completion",
        "prompt": "Q1",
        "payload": {"solution": {"steps": ["old"]}},
        "answer": {"answer": "A", "alternatives": []},
        "skill_tag": "detail",
        "sub_skill": "scan",
        "explanation": "Exp old",
        "order_num": 1,
    }]
    base_plan = {
        "test_row": dict(ex_test),
        "passage_rows": [{k: v for k, v in ex_passages[0].items() if k != "id"}],
        "passage_questions": [("p-1", [{k: v for k, v in ex_questions[0].items() if k not in ("id", "passage_id")}])],
    }

    # B3: identical -> identical (caller returns action='unchanged', no writes)
    assert classify_reading_import_diff(
        ex_passages, ex_questions, base_plan, existing_test=ex_test
    )["mode"] == "identical"

    # B1: answer + explanation + title + duration -> structural (NOT answer_key_only!)
    combo = {
        "test_row": {**ex_test, "title": "New Title", "time_limit_minutes": 45},
        "passage_rows": base_plan["passage_rows"],
        "passage_questions": [("p-1", [{
            **base_plan["passage_questions"][0][1][0],
            "answer": {"answer": "B", "alternatives": []},
            "explanation": "Exp new",
        }])],
    }
    assert classify_reading_import_diff(
        ex_passages, ex_questions, combo, existing_test=ex_test
    )["mode"] == "structural"

    # B1/B4: answer + explanation only (same test & passage) -> in_place_edit (supported by RPC 521)
    exp_and_ans = {
        "test_row": dict(ex_test),
        "passage_rows": base_plan["passage_rows"],
        "passage_questions": [("p-1", [{
            **base_plan["passage_questions"][0][1][0],
            "answer": {"answer": "B", "alternatives": []},
            "explanation": "Exp new",
        }])],
    }
    diff_exp = classify_reading_import_diff(
        ex_passages, ex_questions, exp_and_ans, existing_test=ex_test
    )
    assert diff_exp["mode"] == "in_place_edit"
    assert diff_exp["changed_fields"] == ["answer", "explanation"]
    assert diff_exp["updates"] == [{
        "id": "q1",
        "answer": {"answer": "B", "alternatives": []},
        "explanation": "Exp new",
    }]

    # B4: passage metadata only (unsupported by RPC 521) -> unsupported_in_place
    meta_only = {
        "test_row": dict(ex_test),
        "passage_rows": [{**base_plan["passage_rows"][0], "metadata": {"translation_vi": "Dich moi"}}],
        "passage_questions": base_plan["passage_questions"],
    }
    diff_meta = classify_reading_import_diff(
        ex_passages, ex_questions, meta_only, existing_test=ex_test
    )
    assert diff_meta["mode"] == "unsupported_in_place"
    assert "passage.metadata" in diff_meta["unsupported_fields"]


def test_b2_listening_diff_requires_matching_audio_and_section_metadata():
    from services.content_versions import classify_listening_import_diff

    ex_test = {
        "title": "Lis 1",
        "version": "1.0",
        "band_target": 6.5,
        "accent_profile": ["uk_rp"],
        "themes": {"s1": "work"},
        "cue_points": [{"section": 1, "timestamp_seconds": 10.0}],
        "test_type": "full",
        "full_audio_duration_seconds": 600,
        "full_audio_size_bytes": 100000,
        "metadata": {"section_offsets": {"S1": 10.0}, "band_conversion": [], "full_audio_sha256": "abc"},
    }
    ex_sections = [{
        "id": "sec1",
        "section_num": 1,
        "title": "S1",
        "transcript": "Hello",
        "accent_tag": "uk",
        "cefr_level": "B2",
        "ielts_section": 1,
        "topic_tags": ["t1"],
        "metadata": {"section_offset": 10.0, "dictation_segments": []},
    }]
    ex_exercises = [{
        "id": "ex1",
        "content_id": "sec1",
        "exercise_type": "completion",
        "order_num": 1,
        "cefr_level": "B2",
        "payload": {"answer": "cat", "map_image_storage_path": "maps/m1.png"},
    }]
    in_sections = [{
        "section_num": 1,
        "content_row": {k: v for k, v in ex_sections[0].items() if k != "id"},
        "exercise_rows": [{
            "exercise_type": "completion",
            "order_num": 1,
            "cefr_level": "B2",
            "payload": {"answer": "dog"},
        }],
    }]
    in_meta = {
        "title": "Lis 1",
        "version": "1.0",
        "band_target": 6.5,
        "accent_profile": ["uk_rp"],
        "themes": {"s1": "work"},
        "cue_points": [{"section": 1, "timestamp_seconds": 10.0}],
        "test_type": "full",
        "full_audio_duration_seconds": 600,
        "full_audio_size_bytes": 100000,
        "full_audio_sha256": "abc",
        "metadata": {"section_offsets": {"S1": 10.0}, "band_conversion": []},
    }

    # Matching audio + only answer changed -> answer_key_only AND preserves map_image_*
    d_ans = classify_listening_import_diff(
        ex_sections, ex_exercises, in_sections, existing_test=ex_test, incoming_test_meta=in_meta
    )
    assert d_ans["mode"] == "answer_key_only"
    assert d_ans["updates"][0]["payload"]["map_image_storage_path"] == "maps/m1.png"

    # Different audio sha256 -> structural (never drops new audio silently!)
    d_audio = classify_listening_import_diff(
        ex_sections, ex_exercises, in_sections,
        existing_test=ex_test, incoming_test_meta={**in_meta, "full_audio_sha256": "xyz"},
    )
    assert d_audio["mode"] == "structural"

    # Missing audio metadata -> fail-closed structural!
    d_missing = classify_listening_import_diff(
        ex_sections, ex_exercises, in_sections, existing_test=ex_test, incoming_test_meta=None
    )
    assert d_missing["mode"] == "structural"


def test_b5_b6_reading_replace_preserves_duration_test_type_and_images_with_warning():
    from routers import admin_reading

    old_id = str(uuid4())
    p1_id = str(uuid4())
    db = _FakeDB(
        tables={
            "reading_tests": [{
                "id": old_id,
                "test_id": "RDG-IMG",
                "title": "Old",
                "module": "academic",
                "test_type": "mini",
                "time_limit_minutes": 42,
                "status": "published",
                "metadata": {},
            }],
            "reading_passages": [{
                "id": p1_id,
                "test_id": old_id,
                "slug": "p1",
                "passage_order": 1,
                "title": "P1",
                "body_markdown": "Old body",
                "library": "l3_test",
            }],
            "reading_questions": [
                {
                    "id": str(uuid4()),
                    "passage_id": p1_id,
                    "q_num": 1,
                    "question_type": "diagram",
                    "prompt": "Q1",
                    "payload": {"template": {"image_storage_path": "img/q1.png", "image_format": "png"}},
                    "answer": {"answer": "A"},
                },
                {
                    "id": str(uuid4()),
                    "passage_id": p1_id,
                    "q_num": 99,
                    "question_type": "diagram",
                    "prompt": "Q99",
                    "payload": {"template": {"image_storage_path": "img/q99.png"}},
                    "answer": {"answer": "Z"},
                },
            ],
            "exam_content_cohorts": [],
            "content_versions": [],
        },
        rpc_handlers={
            "fn_mock_paper_dependencies": lambda _p, _d: [],
            "fn_replace_content_version": lambda params, _d: {"old_code": "RDG-IMG-V1", "new_version_no": 2},
        },
    )
    parsed = SimpleNamespace(
        test_id="RDG-IMG",
        time_limit_minutes_explicit=False,
        as_preview=lambda: {"test_id": "RDG-IMG"},
    )
    plan = {
        "test_row": {"test_id": "RDG-IMG", "title": "New", "module": "academic", "time_limit_minutes": 20},
        "passage_rows": [{"slug": "p1", "passage_order": 1, "title": "P1", "body_markdown": "New body", "library": "l3_test"}],
        "passage_questions": [("p1", [{"q_num": 1, "question_type": "diagram", "prompt": "Q1", "payload": {"template": {}}, "answer": {"answer": "A"}}])],
    }
    with patch.object(admin_reading, "supabase_admin", db), \
         patch.object(admin_reading, "validate_reading_test", return_value=[]), \
         patch.object(admin_reading, "build_reading_test_payloads", return_value=plan), \
         patch.object(admin_reading, "_reading_test_dup_warnings", return_value=[]):
        out = asyncio.run(admin_reading._commit_l3_parsed(parsed, False, {"id": "admin-1"}))
    assert out["action"] == "replaced"
    draft = next(r for r in db.tables["reading_tests"] if r["id"] == out["committed_id"])
    assert draft["time_limit_minutes"] == 42
    assert draft["test_type"] == "mini"
    new_p = next(p for p in db.tables["reading_passages"] if p["test_id"] == out["committed_id"])
    new_q = next(q for q in db.tables["reading_questions"] if q["passage_id"] == new_p["id"])
    assert new_q["payload"]["template"]["image_storage_path"] == "img/q1.png"
    assert any("Q99" in w for w in out["warnings"])


def test_c1_c2_c3_reading_non_published_single_pending_draft_and_readback_cleanup():
    from routers import admin_reading

    # C1: draft paper with submitted attempts -> 409 upfront, NO draft created
    old_draft_id = str(uuid4())
    db_c1 = _FakeDB(
        tables={
            "reading_tests": [{
                "id": old_draft_id, "test_id": "RDG-C1", "title": "Old", "module": "academic",
                "status": "draft", "metadata": {},
            }],
            "reading_passages": [{"id": "p1", "test_id": old_draft_id, "slug": "p1", "passage_order": 1, "title": "P1", "body_markdown": "Old", "library": "l3_test"}],
            "reading_questions": [],
            "reading_test_attempts": [{"id": str(uuid4()), "test_id": old_draft_id, "status": "submitted"}],
        },
        rpc_handlers={"fn_mock_paper_dependencies": lambda _p, _d: []},
    )
    parsed_c1 = SimpleNamespace(test_id="RDG-C1", time_limit_minutes_explicit=False, as_preview=lambda: {})
    plan_c1 = {
        "test_row": {"test_id": "RDG-C1", "title": "New", "module": "academic"},
        "passage_rows": [{"slug": "p1", "passage_order": 1, "title": "P1", "body_markdown": "New", "library": "l3_test"}],
        "passage_questions": [],
    }
    with patch.object(admin_reading, "supabase_admin", db_c1), \
         patch.object(admin_reading, "validate_reading_test", return_value=[]), \
         patch.object(admin_reading, "build_reading_test_payloads", return_value=plan_c1):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(admin_reading._commit_l3_parsed(parsed_c1, False, {"id": "admin-1"}))
    assert exc.value.status_code == 409
    assert len(db_c1.tables["reading_tests"]) == 1  # NO draft created!

    # C2: retrying blocked replace keeps AT MOST 1 pending draft and logs before retiring old draft (D3)
    old_pub_id = str(uuid4())
    db_c2 = _FakeDB(
        tables={
            "reading_tests": [{
                "id": old_pub_id, "test_id": "RDG-C2", "title": "Old", "module": "academic",
                "status": "published", "metadata": {},
            }],
            "reading_passages": [{"id": "p1", "test_id": old_pub_id, "slug": "p1", "passage_order": 1, "title": "P1", "body_markdown": "Old", "library": "l3_test"}],
            "reading_questions": [],
            "exam_content_cohorts": [],
            "content_versions": [],
            "content_change_log": [],
        },
        rpc_handlers={
            "fn_mock_paper_dependencies": lambda _p, _d: [],
            "fn_replace_content_version": lambda _p, _d: (_ for _ in ()).throw(RuntimeError("content_version_blocked")),
        },
    )
    parsed_c2 = SimpleNamespace(test_id="RDG-C2", time_limit_minutes_explicit=False, as_preview=lambda: {})
    plan_c2 = {
        "test_row": {"test_id": "RDG-C2", "title": "New", "module": "academic"},
        "passage_rows": [{"slug": "p1", "passage_order": 1, "title": "P1", "body_markdown": "New", "library": "l3_test"}],
        "passage_questions": [],
    }
    with patch.object(admin_reading, "supabase_admin", db_c2), \
         patch.object(admin_reading, "validate_reading_test", return_value=[]), \
         patch.object(admin_reading, "build_reading_test_payloads", return_value=plan_c2):
        with pytest.raises(HTTPException) as e1:
            asyncio.run(admin_reading._commit_l3_parsed(parsed_c2, False, {"id": "admin-1"}))
        with pytest.raises(HTTPException) as e2:
            asyncio.run(admin_reading._commit_l3_parsed(parsed_c2, False, {"id": "admin-1"}))
    assert e1.value.status_code == 409 and e2.value.status_code == 409
    drafts = [r for r in db_c2.tables["reading_tests"] if r["status"] == "draft"]
    assert len(drafts) == 1
    assert drafts[0]["id"] == e2.value.detail["draft_id"]
    assert len(db_c2.tables["content_change_log"]) == 1  # D3 logged before deleting old draft

    # C3: ambiguous 500 error cleans up ONLY if read-back confirms draft is still uncommitted
    db_c2.rpc_handlers["fn_replace_content_version"] = lambda _p, _d: (_ for _ in ()).throw(RuntimeError("network drop"))
    with patch.object(admin_reading, "supabase_admin", db_c2), \
         patch.object(admin_reading, "validate_reading_test", return_value=[]), \
         patch.object(admin_reading, "build_reading_test_payloads", return_value=plan_c2):
        with pytest.raises(HTTPException) as e3:
            asyncio.run(admin_reading._commit_l3_parsed(parsed_c2, False, {"id": "admin-1"}))
    assert e3.value.status_code == 500
    assert len([r for r in db_c2.tables["reading_tests"] if r["status"] == "draft"]) == 1


def test_c4_listening_packaged_test_rejected_upfront():
    from io import BytesIO
    from unittest.mock import AsyncMock
    from fastapi import UploadFile
    from routers.listening import admin_import

    ex_row = {
        "id": str(uuid4()),
        "test_id": "LIS-PKG",
        "title": "Packaged",
        "status": "published",
        "content_package_id": str(uuid4()),
    }
    parsed = SimpleNamespace(ok=True, errors=[], warnings=[], metadata={"test_id": "LIS-PKG"})
    with patch.object(admin_import, "require_admin", AsyncMock(return_value={"id": "admin-1"})), \
         patch.object(admin_import.listening_fulltest_import, "parse_fulltest", return_value=parsed), \
         patch.object(admin_import, "_load_active_listening_test_for_versioning", return_value=(ex_row, [], [])), \
         patch.object(admin_import, "_upload_audio_to_bucket") as mock_upload, \
         patch("services.listening_audio.validate_full_audio", return_value={"duration_seconds": 600, "size_bytes": 100000, "errors": [], "warnings": []}):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(admin_import.admin_import_fulltest_commit(
                question_paper=UploadFile(filename="qp.md", file=BytesIO(b"# qp")),
                solution=UploadFile(filename="sol.md", file=BytesIO(b"# sol")),
                timings=UploadFile(filename="t.json", file=BytesIO(b"{}")),
                audio=UploadFile(filename="a.mp3", file=BytesIO(b"fake-mp3")),
                mini=False,
                authorization="Bearer x",
            ))
    assert exc.value.status_code == 409
    mock_upload.assert_not_called()


def test_d1_d4_and_e_large_non_current_paging():
    from services.content_versions import (
        check_paper_dependencies,
        fetch_page_excluding_non_current,
        resolve_version_entity_id,
    )

    # D1: dependency RPC error raises 503 (never returns [])
    db_fail = _FakeDB(rpc_handlers={"fn_mock_paper_dependencies": lambda _p, _d: (_ for _ in ()).throw(RuntimeError("db down"))})
    with pytest.raises(HTTPException) as exc:
        check_paper_dependencies(db_fail, "reading", str(uuid4()))
    assert exc.value.status_code == 503

    # D4: invalid UUID -> 422 (never queries UUID column)
    db_ok = _FakeDB(tables={"content_versions": []})
    with pytest.raises(HTTPException) as exc_uuid:
        resolve_version_entity_id(db_ok, "reading_test", str(uuid4()), "not-a-uuid")
    assert exc_uuid.value.status_code == 422

    # E: 500 non-current IDs paged in Python without URL overflow
    rows = [{"id": f"id-{i:04d}"} for i in range(520)]
    non_current = {f"id-{i:04d}" for i in range(500)}
    db_big = _FakeDB(tables={"reading_tests": rows})
    items, total = fetch_page_excluding_non_current(
        lambda s, e: db_big.table("reading_tests").select("id", count="exact").range(s, e),
        non_current,
        offset=5,
        limit=10,
    )
    assert total == 20
    assert [r["id"] for r in items] == [f"id-{i:04d}" for i in range(505, 515)]


def test_reading_unchanged_reimport_writes_nothing():
    from routers import admin_reading

    old_id = str(uuid4())
    p1_id = str(uuid4())
    ex_test = {
        "id": old_id, "test_id": "RDG-EQ", "title": "Same", "module": "academic",
        "time_limit_minutes": 60, "passage_count": 1, "total_questions": 1,
        "band_target": 6.5, "status": "published", "metadata": {},
    }
    ex_passage = {
        "id": p1_id, "test_id": old_id, "slug": "p1", "passage_order": 1,
        "title": "P1", "body_markdown": "Body", "word_count": 10,
        "estimated_minutes": 5, "topic_tags": [], "metadata": {}, "library": "l3_test",
    }
    ex_q = {
        "id": str(uuid4()), "passage_id": p1_id, "q_num": 1,
        "question_type": "completion", "prompt": "Q1", "payload": {},
        "answer": {"answer": "A"}, "skill_tag": "detail", "sub_skill": "",
        "explanation": "", "order_num": 1,
    }
    db = _FakeDB(tables={
        "reading_tests": [ex_test],
        "reading_passages": [ex_passage],
        "reading_questions": [ex_q],
    })
    parsed = SimpleNamespace(test_id="RDG-EQ", time_limit_minutes_explicit=True, as_preview=lambda: {})
    plan = {
        "test_row": {k: v for k, v in ex_test.items() if k not in ("id", "status", "metadata")},
        "passage_rows": [{k: v for k, v in ex_passage.items() if k not in ("id", "test_id")}],
        "passage_questions": [("p1", [{k: v for k, v in ex_q.items() if k not in ("id", "passage_id")}])],
    }
    with patch.object(admin_reading, "supabase_admin", db), \
         patch.object(admin_reading, "validate_reading_test", return_value=[]), \
         patch.object(admin_reading, "build_reading_test_payloads", return_value=plan):
        out = asyncio.run(admin_reading._commit_l3_parsed(parsed, False, {"id": "admin-1"}))
    assert out["action"] == "unchanged"
    assert not any(ev[0] in ("insert", "update", "delete", "rpc") for ev in db.events)


# ── Round 3 regressions (8 bugs + Postgres RPC test) ──────────────────────────


def test_r3_bug1_draft_reimported_as_published_is_not_unchanged():
    from services.content_versions import classify_reading_import_diff

    ex_test = {
        "title": "Demo", "module": "academic", "time_limit_minutes": 60,
        "passage_count": 1, "total_questions": 1, "band_target": 6.5, "status": "draft",
    }
    plan = {
        "test_row": {**ex_test, "status": "published"},
        "passage_rows": [{"slug": "p1", "passage_order": 1, "title": "P1", "body_markdown": "Body", "word_count": 10, "estimated_minutes": 5, "topic_tags": [], "metadata": {}}],
        "passage_questions": [("p1", [{"q_num": 1, "question_type": "completion", "prompt": "Q1", "payload": {}, "answer": {"answer": "A"}, "skill_tag": "detail", "sub_skill": "", "explanation": "", "order_num": 1}])],
    }
    ex_p = [{"id": "p1", "test_id": "t1", **plan["passage_rows"][0]}]
    ex_q = [{"id": "q1", "passage_id": "p1", **plan["passage_questions"][0][1][0]}]
    assert classify_reading_import_diff(ex_p, ex_q, plan, existing_test=ex_test)["mode"] == "structural"


def test_r3_bug2_unused_draft_with_metadata_only_overwrites_instead_of_409():
    from routers import admin_reading

    draft_id = str(uuid4())
    p1_id = str(uuid4())
    ex_test = {
        "id": draft_id, "test_id": "RDG-META-DRAFT", "title": "D", "module": "academic",
        "time_limit_minutes": 60, "passage_count": 1, "total_questions": 1,
        "band_target": 6.5, "status": "draft", "metadata": {},
    }
    ex_p = {
        "id": p1_id, "test_id": draft_id, "slug": "p1", "passage_order": 1,
        "title": "P1", "body_markdown": "Body", "word_count": 10,
        "estimated_minutes": 5, "topic_tags": [], "metadata": {"translation_vi": "Cu"}, "library": "l3_test",
    }
    ex_q = {
        "id": str(uuid4()), "passage_id": p1_id, "q_num": 1, "question_type": "completion",
        "prompt": "Q1", "payload": {}, "answer": {"answer": "A"}, "skill_tag": "detail",
        "sub_skill": "", "explanation": "", "order_num": 1,
    }
    db = _FakeDB(
        tables={
            "reading_tests": [ex_test],
            "reading_passages": [ex_p],
            "reading_questions": [ex_q],
            "reading_test_attempts": [],
            "content_change_log": [],
        },
        rpc_handlers={"fn_mock_paper_dependencies": lambda _p, _d: []},
    )
    parsed = SimpleNamespace(test_id="RDG-META-DRAFT", time_limit_minutes_explicit=True, as_preview=lambda: {})
    plan = {
        "test_row": {k: v for k, v in ex_test.items() if k not in ("id", "metadata")},
        "passage_rows": [{**{k: v for k, v in ex_p.items() if k not in ("id", "test_id")}, "metadata": {"translation_vi": "Moi"}}],
        "passage_questions": [("p1", [{k: v for k, v in ex_q.items() if k not in ("id", "passage_id")}])],
    }
    with patch.object(admin_reading, "supabase_admin", db), \
         patch.object(admin_reading, "validate_reading_test", return_value=[]), \
         patch.object(admin_reading, "build_reading_test_payloads", return_value=plan):
        out = asyncio.run(admin_reading._commit_l3_parsed(parsed, False, {"id": "admin-1"}))
    assert out["action"] == "updated"
    assert len(db.tables["content_change_log"]) == 1


def test_r3_bug3_bug4_pending_draft_marker_full_snapshot_and_retire_warning():
    from routers import admin_reading
    from services.content_versions import find_unused_pending_drafts, snapshot_draft_before_delete

    old_id = str(uuid4())
    unmarked_id = str(uuid4())
    marked_id = str(uuid4())
    db = _FakeDB(
        tables={
            "reading_tests": [
                {"id": old_id, "test_id": "RDG_A", "status": "published", "metadata": {}},
                {"id": unmarked_id, "test_id": "RDG_A-DRAFT-11111111", "status": "draft", "metadata": {}},
                {"id": marked_id, "test_id": "RDG_A-DRAFT-22222222", "status": "draft", "metadata": {"replace_pending": True, "replaces_entity_id": old_id}},
            ],
            "reading_passages": [{"id": "pm1", "test_id": marked_id, "slug": "pm1-draft", "passage_order": 1, "title": "P", "body_markdown": "B", "library": "l3_test"}],
            "reading_questions": [{"id": "qm1", "passage_id": "pm1", "q_num": 1, "answer": {"answer": "A"}}],
            "content_versions": [],
            "content_change_log": [],
        },
        rpc_handlers={"fn_mock_paper_dependencies": lambda _p, _d: []},
    )
    # Bug 3: ONLY marked draft is matched, and snapshot includes passages & questions.
    found = find_unused_pending_drafts(db, kind="reading_test", base_code="RDG_A", old_entity_id=old_id)
    assert [r["id"] for r in found] == [marked_id]
    snap = snapshot_draft_before_delete(db, "reading_test", found[0])
    assert len(snap["passages"]) == 1 and len(snap["questions"]) == 1

    # Bug 4: stale-draft retirement failure emits warning, never turns replaced into 500.
    db.rpc_handlers["fn_replace_content_version"] = lambda _p, _d: {"old_code": "RDG_A-V1", "new_version_no": 2}
    parsed = SimpleNamespace(test_id="RDG_A", time_limit_minutes_explicit=False, as_preview=lambda: {})
    plan = {
        "test_row": {"test_id": "RDG_A", "title": "New", "module": "academic"},
        "passage_rows": [{"slug": "p1", "passage_order": 1, "title": "P1", "body_markdown": "New", "library": "l3_test"}],
        "passage_questions": [],
    }
    with patch.object(admin_reading, "supabase_admin", db), \
         patch.object(admin_reading, "validate_reading_test", return_value=[]), \
         patch.object(admin_reading, "build_reading_test_payloads", return_value=plan), \
         patch("services.content_versions.log_content_change_before", side_effect=RuntimeError("log boom")):
        res = asyncio.run(admin_reading._commit_l3_parsed(parsed, False, {"id": "admin-1"}))
    assert res["action"] == "replaced"
    assert any("Chưa dọn được bản nháp chờ cũ" in w for w in res["warnings"])


def test_r3_bug5_listening_hashes_old_stored_audio_when_sha_missing():
    import hashlib
    from io import BytesIO
    from unittest.mock import AsyncMock
    from fastapi import UploadFile
    from routers.listening import admin_import

    audio_bytes = b"fake-mp3-exact-bytes"
    old_id = str(uuid4())
    ex_row = {
        "id": old_id, "test_id": "LIS-SHA", "title": "Lis", "version": "1.0",
        "band_target": 6.5, "accent_profile": [], "themes": {}, "cue_points": [],
        "test_type": "full", "status": "published",
        "full_audio_storage_path": "tests/old/full.mp3",
        "full_audio_duration_seconds": 600, "full_audio_size_bytes": len(audio_bytes),
        "metadata": {"section_offsets": {}, "band_conversion": []},
    }
    ex_sections = [{"id": "s1", "section_num": 1, "title": "S1", "transcript": "Hi", "accent_tag": "", "cefr_level": "B2", "ielts_section": 1, "topic_tags": [], "metadata": {}}]
    ex_exercises = [{"id": "e1", "content_id": "s1", "exercise_type": "completion", "order_num": 1, "cefr_level": "B2", "payload": {"answer": "old"}}]
    in_sections = [{"section_num": 1, "content_row": {k: v for k, v in ex_sections[0].items() if k != "id"}, "exercise_rows": [{"exercise_type": "completion", "order_num": 1, "cefr_level": "B2", "payload": {"answer": "new"}}]}]
    parsed = SimpleNamespace(ok=True, errors=[], warnings=[], metadata={"test_id": "LIS-SHA", "title": "Lis", "format_version": "1.0", "band_target": 6.5, "accent_profile": [], "topic_distribution": {}, "section_offsets": {}, "band_conversion": []})
    fake_storage = SimpleNamespace(from_=lambda _b: SimpleNamespace(download=lambda _p: audio_bytes))
    fake_db = SimpleNamespace(storage=fake_storage)

    with patch.object(admin_import, "require_admin", AsyncMock(return_value={"id": "admin-1"})), \
         patch.object(admin_import, "supabase_admin", fake_db), \
         patch.object(admin_import.listening_fulltest_import, "parse_fulltest", return_value=parsed), \
         patch.object(admin_import.listening_fulltest_import, "build_section_persistence", return_value=in_sections), \
         patch.object(admin_import.listening_fulltest_import, "build_cue_points", return_value=[]), \
         patch.object(admin_import, "_load_active_listening_test_for_versioning", return_value=(ex_row, ex_sections, ex_exercises)), \
         patch("services.listening_audio.validate_full_audio", return_value={"duration_seconds": 600, "size_bytes": len(audio_bytes), "errors": [], "warnings": []}), \
         patch("services.content_versions.call_apply_in_place_edit", return_value={"log_id": "l1", "updated_count": 1}) as mock_edit:
        out = asyncio.run(admin_import.admin_import_fulltest_commit(
            question_paper=UploadFile(filename="qp.md", file=BytesIO(b"# qp")),
            solution=UploadFile(filename="sol.md", file=BytesIO(b"# sol")),
            timings=UploadFile(filename="t.json", file=BytesIO(b"{}")),
            audio=UploadFile(filename="a.mp3", file=BytesIO(audio_bytes)),
            mini=False,
            authorization="Bearer x",
        ))
    assert out["action"] == "answer_key_fixed"
    assert mock_edit.call_args.kwargs["entity_id"] == old_id
    assert hashlib.sha256(audio_bytes).hexdigest()


def test_r3_bug6_bug7_l3_test_rows_pages_and_missing_count_503():
    from routers import admin_reading
    from services.content_versions import fetch_page_excluding_non_current

    # Bug 7: missing exact count MUST raise 503 (never len(data))
    class _NoCountQuery:
        def not_(self): return self
        def execute(self): return SimpleNamespace(data=[{"id": "1"}], count=None)

    with pytest.raises(HTTPException) as exc:
        fetch_page_excluding_non_current(lambda _s, _e: _NoCountQuery(), set(), offset=0, limit=10, source_name="reading_tests")
    assert exc.value.status_code == 503

    # Bug 6: _l3_test_rows calls .range() page-by-page even with <= 100 non-current IDs
    ranges_seen: list[tuple[int, int]] = []
    class _RangeQ:
        def __init__(self, table): self.table = table
        def select(self, *_a, **_k): return self
        def order(self, *_a, **_k): return self
        def eq(self, *_a): return self
        def neq(self, *_a): return self
        def gt(self, *_a): return self
        def or_(self, *_a): return self
        def limit(self, *_a): return self
        @property
        def not_(self): return self
        def in_(self, *_a): return self
        def range(self, s, e):
            ranges_seen.append((s, e))
            return self
        def execute(self):
            if self.table == "content_versions":
                return SimpleNamespace(data=[], count=0)
            s, e = ranges_seen[-1]
            rows = [{"id": f"r-{i}", "test_id": f"T-{i}", "title": f"T{i}", "status": "published"} for i in range(s, min(e + 1, 1005))]
            return SimpleNamespace(data=rows, count=1005)

    with patch.object(admin_reading, "supabase_admin", SimpleNamespace(table=lambda t: _RangeQ(t))):
        rows, total = admin_reading._l3_test_rows("published", 1200, include_exam_copies=False, exam_copies_only=False)
    assert total == 1005 and len(rows) == 1005
    assert ranges_seen == [(0, 999), (1000, 1200)]


def test_r3_bug8_reading_solution_only_uses_in_place_edit_with_solution_key():
    from services.content_versions import classify_reading_import_diff

    ex_test = {
        "title": "Sol", "module": "academic", "time_limit_minutes": 60,
        "passage_count": 1, "total_questions": 1, "band_target": 6.5, "status": "published",
    }
    ex_p = [{"id": "p1", "slug": "p1", "passage_order": 1, "title": "P1", "body_markdown": "Body", "word_count": 10, "estimated_minutes": 5, "topic_tags": [], "metadata": {}}]
    ex_q = [{"id": "q1", "passage_id": "p1", "q_num": 1, "question_type": "completion", "prompt": "Q1", "payload": {"solution": {"steps": ["old"]}}, "answer": {"answer": "A"}, "skill_tag": "detail", "sub_skill": "", "explanation": "", "order_num": 1}]
    plan = {
        "test_row": dict(ex_test),
        "passage_rows": [{k: v for k, v in ex_p[0].items() if k != "id"}],
        "passage_questions": [("p1", [{**{k: v for k, v in ex_q[0].items() if k not in ("id", "passage_id")}, "payload": {"solution": {"steps": ["new"]}}}])],
    }
    diff = classify_reading_import_diff(ex_p, ex_q, plan, existing_test=ex_test)
    assert diff["mode"] == "in_place_edit"
    assert diff["changed_fields"] == ["solution"]
    assert diff["updates"] == [{"id": "q1", "solution": {"steps": ["new"]}}]


def test_r4_missing_or_empty_solution_and_explanation_are_kept():
    from services.content_versions import classify_reading_import_diff

    ex_test = {
        "title": "Sol Keep", "module": "academic", "time_limit_minutes": 60,
        "passage_count": 1, "total_questions": 1, "band_target": 6.5, "status": "published",
    }
    ex_p = [{"id": "p1", "slug": "p1", "passage_order": 1, "title": "P1", "body_markdown": "Body", "word_count": 10, "estimated_minutes": 5, "topic_tags": [], "metadata": {}}]
    ex_q = [{
        "id": "q1", "passage_id": "p1", "q_num": 1, "question_type": "completion",
        "prompt": "Q1", "payload": {"solution": {"steps": ["keep"]}},
        "answer": {"answer": "A"}, "skill_tag": "detail", "sub_skill": "",
        "explanation": "Keep explanation", "order_num": 1,
    }]

    # (a) Missing/empty both solution and explanation, everything else identical -> no write + warning
    plan_same = {
        "test_row": dict(ex_test),
        "passage_rows": [{k: v for k, v in ex_p[0].items() if k != "id"}],
        "passage_questions": [("p1", [{
            **{k: v for k, v in ex_q[0].items() if k not in ("id", "passage_id")},
            "payload": {},
            "explanation": "",
        }])],
    }
    diff_same = classify_reading_import_diff(ex_p, ex_q, plan_same, existing_test=ex_test)
    assert diff_same["mode"] == "identical"
    assert diff_same["updates"] == []
    assert diff_same["warnings"] == ["Tệp không có lời giải cho 1 câu, giữ lời giải hiện có"]

    # (b) Answer changed + missing/empty solution and explanation -> answer-only update + warning
    plan_ans = {
        "test_row": dict(ex_test),
        "passage_rows": [{k: v for k, v in ex_p[0].items() if k != "id"}],
        "passage_questions": [("p1", [{
            **{k: v for k, v in ex_q[0].items() if k not in ("id", "passage_id")},
            "answer": {"answer": "B"},
            "payload": {"solution": None},
            "explanation": None,
        }])],
    }
    diff_ans = classify_reading_import_diff(ex_p, ex_q, plan_ans, existing_test=ex_test)
    assert diff_ans["mode"] == "answer_key_only"
    assert diff_ans["changed_fields"] == ["answer"]
    assert diff_ans["updates"] == [{"id": "q1", "answer": {"answer": "B"}}]
    assert diff_ans["warnings"] == ["Tệp không có lời giải cho 1 câu, giữ lời giải hiện có"]


from tests.test_migration_521_content_versions import pg_schema  # noqa: E402,F401


def test_postgres_v2_replace_with_3_submissions_twice_blocked_retry_and_unchanged(pg_schema):
    """Real Postgres RPC check against migration 521 (D-863, D-873, D-895)."""
    import json
    from tests.test_migration_521_content_versions import SQL, _query, _rewrite_schema

    s = pg_schema
    _query(_rewrite_schema(SQL, s))
    actor = uuid4()
    _query(f"INSERT INTO {s}.users (id) VALUES ($1)", actor)

    v1 = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status, is_public, exam_only) VALUES ('RDG-V2PG', 'V1', 'published', true, false) RETURNING id")[0]["id"]
    p1 = _query(f"INSERT INTO {s}.reading_passages (test_id, passage_order, slug) VALUES ($1, 1, 'rdg-v2pg-p1') RETURNING id", v1)[0]["id"]
    q1 = _query(f"INSERT INTO {s}.reading_questions (passage_id, q_num, answer, payload) VALUES ($1, 1, '{{\"answer\":\"A\"}}'::jsonb, '{{\"keep\":1}}'::jsonb) RETURNING id", p1)[0]["id"]
    for _ in range(3):
        aid = _query(
            f"INSERT INTO {s}.reading_test_attempts (test_id, user_id, attempt_purpose, status) "
            f"VALUES ($1, $2, 'practice', 'in_progress') RETURNING id",
            v1,
            uuid4(),
        )[0]["id"]
        _query(f"UPDATE {s}.reading_test_attempts SET status = 'submitted' WHERE id = $1", aid)

    # 1) Replace with 3 submitted attempts -> v2
    v2 = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status, is_public, exam_only) VALUES ('RDG-V2PG-DRAFT-1', 'V2', 'draft', true, false) RETURNING id")[0]["id"]
    _query(f"INSERT INTO {s}.reading_passages (test_id, passage_order, slug) VALUES ($1, 1, 'rdg-v2pg-p1-d1')", v2)
    r1 = json.loads(_query(f"SELECT {s}.fn_replace_content_version('reading_test', $1, $2, $3, 'r1', 'replace') AS res", v1, v2, actor)[0]["res"])
    assert r1["new_version_no"] == 2

    # 2) Replace a second time -> v3
    v3 = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status, is_public, exam_only) VALUES ('RDG-V2PG-DRAFT-2', 'V3', 'draft', true, false) RETURNING id")[0]["id"]
    _query(f"INSERT INTO {s}.reading_passages (test_id, passage_order, slug) VALUES ($1, 1, 'rdg-v2pg-p1-d2')", v3)
    r2 = json.loads(_query(f"SELECT {s}.fn_replace_content_version('reading_test', $1, $2, $3, 'r2', 'replace') AS res", v2, v3, actor)[0]["res"])
    assert r2["new_version_no"] == 3

    # 3) Blocked replace raises content_version_blocked, then succeeds after clearing blocker
    _query(
        f"INSERT INTO {s}.reading_test_attempts (test_id, user_id, attempt_purpose, status) "
        f"VALUES ($1, $2, 'practice', 'in_progress')",
        v3,
        uuid4(),
    )
    v4 = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status, is_public, exam_only) VALUES ('RDG-V2PG-DRAFT-3', 'V4', 'draft', true, false) RETURNING id")[0]["id"]
    _query(f"INSERT INTO {s}.reading_passages (test_id, passage_order, slug) VALUES ($1, 1, 'rdg-v2pg-p1-d3')", v4)
    with pytest.raises(Exception, match="content_version_blocked"):
        _query(f"SELECT {s}.fn_replace_content_version('reading_test', $1, $2, $3, 'r3', 'replace')", v3, v4, actor)
    _query(f"UPDATE {s}.reading_test_attempts SET status = 'submitted' WHERE test_id = $1", v3)
    r3 = json.loads(_query(f"SELECT {s}.fn_replace_content_version('reading_test', $1, $2, $3, 'r3', 'replace') AS res", v3, v4, actor)[0]["res"])
    assert r3["new_version_no"] == 4

    # 4) In-place solution edit on v1 logs before and preserves payload.keep
    _query(
        f"SELECT {s}.fn_apply_content_in_place_edit('reading_test', $1, $2::jsonb, ARRAY['solution'], 'in_place_edit', 'sol', $3)",
        v1, f'[{{"id":"{q1}","solution":{{"steps":["new"]}}}}]', actor,
    )
    updated_payload = json.loads(_query(f"SELECT payload FROM {s}.reading_questions WHERE id = $1", q1)[0]["payload"])
    assert updated_payload["keep"] == 1 and updated_payload["solution"] == {"steps": ["new"]}
