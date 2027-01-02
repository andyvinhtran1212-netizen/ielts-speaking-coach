"""Safe ZIP wrapper around ``services.course_lesson_import`` (COURSELESSON-0064 FR-047 / mục 1450).

Never modifies ``services/course_lesson_import.py``: extracts a validated ``.zip``
into a caller-provided temporary directory, checks every YAML block (size, token
scan for anchors/aliases and nesting depth, ``safe_load``), and only then calls
``parse_course_dir`` and ``build_plan``.
"""

from __future__ import annotations

import hashlib
import io
import json
import re
import stat
import tempfile
import zipfile
import zlib
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import yaml

from services import course_lesson_import as cli

MAX_ZIP_BYTES = 10 * 1024 * 1024       # 10 MB compressed archive
MAX_ZIP_ENTRIES = 500
MAX_UNCOMPRESSED_BYTES = 30 * 1024 * 1024  # 30 MB actual decompressed bytes
MAX_YAML_BYTES = 64 * 1024             # 64 KB per YAML file / front matter block
# Real courses use well under 1 KB per lesson. PyYAML reads about 100 KB a second,
# and the commit parses while it holds the course lock.
MAX_YAML_TOTAL_BYTES = 512 * 1024
MAX_YAML_DEPTH = 20
MAX_PROBLEM_LINES = 50
MAX_PROBLEM_MESSAGE_LEN = 300
_EXTRACT_CHUNK_BYTES = 64 * 1024
_PG_INT_MAX = 2_147_483_647
_ALLOWED_COMPRESS_TYPES = frozenset({zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED})
_DRIVE_PREFIX_RE = re.compile(r"^[A-Za-z]:")

_DEPTH_OPEN_TOKENS = (
    yaml.BlockMappingStartToken,
    yaml.BlockSequenceStartToken,
    yaml.FlowMappingStartToken,
    yaml.FlowSequenceStartToken,
)
_DEPTH_CLOSE_TOKENS = (
    yaml.BlockEndToken,
    yaml.FlowMappingEndToken,
    yaml.FlowSequenceEndToken,
)


@dataclass
class ZipImportProblem:
    path: str
    line: int | None
    message: str


@dataclass
class ZipImportPlan:
    items: list[cli.PlanItem] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    problems: list[ZipImportProblem] = field(default_factory=list)


def _clip(message: str) -> str:
    clean = str(message).strip()
    if len(clean) <= MAX_PROBLEM_MESSAGE_LEN:
        return clean
    return clean[:MAX_PROBLEM_MESSAGE_LEN - 3] + "..."


def _problem(path: str, line: int | None, message: str) -> ZipImportProblem:
    return ZipImportProblem(path=str(path), line=line, message=_clip(message))


def _cap(problems: list[ZipImportProblem]) -> list[ZipImportProblem]:
    return problems[:MAX_PROBLEM_LINES]


def _is_ignored(parts: tuple[str, ...]) -> bool:
    return "__MACOSX" in parts or (bool(parts) and parts[-1] == ".DS_Store")


def _parse_safe_parts(raw_name: str) -> tuple[str, ...] | str:
    """Validate an archive entry path and return relative segments, or an error string."""
    if "\x00" in raw_name:
        return "đường dẫn chứa ký tự rỗng không hợp lệ"
    if "\\" in raw_name:
        return "đường dẫn chứa dấu gạch chéo ngược không hợp lệ"
    if raw_name.startswith("/") or _DRIVE_PREFIX_RE.match(raw_name):
        return "không chấp nhận đường dẫn tuyệt đối"
    parts = tuple(p for p in raw_name.split("/") if p != "")
    if not parts:
        return ()
    if any(p in (".", "..") for p in parts):
        return "đường dẫn chứa đoạn điều hướng không hợp lệ ('..')"
    return parts


def _is_symlink(info: zipfile.ZipInfo) -> bool:
    return stat.S_ISLNK(info.external_attr >> 16)


def _is_encrypted(info: zipfile.ZipInfo) -> bool:
    return bool(info.flag_bits & 0x1)


