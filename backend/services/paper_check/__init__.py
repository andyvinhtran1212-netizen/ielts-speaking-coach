"""Pure quality checker for IELTS papers — shared frame & Reading rules (1412 · D-1876)."""

from services.listening_audit import structural_checks
from services.paper_check.limits import LIMIT_RE, canon_limit, count_words, parse_word_limit
from services.paper_check.listening import (
    WPM_SHOULD_FIX_THRESHOLD,
    WPM_WARN_THRESHOLD,
    check_listening_drill,
    check_listening_sections,
    listening_policy_label,
)
from services.paper_check.models import SEVERITIES, CheckReport, Finding, UncheckedItem
from services.paper_check.readback import (
    ReadbackMismatch,
    ReadbackReport,
    ReadbackUnchecked,
    compare_listening_readback,
    compare_reading_readback,
    load_listening_web_bundle,
)
from services.paper_check.reading import DEFAULT_POLICY_LABEL, check_reading_test
from services.paper_check.safety import OutputPathError, assert_outside_git_repo

__all__ = [
    "DEFAULT_POLICY_LABEL",
    "LIMIT_RE",
    "SEVERITIES",
    "WPM_SHOULD_FIX_THRESHOLD",
    "WPM_WARN_THRESHOLD",
    "CheckReport",
    "Finding",
    "OutputPathError",
    "ReadbackMismatch",
    "ReadbackReport",
    "ReadbackUnchecked",
    "UncheckedItem",
    "assert_outside_git_repo",
    "canon_limit",
    "check_listening_drill",
    "check_listening_sections",
    "check_reading_test",
    "compare_listening_readback",
    "compare_reading_readback",
    "count_words",
    "listening_policy_label",
    "load_listening_web_bundle",
    "parse_word_limit",
    "structural_checks",
]
