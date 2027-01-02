"""Mục 1450 (COURSELESSON-0064 FR-047 / D-1937): safe ZIP wrapper + import endpoint tests.

No real course content; synthetic fixtures only. Covers:
- the 4 required malicious/bad files (2026-13-45 date, 3000-deep YAML, billion laughs, 900 KB stage.yaml);
- every ZIP/YAML rule in item 6;
- "Listening & Reading" with literal '&' passes;
- temp dir removal on failure;
- dry-run zero writes, commit without plan_hash does not write, 409 on plan drift;
- non-admin 403 guard.
"""
from __future__ import annotations

import copy
from datetime import datetime, timezone
import io
import stat
import tempfile
import zipfile
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

import main
from routers import admin as admin_pkg
from routers import admin_course_lessons as mod
from services import course_lesson_zip_import as zi

COURSE = "11111111-0000-0000-0000-000000000001"
COURSE_CODE = "NP1"
ADMIN = {"id": "33333333-0000-0000-0000-000000000003"}
BANK_ID = "44444444-0000-0000-0000-000000000004"


def _make_zip(files: dict[str, bytes | str], *, extra_infos: list[tuple[zipfile.ZipInfo, bytes]] = ()) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in files.items():
            raw = data.encode("utf-8") if isinstance(data, str) else data
            zf.writestr(name, raw)
        for info, raw in extra_infos:
            zf.writestr(info, raw)
    return buf.getvalue()


def _valid_files(*, title: str = "Listening & Reading", wrapper: str = "", body: str = "Nội dung giả.") -> dict[str, str]:
    p = f"{wrapper}/" if wrapper else ""
    return {
        f"{p}course.yaml": f"code: {COURSE_CODE}\n",
        f"{p}S01-nen-tang/stage.yaml": 'stage_no: 1\ntitle: "Nền tảng & Cơ bản"\n',
        f"{p}S01-nen-tang/B01.md": (
            f"---\n"
            f"lesson_code: B01\n"
            f"lesson_no: 1\n"
            f'title: "{title}"\n'
            f"practice_bank_slug: NP-01\n"
            f"---\n"
            f"{body}\n"
        ),
    }


# ── 4 required bad files ─────────────────────────────────────────────────


def test_bad_date_2026_13_45_becomes_problem_with_filename():
    files = _valid_files()
    files["S01-nen-tang/B01.md"] = (
        "---\nlesson_code: B01\nlesson_no: 1\ntitle: Bad date\npublished_on: 2026-13-45\n---\nText\n"
    )
    plan = zi.plan_from_zip(zip_bytes=_make_zip(files), course_code=COURSE_CODE, existing_lessons=[], banks=[])
    assert plan.problems
    assert any(p.path == "S01-nen-tang/B01.md" for p in plan.problems)


def test_yaml_nested_3000_levels_rejected_fast():
    deep = "[" * 3000 + "1" + "]" * 3000
    files = _valid_files()
    files["S01-nen-tang/stage.yaml"] = f"stage_no: 1\ntitle: Deep\nmeta: {deep}\n"
    plan = zi.plan_from_zip(zip_bytes=_make_zip(files), course_code=COURSE_CODE, existing_lessons=[], banks=[])
    assert plan.problems
    assert plan.problems[0].path == "S01-nen-tang/stage.yaml"
    assert "lồng quá sâu" in plan.problems[0].message


def test_billion_laughs_7_lines_rejected_by_token_scan():
    bomb = (
        "a: &a ['x', 'x', 'x']\n"
        "b: &b [*a, *a, *a]\n"
        "c: &c [*b, *b, *b]\n"
        "d: &d [*c, *c, *c]\n"
        "e: &e [*d, *d, *d]\n"
        "f: &f [*e, *e, *e]\n"
        "g: [*f, *f, *f]\n"
    )
    files = _valid_files()
    files["course.yaml"] = bomb
    plan = zi.plan_from_zip(zip_bytes=_make_zip(files), course_code=COURSE_CODE, existing_lessons=[], banks=[])
    assert plan.problems
    assert plan.problems[0].path == "course.yaml"
    assert "anchor/alias" in plan.problems[0].message