def extract_and_validate_zip(zip_bytes: bytes, dest_dir: Path) -> tuple[Path | None, list[ZipImportProblem]]:
    """Validate and extract ``zip_bytes`` into ``dest_dir``. Never trusts header sizes."""
    if len(zip_bytes) > MAX_ZIP_BYTES:
        return None, [_problem("archive.zip", None, f"tệp nén vượt quá {MAX_ZIP_BYTES // (1024 * 1024)} MB")]
    if not zip_bytes:
        return None, [_problem("archive.zip", None, "tệp nén rỗng")]

    try:
        zf = zipfile.ZipFile(io.BytesIO(zip_bytes), "r")
    except Exception as exc:  # noqa: BLE001 — e.g. NotImplementedError for an unknown zip version
        return None, [_problem("archive.zip", None, f"tệp không phải .zip hợp lệ: {exc}")]

    with zf:
        infos = zf.infolist()
        if len(infos) > MAX_ZIP_ENTRIES:
            return None, [_problem("archive.zip", None, f"tệp nén có hơn {MAX_ZIP_ENTRIES} mục")]

        accepted: list[tuple[zipfile.ZipInfo, tuple[str, ...], bool]] = []
        problems: list[ZipImportProblem] = []
        seen_lower: dict[str, str] = {}

        for info in infos:
            raw_name = info.filename
            is_dir = info.is_dir()
            parsed_parts = _parse_safe_parts(raw_name)
            if isinstance(parsed_parts, str):
                problems.append(_problem(raw_name, None, parsed_parts))
                continue
            if not parsed_parts or _is_ignored(parsed_parts):
                continue
            if _is_symlink(info):
                problems.append(_problem(raw_name, None, "không chấp nhận liên kết tượng trưng (symlink)"))
                continue
            if _is_encrypted(info):
                problems.append(_problem(raw_name, None, "không chấp nhận tệp có mật khẩu"))
                continue
            if info.compress_type not in _ALLOWED_COMPRESS_TYPES:
                problems.append(_problem(raw_name, None, f"kiểu nén không được hỗ trợ ({info.compress_type})"))
                continue

            joined = "/".join(parsed_parts)
            lowered = joined.lower()
            if lowered in seen_lower:
                problems.append(_problem(joined, None, f"tên tệp bị trùng (không phân biệt hoa thường) với {seen_lower[lowered]}"))
                continue
            seen_lower[lowered] = joined
            accepted.append((info, parsed_parts, is_dir))

        if problems:
            return None, _cap(problems)
        if not accepted:
            return None, [_problem("archive.zip", None, "tệp nén không có nội dung khoá học nào")]

        # Strip a single wrapper directory when every entry sits beneath it.
        top_levels = {parts[0] for _info, parts, _is_dir in accepted}
        has_root_file = any(len(parts) == 1 and not is_dir for _info, parts, is_dir in accepted)
        strip_prefix = len(top_levels) == 1 and not has_root_file

        root_resolved = dest_dir.resolve()
        total_bytes = 0
        for info, parts, is_dir in accepted:
            rel_parts = parts[1:] if strip_prefix else parts
            if not rel_parts:
                continue
            target = (root_resolved.joinpath(*rel_parts)).resolve()
            if not target.is_relative_to(root_resolved):
                return None, [_problem("/".join(parts), None, "đường dẫn thoát khỏi thư mục tạm")]
            try:
                if is_dir:
                    target.mkdir(parents=True, exist_ok=True)
                    continue
                target.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(info, "r") as src, target.open("wb") as dst:
                    while True:
                        chunk = src.read(_EXTRACT_CHUNK_BYTES)
                        if not chunk:
                            break
                        total_bytes += len(chunk)
                        if total_bytes > MAX_UNCOMPRESSED_BYTES:
                            return None, [_problem(
                                "/".join(rel_parts),
                                None,
                                f"tổng dung lượng sau giải nén vượt quá {MAX_UNCOMPRESSED_BYTES // (1024 * 1024)} MB",
                            )]
                        dst.write(chunk)
            except (RuntimeError, zipfile.BadZipFile, zlib.error, EOFError, OSError) as exc:
                return None, [_problem("/".join(rel_parts), None, f"không giải nén được tệp: {exc}")]

    return root_resolved, []


