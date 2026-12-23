"""Read-only duplicate detection for content imports (Mục 722 · D-852).

Pure helpers plus paginated Supabase loaders so dry-run imports warn before
overwriting codes/slugs or duplicating titles and passage/section content.
Zero FastAPI imports, zero writes, zero AI calls, zero text/answer leakage in
warnings (only codes, slugs, section/passage numbers and percentages).
"""

from __future__ import annotations

import logging
import re
from typing import Any, Callable

logger = logging.getLogger(__name__)

SHINGLE_SIZE = 5
SHORT_SHINGLE_LIMIT = 40
CONTENT_THRESHOLD_DEFAULT = 0.30
CONTENT_THRESHOLD_SHORT = 0.80
CONTENT_THRESHOLD_WRITING = 0.50
MAX_PER_KIND = 5
PAGE_SIZE = 1000
READ_ERROR_WARNING = "Chưa kiểm được trùng do lỗi đọc kho."
LISTENING_PLACEHOLDER_TRANSCRIPT = "(Transcript chi tiết theo từng câu — xem bài chữa.)"

_WORD_RE = re.compile(r"[^\w\s]+", re.UNICODE)
_SPACE_RE = re.compile(r"\s+")

# Standard IELTS boilerplate phrases stripped before comparing Writing prompts
# (Phản biện A: with boilerplate intact, unrelated Task 1/2 prompts reach 69%).
_WRITING_BOILERPLATE_RES = (
    re.compile(r"you should spend about\s+\d+\s+minutes\s+on\s+this\s+task\.?", re.IGNORECASE),
    re.compile(r"write at least\s+\d+\s+words\.?", re.IGNORECASE),
    re.compile(r"write about the following topic:?", re.IGNORECASE),
    re.compile(
        r"give reasons for your answer and include any relevant examples from your own knowledge or experience\.?",
        re.IGNORECASE,
    ),
    re.compile(
        r"summari[sz]e the information by selecting and reporting the main features,?\s*and make comparisons where relevant\.?",
        re.IGNORECASE,
    ),
)


def strip_listening_placeholder(text: str | None) -> str:
    """Drop the v1.1 placeholder string so missing scripts never match 100%."""
    raw = (text or "").strip()
    return "" if raw == LISTENING_PLACEHOLDER_TRANSCRIPT else raw


def normalize_text(text: str | None) -> str:
    """Lowercase, strip punctuation, and collapse whitespace."""
    if not text:
        return ""
    cleaned = _WORD_RE.sub(" ", text.lower())
    return _SPACE_RE.sub(" ", cleaned).strip()


def strip_writing_boilerplate(text: str | None) -> str:
    """Remove standard IELTS instruction lines before shingling Writing prompts."""
    out = text or ""
    for pattern in _WRITING_BOILERPLATE_RES:
        out = pattern.sub(" ", out)
    return out


def make_shingles(text: str | None, *, size: int = SHINGLE_SIZE) -> set[tuple[str, ...]]:
    """Build a set of consecutive word n-grams (default 5-word shingles)."""
    words = normalize_text(text).split()
    if len(words) < size:
        return set()
    return {tuple(words[i : i + size]) for i in range(len(words) - size + 1)}


def overlap_ratio(a: set[tuple[str, ...]], b: set[tuple[str, ...]]) -> float:
    """Shared shingle count divided by the shorter side's shingle count."""
    denom = min(len(a), len(b))
    if denom <= 0:
        return 0.0
    return len(a & b) / denom


def _cap_by_kind(matches: list[dict[str, Any]], *, max_per_kind: int = MAX_PER_KIND) -> list[dict[str, Any]]:
    """Sort highest ratio first and keep at most ``max_per_kind`` rows per ``loai``."""
    out: list[dict[str, Any]] = []
    for loai in ("ma", "ten", "noi_dung"):
        subset = [m for m in matches if m.get("loai") == loai]
        subset.sort(key=lambda m: (-float(m.get("ti_le") or 0.0), str(m.get("ma_trung") or "")))
        out.extend(subset[:max_per_kind])
    return out


def find_code_matches(new_code: str, existing_rows: list[dict[str, Any]], *, code_key: str = "test_id") -> list[dict[str, Any]]:
    """Detect exact and case-only code/slug matches across ALL rows (incl. archived)."""
    code = (new_code or "").strip()
    if not code:
        return []
    low = code.lower()
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for row in existing_rows:
        other = str(row.get(code_key) or "").strip()
        if not other or other in seen:
            continue
        if other == code:
            seen.add(other)
            out.append({
                "loai": "ma",
                "ma_trung": other,
                "phan_so": None,
                "ti_le": 1.0,
                "exact": True,
                "status": row.get("status") or "",
                "test_id": row.get("test_id"),
            })
        elif other.lower() == low:
            seen.add(other)
            out.append({
                "loai": "ma",
                "ma_trung": other,
                "phan_so": None,
                "ti_le": 0.99,
                "exact": False,
                "status": row.get("status") or "",
                "test_id": row.get("test_id"),
            })
    return _cap_by_kind(out)


