"""Tests for D-146 (`READING-EXCERPT-CLEAN-1`) — `routers.reading_student._excerpt`."""

from __future__ import annotations

from routers.reading_student import _EXCERPT_CHARS, _excerpt


_BICYCLE_BODY = (
    "# Skimming — The History of the Bicycle\n\n"
    "**A**\n"
    "The bicycle that you see on the street today took many years to invent. "
    "In 1817, a German man named Karl von Drais built one of the very first machines "
    "with two wheels but no pedals.\n\n"
    "**B**\n"
    "About forty years later, inventors in France made the next big step.\n\n"
    "---\n\n"
    "*Practice tip: Read the first sentence of each paragraph.*"
)

_ANTIBIOTICS_P2_OPENING = (
    "### Running Out of Antibiotics\n\n"
    "**A**  In 2019, drug-resistant infections were directly responsible for an "
    "estimated 1.27 million deaths worldwide, more than either malaria or HIV/AIDS "
    "in the same year. The figure, published in The Lancet in 2022, was the most "
    "comprehensive global estimate yet produced."
)


def test_excerpt_strips_heading_and_standalone_paragraph_label():
    """Case (a): `# Title` + standalone `**A**` start with passage prose."""
    out = _excerpt(_BICYCLE_BODY)
    assert out.startswith("The bicycle that you see")
    assert "Skimming —" not in out
    assert " A The" not in out


def test_excerpt_preserves_unbolded_sentence_starting_with_a():
    """Case (b): normal sentence beginning with `A ` keeps `A`."""
    out = _excerpt("A German man named Karl von Drais built an early bicycle in 1817.")
    assert out.startswith("A German man named Karl von Drais")


def test_excerpt_strips_inline_bold_paragraph_label():
    """Case (c): `**B** Text...` drops the bold label and keeps prose."""
    out = _excerpt("**B** About forty years later, inventors in France made the next big step.")
    assert out == "About forty years later, inventors in France made the next big step."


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


def test_excerpt_reading_test_06_passage_2_opening():
    """Case (g): `### heading` + `**A**  In 2019...` starts with `In 2019`."""
    out = _excerpt(_ANTIBIOTICS_P2_OPENING)
    assert out.startswith("In 2019, drug-resistant infections")
    assert "Running Out of Antibiotics" not in out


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
