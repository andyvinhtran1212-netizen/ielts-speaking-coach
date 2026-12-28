"""Mục 1297 (READING-IMPORT-PARAGRAPH-LABELS-1, D-1706) — Commit 1 import tests.

Covers both real import paths (prose bundle and YAML) against fabricated tests.
No Postgres, no network, no AI calls.
"""
from __future__ import annotations

import yaml

from services import content_import_service as cis
from services import reading_prose_import as rpi


def _labelled_body(last_letter: str, *, skip: set[str] | None = None) -> str:
    skip = skip or set()
    blocks = []
    for code in range(ord("A"), ord(last_letter) + 1):
        ch = chr(code)
        if ch in skip:
            continue
        blocks.append(f"**{ch}** Body text for paragraph {ch}.")
    return "\n\n".join(blocks)


def _prose_bundle(*, body: str, groups_md: str, qa_rows: list[str], extra_passages: list[tuple[str, str, str]] | None = None, test_id: str = "SYN-READ-1297") -> tuple[str, str]:
    """Build a valid prose test + solution markdown bundle."""
    passages_md = [f"## READING PASSAGE 1\n\n### Title 1\n\n{body}\n\n{groups_md}"]
    if extra_passages:
        for idx, (title, p_body, p_groups) in enumerate(extra_passages, start=2):
            passages_md.append(f"## READING PASSAGE {idx}\n\n### {title}\n\n{p_body}\n\n{p_groups}")
    test_md = (
        "# Synthetic Reading Test 1297\n\n"
        "| Field | Value |\n|---|---|\n"
        f"| Test ID | {test_id} |\n"
        "| Target band | 6.0 |\n\n"
        + "\n\n".join(passages_md)
        + "\n"
    )
    sol_md = (
        f"# Solution — {test_id}\n\n"
        "| Q | Type | Answer | Band |\n"
        "|---|---|---|---|\n"
        + "\n".join(qa_rows)
        + "\n"
    )
    return test_md, sol_md


def _yaml_test(*, passages: list[dict]) -> str:
    numbered = [
        {"passage_order": i, **p}
        for i, p in enumerate(passages, start=1)
    ]
    fm = {
        "content_type": "reading_full_test",
        "test_id": "SYN-YAML-1297",
        "title": "Test 1297",
        "module": "academic",
        "passage_count": len(numbered),
        "total_questions": sum(len(p["questions"]) for p in numbered),
        "published": False,
        "passages": numbered,
    }
    return "---\n" + yaml.safe_dump(fm, allow_unicode=True, sort_keys=False) + "---\n"


def _mi_q(q_num: int, answer, **extra) -> dict:
    return {
        "q_num": q_num,
        "question_type": "matching_information",
        "prompt": f"Statement {q_num}.",
        "answer": answer,
        "skill_tag": "scanning",
        **extra,
    }


def test_six_paragraphs_fills_af_and_notes_range():
    body = _labelled_body("F")
    test_md, sol_md = _prose_bundle(
        body=body,
        groups_md=(
            "### Questions 1–2\n"
            "> Which paragraph contains the following information?\n\n"
            "**1** First.\n**2** Second.\n"
        ),
        qa_rows=[
            "| 1 | Matching Information | B | 6.0 |",
            "| 2 | Matching Information | F | 6.0 |",
        ],
    )
    yaml_text = _yaml_test(passages=[{
        "title": "Title 1",
        "slug": "p1-1297",
        "body_markdown": body,
        "questions": [_mi_q(1, "B"), _mi_q(2, "F")],
    }])

    for parsed in (
        rpi.build_parsed_reading_test_from_prose(test_md, sol_md),
        cis.parse_reading_test(yaml_text),
    ):
        assert cis.validate_reading_test(parsed) == []
        qs = parsed.passages[0]["questions"]
        assert [q["paragraph_labels"] for q in qs] == [list("ABCDEF"), list("ABCDEF")]
        assert parsed.warnings == [
            "Câu 1–2: phòng thi sẽ cho chọn A đến F, đọc từ thân bài."
        ]
        # Persisted payload keeps paragraph_labels.
        payloads = cis.build_reading_question_payloads(qs, "p1-id")
        assert [row["payload"]["paragraph_labels"] for row in payloads] == [
            list("ABCDEF"),
            list("ABCDEF"),
        ]


