"""Mục 1281 (D-1678): READING-IMPORT-SILENT-KEY-1 behavioral tests.

Covers all 6 rules across BOTH the prose-bundle and strict-YAML import paths,
plus preview-vs-commit warning parity and the 40-question sample tests.
All test passages/questions are invented fixtures.
"""

from __future__ import annotations

import asyncio
import io
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
import yaml
from fastapi import UploadFile

from routers import admin_reading
from services import content_import_service as cis
from services import mock_review_context as mrc
from services import reading_prose_import as rpi
from tests.reading_samples import l3_basic_test

_TEMPLATE_READING_DIR = (
    Path(__file__).parent.parent.parent / "frontend" / "public" / "templates" / "reading"
)


def _prose_bundle(
    *,
    body: str,
    groups_md: str,
    qa_rows: list[str],
    test_id: str = "SYN-READ-1281",
) -> tuple[str, str]:
    test_md = (
        f"# Synthetic Reading Test\n\n"
        f"| Field | Value |\n|---|---|\n"
        f"| Test ID | {test_id} |\n"
        f"| Target band | 6.0 |\n\n"
        f"## READING PASSAGE 1\n\n"
        f"### Synthetic Passage\n\n"
        f"{body}\n\n"
        f"{groups_md}\n"
    )
    sol_md = (
        f"# Solution — {test_id}\n\n"
        "| Q | Type | Answer | Band |\n"
        "|---|---|---|---|\n"
        + "\n".join(qa_rows)
        + "\n"
    )
    return test_md, sol_md


def _yaml_test(
    *,
    body: str,
    questions: list[dict],
    test_id: str = "SYN-YAML-1281",
) -> str:
    payload = {
        "content_type": "reading_full_test",
        "test_id": test_id,
        "title": "Synthetic YAML 1281",
        "module": "academic",
        "passage_count": 1,
        "total_questions": len(questions),
        "published": False,
        "passages": [
            {
                "passage_order": 1,
                "slug": f"{test_id.lower()}-p1",
                "title": "Synthetic Passage",
                "body_markdown": body,
                "questions": questions,
            }
        ],
    }
    return "---\n" + yaml.safe_dump(payload, allow_unicode=True, sort_keys=False) + "---\n"


def _labelled_body(last_letter: str = "F") -> str:
    letters = [chr(c) for c in range(ord("A"), ord(last_letter) + 1)]
    return "\n\n".join(
        f"**{ch}** Paragraph {ch} discusses a fictional topic about coastal engineering."
        for ch in letters
    )


def _upload(name: str, text: str) -> UploadFile:
    return UploadFile(filename=name, file=io.BytesIO(text.encode("utf-8")))


class _FakeQuery:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.payload = None
        self.filters: list[tuple[str, object]] = []

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def insert(self, payload):
        self.op = "insert"
        self.payload = payload
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = payload
        return self

    def delete(self):
        self.op = "delete"
        return self

    def eq(self, col, val):
        self.filters.append((col, val))
        return self

    def neq(self, *_a, **_k):
        return self

    def in_(self, *_a, **_k):
        return self

    def limit(self, *_a, **_k):
        return self

    def order(self, *_a, **_k):
        return self

    def execute(self):
        if self.op == "insert":
            rows = self.payload if isinstance(self.payload, list) else [self.payload]
            out = []
            for idx, r in enumerate(rows):
                item = dict(r)
                item.setdefault("id", f"{self.table}-{len(self.db.rows[self.table]) + idx + 1}")
                self.db.rows[self.table].append(item)
                out.append(item)
            return type("Resp", (), {"data": out})()
        if self.op == "update":
            matched = []
            for row in self.db.rows[self.table]:
                if all(row.get(c) == v for c, v in self.filters):
                    row.update(self.payload or {})
                    matched.append(dict(row))
            return type("Resp", (), {"data": matched})()
        if self.op == "delete":
            return type("Resp", (), {"data": []})()
        rows = [
            dict(r)
            for r in self.db.rows[self.table]
            if all(r.get(c) == v for c, v in self.filters)
        ]
        return type("Resp", (), {"data": rows})()


class _FakeDB:
    def __init__(self):
        self.rows: dict[str, list[dict]] = {
            "reading_tests": [],
            "reading_passages": [],
            "reading_questions": [],
            "reading_attempts": [],
        }

    def table(self, name: str):
        self.rows.setdefault(name, [])
        return _FakeQuery(self, name)


