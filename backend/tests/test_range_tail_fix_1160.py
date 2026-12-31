"""Tests for Mục 1160 tail-fix PR (D-1518): 2 app reads + 5 operational scripts.

Uses a tie-shuffling fake PostgREST DB (fixed seed 1160) with >1,000 rows so
every pagination loop crosses page boundaries and proves complete, duplicate-free
reads with unique tie-breakers.
"""
from __future__ import annotations

import random
from types import SimpleNamespace

from scripts import (
    bind_revision_web_explanations,
    import_cambridge_web_explanations,
    import_writing_prompts,
    migrate_writing_images,
    seed_kp_prerequisites,
)
from services import student_course, student_home_aggregator


class _ShuffleQuery:
    def __init__(self, table_name: str, db: _TieShuffleDB):
        self._table = table_name
        self._db = db
        self._eqs: list[tuple[str, object]] = []
        self._ins: list[tuple[str, set[object]]] = []
        self._not_null: list[str] = []
        self._orders: list[tuple[str, bool]] = []
        self._range: tuple[int, int] | None = None
        self._limit: int | None = None
        self._count_exact = False
        self._negate = False
        self._write_op: tuple[str, object] | None = None

    @property
    def not_(self):
        self._negate = True
        return self

    def select(self, *_args, **kwargs):
        self._count_exact = kwargs.get("count") == "exact"
        return self

    def eq(self, col, val):
        self._eqs.append((col, val))
        return self

    def in_(self, col, vals):
        self._ins.append((col, set(vals)))
        return self

    def is_(self, col, val):
        if self._negate and val == "null":
            self._not_null.append(col)
        self._negate = False
        return self

    def gte(self, *_args):
        return self

    def order(self, col, *, desc: bool = False):
        self._orders.append((col, bool(desc)))
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def upsert(self, payload, **_kwargs):
        self._write_op = ("upsert", payload)
        return self

    def insert(self, payload):
        self._write_op = ("insert", payload)
        return self

    def execute(self):
        if self._write_op is not None:
            self._db.writes.append((self._table, self._write_op[0], self._write_op[1]))
            return SimpleNamespace(data=self._write_op[1], count=None)

        rows = [dict(r) for r in self._db.tables.get(self._table, [])]
        for col, val in self._eqs:
            rows = [r for r in rows if r.get(col) == val]
        for col, vals in self._ins:
            rows = [r for r in rows if r.get(col) in vals]
        for col in self._not_null:
            rows = [r for r in rows if r.get(col) is not None]
        total = len(rows)

        self._db.rng.shuffle(rows)
        for col, desc in reversed(self._orders):
            rows.sort(key=lambda r: (r.get(col) is None, r.get(col) or ""), reverse=desc)

        self._db.calls.append((self._table, list(self._orders), self._range))
        if self._range is not None:
            lo, hi = self._range
            rows = rows[lo:hi + 1]
        elif self._limit is not None:
            rows = rows[:self._limit]
        return SimpleNamespace(data=rows, count=total if self._count_exact else None)


class _TieShuffleDB:
    def __init__(self, tables: dict[str, list[dict]], seed: int = 1160):
        self.tables = tables
        self.rng = random.Random(seed)
        self.calls: list[tuple[str, list[tuple[str, bool]], tuple[int, int] | None]] = []
        self.writes: list[tuple[str, str, object]] = []
        self.rpcs: list[tuple[str, dict]] = []

    def table(self, name: str) -> _ShuffleQuery:
        return _ShuffleQuery(name, self)

    def rpc(self, name: str, params: dict):
        self.rpcs.append((name, params))
        return SimpleNamespace(execute=lambda: SimpleNamespace(data=None))


def test_student_home_aggregator_missed_words_paged_with_id_tiebreaker(monkeypatch):
    import services.quiz_service as qs
    monkeypatch.setattr(qs, "mastered_item_keys", lambda *_a, **_kw: set())
    monkeypatch.setattr(student_home_aggregator, "_QUIZ_PAGE", 1000)

    # 1,200 rows sharing item_keys across 2 banks + unique ids.
    word_rows = [
        {"id": f"ws-{i:04d}", "user_id": "u-1", "bank_id": "b-1" if i % 2 == 0 else "b-2",
         "item_key": f"w-{i % 10}", "wrong_count": 1 if i == 1199 else 0}
        for i in range(1200)
    ]
    db = _TieShuffleDB({
        "quiz_banks": [
            {"id": "b-1", "skill_area": "vocab"},
            {"id": "b-2", "skill_area": "vocab"},
        ],
        "quiz_word_stats": word_rows,
        "quiz_sessions": [],
    }, seed=1160)

    res = student_home_aggregator._vocab_quiz_progress(db, "u-1")
    ws_calls = [c for c in db.calls if c[0] == "quiz_word_stats"]
    assert len(ws_calls) == 2
    assert all(c[1] == [("item_key", False), ("id", False)] for c in ws_calls)
    assert res["missed"] == {"w-9"}


def test_student_course_lesson_progress_batch_ordered_by_id(monkeypatch):
    from services import course_outline

    lessons = [
        {"id": f"lsn-{i:04d}", "course_id": "c-1", "is_published": True}
        for i in range(1100)
    ]
    db = _TieShuffleDB({
        "courses": [{"id": "c-1", "code": "C1"}],
        "course_lessons": lessons,
        "course_lesson_progress": [
            {"user_id": "u-1", "lesson_id": "lsn-1099", "completed_at": "2026-12-26T10:00:00Z"},
        ],
    }, seed=1160)
    monkeypatch.setattr(course_outline, "supabase_admin", db)
    monkeypatch.setattr(course_outline, "_PAGE", 1000)

    out = student_course._lesson_progress_batch("u-1", ["C1"])
    calls = [c for c in db.calls if c[0] == "course_lessons"]
    assert len(calls) == 2
    assert all(c[1] == [("id", False)] for c in calls)
    assert out["C1"]["total"] == 1100
    assert out["C1"]["done"] == 1


