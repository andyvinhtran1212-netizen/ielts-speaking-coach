"""
tests/test_pdf_generator.py — Sprint 16.1 PDF content-parity refactor.

Covers:
  - extract_weak_words_from_payload (Python port) vs the real captured fixture,
    JSON-string input, legacy pre-15.1 payloads, and null/empty (Pattern #29).
  - PHONEME_REF key parity between the Python port and the JS source of truth
    (frontend/js/pronunciation-drilldown.js) — Pattern #34 integration sentinel.
  - The three new PDF section builders (pills / phoneme / grammar) on synthetic
    practice/test/legacy inputs.
  - A full _render_pdf smoke producing valid %PDF bytes for practice, test, and
    legacy sessions (DB-free — exercises the render path, not Supabase).
"""

import asyncio
import json
import os
import re
from pathlib import Path

import pytest

from services.phoneme_ref import (
    PHONEME_REF,
    extract_weak_words_from_payload,
    tier,
)
from services.pdf_generator import (
    _build_grammar_section,
    _build_phoneme_section,
    _build_pronunciation_pills,
    _render_pdf,
)

_REPO_ROOT = Path(__file__).resolve().parents[2]
_FIXTURE = json.loads(
    (Path(__file__).resolve().parent / "fixtures" / "azure_phoneme_sample.json").read_text()
)
_RAW = _FIXTURE["raw_payload"]  # {RecognitionStatus, NBest:[{Words:[{Phonemes:[...]}]}]}


# ── extract_weak_words_from_payload — mirror of JS extractWeakWordsFromPayload ──

def test_extract_post15_1_word_grouped_shape():
    out = extract_weak_words_from_payload(_RAW)
    assert out["legacy"] is False
    assert len(out["weak_words"]) > 0
    w = out["weak_words"][0]
    assert "word" in w and "word_index" in w and isinstance(w["phonemes"], list)
    p = w["phonemes"][0]
    assert isinstance(p["symbol"], str) and isinstance(p["score"], (int, float))


def test_extract_accepts_json_string():
    out = extract_weak_words_from_payload(json.dumps(_RAW))
    assert out["legacy"] is False and len(out["weak_words"]) > 0


def test_extract_legacy_word_granularity():
    stripped = json.loads(json.dumps(_RAW))
    for w in stripped["NBest"][0]["Words"]:
        w.pop("Phonemes", None)
    out = extract_weak_words_from_payload(stripped)
    assert out["legacy"] is True
    assert out["weak_words"] == []


@pytest.mark.parametrize("bad", [None, "", "not json", {}, {"NBest": []}])
def test_extract_empty_or_malformed_not_legacy(bad):
    assert extract_weak_words_from_payload(bad) == {"weak_words": [], "legacy": False}


def test_tier_thresholds():
    assert tier(None) == "mid"
    assert tier(40) == "low"
    assert tier(70) == "mid"
    assert tier(85) == "high"


# ── PHONEME_REF parity sentinel (Pattern #34) — Python port vs JS source ───────

def test_phoneme_ref_keys_match_js_source():
    js = (_REPO_ROOT / "frontend" / "js" / "pronunciation-drilldown.js").read_text()
    block = js[js.index("var PHONEME_REF = {"): js.index("function _esc")]
    js_keys = set(re.findall(r"([a-z]{1,3}):\s*\{\s*ipa:", block))
    assert js_keys, "could not parse PHONEME_REF keys from the JS source"
    assert set(PHONEME_REF.keys()) == js_keys, (
        "Python PHONEME_REF drifted from frontend/js/pronunciation-drilldown.js — "
        f"only in JS: {js_keys - set(PHONEME_REF)} ; only in Py: {set(PHONEME_REF) - js_keys}"
    )


# ── Section builders ───────────────────────────────────────────────────────────

def test_pills_completed_renders():
    r = {
        "pronunciation_status": "completed", "pronunciation_score": 67.2,
        "pronunciation_fluency": 54.0, "pronunciation_accuracy": 84.0,
        "pronunciation_completeness": 91.0,
    }
    assert len(_build_pronunciation_pills(r)) > 0


@pytest.mark.parametrize("r", [
    None,
    {"pronunciation_status": "failed"},
    {"pronunciation_status": "completed", "pronunciation_score": None},
])
def test_pills_absent_renders_nothing(r):
    assert _build_pronunciation_pills(r) == []


def test_phoneme_section_weak_words():
    assert len(_build_phoneme_section({"pronunciation_payload": _RAW})) > 0


def test_phoneme_section_legacy_placeholder():
    stripped = json.loads(json.dumps(_RAW))
    for w in stripped["NBest"][0]["Words"]:
        w.pop("Phonemes", None)
    out = _build_phoneme_section({"pronunciation_payload": stripped})
    assert len(out) > 0  # title + placeholder


def test_phoneme_section_no_payload():
    assert _build_phoneme_section({}) == []