def test_stage_yaml_900kb_rejected_before_parsing():
    huge = "stage_no: 1\ntitle: Huge\nnote: " + ("a" * 900_000) + "\n"
    files = _valid_files()
    files["S01-nen-tang/stage.yaml"] = huge
    plan = zi.plan_from_zip(zip_bytes=_make_zip(files), course_code=COURSE_CODE, existing_lessons=[], banks=[])
    assert plan.problems
    assert plan.problems[0].path == "S01-nen-tang/stage.yaml"


def test_total_yaml_of_the_archive_is_capped_and_later_files_are_not_scanned(monkeypatch):
    files = {name: text for name, text in _valid_files().items() if not name.endswith(".md")}
    for no in range(1, 13):
        files[f"S01-nen-tang/B{no:02d}.md"] = (
            f"---\nlesson_code: B{no:02d}\nlesson_no: {no}\ntitle: Bài\nsummary: {'a' * 60_000}\n---\nx\n")
    scanned: list[str] = []
    real = zi.validate_yaml_block
    monkeypatch.setattr(zi, "validate_yaml_block", lambda rel, *a, **k: scanned.append(rel) or real(rel, *a, **k))
    plan = zi.plan_from_zip(zip_bytes=_make_zip(files), course_code=COURSE_CODE, existing_lessons=[], banks=[])
    assert [p.path for p in plan.problems] == ["S01-nen-tang/B09.md"] and "512 KB" in plan.problems[0].message
    assert scanned[-1] == "S01-nen-tang/B08.md"

    big_bodies = {name: (text + "chữ " * 40_000 if name.endswith(".md") else text) for name, text in files.items()}
    for name in [n for n in big_bodies if n.endswith(".md")]:
        big_bodies[name] = big_bodies[name].replace("a" * 60_000, "ngắn")
    ok = zi.plan_from_zip(zip_bytes=_make_zip(big_bodies), course_code=COURSE_CODE, existing_lessons=[], banks=[])
    assert ok.problems == [] and len(ok.items) == 12, "the cap counts YAML only, never the lesson text"


# ── ZIP & YAML rules (item 6) + "&" allowed + temp dir cleanup ───────────


def test_ampersand_in_plain_title_and_single_wrapper_and_macosx_ignored():
    files = _valid_files(title="Listening & Reading", wrapper="khoa-mau")
    files["__MACOSX/._course.yaml"] = "junk"
    files[".DS_Store"] = "junk"
    files["khoa-mau/.DS_Store"] = "junk"
    banks = [{"id": BANK_ID, "code": "NP-01", "skill_area": "grammar", "is_published": True}]
    plan = zi.plan_from_zip(zip_bytes=_make_zip(files), course_code=COURSE_CODE, existing_lessons=[], banks=banks)
    assert plan.problems == []
    assert len(plan.items) == 1
    assert plan.items[0].lesson.title == "Listening & Reading"
    assert plan.items[0].action == "insert"


@pytest.mark.parametrize("bad_name", [
    "/abs/course.yaml",
    "../escape/course.yaml",
    "S01-a\\B01.md",
    "C:/windows/course.yaml",
])
def test_bad_entry_paths_rejected(bad_name):
    plan = zi.plan_from_zip(
        zip_bytes=_make_zip({bad_name: "code: NP1\n"}),
        course_code=COURSE_CODE,
        existing_lessons=[],
        banks=[],
    )
    assert plan.problems
    assert plan.problems[0].path == bad_name


def test_symlink_encrypted_unsupported_compress_and_case_duplicates_rejected():
    # Symlink
    sym = zipfile.ZipInfo("course.yaml")
    sym.external_attr = (stat.S_IFLNK | 0o777) << 16
    p_sym = zi.plan_from_zip(zip_bytes=_make_zip({}, extra_infos=[(sym, b"/etc/passwd")]),
                             course_code=COURSE_CODE, existing_lessons=[], banks=[])
    assert any("symlink" in p.message for p in p_sym.problems)

    # Encrypted flag bit (ZipFile.writestr clears flag_bits on write, so supply ZipInfo directly)
    enc = zipfile.ZipInfo("course.yaml")
    enc.flag_bits = 0x1
    with patch.object(zi.zipfile, "ZipFile") as mock_zf:
        mock_zf.return_value.infolist.return_value = [enc]
        p_enc = zi.plan_from_zip(zip_bytes=b"PK\x03\x04", course_code=COURSE_CODE, existing_lessons=[], banks=[])
    assert any("mật khẩu" in p.message for p in p_enc.problems)

    # Unsupported compression method
    bad_comp = zipfile.ZipInfo("course.yaml")
    bad_comp.compress_type = zipfile.ZIP_BZIP2
    with patch.object(zi.zipfile, "ZipFile") as mock_zf:
        mock_zf.return_value.infolist.return_value = [bad_comp]
        p_comp = zi.plan_from_zip(zip_bytes=b"PK\x03\x04", course_code=COURSE_CODE, existing_lessons=[], banks=[])
    assert any("kiểu nén" in p.message for p in p_comp.problems)

    # Case-insensitive duplicate entry
    dup_zip = _make_zip({"course.yaml": "code: NP1\n", "COURSE.YAML": "code: NP1\n"})
    p_dup = zi.plan_from_zip(zip_bytes=dup_zip, course_code=COURSE_CODE, existing_lessons=[], banks=[])
    assert any("trùng" in p.message for p in p_dup.problems)


