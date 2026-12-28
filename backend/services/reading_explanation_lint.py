"""reading_explanation_lint — reject internal authoring markup in Reading imports.

Blocks internal review tags and doubled single-quote artifacts (`''`, `’’`)
before new Reading explanations or structured `payload.solution` strings enter
the database via `/import` or `/import-bundle` (READING-CONTENT-VALIDATE-INTERNAL-TAGS-1 / #423).

Pure module (no DB, no router imports) so both `content_import_service` and
future callers (e.g. `reading_student._learner_explanation` once #3537 merges)
can share one canonical `INTERNAL_TAGS` tuple.
"""

from __future__ import annotations

from typing import Any

# Exact, case-sensitive parenthesized tags that must never reach learners.
INTERNAL_TAGS: tuple[str, ...] = (
    "(out-of-scope)",
    "(lexical-overlap)",
    "(half-correct)",
)

# Doubled single-quote artifacts (straight ASCII and curly right single quote).
# Single apostrophes (John's, don't, John’s, don’t) are intentionally allowed.
_DOUBLE_QUOTE_ARTIFACTS: tuple[str, ...] = (
    "''",
    "\u2019\u2019",
)


def find_internal_markup(text: Any) -> list[str]:
    """Return any internal tags or doubled quote artifacts found in `text`."""
    if not isinstance(text, str) or not text:
        return []
    found: list[str] = [tag for tag in INTERNAL_TAGS if tag in text]
    for marker in _DOUBLE_QUOTE_ARTIFACTS:
        if marker in text:
            found.append(marker)
    return found


def lint_solution_fields(solution: Any, *, prefix: str = "solution") -> list[tuple[str, list[str]]]:
    """Walk every string value in a `payload.solution` structure and return
    `(field_path, hits)` pairs for each field containing internal markup."""
    issues: list[tuple[str, list[str]]] = []

    def _walk(node: Any, path: str) -> None:
        if isinstance(node, str):
            hits = find_internal_markup(node)
            if hits:
                issues.append((path, hits))
        elif isinstance(node, dict):
            for key, value in node.items():
                child_path = f"{path}.{key}" if path else str(key)
                _walk(value, child_path)
        elif isinstance(node, list):
            for idx, item in enumerate(node):
                _walk(item, f"{path}[{idx}]")

    if isinstance(solution, dict):
        _walk(solution, prefix)
    return issues