def test_five_operational_scripts_read_all_with_stable_tiebreakers(monkeypatch):
    import config
    import database

    # 1. migrate_writing_images._enumerate
    essays = [
        {"id": f"es-{i:04d}", "task_type": "task1_academic", "prompt_image_url": "https://img.example/x.png"}
        for i in range(1100)
    ]
    db1 = _TieShuffleDB({"writing_prompts": [], "writing_essays": essays}, seed=1160)
    _prompts, found_essays = migrate_writing_images._enumerate(db1)
    assert len({r["id"] for r in found_essays}) == 1100
    e_calls = [c for c in db1.calls if c[0] == "writing_essays"]
    assert len(e_calls) == 2 and all(c[1] == [("id", False)] for c in e_calls)

    # 2. import_writing_prompts.Store.list_prompts
    prompts = [
        {"id": f"wp-{i:04d}", "created_at": "2026-12-26T10:00:00+00:00"}
        for i in range(1100)
    ]
    db2 = _TieShuffleDB({"writing_prompts": prompts}, seed=1160)
    monkeypatch.setattr(database, "supabase_admin", db2)
    got_prompts = import_writing_prompts.Store().list_prompts()
    assert len({r["id"] for r in got_prompts}) == 1100
    assert len(db2.calls) == 2 and all(c[1] == [("created_at", False), ("id", False)] for c in db2.calls)

    # 3. import_cambridge_web_explanations.commit_rows
    objs = [
        {
            "id": f"ob-{i:04d}",
            "object_id": f"o-{i:04d}",
            "content_version": "v1",
            "reading_test_id": "rev-1",
            "source_hash": "h",
            "binding_status": "UNBOUND_INTERNAL_QA" if i == 1099 else "BOUND",
            "is_current": True,
        }
        for i in range(1100)
    ]
    db3 = _TieShuffleDB({"web_explanation_objects": objs}, seed=1160)
    monkeypatch.setattr(database, "supabase_admin", db3)
    monkeypatch.setattr(config.settings, "ENVIRONMENT", "staging")
    monkeypatch.setattr(config.settings, "SUPABASE_URL", "https://testref.supabase.co")

    def _fake_bind(rows, *_a, **_kw):
        for r in rows:
            r["binding_status"] = "BOUND"

    monkeypatch.setattr(import_cambridge_web_explanations, "_bind_test_ids", _fake_bind)
    incoming = [
        {"object_id": f"o-{i:04d}", "content_version": "v1", "source_hash": "h"}
        for i in range(1100)
    ]
    import_cambridge_web_explanations.commit_rows(incoming, confirmed_ref="testref")
    expl_calls = [c for c in db3.calls if c[0] == "web_explanation_objects"]
    assert len(expl_calls) == 2
    assert all(c[1] == [("id", False)] for c in expl_calls)
    upgraded_ids = [r["object_id"] for tbl, op, batch in db3.writes if tbl == "web_explanation_objects" and op == "upsert" for r in batch]
    assert upgraded_ids == ["o-1099"]

    # 4. bind_revision_web_explanations.load_inputs (revision_objects .order("object_id").order("id"))
    monkeypatch.setattr(bind_revision_web_explanations, "source_test_id_for", lambda *_a, **_kw: "SRC")
    monkeypatch.setattr(bind_revision_web_explanations, "_paper_questions", lambda *_a, **_kw: ({}, {}))
    monkeypatch.setattr(bind_revision_web_explanations, "_mcq_multi_groups", lambda *_a, **_kw: {})
    db4 = _TieShuffleDB({
        "reading_tests": [
            {"id": "src-1", "test_id": "SRC", "status": "published"},
            {"id": "rev-1", "test_id": "REV", "status": "published"},
        ],
        "web_explanation_objects": objs,
    }, seed=1160)
    loaded = bind_revision_web_explanations.load_inputs(db4, "reading", "REV")
    assert len({r["id"] for r in loaded["revision_objects"]}) == 1100
    rev_calls = [c for c in db4.calls if c[0] == "web_explanation_objects" and c[1] and c[1][0][0] == "object_id"]
    assert len(rev_calls) == 2
    assert all(c[1] == [("object_id", False), ("id", False)] for c in rev_calls)

    # 5. seed_kp_prerequisites._grammar_kp_index & _existing_edges
    kps = [
        {"id": f"kp-{i:04d}", "kp_type": "grammar", "ref_slug": f"s-{i:04d}", "anchor": ""}
        for i in range(1100)
    ]
    prereqs = [
        {"kp_id": f"kp-{(i % 550):04d}", "prereq_kp_id": f"kp-{(i // 550 + 550):04d}"}
        for i in range(1100)
    ]
    db5 = _TieShuffleDB({"knowledge_points": kps, "kp_prerequisites": prereqs}, seed=1160)
    monkeypatch.setattr(seed_kp_prerequisites, "supabase_admin", db5)
    assert len(seed_kp_prerequisites._grammar_kp_index()) == 1100
    assert len(seed_kp_prerequisites._existing_edges()) == 1100
    kp_calls = [c for c in db5.calls if c[0] == "knowledge_points"]
    pr_calls = [c for c in db5.calls if c[0] == "kp_prerequisites"]
    assert len(kp_calls) == 2 and all(c[1] == [("id", False)] for c in kp_calls)
    assert len(pr_calls) == 2 and all(c[1] == [("kp_id", False), ("prereq_kp_id", False)] for c in pr_calls)
