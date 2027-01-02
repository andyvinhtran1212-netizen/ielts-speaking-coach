"""Vietnamese HTML & JSON report renderers for paper_check CLI (1414 · D-1878).

Outputs are self-contained (zero network calls), escape every dynamic string
from the paper, and place ``không kiểm được`` first before ``phải sửa``,
``nên sửa``, ``tuỳ anh``, and summary statistics.
"""

from __future__ import annotations

import html
from typing import Any

from services.paper_check.models import SEVERITIES, CheckReport

_FIX_HINTS: dict[str, str] = {
    "R1": "Rút gọn đáp án cho đúng giới hạn từ của khối câu hỏi.",
    "R2": "Viết rõ các cách viết hợp lệ trong trường alternatives.",
    "R3": "Bổ sung cách viết tương đương còn thiếu vào alternatives.",
    "R4": "Sửa câu chốt trong lời giải cho khớp khoá chấm.",
    "R5": "Cập nhật trích dẫn trong lời giải đúng nguyên văn bài đọc.",
    "R6": "Chỉnh lại câu hỏi để không lộ đáp án hoặc bị chép đúp.",
    "R7": "Bổ sung đủ trường hướng dẫn/tùy chọn bắt buộc theo dạng câu.",
    "R8": "Xem số liệu tham khảo; không tự động chặn đăng.",
    "L1": "Sửa trường answer của lời giải cho khớp khoá chấm.",
    "L2": "Sửa câu chốt trong lời giải cho khớp khoá chấm.",
    "L3": "Cập nhật đoạn script trong lời giải cho khớp bản băng hiện tại.",
    "L4": "Đối chiếu đáp án với lời băng gốc và sửa lại khoá.",
    "L4b": "Nghe lại đúng đoạn băng để xác nhận số/ngày/giờ/tiền/đánh vần.",
    "L5": "Chỉnh lại mốc audio_window để bao trùm đoạn chứa đáp án.",
    "L6": "Kiểm tra lại tốc độ đọc và thời lượng các lượt nói.",
    "L7": "Rà lại thứ tự câu hỏi và mốc giờ bắt đầu trong phần nghe.",
    "L8": "Kiểm tra lại tệp tiếng hoặc mốc giờ cuối trong timings.json.",
    "L9": "Bổ sung cách viết tương đương còn thiếu vào alternatives.",
    "W1": "Bổ sung đầy đủ chữ yêu cầu (prompt) cho đề Viết.",
    "W2": "Đính kèm tệp hình hợp lệ, mở được trong cùng thư mục đề.",
    "W3": "Chỉnh min_words khớp loại đề (Task 1: 150, Task 2: 250).",
    "S1": "Bổ sung danh sách câu hỏi cho chủ đề Nói.",
    "S2": "Bổ sung gợi ý (cue_card_bullets) cho câu Part 2.",
    "S3": "Rà lại và bỏ các câu hỏi trùng nhau.",
    "DUP": "Đối chiếu mã đề và tiêu đề với đề đã có trước khi đăng.",
    "UNKNOWN_FILE": "Kiểm tra tên tệp và khuôn mẫu, hoặc bổ sung bộ đọc phù hợp.",
    "PARSE_ERROR": "Kiểm tra cấu trúc và mã hoá UTF-8 của tệp đề.",
}


def _esc(value: Any) -> str:
    return html.escape("" if value is None else str(value), quote=True)


def _split_reason_and_fix(rule: str, message: str) -> tuple[str, str]:
    text = str(message or "").strip()
    if "; " in text:
        reason, fix = text.rsplit("; ", 1)
        return reason.strip(), fix.strip()
    return text, _FIX_HINTS.get(rule, "Kiểm tra lại nội dung và đối chiếu đề gốc.")


