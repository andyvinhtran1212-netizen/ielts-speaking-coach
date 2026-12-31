"""services/content_import_service.py — Sprint 19.1C content import.

Parses an uploaded Markdown-with-YAML-frontmatter file into a structured
content item for the writing_tips store, and validates it per content_type
(see docs/clusters/19_x/content_format_v1.md — the authoring contract).

Design: parse + validate + payload-build are PURE functions (no DB, no
auth) so they unit-test trivially. The router (admin_writing_tips.py) owns
the supabase upsert + auth, mirroring how the other writing routers keep
DB calls inline.

Frontmatter parsing uses pyyaml (already a dependency) + a manual fence
split — `python-frontmatter` is NOT installed, and a hand-rolled split
keeps us zero-new-dep (Pattern #15 / #42 correction to the commission's
library guess).
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field
from typing import Any, Optional

import yaml

from services import reading_explanation_lint, reading_solution
from services.listening_test_grader import normalize_answer
from services.mock_response_policy import ResponsePolicyError, policy_answer_matches, validate_response_policy

CONTENT_TYPES = ("tip", "knowledge", "sample", "outline")
TASK_TYPES    = ("task_1", "task_2", "both")

_COMMON_KEYS  = {"content_type", "title", "slug", "task_type",
                 "category", "published", "display_order"}
_SAMPLE_KEYS  = {"target_band", "word_count", "prompt_id"}
_OUTLINE_KEYS = {"structure"}
_TYPE_KEYS    = _SAMPLE_KEYS | _OUTLINE_KEYS

# ── Sprint 20.1 — Reading module (cluster 20.x) ───────────────────────
# L1 vocab-reading passages reuse this service's frontmatter splitter +
# slugify, with their own parse/validate/build (reading keeps its OWN
# tables — reading_passages — per the cluster 20.0 Discovery watch-item;
# this is NOT routed into writing_tips). L2/L3 structured question import
# is a separate pipeline (Sprints 20.3/20.5), not handled here.
READING_CONTENT_TYPES = ("reading_passage_l1", "reading_skill_exercise", "reading_full_test")
DIFFICULTY_LEVELS     = ("foundation", "intermediate", "advanced")
SKILL_TAGS            = ("skimming", "scanning", "detail", "main_idea",
                         "inference", "vocabulary_in_context",
                         "reference_cohesion", "writer_view_TFNG")
# Sprint 20.3 — content_type → reading_passages.library mapping.
# Sprint 20.5 — L3 full-test pipeline now LIVE.
_LIBRARY_BY_CONTENT_TYPE = {
    "reading_passage_l1":     "l1_vocab",
    "reading_skill_exercise": "l2_skill",
    "reading_full_test":      "l3_test",
}
# Sprint 20.5 — L3 module enum (Academic ships now; General Training = Phase B).
READING_TEST_MODULES = ("academic", "general_training")
# Sprint 20.2 — the question types L1 light-comprehension Qs may author
# (the DB CHECK in mig 086 allows the full IELTS set; the AUTHORING subset
# is restricted to the whitelist here, matching reading_content_format_v2.md).
#
# Sprint 20.14b — Phase B unlock: the 7 missing IELTS reading types
# join the whitelist. AVR-READ-002 seed exercises them; v2 spec §4.2 +
# §4.3 document the per-type authoring shape and grader semantics.
#   • mcq_multi               — choose N of M; answer is a list of labels
#   • matching_information    — pick paragraph letter (A–H of passage)
#   • matching_features       — match statement to feature A–E (with bank)
#   • matching_sentence_endings — match beginning to ending A–G (with bank)
#   • flow_chart_completion   — gap-fill in a vertical chain of boxes
#   • diagram_label_completion — gap-fill on a labeled diagram
# `summary_completion` keeps the same enum tag for BOTH the no-word-bank
# (§2A.10) and the with-word-bank (§2A.11) variants; the distinguishing
# signal is the presence of authored `options:` (word bank present ⇒
# word-bank variant). See §4.2 of the v2 spec.
READING_QUESTION_TYPES_PHASE1 = (
    "mcq_single", "true_false_not_given", "yes_no_not_given",
    "sentence_completion", "summary_completion", "notes_completion",
    "table_completion", "form_completion", "short_answer", "matching_headings",
    # Sprint 20.14b — Phase B types added:
    "mcq_multi", "matching_information", "matching_features",
    "matching_sentence_endings", "flow_chart_completion",
    "diagram_label_completion",
)
# Sprint 20.6.6 — question types that render a labelled-choice list and
# therefore REQUIRE author-level `options: [{label, text}, …]`. Other types
# (T/F/NG, Y/N/NG, *_completion without word bank, short_answer, matching_
# information) carry implied or free-text answers and don't need `options`.
# `matching_information` is the outlier in the matching family — its
# "options" are the paragraphs of the passage itself, identified by
# label inline, so the question doesn't author a separate bank.
_READING_QUESTION_TYPES_REQUIRE_OPTIONS = (
    "mcq_single", "matching_headings",
    # Sprint 20.14b — Phase B types with shared option banks:
    "mcq_multi", "matching_features", "matching_sentence_endings",
)
_READING_CANONICAL_BINARY_ANSWERS: dict[str, tuple[str, str, str]] = {
    "true_false_not_given": ("TRUE", "FALSE", "NOT GIVEN"),
    "yes_no_not_given":     ("YES", "NO", "NOT GIVEN"),
}

_READING_AUTHORED_INSTRUCTION_FIELDS = ("instruction", "word_limit")

_SLUG_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
_SUMMARY_GAP_RE = re.compile(r"\{\{\s*(\d+)\s*\}\}")
_UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-"
                      r"[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
# Opening fence must be the very first line; body is everything after the
# closing fence.
_FRONTMATTER_RE = re.compile(r"^﻿?---[ \t]*\r?\n(.*?)\r?\n---[ \t]*\r?\n?(.*)$", re.DOTALL)

MAX_BODY_CHARS = 50_000


class FrontmatterError(Exception):
    """Raised when the file has no parseable YAML frontmatter block."""


@dataclass
class ParsedContent:
    content_type:  Optional[str]
    title:         Optional[str]
    slug:          Optional[str]
    task_type:     Optional[str]
    category:      Optional[str]
    published:     bool
    display_order: int
    body_markdown: str
    type_data:     dict = field(default_factory=dict)
    raw_frontmatter: dict = field(default_factory=dict)

    def as_preview(self) -> dict:
        """Flat dict for the admin import preview (frontmatter table +
        body). type_data is surfaced inline so the preview shows the
        per-type extras too."""
        return {
            "content_type":  self.content_type,
            "title":         self.title,
            "slug":          self.slug,
            "task_type":     self.task_type,
            "category":      self.category,
            "published":     self.published,
            "display_order": self.display_order,
            "type_data":     self.type_data,
            "body_markdown": self.body_markdown,
        }


def slugify(text: str) -> str:
    """ASCII URL slug from a (possibly Vietnamese) title — no external dep.

    đ/Đ don't decompose under NFKD, so map them first; then strip combining
    accents, lowercase, and collapse non-alphanumerics to single hyphens.
    Shared with the admin tips router (imported there as _slugify)."""
    s = (text or "").strip().lower()
    s = s.replace("đ", "d")
    s = unicodedata.normalize("NFKD", s)
    s = "".join(c for c in s if not unicodedata.combining(c))
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")
    return s or "tip"


def _split_frontmatter(text: str) -> tuple[dict, str]:
    """Split a Markdown file into (frontmatter dict, stripped body).

    Shared by the writing-tips parser and the Sprint 20.1 reading-passage
    parser. Raises FrontmatterError when no parseable YAML frontmatter
    block exists at the top of the file."""
    m = _FRONTMATTER_RE.match(text or "")
    if not m:
        raise FrontmatterError(
            "Không tìm thấy frontmatter YAML. File phải bắt đầu bằng '---' "
            "rồi tới các trường, rồi '---', rồi nội dung."
        )

    raw_yaml, body = m.group(1), m.group(2)
    try:
        fm = yaml.safe_load(raw_yaml) or {}
    except yaml.YAMLError as exc:
        raise FrontmatterError(f"Frontmatter YAML không hợp lệ: {exc}")
    if not isinstance(fm, dict):
        raise FrontmatterError("Frontmatter phải là các cặp key: value.")

    return fm, (body or "").strip()


def written_frontmatter(text: str) -> dict:
    """Cùng khối YAML nhưng mọi giá trị giữ nguyên chữ trong tệp (BaseLoader không đổi kiểu)."""
    m = _FRONTMATTER_RE.match(text or "")
    raw = yaml.load(m.group(1), Loader=yaml.BaseLoader) if m else {}  # noqa: S506 - BaseLoader chỉ tạo str/list/dict
    return raw if isinstance(raw, dict) else {}


def text_drift(value: Any, raw: Any) -> Optional[str]:
    """Câu báo khi YAML đã đổi ô chữ thành thứ khác với chữ tác giả viết; None = còn nguyên.

    `9:30` thành 570, `1.50` thành 1.5, `no` thành False. Số nguyên viết thường
    (`1990`) đổi lại đúng chữ cũ nên vẫn hợp lệ.
    """
    if isinstance(value, str):
        return None
    if isinstance(value, (dict, list)):
        return "bị đọc thành một nhóm, không phải chữ. Đặt cả câu trong dấu nháy"
    written = "" if raw is None else str(raw).strip()
    if value is None and not written:
        return None                         # ô trống: các luật "thiếu ..." lo
    if type(value) in (int, float) and str(value) == written:
        return None
    return f'viết là {written} nhưng bị đọc thành {value}. Đặt trong dấu nháy: "{written}"'


def _published_error(fm: dict) -> list[dict]:
    """`published: "false"` là chuỗi khác rỗng, bool() biến nó thành ĐĂNG."""
    value = fm.get("published")
    if value is None or isinstance(value, bool):
        return []
    return [{"field": "published", "message":
             f"published phải là true hoặc false, không đặt trong dấu nháy; nhận {value!r}."}]


def _display_order_error(fm: dict) -> list[dict]:
    """Reject non-integer display_order instead of silently coercing to 0 (1315)."""
    value = fm.get("display_order")
    if value is None:
        return []
    if isinstance(value, bool):
        return [{"field": "display_order", "message":
                 f"display_order phải là số nguyên; nhận {value!r}."}]
    if isinstance(value, int):
        return []
    if isinstance(value, str):
        if re.fullmatch(r"-?\d+", value.strip()):
            return []
    return [{"field": "display_order", "message":
             f"display_order phải là số nguyên; nhận {value!r}."}]


def parse_markdown_with_frontmatter(text: str) -> ParsedContent:
    """Split frontmatter + body, then route type-specific keys into
    type_data. Raises FrontmatterError when no frontmatter block exists."""
    fm, body = _split_frontmatter(text)

    # `display_order: ""` means "left blank", like a bare `display_order:`. Settled
    # here so preview, update payload and coercion cannot read it as an explicit 0.
    order = fm.get("display_order")
    if isinstance(order, str) and not order.strip():
        fm["display_order"] = None

    type_data = {k: fm[k] for k in _TYPE_KEYS if k in fm}

    return ParsedContent(
        content_type  = _as_str(fm.get("content_type")),
        title         = _as_str(fm.get("title")),
        slug          = _as_str(fm.get("slug")),
        task_type     = _as_str(fm.get("task_type")),
        category      = _as_str(fm.get("category")),
        published     = bool(fm.get("published", False)),
        display_order = _as_int(fm.get("display_order", 0)),
        body_markdown = body,
        type_data     = type_data,
        raw_frontmatter = fm,
    )


def validate_content(p: ParsedContent) -> list[dict]:
    """Return a list of {field, message} errors. Empty list = valid."""
    errors: list[dict] = []

    def err(fieldname: str, message: str) -> None:
        errors.append({"field": fieldname, "message": message})

    # ── Common fields ──
    errors.extend(_published_error(p.raw_frontmatter))
    errors.extend(_display_order_error(p.raw_frontmatter))
    if p.content_type not in CONTENT_TYPES:
        err("content_type", f"Phải là một trong: {', '.join(CONTENT_TYPES)}.")
    if not p.title or len(p.title) < 2:
        err("title", "Bắt buộc, tối thiểu 2 ký tự.")
    elif len(p.title) > 200:
        err("title", "Tối đa 200 ký tự.")
    if p.task_type not in TASK_TYPES:
        err("task_type", f"Phải là một trong: {', '.join(TASK_TYPES)}.")
    if not p.body_markdown:
        err("body_markdown", "Nội dung không được để trống.")
    elif len(p.body_markdown) > MAX_BODY_CHARS:
        err("body_markdown", f"Nội dung vượt quá {MAX_BODY_CHARS} ký tự.")
    if p.slug and not _SLUG_RE.match(p.slug):
        err("slug", "Chỉ gồm chữ thường a–z, số 0–9 và dấu gạch ngang.")
    if p.category and len(p.category) > 80:
        err("category", "Tối đa 80 ký tự.")

    # ── Type-specific ──
    if p.content_type == "sample":
        tb = p.type_data.get("target_band")
        if not isinstance(tb, (int, float)) or isinstance(tb, bool) or not (0 <= tb <= 9):
            err("target_band", "Bài mẫu cần target_band là số từ 0 đến 9.")
        wc = p.type_data.get("word_count")
        if not isinstance(wc, int) or isinstance(wc, bool) or wc <= 0:
            err("word_count", "Bài mẫu cần word_count là số nguyên dương.")
        pid = p.type_data.get("prompt_id")
        if pid is not None and not (isinstance(pid, str) and _UUID_RE.match(pid)):
            err("prompt_id", "prompt_id phải là UUID hợp lệ (hoặc bỏ trống).")

    elif p.content_type == "outline":
        structure = p.type_data.get("structure")
        if not isinstance(structure, list) or not structure:
            err("structure", "Dàn bài cần 'structure' là danh sách các mục.")
        else:
            for i, item in enumerate(structure):
                if not isinstance(item, dict) or not item.get("heading"):
                    err("structure", f"Mục #{i + 1} thiếu 'heading'.")
                elif not isinstance(item.get("points"), list):
                    err("structure", f"Mục #{i + 1} cần 'points' là danh sách.")

    return errors


def build_db_payload(p: ParsedContent, slug: str, *, existing: bool = False) -> dict:
    """Map a validated ParsedContent to a writing_tips row payload.

    `created_by` is stamped by the router on INSERT only (preserved on update).
    When updating an existing slug (1315, D-1742), omitting or leaving
    `published` / `display_order` blank drops the key from the UPDATE payload so
    the DB keeps its live value instead of hiding the tip or resetting order.
    Explicit `false` and `0` are still written.
    """
    payload = {
        "content_type":  p.content_type,
        "title":         p.title,
        "slug":          slug,
        "task_type":     p.task_type,
        "category":      p.category,
        "body_markdown": p.body_markdown,
        "type_data":     p.type_data,
    }
    if not existing or p.raw_frontmatter.get("published") is not None:
        payload["published"] = p.published
    if not existing or p.raw_frontmatter.get("display_order") is not None:
        payload["display_order"] = p.display_order
    return payload


# ── Sprint 20.1/20.3 — Reading-module passage import (L1 + L2) ───────
# Single parser + validator + builder for both L1 vocab passages
# (`reading_passage_l1` → library='l1_vocab') and L2 skill-practice
# exercises (`reading_skill_exercise` → library='l2_skill'). L1 and L2
# differ only by the required `skill_focus` field and the derived
# library — everything else (title, slug, body, glossary, questions,
# image) is shared. Lands in reading_passages, NOT writing_tips (reading
# keeps its own tables per the cluster 20.0 Discovery watch-item).
# The router (admin_reading.py) owns the supabase upsert + auth.


@dataclass
class ParsedReadingPassage:
    content_type:      Optional[str]
    title:             Optional[str]
    slug:              Optional[str]
    difficulty_level:  Optional[str]
    topic_tags:        list
    image_url:         Optional[str]
    glossary:          list
    word_count:        Optional[int]
    estimated_minutes: Optional[int]
    published:         bool
    body_markdown:     str
    skill_focus:       Optional[str] = None
    translation_vi:    Optional[str] = None   # full Vietnamese passage translation
    # reading-l1l2-grammar-toggle — list of grammar points, each a dict
    # {point, example, analysis, review, tip}. Rides metadata JSONB (Pattern
    # #15), same as translation_vi. Empty when the content doesn't author it.
    grammar_focus:     list = field(default_factory=list)
    questions:         list = field(default_factory=list)
    raw_frontmatter:   dict = field(default_factory=dict)
    written_frontmatter: dict = field(default_factory=dict)   # chữ gốc trong tệp

    @property
    def library(self) -> Optional[str]:
        """Derived `reading_passages.library` value (None when the
        content_type is unrecognised — validate flags that separately)."""
        return _LIBRARY_BY_CONTENT_TYPE.get(self.content_type or "")

    def as_preview(self) -> dict:
        """Flat dict for the admin import preview. library is derived from
        content_type so the preview matches the committed row."""
        return {
            "content_type":      self.content_type,
            "library":           self.library,
            "title":             self.title,
            "slug":              self.slug,
            "difficulty_level":  self.difficulty_level,
            "topic_tags":        self.topic_tags,
            "image_url":         self.image_url,
            "glossary":          self.glossary,
            "skill_focus":       self.skill_focus,
            "word_count":        self.word_count,
            "estimated_minutes": self.estimated_minutes,
            "published":         self.published,
            "question_count":    len(self.questions),
            "body_markdown":     self.body_markdown,
            "translation_vi":    self.translation_vi,   # dry-run preview confirms capture
            "grammar_focus":     self.grammar_focus,    # dry-run preview confirms capture
        }


def parse_reading_passage(text: str) -> ParsedReadingPassage:
    """Parse a reading passage (L1 vocab OR L2 skill-exercise) — Markdown +
    YAML frontmatter. Raises FrontmatterError when no frontmatter block
    exists. glossary/questions/skill_focus are pulled here; shape
    validation is deferred to validate_reading_passage (which reads
    raw_frontmatter to flag non-list glossary/questions)."""
    fm, body = _split_frontmatter(text)
    raw_glossary = fm.get("glossary")
    raw_questions = fm.get("questions")

    return ParsedReadingPassage(
        content_type      = _as_str(fm.get("content_type")),
        title             = _as_str(fm.get("title")),
        slug              = _as_str(fm.get("slug")),
        difficulty_level  = _as_str(fm.get("difficulty_level")),
        topic_tags        = _as_str_list(fm.get("topic_tags")),
        image_url         = _as_str(fm.get("image_url")),
        glossary          = raw_glossary if isinstance(raw_glossary, list) else [],
        word_count        = _as_opt_int(fm.get("word_count")),
        estimated_minutes = _as_opt_int(fm.get("estimated_minutes")),
        published         = bool(fm.get("published", False)),
        body_markdown     = body,
        skill_focus       = _as_str(fm.get("skill_focus")),
        translation_vi    = _as_str(fm.get("translation_vi")),
        grammar_focus     = _as_grammar_focus(fm.get("grammar_focus")),
        questions         = raw_questions if isinstance(raw_questions, list) else [],
        raw_frontmatter   = fm,
        written_frontmatter = written_frontmatter(text),
    )


def validate_reading_passage(p: ParsedReadingPassage) -> list[dict]:
    """Return a list of {field, message} errors. Empty list = valid."""
    errors: list[dict] = []

    def err(fieldname: str, message: str) -> None:
        errors.append({"field": fieldname, "message": message})

    errors.extend(_published_error(p.raw_frontmatter))
    if p.content_type not in READING_CONTENT_TYPES:
        err("content_type", f"Phải là một trong: {', '.join(READING_CONTENT_TYPES)}.")
    if not p.title or len(p.title) < 2:
        err("title", "Bắt buộc, tối thiểu 2 ký tự.")
    elif len(p.title) > 200:
        err("title", "Tối đa 200 ký tự.")
    if not p.body_markdown:
        err("body_markdown", "Nội dung không được để trống.")
    elif len(p.body_markdown) > MAX_BODY_CHARS:
        err("body_markdown", f"Nội dung vượt quá {MAX_BODY_CHARS} ký tự.")
    if p.slug and not _SLUG_RE.match(p.slug):
        err("slug", "Chỉ gồm chữ thường a–z, số 0–9 và dấu gạch ngang.")
    if p.difficulty_level is not None and p.difficulty_level not in DIFFICULTY_LEVELS:
        err("difficulty_level",
            f"Phải là một trong: {', '.join(DIFFICULTY_LEVELS)} (hoặc bỏ trống).")
    if p.image_url is not None and not p.image_url.startswith(("http://", "https://")):
        err("image_url", "image_url phải là URL hợp lệ (http/https).")

    # Sprint 20.3 — skill_focus rules differ by content type. Required for L2
    # skill-practice exercises (it's the primary skill the exercise targets);
    # ignored/optional for L1. Either way, if present it must be a valid D2 tag.
    if p.content_type == "reading_skill_exercise":
        if not p.skill_focus:
            err("skill_focus",
                f"Bài luyện kỹ năng (L2) bắt buộc 'skill_focus' "
                f"(một trong: {', '.join(SKILL_TAGS)}).")
        elif p.skill_focus not in SKILL_TAGS:
            err("skill_focus", f"Phải là một trong: {', '.join(SKILL_TAGS)}.")
    elif p.skill_focus is not None and p.skill_focus not in SKILL_TAGS:
        err("skill_focus", f"Phải là một trong: {', '.join(SKILL_TAGS)} (hoặc bỏ trống).")

    # glossary (optional) — list of {term, definition}. Read raw so a
    # non-list value is flagged rather than silently coerced to [].
    raw_glossary = p.raw_frontmatter.get("glossary")
    if raw_glossary is not None:
        if not isinstance(raw_glossary, list):
            err("glossary", "glossary phải là danh sách các mục {term, definition}.")
        else:
            for i, item in enumerate(raw_glossary):
                if not isinstance(item, dict) or not item.get("term") or not item.get("definition"):
                    err("glossary", f"Mục glossary #{i + 1} cần 'term' và 'definition'.")

            errors.extend(_glossary_drift(raw_glossary, p.written_frontmatter.get("glossary")))

    # Light comprehension questions (optional). Read raw so a non-list is flagged.
    raw_questions = p.raw_frontmatter.get("questions")
    if raw_questions is not None:
        errors.extend(validate_reading_questions(raw_questions))
        errors.extend(reading_question_drift(raw_questions, p.written_frontmatter.get("questions")))

    return errors


def _reading_response_policy(question: dict) -> dict:
    policy = validate_response_policy(question["response_policy"])
    primary = question.get("answer")
    candidates = primary if isinstance(primary, list) else [primary]
    if not candidates or any(not isinstance(value, str) or not policy_answer_matches(value, policy) for value in candidates):
        raise ResponsePolicyError("Accepted forms disagree with the authored answer key")
    if question.get("question_type") == "mcq_multi" and policy["kind"] != "option_id":
        raise ResponsePolicyError("Multi-select requires stable option_id policy")
    return policy


def _reading_paragraph_labels(labels: Any) -> list[str]:
    if not isinstance(labels, list) or not labels or any(
        not isinstance(label, str) or not label.strip() for label in labels
    ):
        raise ValueError("'paragraph_labels:' phải là danh sách không rỗng các chuỗi không rỗng.")
    return labels.copy()


def _is_valid_reading_option_list(opts: Any) -> bool:
    return (
        isinstance(opts, list)
        and bool(opts)
        and all(
            isinstance(opt, dict) and _as_str(opt.get("label")) and _as_str(opt.get("text"))
            for opt in opts
        )
    )


def _reading_option_signature(opts: list[dict]) -> list[tuple[str, str]]:
    return [
        (normalize_answer(_as_str(opt.get("label")) or ""), _as_str(opt.get("text")) or "")
        for opt in opts
    ]


_GROUPED_COUNT_WORD_RE = re.compile(r"\b(TWO|THREE)\b", flags=re.IGNORECASE)
_CHOOSE_COUNT_INSTR_RE = re.compile(r"\bchoose\s+(?:two|three)\b", flags=re.IGNORECASE)
_NON_WORD_RE = re.compile(r"[\W_]+", flags=re.UNICODE)


def _normalize_grouped_prompt(prompt: str) -> str:
    return _NON_WORD_RE.sub("", prompt.casefold())


def _has_nonempty_options(fingerprint: tuple[tuple[str, str], ...]) -> bool:
    return bool(fingerprint) and any(lbl or txt for lbl, txt in fingerprint)


def _validate_grouped_reading_mcq(questions: list, err) -> None:
    """Rules 2 & 3 (READING-CHOOSE-KEY-GATE-1 / D-1298, full-test only).

    Converts flat author rows into the DB row shape expected by
    ``reading_test_grader.collect_answer_key`` so grouping detection reuses
    the grader's exact rule without duplicating it.
    """
    from services.reading_test_grader import collect_answer_key

    db_rows: list[dict[str, Any]] = []
    by_qnum: dict[int, dict[str, Any]] = {}
    for q in questions:
        if not isinstance(q, dict):
            continue
        qn = q.get("q_num")
        if not isinstance(qn, int) or isinstance(qn, bool) or qn <= 0:
            continue
        if qn in by_qnum:
            continue
        opts = q.get("options")
        ans = q.get("answer")
        alts = q.get("alternatives")
        payload = {"options": opts} if isinstance(opts, list) else {}
        if isinstance(ans, dict):
            answer_blob: dict[str, Any] = {}
        else:
            answer_blob = {
                "answer": ans,
                "alternatives": alts if isinstance(alts, list) else [],
            }
        by_qnum[qn] = q
        db_rows.append({
            "q_num": qn,
            "passage_id": "_validate_passage",
            "question_type": q.get("question_type"),
            "prompt": q.get("prompt") if isinstance(q.get("prompt"), str) else "",
            "payload": payload,
            "answer": answer_blob,
            "skill_tag": q.get("skill_tag"),
            "explanation": q.get("explanation"),
        })

    if not db_rows:
        return

    ordered = sorted(collect_answer_key(db_rows), key=lambda item: item["q_num"])

    # Rule 3: grouped mcq_single runs must not have duplicate normalized keys.
    groups: dict[str, list[dict[str, Any]]] = {}
    for item in ordered:
        gk = item.get("group_key")
        if gk:
            groups.setdefault(gk, []).append(item)

    for items in groups.values():
        qnums = [item["q_num"] for item in items]
        seen_norm: set[str] = set()
        dup_display: list[str] = []
        for item in items:
            raw_ans = item.get("answer")
            if not isinstance(raw_ans, str):
                continue
            norm = normalize_answer(raw_ans)
            if not norm:
                continue
            if norm in seen_norm:
                dup_display.append(raw_ans.strip())
            else:
                seen_norm.add(norm)
        if dup_display:
            dup_str = ", ".join(dict.fromkeys(dup_display))
            err(
                f"Câu {qnums[0]}–{qnums[-1]}: nhóm câu chọn nhiều (mcq_single gộp) bị trùng "
                f"đáp án ({dup_str}); mỗi câu trong nhóm phải có một đáp án khác nhau."
            )

    def _prompt_of(qn: int) -> str:
        raw = by_qnum[qn].get("prompt")
        return raw if isinstance(raw, str) else ""

    def _instr_of(qn: int) -> str:
        raw = by_qnum[qn].get("instruction")
        return raw if isinstance(raw, str) else ""

    shown_instr: dict[int, str] = {}

    def _pair_flagged(a: dict[str, Any], b: dict[str, Any]) -> bool:
        prompt_a = _prompt_of(a["q_num"])
        prompt_b = _prompt_of(b["q_num"])
        instr_a = _instr_of(a["q_num"])
        instr_b = _instr_of(b["q_num"])
        norm_a = _normalize_grouped_prompt(prompt_a)
        norm_b = _normalize_grouped_prompt(prompt_b)
        same_prompt_with_count = (
            bool(norm_a)
            and norm_a == norm_b
            and bool(_GROUPED_COUNT_WORD_RE.search(f"{prompt_a} {prompt_b} {instr_a} {instr_b}"))
        )
        choose_in_instr = (
            bool(_CHOOSE_COUNT_INSTR_RE.search(shown_instr[a["q_num"]]))
            and bool(_CHOOSE_COUNT_INSTR_RE.search(shown_instr[b["q_num"]]))
        )
        return same_prompt_with_count or choose_in_instr

    # Rule 2: ungrouped consecutive mcq_single rows sharing identical options
    # that carry TWO/THREE grouping signals.
    idx = 0
    while idx < len(ordered):
        first = ordered[idx]
        if (
            first.get("question_type") != "mcq_single"
            or first.get("group_key")
            or not _has_nonempty_options(first.get("_options") or ())
        ):
            idx += 1
            continue
        end = idx + 1
        while end < len(ordered):
            cur = ordered[end]
            prev = ordered[end - 1]
            if (
                cur.get("question_type") != "mcq_single"
                or cur.get("group_key")
                or cur.get("q_num") != prev["q_num"] + 1
                or cur.get("_options") != first.get("_options")
            ):
                break
            end += 1
        run = ordered[idx:end]
        idx = end
        if len(run) < 2:
            continue

        # The exam room shows a row without its own instruction under the one
        # above it (readingDisplayQuestionRuns), so it carries down the run.
        current = ""
        for item in run:
            current = _instr_of(item["q_num"]).strip() or current
            shown_instr[item["q_num"]] = current

        pos = 0
        while pos < len(run) - 1:
            if not _pair_flagged(run[pos], run[pos + 1]):
                pos += 1
                continue
            sub_end = pos + 1
            while sub_end < len(run) - 1 and _pair_flagged(run[sub_end], run[sub_end + 1]):
                sub_end += 1
            sub = run[pos : sub_end + 1]
            q_first = sub[0]["q_num"]
            q_last = sub[-1]["q_num"]
            combined_text = " ".join(
                f"{_prompt_of(item['q_num'])} {_instr_of(item['q_num'])}"
                for item in sub
            )
            word_match = _GROUPED_COUNT_WORD_RE.search(combined_text)
            count_word = word_match.group(1).upper() if word_match else "TWO"
            err(
                f"Câu {q_first}–{q_last}: các câu mcq_single cùng lựa chọn chưa được gộp nhóm "
                f"chọn nhiều khi chấm; hãy ghi chữ {count_word} vào câu hỏi và để các câu giống hệt nhau "
                f"(hoặc chuyển sang mcq_multi với 'template.choose' và đáp án dạng danh sách)."
            )
            pos = sub_end + 1


# Ô chữ học viên nhìn thấy, hoặc được đem so với chữ học viên gõ.
_READING_TEXT_FIELDS = ("prompt", "answer", "instruction", "word_limit", "explanation")


def _nested_cells(value: Any, raw: Any, path: str):
    """(đường dẫn, giá trị, chữ gốc) của từng ô trong một khối lồng nhau."""
    if isinstance(value, dict) and isinstance(raw, dict):
        for key, item in value.items():
            if str(key) in raw:
                yield from _nested_cells(item, raw[str(key)], f"{path}.{key}")
    elif isinstance(value, list) and isinstance(raw, list):
        for j, (item, written) in enumerate(zip(value, raw), 1):
            yield from _nested_cells(item, written, f"{path}, ô thứ {j}")
    elif value is not None and not (isinstance(value, bool) and raw in ("true", "false")):
        yield path, value, raw


def _glossary_drift(glossary: list, written: Any) -> list[dict]:
    errors: list[dict] = []
    if not isinstance(written, list):
        return errors
    for i, (item, raw) in enumerate(zip(glossary, written), 1):
        if not isinstance(item, dict) or not isinstance(raw, dict):
            continue
        for name in ("term", "definition"):
            if name in item and (problem := text_drift(item[name], raw.get(name))):
                errors.append({"field": "glossary", "message": f"Mục glossary #{i}: '{name}' {problem}."})
    return errors


def reading_question_drift(questions: Any, written: Any) -> list[dict]:
    """Mọi ô chữ của câu hỏi mà YAML đã đổi khác chữ tác giả viết.

    Đáp án bị đổi thì học viên gõ đúng vẫn bị chấm sai, nên phải báo lúc nhập.
    ``written`` là cùng danh sách đọc bằng BaseLoader; không có thì bỏ qua.
    """
    errors: list[dict] = []
    if not isinstance(questions, list) or not isinstance(written, list):
        return errors

    def check(label: str, name: str, value: Any, raw: Any) -> None:
        if problem := text_drift(value, raw):
            errors.append({"field": "questions", "message": f"{label}: '{name}' {problem}."})

    for i, (q, raw) in enumerate(zip(questions, written), 1):
        if not isinstance(q, dict) or not isinstance(raw, dict):
            continue
        qn = q.get("q_num")
        label = f"Câu {qn}" if type(qn) is int and qn > 0 else f"Câu hỏi #{i}"
        for name in _READING_TEXT_FIELDS:
            # Danh sách (mcq_multi) xét từng mục bên dưới; dict đã có lỗi riêng.
            # Ô để `null` là ô trống: luật "thiếu ..." lo, đừng khuyên viết "null".
            if q.get(name) is not None and not (name == "answer" and isinstance(q[name], (list, dict))):
                check(label, name, q[name], raw.get(name))
        for name in ("template", "solution"):   # bảng, đoạn tóm tắt, lời giải: học viên đọc
            for path, value, written_value in _nested_cells(q.get(name), raw.get(name), name):
                check(label, path, value, written_value)
        for name in ("answer", "alternatives"):
            values, raws = q.get(name), raw.get(name)
            if isinstance(values, list) and isinstance(raws, list):
                for j, (value, written_value) in enumerate(zip(values, raws), 1):
                    check(label, f"{name}, ô thứ {j}", value, written_value)
        options, raw_options = q.get("options"), raw.get("options")
        if isinstance(options, list) and isinstance(raw_options, list):
            for j, (option, raw_option) in enumerate(zip(options, raw_options), 1):
                if isinstance(option, dict) and isinstance(raw_option, dict):
                    for name in ("label", "text"):
                        if name in option:
                            check(label, f"options, ô thứ {j}, {name}", option[name], raw_option.get(name))
    return errors


def validate_reading_questions(questions: Any, *, full_test: bool = False) -> list[dict]:
    """Validate the `questions` block (L1 comprehension Qs, L2 exercises, L3
    per-passage Qs all share this validator). Each item must follow the FLAT
    author shape — see reading_content_format_v2.md §4. Empty list = valid
    (passages may have no comprehension Qs).

    Sprint 20.6.6 (F1+F2 — silent→loud):

    * F1 — `payload:` at the question top level and dict-valued `answer:` are
      the **nested storage shape** (what the builder produces, not what the
      author writes). The v1 spec example accidentally leaked that shape; the
      old validator let it through, and the builder silently dropped
      `payload.options` + double-nested the answer (rows that render without
      choices and never grade correctly). We now reject both **loudly** so
      content authors see the error at dry-run instead of in production.
    * F2 — `mcq_single` and `matching_headings` render a labelled-choice list;
      a missing/empty `options:` makes the question render with the prompt
      and no choices. Require `options:` for those types, and verify each
      entry is `{label, text}`.
    """
    errors: list[dict] = []

    def err(message: str) -> None:
        errors.append({"field": "questions", "message": message})

    if not isinstance(questions, list):
        err("questions phải là danh sách câu hỏi.")
        return errors

    seen_qnums: set = set()
    active_summary: tuple[str, list[dict], set[int], str, str] | None = None
    for i, q in enumerate(questions):
        label = f"Câu hỏi #{i + 1}"
        if not isinstance(q, dict):
            active_summary = None
            err(f"{label}: phải là các cặp key: value.")
            continue
        qn = q.get("q_num")
        if not isinstance(qn, int) or isinstance(qn, bool) or qn <= 0:
            err(f"{label}: cần 'q_num' là số nguyên dương.")
        elif qn in seen_qnums:
            err(f"{label}: q_num {qn} bị trùng.")
        else:
            seen_qnums.add(qn)
        qtype = q.get("question_type")
        if qtype not in READING_QUESTION_TYPES_PHASE1:
            err(f"{label}: 'question_type' phải là một trong "
                f"{', '.join(READING_QUESTION_TYPES_PHASE1)}.")
        if not _as_str(q.get("prompt")):
            err(f"{label}: thiếu 'prompt'.")

        # F1 — `payload:` at the question top level is the v1-spec nested
        # storage shape. The builder constructs `payload` itself from the
        # author's top-level `options:` / `template:`; an author-level
        # `payload:` is always a sign the file follows the wrong template
        # (and would silently drop the options).
        if "payload" in q:
            err(f"{label}: KHÔNG đặt 'payload:' ở cấp câu hỏi — đó là cấu trúc "
                "lưu trữ DB, không phải định dạng tác giả. Đặt 'options:' "
                "(và 'template:' nếu có) trực tiếp ở cấp câu hỏi. "
                "Xem reading_content_format_v2.md §4.")

        # F1 — `answer:` must be a string (or a list of strings for the
        # Phase B `mcq_multi`). A dict-valued `answer:` is the nested storage
        # shape (`{answer: "B", alternatives: []}`) and would double-nest
        # at build time, breaking every student attempt.
        ans = q.get("answer")
        ans_missing_or_nested = False
        if isinstance(ans, dict):
            ans_missing_or_nested = True
            err(f"{label}: 'answer:' phải là chuỗi (vd: answer: \"B\"), "
                "không phải dict {answer, alternatives}. Đó là cấu trúc lưu "
                "trữ DB — đặt 'alternatives:' riêng ở cấp câu hỏi. "
                "Xem reading_content_format_v2.md §4.")
        elif ans is None or (isinstance(ans, str) and not ans.strip()) or \
                (isinstance(ans, list) and not ans):
            ans_missing_or_nested = True
            err(f"{label}: thiếu 'answer'.")
        elif qtype == "mcq_multi" and isinstance(ans, str):
            # READING-MCQ-MULTI-STRING-1 (#164 / D-465): string answers like
            # "A, C" bypass set-equality grading in reading_test_grader.
            ans_missing_or_nested = True
            err(f"{label}: câu Choose TWO/THREE (mcq_multi) cần 'answer:' dạng danh sách, "
                'vd answer: [A, C] — không viết "A, C".')

        # `alternatives:` (when present) must be a list. The builder silently
        # coerces non-list values to []; the validator now flags this so the
        # author notices spelling/T-F shortcuts they intended to allow.
        alts = q.get("alternatives")
        if alts is not None and not isinstance(alts, list):
            err(f"{label}: 'alternatives:' phải là danh sách chuỗi "
                "(vd: [\"F\", \"false\"]); một chuỗi đơn sẽ bị bỏ qua.")
        if "response_policy" in q:
            try:
                _reading_response_policy(q)
            except ResponsePolicyError as exc:
                err(f"{label}: response_policy không hợp lệ: {exc}.")

        # These are authored display/rubric strings, not values to coerce or
        # infer from the answer key. Preserve valid text exactly in the builder.
        for field_name in _READING_AUTHORED_INSTRUCTION_FIELDS:
            if field_name in q and (
                not isinstance(q[field_name], str) or not q[field_name].strip()
            ):
                err(f"{label}: '{field_name}:' phải là chuỗi không rỗng.")
        if "paragraph_labels" in q:
            try:
                _reading_paragraph_labels(q["paragraph_labels"])
            except ValueError as exc:
                err(f"{label}: {exc}")

        # F2 — options-list questions need a non-empty `options:` of
        # {label, text} entries. (Other Phase 1 types — T/F/NG, Y/N/NG,
        # *_completion, short_answer — don't need options.)
        opts = q.get("options")
        tmpl = q.get("template")
        summary_text = tmpl.get("summary_text") if isinstance(tmpl, dict) else None
        has_summary_text = isinstance(summary_text, str) and bool(summary_text.strip())
        q_instr = _as_str(q.get("instruction")) or ""
        q_limit = (_as_str(q.get("word_limit")) or "").upper()
        effective_opts: Any = opts
        has_valid_options = False
        option_labels_display: list[str] = []
        option_labels_norm: set[str] = set()
        if qtype in _READING_QUESTION_TYPES_REQUIRE_OPTIONS:
            active_summary = None
            if not isinstance(opts, list) or not opts:
                err(f"{label}: '{qtype}' bắt buộc có 'options:' "
                    "là danh sách không rỗng các mục {label, text} ở cấp "
                    "câu hỏi. Xem reading_content_format_v2.md §4.2.")
            else:
                bad_opt = False
                for j, opt in enumerate(opts):
                    if not isinstance(opt, dict) or \
                            not _as_str(opt.get("label")) or \
                            not _as_str(opt.get("text")):
                        err(f"{label}: options[{j}] cần 'label' và 'text'.")
                        bad_opt = True
                        break  # one option-shape error per question is enough
                if not bad_opt:
                    has_valid_options = True
        elif qtype not in _READING_CANONICAL_BINARY_ANSWERS:
            in_active_summary = (
                not has_summary_text
                and active_summary is not None
                and qtype == active_summary[0]
                and isinstance(qn, int)
                and not isinstance(qn, bool)
                and qn in active_summary[2]
                and (not q_instr or q_instr == active_summary[3])
                and (not q_limit or q_limit == active_summary[4])
            )
            if in_active_summary:
                # Flowing word-bank summaries render the lead question's bank
                # for every `{{q_num}}` in the run (`FlowingCompletionRun`).
                # Reject conflicting per-gap `options` and validate answers
                # against the shared lead bank without clearing `active_summary`.
                assert active_summary is not None
                effective_opts = active_summary[1]
                has_valid_options = True
                if opts is not None and opts != [] and (
                    not _is_valid_reading_option_list(opts)
                    or _reading_option_signature(opts) != _reading_option_signature(effective_opts)
                ):
                    err(
                        f"{label}: ô trống trong nhóm tóm tắt dùng chung kho từ "
                        "của câu đầu; không khai 'options:' riêng khác với kho từ chung."
                    )
            elif _is_valid_reading_option_list(opts):
                has_valid_options = True
                if has_summary_text:
                    gap_qnums = {int(m.group(1)) for m in _SUMMARY_GAP_RE.finditer(summary_text)}
                    active_summary = (
                        (qtype, opts, gap_qnums, q_instr, q_limit)
                        if gap_qnums
                        else None
                    )
                else:
                    active_summary = None
            else:
                active_summary = None
        else:
            active_summary = None

        # READING-ANSWER-IN-OPTIONS-1 (D-244):
        # 1. Option-carrying questions: `answer` and `alternatives` must match
        #    one of the authored option `label`s under `normalize_answer` (the
        #    exact normaliser `reading_test_grader` uses). List-valued `answer`
        #    (`mcq_multi`) checks each element; string-valued `mcq_multi` is
        #    already rejected above in F1 (READING-MCQ-MULTI-STRING-1).
        # 2. T/F/NG and Y/N/NG: only the primary `answer` must belong to the
        #    canonical trio (suggesting full "NOT GIVEN"); `alternatives` may
        #    retain shorthand aliases such as "F", "NG", "Y".
        if has_valid_options:
            assert isinstance(effective_opts, list)
            option_labels_display = [_as_str(opt.get("label")) or "" for opt in effective_opts]
            option_labels_norm = {
                norm for raw_lbl in option_labels_display
                if (norm := normalize_answer(raw_lbl))
            }
            labels_joined = ", ".join(option_labels_display)
            if not ans_missing_or_nested:
                if isinstance(ans, list):
                    for item in ans:
                        if not isinstance(item, str) or normalize_answer(item) not in option_labels_norm:
                            err(f"{label}: 'answer:' chứa mục {item!r} không nằm trong "
                                f"danh sách label của 'options:' ({labels_joined}).")
                elif qtype == "mcq_multi" and isinstance(ans, str):
                    pass
                elif not isinstance(ans, str) or normalize_answer(ans) not in option_labels_norm:
                    err(f"{label}: 'answer:' ({ans!r}) không nằm trong "
                        f"danh sách label của 'options:' ({labels_joined}).")
            if isinstance(alts, list):
                for alt in alts:
                    if not isinstance(alt, str) or normalize_answer(alt) not in option_labels_norm:
                        err(f"{label}: 'alternatives:' chứa mục {alt!r} không nằm trong "
                            f"danh sách label của 'options:' ({labels_joined}).")

        if qtype in _READING_CANONICAL_BINARY_ANSWERS and not ans_missing_or_nested:
            allowed_trio = _READING_CANONICAL_BINARY_ANSWERS[qtype]
            allowed_norm = {normalize_answer(v) for v in allowed_trio}
            if not isinstance(ans, str) or normalize_answer(ans) not in allowed_norm:
                err(f"{label}: '{qtype}' cần 'answer:' là chuỗi trong dấu ngoặc kép thuộc bộ "
                    f"{', '.join(allowed_trio)} (vd: answer: \"{allowed_trio[0]}\", viết đầy đủ "
                    f"\"NOT GIVEN\", không viết tắt \"NG\"); nhận {ans!r}.")

        q_label = (
            f"Câu {qn}"
            if isinstance(qn, int) and not isinstance(qn, bool) and qn > 0
            else label
        )

        # READING-CHOOSE-KEY-GATE-1 (D-1298) Rule 1: mcq_multi with positive int
        # template.choose must have exactly that many distinct normalized answers
        # (and no duplicates). Applies to both single passages and full tests.
        raw_choose = tmpl.get("choose") if isinstance(tmpl, dict) else None
        if (
            qtype == "mcq_multi"
            and not ans_missing_or_nested
            and isinstance(ans, list)
            and isinstance(raw_choose, int)
            and not isinstance(raw_choose, bool)
            and raw_choose > 0
        ):
            norm_keys = [
                norm for item in ans
                if isinstance(item, str) and (norm := normalize_answer(item))
            ]
            distinct_keys = set(norm_keys)
            if len(distinct_keys) != raw_choose:
                err(
                    f"{q_label}: câu chọn nhiều có template.choose = {raw_choose} nhưng có "
                    f"{len(distinct_keys)} đáp án khác nhau; hãy sửa 'answer:' hoặc "
                    f"'template.choose' để khớp đúng {raw_choose} đáp án không trùng nhau."
                )
            elif len(norm_keys) != len(distinct_keys):
                err(
                    f"{q_label}: 'answer:' có đáp án bị trùng; hãy bỏ đáp án lặp lại để giữ đúng "
                    f"{raw_choose} đáp án khác nhau."
                )

        if q.get("skill_tag") not in SKILL_TAGS:
            err(f"{label}: 'skill_tag' phải là một trong "
                f"{', '.join(SKILL_TAGS)}.")

        # Phase 0.3 — the optional stepper solution (solution_steps / action
        # enum / distractor_analysis / kp_refs shape). Structural only; the
        # kp_ref → asset resolution is a separate gate (test_kp_ref_drift +
        # verify_kp_asset_drift). Prose-only solutions stay valid.
        if q.get("solution") is not None:
            for msg in reading_solution.validate_solution_structure(q["solution"], label):
                err(msg)

        # READING-CONTENT-VALIDATE-INTERNAL-TAGS-1 (#423 / D-459): reject
        # internal authoring tags and doubled single-quote artifacts in new
        # explanations and any string field inside payload.solution.
        explanation_hits = reading_explanation_lint.find_internal_markup(q.get("explanation"))
        if explanation_hits:
            joined = ", ".join(explanation_hits)
            err(f"{q_label}: trường 'explanation' còn nhãn nội bộ ({joined}), sửa trước khi nhập.")
        if isinstance(q.get("solution"), dict):
            for field_path, hits in reading_explanation_lint.lint_solution_fields(q["solution"]):
                joined = ", ".join(hits)
                err(f"{q_label}: trường '{field_path}' còn nhãn nội bộ ({joined}), sửa trước khi nhập.")

    if full_test:
        _validate_grouped_reading_mcq(questions, err)

    return errors


# render-fidelity DEBT-2026-07-20-C — the reading exam renderer inserts a
# passage `title` and a completion `template.summary_text` as PLAIN TEXT
# (textContent / createTextNode in reading-exam.js); only passage
# `body_markdown` is markdown-rendered (marked + GFM). So markdown emphasis in
# those two fields surfaces as literal '*' characters (e.g. "*Cutty Sark*").
# Strip the emphasis MARKERS at import — the source-of-truth fix — keeping the
# inner words. body_markdown is never routed through here, so its markdown is
# preserved.
_MD_BOLD_RE   = re.compile(r"\*\*([^*\n]+?)\*\*")
_MD_ITALIC_RE = re.compile(r"(?<!\*)\*([^*\n]+?)\*(?!\*)")


def _strip_inline_emphasis(s: Optional[str]) -> Optional[str]:
    """Remove markdown '**bold**' / '*italic*' MARKERS from a plain-text field,
    keeping the inner text. Lone/unpaired '*' and gap tokens ({{N}}) are left
    untouched. Returns the input unchanged when it has no paired emphasis."""
    if not s or "*" not in s:
        return s
    out = _MD_BOLD_RE.sub(r"\1", s)
    out = _MD_ITALIC_RE.sub(r"\1", out)
    return out


def build_reading_question_payloads(questions: list, passage_id: str) -> list[dict]:
    """Map validated question dicts to reading_questions row payloads. Splits
    the render-time fields (options/template → payload JSONB) from the answer
    key ({answer, alternatives} → answer JSONB) so the student fetch can strip
    the key column."""
    rows: list[dict] = []
    for i, q in enumerate(questions):
        payload: dict = {}
        for field_name in _READING_AUTHORED_INSTRUCTION_FIELDS:
            if isinstance(q.get(field_name), str) and q[field_name].strip():
                payload[field_name] = q[field_name]
        if "paragraph_labels" in q:
            payload["paragraph_labels"] = _reading_paragraph_labels(q["paragraph_labels"])
        if isinstance(q.get("options"), list):
            payload["options"] = q["options"]
        if isinstance(q.get("template"), dict):
            # DEBT-2026-07-20-C — summary_text renders as plain text; strip
            # markdown emphasis markers so they don't show up literally. Copy
            # the template so the caller's dict isn't mutated.
            tmpl = dict(q["template"])
            if isinstance(tmpl.get("summary_text"), str):
                tmpl["summary_text"] = _strip_inline_emphasis(tmpl["summary_text"])
            payload["template"] = tmpl
        # reading-rich-test-solution — the detailed "chữa bài" solution rides
        # payload.solution (Pattern #15; no schema change). Shape: {band, steps,
        # source_excerpt, vocab, paraphrase, trap_analysis, tips, skill_code}.
        if isinstance(q.get("solution"), dict) and q["solution"]:
            payload["solution"] = q["solution"]
        alternatives = q.get("alternatives")
        answer_blob = {
            "answer": q.get("answer"),
            "alternatives": alternatives if isinstance(alternatives, list) else [],
        }
        if "response_policy" in q:
            # Protected answer JSONB, never display payload; preserve the exact
            # reviewed contract for admission pinning rather than silently drop.
            answer_blob["response_policy"] = _reading_response_policy(q)
        rows.append({
            "passage_id":    passage_id,
            "q_num":         q.get("q_num"),
            "question_type": q.get("question_type"),
            "prompt":        _as_str(q.get("prompt")),
            "payload":       payload,
            "answer":        answer_blob,
            "skill_tag":     q.get("skill_tag"),
            "sub_skill":     _as_str(q.get("sub_skill")),
            "explanation":   _as_str(q.get("explanation")),
            "order_num":     i + 1,
        })
    return rows


def build_reading_passage_payload(p: ParsedReadingPassage, slug: str, *, existing: bool = False) -> dict:
    """Map a validated passage to a reading_passages row payload. library is
    DERIVED from content_type (Sprint 20.3 generalisation): L1 → 'l1_vocab',
    L2 → 'l2_skill'. The `published` bool maps to the status enum. skill_focus
    is persisted for L2 (the schema CHECK in mig 086 allows it for L1/L3 too
    but the column is L2-meaningful). `created_by` is stamped by the router on
    INSERT only.

    When updating an existing slug (1315 PR 2, D-1742), omitting or leaving
    `published` blank drops `status` from the UPDATE payload so the live status
    is preserved; explicit `false` still writes `'draft'`."""
    payload = {
        "library":           p.library,
        "slug":              slug,
        # DEBT-2026-07-20-C (Codex #814) — L1/L2 titles render via textContent
        # (reading-vocab-passage.js / reading-skill-exercise.js), so strip
        # markdown emphasis markers here too — same treatment the L3 test path
        # already gets. body_markdown is markdown-rendered → left untouched.
        "title":             _strip_inline_emphasis(p.title),
        "body_markdown":     p.body_markdown,
        "difficulty_level":  p.difficulty_level,
        "topic_tags":        p.topic_tags,
        "image_url":         p.image_url,
        "glossary":          p.glossary if isinstance(p.glossary, list) else [],
        "skill_focus":       p.skill_focus,
        "word_count":        p.word_count,
        "estimated_minutes": p.estimated_minutes,
    }
    if not existing or (getattr(p, "raw_frontmatter", None) or {}).get("published") is not None:
        payload["status"] = "published" if p.published else "draft"
    # Full Vietnamese translation + grammar_focus live in the metadata JSONB (no
    # schema change — reading_passages.metadata is the catch-all, Pattern #15).
    # Built as ONE dict so a passage carrying BOTH doesn't clobber the other;
    # only written when at least one is present, so passages without either keep
    # their existing metadata untouched.
    metadata: dict = {}
    if p.translation_vi:
        metadata["translation_vi"] = p.translation_vi
    if p.grammar_focus:
        metadata["grammar_focus"] = p.grammar_focus
    if metadata:
        payload["metadata"] = metadata
    return payload


# ── small coercion helpers (YAML can hand back odd types) ─────────────


def _as_str(v: Any) -> Optional[str]:
    if v is None:
        return None
    if isinstance(v, str):
        return v.strip() or None
    return str(v)


def _as_int(v: Any) -> int:
    try:
        return int(v)
    except (TypeError, ValueError):
        return 0


def _as_opt_int(v: Any) -> Optional[int]:
    """int or None (None preserved — distinguishes 'absent' from 0)."""
    if v is None:
        return None
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def _as_str_list(v: Any) -> list:
    """Coerce a YAML scalar/sequence into a list of non-empty strings."""
    if isinstance(v, list):
        return [str(x).strip() for x in v if str(x).strip()]
    if isinstance(v, str) and v.strip():
        return [v.strip()]
    return []


# reading-l1l2-grammar-toggle — known keys of one grammar point. `point` is the
# only required field (an entry without a concept title is meaningless and is
# dropped); the rest are optional strings the UI hides when absent.
_GRAMMAR_FOCUS_KEYS = ("point", "example", "analysis", "review", "tip")


def _as_grammar_focus(v: Any) -> list:
    """Coerce the YAML `grammar_focus` sequence into a clean list of dicts
    {point, example, analysis, review, tip} (all strings). Non-list input,
    non-dict entries, and entries without a `point` are dropped — so malformed
    authoring degrades to "no grammar" rather than breaking the import."""
    if not isinstance(v, list):
        return []
    out: list = []
    for entry in v:
        if not isinstance(entry, dict):
            continue
        point = _as_str(entry.get("point"))
        if not point:
            continue
        clean = {"point": point}
        for key in _GRAMMAR_FOCUS_KEYS:
            if key == "point":
                continue
            val = _as_str(entry.get(key))
            if val:
                clean[key] = val
        out.append(clean)
    return out


# ── Sprint 20.5 — L3 full-test import (reading_full_test) ─────────────
# L3 is structurally different from L1/L2: a single .md file describes ONE
# reading_tests row + 3 reading_passages rows (library='l3_test', passage_order
# 1..3) + their reading_questions (40 total, q_num continuous across the test).
# Implementation choice (Code-authoritative per the 20.4-spec note): the entire
# test shape is carried in YAML frontmatter (test metadata + passages list +
# questions per passage). The markdown body of the .md file is intentionally
# unused — keeps parsing trivial (no markdown-header scanning, no fenced-JSON
# extraction) and reuses the L1 questions-in-YAML idiom.


@dataclass
class ParsedReadingTest:
    content_type:       Optional[str]
    test_id:            Optional[str]
    title:              Optional[str]
    module:             Optional[str]
    time_limit_minutes: Optional[int]
    passage_count:      Optional[int]
    total_questions:    Optional[int]
    band_target:        Optional[float]
    published:          bool
    passages:           list                       # list of raw passage dicts
    raw_frontmatter:    dict = field(default_factory=dict)
    # Chữ gốc trong tệp; rỗng khi đề đến từ đường nhập khác (drill, prose).
    written_frontmatter: dict = field(default_factory=dict)
    # P1/W-0 — non-fatal import warnings (e.g. unrecognised answer-type label
    # → row dropped). Surfaced to the admin preview as a red banner so nothing
    # is ever dropped/graded silently.
    warnings:           list = field(default_factory=list)
    time_limit_minutes_explicit: bool = False

    @property
    def library(self) -> Optional[str]:
        return _LIBRARY_BY_CONTENT_TYPE.get(self.content_type or "")

    def as_preview(self) -> dict:
        passage_summary = []
        total_qs = 0
        for p in self.passages:
            if not isinstance(p, dict):
                continue
            qs = p.get("questions") if isinstance(p.get("questions"), list) else []
            total_qs += len(qs)
            passage_summary.append({
                "passage_order": p.get("passage_order"),
                "title":         p.get("title"),
                "slug":          p.get("slug"),
                "word_count":    p.get("word_count"),
                "question_count": len(qs),
            })
        return {
            "content_type":       self.content_type,
            "library":            self.library,
            "test_id":            self.test_id,
            "title":              self.title,
            "module":             self.module,
            "time_limit_minutes": self.time_limit_minutes,
            "passage_count":      self.passage_count,
            "total_questions":    self.total_questions,
            "band_target":        self.band_target,
            "published":          self.published,
            "passages":           passage_summary,
            "question_count":     total_qs,
            "warnings":           list(self.warnings or []),
        }


def _count_reading_questions(passages: list) -> int:
    total = 0
    for pas in passages:
        if isinstance(pas, dict) and isinstance(pas.get("questions"), list):
            total += len(pas["questions"])
    return total


def default_reading_time_limit_minutes(question_count: int) -> int:
    """1.5 min/question rounded up to the nearest multiple of 5, minimum 10 min."""
    if question_count <= 0:
        return 10
    return max(10, ((3 * question_count + 9) // 10) * 5)


def _effective_reading_totals(p: ParsedReadingTest) -> tuple[int, int]:
    counted = _count_reading_questions(p.passages)
    total_questions = p.total_questions if p.total_questions is not None else counted
    time_limit_minutes = (
        p.time_limit_minutes
        if p.time_limit_minutes is not None
        else default_reading_time_limit_minutes(total_questions)
    )
    return total_questions, time_limit_minutes


READING_WORD_LIMIT_TYPES = frozenset({
    "sentence_completion", "summary_completion", "notes_completion",
    "table_completion", "form_completion", "flow_chart_completion",
    "diagram_label_completion", "short_answer",
})
_SINGLE_PARAGRAPH_LETTER_RE = re.compile(r"\W*([A-Za-z])\W*")
_SUSPECT_MULTI_VARIANT_RE = re.compile(r"[;_]|,\s|\bor\b|hoặc", re.IGNORECASE)
_NUMERIC_SLASH_RE = re.compile(r"^\d+(?:/\d+)+$")
_CHOOSE_COUNT_RE = re.compile(r"\b(TWO|THREE)\b", re.IGNORECASE)
_MULTI_VARIANT_HINT = (
    "có vẻ chứa nhiều cách viết. Ngăn các cách viết bằng dấu gạch chéo có "
    "khoảng trắng hai bên (ví dụ '30 / thirty')."
)


def _extract_reading_answer_forms(q: dict) -> tuple[Any, list[str]]:
    raw = q.get("answer")
    if isinstance(raw, dict):
        primary = raw.get("answer")
        alts = raw.get("alternatives") or q.get("alternatives") or []
    else:
        primary = raw
        alts = q.get("alternatives") or []
    # Runs before validate_reading_test: a scalar here (``alternatives: 30``) is
    # reported by the validator, so it must not raise first.
    if not isinstance(alts, list):
        alts = []
    forms: list[str] = []
    if isinstance(primary, list):
        forms.extend(str(item) for item in primary if item is not None)
    elif primary is not None:
        forms.append(str(primary))
    forms.extend(str(item) for item in alts if item is not None)
    return primary, forms


def _option_list(q: dict) -> dict:
    options = q.get("options")
    return {"options": options if isinstance(options, list) else []}


def _has_non_numeric_tight_slash(text: str) -> bool:
    for token in text.split():
        if "/" not in token or len(token) == 1:
            continue
        cleaned = token.strip(".,;:!?()[]")
        if "/" in cleaned and not _NUMERIC_SLASH_RE.fullmatch(cleaned):
            return True
    return False


_DEFAULT_PARAGRAPH_LABELS = ("A", "B", "C", "D", "E", "F", "G", "H")


def _extract_choice_letters(raw: Any, *, allow_option_dicts: bool = False) -> list[str] | None:
    """Return uppercased labels if ``raw`` is a non-empty list of labels."""
    if not isinstance(raw, list) or not raw:
        return None
    out: list[str] = []
    for item in raw:
        if isinstance(item, str):
            val = item.strip()
        elif allow_option_dicts and isinstance(item, dict):
            raw_val = item.get("label") if item.get("label") is not None else item.get("text")
            val = raw_val.strip() if isinstance(raw_val, str) else ""
        else:
            return None
        if not val:
            return None
        out.append(val.upper())
    return out


def _matching_info_has_authored_labels(q: dict) -> bool:
    """True when any label/options key is explicitly present (even empty/malformed)."""
    if "paragraph_labels" in q or "options" in q:
        return True
    tpl = q.get("template")
    return isinstance(tpl, dict) and "paragraph_labels" in tpl


def _effective_matching_info_labels(q: dict) -> list[str] | None:
    """Exam-room precedence: paragraph_labels -> template.paragraph_labels -> options -> A–H."""
    if "paragraph_labels" in q:
        return _extract_choice_letters(q["paragraph_labels"])
    tpl = q.get("template")
    if isinstance(tpl, dict) and "paragraph_labels" in tpl:
        return _extract_choice_letters(tpl["paragraph_labels"])
    if "options" in q:
        return _extract_choice_letters(q["options"], allow_option_dicts=True)
    return list(_DEFAULT_PARAGRAPH_LABELS)


def _format_q_num_ranges(q_nums: list[int]) -> str:
    ordered = sorted(set(q_nums))
    if not ordered:
        return ""
    parts: list[str] = []
    start = prev = ordered[0]
    for n in ordered[1:]:
        if n == prev + 1:
            prev = n
        else:
            parts.append(f"{start}" if start == prev else f"{start}–{prev}")
            start = prev = n
    parts.append(f"{start}" if start == prev else f"{start}–{prev}")
    return ", ".join(parts)


def fill_matching_info_paragraph_labels(passages: list) -> list[str]:
    """Fill missing ``paragraph_labels`` on ``matching_information`` from passage bodies (Mục 1297).

    Reuses ``passage_paragraph_previews`` (from 1281). Only fills when:
      1. The passage has a consecutive run starting at ``'A'``.
      2. The question has NONE of ``paragraph_labels``, ``template.paragraph_labels``,
         or ``options`` present (empty/null/wrong-type keys stay untouched for validation).
      3. Every accepted answer form of every candidate question in that passage is
         a valid single letter inside that run (non-string/malformed answers abort safely).
    Returns human-readable import notes naming the derived range per passage.
    """
    from services.mock_review_context import passage_paragraph_previews

    if not isinstance(passages, list):
        return []
    notes: list[str] = []
    for pas in passages:
        if not isinstance(pas, dict):
            continue
        qs = pas.get("questions")
        if not isinstance(qs, list):
            continue
        previews = passage_paragraph_previews(pas.get("body_markdown"))
        if not previews or previews[0]["label"] != "A":
            continue
        labels = [row["label"] for row in previews]
        label_set = set(labels)
        candidates = [
            q for q in qs
            if isinstance(q, dict)
            and q.get("question_type") == "matching_information"
            and not _matching_info_has_authored_labels(q)
        ]
        if not candidates:
            continue
        safe = True
        for q in candidates:
            raw_ans = q.get("answer")
            if isinstance(raw_ans, dict):
                raw_primary = raw_ans.get("answer")
                raw_alts = raw_ans.get("alternatives")
                if not raw_alts:
                    q_alts = q.get("alternatives")
                    if raw_alts is not None and not isinstance(raw_alts, list):
                        safe = False
                        break
                    raw_alts = q_alts
            else:
                raw_primary = raw_ans
                raw_alts = q.get("alternatives")
            if raw_primary is None:
                safe = False
                break
            if raw_alts is not None and not isinstance(raw_alts, list):
                safe = False
                break
            _primary, forms = _extract_reading_answer_forms(q)
            if isinstance(raw_primary, list):
                check_raw = raw_primary + (raw_alts or [])
            else:
                check_raw = [raw_primary] + (raw_alts or [])
            if any(not isinstance(item, str) for item in check_raw):
                safe = False
                break
            if not forms:
                safe = False
                break
            for raw_form in forms:
                shown = raw_form.strip()
                m = _SINGLE_PARAGRAPH_LETTER_RE.fullmatch(shown)
                if not m or m.group(1).upper() not in label_set:
                    safe = False
                    break
            if not safe:
                break
        if not safe:
            continue
        q_nums: list[int] = []
        for q in candidates:
            q["paragraph_labels"] = list(labels)
            qn = q.get("q_num")
            if isinstance(qn, int) and not isinstance(qn, bool):
                q_nums.append(qn)
        if q_nums:
            span = _format_q_num_ranges(q_nums)
            notes.append(f"Câu {span}: phòng thi sẽ cho chọn {labels[0]} đến {labels[-1]}, đọc từ thân bài.")
    return notes


def reading_test_key_warnings(passages: list) -> list[str]:
    """Non-blocking answer-key warnings shared by prose-bundle and YAML imports (Mục 1281 + 1297).

    Checks:
      1. Matching Information keys are single letters present in the effective
         exam-room choice list (``paragraph_labels`` -> ``template.paragraph_labels``
         -> ``options`` -> default A–H) and exist in the passage's consecutive
         labelled paragraphs when using the default list.
      2. Word-limit completion answers do not appear to pack multiple variants
         using commas/semicolons/underscores/or/hoặc or non-numeric tight slashes.
      3. Choose TWO/THREE groups (both ``mcq_multi`` lists and grouped
         ``mcq_single`` rows using the grader's grouping rule) do not repeat
         the same answer letter.
    """
    from services.mock_review_context import passage_paragraph_previews
    from services.reading_test_grader import _option_fingerprint

    if not isinstance(passages, list):
        return []
    warnings: list[str] = []
    for pas in passages:
        if not isinstance(pas, dict):
            continue
        qs = pas.get("questions")
        if not isinstance(qs, list):
            continue
        previews = passage_paragraph_previews(pas.get("body_markdown"))
        passage_letters = {row["label"] for row in previews} if previews else None
        ordered = sorted(
            (q for q in qs if isinstance(q, dict) and isinstance(q.get("q_num"), int)),
            key=lambda item: item["q_num"],
        )
        for q in ordered:
            q_num = q["q_num"]
            qtype = q.get("question_type")
            primary, forms = _extract_reading_answer_forms(q)
            if qtype == "matching_information":
                effective = _effective_matching_info_labels(q)
                effective_set = set(effective) if effective is not None else None
                for raw_form in forms:
                    shown = raw_form.strip()
                    if not shown:
                        continue
                    m = _SINGLE_PARAGRAPH_LETTER_RE.fullmatch(shown)
                    if not m:
                        warnings.append(
                            f"Câu {q_num}: đáp án '{shown}' không phải một chữ cái, "
                            "học viên chỉ chọn được một chữ cái nên sẽ sai hết."
                        )
                        continue
                    letter = m.group(1).upper()
                    if effective is None:
                        continue
                    if letter not in effective_set:
                        if effective == list(_DEFAULT_PARAGRAPH_LABELS):
                            warnings.append(
                                f"Câu {q_num}: đáp án '{shown}' không hợp lệ — "
                                "phòng thi chỉ cho chọn A đến H."
                            )
                        else:
                            warnings.append(
                                f"Câu {q_num}: đáp án '{shown}' không hợp lệ — "
                                f"phòng thi chỉ cho chọn {effective[0]} đến {effective[-1]}."
                            )
                    elif passage_letters is not None and letter not in passage_letters:
                        allowed = ", ".join(sorted(passage_letters))
                        warnings.append(
                            f"Câu {q_num}: đáp án '{shown}' không có đoạn '{letter}' "
                            f"trong bài (chỉ có {allowed})."
                        )
            elif qtype in READING_WORD_LIMIT_TYPES:
                for raw_form in forms:
                    shown = raw_form.strip()
                    if not shown:
                        continue
                    if _SUSPECT_MULTI_VARIANT_RE.search(shown):
                        warnings.append(f"Câu {q_num}: đáp án '{shown}' {_MULTI_VARIANT_HINT}")
                    elif _has_non_numeric_tight_slash(shown):
                        warnings.append(
                            f"Câu {q_num}: đáp án '{shown}' có dấu gạch chéo viết liền "
                            "(có vẻ gộp nhiều cách viết) — nên viết dấu gạch chéo có "
                            "khoảng trắng hai bên (ví dụ '30 / thirty')."
                        )
            elif qtype == "mcq_multi":
                # Mục 1281 (Điều 6): skip mcq_multi where each row holds the full letter set.
                continue

        # Grouped mcq_single Choose TWO/THREE (consecutive rows, same prompt & options,
        # sliced into groups of size `choose`; check duplicates inside each group only).
        idx = 0
        while idx < len(ordered):
            first = ordered[idx]
            prompt = str(first.get("prompt") or "").strip()
            match = _CHOOSE_COUNT_RE.search(prompt)
            choose = 2 if match and match.group(1).upper() == "TWO" else (
                3 if match and match.group(1).upper() == "THREE" else 0
            )
            if first.get("question_type") != "mcq_single" or not choose:
                idx += 1
                continue
            first_opts = _option_fingerprint(_option_list(first))
            end = idx + 1
            while end < len(ordered):
                cur = ordered[end]
                prev = ordered[end - 1]
                cur_opts = _option_fingerprint(_option_list(cur))
                if (
                    cur.get("question_type") != "mcq_single"
                    or str(cur.get("prompt") or "").strip() != prompt
                    or cur_opts != first_opts
                    or cur["q_num"] != prev["q_num"] + 1
                ):
                    break
                end += 1
            run = ordered[idx:end]
            full_len = (len(run) // choose) * choose
            for start in range(0, full_len, choose):
                candidate = run[start : start + choose]
                seen_group: set[str] = set()
                dup_letters: list[str] = []
                for item in candidate:
                    primary, _forms = _extract_reading_answer_forms(item)
                    text = str(primary).strip() if primary is not None else ""
                    lm = _SINGLE_PARAGRAPH_LETTER_RE.fullmatch(text) if text else None
                    if not lm:
                        continue
                    key = lm.group(1).upper()
                    if key in seen_group and key not in dup_letters:
                        dup_letters.append(key)
                    seen_group.add(key)
                if dup_letters:
                    label = ", ".join(str(item["q_num"]) for item in candidate)
                    word = "TWO" if choose == 2 else "THREE"
                    warnings.append(
                        f"Câu {label}: nhóm Choose {word} bị trùng đáp án "
                        f"({', '.join(dup_letters)}) — học viên chọn đúng vẫn không đủ điểm."
                    )
            idx = end
    return warnings


def parse_reading_test(text: str) -> ParsedReadingTest:
    """Parse an L3 full-test markdown file (YAML-only frontmatter). The body of
    the .md is unused for L3 — all test data lives in frontmatter."""
    fm, _body = _split_frontmatter(text)
    raw_passages = fm.get("passages")
    passages = raw_passages if isinstance(raw_passages, list) else []
    total_questions = _as_opt_int(fm.get("total_questions"))
    raw_time_limit = _as_opt_int(fm.get("time_limit_minutes"))
    effective_total = (
        total_questions if total_questions is not None else _count_reading_questions(passages)
    )
    time_limit_minutes = (
        raw_time_limit
        if raw_time_limit is not None
        else default_reading_time_limit_minutes(effective_total)
    )
    warnings = fill_matching_info_paragraph_labels(passages)
    warnings.extend(reading_test_key_warnings(passages))
    return ParsedReadingTest(
        content_type       = _as_str(fm.get("content_type")),
        test_id            = _as_str(fm.get("test_id")),
        title              = _as_str(fm.get("title")),
        module             = _as_str(fm.get("module")) or "academic",
        time_limit_minutes = time_limit_minutes,
        passage_count      = _as_opt_int(fm.get("passage_count")) or 3,
        total_questions    = total_questions,
        band_target        = _as_opt_float(fm.get("band_target")),
        published          = bool(fm.get("published", False)),
        passages           = passages,
        raw_frontmatter    = fm,
        written_frontmatter = written_frontmatter(text),
        warnings           = warnings,
        time_limit_minutes_explicit = raw_time_limit is not None,
    )


_TEST_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_\-]{1,63}$")


def validate_reading_test(p: ParsedReadingTest) -> list[dict]:
    """Validate an L3 parsed test. Returns a list of {field, message} errors.
    Checks test metadata, the 3-passage structure, and each passage's questions
    (via validate_reading_questions for type/skill_tag/answer-key shape)."""
    errors: list[dict] = []

    def err(fieldname: str, message: str) -> None:
        errors.append({"field": fieldname, "message": message})

    errors.extend(_published_error(p.raw_frontmatter))
    if p.content_type != "reading_full_test":
        err("content_type", "L3 phải dùng content_type=reading_full_test.")
    if not p.test_id or not _TEST_ID_RE.match(p.test_id):
        err("test_id", "test_id bắt buộc (chữ/số/dấu - hoặc _; ví dụ 'AVR-READ-001').")
    if not p.title or len(p.title) < 2:
        err("title", "Bắt buộc, tối thiểu 2 ký tự.")
    elif len(p.title) > 200:
        err("title", "Tối đa 200 ký tự.")
    effective_total, effective_time = _effective_reading_totals(p)
    if p.module not in READING_TEST_MODULES:
        err("module", f"Phải là một trong: {', '.join(READING_TEST_MODULES)}.")
    if not isinstance(effective_time, int) or effective_time <= 0:
        err("time_limit_minutes", "Phải là số nguyên dương (phút).")
    if not isinstance(p.passage_count, int) or not (1 <= p.passage_count <= 3):
        err("passage_count", "Phải là 1–3.")
    if not isinstance(effective_total, int) or not (1 <= effective_total <= 40):
        err("total_questions", "Phải là 1–40.")
    if p.band_target is not None and not (1.0 <= p.band_target <= 9.0):
        err("band_target", "band_target phải nằm trong 1.0–9.0 (hoặc bỏ trống).")

    # Passages list shape.
    if not isinstance(p.passages, list) or not p.passages:
        err("passages", "passages phải là danh sách (1–3 mục).")
        return errors

    if len(p.passages) != p.passage_count:
        err("passages", f"Số passages ({len(p.passages)}) khác passage_count ({p.passage_count}).")

    seen_orders: set = set()
    seen_slugs: set = set()
    all_q_nums: list[int] = []

    for i, pas in enumerate(p.passages):
        label = f"Passage #{i + 1}"
        if not isinstance(pas, dict):
            err("passages", f"{label}: phải là các cặp key: value.")
            continue
        order = pas.get("passage_order")
        if not isinstance(order, int) or not (1 <= order <= 3):
            err("passages", f"{label}: 'passage_order' phải là 1–3.")
        elif order in seen_orders:
            err("passages", f"{label}: passage_order {order} bị trùng.")
        else:
            seen_orders.add(order)
        slug = _as_str(pas.get("slug"))
        if not slug or not _SLUG_RE.match(slug):
            err("passages", f"{label}: 'slug' bắt buộc (chữ thường a–z, số, gạch ngang).")
        elif slug in seen_slugs:
            err("passages", f"{label}: slug '{slug}' bị trùng.")
        else:
            seen_slugs.add(slug)
        if not _as_str(pas.get("title")):
            err("passages", f"{label}: 'title' bắt buộc.")
        body = pas.get("body_markdown")
        if not (isinstance(body, str) and body.strip()):
            err("passages", f"{label}: 'body_markdown' không được để trống.")
        elif len(body) > MAX_BODY_CHARS:
            err("passages", f"{label}: 'body_markdown' vượt quá {MAX_BODY_CHARS} ký tự.")

        qs = pas.get("questions") if isinstance(pas.get("questions"), list) else None
        if not qs:
            err("passages", f"{label}: 'questions' phải là danh sách câu hỏi.")
            continue
        # Reuse the L1 per-question validator (type/skill_tag/answer shape)
        # plus L3-only grouped mcq_single checks (READING-CHOOSE-KEY-GATE-1).
        written_passages = p.written_frontmatter.get("passages")
        written_pas = (written_passages[i] if isinstance(written_passages, list)
                       and i < len(written_passages) else None)
        q_errs = validate_reading_questions(qs, full_test=True) + reading_question_drift(
            qs, written_pas.get("questions") if isinstance(written_pas, dict) else None)
        for e in q_errs:
            errors.append({"field": "passages", "message": f"{label} → {e['message']}"})
        for q in qs:
            if isinstance(q, dict) and isinstance(q.get("q_num"), int):
                all_q_nums.append(q["q_num"])

    # q_num must be unique + continuous across the WHOLE test (1..total_questions).
    if all_q_nums:
        dups = {n for n in all_q_nums if all_q_nums.count(n) > 1}
        if dups:
            err("passages", f"q_num bị trùng giữa các passages: {sorted(dups)}.")
        if len(all_q_nums) != effective_total:
            err("passages",
                f"Tổng số câu hỏi ({len(all_q_nums)}) khác total_questions ({effective_total}).")
        expected_q_nums = list(range(1, effective_total + 1))
        if sorted(set(all_q_nums)) != expected_q_nums:
            err(
                "passages",
                "q_num phải liên tục từ 1 đến total_questions; "
                f"nhận {sorted(set(all_q_nums))}, cần {expected_q_nums}.",
            )

    return errors


def build_reading_test_payloads(p: ParsedReadingTest) -> dict:
    """Map a validated L3 test to a 3-table insert plan:
      • test_row     — one reading_tests row (insert/update keyed by test_id)
      • passage_rows — 3 reading_passages rows (library='l3_test'; passage_id
                       is assigned by the DB on insert; the router fills
                       passage_id back into each question row before inserting)
      • passage_questions — list of (slug, [question_row_without_passage_id])
                       tuples so the router can fan questions out by passage.
    """
    effective_total, effective_time = _effective_reading_totals(p)
    test_row = {
        "test_id":            p.test_id,
        "title":              p.title,
        "module":             p.module or "academic",
        "time_limit_minutes": effective_time,
        "passage_count":      p.passage_count or len(p.passages),
        "total_questions":    effective_total,
        "band_target":        p.band_target,
        "status":             "published" if p.published else "draft",
    }

    passage_rows: list[dict] = []
    passage_questions: list[tuple] = []
    for pas in p.passages:
        slug = _as_str(pas.get("slug"))
        prow = {
            "library":          "l3_test",
            "slug":             slug,
            # DEBT-2026-07-20-C — passage title renders as plain text (<h2>
            # textContent), so strip markdown emphasis markers. body_markdown
            # keeps its markdown (it IS rendered via marked).
            "title":            _strip_inline_emphasis(_as_str(pas.get("title"))),
            "body_markdown":    pas.get("body_markdown"),
            "passage_order":    pas.get("passage_order"),
            "word_count":       _as_opt_int(pas.get("word_count")),
            "estimated_minutes": _as_opt_int(pas.get("estimated_minutes")),
            "topic_tags":       _as_str_list(pas.get("topic_tags")),
            "status":           "published" if p.published else "draft",
        }
        # reading-rich-test-solution — passage translation + extracted IMG-PROMPT
        # blocks ride reading_passages.metadata JSONB (Pattern #15, like #372).
        meta: dict = {}
        if _as_str(pas.get("translation_vi")):
            meta["translation_vi"] = pas.get("translation_vi")
        if isinstance(pas.get("img_prompts"), list) and pas["img_prompts"]:
            meta["img_prompts"] = pas["img_prompts"]
        if meta:
            prow["metadata"] = meta
        passage_rows.append(prow)
        # Build per-question payloads WITHOUT passage_id (router fills it).
        qs = pas.get("questions") or []
        q_rows_partial = build_reading_question_payloads(qs, passage_id="__placeholder__")
        for r in q_rows_partial:
            r.pop("passage_id", None)
        passage_questions.append((slug, q_rows_partial))

    return {
        "test_row":          test_row,
        "passage_rows":      passage_rows,
        "passage_questions": passage_questions,
    }


def _as_opt_float(v: Any) -> Optional[float]:
    if v is None:
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


UTF8_UPLOAD_ERROR = "Tệp chưa lưu ở dạng UTF-8. Hãy lưu lại dạng UTF-8 rồi nhập."


def decode_utf8_upload(raw: bytes) -> str:
    """Decode uploaded bytes as UTF-8, stripping a leading BOM if present.

    Preserves line endings (including CRLF). Raises HTTP 400 on invalid UTF-8
    instead of silently replacing bad bytes with U+FFFD.
    """
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        from fastapi import HTTPException
        raise HTTPException(status_code=400, detail=UTF8_UPLOAD_ERROR) from None