def test_entry_count_limit_and_compressed_size_limit_and_decompressed_limit(monkeypatch):
    # >500 entries
    many = {f"f{i}.txt": "x" for i in range(501)}
    p_many = zi.plan_from_zip(zip_bytes=_make_zip(many), course_code=COURSE_CODE, existing_lessons=[], banks=[])
    assert any("500" in p.message for p in p_many.problems)

    # >10 MB compressed limit (lower threshold via monkeypatch for fast test)
    monkeypatch.setattr(zi, "MAX_ZIP_BYTES", 100)
    p_big = zi.plan_from_zip(zip_bytes=_make_zip(_valid_files()), course_code=COURSE_CODE, existing_lessons=[], banks=[])
    assert p_big.problems

    # Real decompressed byte count exceeds limit even when header is ignored
    monkeypatch.setattr(zi, "MAX_ZIP_BYTES", 10 * 1024 * 1024)
    monkeypatch.setattr(zi, "MAX_UNCOMPRESSED_BYTES", 100)
    p_bomb = zi.plan_from_zip(
        zip_bytes=_make_zip(_valid_files(body="A" * 500)),
        course_code=COURSE_CODE,
        existing_lessons=[],
        banks=[],
    )
    assert any("giải nén" in p.message for p in p_bomb.problems)


def test_temp_dir_removed_after_error_and_messages_clipped_and_capped():
    created: list[str] = []
    real_tmp = tempfile.TemporaryDirectory

    def spy_tmp(*a, **kw):
        obj = real_tmp(*a, **kw)
        created.append(obj.name)
        return obj

    with patch.object(zi.tempfile, "TemporaryDirectory", side_effect=spy_tmp):
        bad_files = {f"../bad{i}.md": "x" * 500 for i in range(65)}
        plan = zi.plan_from_zip(zip_bytes=_make_zip(bad_files), course_code=COURSE_CODE, existing_lessons=[], banks=[])
    assert created and all(not Path(p).exists() for p in created)
    assert len(plan.problems) <= 50
    assert all(len(p.message) <= 300 for p in plan.problems)


# ── Route tests: 403, dry-run zero writes, commit without hash, 409 drift ──


class _Resp:
    def __init__(self, data): self.data = data


class _RouteDb:
    def __init__(self, *, lessons=None, banks=None, courses=None):
        self.tables = {
            "courses": courses if courses is not None else [{"id": COURSE, "code": COURSE_CODE}],
            "course_lessons": lessons or [],
            "quiz_banks": banks or [],
        }

    def table(self, name):
        db = self

        class _Q:
            def __init__(self): self.eqs, self._range = [], None
            def select(self, *_a): return self
            def eq(self, f, v): self.eqs.append((f, v)); return self
            def order(self, *_a): return self
            def limit(self, *_a): return self
            def range(self, s, e): self._range = (s, e); return self
            def execute(self):
                rows = [r for r in db.tables[name] if all(r.get(f) == v for f, v in self.eqs)]
                if self._range is not None:
                    rows = rows[self._range[0]:self._range[1] + 1]
                return _Resp([dict(r) for r in rows])

        return _Q()


class _FakeResult:
    def __init__(self, data): self._data = data
    def mappings(self): return self
    def scalars(self): return self
    def first(self): return self._data[0] if self._data else None
    def all(self): return list(self._data)