def test_grammar_section_renders_and_groups():
    fb = {"grammar_check": {
        "errors": [
            {"category": "tense", "original_text": "I go", "suggestion": "I went",
             "explanation_vn": "Dùng quá khứ."},
            {"category": "article", "original_text": "a apple", "suggestion": "an apple"},
        ],
        "total_count": 5, "displayed_count": 2,
    }}
    out = _build_grammar_section(fb)
    assert len(out) > 0


@pytest.mark.parametrize("fb", [None, {}, {"grammar_check": {"errors": []}}])
def test_grammar_section_empty(fb):
    assert _build_grammar_section(fb) == []


# ── Full render smoke — valid PDF bytes for practice / test / legacy ───────────

def _legacy_payload():
    stripped = json.loads(json.dumps(_RAW))
    for w in stripped["NBest"][0]["Words"]:
        w.pop("Phonemes", None)
    return stripped


_PRACTICE_FB = {
    "strengths": ["Clear ideas"],
    "grammar_issues": ["tense slip"],          # ← marks practice mode
    "vocabulary_issues": ["repetition"],
    "pronunciation_issues": ["word stress"],
    "corrections": [{"original": "I go", "corrected": "I went", "explanation": "past tense"}],
    "sample_answer": "I went to the market yesterday.",
    "grammar_check": {
        "errors": [{"category": "tense", "original_text": "I go", "suggestion": "I went",
                    "explanation_vn": "Quá khứ."}],
        "total_count": 1, "displayed_count": 1,
    },
}
_TEST_FB = {
    "fc_feedback": "Good flow.", "lr_feedback": "Decent range.",
    "gra_feedback": "Some errors.", "p_feedback": "Mostly clear.",
    "strengths": ["Fluent"], "improvements": ["Vary vocabulary"],
    "improved_response": "A band 7+ model answer.",
}


@pytest.mark.parametrize("fb,payload", [
    (_PRACTICE_FB, _RAW),            # practice + phoneme drilldown
    (_TEST_FB, _RAW),                # test mode + phoneme drilldown
    (_PRACTICE_FB, _legacy_payload()),  # legacy → placeholder path
])
def test_render_pdf_smoke(fb, payload):
    qid = "q1"
    questions = [{"id": qid, "question_text": "Describe your hometown.", "order_num": 1}]
    responses_by_qid = {qid: {
        "id": "r1", "question_id": qid, "transcript": "I really like my hometown.",
        "overall_band": 6.5, "feedback": fb,
        "pronunciation_status": "completed", "pronunciation_score": 67.0,
        "pronunciation_fluency": 54.0, "pronunciation_accuracy": 84.0,
        "pronunciation_completeness": 91.0, "pronunciation_payload": payload,
    }}
    pdf = _render_pdf(
        user_display="Test User", date_str="6 Apr 2026", topic="Hometown",
        part_label="Part 1", overall_band=6.5,
        band_vals={"band_fc": 6.0, "band_lr": 6.5, "band_gra": 6.0, "band_p": 6.5},
        fb_texts={"fc_feedback": "x", "lr_feedback": "x", "gra_feedback": "x", "p_feedback": "x"},
        questions=questions, responses_by_qid=responses_by_qid,
        strengths=["Clear ideas"], improvements=["More detail"], gen_date="2026-05-25",
    )
    assert isinstance(pdf, bytes)
    assert pdf[:4] == b"%PDF"
    assert len(pdf) > 1500


# ── H52: Vietnamese captions must use the Unicode font, not hard-coded Helvetica ──

from services import pdf_generator as _pg  # noqa: E402

# Styles that may stay on the built-in Helvetica: each is only ever fed a static
# ASCII English/number literal (see the _T table comment). A new Helvetica style
# must be added here on purpose, after checking it can never carry Vietnamese.
# Item 401 (SPK-PDF-VI-LABELS-1): the PDF labels became Vietnamese, so every
# style that carries a label moved to the Unicode font; only number/ASCII-only
# styles (logo, big band, criterion band/abbreviation) stay on Helvetica.
_ASCII_ONLY_HELVETICA_STYLES = {"logo", "bnd_big", "bnd_na", "cr_abbr", "cr_bnd", "cr_na"}
_VIETNAMESE_STYLES = {
    "lbl", "pron_eye", "sub", "bnd_lbl", "sec", "cr_full", "q_num", "q_bnd", "no_rsp", "ft_gen", "ft_hd",
}


def _has_unicode_font():
    return _pg._VI_FONT_B != "Helvetica-Bold"


def test_only_known_ascii_styles_use_helvetica():
    helv = {k for k, st in _pg._T.items() if st.fontName.startswith("Helvetica")}
    if _has_unicode_font():
        assert helv == _ASCII_ONLY_HELVETICA_STYLES
    assert not (helv & _VIETNAMESE_STYLES) or not _has_unicode_font()


