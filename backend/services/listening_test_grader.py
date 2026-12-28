"""services/listening_test_grader.py — Sprint 13.5.

Pure functions for grading a Cambridge IELTS full-test attempt
(40 questions across 4 sections). The grader is exercise-type-aware:

  * ``dictation_gap_fill`` / ``dictation_short_answer`` — string match
    against the canonical answer + Andy's marking-guide alternatives.
    Case-insensitive, trim, collapse internal whitespace, and normalise
    curly apostrophes (``’`` / ``‘``) to ``'``. UK and US spelling variants
    are accepted via the variant map. Contractions are never expanded, so
    unauthored contractions do not match expanded forms.
  * ``mcq_3option`` / ``mcq_letter_label`` — single-letter match
    (case-insensitive, trimmed).

All matching is per-question (one user answer per q_num). Trap
mechanism analytics are rolled up to ``{mechanism: {caught, missed}}``
counts across the whole attempt.

The band-estimate map is the publicly published IELTS Listening
score → band conversion (Cambridge IELTS Official Guide). Scores
below 10 are reported qualitatively ("Below band 4.0") because the
official map only covers 10+.
"""

from __future__ import annotations

import re
import unicodedata
from typing import Any

from services.mock_response_policy import (
    ResponsePolicyError, attach_response_policies, policy_answer_matches,
    policy_alternatives, response_policy_ref, validate_option_group,
)


# ── Answer normalisation ───────────────────────────────────────────────────


# Straighten smart/curly single apostrophes (iOS/macOS smart punctuation and
# authored keys such as "St. Mary’s") before normalization so contractions and
# possessives compare identically without collapsing distinct contractions.
def _normalize_apostrophes(s: str) -> str:
    return s.replace("\u2019", "'").replace("\u2018", "'")


# UK ↔ US spelling pairs from Andy's marking guide. Both members of the
# pair are accepted on either side of the comparison. Extend as Andy
# adds tests.
_SPELLING_PAIRS: list[tuple[str, str]] = [
    ("colour", "color"),
    ("colours", "colors"),
    ("favourite", "favorite"),
    ("favour", "favor"),
    ("centre", "center"),
    ("theatre", "theater"),
    ("metre", "meter"),
    ("travelling", "traveling"),
    ("recognise", "recognize"),
    ("organise", "organize"),
    ("organisation", "organization"),
    ("realise", "realize"),
    ("analyse", "analyze"),
    ("practise", "practice"),
    ("defence", "defense"),
    ("licence", "license"),
    ("grey", "gray"),
    ("aluminium", "aluminum"),
]
_SPELLING_NORMAL: dict[str, str] = {}
for uk, us in _SPELLING_PAIRS:
    _SPELLING_NORMAL[uk.lower()] = uk.lower()
    _SPELLING_NORMAL[us.lower()] = uk.lower()                                # canonicalise to UK


def _canonical_spelling(token: str) -> str:
    return _SPELLING_NORMAL.get(token.lower(), token.lower())


def _strip_diacritics(s: str) -> str:
    # NFD decomposes "é" → "e" + U+0301; the comprehension drops the
    # combining marks (U+0300–U+036F), leaving the base letters.
    return "".join(
        c for c in unicodedata.normalize("NFD", s)
        if unicodedata.category(c) != "Mn"
    )


def normalize_answer(raw: str | None) -> str:
    """Normalise a user-typed answer for comparison.

    Steps: trim → normalise curly apostrophes (’/‘ → ') → strip diacritics →
    drop surrounding punctuation → collapse internal whitespace → lowercase →
    canonicalise UK/US spelling per token.
    Returns ``""`` for empty/None input.

    Diacritic strip (Sprint 20.13c, Interactive HTML Standards §5.3): the
    NFD pass lets "El Niño" match "El Nino" and "café" match "cafe". The
    existing IELTS Reading/Listening seeds carry zero non-ASCII characters
    in their answer keys (verified at sprint time), so this change is a
    forward-compatible improvement rather than a behavioural shift.
    """
    if raw is None:
        return ""
    s = str(raw).strip()
    if not s:
        return ""
    s = _normalize_apostrophes(s)
    s = _strip_diacritics(s)
    # Strip surrounding punctuation but preserve hyphens and apostrophes inside words.
    s = re.sub(r"^[^\w]+|[^\w]+$", "", s)
    s = re.sub(r"\s+", " ", s).lower()
    tokens = [_canonical_spelling(t) for t in s.split(" ")]
    return " ".join(tokens)


_LETTER_SET_RE = re.compile(r"^[A-H](\s*,\s*[A-H])+$", re.IGNORECASE)


def _letter_set(raw: str | None) -> list[str] | None:
    """"A, D" → ["a", "d"]. Anything else → None."""
    s = str(raw or "").strip()
    if s.startswith("(") and s.endswith(")") and s.count("(") == s.count(")") == 1:
        s = s[1:-1].strip()
    if not _LETTER_SET_RE.match(s):
        return None
    return [p.strip().lower() for p in s.split(",")]


