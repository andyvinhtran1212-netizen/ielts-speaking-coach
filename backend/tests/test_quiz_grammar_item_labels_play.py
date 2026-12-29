"""D-454 QUIZ-RESULT-GRAMMAR-LABELS-1: bank học viên mang nhãn điểm ngữ pháp.

`get_bank_for_play` gắn `meta.item_labels` cho bài Quick Check Grammar để màn
làm bài và màn kết quả không in key thô. Nhãn theo bank thắng; nhãn theo key
chỉ khi mọi bank có key đó cùng một nhãn; nhãn bài tự có không bị ghi đè;
vocab không đổi.
"""
from __future__ import annotations

import json

import pytest

import test_quiz_bank_cache as cache_tests
from services import quiz_service
from services.quiz_service import analytics, grammar_labels

BANK = cache_tests.BANK
TOPIC = cache_tests.TOPIC
T0 = cache_tests.T0


@pytest.fixture(autouse=True)
def _fresh_content_cache():
    quiz_service._bank_content_cache._entries.clear()
    yield
    quiz_service._bank_content_cache._entries.clear()


def _bank(code, *, skill_area="grammar", meta=None, canonical=None):
    return {"id": BANK, "code": code, "skill_area": skill_area, "topic_id": TOPIC,
            "is_published": True, "meta": meta if meta is not None else {},
            "updated_at": T0, "grammar_canonical_code": canonical,
            "grammar_new_starts_enabled": True}


def _open(monkeypatch, bank, keys):
    questions = [cache_tests._question(n, item_key=key) for n, key in enumerate(keys, 1)]
    db = cache_tests._DB(bank, questions)
    monkeypatch.setattr(quiz_service, "supabase_admin", db)
    return db, quiz_service.get_bank_for_play(BANK)


def _use_labels(monkeypatch, tmp_path, data):
    path = tmp_path / "labels.json"
    path.write_text(json.dumps(data), encoding="utf-8")
    by_bank, by_key, unambiguous = grammar_labels._load_grammar_item_labels(path)
    monkeypatch.setattr(grammar_labels, "_GRAMMAR_ITEM_LABELS_BY_BANK", by_bank)
    monkeypatch.setattr(grammar_labels, "_GRAMMAR_ITEM_LABELS_BY_KEY", by_key)
    monkeypatch.setattr(grammar_labels, "_GRAMMAR_ITEM_LABELS_UNAMBIGUOUS", unambiguous)


def test_affect_vs_effect_bank_carries_the_vietnamese_labels(monkeypatch):
    _, out = _open(monkeypatch, _bank("G-error-clinic-affect-vs-effect"),
                   ["ee-passive-affected", "ee-affect-verb", "ee-passive-affected"])
    assert out["bank"]["meta"]["item_labels"] == {
        "ee-passive-affected": "Thể bị động: affected (không phải effected)",
        "ee-affect-verb": "Affect — Động từ (tác động, ảnh hưởng)",
    }


def test_only_keys_in_this_bank_are_labelled(monkeypatch, tmp_path):
    _use_labels(monkeypatch, tmp_path, {"G-a": {"k1": "Nhãn 1", "k2": "Nhãn 2", "k3": "Nhãn 3"}})
    _, out = _open(monkeypatch, _bank("G-a"), ["k1", "k3", "not-listed"])
    assert out["bank"]["meta"]["item_labels"] == {"k1": "Nhãn 1", "k3": "Nhãn 3"}


def test_bank_label_wins_and_canonical_code_is_used_for_revisions(monkeypatch, tmp_path):
    _use_labels(monkeypatch, tmp_path, {"G-a": {"k1": "Nhãn của A"}, "G-b": {"k1": "Nhãn của B"}})
    _, out = _open(monkeypatch, _bank("G-a-r2", canonical="G-a"), ["k1"])
    assert out["bank"]["meta"]["item_labels"] == {"k1": "Nhãn của A"}