def _need(ok: bool, why: str) -> None:
    """Item 401: the font and text checks must really run on CI (the workflow
    installs fonts-dejavu-core and pypdf); only a local machine may skip."""
    if ok:
        return
    if os.environ.get("CI") == "true":
        pytest.fail(f"{why} on CI: these PDF checks must run there, not skip")
    pytest.skip(why)


def test_vietnamese_caption_style_embeds_unicode_font_not_helvetica():
    _need(_has_unicode_font(), "no Unicode TTF on this machine")
    from io import BytesIO
    from reportlab.lib.pagesizes import A4
    from reportlab.platypus import Paragraph, SimpleDocTemplate

    assert _pg._T["lbl"].fontName == _pg._VI_FONT_B
    buf = BytesIO()
    SimpleDocTemplate(buf, pagesize=A4, invariant=1).build(
        [Paragraph("LUYỆN PHÁT ÂM — GỢI Ý CHUNG", _pg._T["lbl"])]
    )
    pdf = buf.getvalue()
    assert b"DejaVu" in pdf or b"Liberation" in pdf or b"Arial" in pdf
    assert b"/BaseFont /Helvetica-Bold" not in pdf


def test_no_unicode_font_logs_warning_and_keeps_helvetica(monkeypatch, caplog):
    import logging
    monkeypatch.setattr(_pg.os.path, "exists", lambda _p: False)
    monkeypatch.setattr(_pg, "_VI_FONT", "Helvetica")
    monkeypatch.setattr(_pg, "_VI_FONT_B", "Helvetica-Bold")
    with caplog.at_level(logging.WARNING, logger=_pg.logger.name):
        _pg._init_unicode_font()   # must not raise
    assert _pg._VI_FONT == "Helvetica" and _pg._VI_FONT_B == "Helvetica-Bold"
    assert "no unicode font found" in caplog.text


# ── SPK-PDF-NOT-SAMPLED-NOTE-1: not-sampled answers explain themselves ─────────

from reportlab.platypus import Paragraph, Table  # noqa: E402

from services.pdf_generator import _build_question_blocks  # noqa: E402
from services.pronunciation_sampling import PRON_NOT_SAMPLED_FEEDBACK  # noqa: E402

_PRACTICE_FB = {"grammar_issues": [], "strengths": ["Clear ideas"]}
_COMPLETED_PRON = {
    "pronunciation_status": "completed", "pronunciation_score": 67.2,
    "pronunciation_fluency": 54.0, "pronunciation_accuracy": 84.0,
    "pronunciation_completeness": 91.0,
}


def _texts(flowables) -> list[str]:
    """Plain text of every Paragraph, including those inside Tables (pills)."""
    out: list[str] = []
    for f in flowables:
        if isinstance(f, Paragraph):
            out.append(f.getPlainText())
        elif isinstance(f, Table):
            for row in f._cellvalues:
                for cell in row:
                    out.extend(_texts(cell if isinstance(cell, list) else [cell]))
    return out


def _blocks_for(response: dict) -> list[str]:
    q = {"id": "q1", "question_text": "Describe your hometown."}
    return _texts(_build_question_blocks([q], {"q1": {"transcript": "I live in Hue.", **response}}))


def test_not_sampled_practice_answer_gets_the_note():
    texts = _blocks_for({"pronunciation_sample_scope": "not_sampled", "feedback": json.dumps(_PRACTICE_FB)})
    assert texts.count(PRON_NOT_SAMPLED_FEEDBACK) == 1


def test_not_sampled_test_answer_with_stored_note_is_not_repeated():
    fb = {"p_feedback": PRON_NOT_SAMPLED_FEEDBACK, "fc_feedback": "Fluent enough."}
    texts = _blocks_for({"pronunciation_sample_scope": "not_sampled", "feedback": json.dumps(fb)})
    # Printed once, as the stored "P — Pronunciation" row.
    assert texts.count(PRON_NOT_SAMPLED_FEEDBACK) == 1
    assert texts[texts.index(PRON_NOT_SAMPLED_FEEDBACK) - 1].startswith("P")


def test_not_sampled_older_test_answer_with_other_p_text_gets_the_note():
    fb = {"p_feedback": "Không đánh giá được phát âm cho câu này.", "fc_feedback": "Fluent enough."}
    texts = _blocks_for({"pronunciation_sample_scope": "not_sampled", "feedback": json.dumps(fb)})
    assert "Không đánh giá được phát âm cho câu này." in texts
    assert texts.count(PRON_NOT_SAMPLED_FEEDBACK) == 1


@pytest.mark.parametrize("fb", [_PRACTICE_FB, {"p_feedback": "Good stress.", "fc_feedback": "Ok."}])
def test_null_scope_has_no_note(fb):
    texts = _blocks_for({"pronunciation_sample_scope": None, "feedback": json.dumps(fb)})
    assert PRON_NOT_SAMPLED_FEEDBACK not in texts