def test_nine_paragraphs_key_i_fills_ai_without_warning():
    body = _labelled_body("I")
    test_md, sol_md = _prose_bundle(
        body=body,
        groups_md=(
            "### Questions 1–1\n"
            "> Which paragraph contains the following information?\n\n"
            "**1** Nine.\n"
        ),
        qa_rows=["| 1 | Matching Information | I | 6.0 |"],
    )
    yaml_text = _yaml_test(passages=[{
        "title": "Title 1",
        "slug": "p1-1297-9",
        "body_markdown": body,
        "questions": [_mi_q(1, "I")],
    }])

    for parsed in (
        rpi.build_parsed_reading_test_from_prose(test_md, sol_md),
        cis.parse_reading_test(yaml_text),
    ):
        assert cis.validate_reading_test(parsed) == []
        assert parsed.passages[0]["questions"][0]["paragraph_labels"] == list("ABCDEFGHI")
        assert parsed.warnings == [
            "Câu 1: phòng thi sẽ cho chọn A đến I, đọc từ thân bài."
        ]


def test_missing_last_paragraph_label_referenced_by_key_aborts_and_warns():
    # Paragraphs A–E labelled, F lost its label; key references F -> do NOT fill, keep A–H + warn.
    body = _labelled_body("E") + "\n\nUnlabelled tail paragraph discussing F."
    test_md, sol_md = _prose_bundle(
        body=body,
        groups_md=(
            "### Questions 1–2\n"
            "> Which paragraph contains the following information?\n\n"
            "**1** One.\n**2** Two.\n"
        ),
        qa_rows=[
            "| 1 | Matching Information | B | 6.0 |",
            "| 2 | Matching Information | F | 6.0 |",
        ],
    )
    yaml_text = _yaml_test(passages=[{
        "title": "Title 1",
        "slug": "p1-missing-last",
        "body_markdown": body,
        "questions": [_mi_q(1, "B"), _mi_q(2, "F")],
    }])

    for parsed in (
        rpi.build_parsed_reading_test_from_prose(test_md, sol_md),
        cis.parse_reading_test(yaml_text),
    ):
        for q in parsed.passages[0]["questions"]:
            assert "paragraph_labels" not in q
        assert any("không có đoạn 'F'" in w for w in parsed.warnings)
        assert not any("đọc từ thân bài" in w for w in parsed.warnings)


def test_multi_variant_answer_with_one_outside_run_does_not_fill():
    body = _labelled_body("F")
    for q in (
        _mi_q(1, "B", alternatives=["G"]),
        _mi_q(1, {"answer": "B", "alternatives": ["G"]}),
        _mi_q(1, "B", alternatives=["B", "I"]),
    ):
        parsed = cis.parse_reading_test(_yaml_test(passages=[{
            "title": "Title 1",
            "slug": "p1-multi",
            "body_markdown": body,
            "questions": [q, _mi_q(2, "C")],
        }]))
        for row in parsed.passages[0]["questions"]:
            assert "paragraph_labels" not in row
        assert not any("đọc từ thân bài" in w for w in parsed.warnings)
        assert any(w.startswith("Câu 1:") for w in parsed.warnings)


def test_lowercase_answer_matches_and_fills():
    body = _labelled_body("F")
    test_md, sol_md = _prose_bundle(
        body=body,
        groups_md="### Questions 1–1\n> Which paragraph contains?\n\n**1** Lower.\n",
        qa_rows=["| 1 | Matching Information | b | 6.0 |"],
    )
    yaml_text = _yaml_test(passages=[{
        "title": "Title 1",
        "slug": "p1-lower",
        "body_markdown": body,
        "questions": [_mi_q(1, "b")],
    }])
    for parsed in (
        rpi.build_parsed_reading_test_from_prose(test_md, sol_md),
        cis.parse_reading_test(yaml_text),
    ):
        assert parsed.passages[0]["questions"][0]["paragraph_labels"] == list("ABCDEF")
        assert parsed.warnings == [
            "Câu 1: phòng thi sẽ cho chọn A đến F, đọc từ thân bài."
        ]