class _FakeEngine:
    def __init__(self, state):
        self.state = state

    def begin(self):
        state = self.state

        class _Conn:
            async def execute(self, stmt, params=None):
                sql = str(stmt)
                p = params or {}
                if "FROM public.courses" in sql:
                    c = state["courses"].get(p["course_id"])
                    return _FakeResult([c] if c else [])
                if "FROM public.course_lessons" in sql:
                    return _FakeResult([dict(r) for r in state["lessons"]])
                if "FROM public.quiz_banks" in sql:
                    return _FakeResult([dict(r) for r in state["banks"]])
                if "INSERT INTO public.course_lessons" in sql:
                    state["inserts"].append(dict(p))
                    state["lessons"].append({
                        **p, "id": f"new-{len(state['inserts'])}",
                        "is_published": False, "is_preview": False, "updated_at": "now",
                    })
                    return _FakeResult([])
                if "UPDATE public.course_lessons" in sql:
                    state["updates"].append(dict(p))
                    for r in state["lessons"]:
                        if r["id"] == p["id"]:
                            r.update(p)
                    return _FakeResult([])
                if "INSERT INTO public.governance_audit" in sql:
                    state["audits"].append(dict(p))
                    return _FakeResult([])
                raise AssertionError(f"unexpected SQL: {sql}")

        class _Ctx:
            async def __aenter__(_s):
                _s.snap = copy.deepcopy(state["lessons"])
                _s.audits = len(state["audits"])
                _s.ins = len(state["inserts"])
                _s.upd = len(state["updates"])
                return _Conn()

            async def __aexit__(_s, exc_type, _exc, _tb):
                if exc_type is not None:
                    state["lessons"] = _s.snap
                    del state["audits"][_s.audits:]
                    del state["inserts"][_s.ins:]
                    del state["updates"][_s.upd:]
                return False

        return _Ctx()


def test_import_route_requires_admin():
    client = TestClient(main.app)
    with patch.object(mod, "require_admin", AsyncMock(side_effect=HTTPException(403, "no"))):
        res = client.post(
            f"/admin/courses/{COURSE}/lessons/import",
            files={"file": ("course.zip", _make_zip(_valid_files()), "application/zip")},
        )
    assert res.status_code == 403


def test_import_dry_run_and_commit_and_409_plan_drift():
    banks = [{"id": BANK_ID, "code": "NP-01", "skill_area": "grammar", "is_published": True}]
    existing = [{
        "id": "old-1", "course_id": COURSE, "stage_no": 1, "stage_title": "Nền tảng & Cơ bản",
        "lesson_no": 1, "lesson_code": "B01", "title": "Tên cũ", "summary": None,
        "body_md": "Cũ\n", "video_source": None, "video_ref": None, "video_seconds": None,
        "practice_bank_id": BANK_ID, "is_published": True, "is_preview": False, "updated_at": "t1",
    }]
    zip_bytes = _make_zip(_valid_files(title="Listening & Reading"))
    db = _RouteDb(lessons=existing, banks=banks)
    state = {
        "courses": {COURSE: {"id": COURSE, "code": COURSE_CODE}},
        "lessons": copy.deepcopy(existing),
        "banks": copy.deepcopy(banks),
        "inserts": [], "updates": [], "audits": [],
    }
    client = TestClient(main.app)

    with patch.object(mod, "require_admin", AsyncMock(return_value=ADMIN)), \
         patch.object(mod, "supabase_admin", db), \
         patch.object(admin_pkg, "_db_engine", _FakeEngine(state)):
        # 1) Dry-run without plan_hash -> ZERO writes, returns published_updates & plan_hash
        r1 = client.post(
            f"/admin/courses/{COURSE}/lessons/import",
            files={"file": ("course.zip", zip_bytes, "application/zip")},
        )
        assert r1.status_code == 200, r1.text
        d1 = r1.json()
        assert d1["committed"] is False
        assert d1["update_count"] == 1 and d1["insert_count"] == 0
        assert [u["lesson_code"] for u in d1["published_updates"]] == ["B01"]
        assert d1["plan_hash"]
        assert state["updates"] == [] and state["audits"] == []

        # 2) Drift between dry-run and commit -> 409, zero writes
        state["lessons"][0]["updated_at"] = "t2"
        r_conflict = client.post(
            f"/admin/courses/{COURSE}/lessons/import",
            files={"file": ("course.zip", zip_bytes, "application/zip")},
            data={"plan_hash": d1["plan_hash"]},
        )
        assert r_conflict.status_code == 409
        assert r_conflict.json()["detail"]["message"] == "Bài học vừa đổi ở nơi khác. Kiểm lại trước khi ghi."
        assert state["updates"] == [] and state["audits"] == []

        # 3) Fresh dry-run + commit with matching plan_hash -> updates content, keeps flags, writes 1 audit without body_md
        db.tables["course_lessons"][0]["updated_at"] = "t2"
        r2 = client.post(
            f"/admin/courses/{COURSE}/lessons/import",
            files={"file": ("course.zip", zip_bytes, "application/zip")},
        )
        r_ok = client.post(
            f"/admin/courses/{COURSE}/lessons/import",
            files={"file": ("course.zip", zip_bytes, "application/zip")},
            data={"plan_hash": r2.json()["plan_hash"]},
        )
        assert r_ok.status_code == 200, r_ok.text
        assert r_ok.json()["committed"] is True and r_ok.json()["audit_logged"] is True
        assert state["lessons"][0]["is_published"] is True
        assert state["lessons"][0]["title"] == "Listening & Reading"
        assert len(state["audits"]) == 1
        assert "Nội dung giả" not in state["audits"][0]["detail"]