# ── Rule 1: missing trailing rows / blank band cell (prose path) ─────────────


def test_prose_missing_last_question_warns_first_with_exact_wording():
    test_md, sol_md = _prose_bundle(
        body=_labelled_body("F"),
        groups_md=(
            "### Questions 1–4\n"
            "> Which paragraph contains the following information?\n\n"
            "**1** First.\n**2** Second.\n**3** Third.\n**4** Fourth.\n"
        ),
        qa_rows=[
            "| 1 | Matching Information | Paragraph E | 6.0 |",
            "| 2 | Matching Information | A | 6.0 |",
            "| 3 | Matching Information | B | 6.0 |",
        ],
    )
    parsed = rpi.build_parsed_reading_test_from_prose(test_md, sol_md)
    assert parsed.warnings[0] == (
        "Câu 4: có trong đề nhưng không đọc được dòng đáp án "
        "(thiếu dòng hoặc thiếu ô), nên câu sẽ không vào đề."
    )
    assert any("Paragraph E" in w for w in parsed.warnings[1:])


def test_prose_missing_last_three_questions_and_blank_band_cell():
    test_md, sol_md_3 = _prose_bundle(
        body=_labelled_body("F"),
        groups_md=(
            "### Questions 1–4\n"
            "> Complete the sentences.\n\n"
            "**1** One.\n**2** Two.\n**3** Three.\n**4** Four.\n"
        ),
        qa_rows=["| 1 | Sentence Completion | wood | 6.0 |"],
    )
    parsed_3 = rpi.build_parsed_reading_test_from_prose(test_md, sol_md_3)
    assert parsed_3.warnings[0].startswith(
        "Câu 2, 3, 4: có trong đề nhưng không đọc được dòng đáp án"
    )

    _t, sol_md_blank_band = _prose_bundle(
        body=_labelled_body("F"),
        groups_md=(
            "### Questions 1–4\n"
            "> Complete the sentences.\n\n"
            "**1** One.\n**2** Two.\n**3** Three.\n**4** Four.\n"
        ),
        qa_rows=[
            "| 1 | Sentence Completion | wood | 6.0 |",
            "| 2 | Sentence Completion | stone | 6.0 |",
            "| 3 | Sentence Completion | clay | 6.0 |",
            "| 4 | Sentence Completion | glass |  |",
        ],
    )
    parsed_blank = rpi.build_parsed_reading_test_from_prose(test_md, sol_md_blank_band)
    assert parsed_blank.warnings[0] == (
        "Câu 4: có trong đề nhưng không đọc được dòng đáp án "
        "(thiếu dòng hoặc thiếu ô), nên câu sẽ không vào đề."
    )


# ── Rules 2, 3, 4: Matching Information (shared rule + BOTH paths) ──────────


