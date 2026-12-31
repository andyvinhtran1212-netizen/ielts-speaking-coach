"""
services.grammar_check — Sprint 14.8

Wraps the Sprint 14.x grammar asset (backend/assets/grammar-mindmap/) so the
grading pipeline can enrich its `grammar_issues` field with structured,
positional errors:

  - LanguageTool (offline JRE → online API → silent fail) for generic
    English grammar errors.
  - The asset's VI-learner regex layer (run_local_rules) for
    Vietnamese-speaker patterns that LT often misses: missing subject,
    article omission, copula confusion, etc.

Locks honoured (Sprint 14.8 commission):

  L1   Wrap, don't rewrite — the asset stays canonical; the service is
       an adapter that handles async + caching + timeout + telemetry +
       schema normalisation.
  L3   Lazy init — LTBackend is constructed on first request (cold
       start ~5s, subsequent calls reuse). Module import is side-
       effect-free so tests + CI don't pay the cost.
  L4   Cache by SHA256(transcript) with 4h TTL via the new
       grammar_check_cache table (migration 075).
  L5/6 Errors are grouped by `category` and rendered with positional
       offsets so the frontend can underline the offending spans on
       the transcript.
  L8   Top 10 errors displayed (priority = severity weight); the full
       total_count surfaces in the response so the UI can show
       "+N more" without overstuffing the panel.
  L9   Silent skip on any failure path (LT unavailable, parse error,
       timeout). Grading proceeds; the response carries grammar_issues=None.
  L10  Hard 15s timeout via asyncio.wait_for.
  L11  VN-learner regex always runs even when LT is unavailable —
       the local rules don't need Java.
  L12  Events persisted to grading_events with event_kind='grammar_check'.
  L13  Failures bubble up as best-effort log entries; the orchestrator's
       error classification isn't used here because the asset doesn't
       have providers in the Sprint 14.3 sense.
  L16  Backward-compat — frontend tolerates `grammar_issues=None`.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import sys
import threading
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Optional

from database import supabase_admin

from .grading_providers.errors import FallbackEvent
from .grading_telemetry import log_fallback_events

logger = logging.getLogger(__name__)


# ── Constants ─────────────────────────────────────────────────────────────────

GRAMMAR_CHECK_TIMEOUT_SECONDS:   float = 15.0      # L10
GRAMMAR_CACHE_TTL_HOURS:         int   = 4         # L4 — Mục 20 (B3): was 24h; a grammar-rules/asset update should not be served stale for up to a day
MAX_DISPLAYED_ERRORS:            int   = 10        # L8
LT_INIT_RETRY_SECONDS:           float = 600.0     # cooldown before re-trying a failed LanguageTool start
_CACHE_TABLE:                    str   = "grammar_check_cache"

# Asset path — added to sys.path lazily so import errors don't break
# the whole backend boot when the asset directory is missing.
# It lives under backend/ because the Railway service builds only the backend/
# directory: a repo-root assets/ folder is outside the deployed image (that is
# why production reported asset_missing after #1690).
_ASSET_DIR = Path(__file__).resolve().parent.parent / "assets" / "grammar-mindmap"
_ASSET_MODULES = frozenset({"grammar_checker", "grammar_data"})


# ── Local-rule false-positive suppression (adapter-side, asset untouched) ─────
#
# Two asset regexes over-match on natural speech (PR #1690 review):
#   * the question-inversion rule fires on embedded clauses
#     ("I know where she is going.");
#   * the your/you're rule fires on possessive noun phrases
#     ("your kind words", "Your beautiful garden").
# Speaking transcripts rarely carry question marks, so the checks below use
# sentence position and the following token rather than punctuation alone.

_RULE_QUESTION_INVERSION = "LOCAL_QUESTION_WORD_S_AUX_SHOULD_INVERT"
_RULE_YOUR_YOURE = "LOCAL_YOUR_WELCOME_ADJ_SHOULD_BE_YOU_RE"
_SENTENCE_START_RE = re.compile(r'(?:^|[.!?]["\')\]]*\s+)["\'(\[]*$')
_NEXT_WORD_RE = re.compile(r'\s*([A-Za-z\']+)')
# "What she does is important." — a sentence-initial wh-clause followed by a
# main verb is a declarative subject clause, not an uninverted question.
_SENTENCE_REST_RE = re.compile(r'[^.!?\n]*([.!?]?)')
_SUBJECT_CLAUSE_MAIN_VERB_RE = re.compile(
    r"\b(?:is|are|was|were|seems?|seemed|matters?|mattered|means?|meant|depends?|depended"
    r"|makes?|made|has|had|will|would|can|could|should|must|may|might)\b",
    re.IGNORECASE,
)
# Words that may legitimately follow "you're + adjective"; anything else that
# is alphabetic is treated as the head noun of a possessive phrase.
_YOURE_INTENSIFIERS = frozenset({"so"})
_YOURE_ADJ_CONTINUATIONS = frozenset({
    "to", "and", "but", "or", "so", "now", "here", "there", "too", "very",
    "for", "with", "at", "in", "on", "of", "because", "if", "when", "that",
    "as", "about", "than", "then", "again", "already", "also", "just",
    "really", "still", "yet", "not", "all", "enough", "today", "tonight",
    "tomorrow", "yesterday", "anyway", "though", "right",
})


_RULE_I_ARE = "LOCAL_I_ARE_IS_SHOULD_BE_AM"
_RULE_EXPLAIN_ME = "LOCAL_EXPLAIN_ME_SUGGEST_ME_NO_ME"
_RULE_PAST_MARKER = "LOCAL_PAST_TIME_MARKER_PRESENT_VERB"
_RULE_CONTINUOUS = "LOCAL_CONTINUOUS_TENSE_BE_V_ING_MISSING"
_RULE_IF_WILL = "LOCAL_IF_CLAUSE_WITH_WILL_TYPE_1"
_RULE_HAVE_V2 = "LOCAL_HAVE_HAS_IRREGULAR_PAST_SHOULD_BE_V3_PAST_PARTICIPLE"
_RULE_BORN = "LOCAL_MISSING_WAS_WITH_BORN"
_RULE_MISSING_BE = "LOCAL_MISSING_TO_BE_BEFORE_ADJECTIVE"
_RULE_PEOPLE_IS = "LOCAL_PLURAL_NOUN_IS_PEOPLE_POLICE_CATTLE_STAFF_EXCEPTIONS"
_RULE_MANY_UNCOUNTABLE = "LOCAL_MANY_UNCOUNTABLE"
_RULE_MUCH_COUNTABLE = "LOCAL_MUCH_COUNTABLE_PLURAL"
_RULE_PLURAL_UNCOUNTABLE = "LOCAL_PLURAL_FORM_OF_UNCOUNTABLE_NOUN"
_RULE_TWO_ARTICLES = "LOCAL_TWO_ARTICLES_IN_A_ROW"

# "When you are free, what do you do?": the question starts after the comma.
_QUESTION_AFTER_COMMA_RE = re.compile(
    r"[^.!?\n]*?,\s*(?:what|where|who|how|why|when|which|am|is|are|was|were|do|does|did"
    r"|have|has|had|can|could|will|would|should)\b", re.IGNORECASE)
_PAST_VERB_RE = re.compile(
    r"\b(?:(?!(?:tired|bored|interested|excited|worried|married|need|indeed|crowded|scared|stressed|relaxed|hundred)\b)\w{2,}ed|was|were|had|did|went|came|saw|met|got|took|made|bought|ate|left|told|said|found|gave|thought|felt|knew|began|became|spent|lost|won|heard|wrote|ran|drove|slept|kept|taught|learnt|stood|sat|spoke|chose|broke|built|sent|paid|fell|grew|flew|swam|sang|wore|held|brought|caught|forgot|understood)\b", re.IGNORECASE)
_PRONOUN = r"(?:I|you|he|she|it|we|they)"


def _is_correct_english(rule_id: str, left: str, hit: str, right: str) -> bool:
    """True when an over-broad asset rule fired on a correct sentence.

    ``left``/``right`` are the transcript around the matched text ``hit``.
    """
    def ends(pattern: str) -> bool:
        return re.search(rf"\b(?:{pattern})\s+$", left, re.IGNORECASE) is not None

    def has(pattern: str, text: str = hit) -> bool:
        return re.search(rf"\b(?:{pattern})\b", text, re.IGNORECASE) is not None

    if rule_id == _RULE_QUESTION_INVERSION:
        rest = _SENTENCE_REST_RE.match(right)
        if rest.group(1) == "?":
            return _QUESTION_AFTER_COMMA_RE.match(right) is not None
        return hit.lower().startswith("when") or "," in rest.group(0)
    if rule_id == _RULE_I_ARE:                      # "My sister and I are"
        return ends("and|or")
    if rule_id == _RULE_EXPLAIN_ME:                 # "describe me as", "introduce us at"
        return has("describe|introduce|mention") and re.match(
            r"\s*(?:$|[.,!?;]|(?:as|at|to|in|on|by|with|for|when|while|before|after|during|and|or|but)\b)",
            right, re.IGNORECASE) is not None
    if rule_id == _RULE_PAST_MARKER:                # "Last year we moved and now I live"
        if has("now") or has(r"I\s+(?:think|know|feel)|you\s+(?:know|see)"):
            return True
        clause = re.split(r"[.!?\n]", left)[-1] + hit
        return has("and|but|so|because|that|which|who|where") and _PAST_VERB_RE.search(clause) is not None
    if rule_id == _RULE_CONTINUOUS:                 # "What I do is teach"
        return ends("do|does|did")
    if rule_id == _RULE_IF_WILL:                    # "if it rains I will", comma lost
        return re.search(rf"^if\s+(?!tomorrow|today|tonight|next|later|one\s+day|someday|in\s+the\s+future)\w+\s+\w+.*\b{_PRONOUN}\s+will$", hit, re.IGNORECASE) is not None
    if rule_id == _RULE_HAVE_V2:                    # "I have got a dog"
        return hit.lower().endswith("got")
    if rule_id in (_RULE_BORN, _RULE_MISSING_BE):   # "Where were you born", "Was I happy"
        return ends("am|is|are|was|were")
    if rule_id == _RULE_PEOPLE_IS:                  # "The number of people is"; American "the staff is"
        return hit.lower().startswith("staff") or ends(
            r"(?:(?:number|percentage|proportion|amount|group|population|crowd|life|lives|kind|type|way)\s+of"
            r"|(?:meeting|helping|serving|teaching|seeing|watching|(?:talking|speaking|listening|working|living|chatting|spending\s+time)\s+(?:to|with))"
            r")(?:\s+(?:the|new|other|many|old|older|young|poor|different|these|those|my|our|more))?")
    if rule_id == _RULE_MANY_UNCOUNTABLE:           # "many coffee shops"
        return re.match(r"\s*(?!(?:is|was|has|does|this|as|us|always|sometimes|perhaps|yes|unless|besides|towards|across)\b)[a-z]+s\b",
                        right, re.IGNORECASE) is not None
    if rule_id == _RULE_MUCH_COUNTABLE:             # "how much people earn"
        is_question = re.match(r"[^.!?\n]*\?", right) and re.search(r"(?:^|[.!?\n])\s*how\s+$", left, re.IGNORECASE)
        return ends("how") and not is_question and re.match(
            r"\s+(?:can\s+|should\s+|really\s+|actually\s+)?(?:earn|spend|pay|know|care|eat|drink|learn|save|sleep|rely|depend|enjoy)\b",
            right, re.IGNORECASE) is not None
    if rule_id == _RULE_PLURAL_UNCOUNTABLE:         # "She researches climate change"
        return hit.lower() == "researches" and ends("he|she|it|who")
    if rule_id == _RULE_TWO_ARTICLES:               # "the A level exam", "got an A the first time"
        first, second = hit.split()
        if second == "A":
            return first.lower() != "a"
        return first == "A" and re.search(r"[\w,]\s+$", left) is not None
    return False


def _suppress_local_false_positives(transcript: str, findings: list[dict]) -> list[dict]:
    kept: list[dict] = []
    for f in findings:
        rule_id = (f.get("ruleId") or "").upper()
        offset = int(f.get("offset") or 0)
        length = int(f.get("errorLength") or 0)
        end = offset + length
        if _is_correct_english(rule_id, transcript[:offset], transcript[offset:end], transcript[end:]):
            continue
        if rule_id == _RULE_QUESTION_INVERSION:
            # Only a direct question starts a sentence with the wh-word.
            if not _SENTENCE_START_RE.search(transcript[:offset]):
                continue
            rest = _SENTENCE_REST_RE.match(transcript, offset + length)
            if rest.group(1) != "?" and _SUBJECT_CLAUSE_MAIN_VERB_RE.search(rest.group(0)):
                continue
        elif rule_id == _RULE_YOUR_YOURE:
            matched_adj = transcript[offset:offset + length].split()[-1].lower() if length else ""
            m = _NEXT_WORD_RE.match(transcript, offset + length)
            if (
                matched_adj not in _YOURE_INTENSIFIERS  # "Your so kind" — "so" is never a possessive head
                and m
                and m.group(1).lower() not in _YOURE_ADJ_CONTINUATIONS
            ):
                continue  # "your kind words" — possessive, not a contraction slip
        kept.append(f)
    return kept


def _refuse_online_fallback(text: str) -> list:
    """Replaces LTBackend._check_online on the live instance.

    The asset would otherwise POST the learner transcript to the public
    api.languagetool.org endpoint. Raising here keeps the transcript inside the
    process; the caller treats it like any other mid-call failure (L9).
    """
    raise RuntimeError("LanguageTool online fallback is disabled: transcripts must not leave the server")


# ── Category taxonomy + severity weighting ───────────────────────────────────


# Maps the asset's ruleId-prefix / category-string to a stable
# taxonomy key. Anything unmatched falls into "other" so the UI
# always has *something* to group under.
_CATEGORY_MAP: dict[str, str] = {
    # VI-learner local rules — prefixed with LOCAL_ by run_local_rules.
    "LOCAL_MISSING_TO_BE_BEFORE_ADJECTIVE":   "copula",
    "LOCAL_MISSING_SUBJECT":                  "missing_subject",
    "LOCAL_SUBJECT_VERB_AGREEMENT":           "subject_verb_agreement",
    "LOCAL_ARTICLE_OMISSION":                 "article",
    "LOCAL_WRONG_TENSE":                      "tense",
    "LOCAL_BARE_INFINITIVE":                  "verb_form",
    # Rule ids the committed asset actually emits (LOCAL_ + slugified rule
    # name, see run_local_rules). Verified 2026-10-25 against
    # backend/assets/grammar-mindmap/test_checker.py sentences.
    "LOCAL_HE_SHE_IT_BASE_VERB_MISSING_S":                      "subject_verb_agreement",
    "LOCAL_HE_SHE_IT_DON_T_DO_NOT_SHOULD_BE_DOESN_T_DOES_NOT":  "subject_verb_agreement",
    "LOCAL_WE_YOU_THEY_WAS_SHOULD_BE_WERE":                     "subject_verb_agreement",
    "LOCAL_PAST_TIME_MARKER_PRESENT_VERB":                      "tense",
    "LOCAL_MISSING_WAS_WITH_BORN":                              "copula",
    "LOCAL_MODAL_TO_V_INCORRECT":                               "verb_form",
    "LOCAL_PLURAL_FORM_OF_UNCOUNTABLE_NOUN":                    "article",
    "LOCAL_QUESTION_WORD_S_AUX_SHOULD_INVERT":                  "grammar",
    # LanguageTool category strings (high-level buckets observed in
    # the asset's online JSON shape).
    "TYPOS":         "spelling",
    "TYPOGRAPHY":    "spelling",
    "GRAMMAR":       "grammar",
    "MISC":          "other",
    "STYLE":         "style",
    "PUNCTUATION":   "punctuation",
    "REDUNDANCY":    "style",
    "COLLOCATIONS":  "vocabulary",
}

# Severity defaults — weighted toward what an IELTS speaking learner
# would benefit most from seeing. Tense, subject-verb agreement and
# missing-subject are high-impact; spelling/style are low.
_DEFAULT_SEVERITY_BY_CATEGORY: dict[str, str] = {
    "tense":                  "high",
    "subject_verb_agreement": "high",
    "missing_subject":        "high",
    "verb_form":              "high",
    "article":                "medium",
    "preposition":            "medium",
    "copula":                 "medium",
    "grammar":                "medium",
    "vocabulary":             "medium",
    "punctuation":            "low",
    "spelling":               "low",
    "style":                  "low",
    "other":                  "low",
}

_SEVERITY_WEIGHT: dict[str, int] = {"high": 3, "medium": 2, "low": 1}


# ── Public dataclasses ────────────────────────────────────────────────────────


@dataclass(frozen=True)
class GrammarError:
    category:                str
    original_text:           str
    suggestion:              str
    explanation_vn:          str
    transcript_offset_start: int
    transcript_offset_end:   int
    severity:                str


@dataclass(frozen=True)
class GrammarCheckResult:
    errors:          list[GrammarError] = field(default_factory=list)
    total_count:     int                = 0
    displayed_count: int                = 0
    cached:          bool               = False


# ── Hashing ──────────────────────────────────────────────────────────────────


def _hash_transcript(transcript: str) -> str:
    """L4 cache key — normalise then SHA256 hex-encode."""
    normalised = (transcript or "").lower().strip()
    return hashlib.sha256(normalised.encode("utf-8")).hexdigest()


# ── Normalisation: asset finding → GrammarError ──────────────────────────────


def _categorise(finding: dict) -> str:
    """Map a raw asset finding to a taxonomy key."""
    rule_id = (finding.get("ruleId") or "").upper()
    category_raw = (finding.get("category") or "").upper()
    return (
        _CATEGORY_MAP.get(rule_id)
        or _CATEGORY_MAP.get(category_raw)
        or "other"
    )


def _explanation_vn(finding: dict, fallback_text: str) -> str:
    """Pull the bilingual tip from the asset's enriched finding, else
    fall back to the LT message (which is English but actionable)."""
    tip = finding.get("_tip") or {}
    vn = (tip.get("tip_vi") or "").strip()
    if vn:
        return vn[:300]
    # The LT message is technical English ("Use 'is' instead of 'are'");
    # surfacing it is better than nothing.
    return (fallback_text or "")[:300]


def _normalise_finding(finding: dict, transcript: str) -> GrammarError:
    category    = _categorise(finding)
    severity    = _DEFAULT_SEVERITY_BY_CATEGORY.get(category, "medium")
    offset      = int(finding.get("offset", 0))
    err_length  = int(finding.get("errorLength", 0))
    original    = transcript[offset:offset + err_length] if err_length > 0 else ""
    replacements = finding.get("replacements") or []
    suggestion  = (replacements[0] if replacements else "") or ""
    message     = finding.get("message") or ""

    return GrammarError(
        category=category,
        original_text=original,
        suggestion=suggestion,
        explanation_vn=_explanation_vn(finding, message),
        transcript_offset_start=offset,
        transcript_offset_end=offset + err_length,
        severity=severity,
    )


# ── Cache adapters ───────────────────────────────────────────────────────────


def _cache_get(transcript_sha: str) -> Optional[GrammarCheckResult]:
    """Best-effort cache read. Returns None on any error (silent skip
    matches L9). Treats rows older than the TTL as cache misses."""
    try:
        res = (
            supabase_admin.table(_CACHE_TABLE)
            .select("payload, created_at")
            .eq("transcript_sha", transcript_sha)
            .order("created_at", desc=True)
            .limit(1)
            .execute()
        )
    except Exception as exc:
        logger.debug("[grammar_check] cache_get skipped (non-fatal): %s", exc)
        return None

    rows = res.data or []
    if not rows:
        return None

    row = rows[0]
    # TTL check — payload age vs 4h. created_at is ISO-8601 with timezone.
    try:
        from datetime import datetime, timedelta, timezone
        created = datetime.fromisoformat(row["created_at"].replace("Z", "+00:00"))
        if datetime.now(timezone.utc) - created > timedelta(hours=GRAMMAR_CACHE_TTL_HOURS):
            return None
    except Exception:
        # If the timestamp is unparseable we fall through and trust
        # the row; a stale row is harmless beyond noise.
        pass

    try:
        payload = row["payload"]
        if isinstance(payload, str):
            payload = json.loads(payload)
        errors = [GrammarError(**e) for e in payload.get("errors", [])]
        return GrammarCheckResult(
            errors=errors,
            total_count=int(payload.get("total_count", len(errors))),
            displayed_count=int(payload.get("displayed_count", len(errors))),
            cached=True,
        )
    except Exception as exc:
        logger.debug("[grammar_check] cache row malformed (treated as miss): %s", exc)
        return None


def _cache_set(transcript_sha: str, result: GrammarCheckResult) -> None:
    """Best-effort upsert. Never raises."""
    try:
        payload = {
            "errors":          [asdict(e) for e in result.errors],
            "total_count":     result.total_count,
            "displayed_count": result.displayed_count,
        }
        supabase_admin.table(_CACHE_TABLE).upsert(
            {
                "transcript_sha": transcript_sha,
                "payload":        payload,
                "error_count":    result.total_count,
            },
            on_conflict="transcript_sha",
        ).execute()
    except Exception as exc:
        logger.debug("[grammar_check] cache_set skipped (non-fatal): %s", exc)


# ── The service ──────────────────────────────────────────────────────────────


class GrammarCheckService:
    """Async-friendly facade over the asset's sync backend.

    Construction is cheap; the heavyweight LTBackend (which loads Java
    + LanguageTool dictionaries) is constructed lazily on first .check()
    so module import + test runs don't pay the cost.
    """

    def __init__(self, timeout_seconds: float = GRAMMAR_CHECK_TIMEOUT_SECONDS):
        self._backend: Any | None = None
        self._backend_init_failed: bool = False
        # Why the backend is unavailable, for /health/grammar-check:
        #   asset_missing                    — backend/assets/grammar-mindmap not importable
        #                                      (nothing runs, not even local rules)
        #   languagetool_offline_unavailable — asset present, but the offline
        #                                      LanguageTool server could not start
        #                                      (Java missing / LT jar absent)
        #   backend_init_error               — any other construction failure
        self._backend_init_reason: str | None = None
        # One construction per process. Without it, concurrent first requests
        # each started a LanguageTool server; one ran against a half-extracted
        # LT download, crashed (NoClassDefFoundError), and flagged the service
        # as failed while the other thread's offline backend was live
        # (staging 2026-10-26).
        self._init_lock = threading.Lock()
        self._backend_init_failed_at: float | None = None
        self._timeout_seconds: float = timeout_seconds

    def _retry_window_open(self) -> bool:
        """A transient LanguageTool failure is retried after a cooldown; a
        missing asset is permanent until redeploy."""
        if self._backend_init_reason == "asset_missing" or self._backend_init_failed_at is None:
            return False
        return time.monotonic() - self._backend_init_failed_at >= LT_INIT_RETRY_SECONDS

    def _mark_init_failed(self, reason: str) -> None:
        self._backend_init_failed = True
        self._backend_init_reason = reason
        self._backend_init_failed_at = time.monotonic()

    def _ensure_asset_on_path(self) -> None:
        asset_str = str(_ASSET_DIR)
        if asset_str not in sys.path:
            sys.path.insert(0, asset_str)

    def _ensure_backend(self) -> Any | None:
        """L3 — lazy init. Returns the LTBackend instance, or None if
        construction is unavailable (Java missing, asset stripped,
        etc.) so the caller can fall back to local rules only."""
        if self._backend is not None:
            return self._backend
        if self._backend_init_failed and not self._retry_window_open():
            return None
        with self._init_lock:
            # Another thread may have finished while this one waited.
            if self._backend is not None:
                return self._backend
            if self._backend_init_failed and not self._retry_window_open():
                return None
            return self._construct_backend_locked()

    def _construct_backend_locked(self) -> Any | None:
        """Build the LTBackend. Caller holds ``_init_lock``."""
        try:
            self._ensure_asset_on_path()
            import grammar_checker as _gc  # type: ignore[import-not-found]
            backend = _gc.LTBackend(prefer_offline=True, language="en-US")
        except Exception as exc:
            if isinstance(exc, ModuleNotFoundError) and exc.name in _ASSET_MODULES:
                self._mark_init_failed("asset_missing")
            else:
                self._mark_init_failed("backend_init_error")
            logger.warning(
                "[grammar_check] LTBackend init failed (%s) — falling back to local "
                "rules only (non-fatal): %s",
                self._backend_init_reason,
                exc,
            )
            return None

        # Privacy boundary: the asset's LTBackend falls back to the public
        # api.languagetool.org when the offline server cannot start. Learner
        # transcripts must never leave this process, so only an offline
        # backend is accepted and the instance's online path is disabled.
        if getattr(backend, "mode", None) != "offline":
            logger.warning(
                "[grammar_check] LTBackend started in mode=%s; online fallback is "
                "disabled by policy — local rules only",
                getattr(backend, "mode", None),
            )
            self._mark_init_failed("languagetool_offline_unavailable")
            return None
        backend._check_online = _refuse_online_fallback  # instance-level, asset untouched
        self._backend = backend
        self._backend_init_failed = False
        self._backend_init_reason = None
        self._backend_init_failed_at = None
        logger.info("[grammar_check] LTBackend initialised in mode=%s", backend.mode)
        return self._backend

    def _run_sync(self, transcript: str) -> GrammarCheckResult:
        """Synchronous worker — called inside asyncio.to_thread so the
        Java/HTTP-bound check doesn't block the event loop.

        L11 — the VI-learner regex rules ALWAYS run; LanguageTool's
        output is layered on top when the backend is available.
        """
        self._ensure_asset_on_path()
        import grammar_checker as _gc  # type: ignore[import-not-found]

        local_findings = _suppress_local_false_positives(transcript, _gc.run_local_rules(transcript))

        backend = self._ensure_backend()
        lt_findings: list[dict] = []
        if backend is not None:
            try:
                lt_findings = backend.check(transcript)
            except Exception as exc:
                logger.info(
                    "[grammar_check] LTBackend.check failed mid-call (continuing "
                    "with local rules only): %s",
                    exc,
                )
                lt_findings = []
            if getattr(backend, "mode", "offline") != "offline":
                # The asset flipped to its online path after an offline error.
                # Its online call was refused above; retire the backend so later
                # requests do not keep attempting it.
                lt_findings = []
                self._backend = None
                self._mark_init_failed("languagetool_offline_unavailable")
                logger.warning(
                    "[grammar_check] LTBackend left offline mode; retired — local "
                    "rules only, retry after %ss", LT_INIT_RETRY_SECONDS,
                )

        merged = _gc.merge_findings(transcript, lt_findings, local_findings)
        all_errors = [_normalise_finding(f, transcript) for f in merged]

        # L8 — prioritise by severity weight, cap displayed at 10.
        prioritised = sorted(
            all_errors,
            key=lambda e: _SEVERITY_WEIGHT.get(e.severity, 1),
            reverse=True,
        )
        displayed = prioritised[:MAX_DISPLAYED_ERRORS]

        return GrammarCheckResult(
            errors=displayed,
            total_count=len(all_errors),
            displayed_count=len(displayed),
            cached=False,
        )

    async def check(
        self,
        transcript: str,
        *,
        question_id: Optional[str] = None,
        session_id: Optional[str] = None,
        response_id: Optional[str] = None,
        _health_probe: bool = False,
    ) -> Optional[GrammarCheckResult]:
        """Run the check and return a result, or ``None`` on silent skip.

        Silent-skip conditions (L9):
          - empty/whitespace transcript (no signal possible)
          - 15s timeout (L10)
          - any uncaught exception inside the sync worker
        """
        from services import provider_fixtures
        if provider_fixtures.fixture_mode_enabled() and not _health_probe:
            # _health_probe bypasses the fixture: /health/grammar-check runs a
            # known-bad sample to verify the REAL LanguageTool backend, and a
            # fixtured 0-error result would falsely report "degraded" (review
            # 2026-07-13).
            return GrammarCheckResult(errors=[], total_count=0, displayed_count=0, cached=False)
        if not transcript or not transcript.strip():
            return None

        sha = _hash_transcript(transcript)
        # The health probe measures the live backend; a cached result (possibly
        # computed while LanguageTool was down) would hide its real state.
        # Cache read happens before starting the 15s worker timeout.
        cached = None if _health_probe else await asyncio.to_thread(_cache_get, sha)
        if cached is not None:
            logger.info("[grammar_check] cache hit (%d errors)", cached.total_count)
            return cached

        events: list[FallbackEvent] = []
        start = time.monotonic()

        try:
            result = await asyncio.wait_for(
                asyncio.to_thread(self._run_sync, transcript),
                timeout=self._timeout_seconds,
            )
        except asyncio.TimeoutError:
            latency_ms = int((time.monotonic() - start) * 1000)
            logger.info(
                "[grammar_check] timeout after %.1fs — silent skip (L10)",
                self._timeout_seconds,
            )
            events.append(FallbackEvent(
                provider="grammar_check",
                attempt=0,
                outcome="non_retryable",
                latency_ms=latency_ms,
                error_status="timeout",
                error_type="TimeoutError",
            ))
            await self._persist_events_offloop(events, session_id, question_id, response_id)
            return None
        except Exception as exc:
            latency_ms = int((time.monotonic() - start) * 1000)
            logger.warning(
                "[grammar_check] worker raised %s — silent skip (L9): %s",
                type(exc).__name__, exc,
            )
            events.append(FallbackEvent(
                provider="grammar_check",
                attempt=0,
                outcome="non_retryable",
                latency_ms=latency_ms,
                error_status="exception",
                error_type=type(exc).__name__,
            ))
            await self._persist_events_offloop(events, session_id, question_id, response_id)
            return None

        latency_ms = int((time.monotonic() - start) * 1000)
        events.append(FallbackEvent(
            provider="grammar_check",
            attempt=0,
            outcome="success",
            latency_ms=latency_ms,
        ))
        await self._persist_events_offloop(events, session_id, question_id, response_id)

        if not _health_probe:
            await asyncio.to_thread(_cache_set, sha, result)
        return result

    async def _persist_events_offloop(
        self,
        events: list[FallbackEvent],
        session_id: Optional[str],
        question_id: Optional[str],
        response_id: Optional[str],
    ) -> None:
        try:
            await asyncio.to_thread(
                self._persist_events, events, session_id, question_id, response_id
            )
        except Exception as exc:  # noqa: BLE001
            logger.debug("[grammar_check] persist_events skipped (non-fatal): %s", exc)

    def _persist_events(
        self,
        events: list[FallbackEvent],
        session_id: Optional[str],
        question_id: Optional[str],
        response_id: Optional[str],
    ) -> None:
        if not events:
            return
        log_fallback_events(
            session_id=session_id,
            question_id=question_id,
            response_id=response_id,
            events=events,
            event_kind="grammar_check",
        )


# ── Module-level singleton + test seam ───────────────────────────────────────


_service: GrammarCheckService | None = None


def get_grammar_check_service() -> GrammarCheckService:
    """Lazy singleton — shared LTBackend across requests so Java
    cold-start cost is paid once per process."""
    global _service
    if _service is None:
        _service = GrammarCheckService()
    return _service


_INIT_FAILURE_MESSAGES: dict[str, str] = {
    "asset_missing": (
        "grammar asset (backend/assets/grammar-mindmap) is not importable — no grammar "
        "check runs at all, not even the local VI-learner rules"
    ),
    "languagetool_offline_unavailable": (
        "LanguageTool offline server unavailable (Java missing or LT jar not "
        "downloaded) — local VI-learner rules only; online fallback is disabled "
        "by policy"
    ),
    "backend_init_error": "LanguageTool backend init failed — local VI-learner rules only",
}


async def grammar_check_health() -> dict:
    """Sprint 14.9 (Codex F5) — deploy-time runtime probe for the grammar
    checker.

    The unit tests cover the VI-learner regex rules but NOT the real
    LanguageTool/JRE backend production depends on (Codex F5). This forces the
    lazy LTBackend to initialise and runs a check on a known-bad transcript, so
    a broken Java/LanguageTool runtime surfaces as ``degraded`` rather than
    silently falling back to regex-only.

    Always returns a dict — never raises (Pattern #29 silent-skip). The caller
    maps it onto an always-200 health response per the repo's probe convention.
    """
    svc = get_grammar_check_service()
    out: dict = {
        "status": "unknown",
        "languagetool_available": False,
        "backend_mode": None,
        "init_failure_reason": None,
        "sample_error_count": 0,
        "messages": [],
    }
    # Errors a working checker must catch. The first sentence is flagged by
    # LanguageTool; the second by the asset's VI-learner local rules, so
    # sample_error_count > 0 also proves the local layer runs when the
    # offline LanguageTool server is unavailable (CI smoke gate relies on it).
    sample = "I goes to school yesterday and I doesn't have time. She go to school every day."
    try:
        # Force the lazy (~5s) LTBackend init off the event loop.
        backend = await asyncio.to_thread(svc._ensure_backend)
        out["languagetool_available"] = backend is not None and not svc._backend_init_failed
        out["backend_mode"] = getattr(backend, "mode", None) if backend is not None else None

        result = await svc.check(sample, _health_probe=True)
        out["sample_error_count"] = result.total_count if result else 0

        if svc._backend_init_failed:
            out["status"] = "degraded"
            out["init_failure_reason"] = svc._backend_init_reason
            out["messages"].append(
                _INIT_FAILURE_MESSAGES.get(
                    svc._backend_init_reason or "",
                    "LanguageTool backend init failed — local VI-learner rules only",
                )
            )
        elif out["sample_error_count"] <= 0:
            out["status"] = "degraded"
            out["messages"].append("0 errors detected for a known-bad transcript")
        else:
            out["status"] = "healthy"
    except Exception:  # a health probe must never raise
        # The probe is public: the exception text (paths, hostnames, JVM
        # detail) is logged server-side only; callers get a stable code.
        logger.exception("[grammar_check] health probe failed")
        out["status"] = "error"
        out["error_code"] = "probe_failed"
        out["messages"].append("grammar-check probe failed — see server logs")
    return out


def set_grammar_check_service(service: GrammarCheckService | None) -> None:
    """Test seam — inject a stub or reset to None."""
    global _service
    _service = service
