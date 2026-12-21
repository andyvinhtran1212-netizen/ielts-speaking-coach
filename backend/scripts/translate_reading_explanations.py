#!/usr/bin/env python3
"""translate_reading_explanations.py: DRAFT Vietnamese translations of English
Reading explanations (READING-EXPLANATION-LANGUAGE-1 part B, preparation only).

It reads explanations from an EXPORTED FILE and writes translations to an
OUTPUT FILE. It never reads from or writes to the database: applying a
reviewed file is a separate, separately approved SQL package. That package
must exclude mock-exam questions (migrations 306/338 guard them) and key each
update on the question id and the old explanation.

Every model call goes through ``services.ai_router.call_anthropic``, so each
attempt is written to the AI usage ledger (``ai_usage_logger``) with its real
token counts. The model is Claude Sonnet 5.5; the script refuses any Haiku
model.

Input (``--input``): a JSON array or JSON Lines file, one object per question:
    {"id": "<question uuid>", "explanation": "<current text>",
     "question_type": "true_false_not_given", "q_num": 3,
     "answer": {"answer": "TRUE"} | "TRUE" | ["B", "D"],
     "mock_protected": false}
Rows marked ``mock_protected`` (or ``library == "l3_test"``), rows with no
explanation, and rows that already contain Vietnamese diacritics are skipped.

    python -m scripts.translate_reading_explanations --input export.jsonl \
        --out drafts/reading-explanations-vi.jsonl --dry-run
    python -m scripts.translate_reading_explanations --input export.jsonl \
        --out drafts/reading-explanations-vi.jsonl --limit 3
    # sample per question type for the review round:
    ... --per-type 2

Each output line carries the English text, the draft, the automatic checks
(quoted phrases, answers and numbers kept; no internal labels; Vietnamese
present; length ratio) and the attempt's token usage. A row whose draft fails
a check is written with ``ok: false`` and its failures, never silently
dropped. Costs money without ``--dry-run``.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

FEATURE = "reading_explanation_translate"
OPERATION = "translate_reading_explanation"
MODEL = "claude-sonnet-5-5"
MAX_TOKENS = 1200

# Same three labels as READING-CONTENT-VALIDATE-INTERNAL-TAGS-1 (item 423);
# switch to services.reading_explanation_lint once that module is on staging.
INTERNAL_TAGS: tuple[str, ...] = ("(out-of-scope)", "(lexical-overlap)", "(half-correct)")
_PAIRED_EMPTY_QUOTES = re.compile(r"''|\u2019\u2019")

_VI_DIACRITICS = re.compile(
    "[àáảãạăằắẳẵặâầấẩẫậđèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ"
    "ÀÁẢÃẠĂẰẮẲẴẶÂẦẤẨẪẬĐÈÉẺẼẸÊỀẾỂỄỆÌÍỈĨỊÒÓỎÕỌÔỒỐỔỖỘƠỜỚỞỠỢÙÚỦŨỤƯỪỨỬỮỰỲÝỶỸỴ]"
)
_QUOTED = re.compile(r'"([^"\n]{2,})"|\u201c([^\u201d\n]{2,})\u201d')
_NUMBER = re.compile(r"\d+(?:[.,]\d+)?")
_ANSWER_TOKEN = re.compile(r"^(?:TRUE|FALSE|NOT GIVEN|YES|NO|[A-Z]|[ivxlcdm]+)$", re.IGNORECASE)

LENGTH_RATIO_RANGE = (0.6, 3.0)

SYSTEM_PROMPT = """\
Bạn dịch LỜI GIẢI câu hỏi IELTS Reading từ tiếng Anh sang tiếng Việt cho học viên Việt Nam.
Quy tắc bắt buộc:
- Dịch đúng nghĩa, văn phong giáo viên, ngắn gọn; không thêm ý, không bớt ý, không giải thích thêm.
- GIỮ NGUYÊN, không dịch, mọi cụm trong ngoặc kép ("..." hoặc “...”): đó là trích dẫn từ bài đọc.
- GIỮ NGUYÊN đáp án và nhãn phương án (TRUE, FALSE, NOT GIVEN, YES, NO, A, B, C, i, ii, ...), số đoạn, số câu và mọi con số.
- Không viết nhãn nội bộ như (out-of-scope), (lexical-overlap), (half-correct); không dùng cặp nháy ''.
Trả về DUY NHẤT một đối tượng JSON: {"explanation_vi": "<bản dịch>"}"""


# ── input ─────────────────────────────────────────────────────────────────────

def load_rows(path: Path) -> list[dict[str, Any]]:
    text = path.read_text(encoding="utf-8").strip()
    if not text:
        return []
    if text.startswith("["):
        rows = json.loads(text)
    else:
        rows = [json.loads(line) for line in text.splitlines() if line.strip()]
    if not all(isinstance(row, dict) for row in rows):
        raise ValueError("every input row must be a JSON object")
    return rows


def has_vietnamese(text: str | None) -> bool:
    return bool(text and _VI_DIACRITICS.search(text))


def skip_reason(row: dict[str, Any]) -> str | None:
    if not str(row.get("id") or "").strip():
        return "missing_id"
    if row.get("mock_protected") is True or row.get("library") == "l3_test":
        return "mock_protected"
    explanation = row.get("explanation")
    if not isinstance(explanation, str) or not explanation.strip():
        return "no_explanation"
    if has_vietnamese(explanation):
        return "already_vietnamese"
    return None


def select_rows(
    rows: Iterable[dict[str, Any]], *, limit: int | None = None, per_type: int | None = None,
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """Rows to translate (input order) and the count of each skip reason."""
    chosen: list[dict[str, Any]] = []
    skipped: dict[str, int] = {}
    per_type_seen: dict[str, int] = {}
    for row in rows:
        reason = skip_reason(row)
        if reason:
            skipped[reason] = skipped.get(reason, 0) + 1
            continue
        if per_type is not None:
            kind = str(row.get("question_type") or "unknown")
            if per_type_seen.get(kind, 0) >= per_type:
                continue
            per_type_seen[kind] = per_type_seen.get(kind, 0) + 1
        chosen.append(row)
        if limit is not None and len(chosen) >= limit:
            break
    return chosen, skipped


# ── checks ────────────────────────────────────────────────────────────────────

def quoted_phrases(text: str) -> list[str]:
    return [next(g for g in match.groups() if g is not None) for match in _QUOTED.finditer(text)]


def answer_tokens(answer: Any) -> list[str]:
    """Short answer labels (TRUE / B / iv ...) that must survive translation."""
    if isinstance(answer, dict):
        answer = answer.get("answer")
    values = answer if isinstance(answer, list) else [answer]
    tokens = []
    for value in values:
        if isinstance(value, str) and _ANSWER_TOKEN.match(value.strip()):
            tokens.append(value.strip())
    return tokens


def _standalone(text: str, token: str) -> bool:
    return bool(re.search(rf"(?<![A-Za-z]){re.escape(token)}(?![A-Za-z])", text))


def _answer_named_in(source: str, token: str) -> bool:
    """The English text names this answer label. A one-letter label counts only
    as "(B)", "option B", "paragraph B" and the like, never the article "A"."""
    if len(token) > 1:
        return _standalone(source, token)
    return bool(re.search(
        rf"(?:\(|\b(?i:option|options|paragraph|paragraphs|answer|choice|letter|section)\s+){re.escape(token)}(?![A-Za-z])",
        source,
    ))


def find_internal_markup(text: str) -> list[str]:
    found = [tag for tag in INTERNAL_TAGS if tag in text]
    if _PAIRED_EMPTY_QUOTES.search(text):
        found.append("''")
    return found


def check_translation(source: str, draft: str, answer: Any = None) -> list[str]:
    """Failure codes for a draft (empty list = passes every automatic check)."""
    failures: list[str] = []
    if not draft.strip():
        return ["empty"]
    for phrase in quoted_phrases(source):
        if phrase not in draft:
            failures.append(f"quote_changed:{phrase}")
    for number in sorted(set(_NUMBER.findall(source))):
        if number not in _NUMBER.findall(draft):
            failures.append(f"number_missing:{number}")
    for token in answer_tokens(answer):
        if _answer_named_in(source, token) and not _standalone(draft, token):
            failures.append(f"answer_missing:{token}")
    for tag in find_internal_markup(draft):
        failures.append(f"internal_markup:{tag}")
    if not has_vietnamese(draft):
        failures.append("not_vietnamese")
    ratio = len(draft) / max(1, len(source))
    low, high = LENGTH_RATIO_RANGE
    if not low <= ratio <= high:
        failures.append(f"length_ratio:{ratio:.2f}")
    return failures


def parse_draft(text: str) -> str:
    """The model's JSON → the draft string (raises on any other shape)."""
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", cleaned)
    payload = json.loads(cleaned)
    draft = payload.get("explanation_vi") if isinstance(payload, dict) else None
    if not isinstance(draft, str) or not draft.strip():
        raise ValueError("explanation_vi missing")
    return draft.strip()