def test_unlabelled_passage_and_non_a_start_do_not_fill():
    for body in (
        "Plain unlabelled paragraph one.\n\nPlain unlabelled paragraph two.",
        "**B** Starts at B.\n\n**C** Then C.",
    ):
        parsed = cis.parse_reading_test(_yaml_test(passages=[{
            "title": "Title 1",
            "slug": "p1-unlabelled",
            "body_markdown": body,
            "questions": [_mi_q(1, "B")],
        }]))
        assert "paragraph_labels" not in parsed.passages[0]["questions"][0]
        assert not any("đọc từ thân bài" in w for w in parsed.warnings)


def test_mixed_authored_and_unauthored_in_same_passage():
    body = _labelled_body("F")
    authored_tpl = ["A", "B", "C", "D"]
    authored_opts = [{"label": ch, "text": f"Para {ch}"} for ch in "ABC"]
    parsed = cis.parse_reading_test(_yaml_test(passages=[{
        "title": "Title 1",
        "slug": "p1-mixed",
        "body_markdown": body,
        "questions": [
            _mi_q(1, "B", paragraph_labels=["A", "B", "C"]),
            _mi_q(2, "C", template={"paragraph_labels": list(authored_tpl)}),
            _mi_q(3, "A", options=authored_opts),
            _mi_q(4, "F"),
        ],
    }]))
    qs = parsed.passages[0]["questions"]
    assert qs[0]["paragraph_labels"] == ["A", "B", "C"]
    assert "paragraph_labels" not in qs[1]
    assert qs[1]["template"]["paragraph_labels"] == authored_tpl
    assert "paragraph_labels" not in qs[2]
    assert qs[2]["options"] == authored_opts
    assert qs[3]["paragraph_labels"] == list("ABCDEF")
    assert parsed.warnings == [
        "Câu 4: phòng thi sẽ cho chọn A đến F, đọc từ thân bài."
    ]


def test_empty_null_and_malformed_labels_or_answers_preserved_without_crash():
    body = _labelled_body("F")
    bad_label_cases = [
        {"paragraph_labels": []},
        {"paragraph_labels": None},
        {"paragraph_labels": "A-F"},
        {"template": {"paragraph_labels": []}},
        {"template": {"paragraph_labels": None}},
        {"options": []},
    ]
    for extra in bad_label_cases:
        parsed = cis.parse_reading_test(_yaml_test(passages=[{
            "title": "Title 1",
            "slug": "p1-bad-labels",
            "body_markdown": body,
            "questions": [_mi_q(1, "B", **extra)],
        }]))
        q = parsed.passages[0]["questions"][0]
        for k, v in extra.items():
            assert q[k] == v
        if "paragraph_labels" in extra:
            errors = cis.validate_reading_test(parsed)
            assert any("paragraph_labels" in e["message"] for e in errors)

    bad_answer_cases = [
        _mi_q(1, 5),
        _mi_q(1, ["A", 5]),
        _mi_q(1, "B", alternatives="C"),
        _mi_q(1, "B", alternatives=[5]),
        _mi_q(1, {"answer": 5}),
        _mi_q(1, {"answer": None, "alternatives": ["B"]}),
        _mi_q(1, {"answer": "B", "alternatives": []}, alternatives=[5]),
    ]
    for q in bad_answer_cases:
        parsed = cis.parse_reading_test(_yaml_test(passages=[{
            "title": "Title 1",
            "slug": "p1-bad-ans",
            "body_markdown": body,
            "questions": [q],
        }]))
        assert "paragraph_labels" not in parsed.passages[0]["questions"][0]
        assert not any("đọc từ thân bài" in w for w in parsed.warnings)


