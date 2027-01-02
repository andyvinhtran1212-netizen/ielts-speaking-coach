"""Writing and Speaking paper quality checks for CLI reporting (1414 · D-1878).

Pure, read-only, zero DB / network / AI.
"""

from __future__ import annotations

import json
import re
from collections import defaultdict
from pathlib import Path
from typing import Any

import yaml
from PIL import Image

from services.paper_check.models import CheckReport, Finding, UncheckedItem

WRITING_POLICY_LABEL = (
    "Đề Viết: Task 1 Academic tối thiểu 150 từ và có hình mở được; "
    "Task 1 General tối thiểu 150 từ (nếu khai hình thì hình phải mở được); "
    "Task 2 tối thiểu 250 từ"
)
SPEAKING_POLICY_LABEL = "Chủ đề Nói: có câu hỏi, Part 2 có gợi ý, không câu hỏi trùng"

_EXPECTED_MIN_WORDS: dict[str, int] = {
    "task1": 150,
    "task1_academic": 150,
    "task1_general": 150,
    "task_1": 150,
    "task2": 250,
    "task_2": 250,
}

_TASK1_ACADEMIC_TYPES = frozenset({"task1_academic"})
_TASK1_GENERAL_TYPES = frozenset({"task1_general"})
_TASK1_AMBIGUOUS_TYPES = frozenset({"task1", "task_1"})
_TASK1_TYPES = _TASK1_ACADEMIC_TYPES | _TASK1_GENERAL_TYPES | _TASK1_AMBIGUOUS_TYPES
_FRONTMATTER_RE = re.compile(r"^---\s*\n(.*?)\n---\s*\n?(.*)$", re.DOTALL)
_NORM_Q_RE = re.compile(r"[^a-z0-9\s]+", re.IGNORECASE)
_SPACE_RE = re.compile(r"\s+")


def split_frontmatter(text: str) -> tuple[dict[str, Any] | None, str]:
    """Return ``(frontmatter_dict, body)`` if valid YAML frontmatter is present."""
    match = _FRONTMATTER_RE.match(text.lstrip("\ufeff"))
    if not match:
        return None, text
    try:
        meta = yaml.safe_load(match.group(1))
    except yaml.YAMLError:
        return None, text
    if not isinstance(meta, dict):
        return None, text
    return meta, match.group(2)


def load_structured_file(path: Path) -> tuple[dict[str, Any] | None, str]:
    """Load JSON or frontmatter-Markdown into ``(dict, body_text)``."""
    raw = path.read_text(encoding="utf-8")
    suffix = path.suffix.lower()
    if suffix == ".json":
        obj = json.loads(raw)
        return (obj if isinstance(obj, dict) else None), ""
    if suffix in (".md", ".markdown", ".yaml", ".yml"):
        if suffix in (".yaml", ".yml"):
            obj = yaml.safe_load(raw)
            return (obj if isinstance(obj, dict) else None), ""
        return split_frontmatter(raw)
    return None, raw


def _norm_question(text: str) -> str:
    lowered = str(text or "").casefold()
    cleaned = _NORM_Q_RE.sub(" ", lowered)
    return _SPACE_RE.sub(" ", cleaned).strip()


def _safe_resolve_image(paper_dir: Path, raw_image: str) -> Path | None:
    """Resolve an image path strictly inside ``paper_dir`` (no traversal)."""
    root = paper_dir.resolve()
    candidate = (root / raw_image).resolve()
    try:
        candidate.relative_to(root)
    except ValueError:
        return None
    return candidate


