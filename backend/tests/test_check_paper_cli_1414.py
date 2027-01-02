"""Tests for backend/scripts/check_paper.py and report/safety helpers (1414 · D-1878).

All synthetic fixtures are explicitly invented for testing.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import wave
from pathlib import Path
from typing import Any

import pytest
from PIL import Image

from services.paper_check.safety import OutputPathError, assert_outside_git_repo
from services.paper_check.writing_speaking import check_speaking_topic, check_writing_paper

BACKEND_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = BACKEND_DIR.parent
SCRIPT_PATH = BACKEND_DIR / "scripts" / "check_paper.py"
READING_TEMPLATE_DIR = REPO_ROOT / "frontend" / "public" / "templates" / "reading"
LISTENING_TEMPLATE_DIR = REPO_ROOT / "frontend" / "public" / "templates" / "listening"


def _run_cli(paper_dir: Path, out_dir: Path) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    env.setdefault("SUPABASE_URL", "http://127.0.0.1:54321")
    env.setdefault("SUPABASE_KEY", "dummy")
    env.setdefault("SUPABASE_ANON_KEY", "dummy")
    env.setdefault("SUPABASE_SERVICE_KEY", "dummy")
    env.setdefault("SUPABASE_SERVICE_ROLE_KEY", "dummy")
    env.setdefault("OPENAI_API_KEY", "dummy")
    return subprocess.run(
        [sys.executable, str(SCRIPT_PATH), str(paper_dir), "--out", str(out_dir)],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )


def _make_png(path: Path) -> None:
    img = Image.new("RGB", (16, 16), color=(20, 80, 160))
    img.save(path, format="PNG")


def _make_wav(path: Path, seconds: float = 2.0, sample_rate: int = 8000) -> None:
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(b"\x00\x00" * int(seconds * sample_rate))


def _write_synthetic_reading(folder: Path, sentinel: str) -> None:
    (folder / "reading_fake.md").write_text(
        f"""---
content_type: reading_full_test
title: "Fake Reading {sentinel}"
test_id: "FAKE-R-1414"
time_limit_minutes: 60
passages:
  - passage_order: 1
    title: "Fake Passage"
    body_markdown: |
      The harbour lantern shone across the quiet bay every winter night.
    questions:
      - q_num: 1
        question_type: sentence_completion
        instruction: "Write NO MORE THAN TWO WORDS."
        prompt: "The harbour lantern shone across the quiet ___."
        answer: "{sentinel}"
        alternatives: []
        solution:
          why_correct: "The passage mentions bay."
