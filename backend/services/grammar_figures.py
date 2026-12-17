"""Validated semantic figure blocks for Grammar Wiki articles.

Implements the 10 diagram families defined in ``specs/0084-grammar-wiki-figures``:
``sentence-anatomy``, ``noun-phrase``, ``timeline``, ``voice-shift``,
``clause-levels``, ``morphemes``, ``agreement``, ``error-pair``,
``role-translation``, and ``word-slot``.

All editorial strings are HTML-escaped on output, English phrases receive
``lang="en"``, decorative ``<svg>`` layers carry ``aria-hidden="true"``, and
invalid blocks are rejected with clear diagnostics rather than crashing an
article build.
"""
from __future__ import annotations

from html import escape
import re
from typing import Any, Callable


ALLOWED_FIGURES = frozenset({
    "sentence-anatomy",
    "noun-phrase",
    "timeline",
    "voice-shift",
    "clause-levels",
    "morphemes",
    "agreement",
    "error-pair",
    "role-translation",
    "word-slot",
})

MAX_FIGURES_PER_ARTICLE = 4
_MAX_SENTENCE_ANATOMY_PARTS = 6
_LANG_RE = re.compile(r"^[a-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$")
_ROLE_TOKEN_RE = re.compile(r"^[A-Za-z0-9+/\-]{1,12}$")
_CORE_ROLES = frozenset({"s", "v", "o", "c", "a"})
_MORPHEME_KINDS = frozenset({"prefix", "root", "derivational", "inflectional"})
_TIMELINE_KINDS = frozenset({"span", "point"})
_SENTENCE_ANATOMY_VARIANTS = frozenset({"block", "tree"})


def _text(value: Any) -> str:
    return str(value or "").strip()


def _esc(value: Any) -> str:
    return escape(_text(value), quote=True)


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _role_class(role: str) -> str:
    lowered = role.strip().lower()
    if lowered in _CORE_ROLES:
        return f"gw-role--{lowered}"
    return "gw-role--other"


def _lang_attr(lang: str) -> str:
    safe = lang if _LANG_RE.fullmatch(lang) else "en"
    return f'lang="{escape(safe, quote=True)}"'


def _normalize_span_clause(raw: Any, key_field: str) -> dict[str, str] | None:
    if isinstance(raw, str):
        text = _text(raw)
        return {"before": "", "focus": text, "after": ""} if text else None
    if not isinstance(raw, dict):
        return None
    focus = _text(raw.get(key_field))
    if not focus:
        return None
    return {
        "before": _text(raw.get("before")),
        "focus": focus,
        "after": _text(raw.get("after")),
    }


# ---------------------------------------------------------------------------
# Per-figure validators
# ---------------------------------------------------------------------------

def _validate_sentence_anatomy(raw: dict[str, Any], prefix: str) -> tuple[dict[str, Any], list[str]]:
    errors: list[str] = []
    variant = _text(raw.get("variant")) or "block"
    if variant not in _SENTENCE_ANATOMY_VARIANTS:
        errors.append(f"{prefix}.variant '{variant}' must be 'block' or 'tree'")

    rows_raw = raw.get("rows")
    if rows_raw is None and isinstance(raw.get("parts"), list):
        rows_raw = [{"parts": raw.get("parts"), "formula": _text(raw.get("formula"))}]

    if not isinstance(rows_raw, list) or not rows_raw:
        errors.append(f"{prefix}.rows must be a non-empty list")
        return {}, errors

    rows: list[dict[str, Any]] = []
    for r_idx, row in enumerate(rows_raw):
        if not isinstance(row, dict):
            errors.append(f"{prefix}.rows[{r_idx}] must be an object")
            continue
        parts_raw = row.get("parts")
        if not isinstance(parts_raw, list) or not parts_raw:
            errors.append(f"{prefix}.rows[{r_idx}].parts must be a non-empty list")
            continue
        if len(parts_raw) > _MAX_SENTENCE_ANATOMY_PARTS:
            errors.append(
                f"{prefix}.rows[{r_idx}].parts exceeds max {_MAX_SENTENCE_ANATOMY_PARTS} slots"
            )
            continue
        parts: list[dict[str, Any]] = []
        for p_idx, part in enumerate(parts_raw):
            if not isinstance(part, dict):
                errors.append(f"{prefix}.rows[{r_idx}].parts[{p_idx}] must be an object")
                continue
            text = _text(part.get("text"))
            role = _text(part.get("role"))
            if not text:
                errors.append(f"{prefix}.rows[{r_idx}].parts[{p_idx}].text is required")
            if not role or not _ROLE_TOKEN_RE.fullmatch(role):
                errors.append(f"{prefix}.rows[{r_idx}].parts[{p_idx}].role is required")
            parts.append({
                "text": text,
                "role": role,
                "optional": bool(part.get("optional", False)),
                "label_vi": _text(part.get("label_vi")),
            })
        rows.append({"parts": parts, "formula": _text(row.get("formula"))})

    return {"variant": variant, "rows": rows}, errors