def user_prompt(row: dict[str, Any]) -> str:
    answer = row.get("answer")
    if isinstance(answer, dict):
        answer = answer.get("answer")
    return (
        f"Dạng câu hỏi: {row.get('question_type') or 'không rõ'}\n"
        f"Đáp án đúng: {json.dumps(answer, ensure_ascii=False)}\n"
        f"Lời giải tiếng Anh:\n{row['explanation']}"
    )


# ── model calls ───────────────────────────────────────────────────────────────

class _ModelSettings:
    """Real settings, with this feature pinned to Sonnet (never the Haiku tier)."""

    def __init__(self, base: Any):
        self._base = base

    def __getattr__(self, name: str) -> Any:
        if name == f"ANTHROPIC_MODEL_{FEATURE.upper()}":
            return MODEL
        return getattr(self._base, name)


@dataclass
class Totals:
    calls: int = 0
    ok: int = 0
    failed: int = 0
    usage: dict[str, int] = field(default_factory=lambda: {
        "input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0, "cache_write_tokens": 0,
    })

    def add(self, usage: dict[str, int] | None) -> None:
        for key in self.usage:
            self.usage[key] += int((usage or {}).get(key, 0) or 0)


async def translate_rows(
    rows: list[dict[str, Any]], *, settings_obj: Any, client: Any | None = None,
) -> tuple[list[dict[str, Any]], Totals]:
    from services import ai_router, ai_usage_logger

    model = ai_router.anthropic_model(FEATURE, settings_obj)
    if "haiku" in model.lower() or not model.startswith("claude-sonnet"):
        raise SystemExit(f"refusing model {model!r}: this run must use Claude Sonnet")
    totals = Totals()
    results: list[dict[str, Any]] = []
    for row in rows:
        totals.calls += 1
        out: dict[str, Any] = {
            "id": row["id"], "q_num": row.get("q_num"), "question_type": row.get("question_type"),
            "explanation_en": row["explanation"], "explanation_vi": None, "model": model,
        }
        try:
            result, draft = await ai_router.call_anthropic(
                FEATURE, system=SYSTEM_PROMPT, user=user_prompt(row), max_tokens=MAX_TOKENS,
                operation=OPERATION, validate=parse_draft, settings_obj=settings_obj, client=client,
                usage_context={"metadata": {"question_id": str(row["id"]), "script": "translate_reading_explanations"}},
            )
        except ai_router.AnthropicAttemptError as exc:
            out.update(ok=False, failures=[f"model_error:{exc.error_code}"], usage=None)
            totals.failed += 1
            results.append(out)
            continue
        failures = check_translation(row["explanation"], draft, row.get("answer"))
        out.update(explanation_vi=draft, ok=not failures, failures=failures, usage=result.usage)
        totals.add(result.usage)
        if failures:
            totals.failed += 1
        else:
            totals.ok += 1
        results.append(out)
    # The ledger writes are background tasks: let them land before the loop closes.
    pending = list(ai_usage_logger._PENDING_USAGE_TASKS)
    if pending:
        await asyncio.gather(*pending, return_exceptions=True)
    return results, totals