def find_title_matches(
    new_title: str,
    existing_rows: list[dict[str, Any]],
    *,
    code_key: str = "test_id",
    exclude_code: str | None = None,
) -> list[dict[str, Any]]:
    """Detect normalized title matches against non-archived rows."""
    norm = normalize_text(new_title)
    if not norm:
        return []
    seen: set[str] = set()
    out: list[dict[str, Any]] = []
    for row in existing_rows:
        if row.get("status") == "archived":
            continue
        other_code = str(row.get(code_key) or "").strip()
        if not other_code or other_code == exclude_code or other_code in seen:
            continue
        if normalize_text(row.get("title")) == norm:
            seen.add(other_code)
            out.append({
                "loai": "ten",
                "ma_trung": other_code,
                "phan_so": None,
                "ti_le": 1.0,
            })
    return _cap_by_kind(out)


def compare_sections(
    new_sections: list[tuple[int | None, str]],
    existing_sections: list[dict[str, Any]],
    *,
    threshold: float = CONTENT_THRESHOLD_DEFAULT,
    short_threshold: float = CONTENT_THRESHOLD_SHORT,
    short_limit: int = SHORT_SHINGLE_LIMIT,
    exclude_code: str | None = None,
    max_per_kind: int = MAX_PER_KIND,
) -> list[dict[str, Any]]:
    """Compare each new passage/section independently against existing ones.

    Keeps the highest-overlap pair per ``ma_trung`` (so one reused test does not
    crowd out other matches), sorted highest ratio first, capped at ``max_per_kind``.
    """
    prepared_new = [
        (part, make_shingles(text))
        for part, text in new_sections
        if text
    ]
    prepared_new = [(part, sh) for part, sh in prepared_new if sh]
    if not prepared_new:
        return []

    best_by_code: dict[str, dict[str, Any]] = {}
    for ex in existing_sections:
        other_code = str(ex.get("ma") or "").strip()
        if not other_code or other_code == exclude_code:
            continue
        ex_sh = ex.get("shingles")
        if ex_sh is None:
            ex_sh = make_shingles(ex.get("text"))
        if not ex_sh:
            continue
        ex_part = ex.get("phan_so")
        for new_part, new_sh in prepared_new:
            ratio = overlap_ratio(new_sh, ex_sh)
            limit = short_threshold if min(len(new_sh), len(ex_sh)) < short_limit else threshold
            if ratio < limit:
                continue
            prev = best_by_code.get(other_code)
            if prev is None or ratio > prev["ti_le"]:
                best_by_code[other_code] = {
                    "loai": "noi_dung",
                    "ma_trung": other_code,
                    "phan_so": ex_part,
                    "new_phan_so": new_part,
                    "ti_le": round(ratio, 4),
                }
    return _cap_by_kind(list(best_by_code.values()), max_per_kind=max_per_kind)


def fetch_all_rows(
    sb,
    table: str,
    columns: str,
    *,
    page_size: int = PAGE_SIZE,
    order_col: str = "id",
    apply_filters: Callable[[Any], Any] | None = None,
) -> list[dict[str, Any]]:
    """Read an entire Supabase table in ``page_size`` pages (handles > 1,000 rows)."""
    rows: list[dict[str, Any]] = []
    start = 0
    while True:
        q = sb.table(table).select(columns)
        if apply_filters is not None:
            q = apply_filters(q)
        page = (q.order(order_col).range(start, start + page_size - 1).execute()).data or []
        rows.extend(page)
        if len(page) < page_size:
            return rows
        start += page_size


def _format_content_warning(kind_label: str, match: dict[str, Any]) -> str:
    pct = round(float(match.get("ti_le") or 0.0) * 100)
    ma = match["ma_trung"]
    new_part = match.get("new_phan_so")
    other_part = match.get("phan_so")
    if new_part is not None and other_part is not None:
        return f"Nội dung {kind_label} {new_part} trùng {pct}% với '{ma}' ({kind_label} {other_part})."
    if other_part is not None:
        return f"Nội dung trùng {pct}% với '{ma}' ({kind_label} {other_part})."
    return f"Nội dung trùng {pct}% với '{ma}'."


