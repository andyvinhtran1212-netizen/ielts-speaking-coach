"""Accepted typed forms of a shared vocabulary card headword (Mục 769 · D-954)."""
import re
import unicodedata

_ABBREVIATIONS = {"sb", "sth", "sb's", "sb/sth", "sth/sb"}  # outside brackets, full words are real vocabulary
_PLACEHOLDERS = _ABBREVIATIONS | {"someone", "somebody", "something", "one's", "someone's"}
_DASHES = "\\-\u2010\u2011\u2013\u2014\u2212"
_QUOTES = "'\u2018\u2019\u02bc`"
_GROUP = re.compile(r"\(([^()]*)\)")


def _normalize(text: str) -> str:
    text = unicodedata.normalize("NFC", text or "")
    text = re.sub(f"[{_QUOTES}]", "'", text)
    text = re.sub(r"[()]", "", text)
    text = re.sub(f"[{_DASHES}]", " ", text)
    return " ".join(text.split()).lower()


def accepted_forms(headword: str) -> list[str]:
    """Longest first: whole note, note without sb/sth, note dropped.

    Empty when the headword has no word at all; callers compare verbatim then.
    """
    def without_placeholders(match):
        return " ".join(w for w in match.group(1).split()
                        if _normalize(w).rstrip(".") not in _PLACEHOLDERS)
    forms = {_normalize(headword), _normalize(_GROUP.sub(without_placeholders, headword)),
             _normalize(_GROUP.sub("", headword))}
    for form in tuple(forms):
        words = [w for w in form.split() if w.rstrip(".") not in _ABBREVIATIONS]
        if len(words) >= 2:
            forms.add(" ".join(words))
    return sorted(forms - {""}, key=len, reverse=True)


def is_accepted(answer: str, headword: str) -> bool:
    forms = accepted_forms(headword)
    if not forms:
        return (answer or "").strip().lower() == headword.strip().lower()
    return _normalize(answer) in forms


def _normalize_keep_parens(text: str) -> str:
    text = unicodedata.normalize("NFC", text or "")
    text = re.sub(f"[{_QUOTES}]", "'", text)
    text = re.sub(f"[{_DASHES}]", " ", text)
    return " ".join(text.split()).lower()


def forms_pattern(headword: str) -> re.Pattern:
    forms = accepted_forms(headword)
    if not forms:
        return re.compile(r"(?<!\w)" + re.escape(headword.strip()) + r"(?!\w)", re.I)

    candidates = list(forms)
    if "(" in headword or ")" in headword:
        literal = _normalize_keep_parens(headword)
        if literal and literal not in candidates:
            candidates.insert(0, literal)

    def one(form):
        return f"[\\s{_DASHES}]+".join(
            re.escape(w).replace("'", f"[{_QUOTES}]") for w in form.split())
    return re.compile(r"(?<!\w)(?:" + "|".join(map(one, candidates)) + r")(?!\w)", re.I)
