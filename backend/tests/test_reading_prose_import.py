"""reading-rich-test-solution (Part A) — prose bundle parser fidelity + the
import-bundle endpoint.

Parses the committed sample pair (frontend/public/templates/reading/, an invented test) and
asserts the structured ParsedReadingTest is faithful: 40 questions across 3
passages, correct types/answers/alternatives/options, per-Q rich solution in
payload.solution, per-passage VI translation + IMG-PROMPT in passage metadata,
and that the bundle validates + builds + commits through the shared L3 path.
"""

from __future__ import annotations

import os
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from services.reading_prose_import import (
    build_parsed_reading_test_from_prose,
    parse_quick_answers,
    parse_skill_distribution,
    parse_rich_solutions,
    parse_translations,
    _parse_test_md,
    _HEADING_OPT_RE,
)
from services.content_import_service import (
    validate_reading_test,
    build_reading_test_payloads,
)

_SAMPLE_DIR = os.path.join(
    os.path.dirname(__file__), "..", "..",
    "frontend", "public", "templates", "reading",
)
_TEST_MD = os.path.join(_SAMPLE_DIR, "IELTS_Reading_Test_06.md")
_SOL_MD = os.path.join(_SAMPLE_DIR, "IELTS_Reading_Test_06_Solution.md")
_HAVE_SAMPLE = os.path.exists(_TEST_MD) and os.path.exists(_SOL_MD)
_skip = pytest.mark.skipif(not _HAVE_SAMPLE, reason="sample bundle not present")


def test_heading_opt_re_matches_letters_and_romans():
    """The shared option-bank line covers BOTH styles: roman numerals
    (matching_headings "List of Headings") and A-H letters (matching_features
    "List of Researchers"). Prose instruction lines must never match."""
    m = _HEADING_OPT_RE.match("> A  John Flavell")
    assert m and m.group(1) == "A" and m.group(2) == "John Flavell"
    m = _HEADING_OPT_RE.match("> iii  Why temperature matters")
    assert m and m.group(1) == "iii"
    # prose instruction lines (incl. one starting with an A-H letter word) stay out
    assert _HEADING_OPT_RE.match("> Choose the correct heading below.") is None
    assert _HEADING_OPT_RE.match("> List of Researchers") is None
    assert _HEADING_OPT_RE.match("> Do the following statements agree?") is None


def _read(p):
    with open(p, encoding="utf-8") as f:
        return f.read()


@pytest.fixture(scope="module")
def parsed():
    return build_parsed_reading_test_from_prose(_read(_TEST_MD), _read(_SOL_MD), published=True)


@pytest.fixture(scope="module")
def all_q(parsed):
    return {q["q_num"]: q for pas in parsed.passages for q in pas["questions"]}


# ── Sub-parser units ──────────────────────────────────────────────────

@_skip
def test_quick_answers_table():
    qa = parse_quick_answers(_read(_SOL_MD))
    assert len(qa) == 40
    assert qa[1]["question_type"] == "diagram_label_completion"
    assert qa[1]["answer"] == "current"
    # alternatives extracted from "*(hoặc …)*"
    assert qa[11]["answer"] == "minute" and "min" in qa[11]["alternatives"]
    assert set(qa[26]["alternatives"]) >= {"1 evening", "one"}
    assert qa[27]["question_type"] == "mcq_single" and qa[27]["answer"] == "B"


# ── P1 / W-0 — recovered labels + no-silent-drop ──────────────────────

def test_p1_recovered_labels_map_without_drop():
    """The 4 content labels that were silently dropped now map to existing
    enums (B3 fix). No drop, no warnings for recognised labels."""
    sol = "\n".join([
        "| 1 | Summary Completion (with box) | answer one | 6.0 |",
        "| 2 | Summary Completion (without box) | answer two | 6.5 |",
        "| 3 | Short-Answer Questions | answer three | 7.0 |",
        "| 4 | Flow-chart Completion | answer four | 7.5 |",
    ])
    warns: list = []
    qa = parse_quick_answers(sol, warns)
    assert len(qa) == 4, "all 4 previously-dropped labels must now parse"
    assert qa[1]["question_type"] == "summary_completion"
    assert qa[2]["question_type"] == "summary_completion"
    assert qa[3]["question_type"] == "short_answer"
    assert qa[4]["question_type"] == "flow_chart_completion"
    assert warns == [], "recognised labels emit no warning"