@pytest.mark.parametrize("scope", ["segment", "full", None])
def test_assessed_answer_keeps_pills_and_no_note(scope):
    texts = _blocks_for({**_COMPLETED_PRON, "pronunciation_sample_scope": scope,
                         "feedback": json.dumps(_PRACTICE_FB)})
    assert PRON_NOT_SAMPLED_FEEDBACK not in texts
    pills = _texts(_build_pronunciation_pills(_COMPLETED_PRON))
    assert pills and all(p in texts for p in pills)
    assert any(p.startswith("Overall") for p in pills)


# ── Item 401: Vietnamese labels, read back from the real PDF ─────────────────────

_FULL_PRACTICE_FB = {
    "strengths": ["Clear ideas"], "grammar_issues": ["tense slip"], "vocabulary_issues": ["repetition"],
    "pronunciation_issues": ["word stress"],
    "corrections": [{"original": "I go", "corrected": "I went", "explanation": "past tense"}],
    "sample_answer": "I went to the market yesterday.",
    "grammar_check": {"errors": [{"category": "tense", "original_text": "I go", "suggestion": "I went",
                                  "explanation_vn": "Quá khứ."}], "total_count": 1, "displayed_count": 1},
}
_FULL_TEST_FB = {
    "fc_feedback": "Good flow.", "lr_feedback": "Decent range.", "gra_feedback": "Some errors.",
    "p_feedback": "Mostly clear.", "strengths": ["Fluent"], "improvements": ["Vary vocabulary"],
    "improved_response": "A band 7+ model answer.",
}


class _Res:
    def __init__(self, data):
        self.data = data


class _Q:
    def __init__(self, rows):
        self.rows = list(rows)

    def select(self, *_a, **_k):
        return self

    def eq(self, col, val):
        self.rows = [r for r in self.rows if r.get(col) == val]
        return self

    def order(self, col, desc=False):
        self.rows.sort(key=lambda r: r.get(col) or 0, reverse=desc)
        return self

    def limit(self, n):
        self.rows = self.rows[:n]
        return self

    def execute(self):
        return _Res([dict(r) for r in self.rows])


class _DB:
    def __init__(self, tables):
        self.tables = tables

    def table(self, name):
        return _Q(self.tables.get(name, []))


def _session_pdf(monkeypatch, fb, *, answered=True, questions=2, started_at="2026-12-21T03:00:00+00:00"):
    sid = "s-401"
    session = {"id": sid, "user_id": "u-401", "status": "completed", "part": 1, "topic": "hometown",
               "started_at": started_at, "overall_band": 6.5,
               "band_fc": 6.0, "band_lr": 6.5, "band_gra": 6.0, "band_p": 6.5,
               "fc_feedback": "x", "lr_feedback": "x", "gra_feedback": "x", "p_feedback": "x"}
    qs = [{"id": f"q{i}", "session_id": sid, "question_text": f"Question text {i}?", "order_num": i}
          for i in range(1, questions + 1)]
    rs = [{"id": "r1", "session_id": sid, "question_id": "q1", "transcript": "I really like my hometown.",
           "overall_band": 6.5, "feedback": fb}] if answered and qs else []
    db = _DB({"sessions": [session], "users": [{"id": "u-401", "display_name": "Lan", "email": "x@example.test"}],
              "questions": qs, "responses": rs})
    monkeypatch.setattr(_pg, "supabase_admin", db)
    return asyncio.run(_pg.generate_session_pdf(sid))


def _pdf_text(pdf: bytes) -> str:
    try:
        import pypdf
    except ImportError:
        pypdf = None
    _need(pypdf is not None, "pypdf is not installed")
    _need(_has_unicode_font(), "no Unicode TTF on this machine")
    from io import BytesIO
    reader = pypdf.PdfReader(BytesIO(pdf))
    return "\n".join(page.extract_text() or "" for page in reader.pages)


_OLD_LABELS = ("Performance Report", "Candidate", "Overall Band", "Score Overview", "Question Details",
               "QUESTION", "TRANSCRIPT", "STRENGTHS", "Strengths", "Areas to Improve", "AREAS TO IMPROVE",
               "No recording", "No questions", "GRAMMAR ISSUES", "VOCABULARY ISSUES", "CORRECTIONS",
               "SAMPLE ANSWER", "MODEL ANSWER", "Generated", "Topic:", "Date:")