def _validate_noun_phrase(raw: dict[str, Any], prefix: str) -> tuple[dict[str, Any], list[str]]:
    errors: list[str] = []
    head = _text(raw.get("head"))
    if not head:
        errors.append(f"{prefix}.head is required")

    before: list[dict[str, str]] = []
    before_raw = raw.get("before")
    if before_raw is not None:
        if not isinstance(before_raw, list):
            errors.append(f"{prefix}.before must be a list")
        else:
            for idx, item in enumerate(before_raw):
                if not isinstance(item, dict) or not _text(item.get("text")):
                    errors.append(f"{prefix}.before[{idx}].text is required")
                    continue
                before.append({
                    "text": _text(item.get("text")),
                    "label_vi": _text(item.get("label_vi")),
                })

    after: list[dict[str, Any]] = []
    after_raw = raw.get("after")
    if after_raw is not None:
        if not isinstance(after_raw, list):
            errors.append(f"{prefix}.after must be a list")
        else:
            for idx, item in enumerate(after_raw):
                if isinstance(item, str) and _text(item):
                    after.append({"text": _text(item), "n": idx + 1})
                    continue
                if not isinstance(item, dict) or not _text(item.get("text")):
                    errors.append(f"{prefix}.after[{idx}].text is required")
                    continue
                n_val = item.get("n")
                after.append({
                    "text": _text(item.get("text")),
                    "n": n_val if _is_int(n_val) and n_val > 0 else idx + 1,
                })

    verb_raw = raw.get("verb")
    verb: dict[str, str] | None = None
    if isinstance(verb_raw, dict) and _text(verb_raw.get("text")):
        verb = {"text": _text(verb_raw.get("text")), "note_vi": _text(verb_raw.get("note_vi"))}
    elif isinstance(verb_raw, str) and _text(verb_raw):
        verb = {"text": _text(verb_raw), "note_vi": ""}
    elif verb_raw is not None:
        errors.append(f"{prefix}.verb must specify text")

    inner_raw = raw.get("inner")
    inner: dict[str, str] | None = None
    if inner_raw is not None:
        if not isinstance(inner_raw, dict) or not _text(inner_raw.get("text")) or not _text(inner_raw.get("head")):
            errors.append(f"{prefix}.inner must include text and head")
        else:
            inner = {"text": _text(inner_raw.get("text")), "head": _text(inner_raw.get("head"))}

    return {
        "head": head,
        "before": before,
        "after": after,
        "verb": verb,
        "object": _text(raw.get("object")),
        "inner": inner,
    }, errors


def _validate_timeline(raw: dict[str, Any], prefix: str) -> tuple[dict[str, Any], list[str]]:
    errors: list[str] = []
    bars_raw = raw.get("bars")
    if not isinstance(bars_raw, list) or not 1 <= len(bars_raw) <= 2:
        errors.append(f"{prefix}.bars must contain 1 or 2 timeline bars")
        return {}, errors

    bars: list[dict[str, str]] = []
    for idx, bar in enumerate(bars_raw):
        if not isinstance(bar, dict):
            errors.append(f"{prefix}.bars[{idx}] must be an object")
            continue
        tense = _text(bar.get("tense"))
        sentence = _text(bar.get("sentence"))
        kind = _text(bar.get("kind")) or "span"
        if not tense:
            errors.append(f"{prefix}.bars[{idx}].tense is required")
        if not sentence:
            errors.append(f"{prefix}.bars[{idx}].sentence is required")
        if kind not in _TIMELINE_KINDS:
            errors.append(f"{prefix}.bars[{idx}].kind '{kind}' must be 'span' or 'point'")
        bars.append({
            "tense": tense,
            "sentence": sentence,
            "kind": kind,
            "from": _text(bar.get("from")),
            "to": _text(bar.get("to")) or ("now" if kind == "span" else "past"),
            "note_vi": _text(bar.get("note_vi")),
        })

    return {"bars": bars}, errors


def _validate_voice_shift(raw: dict[str, Any], prefix: str) -> tuple[dict[str, Any], list[str]]:
    errors: list[str] = []
    source_raw = raw.get("source")
    target_raw = raw.get("target")
    moves_raw = raw.get("moves")

    if not isinstance(source_raw, list) or not source_raw:
        errors.append(f"{prefix}.source must be a non-empty list")
        source_raw = []
    if not isinstance(target_raw, list) or not target_raw:
        errors.append(f"{prefix}.target must be a non-empty list")
        target_raw = []
    if not isinstance(moves_raw, list) or not 1 <= len(moves_raw) <= 3:
        errors.append(f"{prefix}.moves must contain 1 to 3 moves")
        moves_raw = []

    source: list[dict[str, str]] = []
    source_keys: set[str] = set()
    for idx, item in enumerate(source_raw):
        if not isinstance(item, dict):
            errors.append(f"{prefix}.source[{idx}] must be an object")
            continue
        key, text, role = _text(item.get("key")), _text(item.get("text")), _text(item.get("role"))
        if not key or not text or not role:
            errors.append(f"{prefix}.source[{idx}] requires key, text, and role")
            continue
        source_keys.add(key)
        source.append({"key": key, "text": text, "role": role})

    target: list[dict[str, Any]] = []
    target_keys: set[str] = set()
    for idx, item in enumerate(target_raw):
        if not isinstance(item, dict):
            errors.append(f"{prefix}.target[{idx}] must be an object")
            continue
        key, text, role = _text(item.get("key")), _text(item.get("text")), _text(item.get("role"))
        if not key or not text or not role:
            errors.append(f"{prefix}.target[{idx}] requires key, text, and role")
            continue
        target_keys.add(key)
        target.append({
            "key": key,
            "text": text,
            "role": role,
            "note_vi": _text(item.get("note_vi")),
            "optional": bool(item.get("optional", False)),
        })

    moves: list[dict[str, Any]] = []
    for idx, move in enumerate(moves_raw):
        if not isinstance(move, dict):
            errors.append(f"{prefix}.moves[{idx}] must be an object")
            continue
        src_key = _text(move.get("from"))
        dst_key = _text(move.get("to"))
        if src_key not in source_keys or dst_key not in target_keys:
            errors.append(f"{prefix}.moves[{idx}] must reference valid source/target keys")
            continue
        n_val = move.get("n")
        moves.append({
            "n": n_val if _is_int(n_val) and n_val > 0 else idx + 1,
            "from": src_key,
            "to": dst_key,
            "required": bool(move.get("required", True)),
        })

    return {"source": source, "target": target, "moves": moves}, errors


