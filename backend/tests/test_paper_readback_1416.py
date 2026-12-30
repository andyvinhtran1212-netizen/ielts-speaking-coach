"""Behavioral tests for paper readback comparator (1416 · D-1880).

All papers, questions, answers, and web JSON payloads in this module are
synthetic (fake) fixtures created in memory or under pytest ``tmp_path``.
"""

from __future__ import annotations

import copy
import json
import os
import sys
from pathlib import Path

import pytest

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

from scripts import check_paper_readback as cli
from services.content_import_service import build_reading_test_payloads, parse_reading_test
from services.listening_fulltest_import import build_section_persistence, parse_fulltest
from services.paper_check.paths import GitBoundaryError, ensure_outside_git, find_git_root
from services.paper_check.readback import (
    compare_listening_readback,
    compare_reading_readback,
    load_listening_web_bundle,
)
from services.reading_prose_import import build_parsed_reading_test_from_prose

# Distinctive sentinel tokens to assert stdout/stderr never echo paper content.
SECRET_PROMPT = "SENTINEL_QUESTION_ZEBRA_991"
SECRET_ANSWER = "SENTINEL_KEY_MANGO_882"
SECRET_ALT = "SENTINEL_ALT_PAPAYA_773"
SECRET_EXPLANATION = "SENTINEL_EXPLAIN_ORCHID_664"


def _fake_reading_markdown() -> str:
    return f"""---
test_id: FAKE-READ-1416
title: Synthetic Reading Test
module: academic
time_limit_minutes: 20
passage_count: 1
total_questions: 2
passages:
  - slug: fake-p1
    title: Synthetic Passage One
    passage_order: 1
    body_markdown: "Sample body text discussing flavour and citrus trees."
    word_count: 8
    estimated_minutes: 20
    translation_vi: "Bản dịch giả để kiểm tra unchecked."
    questions:
      - q_num: 1
        question_type: mcq_single
        prompt: "{SECRET_PROMPT}"
        instruction: "Choose ONE letter."
        options:
          - key: A
            text: "Option Alpha"
          - key: B
            text: "Option Beta"
        answer: "{SECRET_ANSWER}"
        alternatives:
          - "{SECRET_ALT}"
        explanation: "{SECRET_EXPLANATION}"
        solution:
          why_correct: "Matches synthetic paragraph A."
      - q_num: 2
        question_type: sentence_completion
        prompt: "The drink has a sweet ___."
        word_limit: "ONE WORD ONLY"
        answer: "flavour / flavor"
        alternatives: []
        explanation: "Directly stated in body."
---
"""


def _reading_plan_and_matching_web() -> tuple[dict, dict]:
    parsed = parse_reading_test(_fake_reading_markdown())
    plan = build_reading_test_payloads(parsed)
    passage_row = copy.deepcopy(plan["passage_rows"][0])
    passage_row["id"] = "p-uuid-1"
    passage_row.pop("metadata", None)
    passage_row["img_prompts"] = []

    web_questions = []
    for _slug, q_rows in plan["passage_questions"]:
        for row in q_rows:
            wq = copy.deepcopy(row)
            wq["id"] = f"q-uuid-{wq['q_num']}"
            wq["passage_id"] = "p-uuid-1"
            wq["passage_order"] = 1
            web_questions.append(wq)

    web_test = {
        "id": "t-uuid-1",
        "test_id": "FAKE-READ-1416",
        "title": "Synthetic Reading Test",
        "status": "draft",
        "passages": [passage_row],
        "questions": web_questions,
    }
    return plan, web_test