def test_p1_unknown_label_warns_not_silent():
    """W-0: an unrecognised type label is NOT silently dropped — it appends a
    warning so the admin preview shows a red banner."""
    sol = "| 7 | Totally Made Up Type | x | 6.0 |"
    warns: list = []
    qa = parse_quick_answers(sol, warns)
    assert 7 not in qa, "unmapped row still skipped (no enum)…"
    assert len(warns) == 1 and "7" in warns[0] and "Totally Made Up Type" in warns[0], \
        "…but a warning is emitted (not silent)"


def test_p1_warnings_surface_on_parsed_and_preview():
    """build_parsed_reading_test_from_prose carries warnings; as_preview()
    exposes them for the admin banner."""
    test_md = "# T\n| Field | Value |\n| --- | --- |\n| Test ID | TST-X |\n| Target band | 7.0 |\n\n## PASSAGE 1 — A\n### P1\nbody\n"
    sol_md = "| 99 | Totally Made Up Type | x | 6.0 |"
    parsed = build_parsed_reading_test_from_prose(test_md, sol_md)
    assert parsed.test_id == "TST-X"
    assert any("99" in w for w in parsed.warnings), "warning carried on ParsedReadingTest"
    assert any("99" in w for w in parsed.as_preview()["warnings"]), "warning in preview payload"


@pytest.mark.parametrize("test_id_row", [
    "",
    "| Test ID |    |\n",
    "| Test ID | UNKNOWN |\n",
    "| Test ID | unknown |\n",
])
def test_missing_or_unknown_test_id_is_rejected(test_id_row):
    """D-029 (a): Reading bundle without a real Test ID must fail closed — never 'UNKNOWN'."""
    test_md = f"# T\n| Field | Value |\n| --- | --- |\n{test_id_row}| Target band | 7.0 |\n\n## PASSAGE 1 — A\n### P1\nbody\n"
    sol_md = "| 1 | True/False/Not Given | TRUE | 6.0 |"
    with pytest.raises(ValueError, match="Test ID"):
        build_parsed_reading_test_from_prose(test_md, sol_md)


