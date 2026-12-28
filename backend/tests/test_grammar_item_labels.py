"""Tests for grammar item labels generation/sync and student_mistakes `item_label` lookup (GR-MISTAKE-LABEL-1)."""
from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from scripts import gen_grammar_item_labels
from services import quiz_service

REPO_ROOT = Path(__file__).resolve().parents[2]
LABELS_JSON = REPO_ROOT / "backend" / "content" / "quiz" / "grammar_item_labels.json"


_BANK = """---
kind: quiz
code: "G-sample"
---

# ===== item_key 1 · Nhãn thứ nhất =====

---
id: "s1"
type: "mcq"
headword: "sample-one"
---

# ===== item_key 2 · Nhãn thứ hai =====

---
id: "s2"
type: "mcq"
headword: "sample-two"
---
"""


def test_committed_labels_cover_every_bank_and_keep_their_invariants():
    committed = json.loads(LABELS_JSON.read_text(encoding="utf-8"))
    assert len(committed) == 137
    assert sum(len(entries) for entries in committed.values()) == 561

    # Every item_key is globally unique so item_key fallback lookup cannot collide.
    keys = [item_key for entries in committed.values() for item_key in entries]
    assert len(keys) == len(set(keys))
    assert (
        committed["G-tenses-future-forms"]["ff-be-going-to-plan-evidence"]
        == "be going to — kế hoạch có sẵn & dự đoán có bằng chứng"
    )

    # Zero stored labels may expose their own internal item_key code.
    leaked = [
        (bank_code, item_key, label)
        for bank_code, mapping in committed.items()
        for item_key, label in mapping.items()
        if item_key in label
    ]
    assert leaked == []

    # Nor any snake_case error code ("(wrong_article)", "— mã lỗi: missing_ed").
    codes = [label for mapping in committed.values() for label in mapping.values()
             if re.search(r"[a-z0-9]+_[a-z0-9]+", label)]
    assert codes == []


def test_labels_are_generated_from_banks_and_check_reports_drift(tmp_path):
    bank = tmp_path / "G-sample.md"
    bank.write_text(_BANK, encoding="utf-8")
    output = tmp_path / "labels.json"
    args = ["--banks-dir", str(tmp_path), "--output", str(output)]

    assert gen_grammar_item_labels.main(args) == 0
    assert json.loads(output.read_text(encoding="utf-8")) == {
        "G-sample": {"sample-one": "Nhãn thứ nhất", "sample-two": "Nhãn thứ hai"}}
    assert gen_grammar_item_labels.main([*args, "--check"]) == 0

    bank.write_text(_BANK.replace("Nhãn thứ hai", "Nhãn đã sửa"), encoding="utf-8")
    assert gen_grammar_item_labels.main([*args, "--check"]) == 1


def test_generator_refuses_a_missing_banks_folder(tmp_path):
    with pytest.raises(SystemExit):
        gen_grammar_item_labels.main(["--banks-dir", str(tmp_path / "none"), "--check"])


class _FakeQuery:
    def __init__(self, rows_by_table: dict[str, list[dict]], table: str):
        self._rows = rows_by_table.get(table, [])
        self._filters: list[tuple[str, str, object]] = []
        self._window = None

    def select(self, *_cols):
        return self

    def eq(self, key, value):
        self._filters.append(("eq", key, value))
        return self

    def in_(self, key, values):
        self._filters.append(("in", key, list(values)))
        return self

    def order(self, *_args, **_kwargs):
        return self

    def limit(self, *_args, **_kwargs):
        return self

    def range(self, start, end):
        self._window = (start, end)
        return self

    def execute(self):
        matched = []
        for row in self._rows:
            ok = True
            for op, key, val in self._filters:
                if op == "eq" and row.get(key) != val:
                    ok = False
                    break
                if op == "in" and row.get(key) not in val:
                    ok = False
                    break
            if ok:
                matched.append(dict(row))
        if self._window:
            matched = matched[self._window[0]:self._window[1] + 1]
        return type("Res", (), {"data": matched})()


class _FakeSupabase:
    def __init__(self, rows_by_table: dict[str, list[dict]]):
        self._rows = rows_by_table

    def table(self, name: str):
        return _FakeQuery(self._rows, name)