def test_key_fallback_only_when_every_bank_agrees(monkeypatch, tmp_path):
    _use_labels(monkeypatch, tmp_path, {
        "G-a": {"same": "Cùng nhãn", "split": "Nhãn A"},
        "G-b": {"same": "Cùng nhãn", "split": "Nhãn B"},
    })
    _, out = _open(monkeypatch, _bank("G-other"), ["same", "split"])
    # `split` mang hai nhãn khác nhau: để trống, frontend ra "Điểm ngữ pháp N".
    assert out["bank"]["meta"]["item_labels"] == {"same": "Cùng nhãn"}


def test_labels_already_in_the_bank_are_never_overwritten(monkeypatch, tmp_path):
    _use_labels(monkeypatch, tmp_path, {"G-a": {"k1": "Nhãn từ tệp", "k2": "Nhãn từ tệp 2"}})
    own = {"k1": "Nhãn giáo viên đặt"}
    db, out = _open(monkeypatch, _bank("G-a", meta={"item_labels": own, "note": "x"}), ["k1", "k2"])
    assert out["bank"]["meta"]["item_labels"] == {"k1": "Nhãn giáo viên đặt", "k2": "Nhãn từ tệp 2"}
    assert out["bank"]["meta"]["note"] == "x"
    # Bản gốc (hàng DB giả và nhãn dùng chung) không bị sửa.
    assert db.bank["meta"] == {"item_labels": {"k1": "Nhãn giáo viên đặt"}, "note": "x"}
    assert grammar_labels._GRAMMAR_ITEM_LABELS_BY_BANK[("G-a", "k1")] == "Nhãn từ tệp"


def test_a_non_mapping_item_labels_value_is_left_alone(monkeypatch, tmp_path):
    _use_labels(monkeypatch, tmp_path, {"G-a": {"k1": "Nhãn 1"}})
    _, out = _open(monkeypatch, _bank("G-a", meta={"item_labels": ["legacy"]}), ["k1"])
    assert out["bank"]["meta"]["item_labels"] == ["legacy"]


def test_vocab_bank_gets_no_labels(monkeypatch, tmp_path):
    _use_labels(monkeypatch, tmp_path, {"V-1": {"word1": "Không được gắn"}, "G-a": {"word1": "Nhãn"}})
    _, out = _open(monkeypatch, _bank("V-1", skill_area="vocab"), ["word1"])
    assert "item_labels" not in out["bank"]["meta"]


def test_grammar_bank_without_known_keys_is_unchanged(monkeypatch, tmp_path):
    _use_labels(monkeypatch, tmp_path, {"G-a": {"k1": "Nhãn"}})
    _, out = _open(monkeypatch, _bank("G-zzz"), ["unknown-key"])
    assert "item_labels" not in out["bank"]["meta"]


def test_admin_label_keeps_first_bank_fallback(monkeypatch, tmp_path):
    """Màn admin giữ hành vi cũ: key mang nhiều nhãn vẫn lấy nhãn bank đầu tiên."""
    _use_labels(monkeypatch, tmp_path, {
        "G-a": {"split": "Nhãn A"},
        "G-b": {"split": "Nhãn B"},
    })
    assert analytics._grammar_item_label({"skill_area": "grammar", "code": "G-b"}, "split") == "Nhãn B"
    assert analytics._grammar_item_label({"skill_area": "grammar", "code": "G-x"}, "split") == "Nhãn A"
    assert analytics._grammar_item_label({"skill_area": "vocab", "code": "G-a"}, "split") is None
    assert grammar_labels.learner_item_labels(
        {"skill_area": "grammar", "code": "G-x"}, [{"item_key": "split"}]) == {}


def test_missing_labels_file_degrades_to_empty(tmp_path):
    assert grammar_labels._load_grammar_item_labels(tmp_path / "missing.json") == ({}, {}, {})