def _expected_letters(grp: list[dict[str, Any]]) -> list[str]:
    """The letters a "Choose TWO" group expects, as a consumable multiset.

    Two shapes exist in the corpus and BOTH are graded here:

      per-slot   Q17.answer = "A"     Q18.answer = "D"
      whole-set  Q17.answer = "A, D"  Q18.answer = "A, D"

    The whole-set shape is what the Cambridge importer wrote. The player
    stores ONE letter per slot, so scoring it against ["a, d", "a, d"]
    could never match: every student who picked exactly the right two
    letters was still marked wrong on both questions (0/14 on a real
    sitting of C2-FINAL-20260726 — Cambridge 15 Test 4, Q17-20).

    Only collapse when every row carries the SAME set and that set has one
    letter per slot; anything else is data we do not understand, so fall
    back to reading each row as its own answer rather than guessing.

    Rows agree as SETS, not as strings: "A, D" and "D, A" are the same answer
    written two ways, and rejecting that pair would drop the whole group back
    to the fallback and score a fully correct student zero.
    """
    sets = [_letter_set(g.get("answer")) for g in grp]
    first = sets[0]
    if first and len(first) == len(grp) \
            and all(s is not None and sorted(s) == sorted(first) for s in sets):
        return list(first)
    return [normalize_answer(g.get("answer") or "") for g in grp]


def _optional_paren_variants(part: str) -> list[str]:
    """Expand up to four independent optional groups, retaining legacy forms."""
    groups = list(re.finditer(r"\([^()]+\)", part))
    if not groups:
        return [part]

    # Keep both original forms: even the old word-splitting omission (e.g.
    # car(-)sharing -> car sharing) must continue to earn credit.
    variants = [
        re.sub(r"\s*\([^()]+\)\s*", " ", part),
        part.replace("(", "").replace(")", ""),
    ]
    # Nested/unbalanced notation is not independent optional-group syntax.
    # Preserve its existing behavior, as with keys beyond the expansion cap.
    if len(groups) > 4 or re.search(r"[()]", re.sub(r"\([^()]+\)", "", part)):
        return variants

    for mask in range(1 << len(groups)):
        pieces = []
        cursor = 0
        for index, group in enumerate(groups):
            pieces.append(part[cursor:group.start()])
            if mask & (1 << index):
                pieces.append(group.group()[1:-1])
            elif (part[group.start() - 1:group.start()].isalnum()
                  and part[group.end():group.end() + 1].isalnum()):
                pieces.append("")
            else:
                pieces.append(" ")
            cursor = group.end()
        pieces.append(part[cursor:])
        variants.append(re.sub(r"\s+", " ", "".join(pieces)).strip())
    return list(dict.fromkeys(variants))


def answer_matches(user: str | None, expected: str, alternatives: list[str],
                   *, response_policy: dict | None = None,
                   number_forms: bool = False,
                   answer_forms: int = 0,
                   word_limit: int | None = None) -> bool:
    """Compare a user answer against the canonical answer + its
    alternatives. Cambridge answer keys sometimes retain their printed
    shorthand in persisted rows: "(food) consumption" means both
    "consumption" and "food consumption", while "flavour / flavor" means
    either side of the slash. Expand those authored conventions at comparison
    time as a compatibility guard; importers should still store the explicit
    primary/alternatives shape.

    Hyphenated forms count as single words (no special handling required —
    normalisation keeps the hyphen).
    """
    if response_policy is not None:
        return policy_answer_matches(user, response_policy)
    raw_user = str(user or "").strip()
    norm_user = normalize_answer(user)
    if not norm_user:
        return False
    candidates = [expected, *alternatives]
    for cand in candidates:
        if not cand:
            continue
        text = str(cand).strip()
        # Only a slash surrounded by whitespace is Cambridge answer-key
        # shorthand. Compact forms such as 24/04, and/or and input/output are
        # literal text and must remain intact.
        slash_parts = [text]
        if re.search(r"\s/\s", text):
            slash_parts = [
                part.strip()
                for part in re.split(r"\s+/\s+", text)
                if part.strip()
            ]
        for part in slash_parts:
            # Preserve byte-exact canonical round trips without sending the
            # authored parentheses through punctuation-stripping
            # normalisation, which would also accept malformed unmatched
            # parentheses such as ``an) apron``.
            if raw_user == part:
                return True
            variants = _optional_paren_variants(part)
            if any(normalize_answer(variant) == norm_user for variant in variants):
                return True
    if number_forms or answer_forms:
        return _extra_forms_match(raw_user, candidates, number_forms=number_forms,
                                  answer_forms=answer_forms, word_limit=word_limit)
    return False


