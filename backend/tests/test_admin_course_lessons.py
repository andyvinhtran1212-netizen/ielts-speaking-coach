"""routers/admin_course_lessons — COURSELESSON-0064 FR-048 (T28).

Pins (no database): admin-only; the list hides body_md and video_ref; PATCH takes
only the two flags; the flag rules of `plan_flags`. The transactional half (flag
update and governance_audit row commit or fail together) runs on a real
PostgreSQL in test_admin_course_lessons_postgres.py.
"""

from __future__ import annotations

from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from routers import admin_course_lessons as mod

COURSE = "11111111-0000-0000-0000-000000000001"
LESSON = "22222222-0000-0000-0000-000000000002"
ADMIN = {"id": "33333333-0000-0000-0000-000000000003"}


class _Resp:
    def __init__(self, data): self.data = data


class FakeDb:
    def __init__(self, lessons=None, courses=None, quiz_banks=None, fail_tables=None):
        self.tables = {
            "courses": courses if courses is not None else [{"id": COURSE}],
            "course_lessons": lessons or [],
            "quiz_banks": quiz_banks if quiz_banks is not None else [],
        }
        self.fail_tables = set(fail_tables or ())
        self.selects: list[str] = []

    def table(self, name): return _Q(self, name)


class _Q:
    def __init__(self, db, name):
        self.db, self.name, self.eqs, self.ins, self.orders = db, name, [], [], []
        self._range: tuple[int, int] | None = None

    def select(self, cols="*"): self.db.selects.append(cols); return self
    def eq(self, f, v): self.eqs.append((f, v)); return self
    def in_(self, f, vs): self.ins.append((f, {str(x) for x in vs})); return self
    def limit(self, *_): return self
    def order(self, f): self.orders.append(f); return self
    def range(self, start, end): self._range = (start, end); return self

    def execute(self):
        if self.name in self.db.fail_tables:
            raise RuntimeError(f"boom {self.name}")
        rows = self.db.tables[self.name]
        match = [
            r for r in rows
            if all(r.get(f) == v for f, v in self.eqs)
            and all(str(r.get(f)) in vs for f, vs in self.ins)
        ]
        for f in reversed(self.orders):
            match.sort(key=lambda r: r[f])
        if self._range is not None:
            start, end = self._range
            match = match[start:end + 1]
        return _Resp([dict(r) for r in match])


def lesson(**kw):
    base = {"id": LESSON, "course_id": COURSE, "stage_no": 1, "stage_title": "S", "lesson_no": 1, "lesson_code": "B01",
            "title": "T", "summary": None, "video_source": "private_host", "video_seconds": 60,
            "practice_bank_id": None, "is_published": False, "is_preview": False, "updated_at": "x",
            "body_md": "SECRET BODY", "video_ref": "private/path.mp4"}
    return {**base, **kw}


def patched(db, admin=ADMIN):
    return patch.object(mod, "supabase_admin", db), patch.object(mod, "require_admin", AsyncMock(return_value=admin))


# ── guard ────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_both_routes_stop_at_the_admin_guard_before_touching_data():
    db = FakeDb(lessons=[lesson()])
    deny = AsyncMock(side_effect=HTTPException(403, "no"))
    with patch.object(mod, "supabase_admin", db), patch.object(mod, "require_admin", deny):
        with pytest.raises(HTTPException) as e1:
            await mod.list_course_lessons(COURSE, None)
        with pytest.raises(HTTPException) as e2:
            await mod.patch_course_lesson(LESSON, mod.LessonFlagsPatch(is_published=True), None)
    assert (e1.value.status_code, e2.value.status_code) == (403, 403)
    assert db.selects == []


# ── list ─────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_list_returns_every_lesson_in_order_without_body_or_video_ref():
    db = FakeDb(lessons=[lesson(id="b", lesson_no=2, lesson_code="B02", is_published=True), lesson()])
    a, b = patched(db)
    with a, b:
        out = await mod.list_course_lessons(COURSE, "Bearer x")
    assert [r["lesson_code"] for r in out["lessons"]] == ["B01", "B02"]
    assert [r["is_published"] for r in out["lessons"]] == [False, True], "unpublished lessons are listed too"
    assert "body_md" not in mod.LIST_COLUMNS and "video_ref" not in mod.LIST_COLUMNS
    assert any("course_lessons" in str(s) or "stage_no" in s for s in db.selects)


