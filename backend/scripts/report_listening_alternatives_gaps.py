#!/usr/bin/env python3
"""List published Listening answers that a plausible other spelling still misses.

D-413 (LIS-ALTERNATIVES-GAP-REPORT-1). READ-ONLY: it reads published papers'
answer keys and never writes. For each typed-answer key it generates common
other forms (times in words, "oh" in phone numbers, fractions, dozen, compound
words joined, spaced or hyphenated) and asks the live matcher with BOTH new
rules on, ``answer_matches(number_forms=True, answer_forms=<latest level>,
word_limit=<the question's>)``, whether it would accept them. A variant the
matcher still rejects becomes one CSV row:

    test_code,q_num,answer,group,suggested_variant

Only paper keys are printed (no learner data). Pinned ``response_policy``
rows, self-check rows, choice letters and KEEP/CHANGE rows are skipped.
Adding alternatives to a paper is a separate line of Andy's.

    venv/bin/python -m scripts.report_listening_alternatives_gaps [--out gaps.csv]
"""
from __future__ import annotations

import argparse
import csv
import re
import sys
from pathlib import Path
from typing import Iterator

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from database import supabase_admin            # noqa: E402
from services import listening_test_grader as grader  # noqa: E402
from services import mock_correction_service   # noqa: E402

_HOURS = ["twelve", "one", "two", "three", "four", "five", "six", "seven", "eight",
          "nine", "ten", "eleven", "twelve"]
_FRACTIONS = {"1/2": ["half", "a half", "one half"], "1/4": ["a quarter", "one quarter"],
              "3/4": ["three quarters"], "1/3": ["a third", "one third"],
              "2/3": ["two thirds"]}
_TIME = re.compile(r"^(\d{1,2})[:.](\d{2})$")
_PHONE = re.compile(r"^[\d ]{6,}$")
_CHOICE = re.compile(r"^(?:[A-Z]|[ivx]+|TRUE|FALSE|NOT GIVEN|YES|NO)$", re.I)
_SKIP_KINDS = {"mcq_multi", "keep_change"}
# Compounds whose one-word spelling is standard (British/IELTS usage). Joining
# any other two words ("light pollution" -> "lightpollution") invents a
# spelling, so the joined form is only suggested for these.
_JOINED_OK = frozenset({
    "carpark", "postcode", "website", "email", "online", "timetable", "weekend",
    "campsite", "bookshop", "healthcare", "workplace", "guidebook", "bedroom",
    "classroom", "database", "deadline", "headphones", "homework", "keyboard",
    "lifestyle", "playground", "seafood", "sunscreen", "teamwork", "wildlife",
})


def _time_words(answer: str) -> Iterator[str]:
    m = _TIME.match(answer)
    if not m:
        return
    hour, minute = int(m.group(1)), int(m.group(2))
    if not 1 <= hour <= 23:
        return
    name, after = _HOURS[hour % 12], _HOURS[(hour + 1) % 12]
    if minute == 30:
        yield f"half past {name}"
    elif minute == 15:
        yield f"quarter past {name}"
    elif minute == 45:
        yield f"quarter to {after}"


def variants(answer: str, word_limit: int | None) -> Iterator[tuple[str, str]]:
    """(group, variant) pairs a learner could plausibly write for this key."""
    text = " ".join(answer.split())
    low = text.lower()
    for words in _time_words(text):
        yield "time_words", words
    if _PHONE.match(text) and "0" in text and sum(c.isdigit() for c in text) >= 6:
        yield "phone_oh", text.replace("0", "o")
    for digits, words in _FRACTIONS.items():
        if low == digits:
            yield "fraction", words[0]
        elif low in words:
            yield "fraction", digits
    if low == "12":
        yield "dozen", "a dozen"
    elif low in {"dozen", "a dozen", "one dozen"}:
        yield "dozen", "12"
    parts = re.split(r"[- ]", low)
    if len(parts) == 2 and all(p.isalpha() for p in parts):
        joined, spaced, hyphen = "".join(parts), " ".join(parts), "-".join(parts)
        forms = []
        if "-" in low:
            forms.append(spaced)  # "part-time" -> "part time"
        if joined in _JOINED_OK:
            forms += [joined, spaced, hyphen]  # only real one-word spellings
        for form in dict.fromkeys(forms):
            if form == low:
                continue
            if form == spaced and word_limit == 1:
                continue  # a ONE WORD question never takes the two-word form
            yield "compound", form


def gaps_for_key(code: str, key: list[dict]) -> Iterator[list]:
    for ak in key:
        answer = (ak.get("answer") or "").strip()
        if (not answer or ak.get("response_policy") is not None or ak.get("scoring") == "self_check"
                or ak.get("template_kind") in _SKIP_KINDS or _CHOICE.match(answer)):
            continue
        for group, variant in variants(answer, ak.get("word_limit")):
            if not grader.answer_matches(variant, answer, list(ak.get("alternatives") or []),
                                         number_forms=True, answer_forms=grader.ANSWER_FORMS_LATEST,
                                         word_limit=ak.get("word_limit")):
                yield [code, ak.get("q_num"), answer, group, variant]


def _published_keys() -> Iterator[tuple[str, list[dict]]]:
    # Same rows the final submit grades with
    # (routers/listening/attempts.py::submit and _listening_answer_key_for_attempt):
    # every section and exercise of a published test, whatever their own
    # status. A full-test import leaves its exercises 'draft' when the test is
    # published, so filtering them by status read almost no real key (21/12).
    tests = (supabase_admin.table("listening_tests").select("id,test_id")
             .eq("status", "published").order("test_id").execute()).data or []
    for test in tests:
        sections = (supabase_admin.table("listening_content").select("id")
                    .eq("test_id", test["id"]).execute()).data or []
        ids = [r["id"] for r in sections]
        if not ids:
            continue
        rows = (supabase_admin.table("listening_exercises").select("payload")
                .in_("content_id", ids).execute()).data or []
        # Effective key = what submit grades with: reviewed scoring overrides
        # (routers/listening/attempts.py::_listening_answer_key_for_attempt).
        # Fail closed: a report must not silently drop the overrides.
        overrides = mock_correction_service._current_explanation_rows(
            "listening", test["id"], db=supabase_admin, tolerate_unavailable=False)
        key = mock_correction_service.apply_scoring_overrides(
            "listening", test["id"], grader.collect_answer_key(rows), frozen_rows=overrides)
        yield test.get("test_id") or test["id"], key


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--out", help="CSV file (default: stdout)")
    args = ap.parse_args()
    handle = open(args.out, "w", newline="", encoding="utf-8") if args.out else sys.stdout
    try:
        writer = csv.writer(handle)
        writer.writerow(["test_code", "q_num", "answer", "group", "suggested_variant"])
        count = tests = keys = 0
        for code, key in _published_keys():
            tests += 1
            keys += len(key)
            for row in gaps_for_key(code, key):
                writer.writerow(row)
                count += 1
    finally:
        if args.out:
            handle.close()
    # The read volume makes "0 gaps" distinguishable from "read nothing".
    print(f"đã đọc {tests} đề có section, {keys} khoá đáp án", file=sys.stderr)
    print(f"{count} gợi ý chưa được chấm khớp (chỉ đọc, không ghi gì)", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
