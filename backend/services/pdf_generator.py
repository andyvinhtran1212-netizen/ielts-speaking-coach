"""
services/pdf_generator.py — PDF report via ReportLab (pure Python, zero system deps)

Usage:
    from services.pdf_generator import generate_session_pdf
    pdf_bytes = await generate_session_pdf(session_id)

Requires: reportlab==5.1.2  (already in requirements.txt)
"""

import asyncio
import json
import logging
import math
import os
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from xml.sax.saxutils import escape as _esc

from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER, TA_RIGHT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import cm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import (
    HRFlowable,
    Paragraph,
    SimpleDocTemplate,
    Spacer,
    Table,
    TableStyle,
)

from database import supabase_admin
from services.question_visibility import redact_questions, should_reveal
from services.band_rounding import ielts_round
from services.speaking_topic_label import topic_label
from services.study_day import vn_day, vn_today
from services.pronunciation_sampling import PRON_NOT_SAMPLED_FEEDBACK
from services.phoneme_ref import (
    PHONEME_REF,
    extract_weak_words_from_payload,
)

logger = logging.getLogger(__name__)


def _round_half(val: float) -> float:
    """Round to the nearest 0.5, ties UP (IELTS rule) — the value the student sees.

    C2 (audit 2026-07-03): delegates to the canonical ``ielts_round`` so the PDF
    export matches the web (``result.html`` / grading). Plain ``round(val*2)/2``
    was banker's rounding (6.25 → 6.0), which could print 6.0 in the PDF while the
    web showed 6.5 — breaking the Sprint 16.1 PDF-parity guarantee.
    """
    return ielts_round(val)

# ── Unicode font registration (required for Vietnamese text) ───────────────────
# Helvetica (built-in PDF) has no Vietnamese glyphs.  We try to register a
# system TTF font that covers the full Latin Extended / Vietnamese range.
# Priority: DejaVu (common on Ubuntu/Railway) → Liberation → Arial Unicode (macOS).
# Falls back to Helvetica only when no suitable font is found.

_VI_FONT   = "Helvetica"        # regular — overwritten below if a TTF is found
_VI_FONT_B = "Helvetica-Bold"   # bold    — overwritten below


def _init_unicode_font() -> None:
    global _VI_FONT, _VI_FONT_B
    candidates = [
        # Ubuntu / Debian (Railway) — guaranteed after: apt install fonts-dejavu-core
        ("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
         "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"),
        # Some Ubuntu setups put them here
        ("/usr/share/fonts/dejavu/DejaVuSans.ttf",
         "/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf"),
        # Liberation Sans (alternative on Ubuntu)
        ("/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
         "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"),
        # macOS Homebrew — Apple Silicon (brew install font-dejavu)
        ("/opt/homebrew/share/fonts/dejavu-fonts/DejaVuSans.ttf",
         "/opt/homebrew/share/fonts/dejavu-fonts/DejaVuSans-Bold.ttf"),
        # macOS Homebrew — Intel
        ("/usr/local/share/fonts/dejavu-fonts/DejaVuSans.ttf",
         "/usr/local/share/fonts/dejavu-fonts/DejaVuSans-Bold.ttf"),
        # macOS system — ships with macOS 10.14+ (no Office required)
        ("/System/Library/Fonts/Supplemental/Arial Unicode.ttf", None),
        # macOS — older system path / Office install
        ("/Library/Fonts/Arial Unicode.ttf", None),
    ]
    for reg_path, bold_path in candidates:
        if not os.path.exists(reg_path):
            continue
        try:
            pdfmetrics.registerFont(TTFont("VI", reg_path))
            _VI_FONT = "VI"
            if bold_path and os.path.exists(bold_path):
                pdfmetrics.registerFont(TTFont("VI-Bold", bold_path))
                _VI_FONT_B = "VI-Bold"
            else:
                _VI_FONT_B = "VI"   # use regular for bold too — acceptable fallback
            logger.info("[pdf] unicode font registered: %s", reg_path)
            return
        except Exception as exc:
            logger.warning("[pdf] could not register %s: %s", reg_path, exc)
    logger.warning(
        "[pdf] no unicode font found — Vietnamese text will not render correctly. "
        "On Railway add 'fonts-dejavu-core' to apt packages (see nixpacks.toml)."
    )


_init_unicode_font()   # sets _VI_FONT / _VI_FONT_B before _T is built below

# ── Page geometry ──────────────────────────────────────────────────────────────
_MARGIN = 2 * cm
_COL_W  = A4[0] - 2 * _MARGIN          # ≈ 481.9 pt available width

# ── Colour palette ─────────────────────────────────────────────────────────────
_C = {
    "teal":     colors.HexColor("#0d9488"),
    "navy":     colors.HexColor("#0f172a"),
    "slate":    colors.HexColor("#334155"),
    "muted":    colors.HexColor("#64748b"),
    "v_muted":  colors.HexColor("#94a3b8"),
    "bg_teal":  colors.HexColor("#f0fdfa"),
    "bg_blue":  colors.HexColor("#eff6ff"),
    "blue_dk":  colors.HexColor("#1e3a5f"),
    "blue":     colors.HexColor("#3b82f6"),
    "border":   colors.HexColor("#e2e8f0"),
    "row_alt":  colors.HexColor("#f8fafc"),
}

# ── Criterion config ───────────────────────────────────────────────────────────
_CRITERIA = [
    ("band_fc",  "fc_feedback",  "Fluency & Coherence",          "FC"),
    ("band_lr",  "lr_feedback",  "Lexical Resource",             "LR"),
    ("band_gra", "gra_feedback", "Grammatical Range & Accuracy", "GRA"),
    ("band_p",   "p_feedback",   "Pronunciation",                "P"),
]