def test_practice_pdf_reads_back_vietnamese_labels_with_diacritics(monkeypatch):
    text = _pdf_text(_session_pdf(monkeypatch, _FULL_PRACTICE_FB))
    for label in ("Phiếu kết quả Speaking", "Học viên:", "Ngày:", "Chủ đề:", "Band tổng quan",
                  "Điểm theo 4 tiêu chí", "Chi tiết từng câu hỏi", "CÂU 1", "CÂU 2", "BẢN GHI LỜI NÓI",
                  "ĐIỂM MẠNH", "LỖI NGỮ PHÁP", "LỖI TỪ VỰNG", "SỬA LỖI", "CÂU TRẢ LỜI MẪU",
                  "LỖI NGỮ PHÁP (LANGUAGETOOL)", "Chưa có câu trả lời.", "Tạo ngày", "Điểm mạnh",
                  "Cần cải thiện"):
        assert label in text, label
    # Kept in English, as on the web: logo, criterion names, Band, Part.
    for label in ("IELTS Speaking Coach", "Fluency & Coherence", "Grammatical Range & Accuracy",
                  "Band 6.5", "Part 1"):
        assert label in text, label
    for old in _OLD_LABELS:
        assert old not in text, old


def test_test_mode_pdf_reads_back_vietnamese_section_labels(monkeypatch):
    text = _pdf_text(_session_pdf(monkeypatch, _FULL_TEST_FB))
    for label in ("ĐIỂM MẠNH", "CẦN CẢI THIỆN", "BÀI NÓI MẪU BAND 7+", "Cần cải thiện"):
        assert label in text, label
    for old in _OLD_LABELS:
        assert old not in text, old


def test_pdf_without_questions_says_so_in_vietnamese(monkeypatch):
    text = _pdf_text(_session_pdf(monkeypatch, _FULL_PRACTICE_FB, questions=0))
    assert "Chưa có câu hỏi nào." in text and "No questions" not in text


def test_every_label_style_embeds_the_unicode_font(monkeypatch):
    _need(_has_unicode_font(), "no Unicode TTF on this machine")
    for name in _VIETNAMESE_STYLES:
        assert _pg._T[name].fontName in {_pg._VI_FONT, _pg._VI_FONT_B}, name
    pdf = _session_pdf(monkeypatch, _FULL_PRACTICE_FB)
    # Helvetica remains only for the ASCII logo and numbers; the DejaVu subset is embedded.
    assert b"DejaVu" in pdf or b"Liberation" in pdf or b"Arial" in pdf


# ── Mục 839 Nhánh 2 (D-1065): final_overall_band & Part 2 cue-card bullets ───


def _real_pdf_text(pdf: bytes) -> str:
    """Extract real text from PDF bytes via pypdf (CI) or poppler pdftotext (local)."""
    _need(_has_unicode_font(), "no Unicode TTF on this machine")
    try:
        import pypdf
        from io import BytesIO
        reader = pypdf.PdfReader(BytesIO(pdf))
        return "\n".join(page.extract_text() or "" for page in reader.pages)
    except ImportError:
        import shutil
        import subprocess
        pdftotext = shutil.which("pdftotext")
        _need(pdftotext is not None, "neither pypdf nor pdftotext is installed")
        proc = subprocess.run(
            [pdftotext, "-layout", "-", "-"],
            input=pdf,
            capture_output=True,
            check=True,
        )
        return proc.stdout.decode("utf-8")


def test_pdf_prefers_final_overall_band_over_overall_band_in_real_pdf():
    questions = [
        {"id": "q1", "question_text": "Bạn thường làm gì vào cuối tuần?", "order_num": 1},
        {"id": "q2", "question_text": "Tell me about your hometown.", "order_num": 2},
    ]
    responses_by_qid = {
        "q1": {
            "id": "r1", "question_id": "q1", "transcript": "Tôi thích đọc sách tiếng Anh.",
            "overall_band": 5.5, "final_overall_band": 7.0, "feedback": _FULL_TEST_FB,
        },
        # Legacy response without final_overall_band falls back to overall_band.
        "q2": {
            "id": "r2", "question_id": "q2", "transcript": "It is peaceful and green.",
            "overall_band": 5.0, "feedback": _FULL_TEST_FB,
        },
    }
    pdf = _render_pdf(
        user_display="Nguyễn Minh Anh", date_str="24 Dec 2026", topic="Sở thích cuối tuần",
        part_label="Part 1", overall_band=6.0,
        band_vals={"band_fc": 6.0, "band_lr": 6.0, "band_gra": 5.5, "band_p": 6.5},
        fb_texts={"fc_feedback": "Tốt", "lr_feedback": "Khá", "gra_feedback": "Ổn", "p_feedback": "Rõ"},
        questions=questions, responses_by_qid=responses_by_qid,
        strengths=["Mạch lạc"], improvements=["Đa dạng từ vựng"], gen_date="2026-12-24",
    )
    text = _real_pdf_text(pdf)
    # Session overall is 6.0 and criteria are <= 6.5, so "Band 7.0" proves final_overall_band won.
    assert "Band 7.0" in text
    assert "Band 5.5" not in text
    assert "Band 5.0" in text
    # Vietnamese diacritics preserved in real PDF text.
    assert "Nguyễn Minh Anh" in text
    assert "Sở thích cuối tuần" in text
    assert "Bạn thường làm gì vào cuối tuần?" in text


