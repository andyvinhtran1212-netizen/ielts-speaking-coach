"""The gate an authored grammar quiz bank must pass before import.

The banks live in the private content repo (docs/PRIVATE_CONTENT.md). Whoever
edits one runs ``scripts/validate_grammar_quiz_bank.py`` on it; these tests
check that script on invented banks:

  - structural: valid quiz META, per-question fields by input type, unique ids;
  - linkage:   every grammar_article_slug resolves to a LIVE Wiki article;
  - mastery:   each item_key has >= correct_to_master distinct skills + >=1
               production (input: text), else the engine can never master it;
  - standard:  every question carries explain + subtype(level).

Banks are authored per docs/GRAMMAR_QUIZ_AUTHORING_GUIDE.md.
"""
from __future__ import annotations

import pytest

from scripts.validate_grammar_quiz_bank import check_file, content_lint
from tests.grammar_bank_samples import raw_source

_CODE = "G-tenses-present-simple"


def test_complete_bank_passes(tmp_path):
    path = tmp_path / "bank.md"
    path.write_text(raw_source(_CODE), encoding="utf-8")
    assert check_file(path) == []
    assert content_lint(path) == []


@pytest.mark.parametrize("old, new, problem", [
    ("kind: quiz\n", "", "META"),
    ("grammar_article_slug: present-simple\n", "grammar_article_slug: no-such-article\n", "không tồn tại"),
    ("grammar_article_slug: present-simple\n", "", "thiếu grammar_article_slug"),
    ("skill: production\n", "skill: form\n", "skill khác nhau"),
    ("subtype: basic\n", "", "thiếu subtype"),
    ("id: ps_3s_i2\n", "id: ps_3s_i3\n", "id trùng"),
    ("type: gap_text\n", "", "thiếu 'type'"),
])
def test_broken_bank_is_reported(tmp_path, old, new, problem):
    raw = raw_source(_CODE)
    assert old in raw
    if problem == "skill khác nhau":
        raw = raw.replace("skill: recognition\n", "skill: form\n")
    path = tmp_path / "bank.md"
    path.write_text(raw.replace(old, new), encoding="utf-8")
    assert any(problem in found for found in check_file(path))


def _lint_doc(body: str) -> str:
    return f'''---
kind: quiz
code: "LINT-T"
skill_area: "grammar"
---

---
{body.strip()}
---
'''


def _q(qid: str, prompt: str, accept: str, hint: str | None = None) -> str:
    h = f'\nhint: "{hint}"' if hint else ""
    return (f'id: "{qid}"\ntype: "gap_text"\ninput: "text"\nheadword: "x"\n'
            f'skill: "production"\nprompt: "{prompt}"{h}\naccept: {accept}')


def test_content_lint_catches_answer_leak_channels(tmp_path):
    """Audit 2026-07-17 lint (a): ngoặc-trong-prompt / hint chứa nguyên văn đáp án."""
    f = tmp_path / "bad.md"
    # multi-word accept given verbatim in a paren → leak
    f.write_text(_lint_doc(_q("leak1", "He has ____ (a lot of) experience.", '["a lot of"]')))
    assert any("lộ đáp án" in p for p in content_lint(f))
    # word + criterion in the paren → leak (not a bare base-form cloze)
    f.write_text(_lint_doc(_q("leak2", "A ____ (historic — viết đúng dạng) moment.", '["historic"]')))
    assert any("lộ đáp án" in p for p in content_lint(f))
    # hint contains the accept verbatim (and is not a choice hint) → leak
    f.write_text(_lint_doc(_q("leak3", "A truly ____ moment.", '["historic"]', hint="từ 'historic' hợp với 'moment'")))
    assert any("hint chứa nguyên văn đáp án" in p for p in content_lint(f))


def test_content_lint_allows_cloze_and_choice_hints(tmp_path):
    """Cloze giữ-nguyên-dạng '____ (make)' và hint lựa chọn 'chọn X hoặc Y' hợp lệ."""
    f = tmp_path / "ok.md"
    f.write_text(_lint_doc(_q("ok1", "They ____ (make) a lot of noise.", '["make"]')))
    assert not [p for p in content_lint(f) if "lộ đáp án" in p]
    f.write_text(_lint_doc(_q("ok2", "____ tech startups failed early.", '["Many"]', hint="chọn 'many' hoặc 'much'")))
    assert not [p for p in content_lint(f) if "hint chứa" in p]


def test_content_lint_catches_embedded_instruction(tmp_path):
    """Audit 2026-07-17 lint (b): prompt còn '— write…' / ngoặc hướng dẫn cuối câu."""
    f = tmp_path / "instr.md"
    f.write_text(_lint_doc(_q("in1", "She gave a ____ (danger) speech — write the adjective form.", '["dangerous"]')))
    assert any("instruction nhúng" in p for p in content_lint(f))
    f.write_text(_lint_doc(_q("in2", "Water is scarce. ____ is worrying. (điền cụm 2 từ)", '["this trend"]')))
    assert any("instruction nhúng" in p for p in content_lint(f))
    # câu đề bình thường có dấu — giữa câu KHÔNG bị bắt nhầm
    f.write_text(_lint_doc(_q("in3", "I love old films — there is something charming about them: ____.", '["nostalgia"]')))
    assert not [p for p in content_lint(f) if "instruction nhúng" in p]