def test_matching_information_warnings_on_both_prose_and_yaml():
    body_af = _labelled_body("F")
    body_ai = _labelled_body("I")

    # Prose path (A–F with bad keys + valid E./e/**E**).
    test_md, sol_md = _prose_bundle(
        body=body_af,
        groups_md=(
            "### Questions 1–7\n"
            "> Which paragraph contains the following information?\n\n"
            + "\n".join(f"**{i}** Statement {i}." for i in range(1, 8))
        ),
        qa_rows=[
            "| 1 | Matching Information | Paragraph E | 6.0 |",
            "| 2 | Matching Information | 5 | 6.0 |",
            "| 3 | Matching Information | Z | 6.0 |",
            "| 4 | Matching Information | G | 6.0 |",
            "| 5 | Matching Information | E. | 6.0 |",
            "| 6 | Matching Information | e | 6.0 |",
            "| 7 | Matching Information | **E** | 6.0 |",
        ],
    )
    prose_warns = rpi.build_parsed_reading_test_from_prose(test_md, sol_md).warnings
    assert (
        "Câu 1: đáp án 'Paragraph E' không phải một chữ cái, "
        "học viên chỉ chọn được một chữ cái nên sẽ sai hết."
    ) in prose_warns
    assert (
        "Câu 2: đáp án '5' không phải một chữ cái, "
        "học viên chỉ chọn được một chữ cái nên sẽ sai hết."
    ) in prose_warns
    assert any(w.startswith("Câu 3:") and "phòng thi chỉ cho chọn A đến H" in w for w in prose_warns)
    assert any(w.startswith("Câu 4:") and "không có đoạn 'G'" in w for w in prose_warns)
    for ok_q in (5, 6, 7):
        assert not [w for w in prose_warns if w.startswith(f"Câu {ok_q}:")]

    # YAML path (exact same cases).
    yaml_text = _yaml_test(
        body=body_af,
        questions=[
            {"q_num": 1, "question_type": "matching_information", "prompt": "S1", "answer": "Paragraph E", "skill_tag": "scanning"},
            {"q_num": 2, "question_type": "matching_information", "prompt": "S2", "answer": "5", "skill_tag": "scanning"},
            {"q_num": 3, "question_type": "matching_information", "prompt": "S3", "answer": "Z", "skill_tag": "scanning"},
            {"q_num": 4, "question_type": "matching_information", "prompt": "S4", "answer": "G", "skill_tag": "scanning"},
            {"q_num": 5, "question_type": "matching_information", "prompt": "S5", "answer": "E.", "skill_tag": "scanning"},
            {"q_num": 6, "question_type": "matching_information", "prompt": "S6", "answer": "e", "skill_tag": "scanning"},
            {"q_num": 7, "question_type": "matching_information", "prompt": "S7", "answer": "**E**", "skill_tag": "scanning"},
        ],
    )
    yaml_warns = cis.parse_reading_test(yaml_text).warnings
    assert yaml_warns == prose_warns

    # 9-paragraph passage (A–I): Mục 1297 auto-fills paragraph_labels A–I,
    # emits an import note naming the derived range, and no longer warns
    # "phòng thi chỉ cho chọn A đến H".
    p_i_prose, s_i_prose = _prose_bundle(
        body=body_ai,
        groups_md="### Questions 1–1\n> Which paragraph contains?\n\n**1** Nine.\n",
        qa_rows=["| 1 | Matching Information | I | 6.0 |"],
    )
    p_i_yaml = _yaml_test(
        body=body_ai,
        questions=[
            {"q_num": 1, "question_type": "matching_information", "prompt": "Nine.", "answer": "I", "skill_tag": "scanning"},
        ],
    )
    for parsed in (
        rpi.build_parsed_reading_test_from_prose(p_i_prose, s_i_prose),
        cis.parse_reading_test(p_i_yaml),
    ):
        assert parsed.passages[0]["questions"][0]["paragraph_labels"] == list("ABCDEFGHI")
        assert parsed.warnings == [
            "Câu 1: phòng thi sẽ cho chọn A đến I, đọc từ thân bài."
        ]
        assert not any("phòng thi chỉ cho chọn A đến H" in w for w in parsed.warnings)

    # Shared helper check: snapshot_paragraph_previews uses passage_paragraph_previews.
    previews = mrc.passage_paragraph_previews(body_af)
    assert [row["label"] for row in previews] == list("ABCDEF")
    assert mrc.snapshot_paragraph_previews(
        {"passage_id": "p1"},
        {"source_rows": [{"id": "p1", "body_markdown": body_af}]},
    ) == previews


# ── Rule 5: word-limit completion multi-variant & tight slash (BOTH paths) ──