def validate_yaml_block(rel: str, yaml_text: str, *, line_offset: int = 0) -> list[ZipImportProblem]:
    """Validate one YAML block in order: (a) byte size, (b) token scan, (c) safe_load."""
    if len(yaml_text.encode("utf-8")) > MAX_YAML_BYTES:
        return [_problem(rel, 1 + line_offset, f"khối YAML vượt quá {MAX_YAML_BYTES // 1024} KB")]

    try:
        depth = 0
        for token in yaml.scan(yaml_text, Loader=yaml.SafeLoader):
            if isinstance(token, (yaml.AnchorToken, yaml.AliasToken)):
                mark = getattr(token, "start_mark", None)
                line = (mark.line + 1 + line_offset) if mark else (1 + line_offset)
                return [_problem(rel, line, "không chấp nhận neo hoặc tham chiếu YAML (anchor/alias)")]
            if isinstance(token, _DEPTH_OPEN_TOKENS):
                depth += 1
                if depth > MAX_YAML_DEPTH:
                    mark = getattr(token, "start_mark", None)
                    line = (mark.line + 1 + line_offset) if mark else (1 + line_offset)
                    return [_problem(rel, line, f"YAML lồng quá sâu (tối đa {MAX_YAML_DEPTH} lớp)")]
            elif isinstance(token, _DEPTH_CLOSE_TOKENS):
                depth = max(0, depth - 1)
    except Exception as exc:  # noqa: BLE001 — any lexer/scanner failure becomes a problem row
        mark = getattr(exc, "problem_mark", None)
        line = (mark.line + 1 + line_offset) if mark else (1 + line_offset)
        msg = getattr(exc, "problem", None) or str(exc)
        return [_problem(rel, line, f"YAML không đọc được: {msg}")]

    try:
        yaml.safe_load(yaml_text)
    except Exception as exc:  # noqa: BLE001 — catches ValueError (e.g. 2026-13-45) & RecursionError
        mark = getattr(exc, "problem_mark", None)
        line = (mark.line + 1 + line_offset) if mark else None
        msg = getattr(exc, "problem", None) or str(exc)
        return [_problem(rel, line, f"YAML không hợp lệ: {msg}")]

    return []


def _read_bounded_text(path: Path, rel: str, max_bytes: int) -> tuple[str | None, ZipImportProblem | None]:
    try:
        if path.stat().st_size > max_bytes:
            return None, _problem(rel, None, f"tệp vượt quá {max_bytes} byte")
        return path.read_text(encoding="utf-8"), None
    except UnicodeDecodeError:
        return None, _problem(rel, None, "tệp không phải UTF-8")
    except OSError as exc:
        return None, _problem(rel, None, f"không đọc được tệp: {exc.strerror or exc}")


def validate_extracted_yaml(root: Path) -> list[ZipImportProblem]:
    """Validate all ``course.yaml``, ``stage.yaml`` and ``.md`` front matter blocks."""
    problems: list[ZipImportProblem] = []
    total_bytes = 0

    def check(rel: str, text: str, line_offset: int) -> bool:
        """False once the whole archive is over the total, so nothing more is scanned."""
        nonlocal total_bytes
        total_bytes += len(text.encode("utf-8"))
        if total_bytes > MAX_YAML_TOTAL_BYTES:
            problems.append(_problem(
                rel, None, f"tổng phần YAML của cả tệp nén vượt quá {MAX_YAML_TOTAL_BYTES // 1024} KB"))
            return False
        problems.extend(validate_yaml_block(rel, text, line_offset=line_offset))
        return True

    course_file = root / "course.yaml"
    if course_file.is_file():
        text, err = _read_bounded_text(course_file, "course.yaml", MAX_YAML_BYTES)
        if err is not None:
            problems.append(err)
        elif text is not None and not check("course.yaml", text, 0):
            return _cap(problems)

    for entry in sorted(root.iterdir()):
        if not entry.is_dir():
            continue
        stage_file = entry / "stage.yaml"
        if stage_file.is_file():
            rel_stage = f"{entry.name}/stage.yaml"
            text, err = _read_bounded_text(stage_file, rel_stage, MAX_YAML_BYTES)
            if err is not None:
                problems.append(err)
            elif text is not None and not check(rel_stage, text, 0):
                return _cap(problems)

        for md_file in sorted(entry.glob("*.md")):
            rel_md = f"{entry.name}/{md_file.name}"
            raw, err = _read_bounded_text(md_file, rel_md, cli.MAX_FILE_BYTES)
            if err is not None:
                problems.append(err)
                continue
            if raw is None:
                continue
            match = cli._FRONT_MATTER_RE.match(raw)  # noqa: SLF001 — reuse exact splitter
            if match and not check(rel_md, match.group(1), 1):
                return _cap(problems)

    return _cap(problems)


def _normalize_bank_maps(banks: list[dict]) -> tuple[dict[str, list[str]], dict[str, dict]]:
    by_code: dict[str, list[str]] = {}
    meta: dict[str, dict] = {}
    for row in banks:
        bid = str(row["id"])
        code = row.get("code")
        if code:
            by_code.setdefault(str(code), []).append(bid)
        meta[bid] = {
            "skill_area": row.get("skill_area"),
            "is_published": row.get("is_published"),
        }
    return by_code, meta


def _normalize_timestamp(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        dt = value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat(timespec="microseconds")
    raw = str(value).strip()
    if not raw:
        return None
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc).isoformat(timespec="microseconds")
    except ValueError:
        return raw