def _listening_sections_and_matching_web() -> tuple[list[dict], dict, list[dict], list[dict]]:
    sec1_exercises = [
        {
            "id": "ex-1",
            "content_id": "cid-1",
            "exercise_type": "gap_fill",
            "order_num": 1,
            "status": "draft",
            "payload": {
                "template_kind": "form_completion",
                "variant": "gap_fill",
                "instruction": "Write ONE WORD ONLY.",
                "metadata": {"word_limit": "ONE WORD ONLY"},
                "questions": [
                    {"q_num": 1, "prompt": "Preferred colour: ___"},
                    {"q_num": 2, "prompt": "Meeting location: ___"},
                ],
                "answers": [
                    {"q_num": 1, "answer": "colour / color", "alternatives": []},
                    {"q_num": 2, "answer": "library", "alternatives": ["main library"]},
                ],
                "solutions": {
                    "1": {"why_correct": "Speaker names the colour."},
                    "2": {"why_correct": "Speaker suggests the library."},
                },
                "audio_windows": {
                    "1": {"start": 1.0, "end": 4.0},
                    "2": {"start": 5.0, "end": 9.0},
                },
            },
        },
        {
            "id": "ex-2",
            "content_id": "cid-1",
            "exercise_type": "mcq",
            "order_num": 2,
            "status": "draft",
            "payload": {
                "template_kind": "matching",
                "variant": "mcq_letter_label",
                "map_image_storage_path": "maps/fake-s1.png",
                "metadata": {
                    "match_options": [
                        {"key": "A", "text": "Gate"},
                        {"key": "B", "text": "Hall"},
                    ],
                },
                "questions": [
                    {"q_num": 3, "prompt": "Where is the desk?"},
                ],
                "answers": [
                    {"q_num": 3, "answer": "A", "alternatives": []},
                ],
                "solutions": {
                    "3": {"why_correct": "Next to the gate."},
                },
                "audio_windows": {"3": {"start": 10.0, "end": 15.0}},
            },
        },
    ]
    sections = [
        {
            "section_num": 1,
            "content_row": {
                "id": "cid-1",
                "section_num": 1,
                "status": "draft",
                "audio_duration_seconds": 120,
                "transcript": "Fake transcript.",
            },
            "exercise_rows": copy.deepcopy(sec1_exercises),
        }
    ]
    web_test = {
        "id": "lt-uuid-1",
        "test_id": "FAKE-LIS-1416",
        "status": "draft",
        "full_audio_duration_seconds": 120,
        "full_audio_storage_path": "audio/fake-test.mp3",
        "sections": [
            {"id": "cid-1", "section_num": 1, "status": "draft"},
        ],
        "plan_label_exercises": [
            {"id": "ex-2", "content_id": "cid-1", "section_num": 1, "has_map_image": True},
        ],
    }
    web_contents = [
        {
            "id": "cid-1",
            "section_num": 1,
            "status": "draft",
            "audio_duration_seconds": 120,
            "transcript": "Fake transcript.",
        }
    ]
    return sections, web_test, web_contents, copy.deepcopy(sec1_exercises)


# ── Reading tests ────────────────────────────────────────────────────────────

def test_reading_identical_has_zero_mismatches_and_reports_translation_unchecked():
    plan, web = _reading_plan_and_matching_web()
    report = compare_reading_readback(plan, web)
    assert report.compared_sections == 1
    assert report.compared_questions == 2
    assert report.mismatches == []
    assert any(u.item == "translation_vi" for u in report.unchecked)


def test_reading_slash_key_split_produces_no_false_mismatch():
    plan, web = _reading_plan_and_matching_web()
    q2 = next(q for q in web["questions"] if q["q_num"] == 2)
    q2["answer"] = {"answer": "flavour", "alternatives": ["flavor"]}
    report = compare_reading_readback(plan, web)
    assert report.mismatches == []


def test_reading_archived_passage_and_question_are_ignored():
    plan, web = _reading_plan_and_matching_web()
    web["passages"].append({"id": "p-arch", "passage_order": 9, "status": "archived"})
    web["questions"].append({
        "id": "q-arch", "q_num": 99, "passage_id": "p-arch",
        "passage_order": 9, "prompt": "old", "answer": {"answer": "x", "alternatives": []},
    })
    report = compare_reading_readback(plan, web)
    assert report.mismatches == []


@pytest.mark.parametrize(("mutator", "expected_q", "expected_field"), [
    (lambda w: w["questions"][0].update({"prompt": "Modified question text"}), 1, "prompt"),
    (lambda w: w["questions"][0]["payload"]["options"][1].update({"text": "Changed Beta"}), 1, "options"),
    (lambda w: w["questions"][0]["answer"].update({"answer": "WRONG_KEY"}), 1, "answer"),
    (lambda w: w["questions"][0]["answer"].update({"alternatives": ["DIFFERENT_ALT"]}), 1, "alternatives"),
    (lambda w: w["questions"][1]["payload"].update({"word_limit": "NO MORE THAN TWO WORDS"}), 2, "word_limit"),
    (lambda w: w["questions"][0].update({"explanation": "Changed explanation"}), 1, "explanation"),
    (lambda w: w["questions"][0]["payload"]["solution"].update({"why_correct": "Changed sol"}), 1, "solution"),
    (lambda w: w["questions"][0]["payload"].update({"image_url": "https://example.invalid/img.png"}), 1, "has_image"),
    (lambda w: w["passages"].append({"id": "p-extra", "passage_order": 2, "status": "draft"}), None, "section_count"),
])
def test_reading_single_field_mutations_report_exact_question_and_field(mutator, expected_q, expected_field):
    plan, web = _reading_plan_and_matching_web()
    mutator(web)
    report = compare_reading_readback(plan, web)
    hits = [(m.q_num, m.field) for m in report.mismatches]
    assert (expected_q, expected_field) in hits, hits