def _validate_clause_levels(raw: dict[str, Any], prefix: str) -> tuple[dict[str, Any], list[str]]:
    errors: list[str] = []
    sentence = _text(raw.get("sentence"))
    if not sentence:
        errors.append(f"{prefix}.sentence is required")

    levels_raw = raw.get("levels")
    if not isinstance(levels_raw, list) or not 1 <= len(levels_raw) <= 3:
        errors.append(f"{prefix}.levels must contain 1 to 3 levels")
        return {}, errors

    levels: list[dict[str, Any]] = []
    for idx, lvl in enumerate(levels_raw):
        if not isinstance(lvl, dict):
            errors.append(f"{prefix}.levels[{idx}] must be an object")
            continue
        depth = lvl.get("level")
        if not _is_int(depth) or depth not in (1, 2, 3):
            errors.append(f"{prefix}.levels[{idx}].level must be 1, 2, or 3")
            continue
        parts_raw = lvl.get("parts")
        if not isinstance(parts_raw, list) or not parts_raw:
            errors.append(f"{prefix}.levels[{idx}].parts must be a non-empty list")
            continue
        parts: list[dict[str, str]] = []
        for p_idx, part in enumerate(parts_raw):
            if not isinstance(part, dict) or not _text(part.get("text")):
                errors.append(f"{prefix}.levels[{idx}].parts[{p_idx}].text is required")
                continue
            parts.append({"text": _text(part.get("text")), "role": _text(part.get("role"))})
        levels.append({"level": depth, "parts": parts, "note_vi": _text(lvl.get("note_vi"))})

    return {"sentence": sentence, "levels": levels}, errors


def _validate_morphemes(raw: dict[str, Any], prefix: str) -> tuple[dict[str, Any], list[str]]:
    errors: list[str] = []
    words_raw = raw.get("words")
    if not isinstance(words_raw, list) or not 1 <= len(words_raw) <= 3:
        errors.append(f"{prefix}.words must contain 1 to 3 words")
        return {}, errors

    words: list[dict[str, Any]] = []
    for idx, word in enumerate(words_raw):
        if not isinstance(word, dict):
            errors.append(f"{prefix}.words[{idx}] must be an object")
            continue
        pieces_raw = word.get("pieces")
        if not isinstance(pieces_raw, list) or not pieces_raw:
            errors.append(f"{prefix}.words[{idx}].pieces must be a non-empty list")
            continue
        pieces: list[dict[str, str]] = []
        for p_idx, piece in enumerate(pieces_raw):
            if not isinstance(piece, dict):
                errors.append(f"{prefix}.words[{idx}].pieces[{p_idx}] must be an object")
                continue
            text = _text(piece.get("text"))
            kind = _text(piece.get("kind"))
            label_vi = _text(piece.get("label_vi"))
            if not text or not label_vi:
                errors.append(f"{prefix}.words[{idx}].pieces[{p_idx}] requires text and label_vi")
            if kind not in _MORPHEME_KINDS:
                errors.append(f"{prefix}.words[{idx}].pieces[{p_idx}].kind '{kind}' is invalid")
            pieces.append({"text": text, "kind": kind, "label_vi": label_vi})
        words.append({"pieces": pieces, "meaning_vi": _text(word.get("meaning_vi"))})

    return {"words": words}, errors


def _validate_agreement(raw: dict[str, Any], prefix: str) -> tuple[dict[str, Any], list[str]]:
    errors: list[str] = []
    tokens_raw = raw.get("tokens")
    if not isinstance(tokens_raw, list) or len(tokens_raw) < 2:
        errors.append(f"{prefix}.tokens must contain at least 2 tokens")
        return {}, errors
    tokens = [_text(tok) for tok in tokens_raw]
    if any(not tok for tok in tokens):
        errors.append(f"{prefix}.tokens must not contain empty strings")

    pairs_raw = raw.get("pairs")
    if not isinstance(pairs_raw, list) or not 1 <= len(pairs_raw) <= 2:
        errors.append(f"{prefix}.pairs must contain 1 or 2 subject-verb pairs")
        pairs_raw = []

    pairs: list[dict[str, Any]] = []
    for idx, pair in enumerate(pairs_raw):
        if not isinstance(pair, dict):
            errors.append(f"{prefix}.pairs[{idx}] must be an object")
            continue
        subj = pair.get("subject")
        verb = pair.get("verb")
        note_vi = _text(pair.get("note_vi"))
        if not _is_int(subj) or not 0 <= subj < len(tokens):
            errors.append(f"{prefix}.pairs[{idx}].subject index out of range")
            continue
        if not _is_int(verb) or not 0 <= verb < len(tokens):
            errors.append(f"{prefix}.pairs[{idx}].verb index out of range")
            continue
        if not note_vi:
            errors.append(f"{prefix}.pairs[{idx}].note_vi is required")
        n_val = pair.get("n")
        pairs.append({
            "n": n_val if _is_int(n_val) and n_val > 0 else idx + 1,
            "subject": subj,
            "verb": verb,
            "main": bool(pair.get("main", idx == 0)),
            "note_vi": note_vi,
        })

    interrupter_raw = raw.get("interrupter")
    interrupter: dict[str, int] | None = None
    if interrupter_raw is not None:
        if not isinstance(interrupter_raw, dict):
            errors.append(f"{prefix}.interrupter must be an object")
        else:
            start = interrupter_raw.get("from")
            end = interrupter_raw.get("to")
            if not _is_int(start) or not _is_int(end) or not 0 <= start <= end < len(tokens):
                errors.append(f"{prefix}.interrupter range is out of tokens bounds")
            else:
                interrupter = {"from": start, "to": end}

    return {"tokens": tokens, "pairs": pairs, "interrupter": interrupter}, errors