---
""",
        encoding="utf-8",
    )


def _write_synthetic_listening_drill(folder: Path, sentinel: str) -> None:
    drill: dict[str, Any] = {
        "test_id": "FAKE-LIS-DRILL-1414",
        "title": f"Fake Drill {sentinel}",
        "sections": [
            {
                "section_number": 1,
                "audio_script": [
                    {"text": f"The speaker mentions the {sentinel} near the station."}
                ],
                "question_blocks": [
                    {
                        "block_id": "S1_B1",
                        "question_range": "1-1",
                        "render": "sentence",
                        "rubric": "Write ONE WORD ONLY.",
                        "items": [
                            {
                                "qnum": "1",
                                "text": "Near the station there is a ___.",
                            }
                        ],
                        "answers": [
                            {
                                "qnum": "1",
                                "answer": sentinel,
                            }
                        ],
                    }
                ],
            }
        ],
    }
    (folder / "listening_drill_fake.json").write_text(
        json.dumps(drill, ensure_ascii=False),
        encoding="utf-8",
    )


def test_four_skills_plus_unknown_file_and_html_order(tmp_path: Path) -> None:
    paper_dir = tmp_path / "paper_bundle"
    out_dir = tmp_path / "reports_out"
    paper_dir.mkdir()

    # Fake assets for all 4 skills + 1 unknown file.
    _write_synthetic_reading(paper_dir, "bay")
    _write_synthetic_listening_drill(paper_dir, "bridge")

    _make_png(paper_dir / "chart_fake.png")
    (paper_dir / "writing_fake.json").write_text(
        json.dumps({
            "content_type": "writing_task",
            "id": "FAKE-W-1",
            "task_type": "task1_academic",
            "min_words": 150,
            "image": "chart_fake.png",
            "prompt": "Summarise the fake chart.",
        }),
        encoding="utf-8",
    )
    (paper_dir / "speaking_fake.json").write_text(
        json.dumps({
            "content_type": "speaking_topic",
            "id": "FAKE-S-1",
            "part1": ["Do you like parks?"],
            "part2": {
                "prompt": "Describe a park you visited.",
                "cue_card_bullets": ["where it is", "who you went with"],
            },
            "part3": ["Why are green spaces useful in cities?"],
        }),
        encoding="utf-8",
    )
    unknown_name = "la-file-khong-ro-dinh-dang.txt"
    (paper_dir / unknown_name).write_text("random note", encoding="utf-8")

    proc = _run_cli(paper_dir, out_dir)
    assert proc.returncode == 0, proc.stderr

    json_path = out_dir / "bao-cao.json"
    html_path = out_dir / "bao-cao.html"
    assert json_path.is_file()
    assert html_path.is_file()

    payload = json.loads(json_path.read_text(encoding="utf-8"))
    assert unknown_name in payload["unknown_files"]
    assert any(row["location"] == unknown_name for row in payload["không kiểm được"])
    assert {r["skill"] for r in payload["reports"]} == {"reading", "listening", "writing", "speaking"}

    html_text = html_path.read_text(encoding="utf-8")
    assert unknown_name in html_text
    assert "Luật chấm đang áp dụng" in html_text
    # Section ordering: không kiểm được -> phải sửa -> nên sửa -> tuỳ anh -> số liệu.
    idx_unk = html_text.index("<h2>Không kiểm được")
    idx_must = html_text.index("<h2>Phải sửa")
    idx_should = html_text.index("<h2>Nên sửa")
    idx_opt = html_text.index("<h2>Tuỳ anh")
    idx_stats = html_text.index("<h2>Số liệu tổng hợp")
    assert idx_unk < idx_must < idx_should < idx_opt < idx_stats
    # Self-contained: zero network references.
    assert "http://" not in html_text
    assert "https://" not in html_text


def test_git_boundary_refusals(tmp_path: Path) -> None:
    paper_dir = tmp_path / "papers"
    paper_dir.mkdir()
    _write_synthetic_reading(paper_dir, "bay")

    fake_repo = tmp_path / "fake_git_repo"
    fake_repo.mkdir()
    (fake_repo / ".git").mkdir()

    # 1. Existing directory inside git repo.
    inside_dir = fake_repo / "out_existing"
    inside_dir.mkdir()

    # 2. Symlink outside git pointing into git repo.
    symlink_out = tmp_path / "link_to_git"
    symlink_out.symlink_to(inside_dir)

    # 3. Non-existent nested directory inside git repo.
    missing_inside = fake_repo / "does" / "not" / "exist"

    for bad_out in (inside_dir, symlink_out, missing_inside):
        proc = _run_cli(paper_dir, bad_out)
        assert proc.returncode != 0
        assert not (inside_dir / "bao-cao.json").exists()
        assert not (inside_dir / "bao-cao.html").exists()
        assert not missing_inside.exists()
        with pytest.raises(OutputPathError):
            assert_outside_git_repo(bad_out)


def test_html_escapes_script_and_quotes(tmp_path: Path) -> None:
    paper_dir = tmp_path / "xss_paper"
    out_dir = tmp_path / "xss_out"
    paper_dir.mkdir()

    payload_text = '<script>alert("xss")</script> \'quotes\''
    escaped_yaml = json.dumps(payload_text, ensure_ascii=False)
    (paper_dir / "reading_xss.md").write_text(
        f"""---
content_type: reading_full_test
title: "Fake XSS"
test_id: "FAKE-XSS-1"
passages:
  - passage_order: 1
    body_markdown: "Simple passage text."
    questions:
      - q_num: 1
        question_type: short_answer
        instruction: "Write ONE WORD ONLY."
        prompt: "What is it?"
        answer: {escaped_yaml}
        alternatives: []
