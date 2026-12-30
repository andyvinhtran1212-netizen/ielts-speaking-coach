#!/usr/bin/env python3
"""Compare a source paper bundle against downloaded admin readback JSON (1416 · D-1880).

Strictly offline: zero DB connections, zero HTTP calls, zero AI calls.
Scope: Reading and Listening only.

Refuses any input or ``--out`` path inside a git repository (including symlinks
and non-existent subpaths) before reading files or creating output directories.
Prints ONLY counts, field names, missing filenames, and error codes to
stdout/stderr — never paper text, keys, or raw exception messages.
"""

from __future__ import annotations

import argparse
import html
import json
import sys
from pathlib import Path
from typing import Any

_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

from services.content_import_service import build_reading_test_payloads, parse_reading_test
from services.listening_fulltest_import import build_section_persistence, parse_fulltest
from services.paper_check.paths import GitBoundaryError, ensure_outside_git
from services.paper_check.readback import (
    ReadbackReport,
    ReadbackUnchecked,
    compare_listening_readback,
    compare_reading_readback,
    load_listening_web_bundle,
)
from services.reading_prose_import import build_parsed_reading_test_from_prose


def _load_reading_plan(source_dir: Path) -> dict[str, Any]:
    md_files = sorted(source_dir.glob("*.md"))
    if not md_files:
        raise ValueError("missing_reading_source")
    sol_files = [p for p in md_files if "solution" in p.stem.lower()]
    if sol_files:
        sol_path = sol_files[0]
        test_candidates = [p for p in md_files if p != sol_path]
        if not test_candidates:
            raise ValueError("missing_reading_test_file")
        if len(sol_files) > 1 or len(test_candidates) > 1:
            raise ValueError("more_than_one_paper_in_source")
        parsed = build_parsed_reading_test_from_prose(
            test_candidates[0].read_text(encoding="utf-8"),
            sol_path.read_text(encoding="utf-8"),
        )
    else:
        if len(md_files) > 1:
            raise ValueError("more_than_one_paper_in_source")
        parsed = parse_reading_test(md_files[0].read_text(encoding="utf-8"))
    return build_reading_test_payloads(parsed)


def _load_listening_sections(source_dir: Path) -> list[dict[str, Any]]:
    qp_path = next((p for p in sorted(source_dir.glob("*.md")) if "solution" not in p.stem.lower()), None)
    sol_path = next((p for p in sorted(source_dir.glob("*.md")) if "solution" in p.stem.lower()), None)
    timings_path = next((p for p in sorted(source_dir.glob("*.json")) if "timing" in p.stem.lower()), None)
    if qp_path is None or sol_path is None or timings_path is None:
        raise ValueError("missing_listening_source")
    qp_text = qp_path.read_text(encoding="utf-8")
    sol_text = sol_path.read_text(encoding="utf-8")
    timings = json.loads(timings_path.read_text(encoding="utf-8"))
    res = parse_fulltest(qp_text, sol_text, timings)
    if res.errors:
        raise ValueError("listening_source_parse_error")
    return build_section_persistence(res, qp_text)


def _detect_skill(source_dir: Path) -> str:
    if any("timing" in p.stem.lower() for p in source_dir.glob("*.json")):
        return "listening"
    if list(source_dir.glob("*.md")):
        return "reading"
    raise ValueError("unknown_source_skill")


def _render_html(report: ReadbackReport) -> str:
    summary = report.summary_for_stdout()
    esc = html.escape
    parts = [
        "<!doctype html><html lang='vi'><head><meta charset='utf-8'>",
        "<title>Báo cáo so bản web</title>",
        "<style>body{font-family:system-ui,sans-serif;max-width:960px;margin:2rem auto;padding:0 1rem;}"
        "table{border-collapse:collapse;width:100%;margin:1rem 0;}"
        "th,td{border:1px solid #cbd5e1;padding:0.4rem 0.6rem;text-align:left;vertical-align:top;}"
        "pre{white-space:pre-wrap;word-break:break-word;margin:0;}</style></head><body>",
        f"<h1>Báo cáo so bản web ({esc(report.skill)})</h1>",
        f"<p>Số phần đã so: {summary['compared_sections']} · "
        f"Số câu đã so: {summary['compared_questions']} · "
        f"Số câu lệch: {summary['affected_question_count']} · "
        f"Tổng điểm lệch: {summary['mismatch_count']} · "
        f"Không so được: {summary['unchecked_count']} · "
        f"Lỗi cấu trúc: {summary['structural_issue_count']}</p>",
    ]
    if report.unchecked:
        parts.append("<h2>Không so được</h2><ul>")
        for u in report.unchecked:
            extra = f" ({esc(u.filename)})" if u.filename else ""
            parts.append(f"<li><b>{esc(u.item)}</b>{extra}: {esc(u.reason)}</li>")
        parts.append("</ul>")
    if report.mismatches:
        parts.append("<h2>Chi tiết lệch</h2><table><thead><tr>"
                     "<th>Phạm vi</th><th>Phần</th><th>Câu</th><th>Trường</th>"
                     "<th>Kỳ vọng</th><th>Bản web</th></tr></thead><tbody>")
        for m in report.mismatches:
            exp_s = json.dumps(m.expected, ensure_ascii=False)
            act_s = json.dumps(m.actual, ensure_ascii=False)
            parts.append(
                f"<tr><td>{esc(m.scope)}</td>"
                f"<td>{esc(str(m.section_num) if m.section_num is not None else '-')}</td>"
                f"<td>{esc(str(m.q_num) if m.q_num is not None else '-')}</td>"
                f"<td>{esc(m.field)}</td>"
                f"<td><pre>{esc(exp_s)}</pre></td>"
                f"<td><pre>{esc(act_s)}</pre></td></tr>"
            )
        parts.append("</tbody></table>")
    else:
        parts.append("<p>Không phát hiện điểm lệch nào trong phạm vi đã so.</p>")
    if report.structural_issues:
        parts.append("<h2>Lỗi cấu trúc (structural_checks)</h2><ul>")
        for issue in report.structural_issues:
            code = esc(str(issue.get("code") or ""))
            msg = esc(str(issue.get("message") or ""))
            q_num = esc(str(issue.get("q_num")) if issue.get("q_num") is not None else "-")
            parts.append(f"<li>[{code}] câu {q_num}: {msg}</li>")
        parts.append("</ul>")
    parts.append("</body></html>")
    return "".join(parts)


