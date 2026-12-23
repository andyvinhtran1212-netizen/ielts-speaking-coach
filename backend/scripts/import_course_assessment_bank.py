"""Import one five-option, quiz-only Course assessment bank.

Example (dry-run by default)::

    python -m scripts.import_course_assessment_bank \
      --file MIDTERM-B01-B11_120.json --course C1 \
      --code C1-MIDTERM-B01-B11-120 --title "Giữa kỳ B01–B11 · 120 câu" \
      --kind midterm --expected-count 120

An end-of-course final declares the lessons it covers::

    python -m scripts.import_course_assessment_bank \
      --file FINAL-B01-B20_120.json --course C1 \
      --code C1-FINAL-B01-B20-120 --title "Cuối khoá B01–B20 · 120 câu" \
      --kind final --scope B01-B20 --expected-count 120

Add ``--commit`` only after the dry-run passes.  Course banks stay private and
become available through a class assignment; ``is_published`` never opens them.
"""

from __future__ import annotations

import argparse
import json
import logging
import re
import sys
from pathlib import Path

from services.course_assessment_import import (
    DEFAULT_SCOPE, AssessmentValidationError, canonical_lesson_scope,
    normalize_assessment_rows, source_sha256,
)


logging.basicConfig(level=logging.INFO, format="%(message)s")
logger = logging.getLogger("import-course-assessment")
MAX_LISTED_ERRORS = 50
_LESSON_CODE_RE = re.compile(r"B[0-9]{2}")


def _lesson_metadata(
    raw: list[dict], rows: list[dict],
) -> tuple[dict[str, str], dict[str, int]]:
    """Build validated ``meta.lesson_map`` and sorted ``meta.lesson_counts`` (FR-002)."""
    if len(raw) != len(rows):
        raise ValueError("Số dòng nguồn và dòng đã chuẩn hoá không khớp.")
    lesson_map: dict[str, str] = {}
    counts: dict[str, int] = {}
    for source, mapped in zip(raw, rows):
        qid = mapped["qid"]
        lesson = str(source.get("lesson_primary") or "").strip()
        if not _LESSON_CODE_RE.fullmatch(lesson):
            raise ValueError(f"[{qid}] mã buổi không hợp lệ: {lesson!r}.")
        lesson_map[qid] = lesson
        counts[lesson] = counts.get(lesson, 0) + 1
    return lesson_map, dict(sorted(counts.items()))


def _course(db, code: str) -> dict:
    rows = (db.table("courses").select("id, code, name")
            .eq("code", code).limit(1).execute().data) or []
    if not rows:
        raise SystemExit(f"Không có khoá nào mã {code!r}.")
    return rows[0]


def _commit_bank(db, *, existing: list[dict], payload: dict,
                 rows: list[dict]) -> tuple[str, object]:
    """Persist questions and metadata without exposing a half-updated bank."""
    if existing:
        bank_id = existing[0]["id"]
        written = db.rpc(
            "quiz_replace_course_assessment_bank", {
                "p_bank_id": bank_id, "p_payload": payload, "p_rows": rows,
            },
        ).execute().data
        logger.info("Bank đã có → cập nhật nguyên tử %s.", bank_id)
        return bank_id, written
    created_rows = db.rpc(
        "quiz_create_course_assessment_bank", {
            "p_payload": payload, "p_rows": rows,
        },
    ).execute().data or []
    if not created_rows:
        raise RuntimeError("Tạo bank nguyên tử không trả về kết quả.")
    result = created_rows[0]
    bank_id = result["bank_id"]
    logger.info("Đã tạo bank nguyên tử %s.", bank_id)
    return bank_id, result["written"]


