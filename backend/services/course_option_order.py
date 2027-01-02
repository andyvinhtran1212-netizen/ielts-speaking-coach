"""Display order of Course choice questions. Pure: no database client, so the
offline content check (scripts/private_content_rules.py) can use it too."""
from __future__ import annotations

import hashlib
import re

# Text that names a choice by its letter ("(A)", "phương án B", "D sai") only
# makes sense in the authored order. A bare B or D is enough; a bare A or C is
# not, because "a", "ô C" (complement) and similar are ordinary lesson text.
_NAMES_A_CHOICE = re.compile(
    r"(?<!\w)[BDE](?![\w'’])|\([A-Ea-e]\)"
    r"|(?:[Pp]hương án|[Đđ]áp án|[Ll]ựa chọn|[Cc]âu|[Pp]hần|[Bb]ản|[Oo]ption)\s+\**[AC](?!\w)"
    r"|(?:[Pp]hương án|[Đđ]áp án|(?<!\w)câu)\s+(?:trên|dưới|đầu|cuối|khác)(?!\w)|of the above"
    r"|(?<!\w)[A-E]\s*[–—-]\s*[A-E](?!\w)"
    r"|^\W*[AC]\s+(?:đúng|sai|không|là đáp án)"
    r"|(?<!\w)[Ff]rom A to [DE]"
    r"|(?<!\w)(?:[Cc]họn|[Kk]ey|[Ll]oại|[Cc]ả)\s+\**[AC](?!\w)"
    r"|(?:[Pp]hương án|[Đđ]áp án|[Ll]ựa chọn|[Oo]ption)\s*(?:là|:|đúng là)?\s*\**[A-Ea-e](?![\w'’])"
)


def course_option_order(row: dict) -> list[int] | None:
    """Display order for a Course choice question: `order[shown] = authored`.

    Some banks repeat one key pattern (A, B, C, D, A, ...), so tapping round the
    letters passes without reading. The order depends on `qid` only: every
    learner, a reload, the report and the teacher preview agree on the letters.
    `None` keeps the authored order. Answers are always stored as authored.
    """
    options = row.get("options")
    if row.get("type") not in (None, "mcq") or not isinstance(options, list) or len(options) < 3:
        return None
    traps = row.get("why_wrong")
    texts = [row.get("prompt"), row.get("explain"), *options,
             *(traps.values() if isinstance(traps, dict) else [])]
    if any(_NAMES_A_CHOICE.search(str(text or "")) for text in texts):
        return None
    qid = str(row.get("qid") or "")
    return sorted(range(len(options)),
                  key=lambda i: hashlib.sha256(f"{qid}:{i}".encode()).digest())


def course_question_as_shown(row: dict) -> dict:
    """The authored row with options, key and traps in the learner's order."""
    order = course_option_order(row)
    if order is None:
        return row
    answer, traps = row.get("answer"), row.get("why_wrong")
    return {
        **row,
        "options": [row["options"][i] for i in order],
        "answer": order.index(answer) if type(answer) is int and answer in order else answer,
        "why_wrong": ({str(shown): traps[str(i)] for shown, i in enumerate(order)
                       if str(i) in traps} if isinstance(traps, dict) else traps),
    }
