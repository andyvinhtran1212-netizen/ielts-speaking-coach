"""Pure learner-facing Listening section title & tag sanitizers (Mục 1189 · D-1550).

Never alters persisted rows or admin responses; applied only on the four
learner-facing read paths so internal paper codes (e.g. ``MOCK0016-... — Section 1``)
are stripped without adding database round-trips.
"""
from __future__ import annotations

import re

_TRAILING_UNTITLED_RE = re.compile(r":\s*Untitled\s*$")
_TRAILING_COLON_RE = re.compile(r":\s*$")
_SECTION_TAG_RE = re.compile(r"^section-\d+$", re.IGNORECASE)


def strip_section_title_code(title: str | None, code: str | None) -> tuple[str, bool]:
    """Strip a leading ``"<code> — "`` prefix if present.

    Returns ``(cleaned_title, code_was_stripped)``.
    """
    if not title:
        return "", False
    raw_code = (code or "").strip()
    if not raw_code:
        return title, False

    stripped_title = title.strip()
    if stripped_title == raw_code or stripped_title == f"{raw_code} —":
        return "", True

    prefix = f"{raw_code} — "
    if not title.startswith(prefix):
        return title, False

    rest = title[len(prefix):].strip()
    rest = _TRAILING_UNTITLED_RE.sub("", rest)
    rest = _TRAILING_COLON_RE.sub("", rest).strip()
    return rest, True


def learner_section_title(title: str | None, code: str | None) -> str:
    """Return the learner-facing section title with any leading ``code — `` stripped."""
    cleaned, _ = strip_section_title_code(title, code)
    return cleaned


def browse_section_title(
    title: str | None,
    parent_title: str | None,
    code: str | None,
    ielts_section: int | None,
) -> tuple[str, bool]:
    """Format a browse-list title when ``strip_section_title_code`` actually removed ``code``.

    Prevents two different tests from collapsing into identical ``"Section 1"``
    cards by prepending the parent test's learner-facing title when available
    and distinct from ``code``.
    """
    cleaned, stripped = strip_section_title_code(title, code)
    if not stripped:
        return cleaned, False

    section_label = cleaned or (f"Section {ielts_section}" if ielts_section else "")
    parent_label = (parent_title or "").strip()
    raw_code = (code or "").strip()
    if parent_label and parent_label != raw_code:
        if section_label:
            return f"{parent_label} · {section_label}", True
        return parent_label, True
    return section_label, True


def clean_section_topic_tags(
    tags: object,
    code: str | None,
    *,
    title_started_with_code: bool,
) -> object:
    """Drop tags matching ``code`` or ``section-<n>`` only when the title started with ``code``."""
    raw_code = (code or "").strip()
    if not title_started_with_code or not raw_code or not isinstance(tags, list):
        return tags
    return [
        tag for tag in tags
        if not (
            isinstance(tag, str)
            and (tag.strip() == raw_code or _SECTION_TAG_RE.match(tag.strip()))
        )
    ]
