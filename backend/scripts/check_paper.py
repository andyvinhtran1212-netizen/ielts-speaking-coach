#!/usr/bin/env python3
"""Check a local paper folder and emit Vietnamese HTML + JSON reports (1414 · D-1878).

Usage:
    python3 backend/scripts/check_paper.py <paper_dir> --out <dir_outside_git>

Safety invariants:
  - Refuses to run (exit != 0, creates zero files) when ``--out`` lies inside
    any Git repository (existing dir, symlink into Git, or non-existent path
    whose nearest existing ancestor resolves inside Git).
  - Stdout and stderr print ONLY counts and rule codes — never any paper text
    or answer key, even when an error occurs.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import wave
from pathlib import Path
from types import SimpleNamespace
from typing import Any

# Ensure backend/ is importable when run as a standalone script.
_BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

from services.content_import_service import parse_reading_passage, parse_reading_test
from services.listening_drill_import import parse_drill
from services.listening_fulltest_import import build_section_persistence, parse_fulltest
from services.paper_check import check_listening_drill, check_listening_sections, check_reading_test
from services.paper_check.models import CheckReport, UncheckedItem
from services.paper_check.report import build_json_payload, render_html_report
from services.paper_check.safety import OutputPathError, assert_outside_git_repo, atomic_write_text
from services.paper_check.writing_speaking import (
    check_speaking_topic,
    check_writing_paper,
    load_structured_file,
    split_frontmatter,
)
from services.reading_drill_import import build_parsed_reading_test_from_drill
from services.reading_prose_import import build_parsed_reading_test_from_prose

# Read from the environment, not from ``config``: loading the web settings prints to stderr.
_NUMBER_FORMS = os.environ.get("LISTENING_ANSWER_NUMBER_FORMS_ENABLED", "").strip().lower() in ("1", "true", "yes", "on")
_AUDIO_EXTS = frozenset({".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac"})
_IGNORED_NAMES = frozenset({".DS_Store", "Thumbs.db"})
_WRITING_TASK_TYPES = frozenset({"task1", "task1_academic", "task1_general", "task_1", "task2", "task_2"})


def _measure_audio_duration(path: Path) -> float | None:
    """Measure audio duration in seconds without leaking file contents."""
    try:
        if path.suffix.lower() == ".wav":
            with wave.open(str(path), "rb") as wf:
                frames = wf.getnframes()
                rate = wf.getframerate()
                if rate > 0:
                    return round(frames / float(rate), 3)
    except Exception:
        pass

    ffprobe = shutil.which("ffprobe")
    if ffprobe:
        try:
            proc = subprocess.run(
                [
                    ffprobe,
                    "-v",
                    "error",
                    "-show_entries",
                    "format=duration",
                    "-of",
                    "default=noprint_wrappers=1:nokey=1",
                    str(path),
                ],
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                val = float(proc.stdout.strip())
                if val > 0:
                    return round(val, 3)
        except Exception:
            pass

    try:
        from pydub import AudioSegment

        seg = AudioSegment.from_file(str(path))
        if len(seg) > 0:
            return round(len(seg) / 1000.0, 3)
    except Exception:
        return None
    return None


def _is_solution_name(name: str) -> bool:
    low = name.lower()
    return low == "solution.md" or low.endswith("_solution.md") or low.endswith("-solution.md")


def _find_matching_solution(paper: Path, all_files: list[Path]) -> Path | None:
    stem = paper.stem
    base = stem
    for suffix in ("_Question_Paper", "_Source"):
        if base.endswith(suffix):
            base = base[:-len(suffix)]
            break
    candidates = {
        f"{base}_Solution.md".lower(),
        f"{base}-Solution.md".lower(),
        f"{stem}_Solution.md".lower(),
    }
    for f in all_files:
        if f.name.lower() in candidates:
            return f
    return None


def _find_drill_solution(paper: Path, unconsumed_files: list[Path]) -> Path | None:
    matched = _find_matching_solution(paper, unconsumed_files)
    if matched is not None:
        return matched
    plain = next((p for p in unconsumed_files if p.name.lower() == "solution.md"), None)
    if plain is not None:
        return plain
    other_sols = [p for p in unconsumed_files if _is_solution_name(p.name)]
    return other_sols[0] if len(other_sols) == 1 else None


def _find_audio_file(files: list[Path]) -> Path | None:
    audios = [f for f in files if f.suffix.lower() in _AUDIO_EXTS]
    return audios[0] if len(audios) == 1 else (
        next((f for f in audios if "full" in f.stem.lower()), None)
    )


def _is_listening_paper(text: str) -> bool:
    head = text[:800].lower()
    return "ielts listening" in head or "listen to the instructions" in head


def _is_reading_drill(text: str) -> bool:
    return bool(re.search(r"\bILR-RDG-DRL-", text[:2000]))


def _check_reading(parsed: Any, location: str) -> CheckReport:
    """A paper no question was read from must not look like a clean one."""
    if not any(p.get("questions") for p in (getattr(parsed, "passages", None) or [])):
        return _error_report("reading", location)
    return check_reading_test(parsed)


def _is_listening_drill_dict(data: dict[str, Any]) -> bool:
    sections = data.get("sections")
    if not isinstance(sections, list) or not sections:
        return False
    return any(
        isinstance(sec, dict)
        and isinstance(sec.get("question_blocks"), list)
        and any(isinstance(b, dict) and b.get("render") for b in sec["question_blocks"])
        for sec in sections
    )


def _is_writing_dict(data: dict[str, Any]) -> bool:
    ct = str(data.get("content_type") or "").lower()
    if ct.startswith("writing"):
        return True
    tt = str(data.get("task_type") or data.get("task") or "").lower()
    return tt in _WRITING_TASK_TYPES and any(k in data for k in ("prompt", "prompt_text", "question", "min_words", "word_count_min"))


def _is_speaking_dict(data: dict[str, Any]) -> bool:
    ct = str(data.get("content_type") or "").lower()
    if ct.startswith("speaking"):
        return True
    return any(k in data for k in ("part1", "part2", "part3", "part_1", "part_2", "part_3", "cue_card_bullets"))


def _error_report(skill: str, location: str) -> CheckReport:
    rep = CheckReport(skill=skill, test_id=None, policy_label="Không đọc được tệp để áp luật.")
    rep.unchecked.append(UncheckedItem(
        rule="PARSE_ERROR",
        skill=skill,
        q_num=None,
        reason="Tệp không đọc được theo khuôn dự kiến nên chưa kiểm được.",
        location=location,
    ))
    return rep


def _wrap_passage_as_test(parsed_passage: Any) -> Any:
    return SimpleNamespace(
        test_id=getattr(parsed_passage, "slug", None),
        title=getattr(parsed_passage, "title", None),
        time_limit_minutes=getattr(parsed_passage, "estimated_minutes", None),
        warnings=[],
        passages=[{
            "passage_order": 1,
            "body_markdown": getattr(parsed_passage, "body_markdown", ""),
            "word_count": getattr(parsed_passage, "word_count", None),
            "questions": list(getattr(parsed_passage, "questions", None) or []),
        }],
    )


def check_folder(paper_dir: Path) -> tuple[list[CheckReport], list[str], int]:
    """Scan ``paper_dir`` and return ``(reports, unknown_filenames, total_files)``."""
    files = sorted(
        p for p in paper_dir.iterdir()
        if p.is_file() and not p.name.startswith(".") and p.name not in _IGNORED_NAMES
    )
    consumed: set[Path] = set()
    reports: list[CheckReport] = []

    timings_file = next((p for p in files if p.name.lower() == "timings.json"), None)
    audio_file = _find_audio_file(files)

    # 1. Paired Markdown tests (Listening full test & Reading prose full test).
    for f in files:
        if f in consumed or f.suffix.lower() != ".md" or _is_solution_name(f.name):
            continue
        sol = _find_matching_solution(f, files)
        if sol is None:
            continue
        try:
            q_text = f.read_text(encoding="utf-8")
            s_text = sol.read_text(encoding="utf-8")
        except Exception:
            reports.append(_error_report("unknown", f.name))
            consumed.add(f)
            consumed.add(sol)
            continue

        if _is_listening_paper(q_text):
            consumed.add(f)
            consumed.add(sol)
            if timings_file is None:
                rep = CheckReport(
                    skill="listening",
                    test_id=None,
                    policy_label="Thiếu timings.json nên chưa đọc được gói đề Nghe.",
                )
                rep.unchecked.append(UncheckedItem(
                    rule="PARSE_ERROR",
                    skill="listening",
                    q_num=None,
                    reason="Thiếu tệp timings.json đi kèm gói đề Nghe.",
                    location=f.name,
                ))
                reports.append(rep)
                continue
            consumed.add(timings_file)
            audio_dur: float | None = None
            if audio_file is not None:
                consumed.add(audio_file)
                audio_dur = _measure_audio_duration(audio_file)
            try:
                timings = json.loads(timings_file.read_text(encoding="utf-8"))
                parsed = parse_fulltest(q_text, s_text, timings)
                if getattr(parsed, "errors", None):
                    reports.append(_error_report("listening", f.name))
                else:
                    sections = build_section_persistence(parsed, q_text)
                    rep = check_listening_sections(
                        sections,
                        audio_duration_seconds=audio_dur,
                        number_forms=_NUMBER_FORMS,
                    )
                    reports.append(
                        rep if (rep.stats or {}).get("question_count") else _error_report("listening", f.name)
                    )
            except Exception:
                reports.append(_error_report("listening", f.name))
        else:
            consumed.add(f)
            consumed.add(sol)
            try:
                build = (build_parsed_reading_test_from_drill if _is_reading_drill(q_text)
                         else build_parsed_reading_test_from_prose)
                reports.append(_check_reading(build(q_text, s_text), f.name))
            except Exception:
                reports.append(_error_report("reading", f.name))

    # 2. Standalone structured files (Reading YAML/passage, Listening drill JSON, Writing, Speaking).
    for f in files:
        if f in consumed:
            continue
        suffix = f.suffix.lower()
        if suffix == ".md":
            try:
                raw = f.read_text(encoding="utf-8")
                meta, body = split_frontmatter(raw)
            except Exception:
                reports.append(_error_report("unknown", f.name))
                consumed.add(f)
                continue
            if not isinstance(meta, dict):
                continue
            ct = str(meta.get("content_type") or "").lower()
            if ct == "reading_full_test":
                consumed.add(f)
                try:
                    reports.append(_check_reading(parse_reading_test(raw), f.name))
                except Exception:
                    reports.append(_error_report("reading", f.name))
            elif ct in ("reading_passage_l1", "reading_skill_exercise"):
                consumed.add(f)
                try:
                    passage = parse_reading_passage(raw)
                    reports.append(_check_reading(_wrap_passage_as_test(passage), f.name))
                except Exception:
                    reports.append(_error_report("reading", f.name))
            elif _is_writing_dict(meta):
                consumed.add(f)
                rep, assets = check_writing_paper(meta, body_text=body, paper_dir=paper_dir, location=f.name)
                reports.append(rep)
                consumed.update(assets)
            elif _is_speaking_dict(meta):
                consumed.add(f)
                reports.append(check_speaking_topic(meta, location=f.name))
        elif suffix in (".json", ".yaml", ".yml"):
            try:
                data, body = load_structured_file(f)
            except Exception:
                reports.append(_error_report("unknown", f.name))
                consumed.add(f)
                continue
            if not isinstance(data, dict):
                continue
            if _is_listening_drill_dict(data):
                consumed.add(f)
                timings_obj = None
                if isinstance(data.get("timings"), dict):
                    timings_obj = data["timings"]
                elif timings_file is not None and timings_file not in consumed:
                    try:
                        timings_obj = json.loads(timings_file.read_text(encoding="utf-8"))
                        consumed.add(timings_file)
                    except Exception:
                        timings_obj = None
                drill_sol = _find_drill_solution(f, [p for p in files if p not in consumed])
                if drill_sol is not None:
                    consumed.add(drill_sol)
                try:
                    sol_text = drill_sol.read_text(encoding="utf-8") if drill_sol is not None else None
                    drill = parse_drill(data, timings_obj, sol_text)
                    if getattr(drill, "errors", None):
                        reports.append(_error_report("listening", f.name))
                    else:
                        audio_dur = None
                        if audio_file is not None and audio_file not in consumed:
                            consumed.add(audio_file)
                            audio_dur = _measure_audio_duration(audio_file)
                        rep = check_listening_drill(
                            drill,
                            audio_duration_seconds=audio_dur,
                            number_forms=_NUMBER_FORMS,
                        )
                        reports.append(
                            rep if (rep.stats or {}).get("question_count") else _error_report("listening", f.name)
                        )
                except Exception:
                    reports.append(_error_report("listening", f.name))
            elif _is_writing_dict(data):
                consumed.add(f)
                rep, assets = check_writing_paper(data, body_text=body, paper_dir=paper_dir, location=f.name)
                reports.append(rep)
                consumed.update(assets)
            elif _is_speaking_dict(data):
                consumed.add(f)
                reports.append(check_speaking_topic(data, location=f.name))

    unknown_files = [f.name for f in files if f not in consumed]
    # Only the top level is read, so name every folder that was left out.
    unknown_files += sorted(f"{p.name}/" for p in paper_dir.iterdir() if p.is_dir() and not p.name.startswith("."))
    return reports, unknown_files, len(files)


class _SilentArgumentParser(argparse.ArgumentParser):
    """Avoid echoing user paths or paper content in argparse error messages."""

    def error(self, message: str) -> None:  # type: ignore[override]
        sys.stderr.write("ERROR: INVALID_ARGS\n")
        raise SystemExit(2)


def main(argv: list[str] | None = None) -> int:
    parser = _SilentArgumentParser(prog="check_paper.py", add_help=True)
    parser.add_argument("paper_dir")
    parser.add_argument("--out", required=True)
    args = parser.parse_args(argv)

    # Safety check FIRST — before creating any directory or writing any file.
    try:
        out_dir = assert_outside_git_repo(args.out)
    except OutputPathError as exc:
        sys.stderr.write(f"ERROR: {exc}\n")
        return 2

    paper_dir = Path(args.paper_dir)
    if not paper_dir.is_dir():
        sys.stderr.write("ERROR: PAPER_DIR_NOT_FOUND\n")
        return 2

    try:
        reports, unknown_files, total_files = check_folder(paper_dir)
        payload = build_json_payload(reports, unknown_files=unknown_files, total_files=total_files)
        html_out = render_html_report(payload)
        out_dir.mkdir(parents=True, exist_ok=True)
        atomic_write_text(
            out_dir,
            "bao-cao.json",
            json.dumps(payload, ensure_ascii=False, indent=2, default=str) + "\n",
        )
        atomic_write_text(out_dir, "bao-cao.html", html_out)
    except Exception:
        # Never print exception messages that might contain paper text or keys.
        sys.stderr.write("ERROR: CHECK_FAILED\n")
        return 1

    summary = payload["summary"]
    counts = summary["counts"]
    codes = ",".join(summary["rule_codes"]) or "NONE"
    sys.stdout.write(
        f"FILES={summary['total_files']} "
        f"REPORTS={summary['checked_reports']} "
        f"UNKNOWN_FILES={summary['unknown_file_count']} "
        f"UNCHECKED={counts['không kiểm được']} "
        f"MUST_FIX={counts['phải sửa']} "
        f"SHOULD_FIX={counts['nên sửa']} "
        f"OPTIONAL={counts['tuỳ anh']} "
        f"RULES={codes}\n"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