def _normalize_uuid(value: Any) -> str | None:
    if value is None:
        return None
    s = str(value).strip().lower()
    return s or None


def compute_plan_hash(
    *,
    zip_bytes: bytes,
    course_id: str,
    existing_lessons: list[dict],
    banks: list[dict],
) -> str:
    """Deterministic SHA-256 fingerprint over archive bytes, course, lessons, and banks."""
    lessons_norm = sorted(
        (
            {
                "id": _normalize_uuid(r["id"]) or "",
                "lesson_code": r.get("lesson_code"),
                "lesson_no": r.get("lesson_no"),
                "stage_no": r.get("stage_no"),
                "stage_title": r.get("stage_title"),
                "title": r.get("title"),
                "summary": r.get("summary"),
                "body_md": r.get("body_md"),
                "video_source": r.get("video_source"),
                "video_ref": r.get("video_ref"),
                "video_seconds": r.get("video_seconds"),
                "practice_bank_id": _normalize_uuid(r.get("practice_bank_id")),
                "is_published": bool(r.get("is_published")),
                "is_preview": bool(r.get("is_preview")),
                "updated_at": _normalize_timestamp(r.get("updated_at")),
            }
            for r in existing_lessons
        ),
        key=lambda item: item["id"],
    )
    banks_norm = sorted(
        (
            {
                "id": _normalize_uuid(r["id"]) or "",
                "code": r.get("code"),
                "skill_area": r.get("skill_area"),
                "is_published": bool(r.get("is_published")),
            }
            for r in banks
        ),
        key=lambda item: item["id"],
    )
    payload = {
        "zip_sha256": hashlib.sha256(zip_bytes).hexdigest(),
        "course_id": course_id.lower(),
        "lessons": lessons_norm,
        "banks": banks_norm,
    }
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _unstorable_problems(items: list[cli.PlanItem]) -> list[ZipImportProblem]:
    """Values the parser accepts but PostgreSQL refuses, so the check says so before the write does."""
    out: list[ZipImportProblem] = []
    for item in items:
        for name, value in item.row.items():
            if isinstance(value, int) and value > _PG_INT_MAX:
                out.append(_problem(item.lesson.path, None, f"{name}: số quá lớn"))
            elif isinstance(value, str) and re.search("[\x00\ud800-\udfff]", value):
                out.append(_problem(item.lesson.path, None, f"{name}: có ký tự không lưu được"))
    return out


def _hide_temp_dir(problem: ZipImportProblem, root: Path) -> ZipImportProblem:
    return _problem(
        "archive.zip" if problem.path == str(root) else problem.path,
        problem.line,
        problem.message.replace(f"{root}/", ""),
    )


def plan_from_zip(
    *,
    zip_bytes: bytes,
    course_code: str,
    existing_lessons: list[dict],
    banks: list[dict],
) -> ZipImportPlan:
    """Extract into a temp dir (always removed), guard YAML, parse, and build plan."""
    with tempfile.TemporaryDirectory(prefix="aver_lesson_zip_") as tmp:
        dest = Path(tmp)
        root, zip_problems = extract_and_validate_zip(zip_bytes, dest)
        if zip_problems or root is None:
            return ZipImportPlan(problems=[_hide_temp_dir(p, dest.resolve()) for p in _cap(zip_problems)])

        yaml_problems = validate_extracted_yaml(root)
        if yaml_problems:
            return ZipImportPlan(problems=_cap(yaml_problems))

        try:
            parsed = cli.parse_course_dir(root, course_code)
        except Exception as exc:  # noqa: BLE001 — never turn malformed zip content into 500
            return ZipImportPlan(problems=[_problem("archive.zip", None, f"lỗi phân tích tệp: {exc}")])

        banks_by_code, bank_meta = _normalize_bank_maps(banks)
        try:
            items, warnings, raw_problems = cli.build_plan(parsed, existing_lessons, banks_by_code, bank_meta)
        except Exception as exc:  # noqa: BLE001
            return ZipImportPlan(problems=[_problem("archive.zip", None, f"lỗi lập kế hoạch nạp: {exc}")])

        problems = [_hide_temp_dir(ZipImportProblem(p.path, p.line, p.message), root) for p in raw_problems]
        unstorable = _unstorable_problems(items)
        bad_paths = {p.path for p in unstorable}
        items = [item for item in items if item.lesson.path not in bad_paths]
        problems.extend(unstorable)
        return ZipImportPlan(
            items=items,
            warnings=[_clip(w) for w in warnings],
            problems=_cap(problems),
        )