# ── 1450 verifier r2: hash normalization, pre-parse 409, mkdir error, empty hash, UniqueViolation ──


def test_compute_plan_hash_normalizes_timestamps_and_uuid_case():
    z = _make_zip(_valid_files())
    banks_lower = [{"id": BANK_ID.lower(), "code": "NP-01", "skill_area": "grammar", "is_published": True}]
    banks_upper = [{"id": BANK_ID.upper(), "code": "NP-01", "skill_area": "grammar", "is_published": True}]
    base_lesson = {
        "id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        "lesson_code": "B01", "lesson_no": 1, "stage_no": 1, "stage_title": "S",
        "title": "T", "summary": None, "body_md": "B\n", "video_source": None,
        "video_ref": None, "video_seconds": None, "practice_bank_id": BANK_ID,
        "is_published": True, "is_preview": False,
    }
    variants = [
        (datetime(2026, 12, 31, 10, 0, 0, 123000, tzinfo=timezone.utc), BANK_ID.lower(), banks_lower),
        ("2026-12-31T10:00:00.123000+00:00", BANK_ID.upper(), banks_upper),
        ("2026-12-31T10:00:00.123Z", BANK_ID.lower(), banks_lower),
        ("2026-12-31T17:00:00.123+07:00", BANK_ID.upper(), banks_upper),
    ]
    hashes = {
        zi.compute_plan_hash(
            zip_bytes=z,
            course_id=COURSE.upper() if i % 2 else COURSE.lower(),
            existing_lessons=[{**base_lesson, "id": base_lesson["id"].upper() if i % 2 else base_lesson["id"],
                               "practice_bank_id": pid, "updated_at": ts}],
            banks=banks,
        )
        for i, (ts, pid, banks) in enumerate(variants)
    }
    assert len(hashes) == 1


def test_file_and_directory_name_collision_becomes_problem_and_cleans_tmp():
    created: list[str] = []
    real_tmp = tempfile.TemporaryDirectory

    def spy_tmp(*a, **kw):
        obj = real_tmp(*a, **kw)
        created.append(obj.name)
        return obj

    z = _make_zip({"course.yaml": "code: NP1\n", "S01-a": "oops", "S01-a/stage.yaml": "stage_no: 1\ntitle: X\n"})
    with patch.object(zi.tempfile, "TemporaryDirectory", side_effect=spy_tmp):
        plan = zi.plan_from_zip(zip_bytes=z, course_code=COURSE_CODE, existing_lessons=[], banks=[])
    assert plan.problems
    assert any("S01-a" in p.path for p in plan.problems)
    assert created and all(not Path(p).exists() for p in created)