def test_word_limit_warnings_on_both_prose_and_yaml():
    test_md, sol_md = _prose_bundle(
        body="Plain unlabelled passage text.",
        groups_md=(
            "### Questions 1–7\n"
            "> Complete the sentences below.\n\n"
            + "\n".join(f"**{i}** Blank {i} ___." for i in range(1, 8))
        ),
        qa_rows=[
            "| 1 | Sentence Completion | paper posters, posters | 6.0 |",
            "| 2 | Sentence Completion | paper posters or posters | 6.0 |",
            "| 3 | Sentence Completion | paper posters; posters | 6.0 |",
            "| 4 | Sentence Completion | thirty/30 | 6.0 |",
            "| 5 | Sentence Completion | 1,000 | 6.0 |",
            "| 6 | Sentence Completion | 30/4 | 6.0 |",
            "| 7 | Sentence Completion | 30 / thirty | 6.0 |",
        ],
    )
    prose_warns = rpi.build_parsed_reading_test_from_prose(test_md, sol_md).warnings

    yaml_text = _yaml_test(
        body="Plain unlabelled passage text.",
        questions=[
            {"q_num": 1, "question_type": "sentence_completion", "prompt": "B1", "answer": "paper posters, posters", "skill_tag": "detail"},
            {"q_num": 2, "question_type": "sentence_completion", "prompt": "B2", "answer": "paper posters or posters", "skill_tag": "detail"},
            {"q_num": 3, "question_type": "sentence_completion", "prompt": "B3", "answer": "paper posters; posters", "skill_tag": "detail"},
            {"q_num": 4, "question_type": "sentence_completion", "prompt": "B4", "answer": "thirty/30", "skill_tag": "detail"},
            {"q_num": 5, "question_type": "sentence_completion", "prompt": "B5", "answer": "1,000", "skill_tag": "detail"},
            {"q_num": 6, "question_type": "sentence_completion", "prompt": "B6", "answer": "30/4", "skill_tag": "detail"},
            {"q_num": 7, "question_type": "sentence_completion", "prompt": "B7", "answer": "30 / thirty", "skill_tag": "detail"},
        ],
    )
    yaml_warns = cis.parse_reading_test(yaml_text).warnings
    assert yaml_warns == prose_warns
    assert len(prose_warns) == 4
    for bad_q in (1, 2, 3):
        assert any(
            w.startswith(f"Câu {bad_q}:")
            and "có vẻ" in w
            and "dấu gạch chéo có khoảng trắng hai bên" in w
            for w in prose_warns
        )
    assert any(
        w.startswith("Câu 4:")
        and "viết liền" in w
        and "dấu gạch chéo có khoảng trắng hai bên" in w
        for w in prose_warns
    )
    for ok_q in (5, 6, 7):
        assert not [w for w in prose_warns if w.startswith(f"Câu {ok_q}:")]


# ── Rule 6: duplicate answers in Choose TWO/THREE groups (BOTH paths) ───────


def test_choose_two_duplicate_answers_warns_and_distinct_does_not():
    group_opts_md = (
        "**A** Option A\n**B** Option B\n**C** Option C\n**D** Option D\n"
    )
    # Prose grouped mcq_single: B and B warns; B and C does not.
    p_dup, s_dup = _prose_bundle(
        body="Plain passage.",
        groups_md=(
            "### Questions 1–2\n"
            "> Choose TWO letters.\n\n"
            "**1** Choose TWO reasons.\n"
            + group_opts_md
            + "**2** Choose TWO reasons.\n"
            + group_opts_md
        ),
        qa_rows=[
            "| 1 | Multiple Choice | B | 6.0 |",
            "| 2 | Multiple Choice | B | 6.0 |",
        ],
    )
    w_dup = rpi.build_parsed_reading_test_from_prose(p_dup, s_dup).warnings
    assert len(w_dup) == 1 and "Choose TWO" in w_dup[0] and "B" in w_dup[0]

    p_ok, s_ok = _prose_bundle(
        body="Plain passage.",
        groups_md=(
            "### Questions 1–2\n"
            "> Choose TWO letters.\n\n"
            "**1** Choose TWO reasons.\n"
            + group_opts_md
            + "**2** Choose TWO reasons.\n"
            + group_opts_md
        ),
        qa_rows=[
            "| 1 | Multiple Choice | B | 6.0 |",
            "| 2 | Multiple Choice | C | 6.0 |",
        ],
    )
    assert rpi.build_parsed_reading_test_from_prose(p_ok, s_ok).warnings == []

    # YAML: 4 consecutive Choose TWO cut into [1,2] and [3,4] — sharing 'B' across
    # two separate groups MUST NOT warn; duplicate inside [1,2] warns only for [1,2];
    # mcq_multi holding the full list is skipped per Điều 6.
    opts = [{"label": ch, "text": f"Option {ch}"} for ch in "ABCD"]
    p_two_groups, s_two_groups = _prose_bundle(
        body="Plain passage.",
        groups_md=(
            "### Questions 1–4\n"
            "> Choose TWO letters.\n\n"
            "**1** Choose TWO reasons.\n" + group_opts_md
            + "**2** Choose TWO reasons.\n" + group_opts_md
            + "**3** Choose TWO reasons.\n" + group_opts_md
            + "**4** Choose TWO reasons.\n" + group_opts_md
        ),
        qa_rows=[
            "| 1 | Multiple Choice | B | 6.0 |",
            "| 2 | Multiple Choice | C | 6.0 |",
            "| 3 | Multiple Choice | B | 6.0 |",
            "| 4 | Multiple Choice | D | 6.0 |",
        ],
    )
    assert rpi.build_parsed_reading_test_from_prose(p_two_groups, s_two_groups).warnings == []

    y_two_groups = _yaml_test(
        body="Plain passage.",
        questions=[
            {"q_num": 1, "question_type": "mcq_single", "prompt": "Choose TWO reasons.", "options": opts, "answer": "B", "skill_tag": "detail"},
            {"q_num": 2, "question_type": "mcq_single", "prompt": "Choose TWO reasons.", "options": opts, "answer": "C", "skill_tag": "detail"},
            {"q_num": 3, "question_type": "mcq_single", "prompt": "Choose TWO reasons.", "options": opts, "answer": "B", "skill_tag": "detail"},
            {"q_num": 4, "question_type": "mcq_single", "prompt": "Choose TWO reasons.", "options": opts, "answer": "D", "skill_tag": "detail"},
            {"q_num": 5, "question_type": "mcq_multi", "prompt": "Pick two.", "options": opts, "answer": ["B", "B"], "skill_tag": "detail"},
        ],
    )
    assert cis.parse_reading_test(y_two_groups).warnings == []

    y_dup = _yaml_test(
        body="Plain passage.",
        questions=[
            {"q_num": 1, "question_type": "mcq_single", "prompt": "Choose TWO reasons.", "options": opts, "answer": "B", "skill_tag": "detail"},
            {"q_num": 2, "question_type": "mcq_single", "prompt": "Choose TWO reasons.", "options": opts, "answer": "b", "skill_tag": "detail"},
            {"q_num": 3, "question_type": "mcq_single", "prompt": "Choose TWO reasons.", "options": opts, "answer": "C", "skill_tag": "detail"},
            {"q_num": 4, "question_type": "mcq_single", "prompt": "Choose TWO reasons.", "options": opts, "answer": "D", "skill_tag": "detail"},
        ],
    )
    yw = cis.parse_reading_test(y_dup).warnings
    assert len(yw) == 1
    assert "Câu 1, 2:" in yw[0] and "Choose TWO" in yw[0]


