"""COURSE-LABEL-NO-DOUBLE-1 (D-362): how a course is named in learner copy.

Course titles are admin data and sometimes already start with "Khoá"; letters
used to prepend another one ("Khoá Khoá …"). ``course_label`` adds the word only
when the title does not already start with it. Titles are never rewritten.

Keep the rule identical to frontend/lib/course-label.mjs ``courseLabel``; both
tests read the shared cases in frontend/tests/fixtures/course-label-cases.json.
"""

from __future__ import annotations

import re
import unicodedata

# "khoá" / "khóa" (both accent placements), any case, followed by the end or a
# non-word character, so "Khoáng sản" is not taken for the prefix.
_COURSE_PREFIX = re.compile(r"^kh(?:oá|óa)(?!\w)", re.IGNORECASE)


def course_label(title: object, *, capital: bool = False) -> str:
    clean = unicodedata.normalize("NFC", title).strip() if isinstance(title, str) else ""
    word = "Khoá" if capital else "khoá"
    if not clean:
        return f"{word} học"
    if _COURSE_PREFIX.match(clean):
        return clean
    return f"{word} {clean}"