def check_writing_paper(
    data: dict[str, Any],
    *,
    body_text: str = "",
    paper_dir: Path | None = None,
    location: str = "writing",
) -> tuple[CheckReport, set[Path]]:
    """Check one Writing task dict. Returns ``(report, referenced_asset_paths)``."""
    report = CheckReport(
        skill="writing",
        test_id=str(data.get("id") or data.get("test_id") or data.get("slug") or "") or None,
        policy_label=WRITING_POLICY_LABEL,
    )
    used_assets: set[Path] = set()
    findings = report.findings
    unchecked = report.unchecked

    # W1: prompt text must exist and be non-empty.
    prompt = str(
        data.get("prompt")
        or data.get("prompt_text")
        or data.get("question")
        or body_text
        or ""
    ).strip()
    if not prompt:
        findings.append(Finding(
            rule="W1",
            severity="phải sửa",
            skill="writing",
            q_num=None,
            message="Đề Viết thiếu nội dung yêu cầu (prompt); bổ sung đủ chữ đề bài.",
            location=location,
        ))

    # W3: minimum word count matches task type.
    raw_task_type = str(data.get("task_type") or data.get("task") or "").strip().lower()
    expected_min = _EXPECTED_MIN_WORDS.get(raw_task_type)
    raw_min = data.get("min_words")
    if raw_min is None:
        raw_min = data.get("word_count_min")

    if expected_min is None:
        unchecked.append(UncheckedItem(
            rule="W3",
            skill="writing",
            q_num=None,
            reason="Không rõ loại đề Viết (task_type) nên không đối chiếu được số từ tối thiểu.",
            location=location,
        ))
    elif raw_min is None:
        findings.append(Finding(
            rule="W3",
            severity="nên sửa",
            skill="writing",
            q_num=None,
            message=f"Đề Viết chưa ghi số từ tối thiểu (loại {raw_task_type} cần {expected_min} từ); bổ sung min_words.",
            location=location,
            detail={"expected_min_words": expected_min},
        ))
    else:
        try:
            actual_min = int(raw_min)
        except (TypeError, ValueError):
            findings.append(Finding(
                rule="W3",
                severity="phải sửa",
                skill="writing",
                q_num=None,
                message=f"Giá trị số từ tối thiểu không hợp lệ; loại {raw_task_type} cần {expected_min} từ.",
                location=location,
                detail={"expected_min_words": expected_min},
            ))
        else:
            if actual_min != expected_min:
                findings.append(Finding(
                    rule="W3",
                    severity="phải sửa",
                    skill="writing",
                    q_num=None,
                    message=(
                        f"Số từ tối thiểu ({actual_min}) không khớp loại đề {raw_task_type} "
                        f"(cần {expected_min}); sửa lại min_words."
                    ),
                    location=location,
                    detail={"actual_min_words": actual_min, "expected_min_words": expected_min},
                ))

    # W2: Task 1 Academic requires an image that opens cleanly; ambiguous Task 1
    # lands in unchecked; Task 1 General needs no image but any declared image is checked.
    if raw_task_type in _TASK1_TYPES:
        raw_image = str(
            data.get("image")
            or data.get("image_path")
            or data.get("image_file")
            or ""
        ).strip()
        if not raw_image:
            if raw_task_type in _TASK1_ACADEMIC_TYPES:
                findings.append(Finding(
                    rule="W2",
                    severity="phải sửa",
                    skill="writing",
                    q_num=None,
                    message="Đề Viết Task 1 Academic thiếu tệp hình minh hoạ; bổ sung trường image và tệp hình đi kèm.",
                    location=location,
                ))
            elif raw_task_type in _TASK1_AMBIGUOUS_TYPES:
                unchecked.append(UncheckedItem(
                    rule="W2",
                    skill="writing",
                    q_num=None,
                    reason="Loại đề Task 1 chưa ghi rõ Academic hay General nên chưa kiểm bắt buộc hình minh hoạ.",
                    location=location,
                ))
        elif raw_image.startswith(("http://", "https://")):
            unchecked.append(UncheckedItem(
                rule="W2",
                skill="writing",
                q_num=None,
                reason="Hình Task 1 là liên kết mạng nên công cụ không tải về để mở thử.",
                location=location,
            ))
        elif paper_dir is None:
            unchecked.append(UncheckedItem(
                rule="W2",
                skill="writing",
                q_num=None,
                reason="Chưa có thư mục gốc để kiểm tra tệp hình Task 1.",
                location=location,
            ))
        else:
            img_path = _safe_resolve_image(paper_dir, raw_image)
            if img_path is None:
                findings.append(Finding(
                    rule="W2",
                    severity="phải sửa",
                    skill="writing",
                    q_num=None,
                    message="Đường dẫn hình Task 1 trỏ ra ngoài thư mục đề; đưa hình vào trong thư mục đề.",
                    location=location,
                ))
            elif not img_path.is_file():
                findings.append(Finding(
                    rule="W2",
                    severity="phải sửa",
                    skill="writing",
                    q_num=None,
                    message="Không tìm thấy tệp hình của đề Viết Task 1 trong thư mục đề; bổ sung đúng tệp hình.",
                    location=location,
                ))
            else:
                used_assets.add(img_path)
                try:
                    with Image.open(img_path) as img:
                        img.verify()
                except Exception:
                    findings.append(Finding(
                        rule="W2",
                        severity="phải sửa",
                        skill="writing",
                        q_num=None,
                        message="Tệp hình của đề Viết Task 1 bị hỏng hoặc không mở được; thay bằng tệp hình hợp lệ.",
                        location=location,
                    ))

    report.stats = {
        "task_type": raw_task_type or None,
        "has_prompt": bool(prompt),
        "expected_min_words": expected_min,
        "min_words": raw_min,
    }
    return report, used_assets