def _validate_error_pair(raw: dict[str, Any], prefix: str) -> tuple[dict[str, Any], list[str]]:
    errors: list[str] = []
    pairs_raw = raw.get("pairs")
    if not isinstance(pairs_raw, list) or not 1 <= len(pairs_raw) <= 3:
        errors.append(f"{prefix}.pairs must contain 1 to 3 pairs")
        return {}, errors

    pairs: list[dict[str, Any]] = []
    for idx, pair in enumerate(pairs_raw):
        if not isinstance(pair, dict):
            errors.append(f"{prefix}.pairs[{idx}] must be an object")
            continue
        wrong = _normalize_span_clause(pair.get("wrong"), "error")
        right = _normalize_span_clause(pair.get("right"), "fix")
        reason_vi = _text(pair.get("reason_vi"))
        if wrong is None:
            errors.append(f"{prefix}.pairs[{idx}].wrong.error is required")
        if right is None:
            errors.append(f"{prefix}.pairs[{idx}].right.fix is required")
        if not reason_vi:
            errors.append(f"{prefix}.pairs[{idx}].reason_vi is required")
        if wrong is not None and right is not None:
            pairs.append({"wrong": wrong, "right": right, "reason_vi": reason_vi})

    return {"pairs": pairs}, errors


def _validate_role_translation(raw: dict[str, Any], prefix: str) -> tuple[dict[str, Any], list[str]]:
    errors: list[str] = []
    rows_raw = raw.get("rows")
    if not isinstance(rows_raw, list) or not rows_raw:
        errors.append(f"{prefix}.rows must be a non-empty list")
        return {}, errors

    rows: list[dict[str, str]] = []
    for idx, row in enumerate(rows_raw):
        if not isinstance(row, dict):
            errors.append(f"{prefix}.rows[{idx}] must be an object")
            continue
        role, en, vi = _text(row.get("role")), _text(row.get("en")), _text(row.get("vi"))
        if not role or not en or not vi:
            errors.append(f"{prefix}.rows[{idx}] requires role, en, and vi")
            continue
        rows.append({"role": role, "en": en, "vi": vi})

    inner_raw = raw.get("inner")
    inner: dict[str, Any] | None = None
    if inner_raw is not None:
        if not isinstance(inner_raw, dict):
            errors.append(f"{prefix}.inner must be an object")
        else:
            en_list = inner_raw.get("en")
            vi_list = inner_raw.get("vi")
            swaps_raw = inner_raw.get("swaps") or []
            if not isinstance(en_list, list) or not en_list or not isinstance(vi_list, list) or not vi_list:
                errors.append(f"{prefix}.inner requires non-empty en and vi token lists")
            elif not isinstance(swaps_raw, list):
                errors.append(f"{prefix}.inner.swaps must be a list")
            else:
                en_tokens = [_text(item) for item in en_list]
                vi_tokens = [_text(item) for item in vi_list]
                swaps: list[tuple[int, int]] = []
                for s_idx, swap in enumerate(swaps_raw):
                    if (
                        not isinstance(swap, (list, tuple))
                        or len(swap) != 2
                        or not _is_int(swap[0])
                        or not _is_int(swap[1])
                        or not 0 <= swap[0] < len(en_tokens)
                        or not 0 <= swap[1] < len(vi_tokens)
                    ):
                        errors.append(f"{prefix}.inner.swaps[{s_idx}] has invalid indices")
                        continue
                    swaps.append((swap[0], swap[1]))
                inner = {
                    "en": en_tokens,
                    "vi": vi_tokens,
                    "swaps": swaps,
                    "note_vi": _text(inner_raw.get("note_vi")),
                }

    return {"rows": rows, "inner": inner}, errors


def _validate_word_slot(raw: dict[str, Any], prefix: str) -> tuple[dict[str, Any], list[str]]:
    errors: list[str] = []
    parts_raw = raw.get("parts")
    options_raw = raw.get("options")

    if not isinstance(parts_raw, list) or not parts_raw:
        errors.append(f"{prefix}.parts must be a non-empty list")
        parts_raw = []
    if not isinstance(options_raw, list) or len(options_raw) < 2:
        errors.append(f"{prefix}.options must contain at least 2 choices")
        options_raw = []

    parts: list[dict[str, Any]] = []
    blank_count = 0
    for idx, part in enumerate(parts_raw):
        if not isinstance(part, dict):
            errors.append(f"{prefix}.parts[{idx}] must be an object")
            continue
        if part.get("blank"):
            blank_count += 1
            need_vi = _text(part.get("need_vi"))
            if not need_vi:
                errors.append(f"{prefix}.parts[{idx}].need_vi is required for blank slot")
            parts.append({"blank": True, "need_vi": need_vi})
        else:
            text = _text(part.get("text"))
            if not text:
                errors.append(f"{prefix}.parts[{idx}].text is required")
            parts.append({
                "blank": False,
                "text": text,
                "label_vi": _text(part.get("label_vi")),
                "clue": bool(part.get("clue", False)),
            })
    if parts_raw and blank_count == 0:
        errors.append(f"{prefix}.parts must include at least one blank slot")

    options: list[dict[str, Any]] = []
    correct_count = 0
    for idx, opt in enumerate(options_raw):
        if not isinstance(opt, dict):
            errors.append(f"{prefix}.options[{idx}] must be an object")
            continue
        key = _text(opt.get("key")) or chr(65 + idx)
        text = _text(opt.get("text"))
        pos_vi = _text(opt.get("pos_vi"))
        is_correct = bool(opt.get("correct", False))
        if is_correct:
            correct_count += 1
        if not text or not pos_vi:
            errors.append(f"{prefix}.options[{idx}] requires text and pos_vi")
        options.append({"key": key, "text": text, "pos_vi": pos_vi, "correct": is_correct})

    if options_raw and correct_count != 1:
        errors.append(f"{prefix}.options must have exactly 1 option with correct: true")

    return {"parts": parts, "options": options}, errors


_VALIDATORS: dict[str, Callable[[dict[str, Any], str], tuple[dict[str, Any], list[str]]]] = {
    "sentence-anatomy": _validate_sentence_anatomy,
    "noun-phrase": _validate_noun_phrase,
    "timeline": _validate_timeline,
    "voice-shift": _validate_voice_shift,
    "clause-levels": _validate_clause_levels,
    "morphemes": _validate_morphemes,
    "agreement": _validate_agreement,
    "error-pair": _validate_error_pair,
    "role-translation": _validate_role_translation,
    "word-slot": _validate_word_slot,
}