# LanguageTool grammar-error category → VN label (mirror of _GRAMMAR_CAT_LABELS
# in frontend/pages/result.html — keep in sync).
_GRAMMAR_CAT_LABELS = {
    "tense": "Thì động từ", "article": "Mạo từ", "preposition": "Giới từ",
    "missing_subject": "Thiếu chủ ngữ", "subject_verb_agreement": "Sự hòa hợp chủ - động",
    "verb_form": "Dạng động từ", "copula": "Động từ to be", "vocabulary": "Từ vựng",
    "punctuation": "Dấu câu", "spelling": "Chính tả", "style": "Văn phong",
    "grammar": "Ngữ pháp", "other": "Khác",
}


def _pron_color_hex(score) -> str:
    """Score → hex colour (mirror of result.html _pronScoreColor: ≥75 / ≥55)."""
    if score is None:
        return "#64748b"
    if score >= 75:
        return "#27ae60"
    if score >= 55:
        return "#d97706"
    return "#c0392b"

# ── Text styles ────────────────────────────────────────────────────────────────
def _ps(name, **kw) -> ParagraphStyle:
    return ParagraphStyle(name, **kw)

_T = {
    # Item 401: only number/ASCII-only styles stay on Helvetica (logo, the big
    # band, criterion bands and abbreviations). Every style that carries a
    # Vietnamese label uses the Unicode font (_VI_FONT/_VI_FONT_B); Helvetica
    # has no glyph for "Đ", "Ệ"…
    "logo":    _ps("logo",    fontName="Helvetica-Bold",    fontSize=17, textColor=_C["teal"],    leading=21),
    "sub":     _ps("sub",     fontName=_VI_FONT,            fontSize=9,  textColor=_C["muted"],   leading=12, spaceBefore=2),
    "bnd_lbl": _ps("bnd_lbl", fontName=_VI_FONT,            fontSize=8,  textColor=_C["muted"],   alignment=TA_RIGHT, leading=11),
    "bnd_big": _ps("bnd_big", fontName="Helvetica-Bold",    fontSize=44, textColor=_C["teal"],    alignment=TA_RIGHT, leading=52),
    "bnd_na":  _ps("bnd_na",  fontName="Helvetica-Bold",    fontSize=32, textColor=_C["v_muted"], alignment=TA_RIGHT, leading=40),
    "sec":     _ps("sec",     fontName=_VI_FONT_B,          fontSize=12, textColor=_C["navy"],    leading=15),
    "cr_abbr": _ps("cr_abbr", fontName="Helvetica-Bold",    fontSize=10, textColor=_C["navy"],    leading=13),
    "cr_full": _ps("cr_full", fontName=_VI_FONT,            fontSize=8,  textColor=_C["muted"],   leading=10),
    "cr_bnd":  _ps("cr_bnd",  fontName="Helvetica-Bold",    fontSize=16, textColor=_C["teal"],    alignment=TA_CENTER, leading=20),
    "cr_na":   _ps("cr_na",   fontName="Helvetica",         fontSize=13, textColor=_C["v_muted"], alignment=TA_CENTER, leading=17),
    "q_num":   _ps("q_num",   fontName=_VI_FONT_B,          fontSize=8,  textColor=_C["teal"],    leading=11, spaceBefore=2),
    "q_bnd":   _ps("q_bnd",   fontName=_VI_FONT_B,          fontSize=9,  textColor=_C["teal"],    leading=12, spaceAfter=5),
    # lbl carries Vietnamese captions ("LUYỆN PHÁT ÂM — GỢI Ý CHUNG"): Ệ/Ợ have no
    # Helvetica glyph, so it uses the Unicode bold (falls back to Helvetica-Bold
    # only when no TTF is found, same as every other Vietnamese style).
    "lbl":     _ps("lbl",     fontName=_VI_FONT_B,          fontSize=8,  textColor=_C["muted"],   leading=11, spaceAfter=2),
    "no_rsp":  _ps("no_rsp",  fontName=_VI_FONT,            fontSize=9,  textColor=_C["v_muted"], leading=13),
    "ft_gen":  _ps("ft_gen",  fontName=_VI_FONT,            fontSize=8,  textColor=_C["v_muted"], alignment=TA_CENTER, leading=11),
    "ft_hd":   _ps("ft_hd",   fontName=_VI_FONT_B,          fontSize=10, textColor=_C["navy"],    leading=14, spaceAfter=4),
    # Content that may contain Vietnamese — use Unicode-capable font (_VI_FONT)
    "meta":    _ps("meta",    fontName=_VI_FONT,   fontSize=9,  textColor=_C["slate"],   leading=15),
    "cr_fb":   _ps("cr_fb",   fontName=_VI_FONT,   fontSize=9,  textColor=_C["slate"],   leading=13),
    "q_txt":   _ps("q_txt",   fontName=_VI_FONT_B, fontSize=11, textColor=_C["navy"],    leading=15, spaceAfter=5),
    "trans":   _ps("trans",   fontName=_VI_FONT,   fontSize=10, textColor=_C["slate"],   leading=15),
    "impr":    _ps("impr",    fontName=_VI_FONT,   fontSize=10, textColor=_C["blue_dk"], leading=15),
    "ft_li":   _ps("ft_li",   fontName=_VI_FONT,   fontSize=9,  textColor=_C["slate"],   leading=13, leftIndent=8),
    "corr_orig": _ps("corr_orig", fontName=_VI_FONT,   fontSize=9,  textColor=colors.HexColor("#c0392b"), leading=13, leftIndent=8),
    "corr_fix":  _ps("corr_fix",  fontName=_VI_FONT,   fontSize=9,  textColor=colors.HexColor("#27ae60"), leading=13, leftIndent=8),
    "corr_exp":  _ps("corr_exp",  fontName=_VI_FONT,   fontSize=9,  textColor=_C["muted"], leading=13, leftIndent=16, italic=True),
    # Sprint 16.1 — pronunciation pills, phoneme drill-down, structured grammar
    "note_vn":   _ps("note_vn",   fontName=_VI_FONT,   fontSize=9,    textColor=_C["muted"], leading=13),
    "pron_eye":  _ps("pron_eye",  fontName=_VI_FONT_B, fontSize=8, textColor=_C["muted"], leading=11, spaceBefore=4, spaceAfter=3),
    "pill":      _ps("pill",      fontName=_VI_FONT,   fontSize=8,    textColor=_C["muted"], alignment=TA_CENTER, leading=14),
    "ph_word":   _ps("ph_word",   fontName=_VI_FONT_B, fontSize=9.5,  textColor=_C["navy"],  leading=13, spaceBefore=4, leftIndent=8),
    "ph_row":    _ps("ph_row",    fontName=_VI_FONT,   fontSize=9,    textColor=_C["slate"], leading=12, leftIndent=16),
    "ph_ex":     _ps("ph_ex",     fontName=_VI_FONT,   fontSize=8.5,  textColor=_C["muted"], leading=11, leftIndent=16),
    "ph_tip":    _ps("ph_tip",    fontName=_VI_FONT,   fontSize=8.5,  textColor=_C["muted"], leading=11, leftIndent=16, spaceAfter=2),
    "gr_cat":    _ps("gr_cat",    fontName=_VI_FONT_B, fontSize=8.5,  textColor=_C["slate"], leading=12, spaceBefore=3),
    "gr_pair":   _ps("gr_pair",   fontName=_VI_FONT,   fontSize=9,    textColor=_C["slate"], leading=12, leftIndent=8),
    "gr_exp":    _ps("gr_exp",    fontName=_VI_FONT,   fontSize=8.5,  textColor=_C["muted"], leading=11, leftIndent=16, spaceAfter=2),
    "gr_more":   _ps("gr_more",   fontName=_VI_FONT,   fontSize=8.5,  textColor=_C["v_muted"], leading=11, spaceBefore=2),
}