@pytest.mark.parametrize(
    ("question", "field_text"),
    [
        ({"question_type": "sentence_completion", "answer": "30", "alternatives": 30}, "alternatives:"),
        ({"question_type": "mcq_single", "prompt": "Choose TWO reasons.", "answer": "B", "options": 4}, "options:"),
    ],
)
def test_yaml_wrong_shape_still_reaches_the_validator_message(question, field_text):
    """The key check runs before validation: a scalar must not raise first."""
    parsed = cis.parse_reading_test(_yaml_test(
        body="Plain passage.",
        questions=[{"q_num": 1, "prompt": "Blank ___.", "skill_tag": "detail", **question}],
    ))
    assert any(field_text in str(err) for err in cis.validate_reading_test(parsed))


def test_multi_variant_hint_only_suggests_a_form_both_import_paths_grade():
    """The YAML path never splits "(hoặc …)", so the hint must not recommend it."""
    parsed = cis.parse_reading_test(_yaml_test(
        body="Plain passage.",
        questions=[{"q_num": 1, "question_type": "sentence_completion", "prompt": "B ___.",
                    "answer": "posters *(hoặc paper posters)*", "skill_tag": "detail"}],
    ))
    assert len(parsed.warnings) == 1
    assert "'30 / thirty'" in parsed.warnings[0]
    assert "*(hoặc …)*" not in parsed.warnings[0]


def test_matching_information_reusing_same_letter_does_not_warn():
    body_af = _labelled_body("F")
    p_reuse, s_reuse = _prose_bundle(
        body=body_af,
        groups_md=(
            "### Questions 1–2\n"
            "> Which paragraph contains the following information?\n\n"
            "**1** First.\n**2** Second.\n"
        ),
        qa_rows=[
            "| 1 | Matching Information | B | 6.0 |",
            "| 2 | Matching Information | B | 6.0 |",
        ],
    )
    assert rpi.build_parsed_reading_test_from_prose(p_reuse, s_reuse).warnings == [
        "Câu 1–2: phòng thi sẽ cho chọn A đến F, đọc từ thân bài."
    ]

    y_reuse = _yaml_test(
        body=body_af,
        questions=[
            {"q_num": 1, "question_type": "matching_information", "prompt": "First.", "answer": "B", "skill_tag": "scanning"},
            {"q_num": 2, "question_type": "matching_information", "prompt": "Second.", "answer": "B", "skill_tag": "scanning"},
        ],
    )
    assert cis.parse_reading_test(y_reuse).warnings == [
        "Câu 1–2: phòng thi sẽ cho chọn A đến F, đọc từ thân bài."
    ]