def validate_figure_block(raw: dict[str, Any], block: dict[str, Any], prefix: str) -> list[str]:
    """Validate and enrich ``block`` in place for a ``type == 'figure'`` entry."""
    errors: list[str] = []
    figure_kind = _text(raw.get("figure"))
    alt_vi = _text(raw.get("alt_vi"))
    caption_vi = _text(raw.get("caption_vi"))
    source_vi = _text(raw.get("source_vi") or raw.get("source_note"))
    lang = _text(raw.get("lang")) or "en"

    if not _LANG_RE.fullmatch(lang):
        errors.append(f"{prefix}.lang '{lang}' is not a valid language tag")
        lang = "en"
    if not alt_vi:
        errors.append(f"{prefix}.alt_vi is required")
    if figure_kind not in ALLOWED_FIGURES:
        errors.append(f"{prefix}.figure '{figure_kind}' is not supported")
        return errors

    payload, kind_errors = _VALIDATORS[figure_kind](raw, prefix)
    errors.extend(kind_errors)
    if not errors:
        block.update({
            "figure": figure_kind,
            "alt_vi": alt_vi,
            "caption_vi": caption_vi,
            "source_vi": source_vi,
            "lang": lang,
            **payload,
        })
    return errors


# ---------------------------------------------------------------------------
# Per-figure renderers
# ---------------------------------------------------------------------------

def _render_sentence_anatomy(block: dict[str, Any], lang: str) -> str:
    la = _lang_attr(lang)
    variant = block.get("variant") or "block"
    row_html: list[str] = []
    for row in block["rows"]:
        parts = row["parts"]
        tree_svg = ""
        if variant == "tree" and parts:
            n = len(parts)
            width = 560
            lines = [f'<line x1="{width // 2}" y1="4" x2="{width // 2}" y2="18" />']
            if n > 1:
                first_x = int(width * 0.5 / n)
                last_x = int(width * (n - 0.5) / n)
                lines.append(f'<line x1="{first_x}" y1="18" x2="{last_x}" y2="18" />')
            for idx in range(n):
                cx = int(width * (idx + 0.5) / n)
                lines.append(f'<line x1="{cx}" y1="18" x2="{cx}" y2="40" />')
            tree_svg = (
                f'<svg class="gw-sa-tree-svg" viewBox="0 0 {width} 42" '
                f'preserveAspectRatio="none" aria-hidden="true">{"".join(lines)}</svg>'
            )

        boxes: list[str] = []
        for part in parts:
            opt_cls = " gw-sa-box--opt" if part.get("optional") else ""
            opt_txt = " · tùy chọn" if part.get("optional") else ""
            extra = f'<span class="gw-sa-label">{_esc(part["label_vi"])}</span>' if part.get("label_vi") else ""
            boxes.append(
                f'<div class="gw-sa-box {_role_class(part["role"])}{opt_cls}">'
                f'<span class="gw-sa-text" {la}>{_esc(part["text"])}</span>'
                f'<span class="gw-sa-role">{_esc(part["role"])}{opt_txt}</span>{extra}</div>'
            )
        formula = f'<div class="gw-sa-formula">{_esc(row["formula"])}</div>' if row.get("formula") else ""
        row_html.append(
            f'<div class="gw-sa-row">{tree_svg}<div class="gw-sa-blocks">{"".join(boxes)}</div>{formula}</div>'
        )
    return f'<div class="gw-sa gw-sa--{escape(variant, quote=True)}">{"".join(row_html)}</div>'


def _render_noun_phrase(block: dict[str, Any], lang: str) -> str:
    la = _lang_attr(lang)
    parts: list[str] = []
    if block["before"]:
        before_items = "".join(
            '<div class="gw-np-mod gw-np-mod--pre">'
            f'<span class="gw-np-tok" {la}>{_esc(item["text"])}</span>'
            + (f'<small>{_esc(item["label_vi"])}</small>' if item.get("label_vi") else "")
            + "</div>"
            for item in block["before"]
        )
        parts.append(f'<div class="gw-np-group gw-np-group--before">{before_items}</div>')

    parts.append(
        f'<div class="gw-np-head-wrap"><span class="gw-np-head" {la}>{_esc(block["head"])}</span>'
        '<small>Danh từ chính</small></div>'
    )

    if block["after"]:
        after_items = "".join(
            f'<div class="gw-np-mod gw-np-mod--post"><span class="gw-np-num">{item["n"]}</span>'
            f'<span class="gw-np-tok" {la}>{_esc(item["text"])}</span></div>'
            for item in block["after"]
        )
        parts.append(f'<div class="gw-np-group gw-np-group--after">{after_items}</div>')

    if block.get("verb"):
        verb = block["verb"]
        note = f'<small>{_esc(verb["note_vi"])}</small>' if verb.get("note_vi") else ""
        parts.append(f'<div class="gw-np-verb"><span class="gw-np-tok" {la}>{_esc(verb["text"])}</span>{note}</div>')

    if block.get("object"):
        parts.append(f'<div class="gw-np-obj"><span class="gw-np-tok" {la}>{_esc(block["object"])}</span></div>')

    inner_html = ""
    if block.get("inner"):
        inner = block["inner"]
        inner_html = (
            f'<div class="gw-np-inner"><span class="gw-np-inner-lbl">Cụm lồng bên trong:</span> '
            f'<span {la}>{_esc(inner["text"])}</span> '
            f'<span class="gw-np-inner-head">(chính: <strong {la}>{_esc(inner["head"])}</strong>)</span></div>'
        )
    return f'<div class="gw-np"><div class="gw-np-flow">{"".join(parts)}</div>{inner_html}</div>'