def test_point4_authored_label_warnings_and_precedence():
    body_ai = _labelled_body("I")
    # Author wrote A–I, key I -> NO warning.
    ok_parsed = cis.parse_reading_test(_yaml_test(passages=[{
        "title": "Title 1",
        "slug": "p1-ai",
        "body_markdown": body_ai,
        "questions": [_mi_q(1, "I", paragraph_labels=list("ABCDEFGHI"))],
    }]))
    assert ok_parsed.warnings == []

    # Author wrote A–C, key G -> MUST warn "phòng thi chỉ cho chọn A đến C."
    bad_parsed = cis.parse_reading_test(_yaml_test(passages=[{
        "title": "Title 1",
        "slug": "p1-ac",
        "body_markdown": body_ai,
        "questions": [_mi_q(1, "G", paragraph_labels=["A", "B", "C"])],
    }]))
    assert any("phòng thi chỉ cho chọn A đến C." in w for w in bad_parsed.warnings)

    # Precedence: template.paragraph_labels beats options; options beats default A–H.
    tpl_parsed = cis.parse_reading_test(_yaml_test(passages=[{
        "title": "Title 1",
        "slug": "p1-tpl",
        "body_markdown": body_ai,
        "questions": [_mi_q(
            1, "D",
            template={"paragraph_labels": ["A", "B", "C"]},
            options=[{"label": ch, "text": f"P {ch}"} for ch in "ABCDEF"],
        )],
    }]))
    assert any("phòng thi chỉ cho chọn A đến C." in w for w in tpl_parsed.warnings)

    opt_parsed = cis.parse_reading_test(_yaml_test(passages=[{
        "title": "Title 1",
        "slug": "p1-opt",
        "body_markdown": body_ai,
        "questions": [_mi_q(
            1, "G",
            options=[{"label": ch, "text": f"P {ch}"} for ch in "ABC"],
        )],
    }]))
    assert any("phòng thi chỉ cho chọn A đến C." in w for w in opt_parsed.warnings)


def test_two_passages_with_different_paragraph_counts_each_get_own_range():
    body_ae = _labelled_body("E")
    body_ai = _labelled_body("I")
    test_md, sol_md = _prose_bundle(
        body=body_ae,
        groups_md="### Questions 1–2\n> Which paragraph contains?\n\n**1** P1a.\n**2** P1b.\n",
        qa_rows=[
            "| 1 | Matching Information | E | 6.0 |",
            "| 2 | Matching Information | A | 6.0 |",
            "| 3 | Matching Information | I | 6.0 |",
            "| 4 | Matching Information | H | 6.0 |",
        ],
        extra_passages=[(
            "Title 2",
            body_ai,
            "### Questions 3–4\n> Which paragraph contains?\n\n**3** P2a.\n**4** P2b.\n",
        )],
    )
    yaml_text = _yaml_test(passages=[
        {
            "title": "Title 1",
            "slug": "p1-ae",
            "body_markdown": body_ae,
            "questions": [_mi_q(1, "E"), _mi_q(2, "A")],
        },
        {
            "title": "Title 2",
            "slug": "p2-ai",
            "body_markdown": body_ai,
            "questions": [_mi_q(3, "I"), _mi_q(4, "H")],
        },
    ])

    for parsed in (
        rpi.build_parsed_reading_test_from_prose(test_md, sol_md),
        cis.parse_reading_test(yaml_text),
    ):
        assert cis.validate_reading_test(parsed) == []
        assert [q["paragraph_labels"] for q in parsed.passages[0]["questions"]] == [
            list("ABCDE"), list("ABCDE"),
        ]
        assert [q["paragraph_labels"] for q in parsed.passages[1]["questions"]] == [
            list("ABCDEFGHI"), list("ABCDEFGHI"),
        ]
        assert parsed.warnings == [
            "Câu 1–2: phòng thi sẽ cho chọn A đến E, đọc từ thân bài.",
            "Câu 3–4: phòng thi sẽ cho chọn A đến I, đọc từ thân bài.",
        ]


def test_matching_headings_untouched_by_import_fill():
    body = _labelled_body("F")
    opts = [{"label": "i", "text": "Heading one"}, {"label": "ii", "text": "Heading two"}]
    parsed = cis.parse_reading_test(_yaml_test(passages=[{
        "title": "Title 1",
        "slug": "p1-mh",
        "body_markdown": body,
        "questions": [{
            "q_num": 1,
            "question_type": "matching_headings",
            "prompt": "Paragraph A",
            "answer": "i",
            "skill_tag": "main_idea",
            "options": opts,
        }],
    }]))
    assert "paragraph_labels" not in parsed.passages[0]["questions"][0]
    assert parsed.warnings == []