def _extra_forms_match(raw_user: str, candidates: list[Any], *, number_forms: bool,
                       answer_forms: int, word_limit: int | None) -> bool:
    """The extra Listening-only branches, tried after every old rule failed,
    so they can only add matches. One order for both sides: (answer_forms:
    learner money symbols on the raw text) → normalize_answer → 348 number
    words → 356 answer forms.

    LIS-ANSWER-NUMBER-FORMS-1 (D-368): a key with a capitalised number word
    anywhere ("Seven Oaks") is a proper name, so the question keeps its
    number words as text. LIS-ANSWER-FORMS-RULES-1 (D-376): every form rule is
    read from the key's shape (``listening_answer_forms``).
    """
    from services.listening_number_forms import canonical_numbers, has_capitalised_number_word
    from services import listening_answer_forms as forms

    texts = [str(c).strip() for c in candidates if c]
    if not texts:
        return False
    numbers = number_forms and not any(has_capitalised_number_word(t) for t in texts)
    if not numbers and not answer_forms:
        return False

    def _prep(raw: str) -> str:
        norm = normalize_answer(raw)
        return canonical_numbers(norm) if numbers else norm

    # The 348 comparison always runs first on the learner's own text, so 356
    # can only add matches: "$15" for a "fifteen" key stays right even though
    # the money expansion turns it into "15 dollars".
    plain_user = _prep(raw_user)
    user = _prep(forms.learner_raw(raw_user)) if answer_forms else plain_user
    for text in texts:
        parts = ([p.strip() for p in re.split(r"\s+/\s+", text) if p.strip()]
                 if re.search(r"\s/\s", text) else [text])
        for part in parts:
            for variant in _optional_paren_variants(part):
                key = _prep(variant)
                if key == plain_user:
                    return True
                if not answer_forms:
                    continue
                shape = forms.KeyShape(key, word_limit)
                if (forms.canonical_forms(key, shape, learner=False)
                        == forms.canonical_forms(user, shape, learner=True)):
                    return True
                if (answer_forms >= 2
                        and forms.matches_v2(variant, raw_user, word_limit, _prep)):
                    return True
    return False


# ── Band-estimate map (Cambridge IELTS Listening official) ─────────────────


_BAND_MAP: list[tuple[int, float]] = [
    (39, 9.0),
    (37, 8.5),
    (35, 8.0),
    (32, 7.5),
    (30, 7.0),
    (26, 6.5),
    (23, 6.0),
    (18, 5.5),
    (16, 5.0),
    (13, 4.5),
    (10, 4.0),
]


def band_estimate(score: int) -> float | None:
    """Return the IELTS Listening band for a 0-40 raw score, or None
    when the score is below the published table (under 10).
    """
    for threshold, band in _BAND_MAP:
        if score >= threshold:
            return band
    return None


# ── Trap analytics ─────────────────────────────────────────────────────────


def rollup_trap_analytics(
    per_question_results: list[dict[str, Any]],
) -> dict[str, dict[str, int]]:
    """Aggregate per-question results into a trap-mechanism rollup.

    Input rows look like ``{q_num, correct, trap_mechanisms}`` (each
    mechanism counted separately). Output:

        {"paraphrase_t0": {"caught": 3, "missed": 1}, ...}

    "caught" = student answered correctly on a trap-bearing question.
    "missed" = student answered incorrectly on a trap-bearing question.
    Questions without trap_mechanisms contribute nothing.
    """
    out: dict[str, dict[str, int]] = {}
    for row in per_question_results:
        if row.get("self_check"):
            continue
        mechanisms = row.get("trap_mechanisms") or []
        if not mechanisms:
            continue
        bucket = "caught" if row.get("correct") else "missed"
        for m in mechanisms:
            if not m:
                continue
            slot = out.setdefault(m, {"caught": 0, "missed": 0})
            slot[bucket] += 1
    return out


# ── Section breakdown ─────────────────────────────────────────────────────