def test_student_mistakes_resolves_grammar_item_label_and_null_fallback(monkeypatch):
    user_id = "learner-gr-mistake-1"
    rows = {
        "quiz_attempts": [
            {
                "id": "att-1",
                "user_id": user_id,
                "bank_id": "bank-rev",
                "qid": "q-known",
                "item_key": "ps-adverbs-frequency",
                "is_correct": False,
                "answer_given": "A",
                "skill": "usage",
                "type": "mcq",
                "created_at": "2026-12-11T04:00:00Z",
                "session_id": None,
            },
            {
                "id": "att-2",
                "user_id": user_id,
                "bank_id": "bank-fallback-code",
                "qid": "q-key-only",
                "item_key": "ff-will-spontaneous-prediction",
                "is_correct": False,
                "answer_given": "B",
                "skill": "usage",
                "type": "mcq",
                "created_at": "2026-12-11T03:00:00Z",
                "session_id": None,
            },
            {
                "id": "att-3",
                "user_id": user_id,
                "bank_id": "bank-rev",
                "qid": "q-unknown",
                "item_key": "unknown-legacy-grammar-key",
                "is_correct": False,
                "answer_given": "C",
                "skill": "usage",
                "type": "mcq",
                "created_at": "2026-12-11T02:00:00Z",
                "session_id": None,
            },
            {
                "id": "att-4",
                "user_id": user_id,
                "bank_id": "bank-vocab",
                "qid": "q-vocab",
                "item_key": "ps-adverbs-frequency",
                "is_correct": False,
                "answer_given": "D",
                "skill": "meaning",
                "type": "mcq",
                "created_at": "2026-12-11T01:00:00Z",
                "session_id": None,
            },
        ],
        "quiz_banks": [
            {
                "id": "bank-rev",
                "code": "G-tenses-present-simple-r2",
                "title": "Quick Check — Present Simple",
                "skill_area": "grammar",
                "is_published": True,
                "grammar_canonical_code": "G-tenses-present-simple",
                "grammar_revision": 2,
                "grammar_is_current": True,
                "grammar_new_starts_enabled": True,
            },
            {
                "id": "bank-fallback-code",
                "code": "G-unlisted-old-code",
                "title": "Quick Check — Future Forms",
                "skill_area": "grammar",
                "is_published": True,
                "grammar_canonical_code": None,
                "grammar_revision": None,
                "grammar_is_current": None,
                "grammar_new_starts_enabled": None,
            },
            {
                "id": "bank-vocab",
                "code": "V-core",
                "title": "Core Vocab",
                "skill_area": "vocab",
                "is_published": True,
                "grammar_canonical_code": None,
                "grammar_revision": None,
                "grammar_is_current": None,
                "grammar_new_starts_enabled": None,
            },
        ],
        "quiz_questions": [
            {
                "bank_id": "bank-rev",
                "qid": "q-known",
                "item_key": "ps-adverbs-frequency",
                "prompt": "She ____ goes early.",
                "hint": "",
                "input": "choice",
                "type": "mcq",
                "skill": "usage",
                "options": ["always", "never"],
                "segments": None,
                "answer": 0,
                "accept": None,
                "explain": "",
                "grammar_article_slug": None,
            },
            {
                "bank_id": "bank-rev",
                "qid": "q-unknown",
                "item_key": "unknown-legacy-grammar-key",
                "prompt": "Unknown grammar prompt",
                "hint": "",
                "input": "choice",
                "type": "mcq",
                "skill": "usage",
                "options": ["x", "y"],
                "segments": None,
                "answer": 0,
                "accept": None,
                "explain": "",
                "grammar_article_slug": None,
            },
            {
                "bank_id": "bank-fallback-code",
                "qid": "q-key-only",
                "item_key": "ff-will-spontaneous-prediction",
                "prompt": "I ____ answer the phone.",
                "hint": "",
                "input": "choice",
                "type": "mcq",
                "skill": "usage",
                "options": ["will", "was"],
                "segments": None,
                "answer": 0,
                "accept": None,
                "explain": "",
                "grammar_article_slug": None,
            },
            {
                "bank_id": "bank-vocab",
                "qid": "q-vocab",
                "item_key": "ps-adverbs-frequency",
                "prompt": "Vocab prompt",
                "hint": "",
                "input": "choice",
                "type": "mcq",
                "skill": "meaning",
                "options": ["a", "b"],
                "segments": None,
                "answer": 0,
                "accept": None,
                "explain": "",
                "grammar_article_slug": None,
            },
        ],
        "quiz_word_stats": [],
    }

    monkeypatch.setattr(quiz_service, "supabase_admin", _FakeSupabase(rows))
    result = quiz_service.student_mistakes(user_id)
    by_key = {(item["bank_id"], item["item_key"]): item for item in result["items"]}

    assert by_key[("bank-rev", "ps-adverbs-frequency")]["item_label"] == (
        "Trạng từ tần suất (always/usually/often/never...)"
    )
    assert by_key[("bank-fallback-code", "ff-will-spontaneous-prediction")]["item_label"] == (
        "will — quyết định bộc phát & dự đoán không bằng chứng"
    )
    assert by_key[("bank-rev", "unknown-legacy-grammar-key")]["item_label"] is None
    assert by_key[("bank-vocab", "ps-adverbs-frequency")]["item_label"] is None