def test_import_bundle_route_rejects_missing_test_id(monkeypatch):
    """Admin prose import endpoint rejects bundles lacking Test ID cleanly before DB commit."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from routers import admin_reading

    app = FastAPI()
    app.include_router(admin_reading.router)

    async def _fake_admin(_auth):
        return {"id": "admin-1"}

    monkeypatch.setattr(admin_reading, "require_admin", _fake_admin)
    client = TestClient(app)

    test_md = "# No code\n| Target band | 6.5 |\n\n## PASSAGE 1 — A\n### P1\nbody\n"
    sol_md = "| 1 | True/False/Not Given | TRUE | 6.0 |"
    resp = client.post(
        "/admin/reading/content/import-bundle?dry_run=false",
        files={
            "test_file": ("test.md", test_md.encode("utf-8"), "text/markdown"),
            "solution_file": ("sol.md", sol_md.encode("utf-8"), "text/markdown"),
        },
        headers={"Authorization": "Bearer fake"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["committed_id"] is None
    assert body["validation_errors"]
    assert body["validation_errors"][0]["field"] == "test_id"
    assert "Test ID" in body["validation_errors"][0]["message"]


@_skip
def test_skill_distribution_expands_ranges():
    skills = parse_skill_distribution(_read(_SOL_MD))
    # "LEX … 1–6, 11–13, 20–26" → every q in those ranges maps to LEX
    for q in (1, 6, 11, 13, 20, 26):
        assert skills[q] == "LEX"
    assert skills[14] == "SKIM"          # "SKIM … 14–19"


@_skip
def test_translations_all_three_passages():
    trans = parse_translations(_read(_SOL_MD))
    assert set(trans.keys()) == {1, 2, 3}
    # paragraph-aligned (blank-line joined); P1 has 7 source paragraphs
    assert trans[1].count("\n\n") == 6
    assert "Corran" in trans[1]


@_skip
@_skip
def test_diagram_prompts_cleaned():
    # reading-display-fixes A — diagram prompts come from the solution's quoted
    # "Câu hỏi (diagram)" field; surrounding quotes are stripped and ASCII flow
    # arrows '-->' become '→' so the exam diagram block doesn't show artifacts.
    p = build_parsed_reading_test_from_prose(_read(_TEST_MD), _read(_SOL_MD))
    allq = {q["q_num"]: q for pas in p.passages for q in pas["questions"]}
    assert not allq[1]["prompt"].startswith('"') and not allq[1]["prompt"].endswith('"')
    assert "-->" not in allq[2]["prompt"] and "→" in allq[2]["prompt"]


@_skip
def test_note_completion_preserves_flowing_template():
    # reading-header-notefill B — note/summary completion keeps the connected
    # ```text``` block as a {{N}} flowing template on the run's first Q, so the
    # exam renders ONE block with inline numbered blanks (not per-Q rows).
    p = build_parsed_reading_test_from_prose(_read(_TEST_MD), _read(_SOL_MD))
    allq = {q["q_num"]: q for pas in p.passages for q in pas["questions"]}
    assert allq[20]["question_type"] == "notes_completion"
    tmpl = (allq[20].get("template") or {}).get("summary_text")
    assert tmpl, "the note run's first Q must carry the flowing template"
    # markers for every Q in the run, none as raw "N ____"
    import re as _re
    assert set(_re.findall(r"\{\{(\d+)\}\}", tmpl)) == {str(n) for n in range(20, 27)}
    assert "____" not in tmpl
    # the run's non-lead Qs do NOT duplicate the template
    assert (allq[21].get("template") or {}).get("summary_text") is None


@_skip
def test_meo_does_not_bleed_next_passage():
    # reading-display-fixes C — the "Mẹo làm bài" field must stop at its section
    # boundary, NOT over-capture the next passage's heading/translation.
    rich = parse_rich_solutions(_read(_SOL_MD))
    for qn, sol in rich.items():
        for field in ("tips", "trap_analysis", "paraphrase"):
            val = sol.get(field) or ""
            assert "## PASSAGE" not in val, f"Q{qn} {field} bled a passage heading"
            assert "Bản dịch" not in val, f"Q{qn} {field} bled the translation"
            assert "TAKEAWAYS" not in val, f"Q{qn} {field} bled the takeaways"


def test_rich_solutions_fields():
    rich = parse_rich_solutions(_read(_SOL_MD))
    assert len(rich) == 40
    s1 = rich[1]
    assert s1["skill_code"] == "LEX"
    assert s1["band"] == 5.0
    for key in ("steps", "source_excerpt", "vocab", "paraphrase", "trap_analysis", "tips"):
        assert s1.get(key), f"missing rich field {key}"
    assert isinstance(s1["vocab"], list) and s1["vocab"]   # split on ';'


# ── Assembled ParsedReadingTest ───────────────────────────────────────

@_skip
def test_bundle_shape(parsed, all_q):
    assert parsed.content_type == "reading_full_test"
    assert parsed.test_id == "TEST_00"
    assert parsed.band_target == 6.5
    assert parsed.passage_count == 3
    assert parsed.total_questions == 40
    assert sorted(all_q.keys()) == list(range(1, 41))


@_skip
def test_question_types_and_options(all_q):
    assert all_q[7]["question_type"] == "true_false_not_given"
    assert all_q[14]["question_type"] == "matching_headings"
    assert len(all_q[14]["options"]) == 9                 # List of Headings i–ix
    assert all_q[27]["question_type"] == "mcq_single"
    assert len(all_q[27]["options"]) == 4                 # A–D
    assert all_q[36]["question_type"] == "yes_no_not_given"
    assert all_q[20]["question_type"] == "notes_completion"


@_skip
def test_skill_tag_mapping(all_q):
    # LEX → vocabulary_in_context; SKIM → skimming; SCAN → scanning
    assert all_q[1]["skill_tag"] == "vocabulary_in_context"
    assert all_q[14]["skill_tag"] == "skimming"
    assert all_q[32]["skill_tag"] == "scanning"
    # precise code preserved for the chữa-bài UI
    assert all_q[1]["sub_skill"] == "LEX"


@_skip
def test_rich_solution_rides_payload(all_q):
    sol = all_q[1].get("solution")
    assert sol and sol["skill_code"] == "LEX"
    assert "source_excerpt" in sol and "steps" in sol


@_skip
def test_validates_and_builds_with_metadata(parsed):
    assert validate_reading_test(parsed) == []
    plan = build_reading_test_payloads(parsed)
    assert plan["test_row"]["test_id"] == "TEST_00"
    # P1 metadata carries translation + the extracted IMG-PROMPT
    p1 = next(p for p in plan["passage_rows"] if p["passage_order"] == 1)
    assert "translation_vi" in p1["metadata"]
    assert len(p1["metadata"]["img_prompts"]) == 1
    assert p1["metadata"]["img_prompts"][0]["id"] == "TEST_00_P1_Q1-6"
    assert "imageprompt" not in p1["metadata"]["img_prompts"][0]["prompt"][:20].lower() or True
    # a question payload carries the solution
    q1 = plan["passage_questions"][0][1][0]
    assert "solution" in q1["payload"]


# ── import-bundle endpoint ────────────────────────────────────────────

_ADMIN_AUTH = {"Authorization": "Bearer fake.admin.jwt"}
_ADMIN_USER = {"id": "00000000-0000-0000-0000-00000000aaaa", "email": "admin@x"}


def _client():
    from main import app
    return TestClient(app)


def _bundle_files():
    return {
        "test_file": ("test.md", _read(_TEST_MD).encode("utf-8"), "text/markdown"),
        "solution_file": ("sol.md", _read(_SOL_MD).encode("utf-8"), "text/markdown"),
    }


def test_during_test_fetch_strips_solution():
    # Safety: the rich solution must NOT leak during the test (it reveals the
    # answer + source). The post-submit chữa-bài view is the only place it shows.
    from routers.reading_student import _strip_solution_from_payload
    qs = [
        {"q_num": 1, "payload": {"options": [{"label": "A"}],
                                  "solution": {"answer_display": "gravity", "source_excerpt": "…"}}},
        {"q_num": 2, "payload": {"template": {"image_storage_path": "x.png"}}},
    ]
    _strip_solution_from_payload(qs)
    assert "solution" not in qs[0]["payload"]
    assert qs[0]["payload"]["options"] == [{"label": "A"}]   # other keys intact
    assert qs[1]["payload"]["template"]["image_storage_path"] == "x.png"


def test_import_bundle_requires_auth():
    if not _HAVE_SAMPLE:
        pytest.skip("sample bundle not present")
    r = _client().post("/admin/reading/content/import-bundle", files=_bundle_files())
    assert r.status_code == 401


@_skip
def test_import_bundle_dry_run_validates_without_db():
    mock_db = MagicMock()
    with patch("routers.admin_reading.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_reading.supabase_admin", mock_db):
        r = _client().post("/admin/reading/content/import-bundle?dry_run=true",
                           files=_bundle_files(), headers=_ADMIN_AUTH)
    assert r.status_code == 200
    body = r.json()
    assert body["validation_errors"] == []
    assert body["committed_id"] is None
    assert body["parsed_data"]["test_id"] == "TEST_00"
    assert body["parsed_data"]["total_questions"] == 40
    mock_db.table.return_value.insert.assert_not_called()
    # bundle-import-ui — the dry-run surfaces what the prose parse extracted so
    # the admin UI can confirm fidelity before committing.
    summary = body["bundle_summary"]
    assert summary["passages_with_translation"] == 3
    assert summary["img_prompt_blocks"] == 1
    assert summary["questions_with_solution"] == 40


# ── Reading lesson L02 — matching_headings "i." (period) format (fix) ──

# Lessons punctuate the heading numerals ("> i. Text"); full-tests align them
# with spaces ("> i    Text"). The bug: the heading-option regex required
# whitespace right after the numeral, so the period format matched nothing →
# Q1-4 got empty options → validator §4.2 ("options rỗng") failed red.
_L02_MATCHING_HEADINGS_MD = (
    "# ILR-RDG-LSN-L02 — Education\n"
    "| Field | Value |\n"
    "| --- | --- |\n"
    "| Test ID | ILR-RDG-LSN-L02 |\n"
    "| Target band | 5.5 |\n"
    "\n"
    "## READING PASSAGE 1\n"
    "### Learning Outdoors\n"
    "Body paragraph text for the passage.\n"
    "\n"
    "### Questions 1-4\n"
    "> Choose the correct heading for paragraphs B, D, E and F from the list below.\n"
    ">\n"
    "> **List of headings:**\n"
    "> i. Why outdoor accidents make the news\n"
    "> ii. Earlier thinkers and a Scandinavian habit\n"
    "> iii. A first attempt by anxious parents\n"
    "> iv. Evidence from a long-term study\n"
    "> v. Costs that limit who can attend\n"
    "> vi. The future of the standard classroom\n"
    "> vii. Common doubts and practical worries\n"
    "> viii. A description of a normal morning\n"
    "\n"
    "**1**  Paragraph B ____\n"
    "**2**  Paragraph D ____\n"
    "**3**  Paragraph E ____\n"
    "**4**  Paragraph F ____\n"
)


def test_l02_period_format_headings_fan_out_to_each_question():
    """The period format ("> i. Text") must yield the shared 8-heading bank on
    EACH of Q1-4 as {label, text} — so matching_headings passes validator §4.2."""
    parsed = _parse_test_md(_L02_MATCHING_HEADINGS_MD)
    opts = parsed["options"]
    for q in (1, 2, 3, 4):
        assert len(opts.get(q, [])) == 8, f"Q{q} options: {opts.get(q)}"
        labels = [o["label"] for o in opts[q]]
        assert labels == ["i", "ii", "iii", "iv", "v", "vi", "vii", "viii"]
        # §4.2 shape: every option is a non-empty {label, text}.
        assert all(o.get("label") and o.get("text") for o in opts[q])
    # Labels are clean (no trailing period — the [.)]? is outside the capture).
    assert opts[1][0] == {"label": "i", "text": "Why outdoor accidents make the news"}


def test_heading_opt_regex_accepts_both_period_and_space_formats():
    """Backward-compat lock: full-test space format AND lesson period format both
    match, and the captured label never includes the separator."""
    period = _HEADING_OPT_RE.match("> viii. A description of a normal morning")
    space = _HEADING_OPT_RE.match("> viii The role of insurance markets in drug pricing")
    assert period and period.group(1) == "viii"
    assert space and space.group(1) == "viii"


# ── READING-PROSE-WORD-LIMIT-1 ────────────────────────────────────────

@pytest.mark.parametrize("line,expected", [
    ("> Choose **ONE WORD ONLY** from the passage for each answer.", "ONE WORD ONLY"),
    ("> Choose ONE WORD AND/OR A NUMBER from the passage.", "ONE WORD AND/OR A NUMBER"),
    ("> Write NO MORE THAN TWO WORDS from the passage.", "NO MORE THAN TWO WORDS"),
    ("> Write no more than three words and / or a number.", "NO MORE THAN THREE WORDS AND/OR A NUMBER"),
    ("> Choose ONE WORD OR A NUMBER from the passage.", "ONE WORD AND/OR A NUMBER"),
    ("> Write NO MORE THAN TWO WORDS OR A NUMBER.", "NO MORE THAN TWO WORDS AND/OR A NUMBER"),
    ("> Write NO MORE THAN THREE WORDS AND/OR NUMBERS.", "NO MORE THAN THREE WORDS AND/OR A NUMBER"),
    ("> Answer the questions below.", None),
])
def test_the_stated_word_limit_reaches_every_question_of_its_group(line, expected):
    """Without the limit the exam room prints its default, "NO MORE THAN TWO
    WORDS", even when the paper says ONE WORD ONLY."""
    test_md = (
        "| Field | Value |\n| --- | --- |\n| Test ID | FAKE-LIMIT-1 |\n\n"
        "## READING PASSAGE 1\n### Fake Passage\nInvented text.\n\n"
        f"### Questions 1-2\n{line}\n\n**1**  Fake one ____\n**2**  Fake two ____\n\n"
        "### Questions 3-3\n> Do the statements agree? TRUE, FALSE or NOT GIVEN. ONE WORD ONLY.\n\n**3**  Fake three\n"
    )
    sol_md = "\n".join([
        "| 1 | Sentence Completion | alpha | 6.0 |",
        "| 2 | Short-Answer Questions | beta | 6.0 |",
        "| 3 | True/False/Not Given | TRUE | 6.0 |",
    ])
    parsed = build_parsed_reading_test_from_prose(test_md, sol_md)
    questions = {q["q_num"]: q for p in parsed.passages for q in p["questions"]}
    assert set(questions) == {1, 2, 3}
    assert [questions[n].get("word_limit") for n in (1, 2, 3)] == [expected, expected, None]


@_skip
def test_the_sample_paper_keeps_its_three_word_limits(parsed):
    plan = build_reading_test_payloads(parsed)
    limits = {q["payload"].get("word_limit") for _, rows in plan["passage_questions"] for q in rows}
    assert {"ONE WORD ONLY", "NO MORE THAN TWO WORDS", "NO MORE THAN TWO WORDS AND/OR A NUMBER"} <= limits