# ── Listening tests ──────────────────────────────────────────────────────────

def test_listening_identical_has_zero_mismatches_and_zero_structural_issues():
    sections, web_test, contents, exercises = _listening_sections_and_matching_web()
    report = compare_listening_readback(sections, web_test, contents, exercises)
    assert report.compared_sections == 1
    assert report.compared_questions == 3
    assert report.mismatches == []
    assert report.structural_issues == []


def test_listening_slash_key_split_produces_no_false_mismatch():
    sections, web_test, contents, exercises = _listening_sections_and_matching_web()
    exercises[0]["payload"]["answers"][0] = {
        "q_num": 1, "answer": "colour", "alternatives": ["color"],
    }
    report = compare_listening_readback(sections, web_test, contents, exercises)
    assert report.mismatches == []


def test_listening_archived_rows_are_ignored():
    sections, web_test, contents, exercises = _listening_sections_and_matching_web()
    web_test["sections"].append({"id": "cid-arch", "section_num": 2, "status": "archived"})
    contents.append({"id": "cid-arch", "section_num": 2, "status": "archived", "audio_duration_seconds": 50})
    exercises.append({
        "id": "ex-arch", "content_id": "cid-1", "status": "archived", "order_num": 9,
        "payload": {
            "template_kind": "form_completion",
            "questions": [{"q_num": 99, "prompt": "archived q"}],
            "answers": [{"q_num": 99, "answer": "nope", "alternatives": []}],
        },
    })
    report = compare_listening_readback(sections, web_test, contents, exercises)
    assert report.mismatches == []


@pytest.mark.parametrize(("mutator", "expected_q", "expected_field"), [
    (lambda t, c, e: e[0]["payload"]["questions"][1].update({"prompt": "Changed prompt"}), 2, "prompt"),
    (lambda t, c, e: e[1]["payload"]["metadata"]["match_options"][0].update({"text": "Changed Gate"}), 3, "options"),
    (lambda t, c, e: e[0]["payload"]["answers"][1].update({"answer": "station"}), 2, "answer"),
    (lambda t, c, e: e[0]["payload"]["answers"][1].update({"alternatives": ["old hall"]}), 2, "alternatives"),
    (lambda t, c, e: e[0]["payload"]["metadata"].update({"word_limit": "NO MORE THAN THREE WORDS"}), 1, "word_limit"),
    (lambda t, c, e: e[0]["payload"]["solutions"]["2"].update({"why_correct": "Altered solution."}), 2, "explanation"),
    (lambda t, c, e: (t.update({"full_audio_duration_seconds": 180}), c[0].update({"audio_duration_seconds": 180})), None, "audio_duration_seconds"),
    (lambda t, c, e: (t["plan_label_exercises"][0].update({"has_map_image": False}), e[1]["payload"].pop("map_image_storage_path", None)), None, "has_image"),
    (lambda t, c, e: t["sections"].append({"id": "cid-extra", "section_num": 2, "status": "draft"}), None, "section_count"),
])
def test_listening_single_field_mutations_report_exact_question_and_field(mutator, expected_q, expected_field):
    sections, web_test, contents, exercises = _listening_sections_and_matching_web()
    mutator(web_test, contents, exercises)
    report = compare_listening_readback(sections, web_test, contents, exercises)
    hits = [(m.q_num, m.field) for m in report.mismatches]
    assert (expected_q, expected_field) in hits, hits


def test_listening_missing_exercises_file_records_unchecked_with_filename(tmp_path: Path):
    sections, web_test, contents, _exercises = _listening_sections_and_matching_web()
    web_dir = tmp_path / "web"
    web_dir.mkdir()
    (web_dir / "test.json").write_text(json.dumps(web_test), encoding="utf-8")
    (web_dir / "content_s1.json").write_text(json.dumps(contents[0]), encoding="utf-8")
    # Intentionally omit exercises_s1.json.

    loaded_test, loaded_contents, loaded_exercises, unchecked = load_listening_web_bundle(web_dir)
    assert any(u.filename == "exercises_s1.json" for u in unchecked)
    report = compare_listening_readback(
        sections, loaded_test, loaded_contents, loaded_exercises, initial_unchecked=unchecked
    )
    assert any(u.filename == "exercises_s1.json" for u in report.unchecked)
    # Missing file must NOT emit fake per-question "absent" mismatches.
    assert not any(m.field == "question_presence" for m in report.mismatches)