def section_breakdown(
    per_question_results: list[dict[str, Any]],
) -> dict[str, dict[str, int]]:
    """Group per-question results by Cambridge section convention
    (Q1-10 → s1, Q11-20 → s2, Q21-30 → s3, Q31-40 → s4).

    Returns ``{"s1": {"correct": N, "total": M}, ...}``.
    """
    out: dict[str, dict[str, int]] = {
        f"s{n}": {"correct": 0, "total": 0} for n in (1, 2, 3, 4)
    }
    for row in per_question_results:
        if row.get("self_check"):
            continue
        q_num = row.get("q_num")
        if not isinstance(q_num, int):
            continue
        section_num = ((q_num - 1) // 10) + 1
        if 1 <= section_num <= 4:
            key = f"s{section_num}"
            out[key]["total"] += 1
            if row.get("correct"):
                out[key]["correct"] += 1
    return out


# ── Top-level grading ──────────────────────────────────────────────────────


def scored_question_count(per_question: list[dict[str, Any]]) -> int:
    """Use persisted grading flags for score denominators, including history."""
    return sum(1 for row in per_question if not row.get("self_check"))


def self_check_count(per_question: list[dict[str, Any]]) -> int:
    return len(per_question) - scored_question_count(per_question)


def score_mode(per_question: list[dict[str, Any]]) -> str:
    scored = scored_question_count(per_question)
    if per_question and scored == 0:
        return "self_check_only"
    if 0 < scored < len(per_question):
        return "mixed"
    return "scored"


def has_band_table(total_questions: int, scored_questions: int | None = None) -> bool:
    """True when a Listening paper has a published raw/40 band table."""
    scored = total_questions if scored_questions is None else scored_questions
    return total_questions == 40 and scored == 40


def band_for(per_question: list[dict[str, Any]]) -> float | None:
    """The official raw/40 table applies only to a fully auto-scored paper."""
    if not has_band_table(len(per_question), scored_question_count(per_question)):
        return None
    return band_estimate(sum(1 for row in per_question if row.get("correct")))


def score_fields(score: int | None, per_question: list[dict[str, Any]]) -> dict[str, Any]:
    """Read-time display contract; never changes the persisted score/history."""
    mode = score_mode(per_question)
    return {
        "score": None if mode == "self_check_only" else score,
        "max_score": scored_question_count(per_question),
        "score_mode": mode,
        "self_check_count": self_check_count(per_question),
    }


NUMBER_FORMS_RULE = "number_forms"
ANSWER_FORMS_RULE = "answer_forms"
ANSWER_FORMS_2_RULE = "answer_forms_2"
# ``answer_forms`` is a level: 0 off, 1 (or True) = D-376's rules, 2 = plus
# LIS-ANSWER-FORMS-RULES-2. New gradings use the latest level; a stored row is
# always replayed with the level it was marked with (``row_rule_flags``).
ANSWER_FORMS_LATEST = 2


def answer_forms_allowed(attempt: dict[str, Any] | None) -> int:
    """The ``answer_forms`` level a new grading may use. D-376 is practice-only: an attempt that belongs to a mock sitting never
    gets the extra written forms, whether or not its paper was pinned (a legacy
    mock with no paper revision falls back to the live key rows, which carry no
    response policy). D-368 number forms keep their own, unchanged scope."""
    return 0 if (attempt or {}).get("sitting_id") else ANSWER_FORMS_LATEST


def row_uses_number_forms(row: dict[str, Any] | None) -> bool:
    """True when a stored ``grading_details`` row was marked with D-368's rules."""
    return NUMBER_FORMS_RULE in ((row or {}).get("rules") or [])


def row_rule_flags(row: dict[str, Any] | None) -> dict[str, int]:
    """The rule keywords that re-create how a stored row was marked:
    ``{"number_forms": …, "answer_forms": …}``. No mark = the old rules."""
    rules = (row or {}).get("rules") or []
    return {"number_forms": NUMBER_FORMS_RULE in rules, "answer_forms": 2 if ANSWER_FORMS_2_RULE in rules else int(ANSWER_FORMS_RULE in rules)}


def accepted_by_extra_forms(row: dict[str, Any] | None) -> bool:
    """True when a stored row is right only thanks to the extra written forms,
    so the review can say why an answer that differs from the key counted.
    Rows with their own matcher (policy, KEEP/CHANGE, grouped) are never
    flagged by the caller's plain comparison."""
    row = row or {}
    if (row.get("correct") is not True or not row.get("rules") or row.get("self_check")
            or row.get("group") or row.get("response_policy_ref")):
        return False
    return not answer_matches(row.get("user_answer"), str(row.get("expected") or ""),
                              row.get("alternatives") or [])


def check_answer(ak: dict[str, Any], user_answer: Any, *,
                 number_forms: bool = False,
                 answer_forms: int = 0) -> tuple[bool, list[Any]]:
    """Mark one ungrouped answer-key row; ``grade_attempt``'s single-question path.

    ``number_forms`` (Listening only, D-368) adds the "fifteen" = "15" branch
    and ``answer_forms`` (D-376) the time / am-pm / title / month / date /
    money / unit / hyphen forms; a pinned ``response_policy`` row ignores both
    and keeps its own matcher.

    Returns ``(is_correct, alternatives)``. Covers ``response_policy``
    alternatives and the proofread KEEP/CHANGE branch, so callers never need a
    second matcher. Grouped (``mcq_multi``) and self-check rows are not handled
    here: ``grade_attempt`` routes them before this point.
    """
    expected = ak.get("answer") or ""
    alternatives = ak.get("alternatives") or []
    if ak.get("response_policy") is not None:
        alternatives = policy_alternatives(ak["response_policy"], expected)
    if ak.get("template_kind") == "keep_change":
        raw = str(user_answer or "").strip()
        action = ak.get("keep_change_action")
        if action == "KEEP":
            return raw.upper() == "KEEP", alternatives
        correction = re.fullmatch(r"CHANGE:\s*(\S[\s\S]*)", raw, re.IGNORECASE)
        typed = correction.group(1).strip() if correction else ""
        is_correct = (action == "CHANGE" and bool(typed)
                      and normalize_answer(typed) != normalize_answer(ak.get("printed_value"))
                      and answer_matches(typed, expected, alternatives,
                                         response_policy=ak.get("response_policy"),
                                         number_forms=number_forms,
                                         answer_forms=answer_forms,
                                         word_limit=ak.get("word_limit")))
        return is_correct, alternatives
    return answer_matches(user_answer, expected, alternatives,
                          response_policy=ak.get("response_policy"),
                          number_forms=number_forms,
                          answer_forms=answer_forms,
                          word_limit=ak.get("word_limit")), alternatives


def grade_attempt(
    user_answers:    list[dict[str, Any]],
    answer_key:      list[dict[str, Any]],
    *,
    number_forms:    bool = False,
    answer_forms:    int = 0,
) -> dict[str, Any]:
    """Grade a complete attempt.

    Args:
        user_answers: list of ``{q_num, user_answer, ...}`` (extras ignored).
        answer_key:   list of ``{q_num, answer, alternatives,
                       trap_mechanisms}`` (the canonical answer-key
                       rows assembled from the test's exercises).

    Returns:
        ``{score, max_score, band_estimate, per_question,
        trap_analytics, section_breakdown}``.

    ``per_question`` is sorted by ``q_num`` ascending, one row per
    answer-key entry. Missing user answers count as incorrect.

    ``number_forms`` (D-368): typed answers also match across number words and
    digits; ``answer_forms`` (D-376) adds the other written forms. EVERY
    ``per_question`` row then carries ``"rules"`` (``["number_forms"]``,
    ``["number_forms", "answer_forms"]``…) so a later re-check knows which
    rules marked the attempt. Both ``False`` leaves the output byte-for-byte
    as before.
    """
    user_by_q = {ua.get("q_num"): ua for ua in user_answers if ua.get("q_num")}
    per_question: list[dict[str, Any]] = []

    # A2 (P4) — pre-group mcq_multi answer-key rows by their shared group_key so
    # a "Choose TWO" pair is graded as a set (any-order), not slot-by-slot.
    mm_groups: dict[str, list] = {}
    for ak in answer_key:
        gk = ak.get("group_key")
        if gk and ak.get("template_kind") == "mcq_multi":
            mm_groups.setdefault(gk, []).append(ak)
    self_check_qs = {ak.get("q_num") for ak in answer_key if ak.get("scoring") == "self_check"}
    # A selection group is one task: a partially marked group is wholly unscored.
    for group in mm_groups.values():
        if any(ak.get("q_num") in self_check_qs for ak in group):
            self_check_qs.update(ak.get("q_num") for ak in group)
    graded_mm: set[str] = set()

    for ak in sorted(answer_key, key=lambda r: r.get("q_num") or 0):
        q_num = ak.get("q_num")
        if not isinstance(q_num, int):
            continue
        # Generic skip precedes every type-specific matcher, including future types.
        if q_num in self_check_qs:
            expected = ak.get("answer") or ""
            alternatives = (policy_alternatives(ak["response_policy"], expected)
                            if ak.get("response_policy") is not None else ak.get("alternatives") or [])
            per_question.append({
                "q_num": q_num, "self_check": True, "correct": None,
                "user_answer": (user_by_q.get(q_num) or {}).get("user_answer") or "",
                "expected": expected, "alternatives": alternatives,
                "trap_mechanisms": ak.get("trap_mechanisms") or [],
            })
            continue
        gk = ak.get("group_key")
        if gk and ak.get("template_kind") == "mcq_multi":
            # Score the whole group once (per-letter 1pt, any-order): a slot is
            # correct iff its pick is in the group's expected set, consuming each
            # expected letter at most once (handles duplicate picks).
            if gk in graded_mm:
                continue
            graded_mm.add(gk)
            grp = sorted(mm_groups[gk], key=lambda r: r.get("q_num") or 0)
            pinned = [g.get("response_policy") for g in grp]
            if any(policy is not None for policy in pinned):
                if not all(policy is not None and policy.get("kind") == "option_id" for policy in pinned):
                    raise ResponsePolicyError("A grouped task requires coherent pinned option policies")
                validate_option_group(grp)
                # Consume canonical rows, rather than a normalized label set:
                # no punctuation stripping or duplicate selection credit.
                remaining_rows = list(grp)
                group_expected = ", ".join(str(row.get("answer") or "") for row in grp)
                matched_by_q_num = {}
                for g in grp:
                    user_answer = (user_by_q.get(g["q_num"]) or {}).get("user_answer")
                    matched = next((row for row in remaining_rows if policy_answer_matches(user_answer, row["response_policy"])), None)
                    if matched is not None:
                        remaining_rows.remove(matched)
                    matched_by_q_num[g["q_num"]] = matched
                for g in grp:
                    user_answer = (user_by_q.get(g["q_num"]) or {}).get("user_answer")
                    matched = matched_by_q_num[g["q_num"]]
                    rationale = matched if matched is not None else remaining_rows.pop(0)
                    per_question.append({
                        "q_num": g["q_num"], "correct": matched is not None,
                        "user_answer": user_answer or "", "expected": group_expected,
                        "alternatives": policy_alternatives(rationale["response_policy"], rationale.get("answer")),
                        "trap_mechanisms": rationale.get("trap_mechanisms") or [],
                        "group": "mcq_multi", "response_policy_ref": response_policy_ref(rationale["response_policy"]),
                        "rationale_q_num": rationale["q_num"],
                    })
                continue
            remaining = _expected_letters(grp)
            for g in grp:
                gq = g.get("q_num")
                pick = normalize_answer((user_by_q.get(gq) or {}).get("user_answer"))
                ok = bool(pick) and pick in remaining
                if ok:
                    remaining.remove(pick)
                per_question.append({
                    "q_num":            gq,
                    "correct":          ok,
                    "user_answer":      (user_by_q.get(gq) or {}).get("user_answer") or "",
                    "expected":         g.get("answer") or "",
                    "alternatives":     g.get("alternatives") or [],
                    "trap_mechanisms":  g.get("trap_mechanisms") or [],
                    "group":            "mcq_multi",
                })
            continue

        expected = ak.get("answer") or ""
        trap_mechanisms = ak.get("trap_mechanisms") or []

        ua_row = user_by_q.get(q_num) or {}
        user_answer = ua_row.get("user_answer")
        is_correct, alternatives = check_answer(ak, user_answer, number_forms=number_forms,
                                                answer_forms=answer_forms)

        per_question.append({
            "q_num":            q_num,
            "correct":          is_correct,
            "user_answer":      user_answer or "",
            "expected":         expected,
            "alternatives":     alternatives,
            "trap_mechanisms":  trap_mechanisms,
            **({"response_policy_ref": response_policy_ref(ak["response_policy"])}
               if ak.get("response_policy") is not None else {}),
        })

    per_question.sort(key=lambda r: r.get("q_num") or 0)
    rules = ([NUMBER_FORMS_RULE] if number_forms else []) + ([ANSWER_FORMS_RULE] if answer_forms else [])
    if answer_forms >= 2:
        rules.append(ANSWER_FORMS_2_RULE)
    if rules:
        for row in per_question:
            row["rules"] = list(rules)
    score = sum(1 for r in per_question if r["correct"])
    max_score = scored_question_count(per_question)
    return {
        "score":             score,
        "max_score":         max_score,
        "score_mode":        score_mode(per_question),
        "self_check_count":  self_check_count(per_question),
        "band_estimate":     band_for(per_question),
        "per_question":      per_question,
        "trap_analytics":    rollup_trap_analytics(per_question),
        "section_breakdown": section_breakdown(per_question),
    }


# ── Helpers — extract answer key from exercise rows ────────────────────────


def collect_answer_key(exercise_rows: list[dict[str, Any]],
                       *, pinned_policies: dict | None = None) -> list[dict[str, Any]]:
    """Walk a test's exercise rows and flatten the per-question
    answer entries into a single list, ready for ``grade_attempt``.

    ``exercise_rows`` is the raw ``listening_exercises`` DB shape:
    each row has a ``payload`` dict carrying ``answers`` (the
    Sprint 13.4.2 parser output).

    Only callers supplying a protected admission snapshot may pass
    ``pinned_policies``; authored metadata is ignored by legacy callers.
    """
    out: list[dict[str, Any]] = []
    for row in exercise_rows:
        payload = row.get("payload") or {}
        tk = payload.get("template_kind")
        answers = payload.get("answers") or []
        questions_by_q = ({q.get("q_num"): q for q in payload.get("questions") or []}
                          if tk == "keep_change" else {})
        # D-376: a ONE WORD question keeps "car-park" ≠ "car park".
        word_limits = {q.get("q_num"): q.get("word_limit") for q in payload.get("questions") or []
                       if isinstance(q, dict) and isinstance(q.get("word_limit"), int)
                       and not isinstance(q.get("word_limit"), bool)}
        # A2 (P4) — a "Choose TWO" pair is ONE exercise spanning N q-slots,
        # graded any-order. Tag every entry of an mcq_multi exercise with a
        # shared group_key so grade_attempt can score the set, not slot-by-slot.
        group_key = (
            f"mm-{answers[0].get('q_num')}"
            if tk == "mcq_multi" and answers else None
        )
        for ans in answers:
            out.append({
                "q_num":           ans.get("q_num"),
                "answer":          ans.get("answer") or "",
                "alternatives":    ans.get("alternatives") or [],
                "notes":           ans.get("notes") or "",
                "trap_mechanisms": ans.get("trap_mechanisms") or [],
                "template_kind":   tk,
                "group_key":       group_key,
                **({"scoring": "self_check"} if ans.get("scoring") == "self_check" else {}),
                **({"word_limit": word_limits[ans.get("q_num")]} if ans.get("q_num") in word_limits else {}),
                **({"keep_change_action": ans.get("keep_change_action"),
                    "printed_value": (questions_by_q.get(ans.get("q_num")) or {}).get("printed_value", "")}
                   if tk == "keep_change" else {}),
            })
    return attach_response_policies(out, pinned_policies)


def grade_report_only_attempt(
    user_answers: list[dict[str, Any]],
    exercise_rows: list[dict[str, Any]],
    *, source_required: bool = False,
) -> dict[str, Any]:
    """Classify programme-form answers without producing a score or band.

    Only single/multiple choice and map labels are machine checked. Textual
    answers are preserved as ``unscored`` and paired with protected self-review
    material after submission. A malformed objective key is a technical error,
    never silently converted to an incorrect learner answer.
    """
    user_by_q = {
        row.get("q_num"): str(row.get("user_answer") or "")
        for row in user_answers if isinstance(row, dict) and row.get("q_num")
    }
    questions: dict[int, dict[str, Any]] = {}
    keys: dict[int, dict[str, Any]] = {}
    source_payload_valid = True
    review = {
        "solutions": {},
        "self_review": {},
        "audio_windows": {},
        "controlled_transcripts": {},
    }
    for row in exercise_rows:
        payload = row.get("payload") if isinstance(row, dict) else None
        if not isinstance(payload, dict) or payload.get("variant") != "programme_form_v1":
            continue
        is_source = source_required or payload.get("source_contract") == "source_book_v1"
        if is_source and payload.get("source_contract") != "source_book_v1":
            source_payload_valid = False
        for question in payload.get("questions") or []:
            if isinstance(question, dict) and isinstance(question.get("q_num"), int):
                questions[question["q_num"]] = dict(question, _source_item=is_source)
        for answer in payload.get("answers") or []:
            if isinstance(answer, dict) and isinstance(answer.get("q_num"), int):
                keys[answer["q_num"]] = answer
        for name in review:
            value = payload.get(name)
            if isinstance(value, dict):
                review[name].update(value)

    counts = {
        "checked_count": 0,
        "correct_count": 0,
        "unscored_count": 0,
        "blank_count": 0,
        "technical_error_count": 0,
        "completion_count": 0,
        "item_count": len(questions),
    }
    per_question: list[dict[str, Any]] = []
    objective_types = {"single_choice", "multiple_choice", "map_label"}
    self_review_types = {"short_answer", "written", "open_rubric"}
    for q_num in sorted(questions):
        question = questions[q_num]
        response_type = str(question.get("response_type") or "")
        raw = user_by_q.get(q_num, "")
        result: dict[str, Any] = {
            "q_num": q_num,
            "source_item_id": question.get("source_item_id"),
            "response_type": response_type,
            "user_answer": raw,
            "correct": None,
        }
        source_item = question.get("_source_item") is True
        mode = question.get("evaluation_mode") if source_item else None
        protected = (review["solutions"].get(str(q_num)) if mode == "objective_exact"
                     else review["self_review"].get(str(q_num))) or {}
        valid_source = (source_payload_valid and isinstance(protected, dict)
                        and mode in {"objective_exact", "self_review"}
                        and protected.get("review_accepted") is True
                        and protected.get("reviewer")
                        and protected.get("review_status") in {"CONFIRMED", "SUSPECT", "AMBIGUOUS"})
        if source_item:
            from services.listening_source_collection import source_explanation
            explanation = source_explanation(protected.get("explanation"))
            valid_source = valid_source and bool(explanation and explanation["why_vi"].strip() and explanation["evidence"] and all(row["quote"].strip() for row in explanation["evidence"]))
            if mode == "objective_exact":
                valid_source = valid_source and protected.get("review_status") == "CONFIRMED" and response_type in objective_types
                eligibility = protected.get("objective_eligibility") or {}
                valid_source = (valid_source and isinstance(eligibility, dict)
                                and eligibility.get("eligible") is True
                                and eligibility.get("status") in {"ACCEPTED", "APPROVED"}
                                and bool(eligibility.get("reviewer"))
                                and bool(re.fullmatch(r"[0-9a-f]{64}", str(eligibility.get("reviewed_content_sha256") or ""))))
                source_key = keys.get(q_num) or {}
                values = source_key.get("answers") or []
                options = question.get("options") or {}
                valid_source = valid_source and bool(values) and all(value in options for value in values) and set(values) == set(protected.get("expected") or [])
            result.update({"source_display_number": question.get("source_display_number"),
                "review_status": protected.get("review_status"), "answer_provenance": protected.get("answer_provenance")})
        if source_item and not valid_source:
            result["state"] = "technical_error"
            counts["technical_error_count"] += 1
        elif not raw.strip():
            result["state"] = "blank"
            counts["blank_count"] += 1
        elif source_item and mode == "self_review":
            result["state"] = "unscored"
            result["self_review"] = protected
            counts["unscored_count"] += 1
            counts["completion_count"] += 1
        elif response_type in objective_types:
            key = keys.get(q_num) or {}
            expected = [str(value).strip() for value in (key.get("answers") or [])
                        if str(value).strip()]
            if not expected:
                result["state"] = "technical_error"
                counts["technical_error_count"] += 1
            else:
                if response_type == "multiple_choice":
                    submitted = {
                        normalize_answer(value)
                        for value in re.split(r"\s*[,;|]\s*", raw)
                        if value.strip()
                    }
                    correct = submitted == {normalize_answer(value) for value in expected}
                else:
                    correct = normalize_answer(raw) in {
                        normalize_answer(value) for value in expected
                    }
                result.update({"state": "checked", "correct": correct, "expected": expected})
                counts["checked_count"] += 1
                counts["correct_count"] += int(correct)
                counts["completion_count"] += 1
        elif response_type in self_review_types:
            result["state"] = "unscored"
            result["self_review"] = review["self_review"].get(str(q_num)) or {}
            counts["unscored_count"] += 1
            counts["completion_count"] += 1
        else:
            result["state"] = "technical_error"
            counts["technical_error_count"] += 1
        per_question.append(result)
    return {**counts, "per_question": per_question, "review": review}


# Payload keys that must never reach a student before they have submitted.
#
# `answers` was the original Sprint 13.5 guard. It was not enough: the importer
# also writes a per-question `solutions` record, and a solution carries
# `**Answer:** …` as its own `answer` field (listening_fulltest_import
# `_classify_field`) — so the key was still being served in full, one level
# down, on the SAME response the guard exists to sanitise. `audio_windows` and
# `transcript_anchors` are softer but the same kind of thing: they say exactly
# where in the recording the answer sits, which is the skill being tested.
#
# Nothing pre-submit consumes any of these — the review page reads them from the
# review endpoint, the Luyện nhanh runner from /check, and the admin audit from
# its own endpoint. Removing them costs no feature.
_STUDENT_FORBIDDEN_PAYLOAD_KEYS = ("answers", "solutions", "audio_windows",
                                   "transcript_anchors",
                                   # LISTENING-0005: both contain protected
                                   # answers/evidence or controlled transcript
                                   # text and become available only after submit.
                                   "self_review", "controlled_transcripts",
                                   # Gist: `model_answer` LÀ đáp án, `rubric_keywords`
                                   # là bộ từ khoá chấm điểm — biết trước là biết phải
                                   # viết gì. Không mặt học viên nào đọc hai trường này
                                   # (`listening-gist.js` chỉ đọc `prompt_text`, còn
                                   # `keyword_matches` đến từ phản hồi chấm bài).
                                   "model_answer", "rubric_keywords")

# Đáp án LỒNG BÊN TRONG từng câu hỏi, không nằm ở mức đỉnh.
#
# Đây đúng là cái bẫy mà chú thích ngay trên đã kể một lần: bộ lọc cũ chỉ xoá
# khoá mức đỉnh, nên khoá vẫn được phục vụ đầy đủ ở một tầng sâu hơn, TRÊN CHÍNH
# response mà bộ lọc sinh ra để làm sạch. Ba chế độ dưới đây rơi vào đúng vết đó:
#
#   mcq        payload.questions[].answer_idx
#   true_false payload.statements[].answer
#
# Cả hai trang đều đã tự xoá ở client ("user must NOT see it in DOM",
# `listening-mcq.js:81`) — tức ý định đã đúng từ đầu, chỉ là dữ liệu vẫn đi tới
# trình duyệt và ai mở tab Network cũng đọc được.
#
# Chép chính tả KHÔNG bị ảnh hưởng, và lý do KHÔNG phải "tôi cố ý chừa ra":
# `segments` là CỘT MỨC ĐỈNH của `listening_exercises` (mig 057), nằm ngoài
# `payload`, nên bộ lọc này chưa từng với tới nó. Trang tìm bài bằng
# `Array.isArray(e.segments)` (`listening-dictation.js:101`). Tôi từng ghi ở đây
# rằng transcript nằm trong payload và "cố ý chừa" — sai mô hình, và một test
# viết theo mô hình sai đó đã xanh trên một hình dạng response mà trang thật sẽ
# từ chối (codex cục bộ #967 vòng 2).
_STUDENT_FORBIDDEN_NESTED = (
    ("questions", "answer_idx"),
    ("statements", "answer"),
)


def strip_answer_keys(exercise_rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Sprint 13.5 security guard — return exercise rows with every
    answer-revealing payload field removed, so the student-facing endpoint
    never leaks the key or its location.

    Mutates a shallow copy; original rows untouched.
    """
    safe: list[dict[str, Any]] = []
    for row in exercise_rows:
        copy = dict(row)
        # `payload` là JSONB NOT NULL nhưng cột KHÔNG ràng buộc phải là object
        # (`migrations/056_listening_module_foundation.sql:133`), nên một chuỗi,
        # số, hay mảng JSON hợp lệ sẽ làm `dict(...)` ném lỗi. Trước đây điều đó
        # vô hại vì chỉ route full-test gọi tới; nay route bài lẻ cũng gọi, nên
        # một dòng dị dạng sẽ thành 500 thay vì được trả về. ĐÓNG AN TOÀN: coi
        # như payload rỗng — thà mất nội dung một dòng hỏng còn hơn lộ đáp án
        # hoặc sập cả endpoint (codex cục bộ #967).
        raw_payload = copy.get("payload")
        payload = dict(raw_payload) if isinstance(raw_payload, dict) else {}
        if payload.get("source_contract") == "source_book_v1":
            # Source authoring may have arbitrary nested protected fields. Only
            # declared display fields survive; source blocks are signed/projected
            # separately at the canonical test boundary.
            allowed_questions = {"q_num", "source_item_id", "source_display_number", "source_block_id", "prompt",
                "response_type", "options", "selection_count", "word_limit", "evaluation_mode", "review_status", "choice_label_only", "fields"}
            payload = {key: payload[key] for key in ("variant", "source_contract", "source_collection_id", "source_day", "source_part_label") if key in payload} | {
                "questions": [{key: question[key] for key in allowed_questions if key in question}
                    for question in payload.get("questions") or [] if isinstance(question, dict)],
                "source_blocks": payload.get("source_blocks") or [],
            }
            for key in ("source_collection_id", "source_part_label", "variant"):
                if key in payload and not isinstance(payload[key], str):
                    payload.pop(key)
            if "source_day" in payload and not isinstance(payload["source_day"], int):
                payload.pop("source_day")
            for question in payload["questions"]:
                for key in ("q_num", "selection_count", "word_limit"):
                    if key in question and question[key] is not None and not isinstance(question[key], int):
                        question.pop(key)
                if "choice_label_only" in question and not isinstance(question["choice_label_only"], bool):
                    question.pop("choice_label_only")
                for key in ("source_item_id", "source_display_number", "source_block_id", "prompt", "response_type", "evaluation_mode", "review_status"):
                    if key in question and not isinstance(question[key], str):
                        question.pop(key)
                question["options"] = {str(key): str(value) for key, value in (question.get("options") or {}).items() if isinstance(value, str)}
                question["fields"] = [{key: field[key] for key in ("field_id", "prompt", "word_limit") if key in field and
                                        (isinstance(field[key], str) if key != "word_limit" else isinstance(field[key], int))}
                                      for field in question.get("fields") or [] if isinstance(field, dict)]
            from services.listening_source_collection import safe_source_block_metadata
            payload["source_blocks"] = [safe_source_block_metadata(block) for block in payload["source_blocks"] if isinstance(block, dict)]
        for key in _STUDENT_FORBIDDEN_PAYLOAD_KEYS:
            payload.pop(key, None)
        for list_key, item_key in _STUDENT_FORBIDDEN_NESTED:
            items = payload.get(list_key)
            if isinstance(items, list):
                payload[list_key] = [
                    {k: v for k, v in item.items() if k != item_key}
                    if isinstance(item, dict) else item
                    for item in items
                ]
        copy["payload"] = payload
        safe.append(copy)
    return safe