def test_commit_checks_plan_hash_before_parse_so_lesson_no_race_returns_409_not_422():
    files = _valid_files()
    files["S01-nen-tang/B02.md"] = "---\nlesson_code: B02\nlesson_no: 2\ntitle: Hai\n---\nBody 2\n"
    zip_bytes = _make_zip(files)
    banks = [{"id": BANK_ID, "code": "NP-01", "skill_area": "grammar", "is_published": True}]
    db = _RouteDb(lessons=[], banks=banks)
    state = {
        "courses": {COURSE: {"id": COURSE, "code": COURSE_CODE}},
        "lessons": [],
        "banks": copy.deepcopy(banks),
        "inserts": [], "updates": [], "audits": [],
    }
    client = TestClient(main.app)
    with patch.object(mod, "require_admin", AsyncMock(return_value=ADMIN)), \
         patch.object(mod, "supabase_admin", db), \
         patch.object(admin_pkg, "_db_engine", _FakeEngine(state)):
        r1 = client.post(
            f"/admin/courses/{COURSE}/lessons/import",
            files={"file": ("course.zip", zip_bytes, "application/zip")},
        )
        assert r1.status_code == 200 and r1.json()["insert_count"] == 2
        # B99 sneaks in with lesson_no=2 before commit
        state["lessons"].append({
            "id": "sneak-1", "course_id": COURSE, "stage_no": 1, "stage_title": "S",
            "lesson_no": 2, "lesson_code": "B99", "title": "Chen", "summary": None,
            "body_md": "X\n", "video_source": None, "video_ref": None, "video_seconds": None,
            "practice_bank_id": None, "is_published": False, "is_preview": False, "updated_at": "t99",
        })
        r2 = client.post(
            f"/admin/courses/{COURSE}/lessons/import",
            files={"file": ("course.zip", zip_bytes, "application/zip")},
            data={"plan_hash": r1.json()["plan_hash"]},
        )
    assert r2.status_code == 409
    assert r2.json()["detail"]["message"] == "Bài học vừa đổi ở nơi khác. Kiểm lại trước khi ghi."
    assert state["inserts"] == [] and state["audits"] == []


@pytest.mark.parametrize("blank_hash", ["", "   "])
def test_blank_plan_hash_runs_dry_run_with_zero_writes(blank_hash):
    zip_bytes = _make_zip(_valid_files())
    banks = [{"id": BANK_ID, "code": "NP-01", "skill_area": "grammar", "is_published": True}]
    db = _RouteDb(lessons=[], banks=banks)
    client = TestClient(main.app)
    with patch.object(mod, "require_admin", AsyncMock(return_value=ADMIN)), \
         patch.object(mod, "supabase_admin", db):
        res = client.post(
            f"/admin/courses/{COURSE}/lessons/import",
            files={"file": ("course.zip", zip_bytes, "application/zip")},
            data={"plan_hash": blank_hash},
        )
    assert res.status_code == 200
    assert res.json()["committed"] is False
    assert res.json()["audit_logged"] is False


@pytest.mark.parametrize("old,new,column", [
    ("lesson_no: 1", "lesson_no: 3000000000", "lesson_no"),
    ('title: "Listening & Reading"', 'title: "a\\0b"', "title"),
    ('title: "Listening & Reading"', 'title: "a\\ud800b"', "title"),
    ("Nội dung giả.", "Nội dung\x00giả.", "body_md"),
])
def test_values_postgres_would_refuse_are_problems_in_the_check(old, new, column):
    """The parser accepts them; without this the check says OK and the write is a 500."""
    files = _valid_files()
    name = "S01-nen-tang/B01.md"
    assert old in files[name]
    files[name] = files[name].replace(old, new)
    banks = [{"id": BANK_ID, "code": "NP-01", "skill_area": "grammar", "is_published": True}]
    plan = zi.plan_from_zip(zip_bytes=_make_zip(files), course_code=COURSE_CODE, existing_lessons=[], banks=banks)
    assert [(p.path, p.message.split(":")[0]) for p in plan.problems] == [(name, column)]
    assert plan.items == []  # the title is echoed in the response, which must stay encodable


def test_wrong_archive_never_shows_the_server_temp_path():
    plan = zi.plan_from_zip(zip_bytes=_make_zip({"bai.docx": "x"}), course_code=COURSE_CODE, existing_lessons=[], banks=[])
    assert {p.path for p in plan.problems} == {"course.yaml", "archive.zip"}

    clash = zi.plan_from_zip(
        zip_bytes=_make_zip({"course.yaml": f"code: {COURSE_CODE}\n", "S01-a": "x", "S01-a/B01.md": "y"}),
        course_code=COURSE_CODE, existing_lessons=[], banks=[],
    )
    assert clash.problems
    for problem in [*plan.problems, *clash.problems]:
        assert "aver_lesson_zip_" not in f"{problem.path} {problem.message}"


