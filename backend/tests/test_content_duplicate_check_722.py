"""Mục 722 (D-852, IMPORT-DUP-CHECK-1) — synthetic duplicate-check tests only.

Zero real exam content; all passages/transcripts/prompts are synthetic fixtures.
"""

from __future__ import annotations

import asyncio
import io
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException, UploadFile

from routers import admin_reading
from routers.admin import topics as admin_topics
from routers.listening import admin_import as listening_import
from scripts import import_writing_prompts as wp_script
from services import content_duplicate_check as dup
from tests.loop_gate import LoopGate, until


def _words(prefix: str, count: int) -> str:
    return " ".join(f"{prefix}{i}" for i in range(count))


class _FakeQuery:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.payload = None
        self.filters: list[tuple[str, object]] = []
        self._start = 0
        self._end: int | None = None

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def insert(self, payload):
        self.op = "insert"
        self.payload = payload
        return self

    def eq(self, col, val):
        self.filters.append((col, val))
        return self

    def neq(self, *_a, **_k):
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, n):
        self._start = 0
        self._end = n - 1
        return self

    def range(self, start, end):
        self._start = start
        self._end = end
        return self

    def execute(self):
        if self.db.on_query is not None:
            self.db.on_query(self.table, self.op)
        if self.table in self.db.fail_tables:
            raise RuntimeError(f"read failed: {self.table}")
        if self.op == "insert":
            self.db.inserts.append((self.table, self.payload))
            rows = self.payload if isinstance(self.payload, list) else [self.payload]
            return SimpleNamespace(data=[{**r, "id": f"new-{i}"} for i, r in enumerate(rows)])
        rows = [dict(r) for r in self.db.tables.get(self.table, [])]
        for col, val in self.filters:
            rows = [r for r in rows if r.get(col) == val]
        if self._end is not None:
            rows = rows[self._start : self._end + 1]
        return SimpleNamespace(data=rows)


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]] | None = None, *, fail_tables: set[str] | None = None):
        self.tables = dict(tables or {})
        self.fail_tables = set(fail_tables or ())
        self.inserts: list[tuple[str, object]] = []
        self.on_query = None

    def table(self, name: str):
        return _FakeQuery(self, name)


# ── Pure module tests ────────────────────────────────────────────────────────

def test_short_text_requires_80_percent_overlap():
    # 20 words -> 16 shingles (< 40).
    base = _words("alpha", 20)
    # Share 14 words -> 10/16 = 62.5% (< 80%, should NOT warn).
    partial = " ".join([f"alpha{i}" for i in range(14)] + [f"beta{i}" for i in range(6)])
    # Share 19 words -> 15/16 = 93.75% (>= 80%, SHOULD warn).
    near_copy = " ".join([f"alpha{i}" for i in range(19)] + ["gamma0"])

    existing = [{"ma": "EX-1", "phan_so": 1, "text": base}]
    assert dup.compare_sections([(1, partial)], existing) == []
    hits = dup.compare_sections([(1, near_copy)], existing)
    assert len(hits) == 1
    assert hits[0]["ma_trung"] == "EX-1"
    assert hits[0]["ti_le"] >= 0.80


def test_one_shared_section_out_of_four_is_detected_with_section_number():
    shared = _words("sharedsec", 80)
    existing = [
        {"ma": "LIS-ORIG", "phan_so": 1, "text": _words("origone", 80)},
        {"ma": "LIS-ORIG", "phan_so": 2, "text": _words("origtwo", 80)},
        {"ma": "LIS-ORIG", "phan_so": 3, "text": shared},
        {"ma": "LIS-ORIG", "phan_so": 4, "text": _words("origfour", 80)},
    ]
    incoming = [
        (1, _words("newone", 80)),
        (2, shared),
        (3, _words("newthree", 80)),
        (4, _words("newfour", 80)),
    ]
    hits = dup.compare_sections(incoming, existing)
    assert len(hits) == 1
    assert hits[0]["ma_trung"] == "LIS-ORIG"
    assert hits[0]["new_phan_so"] == 2
    assert hits[0]["phan_so"] == 3
    assert hits[0]["ti_le"] == 1.0