def build_json_payload(
    reports: list[CheckReport],
    *,
    unknown_files: list[str],
    total_files: int,
) -> dict[str, Any]:
    """Build the canonical JSON report shared by ``bao-cao.json`` and ``bao-cao.html``."""
    counts = {sev: 0 for sev in SEVERITIES}
    counts["không kiểm được"] = 0

    unchecked_rows: list[dict[str, Any]] = []
    findings_by_sev: dict[str, list[dict[str, Any]]] = {sev: [] for sev in SEVERITIES}
    policy_notes: list[dict[str, str]] = []
    seen_policies: set[tuple[str, str]] = set()
    rule_codes: set[str] = set()
    report_stats: list[dict[str, Any]] = []

    for rep in reports:
        pk = (rep.skill, rep.policy_label)
        if pk not in seen_policies:
            seen_policies.add(pk)
            policy_notes.append({"skill": rep.skill, "policy": rep.policy_label})

        for u in rep.unchecked:
            counts["không kiểm được"] += 1
            rule_codes.add(u.rule)
            unchecked_rows.append({
                "rule": u.rule,
                "skill": u.skill,
                "q_num": u.q_num,
                "location": u.location,
                "reason": u.reason,
                "fix": _FIX_HINTS.get(u.rule, "Bổ sung dữ liệu còn thiếu rồi chạy lại."),
            })

        for f in rep.findings:
            counts[f.severity] = counts.get(f.severity, 0) + 1
            rule_codes.add(f.rule)
            reason, fix = _split_reason_and_fix(f.rule, f.message)
            findings_by_sev.setdefault(f.severity, []).append({
                "rule": f.rule,
                "severity": f.severity,
                "skill": f.skill,
                "q_num": f.q_num,
                "location": f.location,
                "reason": reason,
                "fix": fix,
            })

        report_stats.append({
            "skill": rep.skill,
            "test_id": rep.test_id,
            "counts": rep.count_by_severity(),
            "stats": rep.stats,
        })

    for fname in unknown_files:
        counts["không kiểm được"] += 1
        rule_codes.add("UNKNOWN_FILE")
        unchecked_rows.append({
            "rule": "UNKNOWN_FILE",
            "skill": "unknown",
            "q_num": None,
            "location": fname,
            "reason": f"Tệp “{fname}” không khớp khuôn đề nào nên chưa được kiểm.",
            "fix": _FIX_HINTS["UNKNOWN_FILE"],
        })

    return {
        "schema_version": 1,
        "summary": {
            "total_files": total_files,
            "checked_reports": len(reports),
            "unknown_file_count": len(unknown_files),
            "counts": counts,
            "rule_codes": sorted(rule_codes),
        },
        "policies": policy_notes,
        "unknown_files": list(unknown_files),
        "không kiểm được": unchecked_rows,
        "phải sửa": findings_by_sev["phải sửa"],
        "nên sửa": findings_by_sev["nên sửa"],
        "tuỳ anh": findings_by_sev["tuỳ anh"],
        "reports": report_stats,
    }


def _render_table(rows: list[dict[str, Any]], empty_text: str) -> str:
    if not rows:
        return f'<p class="empty">{_esc(empty_text)}</p>'
    body_rows = []
    for row in rows:
        q_label = "—" if row.get("q_num") is None else f"Câu {row['q_num']}"
        body_rows.append(
            "<tr>"
            f'<td class="code">{_esc(row.get("rule"))}</td>'
            f'<td>{_esc(row.get("skill"))}</td>'
            f'<td>{_esc(q_label)}</td>'
            f'<td class="loc">{_esc(row.get("location"))}</td>'
            f'<td>{_esc(row.get("reason"))}</td>'
            f'<td>{_esc(row.get("fix"))}</td>'
            "</tr>"
        )
    return (
        "<table>"
        "<thead><tr>"
        "<th>Mã luật</th><th>Kỹ năng</th><th>Số câu</th><th>Vị trí</th><th>Lý do</th><th>Cách sửa</th>"
        "</tr></thead>"
        f"<tbody>{''.join(body_rows)}</tbody>"
        "</table>"
    )


