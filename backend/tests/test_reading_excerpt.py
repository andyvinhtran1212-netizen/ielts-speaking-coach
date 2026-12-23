"""Tests for D-146 (`READING-EXCERPT-CLEAN-1`) — `routers.reading_student._excerpt`."""

from __future__ import annotations

from routers.reading_student import _EXCERPT_CHARS, _excerpt


_KITE_BODY = (
    "# Skimming — The Story of the Paper Kite\n\n"
    "**A**\n"
    "The kite that you see in the park today took many tries to build. "
    "In 1901, a baker named Otto Sample built one of the very first models "
    "with two tails but no string.\n\n"
    "**B**\n"
    "About ten years later, two sisters in Sampleford made the next big step.\n\n"
    "---\n\n"
    "*Practice tip: Read the first sentence of each paragraph.*"
)

_ORCHARD_P2_OPENING = (
    "### Running Out of Pears\n\n"
    "**A**  In 2019, invented orchards produced only a "
    "handful of pears, fewer than either plums or apples in the same year. "
    "The figure was the most careful count yet made in Sampleford."
)


def test_excerpt_strips_heading_and_standalone_paragraph_label():
    """Case (a): `# Title` + standalone `**A**` start with passage prose."""
    out = _excerpt(_KITE_BODY)
    assert out.startswith("The kite that you see")
    assert "Skimming —" not in out
    assert " A The" not in out


def test_excerpt_preserves_unbolded_sentence_starting_with_a():
    """Case (b): normal sentence beginning with `A ` keeps `A`."""
    out = _excerpt("A baker named Otto Sample built an early kite in 1901.")
    assert out.startswith("A baker named Otto Sample")


def test_excerpt_strips_inline_bold_paragraph_label():
    """Case (c): `**B** Text...` drops the bold label and keeps prose."""
    out = _excerpt("**B** About ten years later, two sisters in Sampleford made the next big step.")
    assert out == "About ten years later, two sisters in Sampleford made the next big step."


def test_excerpt_falls_back_when_only_heading_present():
    """Case (d): heading-only input falls back to legacy plain text instead of empty."""
    assert _excerpt("# Tiêu đề") == "Tiêu đề"
    assert _excerpt(None) == ""
    assert _excerpt("   ") == ""


def test_excerpt_keeps_plain_body_unchanged():
    """Case (e): passages without headings or paragraph labels match legacy output."""
    plain = (
        "When heavy rain falls on a modern city, the water has nowhere to go. "
        "Roads, **car parks** and buildings cover the land in stone and concrete."
    )
    assert _excerpt(plain) == (
        "When heavy rain falls on a modern city, the water has nowhere to go. "
        "Roads, car parks and buildings cover the land in stone and concrete."
    )


def test_excerpt_respects_max_length_with_ellipsis():
    """Case (f): truncated output is at most `_EXCERPT_CHARS` plus ellipsis."""
    long_body = "# Title\n\n**A**\n" + ("word " * 80)
    out = _excerpt(long_body)
    assert out.startswith("word word ")
    assert out.endswith("…")
    assert len(out) == _EXCERPT_CHARS + 1


def test_excerpt_heading_and_double_spaced_label():
    """Case (g): `### heading` + `**A**  In 2019...` starts with `In 2019`."""
    out = _excerpt(_ORCHARD_P2_OPENING)
    assert out.startswith("In 2019, invented orchards")
    assert "Running Out of Pears" not in out


def test_excerpt_strips_punctuated_bold_and_underscore_labels():
    """Case (h): `**A.** text`, `**A**. text`, standalone `**A.**`, and `__A__` variants."""
    assert _excerpt("**A.** First sentence here.") == "First sentence here."
    assert _excerpt("**A**. Second sentence here.") == "Second sentence here."
    assert _excerpt("__A:__ Third sentence here.") == "Third sentence here."
    assert _excerpt("**A.**\nStandalone punctuated label.") == "Standalone punctuated label."


def test_excerpt_preserves_leading_article_a_after_label():
    """Case (i): standalone `**A**`/`A` or inline bold `**A**` before `A person...` keeps `A person...`."""
    assert _excerpt("**A**\nA person who steps off a kerb freezes.").startswith("A person who")
    assert _excerpt("A\nA person who steps off a kerb freezes.").startswith("A person who")
    assert _excerpt(
        "**A** A person who steps off a kerb, hears a horn and freezes will probably say, "
        "afterwards, that fear made the heart pound."
    ).startswith("A person who steps off a kerb")


def test_excerpt_skips_horizontal_rules():
    """Rule (4): standalone `---` and `***` divider lines before text are dropped."""
    out = _excerpt("# Heading\n\n---\n\n***\n\nActual opening sentence.")
    assert out == "Actual opening sentence."
