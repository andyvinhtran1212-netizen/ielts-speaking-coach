"""scripts/import_course_lessons.py — COURSELESSON-0064 FR-047.

Pins: dry run writes nothing; --execute is idempotent; the import never sets or
changes is_published / is_preview and never deletes; bad files are reported by
file and line and block the whole batch.
"""

from __future__ import annotations

import shutil
from pathlib import Path

import pytest

from scripts import import_course_lessons as script
from services.course_lesson_import import WRITE_FIELDS, build_plan, parse_course_dir

FIXTURE = Path(__file__).parent / "fixtures" / "course_lessons"
COURSE_ID = "11111111-0000-0000-0000-000000000001"


class _Resp:
    def __init__(self, data):
        self.data = data


class FakeQuery:
    def __init__(self, db, table):
        self.db, self.table_name = db, table
        self.filters: list[tuple[str, str, object]] = []
        self.pending = None

    def select(self, *_a, **_k): return self
    def limit(self, *_a): return self
    def eq(self, field, value): self.filters.append(("eq", field, value)); return self
    def in_(self, field, values): self.filters.append(("in", field, list(values))); return self
    def upsert(self, rows, on_conflict): self.pending = ("upsert", rows, on_conflict); return self

    def execute(self):
        if self.pending:
            _, rows, on_conflict = self.pending
            self.db.upsert_calls.append((self.table_name, rows, on_conflict))
            keys = on_conflict.split(",")
            table = self.db.tables[self.table_name]
            for row in rows:
                match = next((r for r in table if all(r[k] == row[k] for k in keys)), None)
                if match is None:
                    table.append({"id": f"new-{len(table)}", "is_published": False, "is_preview": False, **row})
                else:
                    match.update(row)  # a column absent from `row` is left alone
            return _Resp(rows)
        out = []
        for row in self.db.tables[self.table_name]:
            ok = True
            for kind, field, value in self.filters:
                ok &= (row.get(field) == value) if kind == "eq" else (row.get(field) in value)
            if ok:
                out.append(dict(row))
        return _Resp(out)


class FakeDb:
    def __init__(self, lessons=None, banks=None):
        self.tables = {
            "courses": [{"id": COURSE_ID, "code": "C1", "name": "Khoá 1"}],
            "course_lessons": [dict(r) for r in (lessons or [])],
            "quiz_banks": [dict(r) for r in (banks or [])],
        }
        self.upsert_calls: list = []

    def table(self, name): return FakeQuery(self, name)


class NoLog:
    def __init__(self): self.events = []
    def start(self): self.events.append("start")
    def add(self, key, action): self.events.append((key, action))
    def finish(self, counts): self.events.append(("finish", counts))


def run(db, source=FIXTURE, execute=False, out=None):
    lines: list[str] = []
    code = script.run("C1", source, execute=execute, db=db, out=lines.append, batch_log=NoLog())
    if out is not None:
        out.extend(lines)
    return code, lines


def copy_fixture(tmp_path) -> Path:
    dest = tmp_path / "src"
    shutil.copytree(FIXTURE, dest)
    return dest


def test_fixture_parses_clean_and_numbers_run_across_stages():
    parsed = parse_course_dir(FIXTURE, "C1")
    assert parsed.problems == []
    assert [(l.lesson_code, l.stage_no, l.lesson_no) for l in parsed.lessons] == [
        ("B01", 1, 1), ("B02", 1, 2), ("B03", 2, 3)]
    assert parsed.lessons[0].video_source == "youtube"
    assert parsed.lessons[1].video_source is None


def test_dry_run_prints_the_plan_and_writes_nothing():
    db = FakeDb()
    code, lines = run(db)
    assert code == 0
    assert db.upsert_calls == []
    assert db.tables["course_lessons"] == []
    assert any(l.startswith("KẾ HOẠCH thêm=3 sửa=0 không đổi=0") for l in lines)
    assert any("chưa ghi gì" in l for l in lines)