def render_html_report(payload: dict[str, Any]) -> str:
    """Render a self-contained Vietnamese HTML report with strict escaping."""
    summary = payload["summary"]
    counts = summary["counts"]
    policies = payload.get("policies") or []
    unknown_files = payload.get("unknown_files") or []

    policy_items = "".join(
        f'<li><strong>{_esc(p.get("skill"))}:</strong> {_esc(p.get("policy"))}</li>'
        for p in policies
    ) or "<li>Chưa có báo cáo kỹ năng nào được chạy.</li>"

    stats_rows = []
    for rep in payload.get("reports") or []:
        c = rep.get("counts") or {}
        st = rep.get("stats") or {}
        extra_parts = []
        if st.get("question_count") is not None:
            extra_parts.append(f'{st["question_count"]} câu')
        if st.get("passage_count") is not None:
            extra_parts.append(f'{st["passage_count"]} bài đọc')
        if st.get("section_count") is not None:
            extra_parts.append(f'{st["section_count"]} phần nghe')
        if st.get("wpm_note"):
            extra_parts.append(str(st["wpm_note"]))
        stats_rows.append(
            "<tr>"
            f'<td>{_esc(rep.get("skill"))}</td>'
            f'<td>{_esc(rep.get("test_id") or "—")}</td>'
            f'<td>{_esc(c.get("không kiểm được", 0))}</td>'
            f'<td>{_esc(c.get("phải sửa", 0))}</td>'
            f'<td>{_esc(c.get("nên sửa", 0))}</td>'
            f'<td>{_esc(c.get("tuỳ anh", 0))}</td>'
            f'<td>{_esc(" · ".join(extra_parts) or "—")}</td>'
            "</tr>"
        )

    unknown_html = ""
    if unknown_files:
        items = "".join(f"<li>{_esc(name)}</li>" for name in unknown_files)
        unknown_html = f'<section class="box"><h3>Tệp không nhận ra ({len(unknown_files)})</h3><ul>{items}</ul></section>'

    return (
        "<!doctype html>\n"
        '<html lang="vi">\n<head>\n<meta charset="utf-8">\n'
        '<meta name="viewport" content="width=device-width, initial-scale=1">\n'
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">\n'
        "<title>Báo cáo kiểm tra đề</title>\n"
        "<style>\n"
        "body{font-family:system-ui,-apple-system,sans-serif;line-height:1.5;max-width:1120px;margin:24px auto;padding:0 16px;color:#111;background:#fafafa;}\n"
        "h1,h2,h3{margin:0 0 8px;} .lead{color:#444;margin:0 0 16px;}\n"
        ".policy,.box,section{background:#fff;border:1px solid #ddd;border-radius:8px;padding:16px;margin:16px 0;}\n"
        ".badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;margin-left:8px;background:#eee;}\n"
        ".b-unk{background:#e5e7eb;color:#1f2937;} .b-must{background:#fee2e2;color:#991b1b;}\n"
        ".b-should{background:#fef3c7;color:#92400e;} .b-opt{background:#dbeafe;color:#1e40af;}\n"
        "table{width:100%;border-collapse:collapse;margin-top:8px;font-size:14px;}\n"
        "th,td{border:1px solid #e5e7eb;padding:8px;text-align:left;vertical-align:top;}\n"
        "th{background:#f3f4f6;} .code{font-family:ui-monospace,monospace;white-space:nowrap;}\n"
        ".loc{word-break:break-word;} .empty{color:#555;margin:6px 0 0;}\n"
        ".summary-grid{display:grid;grid-template-columns:repeat(4,minmax(120px,1fr));gap:12px;margin-top:8px;}\n"
        ".kpi{border:1px solid #e5e7eb;border-radius:8px;padding:12px;background:#f9fafb;}\n"
        ".kpi .num{font-size:24px;font-weight:700;}\n"
        "</style>\n</head>\n<body>\n"
        "<h1>Báo cáo kiểm tra chất lượng đề (nội bộ)</h1>\n"
        '<p class="lead">Tài liệu dùng nội bộ để rà đề trước khi nhập. Không tự động sửa đề hay chặn đăng.</p>\n'
        '<div class="policy"><h2>Luật chấm đang áp dụng</h2>'
        f"<ul>{policy_items}</ul></div>\n"
        # Group order mandated by 1414.md: không kiểm được -> phải sửa -> nên sửa -> tuỳ anh -> stats
        f'<section><h2>Không kiểm được <span class="badge b-unk">{_esc(counts.get("không kiểm được", 0))}</span></h2>'
        f'{_render_table(payload["không kiểm được"], "Mọi mục đều đã kiểm được.")}</section>\n'
        f'<section><h2>Phải sửa <span class="badge b-must">{_esc(counts.get("phải sửa", 0))}</span></h2>'
        f'{_render_table(payload["phải sửa"], "Không có phát hiện phải sửa.")}</section>\n'
        f'<section><h2>Nên sửa <span class="badge b-should">{_esc(counts.get("nên sửa", 0))}</span></h2>'
        f'{_render_table(payload["nên sửa"], "Không có phát hiện nên sửa.")}</section>\n'
        f'<section><h2>Tuỳ anh <span class="badge b-opt">{_esc(counts.get("tuỳ anh", 0))}</span></h2>'
        f'{_render_table(payload["tuỳ anh"], "Không có phát hiện tuỳ anh.")}</section>\n'
        f"{unknown_html}\n"
        "<section><h2>Số liệu tổng hợp</h2>"
        '<div class="summary-grid">'
        f'<div class="kpi"><div>Không kiểm được</div><div class="num">{_esc(counts.get("không kiểm được", 0))}</div></div>'
        f'<div class="kpi"><div>Phải sửa</div><div class="num">{_esc(counts.get("phải sửa", 0))}</div></div>'
        f'<div class="kpi"><div>Nên sửa</div><div class="num">{_esc(counts.get("nên sửa", 0))}</div></div>'
        f'<div class="kpi"><div>Tuỳ anh</div><div class="num">{_esc(counts.get("tuỳ anh", 0))}</div></div>'
        "</div>"
        f'<p class="empty">Tổng tệp quét: {_esc(summary["total_files"])} · '
        f'Báo cáo đã chạy: {_esc(summary["checked_reports"])} · '
        f'Tệp không nhận ra: {_esc(summary["unknown_file_count"])}</p>'
        "<table><thead><tr>"
        "<th>Kỹ năng</th><th>Mã đề</th><th>Không kiểm được</th><th>Phải sửa</th>"
        "<th>Nên sửa</th><th>Tuỳ anh</th><th>Ghi chú</th>"
        f"</tr></thead><tbody>{''.join(stats_rows)}</tbody></table>"
        "</section>\n"
        "</body>\n</html>\n"
    )