# ── Public entry point ─────────────────────────────────────────────────────────

# ReportLab shares process-global font/style registries, so one thread renders
# one PDF at a time per process. Its own pool, not a lock inside to_thread:
# exports waiting for a lock would hold the shared threads every DB read needs.
_PDF_RENDER_POOL = ThreadPoolExecutor(max_workers=1, thread_name_prefix="pdf-render")


def _load_session_pdf_inputs_sync(session_id: str) -> dict:
    # ── 1. Load session ────────────────────────────────────────────────────────
    s_res = (
        supabase_admin.table("sessions")
        .select("*")
        .eq("id", session_id)
        .limit(1)
        .execute()
    )
    if not s_res.data:
        raise ValueError(f"Session '{session_id}' không tồn tại")
    session = s_res.data[0]

    # ── 2. Load user display name ──────────────────────────────────────────────
    user_display = "—"
    try:
        u_res = (
            supabase_admin.table("users")
            .select("display_name, email")
            .eq("id", session["user_id"])
            .limit(1)
            .execute()
        )
        if u_res.data:
            u = u_res.data[0]
            user_display = u.get("display_name") or u.get("email") or "—"
    except Exception as exc:
        logger.warning("[pdf] could not load user: %s", exc)

    # ── 3. Load questions (ordered) ────────────────────────────────────────────
    q_res = (
        supabase_admin.table("questions")
        .select("*")
        .eq("session_id", session_id)
        .order("order_num")
        .execute()
    )
    # CỬA THỨ NĂM vào cùng một nội dung. Endpoint xuất PDF cũng là của học viên
    # và chạy được cả khi phiên ĐANG LÀM — nên nếu không lọc ở đây, em ấy tải
    # một tệp PDF chứa đủ đề Part 1/3 rồi mới trả lời, và toàn bộ chế độ
    # chỉ-nghe thành vô nghĩa.
    #
    # Lộ ra ở vòng review thứ năm vì phép quét vòng 1 của tôi chỉ đi qua hai
    # router mình vừa sửa, chứ không đi qua MỌI nơi đọc bảng `questions`.
    #
    # Phiên ĐÃ HOÀN THÀNH thì hiện chữ: việc đã làm xong, sổ cái ghi nhận lần
    # nộp ĐẦU nên đọc lại đề không giúp em ấy làm lại được gì — và bản PDF là
    # tài liệu để ôn, giấu đề ở đó chỉ làm nó vô dụng.
    # Cùng MỘT luật với trang kết quả và danh sách câu — xem should_reveal.
    questions = redact_questions(q_res.data, reveal=should_reveal(session))

    # ── 4. Load responses (keyed by question_id) ───────────────────────────────
    r_res = (
        supabase_admin.table("responses")
        .select("*")
        .eq("session_id", session_id)
        .execute()
    )
    # Deterministic response order: question order_num, then persisted_at, then id.
    # Iterating in ascending order ensures responses_by_qid keeps the latest row
    # when a single question has multiple responses (D-1081).
    q_order_by_qid = {
        q.get("id"): (q.get("order_num") if q.get("order_num") is not None else float("inf"))
        for q in (q_res.data or [])
        if q.get("id") is not None
    }
    sorted_responses = sorted(
        (r_res.data or []),
        key=lambda r: (
            q_order_by_qid.get(r.get("question_id"), float("inf")),
            str(r.get("persisted_at") or ""),
            str(r.get("id") or ""),
        ),
    )

    responses_by_qid: dict = {}
    all_strengths:    list = []
    all_improvements: list = []

    for r in sorted_responses:
        responses_by_qid[r["question_id"]] = r
        fb = _parse_feedback(r.get("feedback"))
        if fb:
            all_strengths.extend(fb.get("strengths") or [])
            all_improvements.extend(fb.get("improvements") or [])

    # ── 5. Resolve per-criterion bands and feedback text ───────────────────────
    band_vals: dict = {
        "band_fc":  session.get("band_fc"),
        "band_lr":  session.get("band_lr"),
        "band_gra": session.get("band_gra"),
        "band_p":   session.get("band_p"),
    }
    fb_texts: dict = {
        "fc_feedback":  session.get("fc_feedback"),
        "lr_feedback":  session.get("lr_feedback"),
        "gra_feedback": session.get("gra_feedback"),
        "p_feedback":   session.get("p_feedback"),
    }

    if not all(band_vals.values()):
        parsed = [_parse_feedback(r.get("feedback")) for r in sorted_responses]
        parsed = [f for f in parsed if f]
        if parsed:
            for key in band_vals:
                if band_vals[key] is None:
                    vals = [f[key] for f in parsed if f.get(key) is not None]
                    band_vals[key] = round(sum(vals) / len(vals), 1) if vals else None

    if not session.get("content_purged_at") and not all(fb_texts.values()):
        # Use each question's latest response in deterministic question order.
        # If >= 2 questions have a comment for a criterion, point to the per-question
        # cards instead of showing one question's note beside the session average (D-1081).
        latest_feedbacks = [
            fb for r in responses_by_qid.values()
            if (fb := _parse_feedback(r.get("feedback")))
        ]
        for key in fb_texts:
            if fb_texts[key]:
                continue
            comments = [str(fb.get(key) or "").strip() for fb in latest_feedbacks if str(fb.get(key) or "").strip()]
            if len(comments) >= 2:
                fb_texts[key] = "Nhận xét nằm ở từng câu bên dưới."
            elif len(comments) == 1:
                fb_texts[key] = comments[0]

    # ── 6. Assemble render inputs ──────────────────────────────────────────────
    return {
        "user_display":     user_display,
        "date_str":         _fmt_date(session.get("started_at") or session.get("completed_at")),
        "topic":            topic_label(session.get("topic")) or "—",
        "part_label":       {1: "Part 1", 2: "Part 2", 3: "Part 3"}.get(session.get("part"), "—"),
        "overall_band":     session.get("overall_band"),
        "band_vals":        band_vals,
        "fb_texts":         fb_texts,
        "questions":        questions,
        "responses_by_qid": responses_by_qid,
        "strengths":        list(dict.fromkeys(s for s in all_strengths    if s))[:3],
        "improvements":     list(dict.fromkeys(s for s in all_improvements if s))[:3],
        "gen_date":         vn_today().strftime("%d/%m/%Y"),
        "content_purged_at": session.get("content_purged_at"),
    }