def _public_match(match: dict[str, Any]) -> dict[str, Any]:
    return {
        "loai": match["loai"],
        "ma_trung": match["ma_trung"],
        "phan_so": match.get("phan_so"),
        "ti_le": match["ti_le"],
    }


def check_reading_passage_duplicates(
    sb,
    *,
    slug: str,
    title: str,
    body_markdown: str,
) -> tuple[list[dict[str, Any]], list[str]]:
    """Check L1/L2 Reading passage dry-run for slug, title and content overlap."""
    try:
        tests = fetch_all_rows(sb, "reading_tests", "id, test_id, status")
        passages = fetch_all_rows(
            sb, "reading_passages", "id, slug, title, body_markdown, test_id, passage_order, status",
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("[dup-check] reading passage read failed: %s", type(exc).__name__)
        return [], [READ_ERROR_WARNING]

    test_code_by_uuid = {str(t["id"]): str(t.get("test_id") or "") for t in tests if t.get("id")}
    warnings: list[str] = []
    matches: list[dict[str, Any]] = []

    code_hits = find_code_matches(slug, passages, code_key="slug")
    for hit in code_hits:
        matches.append(_public_match(hit))
        if hit["exact"]:
            owner_uuid = hit.get("test_id")
            if owner_uuid:
                owner_code = test_code_by_uuid.get(str(owner_uuid)) or str(owner_uuid)
                warnings.append(
                    f"Slug '{hit['ma_trung']}' đang thuộc đề '{owner_code}', lệnh ghi sẽ bị từ chối (409)."
                )
            elif hit["status"] == "archived":
                warnings.append("Mã này là bài đã cất. Hãy dùng mã khác.")
            else:
                warnings.append(
                    f"Slug '{hit['ma_trung']}' đã có (status={hit['status']}), nhập sẽ ghi đè bài này."
                )
        else:
            warnings.append(
                f"Mã chỉ khác chữ hoa thường với '{hit['ma_trung']}', nhập sẽ tạo đề mới."
            )

    title_hits = find_title_matches(title, passages, code_key="slug", exclude_code=slug)
    for hit in title_hits:
        matches.append(_public_match(hit))
        warnings.append(f"Tên trùng với '{hit['ma_trung']}'.")

    ex_sections = [
        {
            "ma": str(p.get("slug") or test_code_by_uuid.get(str(p.get("test_id") or "")) or ""),
            "phan_so": p.get("passage_order"),
            "text": p.get("body_markdown") or "",
        }
        for p in passages
        if p.get("status") != "archived"
    ]
    content_hits = compare_sections([(None, body_markdown)], ex_sections, exclude_code=slug)
    for hit in content_hits:
        matches.append(_public_match(hit))
        warnings.append(_format_content_warning("passage", hit))

    return matches, warnings


def check_reading_test_duplicates(
    sb,
    *,
    test_id: str,
    title: str,
    passages: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[str]]:
    """Check L3 / prose-bundle Reading dry-run for test_id, title and per-passage overlap."""
    try:
        tests = fetch_all_rows(sb, "reading_tests", "id, test_id, title, status")
        existing_passages = fetch_all_rows(
            sb, "reading_passages", "id, slug, body_markdown, test_id, passage_order, status",
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("[dup-check] reading test read failed: %s", type(exc).__name__)
        return [], [READ_ERROR_WARNING]

    test_code_by_uuid = {str(t["id"]): str(t.get("test_id") or "") for t in tests if t.get("id")}
    warnings: list[str] = []
    matches: list[dict[str, Any]] = []

    stripped_title = (title or "").strip()
    title_matches_code = bool(
        stripped_title and test_id and stripped_title.lower() == test_id.strip().lower()
    )
    if title_matches_code:
        warnings.append(f"Tên đề đang trùng với mã '{test_id}'.")

    code_hits = find_code_matches(test_id, tests, code_key="test_id")
    for hit in code_hits:
        matches.append(_public_match(hit))
        if hit["exact"]:
            if hit["status"] != "archived":
                warnings.append(
                    f"Mã '{hit['ma_trung']}' đã có (status={hit['status']}), nhập sẽ ghi đè đề này."
                )
        else:
            warnings.append(
                f"Mã chỉ khác chữ hoa thường với '{hit['ma_trung']}', nhập sẽ tạo đề mới."
            )

    if not title_matches_code:
        title_hits = find_title_matches(title, tests, code_key="test_id", exclude_code=test_id)
        for hit in title_hits:
            matches.append(_public_match(hit))
            warnings.append(f"Tên trùng với '{hit['ma_trung']}'.")

    new_sections = [
        (p.get("passage_order"), p.get("body_markdown") or "")
        for p in passages
    ]
    ex_sections = [
        {
            "ma": (
                test_code_by_uuid.get(str(p.get("test_id") or ""))
                if p.get("test_id") else str(p.get("slug") or "")
            ),
            "phan_so": p.get("passage_order"),
            "text": p.get("body_markdown") or "",
        }
        for p in existing_passages
        if p.get("status") != "archived"
    ]
    content_hits = compare_sections(new_sections, ex_sections, exclude_code=test_id)
    for hit in content_hits:
        matches.append(_public_match(hit))
        warnings.append(_format_content_warning("passage", hit))

    return matches, warnings


def check_listening_duplicates(
    sb,
    *,
    test_id: str,
    raw_title: str,
    sections: list[tuple[int | None, str]],
) -> tuple[list[dict[str, Any]], list[str]]:
    """Check Listening full-test / drill dry-run for code case, title, and section overlap.

    ``raw_title`` must come from the original uploaded file (not a preview
    fallback to ``test_id``) so empty titles are caught accurately.
    """
    warnings: list[str] = []
    matches: list[dict[str, Any]] = []

    stripped_title = (raw_title or "").strip()
    if not stripped_title:
        warnings.append("Tên đề đang trống.")
    elif test_id and stripped_title.lower() == test_id.strip().lower():
        warnings.append(f"Tên đề đang trùng với mã '{test_id}'.")

    try:
        tests = fetch_all_rows(sb, "listening_tests", "id, test_id, title, status")
        contents = fetch_all_rows(sb, "listening_content", "id, test_id, section_num, transcript")
    except Exception as exc:  # noqa: BLE001
        logger.warning("[dup-check] listening read failed: %s", type(exc).__name__)
        warnings.append(READ_ERROR_WARNING)
        return [], warnings

    test_by_uuid = {str(t["id"]): t for t in tests if t.get("id")}

    for hit in find_code_matches(test_id, tests, code_key="test_id"):
        if not hit["exact"]:
            matches.append(_public_match(hit))
            warnings.append(
                f"Mã chỉ khác chữ hoa thường với '{hit['ma_trung']}', nhập sẽ tạo đề mới."
            )

    if stripped_title and stripped_title.lower() != (test_id or "").strip().lower():
        for hit in find_title_matches(stripped_title, tests, code_key="test_id", exclude_code=test_id):
            matches.append(_public_match(hit))
            warnings.append(f"Tên trùng với '{hit['ma_trung']}'.")

    cleaned_new_sections = [
        (part, strip_listening_placeholder(text))
        for part, text in sections
    ]
    ex_sections = []
    for c in contents:
        owner = test_by_uuid.get(str(c.get("test_id") or ""))
        if not owner or owner.get("status") == "archived":
            continue
        code = str(owner.get("test_id") or "").strip()
        if not code:
            continue
        text = strip_listening_placeholder(c.get("transcript"))
        if not text:
            continue
        ex_sections.append({
            "ma": code,
            "phan_so": c.get("section_num"),
            "text": text,
        })
    for hit in compare_sections(cleaned_new_sections, ex_sections, exclude_code=test_id):
        matches.append(_public_match(hit))
        warnings.append(_format_content_warning("section", hit))

    return matches, warnings


def find_writing_prompt_duplicates(
    item: dict[str, Any],
    live_rows: list[dict[str, Any]],
    *,
    excluded_ids: set[str],
    threshold: float = CONTENT_THRESHOLD_WRITING,
    max_per_kind: int = MAX_PER_KIND,
) -> list[dict[str, Any]]:
    """Compare one Writing prompt against active same-type rows (boilerplate stripped).

    Always uses ``threshold`` (default 50%) — no 80% short-prompt bump for
    Writing prompts (Mục 722 review).

    ``excluded_ids`` must omit the row matched by ``plan_import`` (incl.
    ``legacy_titles``) and any 035 seed rows slated for retirement.
    """
    task_type = item.get("task_type")
    new_sh = make_shingles(strip_writing_boilerplate(item.get("prompt_text")))
    if not new_sh:
        return []
    hits: list[dict[str, Any]] = []
    for row in live_rows:
        if not row.get("is_active") or row.get("task_type") != task_type:
            continue
        rid = str(row.get("id") or "")
        if rid in excluded_ids:
            continue
        ex_sh = make_shingles(strip_writing_boilerplate(row.get("prompt_text")))
        if not ex_sh:
            continue
        ratio = overlap_ratio(new_sh, ex_sh)
        if ratio >= threshold:
            hits.append({
                "loai": "noi_dung",
                "ma_trung": rid,
                "phan_so": None,
                "ti_le": round(ratio, 4),
            })
    return _cap_by_kind(hits, max_per_kind=max_per_kind)