def _print_safe_summary(report: ReadbackReport) -> None:
    s = report.summary_for_stdout()
    print(
        f"skill={s['skill']} "
        f"compared_sections={s['compared_sections']} "
        f"compared_questions={s['compared_questions']} "
        f"affected_questions={s['affected_question_count']} "
        f"mismatches={s['mismatch_count']} "
        f"unchecked={s['unchecked_count']} "
        f"structural_issues={s['structural_issue_count']}"
    )
    if s["mismatched_fields"]:
        print("fields=" + ",".join(s["mismatched_fields"]))
    if s["unchecked_items"]:
        print("unchecked_items=" + ",".join(s["unchecked_items"]))
    if s["structural_issue_codes"]:
        print("structural_codes=" + ",".join(s["structural_issue_codes"]))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="So gói đề nguồn (Đọc/Nghe) với JSON tải từ đường đọc admin (chỉ ngoại tuyến)."
    )
    parser.add_argument("--source", required=True, help="Thư mục gói đề nguồn (ngoài git)")
    parser.add_argument("--web", required=True, help="Thư mục JSON tải từ web (ngoài git)")
    parser.add_argument("--out", required=True, help="Thư mục xuất báo cáo (ngoài git)")
    parser.add_argument(
        "--skill",
        choices=("auto", "reading", "listening"),
        default="auto",
        help="Kỹ năng của gói đề (mặc định: tự nhận)",
    )
    args = parser.parse_args(argv)

    # Validate git boundary BEFORE reading any input or creating any directory.
    try:
        source_dir = ensure_outside_git(args.source, label="thư mục đề nguồn")
        web_dir = ensure_outside_git(args.web, label="thư mục JSON bản web")
        out_dir = ensure_outside_git(args.out, label="thư mục xuất báo cáo")
    except GitBoundaryError as exc:
        print(f"error=git_boundary_rejected message={exc}", file=sys.stderr)
        return 2

    if not source_dir.is_dir() or not web_dir.is_dir():
        print("error=missing_input_directory", file=sys.stderr)
        return 2

    try:
        skill = _detect_skill(source_dir) if args.skill == "auto" else args.skill
        if skill == "reading":
            plan = _load_reading_plan(source_dir)
            test_path = web_dir / "test.json"
            if not test_path.is_file():
                report = ReadbackReport(
                    skill="reading",
                    unchecked=[
                        ReadbackUnchecked(
                            item="reading_test_detail",
                            filename="test.json",
                            reason="Thiếu tệp chi tiết đề từ GET /admin/reading/content/tests/{test_id}.",
                        )
                    ],
                )
            else:
                web_test = json.loads(test_path.read_text(encoding="utf-8"))
                report = compare_reading_readback(plan, web_test)
        else:
            sections = _load_listening_sections(source_dir)
            web_test, contents, exercises, unchecked = load_listening_web_bundle(web_dir)
            report = compare_listening_readback(
                sections, web_test, contents, exercises, initial_unchecked=unchecked
            )
    except json.JSONDecodeError:
        print("error=invalid_json", file=sys.stderr)
        return 1
    except ValueError as exc:
        code = str(exc) if str(exc).isidentifier() else "invalid_input"
        print(f"error={code}", file=sys.stderr)
        return 1
    except Exception:
        print("error=readback_failed", file=sys.stderr)
        return 1

    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "readback-report.json").write_text(
        json.dumps(report.to_dict(), ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    (out_dir / "readback-report.html").write_text(_render_html(report), encoding="utf-8")
    _print_safe_summary(report)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
