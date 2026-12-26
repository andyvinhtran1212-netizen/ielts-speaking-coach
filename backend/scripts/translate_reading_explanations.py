#!/usr/bin/env python3
"""translate_reading_explanations.py: DRAFT Vietnamese translations of English
Reading explanations (READING-EXPLANATION-LANGUAGE-1 part B, preparation only).

It reads explanations from an EXPORTED FILE and writes translations to an
OUTPUT FILE. It never reads Reading content from the database and never
writes it: applying a reviewed file is a separate, separately approved SQL
package. That package must exclude mock-exam questions (migrations 306/338
guard them) and key each update on the question id and the old explanation.

Every model call goes through ``services.ai_router.call_anthropic``, which
produces AI usage ledger rows (``ai_usage_logs``, and ``ai_provider_failures``
for a failed attempt). Where those rows go is explicit:

* ``--ledger local`` (default): the rows are written to a local JSON Lines
  file (``--ledger-file``, default ``<out>.ledger.jsonl``); the script makes
  NO database write at all.
* ``--ledger db --allow-ledger-host <host>``: the rows go to the database of
  the loaded environment, and only when the host of ``SUPABASE_URL`` equals
  the approved ``<host>``. Any other host stops the script before a model
  call.

The model is Claude Sonnet 5.5; the script refuses any Haiku model.

Input (``--input``): a JSON array or JSON Lines file, one object per question:
    {"id": "<question uuid>", "explanation": "<current text>",
     "question_type": "true_false_not_given", "q_num": 3,
     "answer": {"answer": "TRUE"} | "TRUE" | ["B", "D"],
     "mock_protected": false, "passage_id": "<uuid>", "difficulty_level": "foundation"}
``--difficulty foundation`` keeps Foundation passages only (D-484: Foundation
first); ``--max-passages N`` keeps the rows of the first N passages (the
staging trial is 3 passages). Only rows the export has VERIFIED as outside mock exams are translated:
``mock_protected`` must be exactly ``false``. Rows marked ``true`` (or
``library == "l3_test"``) are skipped as ``mock_protected``; rows without that
field, or with any other value, are skipped as ``mock_unverified``. Rows with
no explanation and rows that already contain Vietnamese diacritics are skipped
too.

    python -m scripts.translate_reading_explanations --input export.jsonl \
        --out drafts/reading-explanations-vi.jsonl --dry-run
    python -m scripts.translate_reading_explanations --input export.jsonl \
        --out drafts/reading-explanations-vi.jsonl --limit 3
    # sample per question type for the review round:
    ... --per-type 2

Each output line carries the English text, the draft, the automatic checks
(quoted phrases, answers and numbers kept; no added closing line; "gap" as the
blank to fill; no internal labels; Vietnamese present; length ratio) and the attempt's token usage. A row whose draft fails
a check is written with ``ok: false`` and its failures, never silently
dropped. Costs money without ``--dry-run``.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import re
import sys
import unicodedata
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable, Iterator
from urllib.parse import urlparse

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

# Share of words carrying a Vietnamese mark. Vietnamese prose stays above it even while quoting an English sentence.
VI_WORD_SHARE = 0.15
LENGTH_RATIO_RANGE = (0.6, 3.0)

SYSTEM_PROMPT = """\
Bạn dịch LỜI GIẢI câu hỏi IELTS Reading từ tiếng Anh sang tiếng Việt cho học viên Việt Nam.
Quy tắc bắt buộc:
- Dịch đúng nghĩa, văn phong giáo viên, ngắn gọn; không thêm ý, không bớt ý, không giải thích thêm.
- GIỮ NGUYÊN, không dịch, mọi cụm trong ngoặc kép ("..." hoặc “...”): đó là trích dẫn từ bài đọc.
- GIỮ NGUYÊN đáp án và nhãn phương án (TRUE, FALSE, NOT GIVEN, YES, NO, A, B, C, i, ii, ...), số đoạn, số câu và mọi con số.
- Với câu điền từ và câu trả lời ngắn: từ hoặc cụm từ là đáp án đúng mà có trong lời giải thì GIỮ NGUYÊN tiếng Anh, đặt trong ngoặc kép, và ghi nghĩa tiếng Việt trong ngoặc đơn ngay sau nếu là từ có nghĩa. Đây là ngoại lệ duy nhất của quy tắc không thêm ý.
- Không thêm câu chốt như "vậy đáp án là ..." hay "từ cần điền là ..." khi bản gốc không có câu đó.
- "gap" hoặc "blank" chỉ ô cần điền trong câu hỏi thì dịch là "chỗ trống", không dịch là khe hở hay khoảng cách.
- Tên người GIỮ NGUYÊN cách viết của bản gốc, không phiên âm, không đổi sang Hán Việt.
- Từ nhiều nghĩa: chọn nghĩa hợp với cả câu, không dịch từng từ. "BC" dịch là "trước Công nguyên", "AD" là "sau Công nguyên".
- Số giữ nguyên cả dấu phẩy và dấu chấm như bản gốc, để khớp với bài đọc và với chữ học viên phải gõ.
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
    """Written in Vietnamese, not English with an accented name ("Gaudí", "Nguyễn")."""
    # NFC first: decomposed text (base letter + combining mark) would slip past.
    words = re.findall(r"[^\W\d_]+", unicodedata.normalize("NFC", text or ""))
    marked = sum(1 for word in words if _VI_DIACRITICS.search(word))
    return bool(words) and marked / len(words) >= VI_WORD_SHARE