---
""",
        encoding="utf-8",
    )

    proc = _run_cli(paper_dir, out_dir)
    assert proc.returncode == 0, proc.stderr

    html_text = (out_dir / "bao-cao.html").read_text(encoding="utf-8")
    assert "<script>" not in html_text
    assert "&lt;script&gt;" in html_text
    assert "&quot;" in html_text or "&#x27;" in html_text


def test_stdout_stderr_do_not_leak_paper_text(tmp_path: Path) -> None:
    sentinel_answer = "SECRETKEY_ZXQ_991827"
    sentinel_title = "SECRETTITLE_PLM_448219"
    sentinel_unknown = "SECRETFILE_VBN_773105.bin"

    # Happy path with findings + unknown file.
    happy_dir = tmp_path / "happy_leak"
    happy_out = tmp_path / "happy_out"
    happy_dir.mkdir()
    _write_synthetic_reading(happy_dir, sentinel_answer)
    (happy_dir / sentinel_unknown).write_text(sentinel_title, encoding="utf-8")

    proc_ok = _run_cli(happy_dir, happy_out)
    assert proc_ok.returncode == 0
    combined_ok = proc_ok.stdout + proc_ok.stderr
    assert sentinel_answer not in combined_ok
    assert sentinel_title not in combined_ok
    assert sentinel_unknown not in combined_ok

    # Error path: broken JSON containing sentinel + inside-git refusal containing sentinel.
    err_dir = tmp_path / "err_leak"
    err_out = tmp_path / "err_out"
    err_dir.mkdir()
    (err_dir / "broken.json").write_text(f'{{"bad": "{sentinel_answer}"', encoding="utf-8")
    proc_bad_json = _run_cli(err_dir, err_out)
    combined_bad_json = proc_bad_json.stdout + proc_bad_json.stderr
    assert sentinel_answer not in combined_bad_json

    fake_repo = tmp_path / "repo_leak"
    fake_repo.mkdir()
    (fake_repo / ".git").mkdir()
    proc_refused = _run_cli(happy_dir, fake_repo / sentinel_title)
    assert proc_refused.returncode != 0
    combined_refused = proc_refused.stdout + proc_refused.stderr
    assert sentinel_title not in combined_refused
    assert sentinel_answer not in combined_refused


def test_writing_and_speaking_validation_rules(tmp_path: Path) -> None:
    # Writing: missing prompt (W1), corrupt Task 1 image (W2), wrong min_words (W3).
    bad_img = tmp_path / "corrupt.png"
    bad_img.write_text("not an image", encoding="utf-8")
    w_rep, _ = check_writing_paper(
        {"task_type": "task1_academic", "min_words": 250, "image": "corrupt.png", "prompt": ""},
        paper_dir=tmp_path,
    )
    w_rules = {f.rule for f in w_rep.findings}
    assert {"W1", "W2", "W3"} <= w_rules

    # Valid Task 2.
    w_ok, _ = check_writing_paper(
        {"task_type": "task2", "min_words": 250, "prompt": "Discuss both views."},
        paper_dir=tmp_path,
    )
    assert w_ok.count_by_severity()["phải sửa"] == 0

    # Speaking: empty topic (S1), Part 2 without bullets (S2), duplicate questions (S3).
    s_empty = check_speaking_topic({"content_type": "speaking_topic", "questions": []})
    assert any(f.rule == "S1" for f in s_empty.findings)

    s_bad = check_speaking_topic({
        "part1": ["Do you like music?", "do you like music!"],
        "part2": {"prompt": "Describe a song."},
    })
    s_rules = {f.rule for f in s_bad.findings}
    assert {"S2", "S3"} <= s_rules


def test_audio_duration_measurement_detects_l8(tmp_path: Path) -> None:
    # Real short WAV file (1.0s) paired with a full-test pack whose window ends at 980s.
    paper_dir = tmp_path / "short_audio_pack"
    out_dir = tmp_path / "short_audio_out"
    paper_dir.mkdir()
    for name in ("ILR_LIS_001_Question_Paper.md", "ILR_LIS_001_Solution.md", "timings.json"):
        (paper_dir / name).write_text(
            (LISTENING_TEMPLATE_DIR / name).read_text(encoding="utf-8"),
            encoding="utf-8",
        )
    _make_wav(paper_dir / "full_test.wav", seconds=1.0)

    proc = _run_cli(paper_dir, out_dir)
    assert proc.returncode == 0, proc.stderr
    payload = json.loads((out_dir / "bao-cao.json").read_text(encoding="utf-8"))
    assert any(row["rule"] == "L8" for row in payload["phải sửa"])


def test_real_reading_and_listening_template_dirs_zero_must_fix(tmp_path: Path) -> None:
    for label, template_dir in (
        ("reading", READING_TEMPLATE_DIR),
        ("listening", LISTENING_TEMPLATE_DIR),
    ):
        out_dir = tmp_path / f"tpl_{label}_out"
        proc = _run_cli(template_dir, out_dir)
        assert proc.returncode == 0, f"{label}: {proc.stderr}"
        payload = json.loads((out_dir / "bao-cao.json").read_text(encoding="utf-8"))
        assert (out_dir / "bao-cao.html").is_file()
        assert payload["summary"]["counts"]["phải sửa"] == 0, payload["phải sửa"]
        assert payload["summary"]["unknown_file_count"] == 0, payload["unknown_files"]


def _report(paper: Path, out: Path) -> dict[str, Any]:
    proc = _run_cli(paper, out)
    assert (proc.returncode, proc.stderr) == (0, "")
    return json.loads((out / "bao-cao.json").read_text(encoding="utf-8"))


def test_subfolders_are_named_instead_of_skipped(tmp_path: Path) -> None:
    paper = tmp_path / "paper"
    (paper / "Listening").mkdir(parents=True)
    (paper / "Listening" / "bai.md").write_text("x", encoding="utf-8")
    assert _report(paper, tmp_path / "out")["unknown_files"] == ["Listening/"]


def test_reading_drill_is_read_and_a_paper_without_questions_is_not_clean(tmp_path: Path) -> None:
    drill = tmp_path / "drill"
    drill.mkdir()
    (drill / "D.md").write_text("""# ILR-RDG-DRL-SENT-L2-T9 — Fake