def test_execute_writes_one_batch_and_new_lessons_are_unpublished():
    db = FakeDb()
    code, _ = run(db, execute=True)
    assert code == 0
    assert len(db.upsert_calls) == 1
    table, rows, on_conflict = db.upsert_calls[0]
    assert (table, on_conflict) == ("course_lessons", "course_id,lesson_code")
    assert len(rows) == 3 and all(r["course_id"] == COURSE_ID for r in rows)
    for r in rows:  # the flags are never part of the payload
        assert "is_published" not in r and "is_preview" not in r
        assert set(r) == {"course_id", *WRITE_FIELDS}
    assert all(r["is_published"] is False and r["is_preview"] is False for r in db.tables["course_lessons"])


def test_execute_twice_changes_nothing_the_second_time():
    db = FakeDb()
    run(db, execute=True)
    snapshot = [dict(r) for r in db.tables["course_lessons"]]
    code, lines = run(db, execute=True)
    assert code == 0
    assert len(db.upsert_calls) == 1, "second run must not write"
    assert db.tables["course_lessons"] == snapshot
    assert any("không đổi=3" in l for l in lines)


def test_execute_keeps_flags_of_existing_lessons_and_updates_content(tmp_path):
    db = FakeDb()
    run(db, execute=True)
    for row in db.tables["course_lessons"]:
        row["is_published"], row["is_preview"] = True, row["lesson_code"] == "B01"
    src = copy_fixture(tmp_path)
    path = src / "S01-nen-tang" / "B02.md"
    path.write_text(path.read_text(encoding="utf-8").replace("Bài mẫu 2", "Bài mẫu 2 (sửa)"), encoding="utf-8")
    code, lines = run(db, source=src, execute=True)
    assert code == 0
    assert any(l.startswith("UPDATE B02") for l in lines)
    by_code = {r["lesson_code"]: r for r in db.tables["course_lessons"]}
    assert by_code["B02"]["title"] == "Bài mẫu 2 (sửa)"
    assert [by_code[c]["is_published"] for c in ("B01", "B02", "B03")] == [True, True, True]
    assert [by_code[c]["is_preview"] for c in ("B01", "B02", "B03")] == [True, False, False]


def test_lesson_missing_from_the_folder_is_warned_not_deleted():
    extra = {"id": "x", "course_id": COURSE_ID, "lesson_code": "B99", "lesson_no": 99, "is_published": True,
             "is_preview": False}
    db = FakeDb(lessons=[extra])
    code, lines = run(db, execute=True)
    assert code == 0
    assert any("CẢNH BÁO B99" in l for l in lines)
    assert any(r["lesson_code"] == "B99" for r in db.tables["course_lessons"])


def test_unknown_course_stops_before_reading_the_folder():
    db = FakeDb()
    db.tables["courses"] = []
    code, lines = run(db, execute=True)
    assert code == 2 and db.upsert_calls == []


def test_bad_front_matter_is_reported_by_file_and_line_and_blocks_the_batch(tmp_path):
    src = copy_fixture(tmp_path)
    bad = src / "S01-nen-tang" / "B02.md"
    bad.write_text('---\nlesson_code: b02\nlesson_no: 0\ntitle: ""\nvideo:\n  source: vimeo\n  ref: x\n---\nx\n',
                   encoding="utf-8")
    db = FakeDb()
    code, lines = run(db, source=src, execute=True)
    assert code == 1
    assert db.upsert_calls == [], "one bad file must stop the whole batch"
    errors = [l for l in lines if l.startswith("LỖI")]
    assert any("S01-nen-tang/B02.md:2" in e and "lesson_code" in e for e in errors)
    assert any("S01-nen-tang/B02.md:3" in e and "lesson_no" in e for e in errors)
    assert any("S01-nen-tang/B02.md:4" in e and "title" in e for e in errors)
    assert any("S01-nen-tang/B02.md:5" in e and "video" in e for e in errors)