def skip_reason(row: dict[str, Any]) -> str | None:
    if not str(row.get("id") or "").strip():
        return "missing_id"
    if row.get("mock_protected") is True or row.get("library") == "l3_test":
        return "mock_protected"
    if row.get("mock_protected") is not False:
        # Missing metadata is not proof the row is outside a mock exam.
        return "mock_unverified"
    explanation = row.get("explanation")
    if not isinstance(explanation, str) or not explanation.strip():
        return "no_explanation"
    if has_vietnamese(explanation):
        return "already_vietnamese"
    return None


def select_rows(
    rows: Iterable[dict[str, Any]], *, limit: int | None = None, per_type: int | None = None,
    difficulty: str | None = None, max_passages: int | None = None,
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """Rows to translate (input order) and the count of each skip reason.

    ``difficulty`` keeps only rows whose passage ``difficulty_level`` equals it
    (a missing level is not a match). ``max_passages`` keeps the rows of the
    first N distinct ``passage_id`` values; a row without one is skipped.
    """
    chosen: list[dict[str, Any]] = []
    skipped: dict[str, int] = {}
    per_type_seen: dict[str, int] = {}
    passages: list[str] = []
    for row in rows:
        reason = skip_reason(row)
        if reason is None and difficulty is not None and row.get("difficulty_level") != difficulty:
            reason = "other_difficulty"
        if reason is None and max_passages is not None:
            passage = str(row.get("passage_id") or "").strip()
            if not passage:
                reason = "missing_passage_id"
            elif passage not in passages:
                if len(passages) >= max_passages:
                    reason = "beyond_max_passages"
                else:
                    passages.append(passage)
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


def answer_phrases(answer: Any) -> list[str]:
    """Word answers of completion and short-answer questions ("the Himalayas")."""
    if isinstance(answer, dict):
        answer = answer.get("answer")
    values = answer if isinstance(answer, list) else [answer]
    phrases = []
    for value in values:
        if not isinstance(value, str) or _ANSWER_TOKEN.match(value.strip()):
            continue
        phrase = re.sub(r"^(?:the|an?)\s+", "", value.strip(), flags=re.IGNORECASE)
        if re.search(r"[A-Za-z]", phrase):
            phrases.append(phrase)
    return phrases


# Words that let a draft speak of "đáp án": the English explanation names the
# answer itself. Without one of them, the draft added a closing line.
_NAMES_ANSWER = re.compile(
    r"\b(?:answers?|correct|option|choice|heading|ending|match(?:es)?|statement|missing|gaps?|blanks?|TRUE|FALSE|NOT GIVEN|YES|NO)\b"
    r"|\b(?i:so|hence|therefore|thus)\s+[A-Z]\b"
)
_NAMES_ANSWER_VI = re.compile(r"đáp án|cần điền|câu trả lời")
# A closing sentence ("Vậy ..."), accepted only when the English also concludes.
_CONCLUDES_VI = re.compile(r"[.!?;]\s+(?:vậy|như vậy|vì vậy|vì thế|do vậy|do đó)\b")
_CONCLUDES = re.compile(r"\b(?:so|hence|therefore|thus|which means|consequently)\b", re.IGNORECASE)
_GAP = re.compile(r"\b(?:gap|blank)s?\b", re.IGNORECASE)


def _standalone(text: str, token: str) -> bool:
    return bool(re.search(rf"(?<![A-Za-z]){re.escape(token)}(?![A-Za-z])", text))


def _answer_named_in(source: str, token: str) -> bool:
    """The English text names this answer label. A one-letter label counts only
    as "(B)", "option B", "the match is B" and the like, never the article "A"."""
    if len(token) > 1:
        return _standalone(source, token)
    return bool(re.search(
        rf"(?:\(|\b(?i:options?|paragraphs?|answer|match|choice|letter|section)(?:\s+(?i:is|was|must be|should be)|:)?\s+)"
        rf"{re.escape(token)}(?![A-Za-z])",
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
    for phrase in answer_phrases(answer):
        # The learner has to type this English word, so it must stay readable.
        if _standalone(source.lower(), phrase.lower()) and not _standalone(draft.lower(), phrase.lower()):
            failures.append(f"answer_missing:{phrase}")
    lowered = unicodedata.normalize("NFC", draft).lower()
    if (_NAMES_ANSWER_VI.search(lowered) and not _NAMES_ANSWER.search(source)) or (
        _CONCLUDES_VI.search(lowered) and not _CONCLUDES.search(source)
    ):
        failures.append("added_conclusion")
    # A real gap (a crack, a time gap) is flagged too: a person then reads it.
    if _GAP.search(source) and "chỗ trống" not in lowered:
        failures.append("gap_wording")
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
    stopped: str | None = None
    ok: int = 0
    failed: int = 0
    usage: dict[str, int] = field(default_factory=lambda: {
        "input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0, "cache_write_tokens": 0,
    })

    spent_usd: float = 0.0

    def charge(self, model: str, usage: dict[str, int] | None, reserve: float) -> None:
        """Add one attempt's tokens and cost; unknown cost counts as the reservation."""
        if usage:
            for key in self.usage:
                self.usage[key] += int(usage.get(key, 0) or 0)
            cost = estimated_usd(model, {key: int(usage.get(key, 0) or 0) for key in self.usage})
            self.spent_usd += reserve if cost is None else cost
        else:
            self.spent_usd += reserve


# Upper bound on input tokens: a byte-level tokenizer never makes more tokens
# than UTF-8 bytes; plus a margin for the message framing.
_FRAMING_TOKENS = 64


def worst_case_usd(model: str, row: dict[str, Any]) -> float | None:
    """Most one call for ``row`` can cost: every prompt byte a token, full output."""
    input_bound = len((SYSTEM_PROMPT + user_prompt(row)).encode("utf-8")) + _FRAMING_TOKENS
    return estimated_usd(model, {
        "input_tokens": input_bound, "output_tokens": MAX_TOKENS,
        "cache_read_tokens": 0, "cache_write_tokens": 0,
    })


async def translate_rows(
    rows: list[dict[str, Any]], *, settings_obj: Any, client: Any | None = None,
    max_usd: float | None = None,
) -> tuple[list[dict[str, Any]], Totals]:
    from services import ai_router, ai_usage_logger

    model = ai_router.anthropic_model(FEATURE, settings_obj)
    if "haiku" in model.lower() or not model.startswith("claude-sonnet"):
        raise SystemExit(f"refusing model {model!r}: this run must use Claude Sonnet")
    totals = Totals()
    results: list[dict[str, Any]] = []
    for row in rows:
        reserve = worst_case_usd(model, row)
        if reserve is None:
            totals.stopped = "cost_unknown: no price for this model, nothing sent"
            break
        if max_usd is not None and totals.spent_usd + reserve > max_usd:
            totals.stopped = (
                f"max_usd {max_usd:.4f}: spent {totals.spent_usd:.4f} + worst case "
                f"{reserve:.4f} for the next call would exceed it"
            )
            break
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
            # A rejected answer (e.g. invalid JSON) was still billed: count its
            # tokens. With no token count, charge the whole reservation.
            usage = getattr(exc, "usage", None)
            out.update(ok=False, failures=[f"model_error:{exc.error_code}"], usage=usage)
            totals.charge(model, usage, reserve)
            totals.failed += 1
            results.append(out)
            continue
        failures = check_translation(row["explanation"], draft, row.get("answer"))
        out.update(explanation_vi=draft, ok=not failures, failures=failures, usage=result.usage)
        totals.charge(model, result.usage, reserve)
        if failures:
            totals.failed += 1
        else:
            totals.ok += 1
        results.append(out)
    # The ledger writes are background tasks: let them land before the loop closes.
    # A task of another event loop is not this run's, and gather() refuses it.
    loop = asyncio.get_running_loop()
    pending = [task for task in ai_usage_logger._PENDING_USAGE_TASKS if task.get_loop() is loop]
    if pending:
        await asyncio.gather(*pending, return_exceptions=True)
    return results, totals


# ── where the ledger rows go ──────────────────────────────────────────────────

def ledger_db_host(settings_obj: Any, allowed_host: str | None) -> str:
    """The database host the ledger may write to; stops on anything unapproved."""
    if not allowed_host:
        raise SystemExit("--ledger db needs --allow-ledger-host <approved Supabase host>")
    host = (urlparse(str(getattr(settings_obj, "SUPABASE_URL", "") or "")).hostname or "").lower()
    if not host or host != allowed_host.strip().lower():
        raise SystemExit(
            f"refusing --ledger db: SUPABASE_URL host {host or '(empty)'!r} "
            f"is not the approved host {allowed_host!r}; no model call was made"
        )
    return host


@contextmanager
def local_ledger(path: Path) -> Iterator[list[dict[str, Any]]]:
    """Send every ledger row to ``path`` instead of the database.

    Replaces the three writers the router reaches (usage insert/upsert, sync
    and async, and the provider-failure insert) and the session-cost refresh,
    so no database client is touched. Restored on exit.
    """
    from services import ai_failure_log, ai_usage_logger

    rows: list[dict[str, Any]] = []

    def usage_write(row: dict[str, Any]) -> bool:
        rows.append({"table": "ai_usage_logs", **row})
        return True

    async def usage_write_async(row: dict[str, Any]) -> bool:
        return usage_write(row)

    async def failure_insert(row: dict[str, Any]) -> None:
        rows.append({"table": "ai_provider_failures", **row})

    async def no_refresh_async(_session_id: Any) -> None:
        return None

    patched = {
        (ai_usage_logger, "_write"): usage_write,
        (ai_usage_logger, "_write_async"): usage_write_async,
        (ai_usage_logger, "_refresh_session_cost"): lambda _session_id: None,
        (ai_usage_logger, "_refresh_session_cost_async"): no_refresh_async,
        (ai_failure_log, "_insert"): failure_insert,
    }
    saved = {key: getattr(*key) for key in patched}
    for (module, name), value in patched.items():
        setattr(module, name, value)
    try:
        yield rows
    finally:
        for (module, name), value in saved.items():
            setattr(module, name, value)
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("w", encoding="utf-8") as handle:
            for row in rows:
                handle.write(json.dumps(row, ensure_ascii=False, default=str) + "\n")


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
    parser.add_argument("--difficulty", choices=("foundation", "intermediate", "advanced"), default=None,
                        help="only rows whose passage difficulty_level equals this")
    parser.add_argument("--max-passages", type=int, default=None,
                        help="only the rows of the first N passages (by passage_id, input order)")
    parser.add_argument("--dry-run", action="store_true", help="list the rows; no model call, no file write")
    parser.add_argument("--max-usd", type=float, default=None,
                        help="hard spending cap: a call is sent only if the spend so far plus that "
                             "call's worst case (every prompt byte a token, full max output) fits")
    parser.add_argument("--ledger", choices=("local", "db"), default="local",
                        help="local (default): ledger rows go to --ledger-file, no DB write; "
                             "db: ledger rows go to the loaded environment's DB, only with --allow-ledger-host")
    parser.add_argument("--ledger-file", type=Path, default=None,
                        help="local ledger file (default: <out>.ledger.jsonl)")
    parser.add_argument("--allow-ledger-host", default=None,
                        help="with --ledger db: the only Supabase host the ledger may write to")
    args = parser.parse_args(argv)
    if args.limit is not None and args.limit < 1:
        parser.error("--limit must be at least 1")
    if args.per_type is not None and args.per_type < 1:
        parser.error("--per-type must be at least 1")
    if args.max_passages is not None and args.max_passages < 1:
        parser.error("--max-passages must be at least 1")
    if args.max_usd is not None and (not math.isfinite(args.max_usd) or args.max_usd <= 0):
        parser.error("--max-usd must be a finite number above 0")
    if not args.dry_run and args.limit is None and args.max_usd is None:
        parser.error("a paid run needs a spending bound: --limit N or --max-usd X (or use --dry-run)")
    if args.allow_ledger_host and args.ledger != "db":
        parser.error("--allow-ledger-host only applies with --ledger db")
    if args.ledger_file is None:
        args.ledger_file = args.out.with_name(args.out.name + ".ledger.jsonl")
    return args


def main(argv: list[str] | None = None, *, client: Any | None = None, settings_obj: Any | None = None) -> int:
    args = parse_args(argv)
    rows, skipped = select_rows(
        load_rows(args.input), limit=args.limit, per_type=args.per_type,
        difficulty=args.difficulty, max_passages=args.max_passages,
    )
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
    if args.ledger == "db":
        host = ledger_db_host(settings_obj, args.allow_ledger_host)
        print(f"ledger: database at {host}")
        results, totals = asyncio.run(translate_rows(
            rows, settings_obj=settings_obj, client=client, max_usd=args.max_usd))
    else:
        print(f"ledger: local file {args.ledger_file} (no database write)")
        with local_ledger(args.ledger_file):
            results, totals = asyncio.run(translate_rows(
            rows, settings_obj=settings_obj, client=client, max_usd=args.max_usd))
    write_jsonl(args.out, results)
    cost = estimated_usd(MODEL, totals.usage)
    print(
        f"wrote {len(results)} rows to {args.out}: {totals.ok} ok, {totals.failed} need review; "
        f"tokens {json.dumps(totals.usage, sort_keys=True)}; "
        f"estimated USD {'unknown' if cost is None else f'{cost:.4f}'}"
    )
    print(f"spend counted against the cap: {totals.spent_usd:.4f} USD")
    if totals.stopped:
        print(f"stopped early ({totals.stopped}): {len(rows) - totals.calls} selected rows not sent")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