def test_caps_at_5_codes_per_kind_sorted_highest_ratio_first():
    base_words = [f"tok{i}" for i in range(100)]
    existing = []
    for idx in range(8):
        # Overlap decreases from 100% down to ~50% as idx grows.
        take = 100 - idx * 7
        text = " ".join(base_words[:take] + [f"noise{idx}_{j}" for j in range(100 - take)])
        existing.append({"ma": f"T-{idx}", "phan_so": 1, "text": text})
    hits = dup.compare_sections([(1, " ".join(base_words))], existing)
    assert len(hits) == 5
    assert [h["ma_trung"] for h in hits] == ["T-0", "T-1", "T-2", "T-3", "T-4"]
    assert all(hits[i]["ti_le"] >= hits[i + 1]["ti_le"] for i in range(4))


def test_fetch_all_rows_paginates_past_1000_rows():
    rows = [{"id": f"id-{i:04d}", "test_id": f"T-{i}", "status": "published"} for i in range(1250)]
    db = _FakeDB({"reading_tests": rows})
    loaded = dup.fetch_all_rows(db, "reading_tests", "id, test_id, status")
    assert len(loaded) == 1250
    assert loaded[0]["id"] == "id-0000"
    assert loaded[-1]["id"] == "id-1249"


# ── Reading checks ───────────────────────────────────────────────────────────

def test_reading_code_exact_overwrite_case_only_and_foreign_slug():
    body = _words("river", 80)
    db = _FakeDB({
        "reading_tests": [
            {"id": "u-1", "test_id": "AVR-READ-001", "title": "Synthetic Test One", "status": "published"},
        ],
        "reading_passages": [
            {"id": "p-1", "slug": "owned-passage", "title": "Owned Title", "body_markdown": body,
             "test_id": "u-1", "passage_order": 1, "status": "published"},
        ],
    })
    # Exact Reading test_id match -> "sẽ ghi đè", no self content/title warning.
    _, w_exact = dup.check_reading_test_duplicates(
        db, test_id="AVR-READ-001", title="Synthetic Test One",
        passages=[{"passage_order": 1, "body_markdown": body}],
    )
    assert any("sẽ ghi đè" in w for w in w_exact)
    assert not any("Nội dung" in w for w in w_exact)
    assert not any("Tên trùng" in w for w in w_exact)

    # Case-only difference -> "sẽ tạo đề mới", plus duplicate content warning w/o text leakage.
    _, w_case = dup.check_reading_test_duplicates(
        db, test_id="avr-read-001", title="Another Synthetic Name",
        passages=[{"passage_order": 1, "body_markdown": body}],
    )
    assert any("Mã chỉ khác chữ hoa thường với 'AVR-READ-001', nhập sẽ tạo đề mới." in w for w in w_case)
    assert any("AVR-READ-001" in w and "passage 1" in w for w in w_case)
    assert all("river0" not in w for w in w_case)

    # L1/L2 slug already owned by an L3 test -> warns 409 rejection.
    _, w_slug = dup.check_reading_passage_duplicates(
        db, slug="owned-passage", title="Unique", body_markdown=_words("forest", 80),
    )
    assert any("đang thuộc đề 'AVR-READ-001'" in w and "409" in w for w in w_slug)