async def generate_session_pdf(session_id: str, db=None) -> bytes:
    """
    Build a full PDF report for a completed (or in-progress) session.

    All DB reads and ReportLab rendering execute off the event loop, and
    rendering is serialized on its own thread so concurrent exports cannot
    corrupt ReportLab's shared font/style state.

    Args:
        session_id: UUID of the session.
        db: unused — project uses supabase_admin directly throughout.

    Returns:
        Raw PDF bytes ready to stream.

    Raises:
        ValueError: if session_id does not exist.
        RuntimeError: if ReportLab fails to render.
    """
    render_inputs = await asyncio.to_thread(_load_session_pdf_inputs_sync, session_id)

    # ── 7. Render PDF (off event loop, serialized) ─────────────────────────────
    try:
        pdf_bytes = await asyncio.get_running_loop().run_in_executor(
            _PDF_RENDER_POOL, lambda: _render_pdf(**render_inputs)
        )
    except Exception as exc:
        logger.error("[pdf] ReportLab render failed: %s", exc)
        raise RuntimeError(f"PDF render failed: {exc}") from exc

    logger.info("[pdf] rendered %d bytes for session=%s", len(pdf_bytes), session_id)
    return pdf_bytes


# ── Top-level renderer ─────────────────────────────────────────────────────────

