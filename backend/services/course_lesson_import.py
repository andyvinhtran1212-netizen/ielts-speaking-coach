"""Read, validate and plan one course's lesson folder (COURSELESSON-0064 FR-047).

Pure functions, no database and no network: `scripts/import_course_lessons.py`
supplies the existing rows and does the write. The checks mirror migration 506
(`course_lessons`) so a bad file is reported by file and line before anything is
written.

Folder format (plan 5.6)::

    <source>/course.yaml              code: C1
    <source>/S01-<slug>/stage.yaml    stage_no: 1 / title: "..."
    <source>/S01-<slug>/B01.md        YAML front matter + Markdown body

`lesson_no` runs across the whole course. The import never sets `is_published`
or `is_preview`: new lessons take the column default (false) and existing
lessons keep their flags, because the field is not part of `WRITE_FIELDS`.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

LESSON_CODE_RE = re.compile(r"[A-Z0-9][A-Z0-9-]{0,15}")  # used with fullmatch: "$" would accept a trailing "\n"
YOUTUBE_REF_RE = re.compile(r"[A-Za-z0-9_-]{11}")  # an 11-char video id, never a URL or query
MAX_FILE_BYTES = 1_000_000
VIDEO_SOURCES = ("youtube", "private_host")
# The only columns the import writes. Flags are deliberately absent.
WRITE_FIELDS = (
    "stage_no", "stage_title", "lesson_no", "lesson_code", "title", "summary",
    "body_md", "video_source", "video_ref", "video_seconds", "practice_bank_id",
)
_FRONT_MATTER_RE = re.compile(r"\A---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|\Z)(.*)\Z", re.DOTALL)
_STAGE_DIR_RE = re.compile(r"^S\d+-.+$")


@dataclass
class Problem:
    path: str
    line: int | None
    message: str

    def __str__(self) -> str:
        where = f"{self.path}:{self.line}" if self.line else self.path
        return f"{where}: {self.message}"


@dataclass
class ParsedLesson:
    path: str
    stage_no: int
    stage_title: str
    lesson_no: int
    lesson_code: str
    title: str
    summary: str | None
    body_md: str
    video_source: str | None
    video_ref: str | None
    video_seconds: int | None
    practice_bank_slug: str | None


@dataclass
class ParsedCourse:
    code: str | None = None
    lessons: list[ParsedLesson] = field(default_factory=list)
    problems: list[Problem] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


def _line_of(text: str, key: str, offset: int = 0) -> int | None:
    """1-based line of the first `key:` at the start of a line in `text`."""
    match = re.search(rf"^{re.escape(key)}\s*:", text, re.MULTILINE)
    if not match:
        return None
    return text.count("\n", 0, match.start()) + 1 + offset


def _load_yaml(path: Path, rel: str, text: str, problems: list[Problem], offset: int = 0) -> dict | None:
    try:
        data = yaml.safe_load(text)
    except yaml.YAMLError as exc:
        mark = getattr(exc, "problem_mark", None)
        problems.append(Problem(rel, (mark.line + 1 + offset) if mark else None,
                                f"YAML không đọc được: {getattr(exc, 'problem', None) or exc}"))
        return None
    if not isinstance(data, dict):
        problems.append(Problem(rel, 1 + offset, "nội dung YAML phải là một bảng khoá: giá trị"))
        return None
    return data


def _int(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _text(value: Any) -> str | None:
    return value if isinstance(value, str) else None


def _read_text(path: Path, rel: str, problems: list) -> str | None:
    """Read one source file; a bad file becomes a Problem instead of a traceback."""
    try:
        if path.stat().st_size > MAX_FILE_BYTES:
            problems.append(Problem(rel, None, f"file lớn hơn {MAX_FILE_BYTES} byte"))
            return None
        return path.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        problems.append(Problem(rel, None, "file không phải UTF-8"))
    except OSError as exc:
        problems.append(Problem(rel, None, f"không đọc được file: {exc.strerror or exc}"))
    return None


def parse_course_dir(source: Path, course_code: str) -> ParsedCourse:
    """Parse every lesson under `source`; never raises on bad content."""
    out = ParsedCourse()
    problems = out.problems
    if not source.is_dir():
        problems.append(Problem(str(source), None, "không phải thư mục"))
        return out

    course_file = source / "course.yaml"
    if not course_file.is_file():
        problems.append(Problem("course.yaml", None, "thiếu file course.yaml"))
    else:
        course_text = _read_text(course_file, "course.yaml", problems)
        data = _load_yaml(course_file, "course.yaml", course_text, problems) if course_text is not None else None
        if data is not None:
            out.code = _text(data.get("code"))
            if out.code != course_code:
                problems.append(Problem("course.yaml", _line_of(course_text, "code"),
                                        f"code {data.get('code')!r} không khớp --course {course_code!r}"))

    stage_dirs = sorted(p for p in source.iterdir() if p.is_dir() and _STAGE_DIR_RE.match(p.name))
    if not stage_dirs:
        problems.append(Problem(str(source), None, "không có thư mục chặng nào (S01-<slug>)"))
    for skipped in sorted(p for p in source.iterdir() if p.is_dir() and not _STAGE_DIR_RE.match(p.name)):
        out.warnings.append(f"{skipped.name}/: tên thư mục không khớp S<số>-<slug>, bị bỏ qua")
    for stage_dir in stage_dirs:
        _parse_stage(source, stage_dir, out)
    return out


def _parse_stage(source: Path, stage_dir: Path, out: ParsedCourse) -> None:
    problems = out.problems
    rel_stage = f"{stage_dir.name}/stage.yaml"
    stage_file = stage_dir / "stage.yaml"
    stage_no = stage_title = None
    if not stage_file.is_file():
        problems.append(Problem(rel_stage, None, "thiếu file stage.yaml"))
    else:
        text = _read_text(stage_file, rel_stage, problems)
        data = _load_yaml(stage_file, rel_stage, text, problems) if text is not None else None
        if data is not None:
            stage_no, stage_title = _int(data.get("stage_no")), _text(data.get("title"))
            if stage_no is None or stage_no <= 0:
                problems.append(Problem(rel_stage, _line_of(text, "stage_no"), "stage_no phải là số nguyên > 0"))
            if not stage_title or not 1 <= len(stage_title) <= 200:
                problems.append(Problem(rel_stage, _line_of(text, "title"), "title chặng phải dài 1 đến 200 ký tự"))

    for lesson_file in sorted(stage_dir.glob("*.md")):
        rel = f"{stage_dir.name}/{lesson_file.name}"
        _parse_lesson(lesson_file, rel, stage_no, stage_title, out)


def _parse_lesson(path: Path, rel: str, stage_no, stage_title, out: ParsedCourse) -> None:
    problems = out.problems
    raw = _read_text(path, rel, problems)
    if raw is None:
        return
    match = _FRONT_MATTER_RE.match(raw)
    if not match:
        problems.append(Problem(rel, 1, "thiếu front matter YAML (khối --- ở đầu file)"))
        return
    fm_text, body = match.group(1), match.group(2)
    data = _load_yaml(path, rel, fm_text, problems, offset=1)
    if data is None:
        return
    before = len(problems)

    def bad(key: str, message: str) -> None:
        problems.append(Problem(rel, _line_of(fm_text, key, offset=1), f"{key}: {message}"))

    code = _text(data.get("lesson_code"))
    if code is None or not LESSON_CODE_RE.fullmatch(code):
        bad("lesson_code", f"{data.get('lesson_code')!r} không khớp ^[A-Z0-9][A-Z0-9-]{{0,15}}$")
    no = _int(data.get("lesson_no"))
    if no is None or no <= 0:
        bad("lesson_no", "phải là số nguyên > 0")
    title = _text(data.get("title"))
    if not title or not 1 <= len(title) <= 200:
        bad("title", "phải dài 1 đến 200 ký tự")
    summary = data.get("summary")
    if summary is not None and not isinstance(summary, str):
        bad("summary", "phải là chuỗi")
        summary = None

    video_source = video_ref = video_seconds = None
    video = data.get("video")
    if video is not None:
        if not isinstance(video, dict):
            bad("video", "phải có dạng {source, ref, seconds}")
        else:
            video_source, video_ref = _text(video.get("source")), _text(video.get("ref"))
            if video_source not in VIDEO_SOURCES:
                bad("video", f"source phải là một trong {', '.join(VIDEO_SOURCES)}")
            if not video_ref or not video_ref.strip():
                bad("video", "ref không được rỗng")
            elif video_source == "youtube" and not YOUTUBE_REF_RE.fullmatch(video_ref):
                bad("video", "ref youtube phải là mã video 11 ký tự [A-Za-z0-9_-], không phải URL")
            if "seconds" in video and video["seconds"] is not None:
                video_seconds = _int(video["seconds"])
                if video_seconds is None or video_seconds <= 0:
                    bad("video", "seconds phải là số nguyên > 0")
    slug = data.get("practice_bank_slug")
    if slug is not None and (not isinstance(slug, str) or not slug.strip()):
        bad("practice_bank_slug", "phải là chuỗi không rỗng")
        slug = None
    if stage_no is None or stage_title is None:
        problems.append(Problem(rel, None, "chặng của bài này không hợp lệ (xem lỗi stage.yaml)"))

    if len(problems) == before and stage_no is not None and stage_title is not None:
        out.lessons.append(ParsedLesson(
            path=rel, stage_no=stage_no, stage_title=stage_title, lesson_no=no, lesson_code=code,
            title=title, summary=summary, body_md=body.strip("\n") + "\n" if body.strip() else "",
            video_source=video_source, video_ref=video_ref, video_seconds=video_seconds,
            practice_bank_slug=slug.strip() if slug else None))


@dataclass
class PlanItem:
    action: str  # insert | update | unchanged
    lesson: ParsedLesson
    row: dict


def build_plan(parsed: ParsedCourse, existing: list[dict], banks_by_code: dict[str, list[str]],
               bank_meta: dict[str, dict] | None = None):
    """Return (items, warnings, problems). Any problem means: write nothing.

    `existing` are the course's current `course_lessons` rows; `banks_by_code`
    maps a `quiz_banks.code` to the ids that carry it (0 or 2+ is an error).
    `bank_meta` optionally maps resolved bank id to `{skill_area, is_published}`
    so non-openable banks emit clear import warnings (D-022).
    """
    problems = list(parsed.problems)
    extra_warnings: list[str] = []
    seen_code: dict[str, str] = {}
    seen_no: dict[int, str] = {}
    for lesson in parsed.lessons:
        if lesson.lesson_code in seen_code:
            problems.append(Problem(lesson.path, None,
                                    f"lesson_code {lesson.lesson_code} trùng với {seen_code[lesson.lesson_code]}"))
        seen_code.setdefault(lesson.lesson_code, lesson.path)
        if lesson.lesson_no in seen_no:
            problems.append(Problem(lesson.path, None,
                                    f"lesson_no {lesson.lesson_no} trùng với {seen_no[lesson.lesson_no]}"))
        seen_no.setdefault(lesson.lesson_no, lesson.path)

    by_code = {r["lesson_code"]: r for r in existing}
    holder_of_no = {r["lesson_no"]: r["lesson_code"] for r in existing}
    items: list[PlanItem] = []
    for lesson in parsed.lessons:
        bank_id = None
        if lesson.practice_bank_slug:
            ids = banks_by_code.get(lesson.practice_bank_slug, [])
            if len(ids) != 1:
                problems.append(Problem(lesson.path, None,
                                        f"practice_bank_slug {lesson.practice_bank_slug!r}: "
                                        + ("không có ngân hàng nào mã này" if not ids else f"{len(ids)} ngân hàng cùng mã, không rõ chọn cái nào")))
            else:
                bank_id = ids[0]
                meta = (bank_meta or {}).get(str(bank_id))
                if meta:
                    reasons: list[str] = []
                    if meta.get("skill_area") == "course":
                        reasons.append("thuộc loại 'course'")
                    if meta.get("is_published") is False:
                        reasons.append("chưa xuất bản (is_published = false)")
                    if reasons:
                        extra_warnings.append(
                            f"{lesson.path} ({lesson.lesson_code}): practice_bank_slug "
                            f"{lesson.practice_bank_slug!r} {' và '.join(reasons)}; "
                            "học viên sẽ chưa thấy mục luyện tập cho tới khi bộ câu hỏi hợp lệ và được xuất bản"
                        )
        holder = holder_of_no.get(lesson.lesson_no)
        if holder is not None and holder != lesson.lesson_code:
            problems.append(Problem(lesson.path, None,
                                    f"lesson_no {lesson.lesson_no} đang thuộc bài {holder} trong DB; "
                                    "đổi hoặc hoán đổi số bài cần làm riêng, script không làm"))
        row = {
            "stage_no": lesson.stage_no, "stage_title": lesson.stage_title,
            "lesson_no": lesson.lesson_no, "lesson_code": lesson.lesson_code,
            "title": lesson.title, "summary": lesson.summary, "body_md": lesson.body_md,
            "video_source": lesson.video_source, "video_ref": lesson.video_ref,
            "video_seconds": lesson.video_seconds, "practice_bank_id": bank_id,
        }
        current = by_code.get(lesson.lesson_code)
        if current is None:
            action = "insert"
        elif all(current.get(k) == row[k] for k in WRITE_FIELDS):
            action = "unchanged"
        else:
            action = "update"
        items.append(PlanItem(action, lesson, row))

    warnings = list(parsed.warnings) + extra_warnings + [
        f"{code}: có trong DB nhưng không có trong thư mục; giữ nguyên, không xoá"
        for code in sorted(by_code) if code not in seen_code
    ]
    return items, warnings, problems