def test_reading_bundle_keeps_parser_warnings_first_then_dup_warnings(monkeypatch):
    body = _words("ocean", 80)
    db = _FakeDB({
        "reading_tests": [
            {"id": "u-1", "test_id": "READ-BASE", "title": "Base", "status": "published"},
        ],
        "reading_passages": [
            {"id": "p-1", "slug": "base-p1", "title": "P1", "body_markdown": body,
             "test_id": "u-1", "passage_order": 1, "status": "published"},
        ],
    })
    parsed = SimpleNamespace(
        test_id="READ-COPY",
        title="Copy",
        passages=[{"passage_order": 1, "body_markdown": body, "questions": []}],
        warnings=["PARSER: dropped row 12"],
        time_limit_minutes_explicit=True,
        as_preview=lambda: {"test_id": "READ-COPY", "title": "Copy"},
    )
    monkeypatch.setattr(admin_reading, "require_admin", AsyncMock(return_value={"id": "adm"}))
    monkeypatch.setattr(admin_reading, "supabase_admin", db)
    monkeypatch.setattr(admin_reading, "validate_reading_test", lambda _p: [])
    import services.reading_prose_import as prose_mod
    monkeypatch.setattr(prose_mod, "build_parsed_reading_test_from_prose", lambda *_a, **_k: parsed)

    out = asyncio.run(admin_reading.import_reading_test_bundle(
        test_file=UploadFile(filename="t.md", file=io.BytesIO(b"test")),
        solution_file=UploadFile(filename="s.md", file=io.BytesIO(b"sol")),
        dry_run=True,
        authorization="Bearer t",
    ))
    assert out["warnings"][0] == "PARSER: dropped row 12"
    assert any("READ-BASE" in w for w in out["warnings"][1:])


def test_reading_dup_check_read_failure_returns_warning_not_silence():
    db = _FakeDB(fail_tables={"reading_tests"})
    _, warnings = dup.check_reading_test_duplicates(
        db, test_id="X", title="Y", passages=[{"passage_order": 1, "body_markdown": _words("w", 60)}],
    )
    assert warnings == [dup.READ_ERROR_WARNING]


# ── Listening checks ─────────────────────────────────────────────────────────

def test_listening_empty_raw_title_case_code_and_loop_gate(monkeypatch):
    async def run():
        gate = LoopGate()
        sec_text = _words("station", 80)
        db = _FakeDB({
            "listening_tests": [
                {"id": "lt-1", "test_id": "DRILL-ONE", "title": "Real Drill", "status": "published"},
            ],
            "listening_content": [
                {"id": "lc-1", "test_id": "lt-1", "section_num": 1, "transcript": sec_text},
            ],
        })
        db.on_query = lambda table, _op: gate.park() if table == "listening_content" else None
        monkeypatch.setattr(listening_import, "require_admin", AsyncMock(return_value={"id": "adm"}))
        monkeypatch.setattr(listening_import, "supabase_admin", db)
        fake_res = SimpleNamespace(
            test_metadata={"test_id": "drill-one", "title": "drill-one", "metadata": {}},
            question_count=5,
            has_audio=False,
            errors=[],
            warnings=[],
            section_num=1,
            content_row={"transcript": sec_text},
        )
        monkeypatch.setattr(listening_import.listening_drill_import, "parse_drill", lambda *_a, **_k: fake_res)
        raw_json = json.dumps({"test_id": "drill-one", "title": ""}).encode("utf-8")
        task = asyncio.create_task(listening_import.admin_import_drill_dry_run(
            source_json=UploadFile(filename="d.json", file=io.BytesIO(raw_json)),
            timings=None,
            solution=None,
            authorization="Bearer t",
        ))
        assert await until(lambda: gate.inside == 1, stop=task)
        assert not gate.timed_out
        gate.release()
        out = await task
        assert out["ok"] is True
        assert any(w == "Tên đề đang trống." for w in out["warnings"])
        assert any("Mã chỉ khác chữ hoa thường với 'DRILL-ONE', nhập sẽ tạo đề mới." in w for w in out["warnings"])
        assert any("DRILL-ONE" in w and "section 1" in w for w in out["warnings"])
        assert all("station0" not in w for w in out["warnings"])

    asyncio.run(run())


def test_listening_dup_check_read_failure_returns_warning():
    db = _FakeDB(fail_tables={"listening_content"})
    _, warnings = dup.check_listening_duplicates(
        db, test_id="L-1", raw_title="L-1", sections=[(1, _words("z", 60))],
    )
    assert warnings == ["Tên đề đang trùng với mã 'L-1'.", dup.READ_ERROR_WARNING]