def _render_timeline(block: dict[str, Any], lang: str) -> str:
    la = _lang_attr(lang)
    bars = block["bars"]
    row_h = 46
    svg_h = 34 + len(bars) * row_h
    now_x = 410
    past_x = 135
    future_x = 540

    svg_shapes = [
        f'<line x1="28" y1="{svg_h - 18}" x2="572" y2="{svg_h - 18}" class="gw-tl-axis" />',
        f'<line x1="{now_x}" y1="8" x2="{now_x}" y2="{svg_h - 12}" class="gw-tl-now-line" />',
        f'<text x="40" y="{svg_h - 4}" class="gw-tl-axislbl">Quá khứ</text>',
        f'<text x="{now_x}" y="{svg_h - 4}" text-anchor="middle" class="gw-tl-axislbl gw-tl-axislbl--now">Hiện tại</text>',
        f'<text x="556" y="{svg_h - 4}" text-anchor="end" class="gw-tl-axislbl">Tương lai</text>',
    ]
    rows: list[str] = []
    for idx, bar in enumerate(bars):
        cy = 24 + idx * row_h
        marker = chr(97 + idx)
        if bar["kind"] == "span":
            if bar["to"] == "past":
                end_x = now_x - 95
            elif bar["to"] in ("ongoing", "future"):
                end_x = future_x - 30
            else:
                end_x = now_x
            svg_shapes.append(
                f'<line x1="{past_x}" y1="{cy}" x2="{end_x}" y2="{cy}" class="gw-tl-span" />'
            )
            svg_shapes.append(f'<circle cx="{past_x}" cy="{cy}" r="5" class="gw-tl-dot" />')
            end_cls = "gw-tl-dot gw-tl-dot--open" if bar["to"] in ("ongoing", "future") else "gw-tl-dot"
            svg_shapes.append(f'<circle cx="{end_x}" cy="{cy}" r="5" class="{end_cls}" />')
        else:
            px = now_x if bar["to"] == "now" else (future_x - 50 if bar["to"] == "future" else past_x + 70)
            svg_shapes.append(f'<line x1="{px}" y1="{cy - 10}" x2="{px}" y2="{cy + 10}" class="gw-tl-tick" />')
            svg_shapes.append(f'<circle cx="{px}" cy="{cy}" r="5" class="gw-tl-dot gw-tl-dot--point" />')

        bounds = " → ".join(x for x in (bar.get("from"), bar.get("to")) if x)
        bounds_html = f'<span class="gw-tl-bounds">{_esc(bounds)}</span>' if bounds else ""
        note_html = f'<span class="gw-tl-note">{_esc(bar["note_vi"])}</span>' if bar.get("note_vi") else ""
        rows.append(
            f'<div class="gw-tl-row"><span class="gw-tl-tag">({marker})</span>'
            f'<div class="gw-tl-detail"><div class="gw-tl-meta">'
            f'<strong class="gw-tl-tense" {la}>{_esc(bar["tense"])}</strong>{bounds_html}</div>'
            f'<p class="gw-tl-sent" {la}>{_esc(bar["sentence"])}</p>{note_html}</div></div>'
        )

    svg = (
        f'<svg class="gw-tl-svg" viewBox="0 0 600 {svg_h}" aria-hidden="true">'
        f'{"".join(svg_shapes)}</svg>'
    )
    return f'<div class="gw-tl">{svg}<div class="gw-tl-list">{"".join(rows)}</div></div>'


def _render_voice_shift(block: dict[str, Any], lang: str) -> str:
    la = _lang_attr(lang)
    src_keys = {item["key"]: idx for idx, item in enumerate(block["source"])}
    dst_keys = {item["key"]: idx for idx, item in enumerate(block["target"])}
    src_n = max(len(block["source"]), 1)
    dst_n = max(len(block["target"]), 1)
    width = 560

    paths: list[str] = []
    legend_items: list[str] = []
    for move in block["moves"]:
        s_idx = src_keys.get(move["from"], 0)
        d_idx = dst_keys.get(move["to"], 0)
        x1 = int(width * (s_idx + 0.5) / src_n)
        x2 = int(width * (d_idx + 0.5) / dst_n)
        cls = "gw-vs-arrow" if move["required"] else "gw-vs-arrow gw-vs-arrow--opt"
        paths.append(f'<path d="M {x1} 4 C {x1} 26, {x2} 22, {x2} 44" class="{cls}" />')
        paths.append(f'<circle cx="{x2}" cy="44" r="3" class="gw-vs-head" />')
        req_lbl = "bắt buộc" if move["required"] else "có thể bỏ"
        legend_items.append(
            f'<li><span class="gw-vs-badge">{move["n"]}</span> '
            f'<span {la}>{_esc(block["source"][s_idx]["text"])}</span> → '
            f'<span {la}>{_esc(block["target"][d_idx]["text"])}</span> '
            f'<small>({req_lbl})</small></li>'
        )

    src_cards = "".join(
        f'<div class="gw-vs-card"><sup class="gw-vs-key">{_esc(item["key"])}</sup>'
        f'<span class="gw-vs-text" {la}>{_esc(item["text"])}</span>'
        f'<span class="gw-vs-role">{_esc(item["role"])}</span></div>'
        for item in block["source"]
    )
    dst_cards = "".join(
        f'<div class="gw-vs-card{" gw-vs-card--opt" if item.get("optional") else ""}">'
        f'<sup class="gw-vs-key">{_esc(item["key"])}</sup>'
        f'<span class="gw-vs-text" {la}>{_esc(item["text"])}</span>'
        f'<span class="gw-vs-role">{_esc(item["role"])}'
        + (f' · {_esc(item["note_vi"])}' if item.get("note_vi") else "")
        + "</span></div>"
        for item in block["target"]
    )
    svg = (
        f'<svg class="gw-vs-svg" viewBox="0 0 {width} 48" preserveAspectRatio="none" aria-hidden="true">'
        f'{"".join(paths)}</svg>'
    )
    return (
        '<div class="gw-vs">'
        f'<div class="gw-vs-band"><span class="gw-vs-bandlbl">Chủ động</span><div class="gw-vs-row">{src_cards}</div></div>'
        f'{svg}'
        f'<div class="gw-vs-band"><span class="gw-vs-bandlbl">Bị động</span><div class="gw-vs-row">{dst_cards}</div></div>'
        f'<ol class="gw-vs-legend">{"".join(legend_items)}</ol>'
        '</div>'
    )