@pytest.mark.asyncio
async def test_list_of_an_unknown_course_is_404():
    db = FakeDb(courses=[])
    a, b = patched(db)
    with a, b, pytest.raises(HTTPException) as exc:
        await mod.list_course_lessons(COURSE, "Bearer x")
    assert exc.value.status_code == 404


# ── patch: body and flag rules ───────────────────────────────────────────


def test_patch_body_takes_only_the_two_flags():
    with pytest.raises(ValidationError):
        mod.LessonFlagsPatch(title="đổi tên")
    with pytest.raises(ValidationError):
        mod.LessonFlagsPatch(is_published=True, lesson_no=9)
    assert set(mod.LessonFlagsPatch.model_fields) == {"is_published", "is_preview"}


@pytest.mark.asyncio
@pytest.mark.parametrize("body", [{}, {"is_published": None}])
async def test_empty_or_null_patch_is_400_before_any_database_work(body):
    with patch.object(mod, "require_admin", AsyncMock(return_value=ADMIN)), \
         patch.object(mod, "_patch_flags", AsyncMock()) as work, pytest.raises(HTTPException) as exc:
        await mod.patch_course_lesson(LESSON, mod.LessonFlagsPatch(**body), "Bearer x")
    assert exc.value.status_code == 400 and work.await_count == 0


@pytest.mark.asyncio
async def test_patch_without_the_sql_engine_is_a_500_never_a_non_atomic_write():
    from routers import admin as admin_pkg
    with patch.object(admin_pkg, "_db_engine", None), pytest.raises(HTTPException) as exc:
        await mod._patch_flags(ADMIN, LESSON, {"is_published": True})
    assert exc.value.status_code == 500


@pytest.mark.asyncio
async def test_a_malformed_lesson_id_is_404_without_touching_the_database():
    from routers import admin as admin_pkg
    with patch.object(admin_pkg, "_db_engine", None), pytest.raises(HTTPException) as exc:
        await mod._patch_flags(ADMIN, "not-a-uuid", {"is_published": True})
    assert exc.value.status_code == 404


OFF = {"is_published": False, "is_preview": False}
LIVE = {"is_published": True, "is_preview": False}
PREVIEW = {"is_published": True, "is_preview": True}


@pytest.mark.parametrize("old,updates,expected", [
    (OFF, {"is_published": True}, LIVE),
    (LIVE, {"is_preview": True}, PREVIEW),
    (PREVIEW, {"is_published": False}, OFF),          # unpublishing turns preview off
    (PREVIEW, {"is_preview": False}, LIVE),
    (OFF, {"is_published": True, "is_preview": True}, PREVIEW),
    (LIVE, {"is_published": True}, LIVE),             # no-op stays a no-op
])
def test_plan_flags_results(old, updates, expected):
    assert mod.plan_flags(old, updates) == expected


@pytest.mark.parametrize("old,updates", [
    (OFF, {"is_preview": True}),                       # preview needs a published lesson
    (LIVE, {"is_published": False, "is_preview": True}),   # the body contradicts itself
])
def test_plan_flags_conflicts_are_409_preview_requires_published(old, updates):
    with pytest.raises(HTTPException) as exc:
        mod.plan_flags(old, updates)
    assert exc.value.status_code == 409 and exc.value.detail["code"] == "preview_requires_published"


# ── H60 ──────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_list_with_a_malformed_course_id_is_404_without_touching_the_database():
    db = FakeDb()
    a, b = patched(db)
    with a, b, pytest.raises(HTTPException) as exc:
        await mod.list_course_lessons("not-a-uuid", "Bearer x")
    assert exc.value.status_code == 404 and db.selects == []


# ── 1448: admin guard on all new routes ──────────────────────────────────