def _bank_payload(*, course: dict, code: str, title: str, kind: str, scope: str,
                  expected_count: int, path: Path, raw: list[dict],
                  rows: list[dict]) -> dict:
    lesson_map, lesson_counts = _lesson_metadata(raw, rows)
    return {
        "code": code,
        "title": title,
        "skill_area": "course",
        "course_id": course["id"],
        "lesson_no": None,
        "words_count": len(rows),
        "source": f"course-{course['code']}-assessment-json",
        "is_published": False,
        "meta": {
            "nguon": path.name,
            "assessment_kind": kind,
            "scope": canonical_lesson_scope(scope),
            "question_format": "multiple_choice_5",
            "option_count": 5,
            "expected_question_count": expected_count,
            "sections": ["quiz"],
            "source_sha256": source_sha256(raw),
            "lesson_map": lesson_map,
            "lesson_counts": lesson_counts,
        },
    }


def _validation_report(errors: list[str]) -> str:
    lines = [f"Bộ đề còn {len(errors)} lỗi:", *errors[:MAX_LISTED_ERRORS]]
    if len(errors) > MAX_LISTED_ERRORS:
        lines.append(f"… còn {len(errors) - MAX_LISTED_ERRORS} lỗi")
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--file", required=True)
    parser.add_argument("--course", required=True)
    parser.add_argument("--code", required=True)
    parser.add_argument("--title", required=True)
    parser.add_argument("--kind", choices=("midterm", "post_midterm_practice", "final"),
                        required=True)
    parser.add_argument("--scope", default=DEFAULT_SCOPE,
                        help="Các buổi đề được phủ, ví dụ B01-B20 (mặc định B01-B11).")
    parser.add_argument("--expected-count", type=int, required=True)
    parser.add_argument("--commit", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    path = Path(args.file)
    if not path.is_file():
        raise SystemExit(f"Không thấy tệp {path}.")
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        rows = normalize_assessment_rows(
            raw, expected_count=args.expected_count, scope=args.scope)
    except AssessmentValidationError as exc:
        # Nothing has been written yet; --commit is refused the same way.
        raise SystemExit(_validation_report(exc.errors)) from exc
    except (json.JSONDecodeError, ValueError) as exc:
        raise SystemExit(str(exc)) from exc

    logger.info("Bank: %s · %s · %s · phạm vi %s · %d câu trắc nghiệm × 5 đáp án",
                args.code, args.title, args.kind, canonical_lesson_scope(args.scope),
                len(rows))
    by_lesson: dict[str, int] = {}
    for source in raw:
        lesson = str(source.get("lesson_primary") or "?")
        by_lesson[lesson] = by_lesson.get(lesson, 0) + 1
    logger.info("Phủ bài: %s", ", ".join(
        f"{key}×{value}" for key, value in sorted(by_lesson.items())))
    logger.info("Section phụ: 0 · audio bắt buộc: 0")
    if not args.commit or args.dry_run:
        logger.info("THỬ KHÔ PASS. Thêm --commit để ghi thật.")
        return 0

    # Keep database initialisation out of dry-run: content validation must be
    # usable offline and must not need production credentials.
    from database import supabase_admin

    course = _course(supabase_admin, args.course)
    logger.info("Khoá: %s — %s", course["code"], course["name"])
    existing = (supabase_admin.table("quiz_banks").select("id, code")
                .eq("course_id", course["id"]).eq("code", args.code)
                .limit(1).execute().data) or []
    payload = _bank_payload(
        course=course, code=args.code, title=args.title, kind=args.kind,
        scope=args.scope, expected_count=args.expected_count, path=path,
        raw=raw, rows=rows,
    )
    try:
        bank_id, written = _commit_bank(
            supabase_admin, existing=existing, payload=payload, rows=rows,
        )
    except Exception as exc:  # noqa: BLE001
        logger.error(
            "Ghi câu hỏi hỏng; metadata bank cũ chưa bị đổi%s: %s",
            "; giao dịch tạo bank mới đã rollback" if not existing else "", exc,
        )
        return 1
    logger.info("Đã ghi %s câu; bank private và sẵn sàng để admin giao.", written)
    return 0


if __name__ == "__main__":
    sys.exit(main())