def _render_pdf(
    user_display: str,
    date_str: str,
    topic: str,
    part_label: str,
    overall_band,
    band_vals: dict,
    fb_texts: dict,
    questions: list,
    responses_by_qid: dict,
    strengths: list,
    improvements: list,
    gen_date: str,
    content_purged_at: str | None = None,
) -> bytes:
    buf = BytesIO()
    doc = SimpleDocTemplate(
        buf,
        pagesize=A4,
        rightMargin=_MARGIN,
        leftMargin=_MARGIN,
        topMargin=1.8 * cm,
        bottomMargin=2 * cm,
    )

    story: list = []

    # ── Header (logo + meta left | band score right) ───────────────────────────
    meta_xml = (
        f"<b>Học viên:</b> {_esc(user_display)}<br/>"
        f"<b>Ngày:</b> {_esc(date_str)}    <b>Part:</b> {_esc(part_label)}<br/>"
        f"<b>Chủ đề:</b> {_esc(topic)}"
    )
    left_col = [
        Paragraph("IELTS Speaking Coach", _T["logo"]),
        Paragraph("Phiếu kết quả Speaking · averlearning.com", _T["sub"]),
        Spacer(1, 8),
        Paragraph(meta_xml, _T["meta"]),
    ]

    if overall_band is not None:
        right_col = [
            Paragraph("Band tổng quan",            _T["bnd_lbl"]),
            Paragraph(f"{_round_half(overall_band):.1f}", _T["bnd_big"]),
        ]
    else:
        right_col = [
            Paragraph("Band tổng quan", _T["bnd_lbl"]),
            Paragraph("—",            _T["bnd_na"]),
        ]

    hdr = Table(
        [[left_col, right_col]],
        colWidths=[_COL_W * 0.72, _COL_W * 0.28],
    )
    hdr.setStyle(TableStyle([
        ("VALIGN",        (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING",   (0, 0), (-1, -1), 0),
        ("RIGHTPADDING",  (0, 0), (-1, -1), 0),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 16),
        ("LINEBELOW",     (0, 0), (-1, -1), 3, _C["teal"]),
    ]))
    story.append(hdr)
    story.append(Spacer(1, 18))

    # ── Điểm theo 4 tiêu chí (Score Overview) ─────────────────────────────────────────────────────
    story.append(_section_title("Điểm theo 4 tiêu chí"))
    story.append(Spacer(1, 8))
    story.append(_build_criteria_table(band_vals, fb_texts))
    story.append(Spacer(1, 22))

    # ── Chi tiết từng câu hỏi (Question Details) ─────────────────────────────────────────────────────
    story.append(_section_title("Chi tiết từng câu hỏi"))
    story.append(Spacer(1, 10))
    for block in _build_question_blocks(questions, responses_by_qid, content_purged_at=content_purged_at):
        story.append(block)
        story.append(Spacer(1, 10))

    # ── Footer ─────────────────────────────────────────────────────────────────
    story.append(Spacer(1, 14))
    story.append(HRFlowable(width=_COL_W, thickness=1, color=_C["border"]))
    story.append(Spacer(1, 10))
    story.append(Paragraph(f"averlearning.com · IELTS Speaking Coach · Tạo ngày {gen_date}", _T["ft_gen"]))
    story.append(Spacer(1, 12))

    str_items  = [Paragraph(f"- {_esc(s)}", _T["ft_li"]) for s in strengths]    or [Paragraph("—", _T["ft_li"])]
    impr_items = [Paragraph(f"- {_esc(s)}", _T["ft_li"]) for s in improvements] or [Paragraph("—", _T["ft_li"])]

    ft = Table(
        [[
            [Paragraph("Điểm mạnh",      _T["ft_hd"])] + str_items,
            [Paragraph("Cần cải thiện", _T["ft_hd"])] + impr_items,
        ]],
        colWidths=[_COL_W * 0.495, _COL_W * 0.495],
        hAlign="LEFT",
    )
    ft.setStyle(TableStyle([
        ("VALIGN",       (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING",  (0, 0), (-1, -1), 0),
        ("RIGHTPADDING", (0, 0), (-1, -1), 10),
        ("LINEBEFORE",   (1, 0), (1, -1), 1, _C["border"]),
        ("LEFTPADDING",  (1, 0), (1, -1), 14),
    ]))
    story.append(ft)

    doc.build(story)
    return buf.getvalue()


# ── Section heading with teal left bar ────────────────────────────────────────

def _section_title(text: str) -> Table:
    t = Table([[Paragraph(text, _T["sec"])]], colWidths=[_COL_W])
    t.setStyle(TableStyle([
        ("LINEBEFORE",    (0, 0), (0, -1), 4, _C["teal"]),
        ("LEFTPADDING",   (0, 0), (-1, -1), 10),
        ("TOPPADDING",    (0, 0), (-1, -1), 0),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 0),
        ("RIGHTPADDING",  (0, 0), (-1, -1), 0),
    ]))
    return t


# ── Criteria table ─────────────────────────────────────────────────────────────

def _build_criteria_table(band_vals: dict, fb_texts: dict) -> Table:
    W_NAME = 155
    W_BAND = 58
    W_FB   = _COL_W - W_NAME - W_BAND

    rows = []
    for band_key, fb_key, full_name, abbrev in _CRITERIA:
        band = band_vals.get(band_key)
        fb   = fb_texts.get(fb_key) or ""

        name_cell = [
            Paragraph(abbrev,    _T["cr_abbr"]),
            Paragraph(full_name, _T["cr_full"]),
        ]
        band_cell = (
            Paragraph(f"{_round_half(band):.1f}", _T["cr_bnd"])
            if band is not None
            else Paragraph("—", _T["cr_na"])
        )
        rows.append([name_cell, band_cell, Paragraph(_esc(fb), _T["cr_fb"])])

    t = Table(rows, colWidths=[W_NAME, W_BAND, W_FB])
    t.setStyle(TableStyle([
        ("GRID",          (0, 0), (-1, -1), 0.5, _C["border"]),
        ("VALIGN",        (0, 0), (-1, -1), "MIDDLE"),
        ("TOPPADDING",    (0, 0), (-1, -1), 8),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 8),
        ("LEFTPADDING",   (0, 0), (-1, -1), 10),
        ("RIGHTPADDING",  (0, 0), (-1, -1), 10),
        ("ALIGN",         (1, 0), (1, -1), "CENTER"),
        ("BACKGROUND",    (0, 1), (-1, 1), _C["row_alt"]),
        ("BACKGROUND",    (0, 3), (-1, 3), _C["row_alt"]),
    ]))
    return t


# ── Pronunciation pills (parity with result.html _pronResultHtml) ──────────────

def _build_pronunciation_pills(r: dict | None) -> list:
    """4 score pills (Overall/Fluency/Accuracy/Complete) from responses.pronunciation_*.
    Mirrors result.html: shown only when assessment completed; null pills skipped."""
    if not r or r.get("pronunciation_status") != "completed" or r.get("pronunciation_score") is None:
        return []
    spec = [
        ("Overall",  r.get("pronunciation_score")),
        ("Fluency",  r.get("pronunciation_fluency")),
        ("Accuracy", r.get("pronunciation_accuracy")),
        ("Complete", r.get("pronunciation_completeness")),
    ]
    cells = [
        Paragraph(
            f'{label}<br/><font size="14" color="{_pron_color_hex(val)}"><b>{val:.0f}</b></font>',
            _T["pill"],
        )
        for label, val in spec if val is not None
    ]
    if not cells:
        return []
    w = _COL_W / len(cells)
    t = Table([cells], colWidths=[w] * len(cells))
    t.setStyle(TableStyle([
        ("VALIGN",        (0, 0), (-1, -1), "MIDDLE"),
        ("ALIGN",         (0, 0), (-1, -1), "CENTER"),
        ("BACKGROUND",    (0, 0), (-1, -1), _C["bg_teal"]),
        ("BOX",           (0, 0), (-1, -1), 0.5, _C["border"]),
        ("INNERGRID",     (0, 0), (-1, -1), 0.5, colors.white),
        ("TOPPADDING",    (0, 0), (-1, -1), 7),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 7),
    ]))
    return [Paragraph("Phát âm (Azure AI) · thang 0–100, khác thang band 0–9", _T["pron_eye"]), t, Spacer(1, 6)]