def test_writing_short_prompt_uses_50_percent_threshold():
    # 12 words -> 8 shingles (< 40). Overlap of 5/8 = 62.5% must trigger >= 50%.
    shared = "urban transport investment reduces commuter congestion across major cities"
    p_new = f"{shared} every single weekday"
    p_old = f"{shared} during peak hours"
    new_sh = dup.make_shingles(p_new)
    old_sh = dup.make_shingles(p_old)
    assert min(len(new_sh), len(old_sh)) < dup.SHORT_SHINGLE_LIMIT
    ratio = dup.overlap_ratio(new_sh, old_sh)
    assert 0.50 <= ratio < 0.80

    hits = dup.find_writing_prompt_duplicates(
        {"task_type": "task_2", "prompt_text": p_new},
        [{"id": "wp-1", "task_type": "task_2", "is_active": True, "prompt_text": p_old}],
        excluded_ids=set(),
    )
    assert len(hits) == 1
    assert hits[0]["ma_trung"] == "wp-1"


def test_listening_v11_script_fallback_and_placeholder_ignored():
    from types import SimpleNamespace
    from routers.listening import admin_import

    script_text = _words("listening", 55)
    parsed_v11 = SimpleNamespace(
        display_transcript={},
        questions=[
            {"q_num": 1, "section_num": 1, "solution": {"script": script_text}},
            {"q_num": 2, "section_num": 2, "solution": {}},
        ],
    )
    sections = admin_import._fulltest_dup_sections(parsed_v11)
    assert sections == [(1, script_text), (2, "")]

    db = _FakeDB({
        "listening_tests": [{"id": "lt-1", "test_id": "LIS-OLD", "title": "Old", "status": "published"}],
        "listening_content": [
            {"id": "lc-1", "test_id": "lt-1", "section_num": 1, "transcript": script_text},
            {"id": "lc-2", "test_id": "lt-1", "section_num": 2, "transcript": dup.LISTENING_PLACEHOLDER_TRANSCRIPT},
        ],
    })
    matches, warnings = dup.check_listening_duplicates(
        db,
        test_id="LIS-NEW",
        raw_title="New Title",
        sections=[(1, script_text), (2, dup.LISTENING_PLACEHOLDER_TRANSCRIPT)],
    )
    assert len(matches) == 1
    assert matches[0]["ma_trung"] == "LIS-OLD"
    assert matches[0]["phan_so"] == 1
    assert any("section 1" in w and "100%" in w for w in warnings)
    assert not any("section 2" in w for w in warnings)


def test_reading_test_warns_when_title_equals_code():
    db = _FakeDB({"reading_tests": [], "reading_passages": []})
    _matches, warnings = dup.check_reading_test_duplicates(
        db, test_id="ILR-R-99", title="ILR-R-99", passages=[],
    )
    assert "Tên đề đang trùng với mã 'ILR-R-99'." in warnings


# ── Speaking POST /admin/topics/bulk ─────────────────────────────────────────