def _render_clause_levels(block: dict[str, Any], lang: str) -> str:
    la = _lang_attr(lang)
    rows: list[str] = []
    for lvl in block["levels"]:
        parts_html = "".join(
            f'<span class="gw-cl-part"><span class="gw-cl-ptext" {la}>{_esc(part["text"])}</span>'
            + (f'<small>{_esc(part["role"])}</small>' if part.get("role") else "")
            + "</span>"
            for part in lvl["parts"]
        )
        note_html = f'<span class="gw-cl-note">{_esc(lvl["note_vi"])}</span>' if lvl.get("note_vi") else ""
        rows.append(
            f'<div class="gw-cl-row gw-cl-row--lvl{lvl["level"]}">'
            f'<span class="gw-cl-lvl">Tầng {lvl["level"]}</span>'
            f'<div class="gw-cl-parts">{parts_html}</div>{note_html}</div>'
        )
    return (
        '<div class="gw-cl">'
        f'<p class="gw-cl-sentence" {la}>{_esc(block["sentence"])}</p>'
        f'<div class="gw-cl-levels">{"".join(rows)}</div></div>'
    )


def _render_morphemes(block: dict[str, Any], lang: str) -> str:
    la = _lang_attr(lang)
    words_html: list[str] = []
    for word in block["words"]:
        pieces_html = "".join(
            f'<span class="gw-mp-piece gw-mp-piece--{escape(piece["kind"], quote=True)}">'
            f'<span class="gw-mp-text" {la}>{_esc(piece["text"])}</span>'
            f'<span class="gw-mp-label">{_esc(piece["label_vi"])}</span></span>'
            for piece in word["pieces"]
        )
        meaning = f'<div class="gw-mp-meaning">{_esc(word["meaning_vi"])}</div>' if word.get("meaning_vi") else ""
        words_html.append(f'<div class="gw-mp-word"><div class="gw-mp-pieces">{pieces_html}</div>{meaning}</div>')
    return f'<div class="gw-mp">{"".join(words_html)}</div>'


def _render_agreement(block: dict[str, Any], lang: str) -> str:
    la = _lang_attr(lang)
    tokens = block["tokens"]
    pairs = block["pairs"]
    inter = block.get("interrupter")
    n = len(tokens)
    width = 560

    token_pair_tags: dict[int, list[int]] = {}
    arcs: list[str] = []
    legend: list[str] = []
    for p_idx, pair in enumerate(pairs):
        token_pair_tags.setdefault(pair["subject"], []).append(pair["n"])
        token_pair_tags.setdefault(pair["verb"], []).append(pair["n"])
        x1 = int(width * (pair["subject"] + 0.5) / n)
        x2 = int(width * (pair["verb"] + 0.5) / n)
        mid = (x1 + x2) // 2
        top_y = 6 + p_idx * 14
        cls = "gw-ag-arc gw-ag-arc--main" if pair["main"] else "gw-ag-arc gw-ag-arc--sub"
        arcs.append(f'<path d="M {x1} 44 Q {mid} {top_y}, {x2} 44" class="{cls}" />')
        legend.append(
            f'<li><span class="gw-ag-badge">{pair["n"]}</span> '
            f'<span {la}>{_esc(tokens[pair["subject"]])}</span> ↔ '
            f'<span {la}>{_esc(tokens[pair["verb"]])}</span> — '
            f'<span>{_esc(pair["note_vi"])}</span></li>'
        )

    tok_spans: list[str] = []
    for idx, tok in enumerate(tokens):
        is_int = inter is not None and inter["from"] <= idx <= inter["to"]
        tags = "".join(f'<sup class="gw-ag-sup">{num}</sup>' for num in token_pair_tags.get(idx, []))
        classes = ["gw-ag-tok"]
        if is_int:
            classes.append("gw-ag-tok--int")
        if idx in token_pair_tags:
            classes.append("gw-ag-tok--linked")
        tok_spans.append(f'<span class="{" ".join(classes)}" {la}>{_esc(tok)}{tags}</span>')

    svg = (
        f'<svg class="gw-ag-svg" viewBox="0 0 {width} 48" preserveAspectRatio="none" aria-hidden="true">'
        f'{"".join(arcs)}</svg>'
    )
    return (
        '<div class="gw-ag">'
        f'{svg}<div class="gw-ag-tokens">{"".join(tok_spans)}</div>'
        f'<ol class="gw-ag-legend">{"".join(legend)}</ol></div>'
    )


def _render_clause_inline(clause: dict[str, str], span_cls: str, tag: str, lang: str) -> str:
    la = _lang_attr(lang)
    parts: list[str] = []
    if clause["before"]:
        parts.append(_esc(clause["before"]))
    parts.append(f'<{tag} class="{span_cls}">{_esc(clause["focus"])}</{tag}>')
    if clause["after"]:
        parts.append(_esc(clause["after"]))
    return f'<span class="gw-ep-clause" {la}>{" ".join(parts)}</span>'


def _render_error_pair(block: dict[str, Any], lang: str) -> str:
    cards: list[str] = []
    for pair in block["pairs"]:
        wrong_html = _render_clause_inline(pair["wrong"], "gw-ep-err", "del", lang)
        right_html = _render_clause_inline(pair["right"], "gw-ep-fix", "ins", lang)
        cards.append(
            '<div class="gw-ep-pair"><div class="gw-ep-cols">'
            f'<div class="gw-ep-cell gw-ep-cell--wrong"><span class="gw-ep-tag gw-ep-tag--wrong">Sai</span>{wrong_html}</div>'
            f'<div class="gw-ep-cell gw-ep-cell--right"><span class="gw-ep-tag gw-ep-tag--right">Đúng</span>{right_html}</div>'
            '</div>'
            f'<p class="gw-ep-reason"><strong>Vì sao:</strong> {_esc(pair["reason_vi"])}</p></div>'
        )
    return f'<div class="gw-ep">{"".join(cards)}</div>'