@pytest.mark.asyncio
async def test_all_new_routes_stop_at_the_admin_guard_before_touching_data():
    db = FakeDb(lessons=[lesson()])
    deny = AsyncMock(side_effect=HTTPException(403, "no"))
    bulk_body = mod.BulkPublishRequest(
        is_published=True,
        items=[mod.BulkPublishItem(lesson_id=LESSON, expected_is_published=False, expected_is_preview=False)],
    )
    with patch.object(mod, "supabase_admin", db), patch.object(mod, "require_admin", deny):
        with pytest.raises(HTTPException) as e1:
            await mod.get_course_lesson_detail(LESSON, None)
        with pytest.raises(HTTPException) as e2:
            await mod.get_course_sell_check(COURSE, None)
        with pytest.raises(HTTPException) as e3:
            await mod.bulk_publish_course_lessons(COURSE, bulk_body, None)
    assert (e1.value.status_code, e2.value.status_code, e3.value.status_code) == (403, 403, 403)
    assert db.selects == []


# ── 1448: GET /admin/course-lessons/{id} ─────────────────────────────────


@pytest.mark.asyncio
async def test_detail_returns_draft_youtube_and_bank_title_and_code():
    bank_id = "44444444-0000-0000-0000-000000000004"
    db = FakeDb(
        lessons=[lesson(
            is_published=False,
            body_md="# Bài nháp",
            video_source="youtube",
            video_ref="dQw4w9WgXcQ",
            practice_bank_id=bank_id,
        )],
        quiz_banks=[{
            "id": bank_id,
            "code": "NP-01",
            "title": "Luyện thì hiện tại",
            "skill_area": "grammar",
            "is_published": True,
        }],
    )
    a, b = patched(db)
    with a, b:
        out = await mod.get_course_lesson_detail(LESSON, "Bearer x")
    assert out.body_md == "# Bài nháp"
    assert out.is_published is False
    assert out.video is not None and out.video.available is True
    assert out.video.source == "youtube" and out.video.ref == "dQw4w9WgXcQ"
    assert out.practice is not None
    assert out.practice.bank_id == bank_id
    assert out.practice.code == "NP-01"
    assert out.practice.title == "Luyện thì hiện tại"
    assert out.practice.openable is True


@pytest.mark.asyncio
async def test_detail_hides_private_host_video_ref_and_handles_null_bank_title():
    bank_id = "44444444-0000-0000-0000-000000000005"
    db = FakeDb(
        lessons=[lesson(
            video_source="private_host",
            video_ref="secret/internal/video.mp4",
            practice_bank_id=bank_id,
        )],
        quiz_banks=[{
            "id": bank_id,
            "code": "C-01",
            "title": None,
            "skill_area": "course",
            "is_published": True,
        }],
    )
    a, b = patched(db)
    with a, b:
        out = await mod.get_course_lesson_detail(LESSON, "Bearer x")
    assert out.video is not None
    assert out.video.available is False and out.video.ref is None
    assert "secret/internal/video.mp4" not in out.model_dump_json()
    assert out.practice is not None
    assert out.practice.code == "C-01" and out.practice.title is None and out.practice.openable is False


@pytest.mark.asyncio
@pytest.mark.parametrize("bad_id", ["not-a-uuid", "99999999-0000-0000-0000-000000000099"])
async def test_detail_unknown_or_malformed_id_is_404(bad_id):
    db = FakeDb(lessons=[lesson()])
    a, b = patched(db)
    with a, b, pytest.raises(HTTPException) as exc:
        await mod.get_course_lesson_detail(bad_id, "Bearer x")
    assert exc.value.status_code == 404


@pytest.mark.asyncio
@pytest.mark.parametrize("fail_table", ["course_lessons", "quiz_banks"])
async def test_detail_db_failure_returns_503(fail_table):
    bank_id = "44444444-0000-0000-0000-000000000006"
    db = FakeDb(lessons=[lesson(practice_bank_id=bank_id)], fail_tables={fail_table})
    a, b = patched(db)
    with a, b, pytest.raises(HTTPException) as exc:
        await mod.get_course_lesson_detail(LESSON, "Bearer x")
    assert exc.value.status_code == 503


# ── 1448: GET /admin/courses/{course_id}/sell-check ──────────────────────


