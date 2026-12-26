"""Nhãn tiếng Việt cho điểm ngữ pháp (item_key) của Quick Check Grammar.

Nạp ``content/quiz/grammar_item_labels.json`` một lần lúc import, không đọc
lại theo request. Dùng chung cho màn admin (analytics) và bank học viên
(read_play); không ai được sửa các bảng ở đây khi chạy.
"""

from __future__ import annotations

import json
from pathlib import Path

from ._common import logger

_GRAMMAR_LABELS_PATH = (
    Path(__file__).resolve().parents[2] / "content" / "quiz" / "grammar_item_labels.json"
)


def _load_grammar_item_labels(
    path: Path = _GRAMMAR_LABELS_PATH,
) -> tuple[dict[tuple[str, str], str], dict[str, str], dict[str, str]]:
    """Trả (theo bank, theo key bank đầu tiên thắng, theo key chỉ khi mọi bank cùng nhãn)."""
    by_bank_key: dict[tuple[str, str], str] = {}
    by_key: dict[str, str] = {}
    seen: dict[str, set[str]] = {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        logger.warning("[quiz] grammar item labels unavailable: %s", exc)
        return by_bank_key, by_key, {}
    if not isinstance(raw, dict):
        return by_bank_key, by_key, {}
    for bank_code, mapping in raw.items():
        if not isinstance(bank_code, str) or not isinstance(mapping, dict):
            continue
        for item_key, label in mapping.items():
            if isinstance(item_key, str) and isinstance(label, str) and label:
                by_bank_key[(bank_code, item_key)] = label
                by_key.setdefault(item_key, label)
                seen.setdefault(item_key, set()).add(label)
    unambiguous = {key: next(iter(labels)) for key, labels in seen.items() if len(labels) == 1}
    return by_bank_key, by_key, unambiguous


(
    _GRAMMAR_ITEM_LABELS_BY_BANK,
    _GRAMMAR_ITEM_LABELS_BY_KEY,
    _GRAMMAR_ITEM_LABELS_UNAMBIGUOUS,
) = _load_grammar_item_labels()


def _bank_code(bank: dict) -> str | None:
    code = bank.get("grammar_canonical_code") or bank.get("code")
    return code if isinstance(code, str) and code else None


def _grammar_item_label(bank: dict, item_key: str) -> str | None:
    """Nhãn cho màn admin: theo bank, không có thì nhãn đầu tiên của key."""
    if not item_key or bank.get("skill_area") != "grammar":
        return None
    bank_code = _bank_code(bank)
    if bank_code:
        label = _GRAMMAR_ITEM_LABELS_BY_BANK.get((bank_code, item_key))
        if label:
            return label
    return _GRAMMAR_ITEM_LABELS_BY_KEY.get(item_key)


def learner_item_labels(bank: dict, questions: list[dict]) -> dict[str, str]:
    """Nhãn cho đúng các item_key có trong bài, chỉ bài grammar.

    Ưu tiên nhãn theo bank. Nhãn theo key chỉ dùng khi mọi bank có key đó cùng
    một nhãn; key mang nhiều nhãn khác nhau thì để trống, frontend tự ra
    "Điểm ngữ pháp N" thay vì đoán sai.
    """
    if bank.get("skill_area") != "grammar":
        return {}
    bank_code = _bank_code(bank)
    labels: dict[str, str] = {}
    for question in questions:
        key = question.get("item_key")
        if not isinstance(key, str) or not key or key in labels:
            continue
        label = (_GRAMMAR_ITEM_LABELS_BY_BANK.get((bank_code, key)) if bank_code else None) \
            or _GRAMMAR_ITEM_LABELS_UNAMBIGUOUS.get(key)
        if label:
            labels[key] = label
    return labels