def _render_role_translation(block: dict[str, Any], lang: str) -> str:
    la = _lang_attr(lang)
    cols_html = "".join(
        f'<div class="gw-rt-col"><span class="gw-rt-en" {la}>{_esc(row["en"])}</span>'
        f'<span class="gw-rt-role">{_esc(row["role"])}</span>'
        f'<span class="gw-rt-vi">{_esc(row["vi"])}</span></div>'
        for row in block["rows"]
    )
    inner_html = ""
    if block.get("inner"):
        inner = block["inner"]
        en_n = max(len(inner["en"]), 1)
        vi_n = max(len(inner["vi"]), 1)
        width = 480
        swap_lines = "".join(
            f'<line x1="{int(width * (i + 0.5) / en_n)}" y1="2" '
            f'x2="{int(width * (j + 0.5) / vi_n)}" y2="30" class="gw-rt-swapline" />'
            for i, j in inner["swaps"]
        )
        en_spans = "".join(f'<span class="gw-rt-itok" {la}>{_esc(tok)}</span>' for tok in inner["en"])
        vi_spans = "".join(f'<span class="gw-rt-itok">{_esc(tok)}</span>' for tok in inner["vi"])
        note = f'<p class="gw-rt-note">{_esc(inner["note_vi"])}</p>' if inner.get("note_vi") else ""
        inner_html = (
            '<div class="gw-rt-inner">'
            f'<div class="gw-rt-irow">{en_spans}</div>'
            f'<svg class="gw-rt-svg" viewBox="0 0 {width} 32" preserveAspectRatio="none" aria-hidden="true">{swap_lines}</svg>'
            f'<div class="gw-rt-irow">{vi_spans}</div>{note}</div>'
        )
    return f'<div class="gw-rt"><div class="gw-rt-grid">{cols_html}</div>{inner_html}</div>'


def _render_word_slot(block: dict[str, Any], lang: str) -> str:
    la = _lang_attr(lang)
    parts_html: list[str] = []
    clue_labels: list[str] = []
    blank_need = ""
    for part in block["parts"]:
        if part.get("blank"):
            blank_need = part["need_vi"]
            parts_html.append(
                f'<span class="gw-ws-blank"><strong>[ ___ ]</strong>'
                f'<small>Cần: {_esc(part["need_vi"])}</small></span>'
            )
        else:
            clue_cls = " gw-ws-part--clue" if part.get("clue") else ""
            if part.get("clue"):
                clue_labels.append(part["text"] + (f' ({part["label_vi"]})' if part.get("label_vi") else ""))
            lbl = f'<small>{_esc(part["label_vi"])}</small>' if part.get("label_vi") else ""
            parts_html.append(
                f'<span class="gw-ws-part{clue_cls}"><span {la}>{_esc(part["text"])}</span>{lbl}</span>'
            )

    clue_summary = ""
    if clue_labels and blank_need:
        clue_summary = (
            f'<p class="gw-ws-clue-note">Dấu hiệu: '
            f'<span {la}>{_esc(", ".join(clue_labels))}</span> → chọn từ loại <strong>{_esc(blank_need)}</strong></p>'
        )

    options_html = "".join(
        f'<div class="gw-ws-opt{" gw-ws-opt--correct" if opt["correct"] else ""}">'
        f'<span class="gw-ws-key">{_esc(opt["key"])}</span>'
        f'<span class="gw-ws-opt-text" {la}>{_esc(opt["text"])}</span>'
        f'<span class="gw-ws-pos">{_esc(opt["pos_vi"])}</span>'
        + ('<span class="gw-ws-badge">Đúng</span>' if opt["correct"] else "")
        + "</div>"
        for opt in block["options"]
    )
    return (
        '<div class="gw-ws">'
        f'<div class="gw-ws-sentence">{"".join(parts_html)}</div>'
        f'{clue_summary}<div class="gw-ws-options">{options_html}</div></div>'
    )


_RENDERERS: dict[str, Callable[[dict[str, Any], str], str]] = {
    "sentence-anatomy": _render_sentence_anatomy,
    "noun-phrase": _render_noun_phrase,
    "timeline": _render_timeline,
    "voice-shift": _render_voice_shift,
    "clause-levels": _render_clause_levels,
    "morphemes": _render_morphemes,
    "agreement": _render_agreement,
    "error-pair": _render_error_pair,
    "role-translation": _render_role_translation,
    "word-slot": _render_word_slot,
}


def render_figure_block(block: dict[str, Any], *, figure_number: int) -> str:
    """Render one validated ``figure`` block wrapped in semantic ``<figure>``."""
    fig_type = block["figure"]
    lang = block.get("lang") or "en"
    inner_html = _RENDERERS[fig_type](block, lang)
    caption_sub = (
        f'<span class="gw-fig__sub"> — {_esc(block["caption_vi"])}</span>'
        if block.get("caption_vi")
        else ""
    )
    source_html = (
        f'<span class="gw-fig__source">{_esc(block["source_vi"])}</span>'
        if block.get("source_vi")
        else ""
    )
    return (
        f'<figure class="gw-fig gw-fig--{escape(fig_type, quote=True)}" '
        f'id="fig-{figure_number}" data-figure-id="{_esc(block["id"])}" '
        f'role="img" aria-label="{_esc(block["alt_vi"])}">'
        f'<div class="gw-fig__canvas">{inner_html}</div>'
        f'<figcaption class="gw-fig__cap">'
        f'<strong>Hình {figure_number}.</strong> {_esc(block["title"])}'
        f'{caption_sub}{source_html}'
        '</figcaption></figure>'
    )