@pytest.mark.asyncio
async def test_sell_check_blocks_when_no_published_lesson():
    db = FakeDb(lessons=[lesson(is_published=False)])
    a, b = patched(db)
    with a, b:
        out = await mod.get_course_sell_check(COURSE, "Bearer x")
    assert out.can_sell is False
    assert [i.code for i in out.blockers] == ["no_published_lessons"]
    assert "has_draft_lessons" in [i.code for i in out.warnings]


@pytest.mark.asyncio
async def test_sell_check_accepts_practice_only_lesson_and_flags_all_warnings():
    open_bank = "55555555-0000-0000-0000-000000000001"
    course_bank = "55555555-0000-0000-0000-000000000002"
    draft_bank = "55555555-0000-0000-0000-000000000003"
    db = FakeDb(
        lessons=[
            # Valid practice-only lesson -> must NOT be reported as empty_content
            lesson(id="l1", lesson_no=1, lesson_code="B01", is_published=True, is_preview=False,
                   stage_no=1, stage_title="Chương Một", body_md="", video_source=None, video_ref=None,
                   practice_bank_id=open_bank),
            # Empty content + conflicting stage title
            lesson(id="l2", lesson_no=2, lesson_code="B02", is_published=True, is_preview=False,
                   stage_no=1, stage_title="Chương 1", body_md="   ", video_source=None, video_ref=None,
                   practice_bank_id=None),
            # private_host video + course-type bank
            lesson(id="l3", lesson_no=3, lesson_code="B03", is_published=True, is_preview=False,
                   stage_no=2, stage_title="Chương 2", body_md="Có chữ", video_source="private_host",
                   video_ref="priv/x.mp4", practice_bank_id=course_bank),
            # unpublished bank
            lesson(id="l4", lesson_no=4, lesson_code="B04", is_published=True, is_preview=False,
                   stage_no=2, stage_title="Chương 2", body_md="Có chữ", video_source="youtube",
                   video_ref="abc", practice_bank_id=draft_bank),
            # remaining draft lesson
            lesson(id="l5", lesson_no=5, lesson_code="B05", is_published=False, is_preview=False,
                   stage_no=2, stage_title="Chương 2", body_md="Nháp", video_source=None, video_ref=None),
        ],
        quiz_banks=[
            {"id": open_bank, "code": "OK1", "title": "Mở", "skill_area": "grammar", "is_published": True},
            {"id": course_bank, "code": "CS1", "title": "Khoá", "skill_area": "course", "is_published": True},
            {"id": draft_bank, "code": "DR1", "title": "Nháp", "skill_area": "grammar", "is_published": False},
        ],
    )
    a, b = patched(db)
    with a, b:
        out = await mod.get_course_sell_check(COURSE, "Bearer x")
    assert out.can_sell is True
    assert out.blockers == []
    by_code = {(w.code, w.lesson_code) for w in out.warnings}
    assert ("empty_content", "B01") not in by_code
    assert ("empty_content", "B02") in by_code
    assert ("private_host_video", "B03") in by_code
    assert ("practice_bank_not_openable", "B03") in by_code
    assert ("practice_bank_not_openable", "B04") in by_code
    assert any(w.code == "stage_title_mismatch" for w in out.warnings)
    assert any(w.code == "no_preview_lesson" for w in out.warnings)
    assert ("has_draft_lessons", "B05") in by_code


@pytest.mark.asyncio
@pytest.mark.parametrize("fail_table", ["courses", "course_lessons", "quiz_banks"])
async def test_sell_check_db_failure_is_503_never_partial(fail_table):
    bank_id = "55555555-0000-0000-0000-000000000009"
    db = FakeDb(lessons=[lesson(is_published=True, practice_bank_id=bank_id)], fail_tables={fail_table})
    a, b = patched(db)
    with a, b, pytest.raises(HTTPException) as exc:
        await mod.get_course_sell_check(COURSE, "Bearer x")
    assert exc.value.status_code == 503


