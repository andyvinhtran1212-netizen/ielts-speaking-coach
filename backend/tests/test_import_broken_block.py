"""IMPORT-BROKEN-BLOCK-SWALLOWED-1: a mistyped block is reported, never absorbed by the block above."""

from __future__ import annotations

from unittest.mock import MagicMock, patch

import pytest

from services.quiz_import import import_quiz_file
from services.vocab_import import import_vocab_file


def _word(name, extra="", close="---", body="Nghĩa của từ."):
    return f"---\nheadword: {name}\ncategory: work\n{extra}{close}\n\n{body}\n"


def _run(text, *, dry_run=True):
    db = MagicMock()
    db.table.return_value.select.return_value.in_.return_value.execute.return_value.data = []
    with patch("services.vocab_import.supabase_admin", db), \
         patch("services.vocab_import.upsert_vocab_card") as upsert:
        result = import_vocab_file(text, dry_run=dry_run)
    return result, upsert


BROKEN = {
    "colon": _word("beta", "definition_en: a plan: to do\n"),
    "no_close": "---\nheadword: beta\ncategory: work\n\nNghĩa.\n",
    "no_close_no_body": "---\nheadword: beta\ncategory: work\n",
    "other_first_key": "---\nlevel: B2\nheadword: beta\ndefinition_en: a plan: to do\n---\n\nNghĩa.\n",
    "comment_first": "---\n# từ thứ hai\nheadword: beta\ndefinition_en: a plan: to do\n---\n\nNghĩa.\n",
}


@pytest.mark.parametrize("case", BROKEN)
@pytest.mark.parametrize("place", ["middle", "last"])
def test_broken_word_is_reported_and_nothing_is_written(case, place):
    parts = [_word("alpha"), BROKEN[case]] + ([_word("gamma")] if place == "middle" else [])
    result, upsert = _run("\n".join(parts), dry_run=False)
    assert result["validation_errors"]
    upsert.assert_not_called()


MISTYPED_OPENING = ["", "--", "----", "—", " ---", "--- beta"]


@pytest.mark.parametrize("fence", MISTYPED_OPENING)
@pytest.mark.parametrize("place", ["middle", "last"])
def test_word_with_a_mistyped_opening_fence_is_reported(fence, place):
    broken = f"{fence}\nheadword: beta\ncategory: work\n---\n\nNghĩa.\n"
    parts = [_word("alpha"), broken] + ([_word("gamma")] if place == "middle" else [])
    result, upsert = _run("\n".join(parts), dry_run=False)
    assert [e["block"] for e in result["validation_errors"]] == [0]
    upsert.assert_not_called()


def test_error_lands_on_the_broken_word_and_the_others_still_parse():
    result, _ = _run("\n".join([_word("alpha"), BROKEN["colon"], _word("gamma")]))
    assert [b["headword"] for b in result["blocks"]] == ["alpha", "", "gamma"]
    assert {e["block"] for e in result["validation_errors"]} == {1}
    assert "beta" not in result["blocks"][0]["parsed_data"]["body_html"]


@pytest.mark.parametrize("body", [
    "Một.\n\n---\n\nHai.",
    "Một.\n\n---\n\n## Ví dụ\n\nCâu.",
    "Một.\n\n---\n\n**Ghi chú:** hai.\n\n---\n\nĐoạn ba.",
])
def test_horizontal_rule_in_a_body_is_still_body(body):
    result, _ = _run("\n".join([_word("alpha", body=body), _word("beta")]))
    assert result["validation_errors"] == []
    assert [b["headword"] for b in result["blocks"]] == ["alpha", "beta"]


@pytest.mark.parametrize("field", ["synonyms", "lists", "word_family"])
@pytest.mark.parametrize("value", ["big, large", "5", "{a: b}"])
def test_list_field_without_brackets_is_an_error(field, value):
    result, _ = _run(_word("alpha", f"{field}: {value}\n"))
    assert [e["field"] for e in result["validation_errors"]] == [field]
    assert result["blocks"][0]["parsed_data"][field] == []


@pytest.mark.parametrize("value", ["", '""', "[]", "[big, large]"])
def test_empty_or_real_list_stays_valid(value):
    result, _ = _run(_word("alpha", f"synonyms: {value}\n"))
    assert result["validation_errors"] == []


def _question(qid, prompt="Choose.", close="---\n"):
    return (f"---\nid: {qid}\ntype: text\nheadword: go\nskill: recall\ninput: text\n"
            f"prompt: {prompt}\naccept: [go]\n{close}")


META = "---\nkind: quiz\ncode: T1\ntitle: T\nskill_area: vocab\n---\n"


@pytest.mark.parametrize("broken", [
    _question("q2", "Choose: the best word: go"),
    _question("q2", close=""),
    _question("q2").replace("---", "--", 1),
    _question("q2").replace("---", "", 1),
])
def test_quiz_question_is_not_lost_silently(broken):
    clean = import_quiz_file(META + _question("q1") + _question("q2") + _question("q3"), dry_run=True)
    known = {(e["qid"], e["field"]) for e in clean["validation_errors"]}
    result = import_quiz_file(META + _question("q1") + broken + _question("q3"), dry_run=True)
    assert [e for e in result["validation_errors"]
            if e["field"] == "frontmatter" and (e["qid"], e["field"]) not in known]


def test_quiz_meta_without_closing_fence_is_reported():
    result = import_quiz_file(META[:-4] + _question("q1") + _question("q2"), dry_run=True)
    assert "frontmatter" in {e["field"] for e in result["validation_errors"]}


def test_quiz_question_reports_both_swallowed_block_and_bad_text_value():
    swallowed_and_typed_wrong = (
        "---\nid: q1\ntype: text\nheadword: go\nskill: recall\ninput: text\n"
        "prompt: Choose.\naccept: [yes]\n"
        + _question("q2")
    )
    db = MagicMock()
    with patch("services.quiz_import.supabase_admin", db):
        result = import_quiz_file(META + swallowed_and_typed_wrong, dry_run=False)
    q1_fields = {e["field"] for e in result["validation_errors"] if e.get("qid") == "q1"}
    assert {"frontmatter", "accept"} <= q1_fields
    db.table.assert_not_called()