def test_pdf_renders_part2_cue_card_bullets_and_reflection_in_real_pdf():
    questions = [
        {
            "id": "q-p2",
            "question_text": "Describe a memorable trip you took.",
            "order_num": 1,
            "cue_card_bullets": [
                "Where you went",
                "Who you went with",
                "What you did there",
                "Where you went",  # duplicate dropped like the web result card
            ],
            "cue_card_reflection": "and explain why this trip was memorable to you.",
        },
        # Legacy question missing cue_card_* fields still renders cleanly.
        {
            "id": "q-legacy",
            "question_text": "Một kỷ niệm đáng nhớ của bạn là gì?",
            "order_num": 2,
        },
    ]
    responses_by_qid = {
        "q-p2": {
            "id": "r1", "question_id": "q-p2", "transcript": "I visited Da Lat with friends.",
            "overall_band": 5.5, "final_overall_band": 7.0, "feedback": _FULL_TEST_FB,
        },
    }
    pdf = _render_pdf(
        user_display="Trần Thảo Vy", date_str="24 Dec 2026", topic="Du lịch",
        part_label="Part 2", overall_band=6.0,
        band_vals={"band_fc": 6.0, "band_lr": 6.0, "band_gra": 5.5, "band_p": 6.5},
        fb_texts={"fc_feedback": "Tự nhiên", "lr_feedback": "Tốt", "gra_feedback": "Khá", "p_feedback": "Rõ"},
        questions=questions, responses_by_qid=responses_by_qid,
        strengths=["Ý rõ"], improvements=["Thêm ví dụ"], gen_date="2026-12-24",
    )
    text = _real_pdf_text(pdf)
    assert "You should say:" in text
    assert text.count("Where you went") == 1
    assert "Who you went with" in text
    assert "What you did there" in text
    assert "and explain why this trip was memorable to you." in text
    assert "Band 7.0" in text
    assert "Band 5.5" not in text
    assert "Trần Thảo Vy" in text
    assert "Một kỷ niệm đáng nhớ của bạn là gì?" in text


def test_generate_session_pdf_redacts_cue_card_when_in_progress_listen_only(monkeypatch):
    """M1: in-progress listen-only session must never leak Part 2 cue-card text into PDF."""
    sid = "s-839-redact"
    session = {
        "id": sid, "user_id": "u-839", "status": "in_progress", "part": 2, "topic": "travel",
        "started_at": "2026-12-24T03:00:00+00:00", "overall_band": None,
        "band_fc": None, "band_lr": None, "band_gra": None, "band_p": None,
        "fc_feedback": "", "lr_feedback": "", "gra_feedback": "", "p_feedback": "",
    }
    qs = [{
        "id": "q-secret", "session_id": sid, "order_num": 1, "listen_only": True,
        "question_text": "Describe a secret landmark.",
        "cue_card_bullets": ["Secret bullet alpha", "Secret bullet beta"],
        "cue_card_reflection": "and explain why it is hidden.",
    }]
    db = _DB({
        "sessions": [session],
        "users": [{"id": "u-839", "display_name": "Minh", "email": "m@example.test"}],
        "questions": qs,
        "responses": [],
    })
    monkeypatch.setattr(_pg, "supabase_admin", db)
    text = _real_pdf_text(asyncio.run(_pg.generate_session_pdf(sid)))
    assert "Describe a secret landmark." not in text
    assert "You should say:" not in text
    assert "Secret bullet alpha" not in text
    assert "Secret bullet beta" not in text
    assert "and explain why it is hidden." not in text
    assert "Câu hỏi giao bằng audio" in text


def _build_pdf_for_d1081(monkeypatch, *, qs, rs, session_over=None):
    sid = "s-d1081"
    session = {
        "id": sid, "user_id": "u-d1081", "status": "completed", "part": 1, "topic": "study",
        "started_at": "2026-12-24T03:00:00+00:00", "overall_band": 6.5,
        "band_fc": 6.5, "band_lr": 6.5, "band_gra": 6.5, "band_p": 6.5,
        "fc_feedback": "", "lr_feedback": "", "gra_feedback": "", "p_feedback": "",
    }
    if session_over:
        session.update(session_over)
    db = _DB({
        "sessions": [session],
        "users": [{"id": "u-d1081", "display_name": "Lan Anh", "email": "la@example.test"}],
        "questions": qs,
        "responses": rs,
    })
    monkeypatch.setattr(_pg, "supabase_admin", db)
    return _real_pdf_text(asyncio.run(_pg.generate_session_pdf(sid)))


def _d1081_fb(fc="", lr="", gra="", p=""):
    return {
        "band_fc": 6.5, "band_lr": 6.5, "band_gra": 6.5, "band_p": 6.5,
        "fc_feedback": fc, "lr_feedback": lr, "gra_feedback": gra, "p_feedback": p,
        "strengths": [], "improvements": [],
    }