@pytest.mark.asyncio
async def test_sell_check_unknown_or_malformed_course_is_404():
    db = FakeDb(courses=[])
    a, b = patched(db)
    with a, b, pytest.raises(HTTPException) as exc:
        await mod.get_course_sell_check(COURSE, "Bearer x")
    assert exc.value.status_code == 404
    with a, b, pytest.raises(HTTPException) as exc2:
        await mod.get_course_sell_check("not-a-uuid", "Bearer x")
    assert exc2.value.status_code == 404


# ── 1448: POST /admin/courses/{course_id}/lessons/publish (unit) ─────────


class _FakeResult:
    def __init__(self, value):
        self._value = value

    def scalar_one_or_none(self):
        return self._value

    def scalar_one(self):
        return self._value

    def scalars(self):
        return self

    def all(self):
        return list(self._value) if isinstance(self._value, list) else ([self._value] if self._value is not None else [])


class _FakeConn:
    def __init__(self, state):
        self.state = state

    async def execute(self, stmt, params=None):
        sql = str(stmt)
        p = params or {}
        self.state["statement_count"] = self.state.get("statement_count", 0) + 1
        if "FROM public.courses" in sql:
            return _FakeResult(p["course_id"] if p["course_id"] in self.state["courses"] else None)
        if "ANY(CAST(:ids AS uuid[]))" in sql and "FOR UPDATE" in sql:
            ids = [str(x).lower() for x in p["ids"]]
            self.state["lock_order"].extend(ids)
            rows = [dict(self.state["lessons"][i]) for i in ids if i in self.state["lessons"]]
            return _FakeResult(rows)
        if "FOR UPDATE" in sql:
            row = self.state["lessons"].get(str(p["id"]).lower())
            self.state["lock_order"].append(str(p["id"]).lower())
            return _FakeResult(dict(row) if row is not None else None)
        if "UPDATE public.course_lessons" in sql and "ANY(CAST(:ids AS uuid[]))" in sql:
            ids = [str(x).lower() for x in p["ids"]]
            for i in ids:
                row = self.state["lessons"][i]
                row["is_published"] = p["is_published"]
                row["is_preview"] = False
                self.state["updates"].append(i)
            return _FakeResult(None)
        if "UPDATE public.course_lessons" in sql:
            row = self.state["lessons"][str(p["id"]).lower()]
            row["is_published"] = p["is_published"]
            row["is_preview"] = p["is_preview"]
            self.state["updates"].append(str(p["id"]).lower())
            return _FakeResult(None)
        if "INSERT INTO public.governance_audit" in sql and "jsonb_array_elements_text" in sql:
            import json as _json
            for d in _json.loads(p["details_json"]):
                self.state["audits"].append({"admin_id": p["admin_id"], "detail": d})
            return _FakeResult(None)
        if "INSERT INTO public.governance_audit" in sql:
            self.state["audits"].append(dict(p))
            return _FakeResult(None)
        if "FROM public.course_lessons" in sql and "ANY(CAST(:ids AS uuid[]))" in sql:
            ids = [str(x).lower() for x in p["ids"]]
            return _FakeResult([dict(self.state["lessons"][i]) for i in ids])
        if "FROM public.course_lessons" in sql:
            return _FakeResult(dict(self.state["lessons"][str(p["id"]).lower()]))
        raise AssertionError(f"unexpected SQL: {sql}")


class _FakeEngine:
    def __init__(self, state):
        self.state = state

    def begin(self):
        import copy

        class _Ctx:
            async def __aenter__(_s):
                _s.snapshot = copy.deepcopy(self.state["lessons"])
                _s.audit_len = len(self.state["audits"])
                return _FakeConn(self.state)

            async def __aexit__(_s, exc_type, _exc, _tb):
                if exc_type is not None:
                    self.state["lessons"] = _s.snapshot
                    del self.state["audits"][_s.audit_len:]
                return False

        return _Ctx()


def test_bulk_publish_request_rejects_empty_and_over_200():
    with pytest.raises(ValidationError):
        mod.BulkPublishRequest(is_published=True, items=[])
    too_many = [
        mod.BulkPublishItem(
            lesson_id=f"22222222-0000-0000-0000-{i:012d}",
            expected_is_published=False,
            expected_is_preview=False,
        )
        for i in range(201)
    ]
    with pytest.raises(ValidationError):
        mod.BulkPublishRequest(is_published=True, items=too_many)