def test_missing_front_matter_and_broken_yaml_are_reported(tmp_path):
    src = copy_fixture(tmp_path)
    (src / "S01-nen-tang" / "B02.md").write_text("không có front matter\n", encoding="utf-8")
    (src / "S02-mo-rong" / "B03.md").write_text("---\ntitle: [chưa đóng\n---\nx\n", encoding="utf-8")
    code, lines = run(FakeDb(), source=src, execute=True)
    assert code == 1
    errors = "\n".join(l for l in lines if l.startswith("LỖI"))
    assert "S01-nen-tang/B02.md:1" in errors and "front matter" in errors
    assert "S02-mo-rong/B03.md" in errors and "YAML" in errors


def test_duplicate_code_and_number_inside_the_folder_stop_the_batch(tmp_path):
    src = copy_fixture(tmp_path)
    path = src / "S02-mo-rong" / "B03.md"
    path.write_text(path.read_text(encoding="utf-8").replace("lesson_code: B03", "lesson_code: B01")
                    .replace("lesson_no: 3", "lesson_no: 2"), encoding="utf-8")
    code, lines = run(FakeDb(), source=src, execute=True)
    assert code == 1
    errors = "\n".join(lines)
    assert "lesson_code B01 trùng" in errors and "lesson_no 2 trùng" in errors


def test_course_yaml_must_match_the_requested_course(tmp_path):
    src = copy_fixture(tmp_path)
    (src / "course.yaml").write_text("code: C2\n", encoding="utf-8")
    code, lines = run(FakeDb(), source=src, execute=True)
    assert code == 1 and any("course.yaml:1" in l and "không khớp" in l for l in lines)


def test_lesson_no_owned_by_another_lesson_in_the_db_is_refused():
    other = {"id": "x", "course_id": COURSE_ID, "lesson_code": "B50", "lesson_no": 3, "is_published": False,
             "is_preview": False}
    db = FakeDb(lessons=[other])
    code, lines = run(db, execute=True)
    assert code == 1 and db.upsert_calls == []
    assert any("lesson_no 3 đang thuộc bài B50" in l for l in lines)


def test_practice_bank_is_resolved_by_code_and_must_be_unique(tmp_path):
    src = copy_fixture(tmp_path)
    path = src / "S01-nen-tang" / "B01.md"
    path.write_text(path.read_text(encoding="utf-8").replace("title: \"Bài mẫu 1\"",
                                                             "title: \"Bài mẫu 1\"\npractice_bank_slug: Q-B01"),
                    encoding="utf-8")
    ok = FakeDb(banks=[{"id": "bank-1", "code": "Q-B01"}])
    assert run(ok, source=src, execute=True)[0] == 0
    assert {r["lesson_code"]: r["practice_bank_id"] for r in ok.tables["course_lessons"]}["B01"] == "bank-1"
    for banks, text in (([], "không có ngân hàng"), ([{"id": "a", "code": "Q-B01"}, {"id": "b", "code": "Q-B01"}], "cùng mã")):
        db = FakeDb(banks=banks)
        code, lines = run(db, source=src, execute=True)
        assert code == 1 and db.upsert_calls == [] and any(text in l for l in lines)


def test_practice_bank_course_or_unpublished_emits_clear_warning(tmp_path):
    src = copy_fixture(tmp_path)
    _rewrite(src, "S01-nen-tang/B01.md", "title: \"Bài mẫu 1\"", "title: \"Bài mẫu 1\"\npractice_bank_slug: Q-COURSE")
    _rewrite(src, "S01-nen-tang/B02.md", "title: \"Bài mẫu 2\"", "title: \"Bài mẫu 2\"\npractice_bank_slug: Q-DRAFT")
    db = FakeDb(banks=[
        {"id": "bank-course", "code": "Q-COURSE", "skill_area": "course", "is_published": True},
        {"id": "bank-draft", "code": "Q-DRAFT", "skill_area": "grammar", "is_published": False},
    ])
    code, lines = run(db, source=src, execute=False)
    assert code == 0
    warnings = [l for l in lines if l.startswith("CẢNH BÁO")]
    assert any("Q-COURSE" in w and "course" in w for w in warnings)
    assert any("Q-DRAFT" in w and "chưa xuất bản" in w for w in warnings)