def test_topics_bulk_rejects_in_batch_and_existing_duplicates_and_read_error(monkeypatch):
    monkeypatch.setattr(admin_topics, "require_admin", AsyncMock(return_value={"id": "adm"}))

    # 1) Duplicate inside submitted lines (blank line ignored -> non-empty indices 1 and 2).
    db_ok = _FakeDB({"topics": []})
    monkeypatch.setattr(admin_topics, "supabase_admin", db_ok)
    with pytest.raises(HTTPException) as exc_in:
        asyncio.run(admin_topics.bulk_add_topics(
            admin_topics.BulkAddTopicsRequest(part=1, lines="\nSECRET-TOPIC!\n  secret topic  \n"),
            authorization="Bearer t",
        ))
    assert exc_in.value.status_code == 409
    assert "dòng có chữ thứ 1 và dòng có chữ thứ 2" in str(exc_in.value.detail)
    assert "SECRET-TOPIC" not in str(exc_in.value.detail)
    assert db_ok.inserts == []

    # 2) Duplicate against active existing topic in the same Part.
    db_dup = _FakeDB({"topics": [{"id": "t-1", "title": "Weather", "part": 1, "is_active": True}]})
    monkeypatch.setattr(admin_topics, "supabase_admin", db_dup)
    with pytest.raises(HTTPException) as exc_db:
        asyncio.run(admin_topics.bulk_add_topics(
            admin_topics.BulkAddTopicsRequest(part=1, lines="Fresh One\n\nweather!"),
            authorization="Bearer t",
        ))
    assert exc_db.value.status_code == 409
    assert "dòng có chữ thứ 2" in str(exc_db.value.detail)
    assert "weather" not in str(exc_db.value.detail).lower()
    assert db_dup.inserts == []

    # 3) DB read failure -> 500, zero inserts.
    db_fail = _FakeDB(fail_tables={"topics"})
    monkeypatch.setattr(admin_topics, "supabase_admin", db_fail)
    with pytest.raises(HTTPException) as exc_err:
        asyncio.run(admin_topics.bulk_add_topics(
            admin_topics.BulkAddTopicsRequest(part=1, lines="Fresh One"),
            authorization="Bearer t",
        ))
    assert exc_err.value.status_code == 500
    assert db_fail.inserts == []

    # 4) Clean batch -> 201 inserts.
    db_clean = _FakeDB({"topics": [{"id": "t-1", "title": "Weather", "part": 1, "is_active": True}]})
    monkeypatch.setattr(admin_topics, "supabase_admin", db_clean)
    monkeypatch.setattr(admin_topics, "_serialize_topics_with_metadata", lambda rows: rows)
    out = asyncio.run(admin_topics.bulk_add_topics(
        admin_topics.BulkAddTopicsRequest(part=1, lines="Hometown\nMusic"),
        authorization="Bearer t",
    ))
    assert out["created_count"] == 2
    assert len(db_clean.inserts) == 1


# ── Writing prompt batch script ──────────────────────────────────────────────

def test_writing_script_strips_boilerplate_and_excludes_self_and_retiring_seed():
    boilerplate_head = "You should spend about 40 minutes on this task. Write about the following topic: "
    boilerplate_tail = " Give reasons for your answer and include any relevant examples from your own knowledge or experience. Write at least 250 words."
    topic_a = boilerplate_head + _words("transport", 55) + boilerplate_tail
    topic_b = boilerplate_head + _words("gardening", 55) + boilerplate_tail
    topic_a_copy = boilerplate_head + _words("transport", 55) + " extra words here." + boilerplate_tail

    manifest = {
        "items": [
            {
                "key": "item-new",
                "task_type": "task2",
                "title": "New Transport Prompt",
                "legacy_titles": ["Old Transport Title"],
                "prompt_text": topic_a,
                "replaces_seed": {"prompt_text": topic_a_copy, "position": 1},
            },
        ],
    }
    live_rows = [
        {"id": "row-unrelated", "task_type": "task2", "title": "Gardening", "prompt_text": topic_b, "is_active": True},
        {"id": "row-seed", "task_type": "task2", "title": "Seed", "prompt_text": topic_a_copy, "is_active": True},
        {"id": "row-dup", "task_type": "task2", "title": "Other Transport Copy", "prompt_text": topic_a, "is_active": True},
        {"id": "row-self-legacy", "task_type": "task2", "title": "Old Transport Title", "prompt_text": topic_a, "is_active": True},
    ]
    actions = [
        wp_script.Action("item-new", "update", "row-self-legacy"),
        wp_script.Action("item-new", "retire_seed", "row-seed"),
    ]
    logs: list[str] = []
    warns = wp_script.print_duplicate_warnings(manifest, live_rows, actions, progress=logs.append)
    # Only row-dup should trigger; unrelated (boilerplate stripped), self-legacy, and retiring seed are excluded.
    assert [w["ma_trung"] for w in warns] == ["row-dup"]
    assert any("DUP_WARN item-new:" in line and "row-dup" in line for line in logs)