@pytest.mark.asyncio
async def test_bulk_publish_rejects_duplicate_ids_with_422():
    from routers import admin as admin_pkg
    body = mod.BulkPublishRequest(
        is_published=True,
        items=[
            mod.BulkPublishItem(lesson_id=LESSON, expected_is_published=False, expected_is_preview=False),
            mod.BulkPublishItem(lesson_id=LESSON.upper(), expected_is_published=False, expected_is_preview=False),
        ],
    )
    with patch.object(mod, "require_admin", AsyncMock(return_value=ADMIN)), \
         patch.object(admin_pkg, "_db_engine", None), \
         pytest.raises(HTTPException) as exc:
        await mod.bulk_publish_course_lessons(COURSE, body, "Bearer x")
    assert exc.value.status_code == 422
    assert exc.value.detail["code"] == "duplicate_lesson_ids"


@pytest.mark.asyncio
async def test_bulk_publish_unpublish_turns_preview_off_and_skips_unchanged_audit():
    from routers import admin as admin_pkg
    l1 = "22222222-0000-0000-0000-000000000001"
    l2 = "22222222-0000-0000-0000-000000000002"
    state = {
        "courses": {COURSE},
        "lessons": {
            l2: lesson(id=l2, lesson_no=2, lesson_code="B02", is_published=True, is_preview=True),
            l1: lesson(id=l1, lesson_no=1, lesson_code="B01", is_published=False, is_preview=False),
        },
        "lock_order": [],
        "updates": [],
        "audits": [],
    }
    body = mod.BulkPublishRequest(
        is_published=False,
        items=[
            mod.BulkPublishItem(lesson_id=l2, expected_is_published=True, expected_is_preview=True),
            mod.BulkPublishItem(lesson_id=l1, expected_is_published=False, expected_is_preview=False),
        ],
    )
    with patch.object(mod, "require_admin", AsyncMock(return_value=ADMIN)), \
         patch.object(admin_pkg, "_db_engine", _FakeEngine(state)):
        out = await mod.bulk_publish_course_lessons(COURSE, body, "Bearer x")
    assert state["lock_order"] == [l1, l2], "must lock rows in ascending id order"
    assert out.changed_count == 1 and out.unchanged_count == 1
    assert state["lessons"][l2]["is_published"] is False
    assert state["lessons"][l2]["is_preview"] is False
    assert state["updates"] == [l2]
    assert len(state["audits"]) == 1
    assert state["audits"][0]["admin_id"] == ADMIN["id"]


@pytest.mark.asyncio
async def test_bulk_publish_409_priority_not_in_course_over_changed():
    from routers import admin as admin_pkg
    other_course = "99999999-0000-0000-0000-000000000001"
    l1 = "22222222-0000-0000-0000-000000000001"
    l_other = "22222222-0000-0000-0000-000000000009"
    state = {
        "courses": {COURSE},
        "lessons": {
            l1: lesson(id=l1, is_published=True, is_preview=False),
            l_other: lesson(id=l_other, course_id=other_course, is_published=False, is_preview=False),
        },
        "lock_order": [],
        "updates": [],
        "audits": [],
    }
    body = mod.BulkPublishRequest(
        is_published=True,
        items=[
            mod.BulkPublishItem(lesson_id=l1, expected_is_published=False, expected_is_preview=False),
            mod.BulkPublishItem(lesson_id=l_other, expected_is_published=False, expected_is_preview=False),
        ],
    )
    with patch.object(mod, "require_admin", AsyncMock(return_value=ADMIN)), \
         patch.object(admin_pkg, "_db_engine", _FakeEngine(state)), \
         pytest.raises(HTTPException) as exc:
        await mod.bulk_publish_course_lessons(COURSE, body, "Bearer x")
    assert exc.value.status_code == 409
    assert exc.value.detail["code"] == "lesson_not_in_course"
    assert exc.value.detail["lesson_ids"] == [l_other]
    assert state["updates"] == [] and state["audits"] == []