# ── Phoneme drill-down (parity with result.html _buildPhonemeDrilldown) ────────

def _build_not_sampled_note(r: dict | None, fb: dict | None, is_practice_fb: bool) -> list:
    """SPK-PDF-NOT-SAMPLED-NOTE-1: an answer the session did not send to
    pronunciation assessment says so, like /practice and /result do.
    Test-mode feedback that already stores this exact text as its "P —
    Pronunciation" row is not repeated; older test answers stored other text,
    so they still get the note. NULL/segment/full scopes are unchanged."""
    if not r or r.get("pronunciation_sample_scope") != "not_sampled":
        return []
    if fb and not is_practice_fb and fb.get("p_feedback") == PRON_NOT_SAMPLED_FEEDBACK:
        return []
    return [Paragraph(_esc(PRON_NOT_SAMPLED_FEEDBACK), _T["note_vn"]), Spacer(1, 6)]


def _build_phoneme_section(r: dict | None) -> list:
    """Weak-word phoneme breakdown from the raw pronunciation_payload. Mirrors the
    result.html accordion (rendered statically/expanded for print). Legacy pre-15.1
    sessions render a placeholder; empty/no-recognition payloads render nothing."""
    if not r:
        return []
    payload = r.get("pronunciation_payload")
    if not payload:
        return []
    ex = extract_weak_words_from_payload(payload)
    out: list = []

    if ex["weak_words"]:
        out.append(Paragraph("PHÂN TÍCH PHÁT ÂM CHUYÊN SÂU", _T["lbl"]))
        for w in ex["weak_words"]:
            phs = sorted(
                w["phonemes"],
                key=lambda p: 999 if p["score"] is None else p["score"],
            )
            weak_n = sum(1 for p in phs if p["score"] is not None and p["score"] < 70)
            count = f"{weak_n} âm cần luyện" if weak_n > 0 else f"{len(phs)} âm"
            out.append(Paragraph(
                f'{_esc(w["word"])} <font color="#94a3b8">· {count}</font>', _T["ph_word"]
            ))
            for p in phs:
                ref       = PHONEME_REF.get(p["symbol"])
                hexc      = _pron_color_hex(p["score"])
                ipa       = f' /{_esc(ref["ipa"])}/' if ref else ""
                score_txt = "—" if p["score"] is None else f'{round(p["score"])}'
                out.append(Paragraph(
                    f'<b>{_esc(p["symbol"])}</b>{ipa} — <font color="{hexc}">{score_txt}/100</font>',
                    _T["ph_row"],
                ))
                if ref:
                    examples = ", ".join(f"<b>{_esc(x)}</b>" for x in ref["examples"])
                    out.append(Paragraph(f"Ví dụ: {examples}", _T["ph_ex"]))
                    out.append(Paragraph(_esc(ref["tip_vn"]), _T["ph_tip"]))
                else:
                    out.append(Paragraph("Hướng dẫn cho âm này đang được cập nhật.", _T["ph_tip"]))
        out.append(Spacer(1, 6))

    elif ex["legacy"]:
        out.append(Paragraph("PHÂN TÍCH PHÁT ÂM CHUYÊN SÂU", _T["lbl"]))
        out.append(Paragraph(
            "Phân tích phát âm chuyên sâu chưa khả dụng cho phiên này — "
            "các phiên luyện tập gần đây sẽ có nhận xét chi tiết hơn.",
            _T["note_vn"],
        ))
        out.append(Spacer(1, 6))

    return out


# ── Structured grammar errors (parity with result.html _persistedGrammarBlock) ─

def _build_grammar_section(fb: dict | None) -> list:
    """LanguageTool structured errors (feedback.grammar_check), grouped by category.
    Mode-independent — mirrors result.html which renders it below the transcript."""
    gc = (fb or {}).get("grammar_check")
    if not isinstance(gc, dict):
        return []
    errors = gc.get("errors")
    if not isinstance(errors, list) or not errors:
        return []

    groups: dict = {}
    order: list = []
    for e in errors:
        cat = e.get("category") or "other"
        if cat not in groups:
            groups[cat] = []
            order.append(cat)
        groups[cat].append(e)

    out: list = [Paragraph("LỖI NGỮ PHÁP (LANGUAGETOOL)", _T["lbl"])]
    for cat in order:
        out.append(Paragraph(_esc(_GRAMMAR_CAT_LABELS.get(cat, cat)), _T["gr_cat"]))
        for e in groups[cat]:
            orig = _esc(e.get("original_text") or "")
            sugg = _esc(e.get("suggestion") or "(?)")
            out.append(Paragraph(
                f'<font color="#c0392b">{orig}</font> → <font color="#27ae60">{sugg}</font>',
                _T["gr_pair"],
            ))
            if e.get("explanation_vn"):
                out.append(Paragraph(_esc(e["explanation_vn"]), _T["gr_exp"]))

    tc, dc = gc.get("total_count"), gc.get("displayed_count")
    if isinstance(tc, int) and isinstance(dc, int) and tc > dc:
        out.append(Paragraph(f"+{tc - dc} lỗi khác đã được phát hiện.", _T["gr_more"]))
    out.append(Spacer(1, 6))
    return out


# ── Per-question status & warning helpers (keep in sync with
#    frontend/lib/speaking-session-result-model.mjs warnings() and responseCards();
#    no cross-file source-regex test per TESTPOLICY-0057) ────────────────────────

def _finite_number(value) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value) if math.isfinite(value) else None
    if isinstance(value, str) and value.strip() != "":
        try:
            num = float(value)
            return num if math.isfinite(num) else None
        except ValueError:
            return None
    return None


