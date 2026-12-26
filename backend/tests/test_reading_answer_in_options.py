"""READING-ANSWER-IN-OPTIONS-1 (D-244) — Reading import answer-vs-options and
canonical T/F/NG, Y/N/NG validation tests.
"""

from __future__ import annotations

from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from services.content_import_service import (
    _split_frontmatter,
    parse_reading_passage,
    parse_reading_test,
    validate_reading_passage,
    validate_reading_questions,
    validate_reading_test,
)
from services.listening_test_grader import normalize_answer
from services.reading_prose_import import build_parsed_reading_test_from_prose


_REPO_ROOT = Path(__file__).resolve().parents[2]


def _opts(*labels: str) -> list[dict[str, str]]:
    return [{"label": lbl, "text": f"Choice {lbl}"} for lbl in labels]


def _question(
    qtype: str,
    answer: object,
    *,
    options: list[dict[str, str]] | None = None,
    alternatives: list[object] | None = None,
    q_num: int = 1,
) -> dict:
    q: dict[str, object] = {
        "q_num": q_num,
        "question_type": qtype,
        "prompt": "Sample question prompt?",
        "answer": answer,
        "skill_tag": "detail",
    }
    if options is not None:
        q["options"] = options
    if alternatives is not None:
        q["alternatives"] = alternatives
    return q


# ── Pure normalizer contract for Roman numeral headings ────────────────


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("i", "i"),
        ("ii", "ii"),
        ("iv", "iv"),
        ("ix", "ix"),
        ("x", "x"),
        ("I", "i"),
        ("II", "ii"),
        ("IV", "iv"),
        ("X", "x"),
    ],
)
def test_normalize_answer_preserves_roman_numeral_headings(raw: str, expected: str):
    assert normalize_answer(raw) == expected


# ── 5 raw defect cases + primary "NG" / shorthand primary answers ──────


@pytest.mark.parametrize(
    ("qtype", "options", "bad_answer"),
    [
        ("mcq_single", _opts("A", "B", "C", "D"), "F"),
        ("matching_headings", _opts("i", "ii", "iii", "iv", "v", "vi", "vii", "viii"), "ix"),
        ("matching_features", _opts("A", "B", "C", "D", "E"), "H"),
        ("matching_sentence_endings", _opts("A", "B", "C", "D", "E", "F", "G"), "H"),
        ("true_false_not_given", None, "YES"),
        ("yes_no_not_given", None, "TRUE"),
    ],
)
def test_rejects_five_raw_mismatch_cases(
    qtype: str,
    options: list[dict[str, str]] | None,
    bad_answer: str,
):
    errors = validate_reading_questions([_question(qtype, bad_answer, options=options)])
    assert errors, f"expected validation error for {qtype} answer={bad_answer!r}"
    joined = " ".join(e["message"] for e in errors)
    assert bad_answer in joined


@pytest.mark.parametrize(
    ("qtype", "bad_primary"),
    [
        ("true_false_not_given", "NG"),
        ("yes_no_not_given", "NG"),
        ("true_false_not_given", "T"),
        ("true_false_not_given", "F"),
        ("yes_no_not_given", "Y"),
        ("yes_no_not_given", "N"),
    ],
)
def test_rejects_abbreviated_primary_tfng_ynng_and_suggests_not_given(
    qtype: str,
    bad_primary: str,
):
    errors = validate_reading_questions([_question(qtype, bad_primary)])
    assert errors, f"expected validation error for {qtype} answer={bad_primary!r}"
    joined = " ".join(e["message"] for e in errors)
    assert "NOT GIVEN" in joined


def test_rejects_unquoted_yaml_yes_on_true_false_not_given():
    """PyYAML parses unquoted `answer: YES` as bool `True`; str(True) == 'True'
    must NOT sneak past `true_false_not_given` validation."""
    md = """---
content_type: reading_passage_l1
title: Unquoted YAML Boolean Trap
slug: unquoted-yaml-bool
published: false
questions:
  - q_num: 1
    question_type: true_false_not_given
    prompt: The sun rises in the east.
    answer: YES
    skill_tag: detail
---
Passage body text here.
"""
    parsed = parse_reading_passage(md)
    errors = validate_reading_passage(parsed)
    assert errors
    assert any("NOT GIVEN" in e["message"] for e in errors)


# ── Allowed lowercase "not given", shorthand alternatives, mcq_multi ───


