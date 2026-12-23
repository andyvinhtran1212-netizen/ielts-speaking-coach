"""CONTENT-KEY-GUARD-1 (item 704, D-828): run the guard on a temporary git repo.

Every answer below is invented for the test.
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "check_no_new_answer_keys.py"
ALLOWLIST = "backend/scripts/content_key_allowlist.txt"
SECRET = "chuoi-dap-an-bia-dat"


class Repo:
    def __init__(self, root: Path):
        self.root = root
        root.mkdir()
        self.git("init", "-q", "-b", "staging")
        self.git("config", "user.email", "guard@example.invalid")
        self.git("config", "user.name", "Guard")
        self.git("config", "commit.gpgsign", "false")
        self.write("README.md", "start\n")

    def git(self, *args: str) -> str:
        return subprocess.run(["git", "-C", str(self.root), *args], check=True, capture_output=True, text=True).stdout.strip()

    def write(self, path: str, content: str | bytes) -> None:
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content if isinstance(content, bytes) else content.encode())
        self.commit(path)

    def commit(self, message: str) -> None:
        self.git("add", "-A")
        self.git("commit", "-q", "--no-verify", "-m", message)

    def run(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SCRIPT), "--root", str(self.root), *(args or ("--base", "staging"))],
            capture_output=True, text=True, check=False,
        )


@pytest.fixture()
def repo(tmp_path: Path) -> Repo:
    repo = Repo(tmp_path / "repo")
    repo.write("backend/content/exams/old.json", questions(20))
    repo.git("checkout", "-q", "-b", "topic")
    return repo


def questions(count: int, key: str = "answer") -> str:
    return json.dumps([{"id": number, key: f"{SECRET}-{number}"} for number in range(count)], indent=1)


def jsonl(count: int, key: str) -> str:
    return "".join(json.dumps({"id": number, key: SECRET}) + "\n" for number in range(count))


@pytest.mark.parametrize(("path", "content"), [
    ("backend/content/exams/new.json", questions(5)),
    ("anywhere/new.json", questions(5, "accepted_answers")),
    ("backend/content/exams/camel.json", questions(5, "correctAnswer")),
    ("backend/content/bank.jsonl", jsonl(5, "dap_an")),
    ("backend/content/bank2.jsonl", jsonl(5, "giai_thich")),
    ("docs/paper.md", "".join(f"**Answer:** {SECRET}\n\n" for _ in range(5))),
    ("notes/paper.yaml", "".join(f"- id: {n}\n  answer: {SECRET}\n" for n in range(5))),
    ("notes/paper.csv", "id,answer\n" + "".join(f"{n},{SECRET}\n" for n in range(5))),
    ("backend/migrations/900_seed.sql",
     "INSERT INTO q (id, correct_answer) VALUES\n" + ",\n".join(f"({n}, '{SECRET}')" for n in range(5)) + ";\n"),
    ("backend/migrations/901_one_line.sql",
     "INSERT INTO q (id, correct_answer) VALUES " + ", ".join(f"({n}, '{SECRET}')" for n in range(5)) + ";\n"),
    ("backend/migrations/902_punctuation.sql",
     "INSERT INTO q (id, answer) VALUES " + ", ".join(f"({n}, 'it''s (a; b) {SECRET}')" for n in range(5)) + ";\n"),
])
def test_blocks_a_new_file_with_five_answers_without_printing_them(repo: Repo, path: str, content: str):
    repo.write(path, content)
    result = repo.run()
    assert result.returncode == 1, result.stdout + result.stderr
    assert f"{path}: thêm 5 khoá đáp án" in result.stdout
    assert SECRET not in result.stdout + result.stderr


def test_allows_four_answers_and_keys_that_only_look_alike(repo: Repo):
    repo.write("backend/content/exams/new.json", questions(4))
    repo.write("docs/notes.json", questions(9, "learner_answer"))
    assert repo.run().returncode == 0


def test_sql_brackets_outside_the_value_rows_are_not_answers(repo: Repo):
    rows = ", ".join(f"({n}, lower('(x), (y)'))" for n in range(4))
    repo.write("backend/migrations/900_seed.sql",
               f"INSERT INTO q (id, answer) VALUES {rows} -- (5, 'x')\nON CONFLICT (id) DO UPDATE SET answer = (excluded.answer);\n"
               "INSERT INTO log (id, note) VALUES (1, 'a'), (2, 'b'), (3, 'c');\n")
    assert repo.run().returncode == 0


def test_blocks_small_files_that_add_up(repo: Repo):
    repo.write("a.json", questions(3))
    repo.write("b.json", questions(2))
    result = repo.run()
    assert result.returncode == 1
    assert "Cả nhánh: thêm 5 khoá đáp án" in result.stdout


def test_correcting_or_moving_an_existing_paper_passes(repo: Repo):
    old = repo.root / "backend/content/exams/old.json"
    repo.write("backend/content/exams/old.json", old.read_text().replace(f"{SECRET}-3", "sua-loi"))
    assert repo.run().returncode == 0
    repo.git("mv", "backend/content/exams/old.json", "backend/content/exams/renamed.json")
    repo.commit("rename")
    assert repo.run().returncode == 0


def test_adding_answers_to_an_existing_paper_is_blocked(repo: Repo):
    repo.write("backend/content/exams/old.json", questions(25))
    assert "old.json: thêm 5 khoá đáp án" in repo.run().stdout


@pytest.mark.parametrize("path", [
    "frontend/public/clip.mp3", "x/book.PDF", "backend/content/library/scan.png",
    "frontend/tests/fixtures/scan.jpg", "docs/ILR_Answer Key.md", "docs/Đáp án đề 1.txt",
    "backend/content/exams/loi_giai_1.md", "frontend/public/Test_06_Solution.md",
])
def test_blocks_new_media_and_prose_answer_files(repo: Repo, path: str):
    repo.write(path, b"\x00\x01")
    result = repo.run()
    assert result.returncode == 1
    assert path in result.stdout


@pytest.mark.parametrize("path", [
    "frontend/public/icon.png", "docs/plan.md", "backend/services/reading_solution.py",
    "backend/content/ielts-grammar-lab/problem-solution.md",
])
def test_allows_ordinary_new_files(repo: Repo, path: str):
    repo.write(path, b"\x00\x01")
    assert repo.run().returncode == 0


def test_public_vocabulary_and_wiki_articles_are_not_counted(repo: Repo):
    repo.write("backend/content_vocab/unit.json", questions(9))
    repo.write("backend/content/tenses/past.md", "Answer: x\n" * 9)
    assert repo.run().returncode == 0


def test_allowlist_needs_one_exact_path_a_reason_and_a_decision(repo: Repo):
    repo.write("tests/fake.json", questions(6))
    repo.write(ALLOWLIST, "# ghi chú\ntests/fake.json | câu tự đặt | D-828\n")
    assert repo.run().returncode == 0
    for line in ("tests/fake.json | câu tự đặt", "tests/fake.json | câu tự đặt | chưa có", "tests/*.json | câu tự đặt | D-1", "tests/ | câu tự đặt | D-1"):
        repo.write(ALLOWLIST, line + "\n")
        result = repo.run()
        assert result.returncode == 1, line
        assert f"{ALLOWLIST}:1" in result.stdout


def test_content_already_on_main_does_not_count(repo: Repo):
    repo.git("checkout", "-q", "-b", "main", "staging")
    repo.write("hotfix.json", questions(8))
    repo.git("checkout", "-q", "topic")
    repo.git("merge", "-q", "--no-edit", "main")
    assert repo.run("--base", "staging", "--main", "main").returncode == 0
    assert repo.run("--base", "staging", "--main", "khong-co").returncode == 1


def test_editing_a_file_merged_from_main_counts_only_the_new_answers(repo: Repo):
    repo.git("checkout", "-q", "-b", "main", "staging")
    repo.write("hotfix.json", questions(8))
    repo.git("checkout", "-q", "topic")
    repo.git("merge", "-q", "--no-edit", "main")
    repo.write("hotfix.json", questions(10))
    assert repo.run("--base", "staging", "--main", "main").returncode == 0
    repo.write("hotfix.json", questions(13))
    assert "hotfix.json: thêm 5 khoá đáp án" in repo.run("--base", "staging", "--main", "main").stdout


def test_a_different_file_at_the_same_path_on_main_gives_no_credit(repo: Repo):
    repo.git("checkout", "-q", "-b", "main", "staging")
    repo.write("bank.json", questions(10))
    repo.git("checkout", "-q", "topic")
    repo.write("bank.json", questions(5, "correct_answer"))
    assert "bank.json: thêm 5 khoá đáp án" in repo.run("--base", "staging", "--main", "main").stdout


def test_missing_merge_base_is_an_error_not_a_pass(repo: Repo):
    repo.git("checkout", "-q", "--orphan", "other")
    repo.commit("unrelated")
    result = repo.run()
    assert result.returncode == 2
    assert "KHÔNG KIỂM ĐƯỢC" in result.stderr
    assert repo.run("--base", "khong-co-nhanh-nay").returncode == 2


@pytest.mark.parametrize(("base", "head", "head_repo", "expected"), [
    ("main", "staging", "o/r", 0),
    ("main", "release/{sha}", "o/r", 0),
    ("main", "release/{sha}-hotfix-1", "o/r", 1),
    ("main", "release/0000000", "o/r", 1),
    ("main", "claude/hotfix", "o/r", 1),
    ("main", "staging", "fork/r", 1),
    ("staging", "staging", "o/r", 1),
])
def test_only_a_promotion_from_this_repo_is_skipped(repo: Repo, tmp_path: Path, base: str, head: str, head_repo: str, expected: int):
    repo.write("new.json", questions(5))
    sha = repo.git("rev-parse", "HEAD")
    event = tmp_path / "event.json"
    event.write_text(json.dumps({"pull_request": {
        "base": {"ref": base, "sha": repo.git("rev-parse", "staging"), "repo": {"full_name": "o/r"}},
        "head": {"ref": head.format(sha=sha[:9]), "sha": sha, "repo": {"full_name": head_repo}},
    }}))
    assert repo.run("--github-event", str(event)).returncode == expected