def estimated_usd(model: str, usage: dict[str, int]) -> float | None:
    from services.ai_pricing import estimate_token_cost

    try:
        cost, _version = estimate_token_cost("anthropic", model, **usage)
    except Exception:  # the ledger holds the real cost; this is only a summary line
        return None
    return cost


def write_jsonl(path: Path, rows: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as handle:
        for row in rows:
            handle.write(json.dumps(row, ensure_ascii=False) + "\n")


# ── CLI ───────────────────────────────────────────────────────────────────────

def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--limit", type=int, default=None, help="translate at most N rows")
    parser.add_argument("--per-type", type=int, default=None, help="at most N rows per question_type")
    parser.add_argument("--dry-run", action="store_true", help="list the rows; no model call, no file write")
    args = parser.parse_args(argv)
    if args.limit is not None and args.limit < 1:
        parser.error("--limit must be at least 1")
    if args.per_type is not None and args.per_type < 1:
        parser.error("--per-type must be at least 1")
    return args


def main(argv: list[str] | None = None, *, client: Any | None = None, settings_obj: Any | None = None) -> int:
    args = parse_args(argv)
    rows, skipped = select_rows(load_rows(args.input), limit=args.limit, per_type=args.per_type)
    print(f"selected {len(rows)} rows; skipped {json.dumps(skipped, sort_keys=True)}")
    if args.dry_run:
        for row in rows:
            print(f"  {row['id']}  q{row.get('q_num')}  {row.get('question_type')}  {len(row['explanation'])} chars")
        return 0
    if not rows:
        return 0
    if settings_obj is None:
        from scripts._script_env import load_env

        load_env()
        from config import settings as base_settings

        settings_obj = _ModelSettings(base_settings)
    results, totals = asyncio.run(translate_rows(rows, settings_obj=settings_obj, client=client))
    write_jsonl(args.out, results)
    cost = estimated_usd(MODEL, totals.usage)
    print(
        f"wrote {len(results)} rows to {args.out}: {totals.ok} ok, {totals.failed} need review; "
        f"tokens {json.dumps(totals.usage, sort_keys=True)}; "
        f"estimated USD {'unknown' if cost is None else f'{cost:.4f}'}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