def _d1081_three_questions():
    return [
        {"id": "q1", "session_id": "s-d1081", "order_num": 1, "question_text": "Q1?"},
        {"id": "q2", "session_id": "s-d1081", "order_num": 2, "question_text": "Q2?"},
        {"id": "q3", "session_id": "s-d1081", "order_num": 3, "question_text": "Q3?"},
    ]


def test_d1081_three_questions_and_reversed_order_point_to_per_question(monkeypatch):
    qs = _d1081_three_questions()
    rs = [
        {"id": "r1", "session_id": "s-d1081", "question_id": "q1", "persisted_at": "2026-12-24T03:01:00Z",
         "transcript": "Answer 1", "feedback": _d1081_fb("FC1", "LR1", "GRA1", "P1")},
        {"id": "r2", "session_id": "s-d1081", "question_id": "q2", "persisted_at": "2026-12-24T03:02:00Z",
         "transcript": "Answer 2", "feedback": _d1081_fb("FC2", "LR2", "GRA2", "P2")},
        {"id": "r3", "session_id": "s-d1081", "question_id": "q3", "persisted_at": "2026-12-24T03:03:00Z",
         "transcript": "Answer 3", "feedback": _d1081_fb("FC3", "LR3", "GRA3", "P3")},
    ]
    normal = _build_pdf_for_d1081(monkeypatch, qs=qs, rs=rs)
    reversed_txt = _build_pdf_for_d1081(monkeypatch, qs=qs, rs=list(reversed(rs)))
    assert "Nhận xét nằm ở từng câu bên dưới." in normal
    assert normal == reversed_txt


def test_d1081_last_question_not_sampled_does_not_appear_beside_average_band(monkeypatch):
    qs = _d1081_three_questions()
    not_sampled_note = "Câu này không được chọn để chấm phát âm"
    rs = [
        {"id": "r1", "session_id": "s-d1081", "question_id": "q1", "persisted_at": "2026-12-24T03:01:00Z",
         "transcript": "Answer 1", "feedback": _d1081_fb("FC1", "LR1", "GRA1", "Phát âm rõ")},
        {"id": "r2", "session_id": "s-d1081", "question_id": "q2", "persisted_at": "2026-12-24T03:02:00Z",
         "transcript": "Answer 2", "feedback": _d1081_fb("FC2", "LR2", "GRA2", "Trọng âm tốt")},
        {"id": "r3", "session_id": "s-d1081", "question_id": "q3", "persisted_at": "2026-12-24T03:03:00Z",
         "transcript": "Answer 3", "feedback": _d1081_fb("FC3", "LR3", "GRA3", not_sampled_note)},
    ]
    text = _build_pdf_for_d1081(monkeypatch, qs=qs, rs=rs)
    summary_section = text.split("Chi tiết từng câu")[0]
    assert "Nhận xét nằm ở từng câu bên dưới." in summary_section
    assert not_sampled_note not in summary_section


def test_d1081_last_question_off_topic_does_not_appear_beside_average_band(monkeypatch):
    qs = _d1081_three_questions()
    off_topic_note = "Câu trả lời lạc đề hoàn toàn"
    rs = [
        {"id": "r1", "session_id": "s-d1081", "question_id": "q1", "persisted_at": "2026-12-24T03:01:00Z",
         "transcript": "Answer 1", "feedback": _d1081_fb("Trôi chảy tốt", "LR1", "GRA1", "P1")},
        {"id": "r2", "session_id": "s-d1081", "question_id": "q2", "persisted_at": "2026-12-24T03:02:00Z",
         "transcript": "Answer 2", "feedback": _d1081_fb("Liên kết rõ", "LR2", "GRA2", "P2")},
        {"id": "r3", "session_id": "s-d1081", "question_id": "q3", "persisted_at": "2026-12-24T03:03:00Z",
         "transcript": "Answer 3", "feedback": _d1081_fb(off_topic_note, "LR3", "GRA3", "P3")},
    ]
    text = _build_pdf_for_d1081(monkeypatch, qs=qs, rs=rs)
    summary_section = text.split("Chi tiết từng câu")[0]
    assert "Nhận xét nằm ở từng câu bên dưới." in summary_section
    assert off_topic_note not in summary_section


def test_d1081_single_question_keeps_its_comment(monkeypatch):
    qs = [{"id": "q1", "session_id": "s-d1081", "order_num": 1, "question_text": "Only Q?"}]
    rs = [{"id": "r1", "session_id": "s-d1081", "question_id": "q1", "persisted_at": "2026-12-24T03:01:00Z",
           "transcript": "Only answer", "feedback": _d1081_fb("Nhận xét riêng FC", "LR duy nhất", "GRA duy nhất", "P duy nhất")}]
    text = _build_pdf_for_d1081(monkeypatch, qs=qs, rs=rs)
    summary_section = text.split("Chi tiết từng câu")[0]
    assert "Nhận xét riêng FC" in summary_section
    assert "Nhận xét nằm ở từng câu bên dưới." not in summary_section