def _extract_speaking_questions(data: dict[str, Any]) -> tuple[list[tuple[str, int | None, dict[str, Any]]], bool]:
    """Return ``(items, saw_part2)`` where each item is ``(text, part, raw_dict)``."""
    items: list[tuple[str, int | None, dict[str, Any]]] = []
    saw_part2 = False

    def _add_entry(entry: Any, default_part: int | None) -> None:
        nonlocal saw_part2
        if isinstance(entry, str):
            text = entry.strip()
            if text:
                items.append((text, default_part, {}))
            if default_part == 2:
                saw_part2 = True
        elif isinstance(entry, dict):
            part = entry.get("part", default_part)
            try:
                part_num = int(part) if part is not None else default_part
            except (TypeError, ValueError):
                part_num = default_part
            if part_num == 2:
                saw_part2 = True
            text = str(entry.get("prompt") or entry.get("question") or entry.get("text") or "").strip()
            items.append((text, part_num, entry))

    for part_key, part_num in (("part1", 1), ("part2", 2), ("part3", 3), ("part_1", 1), ("part_2", 2), ("part_3", 3)):
        raw_part = data.get(part_key)
        if isinstance(raw_part, list):
            for entry in raw_part:
                _add_entry(entry, part_num)
        elif isinstance(raw_part, dict):
            _add_entry(raw_part, part_num)
        elif isinstance(raw_part, str) and raw_part.strip():
            _add_entry(raw_part, part_num)

    raw_qs = data.get("questions")
    if isinstance(raw_qs, list):
        for entry in raw_qs:
            _add_entry(entry, None)

    return items, saw_part2


def check_speaking_topic(
    data: dict[str, Any],
    *,
    location: str = "speaking",
) -> CheckReport:
    """Check one Speaking topic dict for questions, Part 2 cue-card bullets, and duplicates."""
    report = CheckReport(
        skill="speaking",
        test_id=str(data.get("id") or data.get("topic_id") or data.get("slug") or "") or None,
        policy_label=SPEAKING_POLICY_LABEL,
    )
    findings = report.findings
    unchecked = report.unchecked

    entries, saw_part2 = _extract_speaking_questions(data)
    non_empty_texts = [(idx, txt, part) for idx, (txt, part, _) in enumerate(entries, 1) if txt]

    # S1: topic must contain at least one non-empty question.
    if not non_empty_texts:
        findings.append(Finding(
            rule="S1",
            severity="phải sửa",
            skill="speaking",
            q_num=None,
            message="Chủ đề Nói chưa có câu hỏi nào; bổ sung danh sách câu hỏi.",
            location=location,
        ))

    # S2: each Part 2 cue card must include its own bullet prompts
    # (allow top-level fallback only when there is at most one Part 2 entry).
    def _has_nonempty_bullets(raw_bullets: Any) -> bool:
        return isinstance(raw_bullets, list) and any(str(b or "").strip() for b in raw_bullets)

    top_bullets = data.get("cue_card_bullets")
    if top_bullets is None:
        top_bullets = data.get("bullets")
    has_top_bullets = _has_nonempty_bullets(top_bullets)
    part2_entries = [(idx, raw) for idx, (_, part, raw) in enumerate(entries, 1) if part == 2]

    if saw_part2 or top_bullets is not None:
        if not part2_entries:
            if not has_top_bullets:
                findings.append(Finding(
                    rule="S2",
                    severity="phải sửa",
                    skill="speaking",
                    q_num=None,
                    message="Chủ đề Nói Part 2 thiếu gợi ý (cue_card_bullets); bổ sung các ý gợi ý cho cue card.",
                    location=location,
                ))
        else:
            for idx, entry in part2_entries:
                eb = entry.get("cue_card_bullets")
                if eb is None:
                    eb = entry.get("bullets")
                entry_has_bullets = _has_nonempty_bullets(eb) or (len(part2_entries) == 1 and has_top_bullets)
                if not entry_has_bullets:
                    findings.append(Finding(
                        rule="S2",
                        severity="phải sửa",
                        skill="speaking",
                        q_num=idx,
                        message=(
                            f"Câu hỏi Part 2 vị trí {idx} thiếu gợi ý (cue_card_bullets); "
                            f"bổ sung các ý gợi ý cho cue card."
                        ),
                        location=f"{location} #{idx}",
                    ))
    else:
        unchecked.append(UncheckedItem(
            rule="S2",
            skill="speaking",
            q_num=None,
            reason="Chủ đề không có Part 2 nên không kiểm gợi ý cue card.",
            location=location,
        ))

    # S3: duplicate questions within the topic.
    seen: dict[str, list[int]] = defaultdict(list)
    for idx, txt, _ in non_empty_texts:
        norm = _norm_question(txt)
        if norm:
            seen[norm].append(idx)
    for q_indices in seen.values():
        if len(q_indices) > 1:
            findings.append(Finding(
                rule="S3",
                severity="nên sửa",
                skill="speaking",
                q_num=q_indices[0],
                message=(
                    f"Các câu hỏi vị trí {', '.join(str(i) for i in q_indices)} trong chủ đề Nói "
                    f"trùng nhau; kiểm tra và bỏ câu lặp."
                ),
                location=f"{location} #{q_indices}",
                detail={"positions": q_indices},
            ))

    report.stats = {
        "question_count": len(non_empty_texts),
        "has_part2": saw_part2,
    }
    return report