def _is_scored_graded_response(response: dict | None, fb: dict | None, is_content_purged: bool) -> bool:
    """Mirror of isScoredGradedResponse() in speaking-session-result-model.mjs."""
    if not response or response.get("grading_status") != "completed":
        return False
    if is_content_purged:
        if fb and fb.get("_failed") is True:
            return False
    elif not fb or fb.get("_failed") is True:
        return False
    return (
        _finite_number(response.get("overall_band")) is not None
        or _finite_number(response.get("final_overall_band")) is not None
    )


def _question_status_message(
    response: dict | None,
    fb: dict | None,
    *,
    is_content_purged: bool,
) -> tuple[bool, bool, str]:
    """Return (grading_failed, purged_scored, status_message) mirroring responseCards()."""
    purged_scored = _is_scored_graded_response(response, fb, is_content_purged) and not fb
    grading_failed = bool(response) and not purged_scored and (
        response.get("grading_status") == "failed"
        or not fb
        or fb.get("_failed") is True
    )
    if grading_failed:
        if response and response.get("grading_status") == "failed":
            return True, False, "Hệ thống chấm điểm gặp lỗi với câu trả lời này."
        if response and response.get("stt_status") == "failed":
            return True, False, "Không nhận dạng được giọng nói (STT thất bại)."
        return True, False, "Chấm điểm chưa hoàn thành. Vui lòng thử lại sau."
    if purged_scored:
        return (
            False,
            True,
            "Nội dung câu trả lời và nhận xét chi tiết đã được xoá theo chính sách lưu trữ; điểm số vẫn được giữ lại.",
        )
    return False, False, ""


def _build_question_warnings(fb: dict | None) -> list[str]:
    """Mirror of warnings() in speaking-session-result-model.mjs (no emoji icons)."""
    if not isinstance(fb, dict) or fb.get("_failed") is True:
        return []
    out: list[str] = []
    verdict = fb.get("off_topic_verdict")
    if isinstance(verdict, dict) and verdict.get("is_on_topic") is False:
        reason = str(verdict.get("reasoning") or "").strip()
        msg = (
            "Cảnh báo: Câu trả lời có thể chưa bám sát đề, nên band cho câu này "
            "đã bị giới hạn (không phản ánh năng lực thật của bạn)."
        )
        if reason:
            msg += f" Lý do: {reason}"
        out.append(msg)
    if fb.get("length_warning") is True:
        duration = _finite_number(fb.get("audio_duration_seconds"))
        threshold = _finite_number(fb.get("length_soft_threshold"))
        dur_txt = "?" if duration is None else f"{duration:.1f}"
        thr_txt = "?" if threshold is None else str(math.floor(threshold + 0.5))
        out.append(
            f"Cảnh báo: Câu trả lời chỉ {dur_txt}s, ngắn hơn ngưỡng tham khảo {thr_txt}s. "
            "Có thể giới hạn band tối đa."
        )
    return out


# ── Per-question blocks ────────────────────────────────────────────────────────