def test_import_never_writes_flag_columns():
    assert "is_published" not in WRITE_FIELDS and "is_preview" not in WRITE_FIELDS


def test_build_plan_marks_unchanged_only_when_every_written_field_matches():
    parsed = parse_course_dir(FIXTURE, "C1")
    first, _, problems = build_plan(parsed, [], {})
    assert problems == [] and [i.action for i in first] == ["insert"] * 3
    existing = [{"id": str(n), **i.row} for n, i in enumerate(first)]
    again, _, _ = build_plan(parsed, existing, {})
    assert [i.action for i in again] == ["unchanged"] * 3
    existing[0]["title"] = "khác"
    changed, _, _ = build_plan(parsed, existing, {})
    assert [i.action for i in changed] == ["update", "unchanged", "unchanged"]


# ── H60: hardening of the importer (Low notes of #2806) ──────────────────


def _rewrite(src, rel, old, new):
    f = src / rel
    f.write_text(f.read_text(encoding="utf-8").replace(old, new), encoding="utf-8")


@pytest.mark.parametrize("ref", ["abc?autoplay=1", "../../x", "https://youtu.be/dQw4w9WgXcQ", "short", "dQw4w9WgXcQ1"])
def test_youtube_ref_must_be_an_eleven_char_video_id(tmp_path, ref):
    src = copy_fixture(tmp_path)
    _rewrite(src, "S01-nen-tang/B01.md", "ref: dQw4w9WgXcQ", f'ref: "{ref}"')
    code, lines = run(FakeDb(), source=src, execute=True)
    assert code == 1
    assert any("S01-nen-tang/B01.md" in l and "youtube" in l for l in lines if l.startswith("LỖI"))


def test_private_host_ref_is_not_held_to_the_youtube_format(tmp_path):
    parsed = parse_course_dir(FIXTURE, "C1")
    assert parsed.problems == [] and parsed.lessons[2].video_source == "private_host"


def test_lesson_code_with_a_trailing_newline_is_refused(tmp_path):
    src = copy_fixture(tmp_path)
    _rewrite(src, "S01-nen-tang/B02.md", "lesson_code: B02", 'lesson_code: "B02\\n"')
    parsed = parse_course_dir(src, "C1")
    assert any("lesson_code" in p.message for p in parsed.problems)


def test_a_non_utf8_file_is_a_reported_problem_not_a_traceback(tmp_path):
    src = copy_fixture(tmp_path)
    (src / "S01-nen-tang" / "B02.md").write_bytes(b"---\nlesson_code: B02\n---\n\xff\xfe\x00bad")
    db = FakeDb()
    code, lines = run(db, source=src, execute=True)
    assert code == 1 and db.upsert_calls == []
    assert any("S01-nen-tang/B02.md" in l and "UTF-8" in l for l in lines)


def test_an_oversized_file_is_refused(tmp_path, monkeypatch):
    from services import course_lesson_import as svc
    monkeypatch.setattr(svc, "MAX_FILE_BYTES", 50)
    code, lines = run(FakeDb(), source=copy_fixture(tmp_path), execute=True)
    assert code == 1 and any("lớn hơn" in l for l in lines)


def test_a_misnamed_stage_folder_is_warned_not_silently_skipped(tmp_path):
    src = copy_fixture(tmp_path)
    (src / "s03-sai-ten").mkdir()
    code, lines = run(FakeDb(), source=src)
    assert code == 0
    assert any(l.startswith("CẢNH BÁO") and "s03-sai-ten" in l for l in lines)


def test_a_failed_upsert_stops_with_a_short_message_and_exit_1():
    class Boom(FakeDb):
        def table(self, name):
            q = super().table(name)
            if name == "course_lessons":
                orig = q.execute
                def execute():
                    if q.pending:
                        raise RuntimeError("duplicate key value violates unique constraint " + "x" * 2000)
                    return orig()
                q.execute = execute
            return q
    code, lines = run(Boom(), execute=True)
    assert code == 1
    assert any("Chạy lại dry-run" in l for l in lines)
    assert max(len(l) for l in lines) < 700