| Field | Value |
| --- | --- |
| Test ID | ILR-RDG-DRL-SENT-L2-T9 |
| Dạng | Sentence Completion |

## Passage — Fake

**A.** The old lamp stood near the door.

## Questions 1–1

*Complete the sentence below. Choose ONE WORD ONLY.*

1. The old ____ stood near the door.
""", encoding="utf-8")
    (drill / "D_Solution.md").write_text("""# Đáp án

## Bảng đáp án nhanh
| Q | Type | Answer | Band | Skill |
| --- | --- | --- | --- | --- |
| 1 | Sentence Completion | table | 6.0 | SCAN |
""", encoding="utf-8")
    report = _report(drill, tmp_path / "out1")
    assert report["reports"][0]["stats"]["question_count"] == 1
    assert [row["rule"] for row in report["nên sửa"]] == ["R2"]

    empty = tmp_path / "empty"
    empty.mkdir()
    (empty / "P.md").write_text("# Reading\n\nNo question here.\n", encoding="utf-8")
    (empty / "P_Solution.md").write_text("# Đáp án\n", encoding="utf-8")
    assert "PARSE_ERROR" in [row["rule"] for row in _report(empty, tmp_path / "out2")["không kiểm được"]]


def test_a_yaml_date_does_not_lose_the_whole_report(tmp_path: Path) -> None:
    paper = tmp_path / "paper"
    paper.mkdir()
    (paper / "w.yaml").write_text(
        "content_type: writing_task\ntask_type: task2\nprompt: abc\nmin_words: 2026-01-01\n", encoding="utf-8")
    assert [row["rule"] for row in _report(paper, tmp_path / "out")["phải sửa"]] == ["W3"]


def test_cli_replaces_preexisting_symlinks_into_git_without_writing_through(tmp_path: Path) -> None:
    repo = tmp_path / "fake_repo"
    (repo / ".git").mkdir(parents=True)
    target_json = repo / "existing.json"
    target_html = repo / "existing.html"
    target_json.write_text("ORIGINAL_JSON", encoding="utf-8")
    target_html.write_text("ORIGINAL_HTML", encoding="utf-8")
    before_names = sorted(p.name for p in repo.iterdir())

    paper = tmp_path / "paper"
    paper.mkdir()
    _write_synthetic_reading(paper, "lantern")

    out_dir = tmp_path / "safe_out"
    out_dir.mkdir()
    json_link = out_dir / "bao-cao.json"
    html_link = out_dir / "bao-cao.html"
    json_link.symlink_to(target_json)
    html_link.symlink_to(target_html)

    proc = _run_cli(paper, out_dir)
    assert proc.returncode == 0, proc.stderr
    assert sorted(p.name for p in repo.iterdir()) == before_names
    assert target_json.read_text(encoding="utf-8") == "ORIGINAL_JSON"
    assert target_html.read_text(encoding="utf-8") == "ORIGINAL_HTML"
    assert json_link.is_file() and not json_link.is_symlink()
    assert html_link.is_file() and not html_link.is_symlink()
    assert "reports" in json.loads(json_link.read_text(encoding="utf-8"))


def test_cli_recognizes_real_listening_drill_fixture(tmp_path: Path) -> None:
    fixture = Path(__file__).resolve().parent / "fixtures" / "drills" / "ILR-LIS-DRL-NOTE-L2-T1.json"
    paper = tmp_path / "drill_bundle"
    paper.mkdir()
    (paper / fixture.name).write_text(fixture.read_text(encoding="utf-8"), encoding="utf-8")

    payload = _report(paper, tmp_path / "out")
    assert payload["unknown_files"] == []
    assert len(payload["reports"]) == 1
    assert payload["reports"][0]["skill"] == "listening"
    assert payload["reports"][0]["stats"]["question_count"] == 10


def test_cli_reports_parse_error_for_parser_errors_and_zero_question_passage(tmp_path: Path) -> None:
    sentinel = "SECRET_PARSE_ERR_TOKEN_771"
    paper = tmp_path / "bad_bundle"
    paper.mkdir()

    # 1. Listening drill with unsupported render -> parse_drill().errors non-empty.
    (paper / "bad_drill.json").write_text(
        json.dumps({
            "test_id": "FAKE-BAD-DRILL",
            "sections": [{
                "section_number": 1,
                "question_blocks": [{"block_id": "B1", "render": "no_such_render", "text": sentinel}],
            }],
        }),
        encoding="utf-8",
    )
    # 2. Listening full test pair with empty/invalid timings -> parse_fulltest().errors non-empty.
    (paper / "L_Question_Paper.md").write_text(
        f"# IELTS Listening Test\n\nListen to the instructions. {sentinel}\n",
        encoding="utf-8",
    )
    (paper / "L_Solution.md").write_text("# Solution\n", encoding="utf-8")
    (paper / "timings.json").write_text("{}", encoding="utf-8")
    # 3. Standalone reading_passage_l1 with 0 questions -> PARSE_ERROR.
    (paper / "empty_passage.md").write_text(
        f"""---