@pytest.mark.parametrize(
    ("qtype", "primary", "alts"),
    [
        ("true_false_not_given", "not given", ["NG", "not given"]),
        ("true_false_not_given", "FALSE", ["F", "false"]),
        ("true_false_not_given", "true", ["T"]),
        ("yes_no_not_given", "not given", ["NG"]),
        ("yes_no_not_given", "YES", ["Y", "yes"]),
        ("yes_no_not_given", "no", ["N", "no"]),
    ],
)
def test_accepts_lowercase_not_given_and_shorthand_alternatives(
    qtype: str,
    primary: str,
    alts: list[str],
):
    q = _question(qtype, primary, alternatives=alts)
    assert validate_reading_questions([q]) == []


def test_mcq_multi_list_checks_each_element_and_leaves_string_to_separate_rule():
    opts = _opts("A", "B", "C", "D", "E")
    bad = _question("mcq_multi", ["A", "F"], options=opts)
    errors = validate_reading_questions([bad])
    assert len(errors) == 1
    assert "'F'" in errors[0]["message"]

    good = _question("mcq_multi", ["a", "E"], options=opts)
    assert validate_reading_questions([good]) == []

    # String-valued mcq_multi is now rejected by READING-MCQ-MULTI-STRING-1 (#164).
    string_shape = _question("mcq_multi", "A, C", options=opts)
    str_errors = validate_reading_questions([string_shape])
    assert len(str_errors) == 1
    assert "mcq_multi" in str_errors[0]["message"]
    assert "danh sách" in str_errors[0]["message"]


def test_option_alternatives_and_word_bank_summary_completion_checked_against_labels():
    q_bad_alt = _question(
        "mcq_single",
        "B",
        options=_opts("A", "B", "C", "D"),
        alternatives=["E"],
    )
    errors = validate_reading_questions([q_bad_alt])
    assert len(errors) == 1
    assert "alternatives" in errors[0]["message"]
    assert "'E'" in errors[0]["message"]

    q_good_alt = _question(
        "matching_headings",
        "IV",
        options=_opts("i", "ii", "iii", "iv", "v"),
        alternatives=["iv"],
    )
    assert validate_reading_questions([q_good_alt]) == []

    # Word-bank summary_completion carries authored options A..D -> answer must match label.
    wb_bad = _question("summary_completion", "twenty", options=_opts("A", "B", "C", "D"))
    assert validate_reading_questions([wb_bad])

    wb_good = _question("summary_completion", "C", options=_opts("A", "B", "C", "D"))
    assert validate_reading_questions([wb_good]) == []

    # Free-text summary_completion (no options) continues to accept arbitrary words.
    free_good = _question("summary_completion", "twenty", alternatives=["20"])
    assert validate_reading_questions([free_good]) == []


def test_flowing_summary_word_bank_validates_non_first_gap_answers_and_alternatives():
    lead = {
        **_question("summary_completion", "C", options=_opts("A", "B", "C", "D"), q_num=27),
        "prompt": "(see summary above)",
        "template": {
            "summary_text": "First {{27}} then {{28}} and {{29}}.",
        },
    }
    gap_bad_ans = {
        **_question("summary_completion", "Z", q_num=28),
        "prompt": "(see summary above)",
    }
    gap_bad_alt = {
        **_question("summary_completion", "B", alternatives=["X"], q_num=29, options=[]),
        "prompt": "(see summary above)",
    }
    # Separate free-text summary_completion after the group must NOT inherit the bank.
    trailing_free = _question("summary_completion", "twenty", q_num=30)

    errors = validate_reading_questions([lead, gap_bad_ans, gap_bad_alt, trailing_free])
    assert len(errors) == 2
    assert "Câu hỏi #2" in errors[0]["message"]
    assert "'Z'" in errors[0]["message"]
    assert "Câu hỏi #3" in errors[1]["message"]
    assert "alternatives" in errors[1]["message"]
    assert "'X'" in errors[1]["message"]

    # Valid non-first gaps pass cleanly against the shared word bank.
    gap_ok_1 = {**_question("summary_completion", "a", q_num=28), "prompt": "(see summary above)"}
    gap_ok_2 = {**_question("summary_completion", "D", alternatives=["d"], q_num=29, options=[]), "prompt": "(see summary above)"}
    assert validate_reading_questions([lead, gap_ok_1, gap_ok_2, trailing_free]) == []