@pytest.mark.asyncio
async def test_bulk_publish_409_lesson_changed_writes_nothing():
    from routers import admin as admin_pkg
    l1 = "22222222-0000-0000-0000-000000000001"
    l2 = "22222222-0000-0000-0000-000000000002"
    state = {
        "courses": {COURSE},
        "lessons": {
            l1: lesson(id=l1, is_published=False, is_preview=False),
            l2: lesson(id=l2, is_published=True, is_preview=True),
        },
        "lock_order": [],
        "updates": [],
        "audits": [],
    }
    body = mod.BulkPublishRequest(
        is_published=True,
        items=[
            mod.BulkPublishItem(lesson_id=l1, expected_is_published=False, expected_is_preview=False),
            mod.BulkPublishItem(lesson_id=l2, expected_is_published=True, expected_is_preview=False),
        ],
    )
    with patch.object(mod, "require_admin", AsyncMock(return_value=ADMIN)), \
         patch.object(admin_pkg, "_db_engine", _FakeEngine(state)), \
         pytest.raises(HTTPException) as exc:
        await mod.bulk_publish_course_lessons(COURSE, body, "Bearer x")
    assert exc.value.status_code == 409
    assert exc.value.detail["code"] == "lesson_changed"
    assert exc.value.detail["lesson_ids"] == [l2]
    assert state["updates"] == [] and state["audits"] == []


@pytest.mark.asyncio
async def test_bulk_publish_200_lessons_uses_at_most_10_sql_statements():
    from routers import admin as admin_pkg
    lessons_map = {}
    items = []
    for i in range(1, 201):
        lid = f"22222222-0000-0000-0000-{i:012d}"
        is_pub = (i == 200)  # 199 changed, 1 unchanged
        lessons_map[lid] = lesson(
            id=lid, lesson_no=i, lesson_code=f"B{i:03d}",
            is_published=is_pub, is_preview=is_pub,
        )
        items.append(mod.BulkPublishItem(
            lesson_id=lid,
            expected_is_published=is_pub,
            expected_is_preview=is_pub,
        ))
    state = {
        "courses": {COURSE},
        "lessons": lessons_map,
        "lock_order": [],
        "updates": [],
        "audits": [],
        "statement_count": 0,
    }
    body = mod.BulkPublishRequest(is_published=True, items=items)
    with patch.object(mod, "require_admin", AsyncMock(return_value=ADMIN)), \
         patch.object(admin_pkg, "_db_engine", _FakeEngine(state)):
        out = await mod.bulk_publish_course_lessons(COURSE, body, "Bearer x")
    assert state["statement_count"] <= 10, f"expected <= 10 SQL statements, got {state['statement_count']}"
    assert out.changed_count == 199 and out.unchanged_count == 1
    assert len(state["updates"]) == 199
    assert len(state["audits"]) == 199
    # Unchanged preview lesson keeps is_preview=True untouched.
    assert state["lessons"]["22222222-0000-0000-0000-000000000200"]["is_preview"] is True


@pytest.mark.asyncio
async def test_sell_check_with_two_drafts_points_to_first_draft_in_curriculum_order():
    d_late = "66666666-0000-0000-0000-000000000002"
    d_early = "66666666-0000-0000-0000-000000000001"
    db = FakeDb(lessons=[
        lesson(id="pub-1", lesson_no=1, lesson_code="B01", is_published=True, is_preview=True, body_md="ok"),
        lesson(id=d_late, lesson_no=5, lesson_code="B05", is_published=False, is_preview=False, body_md="nhap 2"),
        lesson(id=d_early, lesson_no=2, lesson_code="B02", is_published=False, is_preview=False, body_md="nhap 1"),
    ])
    a, b = patched(db)
    with a, b:
        out = await mod.get_course_sell_check(COURSE, "Bearer x")
    draft_issues = [w for w in out.warnings if w.code == "has_draft_lessons"]
    assert len(draft_issues) == 1
    assert draft_issues[0].lesson_id == d_early
    assert draft_issues[0].lesson_code == "B02"
    assert "2 bài" in draft_issues[0].message