def _build_question_blocks(
    questions: list,
    responses_by_qid: dict,
    content_purged_at: str | None = None,
) -> list:
    if not questions:
        return [Paragraph("Chưa có câu hỏi nào.", _T["no_rsp"])]

    is_content_purged = bool(content_purged_at)
    blocks = []
    for i, q in enumerate(questions, start=1):
        qid        = q.get("id")
        # Chữ rỗng ở đây nghĩa là câu giao BẰNG AUDIO và đã bị lược — nói ra,
        # đừng để một dấu gạch trông như dữ liệu hỏng.
        q_text = (q.get("question_text") or "").strip()
        if not q_text:
            q_text = ("(Câu hỏi giao bằng audio — nghe trên trang làm bài)"
                      if q.get("listen_only") else "—")
        response   = responses_by_qid.get(qid)
        transcript = ""
        fb         = None
        q_band     = None

        if response:
            transcript = response.get("transcript") or ""
            # Match speaking-session-result-model.mjs: prefer pronunciation-adjusted
            # final_overall_band over raw overall_band when present.
            final_ob   = response.get("final_overall_band")
            q_band     = final_ob if final_ob is not None else response.get("overall_band")
            fb         = _parse_feedback(response.get("feedback"))

        cue_bullets, cue_reflection = _parse_cue_card(q)
        grading_failed, purged_scored, status_message = _question_status_message(
            response, fb, is_content_purged=is_content_purged,
        )

        # Detect practice vs test mode from the feedback schema
        is_practice_fb = fb is not None and "grammar_issues" in fb

        block: list = []
        if i > 1:
            block.append(HRFlowable(width="100%", thickness=1, color=_C["border"]))
            block.append(Spacer(1, 10))

        block.append(Paragraph(f"CÂU {i}", _T["q_num"]))
        block.append(Paragraph(_esc(q_text), _T["q_txt"]))

        if cue_bullets or cue_reflection:
            block.append(Paragraph("You should say:", _T["lbl"]))
            for bullet in cue_bullets:
                block.append(Paragraph(f"• {_esc(bullet)}", _T["ft_li"]))
            if cue_reflection:
                block.append(Paragraph(_esc(cue_reflection), _T["meta"]))
            block.append(Spacer(1, 6))

        if q_band is not None and not grading_failed:
            block.append(Paragraph(f"Band {_round_half(q_band):.1f}", _T["q_bnd"]))

        for warning_msg in _build_question_warnings(fb):
            block.append(Paragraph(_esc(warning_msg), _T["note_vn"]))

        if status_message:
            block.append(Paragraph(_esc(status_message), _T["note_vn"]))

        # Transcript block
        if transcript:
            block.append(Paragraph("BẢN GHI LỜI NÓI", _T["lbl"]))
            block.append(Paragraph(_esc(transcript), _T["trans"]))
            block.append(Spacer(1, 8))
        elif not response:
            block.append(Paragraph("Chưa có câu trả lời.", _T["no_rsp"]))

        # Structured grammar errors (LanguageTool) — mode-independent, sits below
        # the transcript (parity with result.html line 616).
        block.extend(_build_grammar_section(fb))

        # ── Practice mode: coaching-focused feedback sections ──────────────────
        if is_practice_fb and fb:
            # Strengths
            strengths = fb.get("strengths") or []
            if strengths:
                block.append(Paragraph("ĐIỂM MẠNH", _T["lbl"]))
                for s in strengths:
                    block.append(Paragraph(f"• {_esc(s)}", _T["ft_li"]))
                block.append(Spacer(1, 6))

            # Grammar Issues
            grammar = fb.get("grammar_issues") or []
            if grammar:
                block.append(Paragraph("LỖI NGỮ PHÁP", _T["lbl"]))
                for g in grammar:
                    block.append(Paragraph(f"• {_esc(g)}", _T["ft_li"]))
                block.append(Spacer(1, 6))

            # Vocabulary Issues
            vocab = fb.get("vocabulary_issues") or []
            if vocab:
                block.append(Paragraph("LỖI TỪ VỰNG", _T["lbl"]))
                for v in vocab:
                    block.append(Paragraph(f"• {_esc(v)}", _T["ft_li"]))
                block.append(Spacer(1, 6))

            # Pronunciation Issues
            pronun = fb.get("pronunciation_issues") or []
            if pronun:
                block.append(Paragraph("LUYỆN PHÁT ÂM — GỢI Ý CHUNG", _T["lbl"]))
                for p in pronun:
                    block.append(Paragraph(f"• {_esc(p)}", _T["ft_li"]))
                block.append(Spacer(1, 6))

            # Corrections
            corrections = fb.get("corrections") or []
            if corrections:
                block.append(Paragraph("SỬA LỖI", _T["lbl"]))
                for c in corrections:
                    orig  = _esc(c.get("original", ""))
                    fixed = _esc(c.get("corrected", ""))
                    expl  = _esc(c.get("explanation", ""))
                    if orig:
                        block.append(Paragraph(f"✗ {orig}", _T["corr_orig"]))
                    if fixed:
                        block.append(Paragraph(f"✓ {fixed}", _T["corr_fix"]))
                    if expl:
                        block.append(Paragraph(expl, _T["corr_exp"]))
                    block.append(Spacer(1, 4))
                block.append(Spacer(1, 2))

            # Sample Answer
            sample = fb.get("sample_answer") or ""
            if sample:
                block.append(Paragraph("CÂU TRẢ LỜI MẪU", _T["lbl"]))
                block.append(Paragraph(_esc(sample), _T["impr"]))
                block.append(Spacer(1, 6))

        # ── Test mode: IELTS 4-criteria feedback ───────────────────────────────
        elif fb and not is_practice_fb:
            # Criterion feedback texts
            for band_key, fb_key, full_name, abbrev in _CRITERIA:
                fb_text = fb.get(fb_key) or ""
                if fb_text:
                    block.append(Paragraph(f"{abbrev} — {full_name}", _T["lbl"]))
                    block.append(Paragraph(_esc(fb_text), _T["cr_fb"]))
                    block.append(Spacer(1, 6))

            # Strengths
            strengths = fb.get("strengths") or []
            if strengths:
                block.append(Paragraph("ĐIỂM MẠNH", _T["lbl"]))
                for s in strengths:
                    block.append(Paragraph(f"• {_esc(s)}", _T["ft_li"]))
                block.append(Spacer(1, 6))

            # Improvements
            improvements = fb.get("improvements") or []
            if improvements:
                block.append(Paragraph("CẦN CẢI THIỆN", _T["lbl"]))
                for imp in improvements:
                    block.append(Paragraph(f"• {_esc(imp)}", _T["ft_li"]))
                block.append(Spacer(1, 6))

            # Band 7+ model answer
            improved = fb.get("improved_response") or ""
            if improved:
                block.append(Paragraph("BÀI NÓI MẪU BAND 7+", _T["lbl"]))
                block.append(Paragraph(_esc(improved), _T["impr"]))
                block.append(Spacer(1, 6))

        # Pronunciation pills + phoneme drill-down — mode-independent, at the end
        # of the question block (parity with result.html _buildPronBlock).
        pills = _build_pronunciation_pills(response)
        block.extend(pills)
        if not pills:
            block.extend(_build_not_sampled_note(response, fb, is_practice_fb))
        block.extend(_build_phoneme_section(response))

        blocks.extend(block)

    return blocks


# ── Utilities ──────────────────────────────────────────────────────────────────

def _parse_cue_card(q: dict) -> tuple[list[str], str]:
    """Extract deduplicated Part 2 cue-card bullets and reflection string.

    Legacy rows missing these fields return ([], ""). Handles JSON-encoded
    lists defensively so PDF export matches the web result card."""
    raw_bullets = q.get("cue_card_bullets")
    if isinstance(raw_bullets, str):
        try:
            raw_bullets = json.loads(raw_bullets)
        except (json.JSONDecodeError, TypeError):
            raw_bullets = None
    bullets: list[str] = []
    if isinstance(raw_bullets, list):
        cleaned = (str(item).strip() for item in raw_bullets if item is not None)
        bullets = list(dict.fromkeys(b for b in cleaned if b))
    reflection = str(q.get("cue_card_reflection") or "").strip()
    return bullets, reflection


def _parse_feedback(raw) -> dict | None:
    """Parse the `feedback` column which may be a JSON string or already a dict."""
    if not raw:
        return None
    if isinstance(raw, dict):
        return raw
    try:
        return json.loads(raw)
    except (json.JSONDecodeError, TypeError):
        return None


def _fmt_date(dt_str: str | None) -> str:
    """Format an ISO timestamp as its Vietnam calendar day, e.g. '06/04/2026'."""
    if not dt_str:
        return "—"
    day = vn_day(dt_str)
    return day.strftime("%d/%m/%Y") if day is not None else dt_str[:10]