# ── Sample 40-question tests produce zero warnings ───────────────────────────


def test_sample_40_question_tests_produce_zero_warnings():
    # Real 40-question prose sample template.
    parsed_prose = rpi.build_parsed_reading_test_from_prose(
        (_TEMPLATE_READING_DIR / "IELTS_Reading_Test_06.md").read_text(encoding="utf-8"),
        (_TEMPLATE_READING_DIR / "IELTS_Reading_Test_06_Solution.md").read_text(encoding="utf-8"),
    )
    assert parsed_prose.total_questions == 40
    # Mục 1297: Q32–35 (matching_information without authored labels on A–H) emit the range note,
    # with zero answer-key warnings.
    assert parsed_prose.warnings == [
        "Câu 32–35: phòng thi sẽ cho chọn A đến H, đọc từ thân bài."
    ]

    # 40-question YAML basic sample.
    parsed_yaml = cis.parse_reading_test(l3_basic_test())
    assert parsed_yaml.warnings == []


# ── Preview vs commit parity through BOTH real FastAPI route handlers ────────


def test_preview_and_commit_return_identical_warnings_on_both_routes(monkeypatch):
    fake_db = _FakeDB()
    monkeypatch.setattr(admin_reading, "require_admin", AsyncMock(return_value={"id": "adm-1"}))
    monkeypatch.setattr(admin_reading, "supabase_admin", fake_db)
    monkeypatch.setattr(admin_reading, "_reading_test_dup_warnings", lambda _parsed: [])
    monkeypatch.setattr(admin_reading, "_l3_slug_preflight", lambda _tid, _slugs: (None, []))
    monkeypatch.setattr(admin_reading, "_count_active_reading_attempts", lambda _tid: 0)
    monkeypatch.setattr(admin_reading, "_fetch_passage_question_rows", lambda _pid: [])
    monkeypatch.setattr(admin_reading, "_replace_passage_questions", lambda *_a, **_k: None)

    # 1) Prose bundle route
    test_md, sol_md = _prose_bundle(
        body=_labelled_body("F"),
        groups_md=(
            "### Questions 1–2\n"
            "> Which paragraph contains?\n\n"
            "**1** First.\n**2** Second.\n"
        ),
        qa_rows=[
            "| 1 | Matching Information | Paragraph E | 6.0 |",
            "| 2 | Sentence Completion | paper posters, posters | 6.0 |",
        ],
        test_id="SYN-BUNDLE-PARITY",
    )
    bundle_preview = asyncio.run(
        admin_reading.import_reading_test_bundle(
            test_file=_upload("t.md", test_md),
            solution_file=_upload("s.md", sol_md),
            dry_run=True,
            published=False,
            mini=True,
            audience="exam_only",
            authorization="Bearer t",
        )
    )
    bundle_commit = asyncio.run(
        admin_reading.import_reading_test_bundle(
            test_file=_upload("t.md", test_md),
            solution_file=_upload("s.md", sol_md),
            dry_run=False,
            published=False,
            mini=True,
            audience="exam_only",
            authorization="Bearer t",
        )
    )
    assert bundle_preview["validation_errors"] == []
    assert bundle_commit["validation_errors"] == []
    assert len(bundle_preview["warnings"]) == 2
    assert bundle_commit["warnings"] == bundle_preview["warnings"]

    # 2) Strict YAML route
    yaml_md = _yaml_test(
        body=_labelled_body("F"),
        questions=[
            {"q_num": 1, "question_type": "matching_information", "prompt": "First.", "answer": "Paragraph E", "skill_tag": "scanning"},
            {"q_num": 2, "question_type": "sentence_completion", "prompt": "Second.", "answer": "thirty/30", "skill_tag": "detail"},
        ],
        test_id="SYN-YAML-PARITY",
    )
    yaml_preview = asyncio.run(
        admin_reading.import_reading_content(
            file=_upload("y.md", yaml_md),
            dry_run=True,
            audience="exam_only",
            authorization="Bearer t",
        )
    )
    yaml_commit = asyncio.run(
        admin_reading.import_reading_content(
            file=_upload("y.md", yaml_md),
            dry_run=False,
            audience="exam_only",
            authorization="Bearer t",
        )
    )
    assert yaml_preview["validation_errors"] == []
    assert yaml_commit["validation_errors"] == []
    assert len(yaml_preview["warnings"]) == 2
    assert yaml_commit["warnings"] == yaml_preview["warnings"]