def test_d1081_duplicate_question_responses_use_latest_by_persisted_at(monkeypatch):
    qs = [{"id": "q1", "session_id": "s-d1081", "order_num": 1, "question_text": "Dup Q?"}]
    # Intentionally put the newer response FIRST to prove sorting by persisted_at.
    rs = [
        {"id": "r-new", "session_id": "s-d1081", "question_id": "q1", "persisted_at": "2026-12-24T03:05:00Z",
         "transcript": "NEW_TRANSCRIPT_839", "feedback": _d1081_fb("NEW_COMMENT_839", "LR_N", "GRA_N", "P_N")},
        {"id": "r-old", "session_id": "s-d1081", "question_id": "q1", "persisted_at": "2026-12-24T03:01:00Z",
         "transcript": "OLD_TRANSCRIPT_839", "feedback": _d1081_fb("OLD_COMMENT_839", "LR_O", "GRA_O", "P_O")},
    ]
    text = _build_pdf_for_d1081(monkeypatch, qs=qs, rs=rs)
    assert "NEW_TRANSCRIPT_839" in text
    assert "OLD_TRANSCRIPT_839" not in text
    assert "NEW_COMMENT_839" in text
    assert "OLD_COMMENT_839" not in text


def test_d1081_content_purged_session_leaves_comment_column_blank(monkeypatch):
    qs = _d1081_three_questions()
    rs = [
        {"id": "r1", "session_id": "s-d1081", "question_id": "q1", "persisted_at": "2026-12-24T03:01:00Z",
         "transcript": "Answer 1", "feedback": _d1081_fb("FC1", "LR1", "GRA1", "P1")},
        {"id": "r2", "session_id": "s-d1081", "question_id": "q2", "persisted_at": "2026-12-24T03:02:00Z",
         "transcript": "Answer 2", "feedback": _d1081_fb("FC2", "LR2", "GRA2", "P2")},
    ]
    text = _build_pdf_for_d1081(
        monkeypatch, qs=qs, rs=rs, session_over={"content_purged_at": "2026-12-24T04:00:00Z"},
    )
    summary_section = text.split("Chi tiết từng câu")[0]
    assert "Nhận xét nằm ở từng câu bên dưới." not in summary_section
    assert "FC1" not in summary_section and "FC2" not in summary_section


# ── Item 629: the report and its file name use the Vietnam calendar day ───────

@pytest.mark.parametrize("value, expected", [
    ("2026-12-22T23:30:00Z", "23/12/2026"),
    ("2026-12-22T16:59:59Z", "22/12/2026"),
    ("2026-12-22T17:00:00Z", "23/12/2026"),
    ("2026-12-22T17:00:00+00:00", "23/12/2026"),
    ("2026-12-22T17:00:00", "23/12/2026"),
    ("2026-12-23T00:00:00+07:00", "23/12/2026"),
    ("2026-12-22 bad value", "2026-12-22"),
    ("", "—"),
    (None, "—"),
])
def test_report_date_is_the_vietnam_day(value, expected):
    assert _pg._fmt_date(value) == expected


def _freeze_clock(monkeypatch, instant):
    from datetime import datetime

    from services import study_day

    class _Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime.fromisoformat(instant).astimezone(tz)

    monkeypatch.setattr(study_day, "datetime", _Clock)


def test_pdf_prints_the_vietnam_session_day_and_creation_day(monkeypatch):
    _freeze_clock(monkeypatch, "2026-12-23T23:30:00+00:00")
    text = _pdf_text(_session_pdf(monkeypatch, _FULL_PRACTICE_FB, started_at="2026-12-22T23:30:00+00:00"))
    assert "Ngày: 23/12/2026" in text
    assert "Tạo ngày 24/12/2026" in text


@pytest.mark.parametrize("instant, day", [
    ("2026-12-22T16:59:59+00:00", "2026-12-22"),
    ("2026-12-22T23:30:00+00:00", "2026-12-23"),
])
def test_download_file_name_uses_the_vietnam_day(monkeypatch, instant, day):
    from routers import export as export_router

    async def _user(_authorization):
        return {"id": "u-401"}

    async def _pdf(_sid):
        return b"%PDF-1.4"

    _freeze_clock(monkeypatch, instant)
    monkeypatch.setattr(export_router, "supabase_admin", _DB({"sessions": [{"id": "s-401", "user_id": "u-401"}]}))
    monkeypatch.setattr(export_router, "get_supabase_user", _user)
    monkeypatch.setattr(export_router, "generate_session_pdf", _pdf)
    resp = asyncio.run(export_router.export_session_pdf("s-401", authorization="Bearer tok"))
    assert resp.headers["content-disposition"] == f'attachment; filename="IELTS_Report_{day}.pdf"'
