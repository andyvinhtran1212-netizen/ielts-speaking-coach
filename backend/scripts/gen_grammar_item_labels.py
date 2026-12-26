#!/usr/bin/env python3
"""Generate backend/content/quiz/grammar_item_labels.json from the private G-*.md banks.

Reads each question block's `headword` frontmatter (`item_key`) and maps
`(bank_code, item_key)` to the Vietnamese label on the section heading
`# ===== item_key N · <label> =====` where that key first appears.
"""
from __future__ import annotations

import argparse
from collections import defaultdict
import json
from pathlib import Path
import re
import sys

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "backend"))
from scripts.grammar_banks_dir import BANKS_DIR as DEFAULT_BANKS_DIR  # noqa: E402

DEFAULT_OUTPUT_PATH = REPO_ROOT / "backend" / "content" / "quiz" / "grammar_item_labels.json"

_HEADING_RE = re.compile(r"^#\s*=+\s*item_key\s+\d+\s*·\s*(.+?)\s*=*\s*$")
_FRONTMATTER_SEP_RE = re.compile(r"^---\s*$", flags=re.M)


# Mã lỗi nội bộ tác giả ghi kèm ở cuối nhãn: "(wrong_article)",
# "(lỗi mục tiêu: wrong_tense)", "— mã lỗi: missing_ed". Học viên đọc nhãn này.
_CODE = r"[a-z0-9]+(?:_[a-z0-9]+)+"
_CODE_SUFFIX_RE = re.compile(rf"\s*(?:\([^()]*\b{_CODE}\b[^()]*\)|—\s*mã lỗi:\s*{_CODE})\s*$")


def _strip_error_code(label: str) -> str:
    return _CODE_SUFFIX_RE.sub("", label) or label


def _strip_headword_prefix(headword: str, raw_label: str) -> str:
    """Strip `<item_key> (<inner label>)` prefixes present in Reading-grammar headings."""
    prefixed = re.match(rf"^{re.escape(headword)}\s*\((.+)\)$", raw_label)
    return prefixed.group(1).strip() if prefixed else raw_label


def _extract_bank_code(text: str, fallback_stem: str) -> str:
    for chunk in _FRONTMATTER_SEP_RE.split(text):
        stripped = chunk.strip()
        if not stripped or stripped.startswith("#"):
            continue
        parsed = yaml.safe_load(chunk)
        if isinstance(parsed, dict) and parsed.get("kind") == "quiz" and parsed.get("code"):
            return str(parsed["code"]).strip()
    return fallback_stem


def inspect_grammar_item_labels(
    banks_dir: Path = DEFAULT_BANKS_DIR,
) -> tuple[dict[str, dict[str, str]], dict[str, set[str]], dict[tuple[str, str], list[str]]]:
    """Parse all `G-*.md` files and return `(labels_by_bank, banks_per_item_key, labels_seen_per_pair)`."""
    labels_by_bank: dict[str, dict[str, str]] = {}
    banks_per_item_key: dict[str, set[str]] = defaultdict(set)
    labels_seen_per_pair: dict[tuple[str, str], list[str]] = defaultdict(list)

    for path in sorted(banks_dir.glob("G-*.md")):
        text = path.read_text(encoding="utf-8")
        bank_code = _extract_bank_code(text, path.stem)
        bank_map = labels_by_bank.setdefault(bank_code, {})

        current_label: str | None = None
        in_yaml_block = False
        yaml_lines: list[str] = []

        for line in text.splitlines():
            if line.strip() == "---":
                if in_yaml_block:
                    block = yaml.safe_load("\n".join(yaml_lines))
                    yaml_lines = []
                    in_yaml_block = False
                    if isinstance(block, dict) and block.get("kind") != "quiz":
                        headword = str(block.get("headword") or "").strip()
                        if headword:
                            if not current_label:
                                raise ValueError(
                                    f"Missing item_key section heading before headword {headword!r} in {path}"
                                )
                            banks_per_item_key[headword].add(bank_code)
                            resolved_label = _strip_error_code(_strip_headword_prefix(headword, current_label))
                            seen_list = labels_seen_per_pair[(bank_code, headword)]
                            if resolved_label not in seen_list:
                                seen_list.append(resolved_label)
                            bank_map.setdefault(headword, resolved_label)
                else:
                    yaml_lines = []
                    in_yaml_block = True
                continue

            if in_yaml_block:
                yaml_lines.append(line)
                continue

            match = _HEADING_RE.match(line)
            if match:
                current_label = match.group(1).strip()

    return labels_by_bank, dict(banks_per_item_key), dict(labels_seen_per_pair)


def build_grammar_item_labels(banks_dir: Path = DEFAULT_BANKS_DIR) -> dict[str, dict[str, str]]:
    """Build deterministic `{bank_code: {item_key: first_appearance_label}}` mapping."""
    labels_by_bank, _, _ = inspect_grammar_item_labels(banks_dir)
    return labels_by_bank


def render_grammar_item_labels_json(banks_dir: Path = DEFAULT_BANKS_DIR) -> str:
    """Serialize grammar item labels deterministically for git-tracked storage."""
    return json.dumps(build_grammar_item_labels(banks_dir), ensure_ascii=False, indent=2, sort_keys=True) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Generate or verify grammar_item_labels.json from G-*.md docs.")
    parser.add_argument("--banks-dir", type=Path, default=DEFAULT_BANKS_DIR)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT_PATH)
    parser.add_argument("--check", action="store_true", help="Exit non-zero if committed JSON differs from docs.")
    args = parser.parse_args(argv)

    if not any(args.banks_dir.glob("G-*.md")):
        parser.error(f"no G-*.md banks in {args.banks_dir}; set AVER_CONTENT_DIR to the private content repo")
    rendered = render_grammar_item_labels_json(args.banks_dir)
    if args.check:
        if not args.output.is_file():
            sys.stderr.write(f"Missing generated labels file: {args.output}\n")
            return 1
        current = args.output.read_text(encoding="utf-8")
        if current != rendered:
            sys.stderr.write(f"{args.output} is out of sync with {args.banks_dir}; run gen_grammar_item_labels.py\n")
            return 1
        return 0

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(rendered, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