def test_listening_reuses_structural_checks():
    sections, web_test, contents, exercises = _listening_sections_and_matching_web()
    # Drop answer for q2 -> structural_checks flags no_answer.
    exercises[0]["payload"]["answers"][1]["answer"] = ""
    report = compare_listening_readback(sections, web_test, contents, exercises)
    assert any(issue.get("code") == "no_answer" and issue.get("q_num") == 2 for issue in report.structural_issues)


# ── The sample papers: every learner-visible text is compared ────────────────

TEMPLATES = BACKEND.parent / "frontend" / "public" / "templates"


def _sample_reading() -> tuple[dict, dict]:
    folder = TEMPLATES / "reading"
    plan = build_reading_test_payloads(build_parsed_reading_test_from_prose(
        (folder / "IELTS_Reading_Test_06.md").read_text(encoding="utf-8"),
        (folder / "IELTS_Reading_Test_06_Solution.md").read_text(encoding="utf-8"),
    ))
    passages = [{**copy.deepcopy(p), "id": f"p{i}"} for i, p in enumerate(plan["passage_rows"])]
    ids = {p["slug"]: p["id"] for p in passages}
    questions = [{**copy.deepcopy(q), "passage_id": ids[slug]} for slug, rows in plan["passage_questions"] for q in rows]
    return plan, {"passages": passages, "questions": questions}


def _sample_listening() -> tuple[list[dict], dict, list[dict], list[dict]]:
    folder = TEMPLATES / "listening"
    paper = (folder / "ILR_LIS_001_Question_Paper.md").read_text(encoding="utf-8")
    sections = build_section_persistence(parse_fulltest(
        paper, (folder / "ILR_LIS_001_Solution.md").read_text(encoding="utf-8"),
        json.loads((folder / "timings.json").read_text(encoding="utf-8")),
    ), paper)
    contents, exercises = [], []
    for sec in sections:
        cid = f"c{sec['section_num']}"
        # The content row may come back without its number; test.json still has it.
        contents.append({**copy.deepcopy(sec["content_row"]), "id": cid, "section_num": None})
        exercises += [{**copy.deepcopy(ex), "content_id": cid} for ex in sec["exercise_rows"]]
    test = {"sections": [{"id": f"c{s['section_num']}", "section_num": s["section_num"]} for s in sections]}
    return sections, test, contents, exercises


def _with_template(rows: list[dict], key: str) -> dict:
    return next(r["payload"]["template"] for r in rows if key in (r["payload"].get("template") or {}))


@pytest.mark.parametrize(("change", "field"), [
    (lambda w: w["passages"][1].update(body_markdown=w["passages"][1]["body_markdown"][:-40]), "body_markdown"),
    (lambda w: w["passages"][1].update(title="Other"), "title"),
    (lambda w: _with_template(w["questions"], "summary_text").update(summary_text="Other {{1}}"), "template"),
    (lambda w: w["questions"][0].update(question_type="short_answer"), "question_type"),
    (lambda w: w["questions"][0]["payload"].update(instruction="Other"), "instruction"),
])
def test_reading_sample_reports_each_changed_text_once(change, field):
    plan, web = _sample_reading()
    assert compare_reading_readback(plan, web).mismatches == []
    change(web)
    assert [m.field for m in compare_reading_readback(plan, web).mismatches] == [field]


@pytest.mark.parametrize(("change", "field"), [
    (lambda c, e: c[2].update(transcript="Other"), "transcript"),
    (lambda c, e: c[2]["metadata"]["dictation_segments"][3].update(text="Other"), "dictation_segments"),
    (lambda c, e: e[0]["payload"].update(instruction=e[0]["payload"]["instruction"] + " Now."), "instruction"),
    (lambda c, e: _with_template(e, "rows")["rows"][0].update(label="Other"), "template"),
    (lambda c, e: _with_template(e, "sentences")["sentences"][0].update(prefix="Other"), "template"),
    (lambda c, e: _with_template(e, "paragraph").update(paragraph="Other"), "template"),
    (lambda c, e: next(x for x in e if x["payload"]["questions"][0].get("options"))
        ["payload"]["questions"][0]["options"][0].update(letter="Z"), "options"),
    (lambda c, e: next(x for x in e if (x["payload"].get("metadata") or {}).get("letter_options"))
        ["payload"]["metadata"].update(letter_options=["A", "B"]), "letter_options"),
])
def test_listening_sample_reports_each_changed_text_once(change, field):
    sections, test, contents, exercises = _sample_listening()
    assert compare_listening_readback(sections, test, contents, exercises).mismatches == []
    change(contents, exercises)
    assert [m.field for m in compare_listening_readback(sections, test, contents, exercises).mismatches] == [field]


