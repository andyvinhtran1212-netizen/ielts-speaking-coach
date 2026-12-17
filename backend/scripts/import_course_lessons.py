"""Import one online course's lessons from a folder (COURSELESSON-0064 FR-047).

Dry run by default: prints the plan and every format problem, writes nothing::

    python -m scripts.import_course_lessons --course C1 --source /path/to/C1-lessons

``--execute`` writes. The whole batch is one upsert on ``(course_id,
lesson_code)``, which PostgREST runs as one statement (all rows or none), after
every check has passed. Running it twice on one folder changes nothing the
second time. The script never sets ``is_published`` or ``is_preview`` (new
lessons take the column default, false; existing lessons keep their flags) and
never deletes a lesson that is missing from the folder: it only warns.

Folder format and field rules: ``services/course_lesson_import.py``.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from typing import Any

from services.course_lesson_import import WRITE_FIELDS, build_plan, parse_course_dir

MAX_LISTED_PROBLEMS = 50


def _course(db, code: str) -> dict | None:
    rows = (db.table("courses").select("id, code, name").eq("code", code).limit(1).execute().data) or []
    return rows[0] if rows else None


def _existing(db, course_id: str) -> list[dict]:
    return (db.table("course_lessons").select("*").eq("course_id", course_id).execute().data) or []


def _banks_by_code(db, codes: set[str]) -> tuple[dict[str, list[str]], dict[str, dict]]:
    if not codes:
        return {}, {}
    rows = (db.table("quiz_banks").select("id, code, skill_area, is_published").in_("code", sorted(codes)).execute().data) or []
    out: dict[str, list[str]] = {}
    meta: dict[str, dict] = {}
    for row in rows:
        out.setdefault(row["code"], []).append(row["id"])
        meta[str(row["id"])] = row
    return out, meta


class BatchLog:
    """G09-T36 batch record, best effort (same contract as import_writing_samples)."""

    def __init__(self, module: Any, out=print):
        self.module, self.out, self.batch = module, out, None

    @classmethod
    def load(cls, out=print) -> "BatchLog":
        try:
            from services import import_batch_log  # type: ignore[attr-defined]
        except ImportError:
            out("CẢNH BÁO chưa có services/import_batch_log.py (G09-T36): ghi mà không có bản ghi lô")
            return cls(None, out)
        return cls(import_batch_log, out)

    def _call(self, name: str, *args, **kwargs):
        if self.module is None or (name != "start" and self.batch is None):
            return None
        try:
            return getattr(self.module, name)(*args, **kwargs)
        except Exception as exc:  # the record never fails the import
            self.out(f"CẢNH BÁO bản ghi lô {name} lỗi ({type(exc).__name__}: {exc}); vẫn tiếp tục")
            return None

    def start(self) -> None:
        self.batch = self._call("start", script="import_course_lessons", skill="course", mode="execute")

    def add(self, key: str, action: str) -> None:
        self._call("add_item", self.batch, kind="course_lesson", id=key, action=action)

    def finish(self, counts: dict) -> None:
        self._call("finish", self.batch, counts, None)


def run(course_code: str, source: Path, *, execute: bool, db, out=print, batch_log: BatchLog | None = None) -> int:
    """Return the exit code: 0 ok, 1 format or data problems, 2 unknown course."""
    course = _course(db, course_code)
    if course is None:
        out(f"Không có khoá nào mã {course_code!r}.")
        return 2
    parsed = parse_course_dir(source, course_code)
    existing = _existing(db, course["id"])
    wanted_banks = {l.practice_bank_slug for l in parsed.lessons if l.practice_bank_slug}
    banks_by_code, bank_meta = _banks_by_code(db, wanted_banks)
    items, warnings, problems = build_plan(parsed, existing, banks_by_code, bank_meta=bank_meta)

    for item in items:
        if item.action != "unchanged":
            out(f"{item.action.upper()} {item.lesson.lesson_code} (bài {item.lesson.lesson_no}) {item.lesson.path}")
    for warning in warnings:
        out(f"CẢNH BÁO {warning}")
    counts = {a: sum(1 for i in items if i.action == a) for a in ("insert", "update", "unchanged")}
    out(f"KẾ HOẠCH thêm={counts['insert']} sửa={counts['update']} không đổi={counts['unchanged']} "
        f"cảnh báo={len(warnings)} lỗi={len(problems)}")
    if problems:
        for problem in problems[:MAX_LISTED_PROBLEMS]:
            out(f"LỖI {problem}")
        if len(problems) > MAX_LISTED_PROBLEMS:
            out(f"LỖI ... và {len(problems) - MAX_LISTED_PROBLEMS} lỗi nữa")
        out("Không ghi gì: sửa hết lỗi rồi chạy lại.")
        return 1
    if not execute:
        out("Chạy thử: chưa ghi gì. Thêm --execute để ghi.")
        return 0

    changed = [i for i in items if i.action != "unchanged"]
    if not changed:
        out("Không có gì để ghi.")
        return 0
    log = batch_log or BatchLog.load(out)
    log.start()
    payload = [{"course_id": course["id"], **{k: i.row[k] for k in WRITE_FIELDS}} for i in changed]
    try:
        db.table("course_lessons").upsert(payload, on_conflict="course_id,lesson_code").execute()
    except Exception as exc:  # noqa: BLE001 - e.g. a lesson_no taken since the plan was built
        out(f"LỖI ghi DB, không ghi gì: {str(exc)[:300]}")
        out("Có thể dữ liệu vừa đổi (trùng lesson_no). Chạy lại dry-run rồi --execute lần nữa.")
        return 1
    for item in changed:
        log.add(item.lesson.lesson_code, item.action)
    log.finish(counts)
    out(f"ĐÃ GHI {len(changed)} bài (cờ is_published/is_preview không đổi).")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--course", required=True, help="mã khoá (courses.code), ví dụ C1")
    parser.add_argument("--source", required=True, help="thư mục nội dung của khoá")
    parser.add_argument("--execute", action="store_true", help="ghi vào DB (mặc định chỉ chạy thử)")
    args = parser.parse_args(argv)
    from database import supabase_admin
    return run(args.course, Path(args.source), execute=args.execute, db=supabase_admin)


if __name__ == "__main__":
    sys.exit(main())