content_type: reading_passage_l1
slug: empty-passage-1414
title: Empty Passage
body_markdown: "**A.** Only text {sentinel}."
questions: []
---
""",
        encoding="utf-8",
    )

    out_dir = tmp_path / "out"
    proc = _run_cli(paper, out_dir)
    assert proc.returncode == 0, proc.stderr
    assert sentinel not in proc.stdout + proc.stderr
    payload = json.loads((out_dir / "bao-cao.json").read_text(encoding="utf-8"))
    parse_err_locs = {u["location"] for u in payload["không kiểm được"] if u["rule"] == "PARSE_ERROR"}
    assert {"bad_drill.json", "L_Question_Paper.md", "empty_passage.md"} <= parse_err_locs


def test_writing_task1_academic_vs_general_and_ambiguous(tmp_path: Path) -> None:
    # General Task 1 without image -> 0 W2 findings and 0 W2 unchecked.
    gen_ok, _ = check_writing_paper(
        {"task_type": "task1_general", "min_words": 150, "prompt": "Write a letter to your landlord."},
        paper_dir=tmp_path,
    )
    assert [f for f in gen_ok.findings if f.rule == "W2"] == []
    assert [u for u in gen_ok.unchecked if u.rule == "W2"] == []

    # General Task 1 WITH broken declared image -> still flagged W2.
    bad_img = tmp_path / "broken_gen.png"
    bad_img.write_text("not a png", encoding="utf-8")
    gen_bad, _ = check_writing_paper(
        {"task_type": "task1_general", "min_words": 150, "image": "broken_gen.png", "prompt": "Write a letter."},
        paper_dir=tmp_path,
    )
    assert any(f.rule == "W2" and f.severity == "phải sửa" for f in gen_bad.findings)

    # Ambiguous task1 / task_1 without image -> unchecked W2, never must-fix.
    for ambiguous in ("task1", "task_1"):
        amb, _ = check_writing_paper(
            {"task_type": ambiguous, "min_words": 150, "prompt": "Describe the situation."},
            paper_dir=tmp_path,
        )
        assert [f for f in amb.findings if f.rule == "W2"] == []
        assert any(u.rule == "W2" for u in amb.unchecked)

    # Academic Task 1 without image -> must-fix W2.
    acad, _ = check_writing_paper(
        {"task_type": "task1_academic", "min_words": 150, "prompt": "Summarise the chart."},
        paper_dir=tmp_path,
    )
    assert any(f.rule == "W2" and f.severity == "phải sửa" for f in acad.findings)


def test_speaking_part2_validates_cue_card_bullets_per_entry() -> None:
    from services.paper_check.writing_speaking import check_speaking_topic

    rep = check_speaking_topic(
        {
            "id": "FAKE-SPK-MULTI-P2",
            "part2": [
                {"prompt": "Describe a book you enjoyed.", "cue_card_bullets": ["What it was", "Why you liked it"]},
                {"prompt": "Describe a film you watched."},
            ],
        },
        location="speaking.json",
    )
    s2 = [f for f in rep.findings if f.rule == "S2"]
    assert len(s2) == 1
    assert s2[0].q_num == 2
    assert s2[0].location == "speaking.json #2"
    assert s2[0].severity == "phải sửa"

    # Single Part 2 entry with top-level bullets remains accepted.
    rep_single = check_speaking_topic(
        {
            "id": "FAKE-SPK-SINGLE-P2",
            "part2": {"prompt": "Describe a city you visited."},
            "cue_card_bullets": ["Where it is", "What you saw"],
        },
        location="speaking_single.json",
    )
    assert [f for f in rep_single.findings if f.rule == "S2"] == []

    # Top-level bullets must NOT mask missing bullets when multiple Part 2 entries exist.
    rep_multi_top = check_speaking_topic(
        {
            "id": "FAKE-SPK-MULTI-TOP",
            "cue_card_bullets": ["Shared top bullet"],
            "part2": [
                {"prompt": "Card one", "cue_card_bullets": ["Specific bullet"]},
                {"prompt": "Card two"},
            ],
        },
        location="speaking_multi_top.json",
    )
    assert [f.q_num for f in rep_multi_top.findings if f.rule == "S2"] == [2]


def test_cli_pairs_listening_drill_with_solution_md_and_stem_solution(tmp_path: Path) -> None:
    from services.listening_drill_import import parse_drill

    def _drill_dict(answer: str) -> dict[str, Any]:
        return {
            "test_id": "FAKE-LIS-DRILL-SOL",
            "title": "Fake Drill With Solution",
            "sections": [
                {
                    "section_number": 1,
                    "audio_script": [{"text": "The speaker mentions the bridge near the station."}],
                    "question_blocks": [
                        {
                            "block_id": "S1_B1",
                            "question_range": "1-1",
                            "render": "sentence",
                            "rubric": "Write ONE WORD ONLY.",
                            "lines": [{"qnum": "1", "text": "Near the station there is a ___."}],
                            "answers": [{"qnum": "1", "answer": answer}],
                        }
                    ],
                }
            ],
        }

    # Case 1: Source JSON ("bridge") + plain Solution.md ("tunnel") -> PARSE_ERROR, unknown_files == [].
    mismatch_dir = tmp_path / "drill_mismatch"
    mismatch_dir.mkdir()
    src_bad = _drill_dict("bridge")
    sol_bad = "### Q1\n**Answer:** tunnel\n"
    assert not parse_drill(src_bad, None, "### Q1\n**Answer:** bridge\n").errors
    errs_bad = parse_drill(src_bad, None, sol_bad).errors
    assert any("Solution.md" in e for e in errs_bad), f"expected Solution.md mismatch error, got {errs_bad}"
    (mismatch_dir / "drill.json").write_text(json.dumps(src_bad), encoding="utf-8")
    (mismatch_dir / "Solution.md").write_text(sol_bad, encoding="utf-8")

    payload_bad = _report(mismatch_dir, tmp_path / "out_bad")
    assert payload_bad["unknown_files"] == []
    assert any(u["rule"] == "PARSE_ERROR" and u["location"] == "drill.json" for u in payload_bad["không kiểm được"])

    # Case 2: <stem>_Source.json ("bridge") + <stem>_Solution.md ("bridge") -> 0 findings, 0 PARSE_ERROR.
    match_dir = tmp_path / "drill_match"
    match_dir.mkdir()
    (match_dir / "SampleDrill_Source.json").write_text(json.dumps(_drill_dict("bridge")), encoding="utf-8")
    (match_dir / "SampleDrill_Solution.md").write_text("### Q1\n**Answer:** bridge\n", encoding="utf-8")

    payload_ok = _report(match_dir, tmp_path / "out_ok")
    assert payload_ok["unknown_files"] == []
    assert payload_ok["phải sửa"] == []
    assert payload_ok["nên sửa"] == []
    assert payload_ok["tuỳ anh"] == []
    assert not [u for u in payload_ok["không kiểm được"] if u["rule"] == "PARSE_ERROR"]