def test_a_signed_picture_address_is_not_a_difference():
    plan, web = _sample_reading()
    for rows in (plan["passage_questions"][0][1], web["questions"]):
        rows[0]["payload"]["template"] = {"image_url": f"https://x.test/{id(rows)}.png", "image_alt": "Map"}
    assert compare_reading_readback(plan, web).mismatches == []


def test_cli_refuses_a_source_folder_with_two_papers(tmp_path: Path, capsys):
    source, web = tmp_path / "src", tmp_path / "web"
    source.mkdir()
    web.mkdir()
    for name in ("a.md", "b.md"):
        (source / name).write_text(_fake_reading_markdown(), encoding="utf-8")
    assert cli.main(["--source", str(source), "--web", str(web), "--out", str(tmp_path / "out")]) == 1
    assert "more_than_one_paper_in_source" in capsys.readouterr().err


# ── Git boundary & CLI privacy ───────────────────────────────────────────────

def test_git_boundary_rejects_repo_worktree_symlink_and_missing_child(tmp_path: Path):
    repo = tmp_path / "repo"
    (repo / ".git").mkdir(parents=True)
    worktree = tmp_path / "wt"
    worktree.mkdir()
    (worktree / ".git").write_text("gitdir: ../repo/.git/worktrees/wt\n", encoding="utf-8")
    outside = tmp_path / "outside"
    outside.mkdir()
    link_into_repo = outside / "link_in"
    os.symlink(repo, link_into_repo)
    link_out_of_repo = repo / "link_out"
    os.symlink(outside, link_out_of_repo)

    assert find_git_root(outside / "new_dir") is None
    assert ensure_outside_git(outside / "new_dir", label="ra") == (outside / "new_dir").resolve(strict=False)

    for bad in (
        repo,
        repo / "nested" / "nonexistent",
        worktree / "out",
        link_into_repo / "sub",
        link_out_of_repo / "sub",
    ):
        with pytest.raises(GitBoundaryError):
            ensure_outside_git(bad, label="đường dẫn")


def test_cli_rejects_git_paths_without_creating_files(tmp_path: Path, capsys):
    repo = tmp_path / "repo"
    (repo / ".git").mkdir(parents=True)
    src = tmp_path / "src"
    web = tmp_path / "web"
    src.mkdir()
    web.mkdir()
    out_in_git = repo / "report_out"

    rc = cli.main(["--source", str(src), "--web", str(web), "--out", str(out_in_git)])
    assert rc != 0
    assert not out_in_git.exists()
    captured = capsys.readouterr()
    assert SECRET_ANSWER not in captured.out + captured.err

    # Also reject input file dir inside git.
    rc2 = cli.main(["--source", str(src), "--web", str(repo), "--out", str(tmp_path / "ok_out")])
    assert rc2 != 0
    assert not (tmp_path / "ok_out").exists()


def test_cli_never_leaks_paper_text_or_keys_on_stdout_or_stderr(tmp_path: Path, capsys):
    src = tmp_path / "src"
    web = tmp_path / "web"
    out = tmp_path / "out"
    src.mkdir()
    web.mkdir()

    (src / "fake_reading.md").write_text(_fake_reading_markdown(), encoding="utf-8")
    _plan, web_test = _reading_plan_and_matching_web()
    web_test["questions"][0]["answer"]["answer"] = "TAMPERED_SECRET_<script>alert(1)</script>"
    (web / "test.json").write_text(json.dumps(web_test), encoding="utf-8")

    rc = cli.main(["--source", str(src), "--web", str(web), "--out", str(out)])
    assert rc == 0
    captured = capsys.readouterr()
    combined = captured.out + captured.err
    assert "mismatches=1" in captured.out
    assert "fields=answer" in captured.out
    for leak in (SECRET_PROMPT, SECRET_ANSWER, SECRET_ALT, SECRET_EXPLANATION, "TAMPERED_SECRET", "<script>"):
        assert leak not in combined

    html_report = (out / "readback-report.html").read_text(encoding="utf-8")
    assert "<script>" not in html_report
    assert "&lt;script&gt;" in html_report

    # Error path (malformed JSON containing secret) must not echo raw text.
    (web / "test.json").write_text("{bad " + SECRET_ANSWER, encoding="utf-8")
    rc_err = cli.main(["--source", str(src), "--web", str(web), "--out", str(tmp_path / "out_err")])
    assert rc_err != 0
    err_cap = capsys.readouterr()
    assert SECRET_ANSWER not in err_cap.out + err_cap.err
    assert "error=invalid_json" in err_cap.err