def test_flowing_summary_rejects_conflicting_per_gap_options_and_keeps_shared_bank():
    lead = {
        **_question("summary_completion", "C", options=_opts("A", "B", "C", "D"), q_num=27),
        "prompt": "(see summary above)",
        "template": {
            "summary_text": "First {{27}} then {{28}} and {{29}}.",
        },
    }
    gap_own_bank = {
        **_question("summary_completion", "X", options=_opts("X", "Y"), q_num=28),
        "prompt": "(see summary above)",
    }
    gap_after = {
        **_question("summary_completion", "Z", q_num=29),
        "prompt": "(see summary above)",
    }

    errors = validate_reading_questions([lead, gap_own_bank, gap_after])
    assert len(errors) == 3
    msgs = [e["message"] for e in errors]
    assert "Câu hỏi #2" in msgs[0] and "kho từ chung" in msgs[0]
    assert "Câu hỏi #2" in msgs[1] and "'X'" in msgs[1]
    # active_summary must remain intact for Q29 after Q28's conflicting options.
    assert "Câu hỏi #3" in msgs[2] and "'Z'" in msgs[2]

    # Answer matching shared bank still fails when per-gap options conflict.
    gap_conflict_only = {
        **_question("summary_completion", "A", options=_opts("X", "Y"), q_num=28),
        "prompt": "(see summary above)",
    }
    gap_ok_after = {
        **_question("summary_completion", "D", q_num=29),
        "prompt": "(see summary above)",
    }
    conflict_errors = validate_reading_questions([lead, gap_conflict_only, gap_ok_after])
    assert len(conflict_errors) == 1
    assert "Câu hỏi #2" in conflict_errors[0]["message"]
    assert "kho từ chung" in conflict_errors[0]["message"]

    # Repeating the exact same shared bank on a non-first gap is accepted cleanly.
    gap_same_bank = {
        **_question("summary_completion", "B", options=_opts("A", "B", "C", "D"), q_num=28),
        "prompt": "(see summary above)",
    }
    assert validate_reading_questions([lead, gap_same_bank, gap_ok_after]) == []


# ── Dry-run every Reading file across all 4 repo directories ───────────


@pytest.mark.parametrize(
    "rel_dir",
    [
        "backend/content/reading",
        "docs/content-samples/reading-l1-l2",
        "docs/clusters/20_x/content_examples",
        "frontend/public/templates/reading",
    ],
)
def test_dry_run_all_repo_reading_files_pass(rel_dir: str):
    folder = _REPO_ROOT / rel_dir
    assert folder.is_dir(), f"Expected directory {folder} to exist"
    md_files = sorted(folder.glob("*.md"))
    assert md_files, f"Expected at least one .md file in {folder}"

    checked = 0
    for md_path in md_files:
        if md_path.name.endswith("_Solution.md"):
            continue
        text = md_path.read_text(encoding="utf-8")
        if text.lstrip("\ufeff").startswith("---"):
            fm, _ = _split_frontmatter(text)
            if fm.get("content_type") == "reading_full_test":
                errors = validate_reading_test(parse_reading_test(text))
            else:
                errors = validate_reading_passage(parse_reading_passage(text))
            assert errors == [], f"{md_path} failed dry-run validation: {errors}"
            checked += 1
        else:
            sol_path = md_path.with_name(f"{md_path.stem}_Solution.md")
            assert sol_path.exists(), f"Prose Reading test {md_path} missing {sol_path.name}"
            parsed = build_parsed_reading_test_from_prose(
                text,
                sol_path.read_text(encoding="utf-8"),
                published=False,
            )
            errors = validate_reading_test(parsed)
            assert errors == [], f"Prose bundle {md_path} failed dry-run validation: {errors}"
            checked += 1

    assert checked > 0, f"No Reading content files validated in {folder}"


def test_admin_reading_import_endpoint_blocks_out_of_options_and_ng_answers():
    from main import app

    bad_l1 = """---
content_type: reading_passage_l1
title: Out of Options Dry Run
slug: out-of-options-dry-run
published: false
questions:
  - q_num: 1
    question_type: mcq_single
    prompt: Pick one choice.
    options:
      - { label: A, text: "First" }
      - { label: B, text: "Second" }
    answer: "F"
    skill_tag: detail
  - q_num: 2
    question_type: true_false_not_given
    prompt: Statement check.
    answer: "NG"
    skill_tag: detail
---
Body text of the passage.
"""
    client = TestClient(app)
    mock_db = MagicMock()
    headers = {"Authorization": "Bearer fake.admin.jwt"}
    admin_user = {"id": "00000000-0000-0000-0000-00000000aaaa", "email": "admin@x"}

    with patch("routers.admin_reading.require_admin", new=AsyncMock(return_value=admin_user)), \
         patch("routers.admin_reading.supabase_admin", mock_db):
        res = client.post(
            "/admin/reading/content/import?dry_run=false",
            files={"file": ("bad.md", bad_l1.encode("utf-8"), "text/markdown")},
            headers=headers,
        )

    assert res.status_code == 200
    body = res.json()
    assert body["committed_id"] is None
    assert len(body["validation_errors"]) == 2
    msgs = " ".join(e["message"] for e in body["validation_errors"])
    assert "'F'" in msgs
    assert "NOT GIVEN" in msgs
    mock_db.table.return_value.insert.assert_not_called()