def test_unknown_zip_version_becomes_a_problem():
    raw = bytearray(_make_zip(_valid_files()))
    raw[raw.index(b"PK\x01\x02") + 6] = 99  # "version needed to extract" 9.9
    plan = zi.plan_from_zip(zip_bytes=bytes(raw), course_code=COURSE_CODE, existing_lessons=[], banks=[])
    assert [p.path for p in plan.problems] == ["archive.zip"]


def _lesson_row(**kw):
    return {
        "id": "55555555-0000-0000-0000-000000000005", "course_id": COURSE, "stage_no": 1, "stage_title": "S",
        "lesson_no": 1, "lesson_code": "B01", "title": "Cũ", "summary": None, "body_md": "Cũ", "video_source": None,
        "video_ref": None, "video_seconds": None, "practice_bank_id": None, "is_published": False,
        "is_preview": False, "updated_at": "2026-12-31T00:00:00+00:00", **kw,
    }


@pytest.mark.parametrize("lesson,bank", [
    ({"is_published": True}, {}),
    ({"is_published": True, "is_preview": True}, {}),
    ({"body_md": "Khác"}, {}),
    ({}, {"is_published": False}),
    ({}, {"id": "44444444-0000-0000-0000-00000000000f"}),
])
def test_plan_hash_changes_with_flags_content_and_banks(lesson, bank):
    base_bank = {"id": BANK_ID, "code": "NP-01", "skill_area": "grammar", "is_published": True}

    def digest(row, bank_row):
        return zi.compute_plan_hash(zip_bytes=b"z", course_id=COURSE, existing_lessons=[row], banks=[bank_row])

    assert digest(_lesson_row(**lesson), {**base_bank, **bank}) != digest(_lesson_row(), base_bank)


@pytest.mark.parametrize("published", [True, False])
def test_only_published_lessons_need_the_acknowledgement(published):
    banks = [{"id": BANK_ID, "code": "NP-01", "skill_area": "grammar", "is_published": True}]
    with patch.object(mod, "supabase_admin", _RouteDb(lessons=[_lesson_row(is_published=published)], banks=banks)):
        out = mod._dry_run_import(COURSE, _make_zip(_valid_files()))
    assert out.update_count == 1
    assert [u.lesson_code for u in out.published_updates] == (["B01"] if published else [])


def test_commit_unique_violation_returns_409_not_500():
    zip_bytes = _make_zip(_valid_files())
    banks = [{"id": BANK_ID, "code": "NP-01", "skill_area": "grammar", "is_published": True}]
    db = _RouteDb(lessons=[], banks=banks)
    state = {
        "courses": {COURSE: {"id": COURSE, "code": COURSE_CODE}},
        "lessons": [],
        "banks": copy.deepcopy(banks),
        "inserts": [], "updates": [], "audits": [],
    }
    plan_hash = zi.compute_plan_hash(zip_bytes=zip_bytes, course_id=COURSE, existing_lessons=[], banks=banks)

    class _ConflictEngine(_FakeEngine):
        def begin(self):
            class _Ctx:
                async def __aenter__(_s):
                    class _Conn:
                        async def execute(self, stmt, params=None):
                            sql = str(stmt)
                            p = params or {}
                            if "FROM public.courses" in sql:
                                return _FakeResult([state["courses"][p["course_id"]]])
                            if "FROM public.course_lessons" in sql:
                                return _FakeResult([])
                            if "FROM public.quiz_banks" in sql:
                                return _FakeResult([dict(r) for r in state["banks"]])
                            if "INSERT INTO public.course_lessons" in sql:
                                raise RuntimeError('duplicate key value violates unique constraint "course_lessons_no_key"')
                            raise AssertionError(sql)
                    return _Conn()
                async def __aexit__(_s, *_a): return False
            return _Ctx()

    client = TestClient(main.app)
    with patch.object(mod, "require_admin", AsyncMock(return_value=ADMIN)), \
         patch.object(mod, "supabase_admin", db), \
         patch.object(admin_pkg, "_db_engine", _ConflictEngine(state)):
        res = client.post(
            f"/admin/courses/{COURSE}/lessons/import",
            files={"file": ("course.zip", zip_bytes, "application/zip")},
            data={"plan_hash": plan_hash},
        )
    assert res.status_code == 409
    assert res.json()["detail"]["code"] == "lesson_conflict"
