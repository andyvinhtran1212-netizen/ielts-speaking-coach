#!/usr/bin/env python3
"""Stop new exam papers and answer keys from entering this public repository.

CONTENT-KEY-GUARD-1 (item 704, D-828). Compares a branch with the point where
it left its base and fails when the branch:

(a) adds 5 or more answer keys to one text or data file, or 5 or more in total;
(b) adds a pdf, docx, xlsx, zip, mp3, m4a or wav file anywhere;
(c) adds an image under ``backend/content*`` or a test ``fixtures`` directory;
(d) adds a prose answer file, recognised by its name (``solution``,
    ``answer-key``, ``dap-an``, ``loi-giai``), in a content or docs directory.

Run it BEFORE pushing: once a branch is pushed, its content is public.

    python3 backend/scripts/check_no_new_answer_keys.py --base origin/staging

The only exception is one line per file in ``content_key_allowlist.txt``.

Files are read with git and never executed or imported. The output names paths
and counts, never file content.

What it cannot see: answers written in ``.py`` or ``.ts`` code, questions
without answers, and formats with no answer key in them, such as the 80-day
Listening data.

Exit codes: 0 clean, 1 blocked, 2 the check could not run.
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import unicodedata
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

KEY_LIMIT = 5
ALLOWLIST_PATH = "backend/scripts/content_key_allowlist.txt"
KEYS = (
    "answer", "answers", "answer_key", "correct_answer", "accepted_answers", "accepted_forms",
    "accept", "correct_option", "correct_index", "solution", "solutions", "dap_an", "giai_thich",
)
_KEY_NAMES = "|".join(key.replace("_", "[_-]?") for key in sorted(KEYS, key=len, reverse=True))
# `"answer":`, `answer:`, `**Answer:**`, `\"answer\":`. Not `my_answer:`.
KEY_RE = re.compile(rf"(?<![\w-])(?:{_KEY_NAMES})[\\\"'*`]*\s*:", re.IGNORECASE)
KEY_NAME_RE = re.compile(rf"(?:{_KEY_NAMES})", re.IGNORECASE)
SQL_INSERT_RE = re.compile(r"\binsert\s+into\s+[\w.\"]+\s*\(([^)]*)\)", re.IGNORECASE)
# Quoted text and comments are one token each, so brackets and semicolons inside an answer do not count.
SQL_TOKEN_RE = re.compile(
    r"\be'(?:\\.|''|[^'\\])*'|'(?:''|[^'])*'|\$(\w*)\$.*?\$\1\$|\"[^\"]*\"|--[^\n]*|/\*.*?\*/|\w+|[^\w\s]",
    re.IGNORECASE | re.DOTALL,
)

KEYED_SUFFIXES = {".json", ".jsonl", ".yaml", ".yml", ".csv", ".tsv", ".md", ".txt", ".sql"}
BINARY_SUFFIXES = {".pdf", ".docx", ".xlsx", ".zip", ".mp3", ".m4a", ".wav"}
IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".heic"}
PROSE_SUFFIXES = {".md", ".txt", ".json", ".csv"}
PROSE_NAME_RE = re.compile(r"solution|answer-?key|dap-?an|loi-?giai")
CONTENT_RE = re.compile(r"^backend/content[^/]*/")
FIXTURES_RE = re.compile(r"(?:^|/)(?:tests|e2e)/(?:.*/)?(?:__)?fixtures(?:__)?/")
PROSE_DIR_RE = re.compile(r"^(?:backend/content[^/]*|docs|data|backend/data|frontend/public)/")
# Published on purpose: the C1 vocabulary and the Grammar Wiki articles.
PUBLIC_RE = re.compile(
    r"^backend/(?:content_vocab/|content/(?:_archive|error-clinic|foundations|grammar-for-[a-z]+"
    r"|ielts-grammar-lab|modifiers|parts-of-speech|sentence-structures|tenses|verb-patterns)/.*\.md$)"
)
# Same rule as validate_specs.py: a hotfix name does not match.
RELEASE_HEAD_RE = re.compile(r"release/([0-9a-f]{7,40})")
DECISION_RE = re.compile(r"D-\d+")

ADVICE = (
    "Repo này công khai. Nhập nội dung qua màn admin hoặc script đọc tệp ngoài git. "
    "Nếu đã đẩy đáp án lên nhánh thì coi như đã lộ; báo điều phối."
)


class GuardError(Exception):
    """The check could not run; never treated as a pass."""


@dataclass(frozen=True)
class Change:
    path: str
    old_path: str | None  # None for a new file


def _git(root: Path, *args: str, ok: tuple[int, ...] = (0,)) -> bytes | None:
    result = subprocess.run(["git", "-C", str(root), *args], capture_output=True, check=False)
    if result.returncode in ok:
        return result.stdout
    return None


def merge_base(root: Path, base: str, head: str) -> str:
    out = _git(root, "merge-base", base, head)
    if not out or not out.strip():
        raise GuardError(f"không tìm thấy điểm rẽ giữa {base} và {head}; hãy git fetch rồi chạy lại")
    return out.decode().strip()


def changed_files(root: Path, base: str, head: str) -> list[Change]:
    out = _git(root, "diff", "--name-status", "-z", "-M", "-l0", base, head)
    if out is None:
        raise GuardError("không đọc được danh sách tệp thay đổi")
    fields = iter(out.decode("utf-8", "surrogateescape").split("\0"))
    changes = []
    for status in fields:
        if not status:
            continue
        first = next(fields)
        if status[0] == "R":
            changes.append(Change(next(fields), first))
        elif status[0] == "A":
            changes.append(Change(first, None))
        elif status[0] != "D":
            changes.append(Change(first, first))
    return changes


def blob_id(root: Path, revision: str, path: str) -> str | None:
    out = _git(root, "rev-parse", "--verify", "--quiet", f"{revision}:{path}")
    return out.decode().strip() if out else None


def read_text(root: Path, revision: str, path: str) -> str:
    out = _git(root, "cat-file", "blob", f"{revision}:{path}")
    if out is None:
        raise GuardError(f"không đọc được {path} ở {revision[:12]}")
    return out.decode("utf-8", "replace")


def suffix(path: str) -> str:
    return PurePosixPath(path).suffix.lower()


def count_value_rows(sql: str, start: int) -> int:
    """Rows of the VALUES lists in the statement that continues at ``start``."""
    rows = depth = 0
    values_depth: int | None = None  # bracket depth of the VALUES list being read
    for token in SQL_TOKEN_RE.finditer(sql, start):
        word = token.group()
        if word.startswith(("--", "/*")):
            continue
        if word == "(":
            rows += depth == values_depth
            depth += 1
        elif word == ")":
            depth -= 1
            if values_depth is not None and depth < values_depth:
                values_depth = None
        elif word == ";" and depth <= 0:
            break
        elif word.lower() == "values":
            values_depth = depth
        elif word != "," and depth == values_depth:
            values_depth = None  # the list ended: ON CONFLICT (...), RETURNING, AS t (...)
    return rows


def count_keys(path: str, text: str) -> int:
    """Number of answers: one per key, or one per filled row of a key column."""
    kind = suffix(path)
    if kind in {".csv", ".tsv"}:
        lines = [line for line in text.splitlines() if line.strip()]
        header = re.split(r"[,;\t]", lines[0].lstrip("\ufeff")) if lines else []
        columns = sum(bool(KEY_NAME_RE.fullmatch(cell.strip().strip('"'))) for cell in header)
        return columns * (len(lines) - 1) + len(KEY_RE.findall(text))
    count = len(KEY_RE.findall(text))
    if kind == ".sql":
        for insert in SQL_INSERT_RE.finditer(text):
            named = sum(bool(KEY_NAME_RE.fullmatch(cell.strip().strip('"'))) for cell in insert.group(1).split(","))
            if named:
                count += named * count_value_rows(text, insert.end())
    return count


def plain_name(path: str) -> str:
    """File name without accents, case, spaces or underscores: ``Đáp án`` → ``dap-an``."""
    name = PurePosixPath(path).stem.lower().replace("đ", "d")
    name = "".join(char for char in unicodedata.normalize("NFD", name) if not unicodedata.combining(char))
    return re.sub(r"[\s_.-]+", "-", name)


def parse_allowlist(text: str) -> tuple[set[str], list[str]]:
    allowed, errors = set(), []
    for number, line in enumerate(text.splitlines(), 1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        parts = [part.strip() for part in line.split("|")]
        where = f"{ALLOWLIST_PATH}:{number}"
        if len(parts) != 3 or not parts[0] or not parts[1]:
            errors.append(f"{where}: cần đúng ba phần `đường dẫn | lý do | D-số`")
        elif re.search(r"[*?\[\]]", parts[0]) or parts[0].endswith("/"):
            errors.append(f"{where}: chỉ nhận đường dẫn đúng một tệp, không nhận ký tự đại diện hay thư mục")
        elif not DECISION_RE.fullmatch(parts[2]):
            errors.append(f"{where}: thiếu mã D")
        else:
            allowed.add(parts[0])
    return allowed, errors


def back_merged_main(root: Path, start: str, head: str, main: str) -> str | None:
    """The commit of main that this branch merged after it forked, if it did."""
    out = _git(root, "merge-base", main, head)
    commit = out.decode().strip() if out else ""
    if not commit or _git(root, "merge-base", "--is-ancestor", commit, start) is not None:
        return None
    return commit


def find_problems(root: Path, base: str, head: str, main: str | None = None) -> list[str]:
    start = merge_base(root, base, head)
    allowlist = read_text(root, head, ALLOWLIST_PATH) if blob_id(root, head, ALLOWLIST_PATH) else ""
    allowed, problems = parse_allowlist(allowlist)
    if main and _git(root, "rev-parse", "--verify", "--quiet", f"{main}^{{commit}}") is None:
        main = None
    merged_main = back_merged_main(root, start, head, main) if main else None

    added_total = 0
    for change in changed_files(root, start, head):
        path, kind = change.path, suffix(change.path)
        if path in allowed or kind not in KEYED_SUFFIXES | BINARY_SUFFIXES | IMAGE_SUFFIXES:
            continue
        # A back-merge from main brings files that are already public there.
        on_main = blob_id(root, main, path) if main else None
        if on_main and on_main == blob_id(root, head, path):
            continue

        is_new = change.old_path is None
        arrives = is_new or suffix(change.old_path) != kind
        if kind in BINARY_SUFFIXES and arrives:
            problems.append(f"{path}: tệp {kind} mới")
        elif kind in IMAGE_SUFFIXES and arrives and (CONTENT_RE.match(path) or FIXTURES_RE.search(path)):
            problems.append(f"{path}: ảnh mới trong thư mục nội dung hoặc fixtures")

        if PUBLIC_RE.match(path) or kind not in KEYED_SUFFIXES:
            continue
        if is_new and kind in PROSE_SUFFIXES and PROSE_DIR_RE.match(path) and PROSE_NAME_RE.search(plain_name(path)):
            problems.append(f"{path}: tên tệp cho biết đây là đáp án hoặc lời giải")
        before = 0 if is_new else count_keys(change.old_path, read_text(root, start, change.old_path))
        # Edits on top of a back-merged file count from the version that was merged,
        # never from a file that only happens to have the same path on main.
        if merged_main and blob_id(root, merged_main, path):
            before = max(before, count_keys(path, read_text(root, merged_main, path)))
        added = max(0, count_keys(path, read_text(root, head, path)) - before)
        added_total += added
        if added >= KEY_LIMIT:
            problems.append(f"{path}: thêm {added} khoá đáp án (giới hạn {KEY_LIMIT - 1})")
    if added_total >= KEY_LIMIT:
        problems.append(f"Cả nhánh: thêm {added_total} khoá đáp án (giới hạn {KEY_LIMIT - 1})")
    return problems


def is_promotion(pull: dict) -> bool:
    """A staging → main promotion from this repository; its content was checked on the way into staging."""
    base, head = pull.get("base") or {}, pull.get("head") or {}
    base_repo = (base.get("repo") or {}).get("full_name")
    if base.get("ref") != "main" or not base_repo or (head.get("repo") or {}).get("full_name") != base_repo:
        return False
    ref, sha = str(head.get("ref") or ""), str(head.get("sha") or "").lower()
    pinned = RELEASE_HEAD_RE.fullmatch(ref)
    return ref == "staging" or bool(pinned and sha.startswith(pinned.group(1)))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Chặn đề và đáp án mới vào repo công khai.")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--base", help="nhánh gốc, ví dụ origin/staging; chỉ xét phần đã commit")
    source.add_argument("--github-event", type=Path, help="tệp sự kiện pull_request của GitHub Actions")
    parser.add_argument("--head", default="HEAD")
    parser.add_argument("--main", default="origin/main", help="nội dung đã có ở đây thì không tính")
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[2])
    args = parser.parse_args(argv)

    base, head = args.base, args.head
    try:
        if args.github_event:
            pull = json.loads(args.github_event.read_text(encoding="utf-8")).get("pull_request")
            if not isinstance(pull, dict):
                raise GuardError("sự kiện không phải pull request")
            if is_promotion(pull):
                print("Bỏ qua: PR đưa staging lên main, nội dung đã kiểm khi vào staging.")
                return 0
            base, head = pull["base"]["sha"], pull["head"]["sha"]
        problems = find_problems(args.root, base, head, args.main)
    except (GuardError, KeyError, OSError, ValueError) as error:
        print(f"KHÔNG KIỂM ĐƯỢC: {error}", file=sys.stderr)
        return 2
    if problems:
        print("CHẶN: nhánh này đưa đề hoặc đáp án mới vào repo.")
        for problem in problems:
            print(f"  - {problem}")
        print(ADVICE)
        return 1
    print("Không có đề hoặc đáp án mới.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
