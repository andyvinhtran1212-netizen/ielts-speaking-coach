"""LEARNERCORE-0063 T25: GET /api/student/skill-hub (FR-111..118, plan T25 tests).

In-memory fake Supabase (select count / eq / in_ / gt / is_ null / or_ / order /
limit / range). The fake does not simulate SQL: `or_` (Listening audio-ready
filter) is recorded and ignored.
"""

from __future__ import annotations

import asyncio
import sys
import types
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from services import student_skill_hub as hub
from services import student_today as st

NOW = datetime(2026, 11, 23, 3, 0, tzinfo=timezone.utc)
UID = "u1"


class _Res:
    def __init__(self, data, count=None):
        self.data, self.count = data, count


class _Q:
    def __init__(self, db, table):
        self.db, self.table = db, table
        self.filters, self.order_by, self.limit_n, self.rng = [], None, None, None
        self.counted = False

    def select(self, *_a, count=None, **_k):
        self.counted = count == "exact"
        return self

    def eq(self, f, v):
        self.filters.append(lambda r: str(r.get(f)) == str(v))
        return self

    def in_(self, f, vs):
        vs = {str(v) for v in vs}
        self.filters.append(lambda r: str(r.get(f)) in vs)
        return self

    def gt(self, f, v):
        def ok(r):
            val = r.get(f)
            if val is None:
                return False
            if isinstance(val, (int, float)):
                return val > v
            return st._parse_ts(val) > st._parse_ts(v)
        self.filters.append(ok)
        return self

    def gte(self, f, v):
        self.filters.append(lambda r: r.get(f) is not None and st._parse_ts(r[f]) >= st._parse_ts(v))
        return self

    def is_(self, f, _v):
        self.db.is_filters.append((self.table, f, _v))
        self.filters.append(lambda r: r.get(f) is None)
        return self

    def or_(self, _expr):
        return self

    def order(self, f, desc=False):
        self.order_by = (f, desc)
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def range(self, a, b):
        self.rng = (a, b)
        return self

    def execute(self):
        if self.table in self.db.fail:
            raise RuntimeError(f"{self.table} down")
        rows = [r for r in self.db.tables.get(self.table, []) if all(f(r) for f in self.filters)]
        count = len(rows) if self.counted else None
        if self.order_by:
            f, desc = self.order_by
            rows.sort(key=lambda r: str(r.get(f) or ""), reverse=desc)
        if self.rng:
            rows = rows[self.rng[0]: self.rng[1] + 1]
        if self.limit_n is not None:
            rows = rows[: self.limit_n]
        return _Res([dict(r) for r in rows], count)


class _DB:
    def __init__(self, tables=None, fail=()):
        self.tables = {k: [dict(r) for r in v] for k, v in (tables or {}).items()}
        self.fail = set(fail)
        self.is_filters = []

    def table(self, name):
        return _Q(self, name)


def _ts(days=0, hours=0, minutes=0):
    return (NOW - timedelta(days=days, hours=hours, minutes=minutes)).isoformat()


class _ChargePlan:
    def __init__(self, metered, reason):
        self.metered, self.reason = metered, reason


class _CreditUnavailable(Exception):
    pass


@pytest.fixture
def wire(monkeypatch):
    """Fake G04 modules (services.credits, routers.me_access: #2485) and the
    T13 assigned reader; returns a setter for plan/balance/assigned."""
    state = {"plan": _ChargePlan(True, "entitlement"), "total": 0, "assigned": (False, [], False),
             "starters": {"speaking": None, "writing": None, "listening": None, "reading": None}}

    def plan(user_id, feature, **_k):
        if isinstance(state["plan"], Exception):
            raise state["plan"]
        return state["plan"]

    def balance(_uid):
        if isinstance(state["total"], Exception):
            raise state["total"]
        return {"total": state["total"], "items": []}

    def assigned(user_id, account_name, now, *, read_only):
        assert user_id == UID and read_only is True
        if isinstance(state["assigned"], Exception):
            raise state["assigned"]
        return state["assigned"]

    def fetch_features(product_ids):
        if isinstance(state.get("features"), Exception):
            raise state["features"]
        return state.get("features", {})

    def skill_bal(items, features_by_product, skill, now):
        from services.entitlements import parse_ts
        total = 0
        for item in items or ():
            if not isinstance(item, dict):
                continue
            usable_from = parse_ts(item.get("usable_from"))
            if usable_from is not None and usable_from > now:
                continue
            pid = str(item.get("product_id") or "")
            if skill in (features_by_product.get(pid) or ()):
                total += int(item.get("balance") or 0)
        return total

    credits = types.ModuleType("services.credits")
    credits.charge_plan, credits.CreditUnavailable = plan, _CreditUnavailable
    credits.fetch_product_features = fetch_features
    credits.skill_balance = skill_bal
    me = types.ModuleType("routers.me_access")
    me.fetch_credit_balance = balance
    monkeypatch.setitem(sys.modules, "services.credits", credits)
    monkeypatch.setitem(sys.modules, "routers.me_access", me)
    monkeypatch.setattr(st, "_visible_assignments_for", assigned)

    async def starter_values():
        if isinstance(state["starters"], Exception):
            raise state["starters"]
        return state["starters"]

    monkeypatch.setattr(hub, "_starter_values", starter_values)
    from config import settings
    monkeypatch.setattr(settings, "WRITING_PROMPT_BANK_ENABLED", True, raising=False)
    return state


def _run(db, skill):
    return asyncio.run(hub.get_skill_hub_concurrent(lambda: db, UID, skill, now=NOW))


def _base_tables():
    return {
        "students": [{"id": "s1", "user_id": UID}],
        "topics": [{"id": f"t{i}", "title": f"Topic {i}", "is_active": True, "part": 1 + i % 3}
                   for i in range(9)],
        "writing_prompts": [
            {"id": "p1", "is_active": True, "exam_only": False, "task_type": "task2", "title": "Cities"},
            {"id": "p2", "is_active": True, "exam_only": False, "task_type": "task1_academic"},
            {"id": "p3", "is_active": True, "exam_only": True, "task_type": "task2"},
        ],
        "listening_public_practice_catalog": [
            {"id": "L1", "status": "published", "is_public": True, "scoring_policy": "diagnostic", "test_type": "full"},
            {"id": "L2", "status": "published", "is_public": True, "scoring_policy": "diagnostic", "test_type": "mini"},
        ],
        "reading_public_practice_catalog": [
            {"id": "R1", "status": "published", "is_public": True, "test_type": "full"},
            {"id": "R2", "status": "published", "is_public": True, "test_type": "full"},
        ],
        "listening_tests": [{"id": "L1", "title": "Cam 18 Test 1", "test_type": "full", "status": "published"},
                            {"id": "L2", "title": "Mini 1", "test_type": "mini", "status": "published"}],
        "reading_tests": [{"id": "R1", "test_id": "cam18-1", "title": "Cam 18 R1", "test_type": "full", "status": "published"},
                          {"id": "R2", "test_id": "cam18-2", "title": "Cam 18 R2", "test_type": "full", "status": "published"}],
    }


# ── credits / metering (FR-116, HOLD patch) ───────────────────────────────────


@pytest.mark.parametrize("skill", ["speaking", "writing"])
def test_metering_metered_not_metered_unknown_with_zero_balance(wire, skill):
    db = _DB(_base_tables())
    wire["total"] = 0
    out = _run(db, skill)
    assert out["credits"] == {"total": 0, "skill_total": 0, "metering": "metered"}
    assert "credits" not in out["degraded"]

    wire["plan"] = _ChargePlan(False, "legacy_class")
    assert _run(db, skill)["credits"] == {"total": 0, "skill_total": 0, "metering": "not_metered"}

    wire["plan"] = _CreditUnavailable("charge_plan_read")
    out = _run(db, skill)
    assert out["credits"] == {"total": 0, "skill_total": 0, "metering": "unknown"}
    assert "credits" in out["degraded"]


@pytest.mark.parametrize("skill", ["listening", "reading"])
def test_listening_and_reading_have_no_credits(wire, skill):
    out = _run(_DB(_base_tables()), skill)
    assert out["credits"] is None and "credits" not in out["degraded"]


def test_no_g04_source_yet_means_no_credit_line_and_no_degraded(wire, monkeypatch):
    monkeypatch.setitem(sys.modules, "services.credits", None)  # import raises ImportError
    out = _run(_DB(_base_tables()), "speaking")
    assert out["credits"] is None and "credits" not in out["degraded"]


def test_a_broken_g04_module_degrades_instead_of_hiding_silently(wire, monkeypatch):
    # The module exists but the name does not (a real import bug after #2485
    # merges): that is not "source not there yet", so the part degrades.
    monkeypatch.setitem(sys.modules, "services.credits", types.ModuleType("services.credits"))
    out = _run(_DB(_base_tables()), "speaking")
    assert out["credits"] is None and out["degraded"] == ["credits"]


def test_an_unrelated_missing_module_inside_g04_degrades(wire, monkeypatch):
    def boom(*_a, **_k):
        raise ModuleNotFoundError("No module named 'services.other'", name="services.other")

    import builtins
    real_import = builtins.__import__

    def fake_import(name, *a, **k):
        if name == "services.credits":
            boom()
        return real_import(name, *a, **k)

    monkeypatch.delitem(sys.modules, "services.credits")
    monkeypatch.setattr(builtins, "__import__", fake_import)
    out = _run(_DB(_base_tables()), "writing")
    assert out["credits"] is None and out["degraded"] == ["credits"]


def test_a_failed_balance_read_hides_the_line_and_degrades(wire):
    wire["total"] = RuntimeError("rpc down")
    out = _run(_DB(_base_tables()), "writing")
    assert out["credits"] is None and out["degraded"] == ["credits"]


# ── resume (FR-112) ───────────────────────────────────────────────────────────


def test_resume_lists_only_this_skill_newest_first_max_three(wire):
    t = _base_tables()
    future = (NOW + timedelta(days=1)).isoformat()
    t["sessions"] = [{"id": f"S{i}", "user_id": UID, "status": "in_progress", "part": 1,
                      "started_at": _ts(hours=i), "resume_expires_at": future} for i in range(4)]
    t["listening_test_attempts"] = [{"id": "LA", "user_id": UID, "status": "in_progress",
                                     "test_id": "L1", "started_at": _ts(), "resume_expires_at": future}]
    out = _run(_DB(t), "speaking")
    assert [r["kind"] for r in out["resume"]] == ["speaking"] * 3
    assert [r["href"].split("session_id=")[1] for r in out["resume"]] == ["S0", "S1", "S2"]
    assert all(r["state"] == "in_progress" for r in out["resume"])

    out = _run(_DB(t), "listening")
    assert [r["title"] for r in out["resume"]] == ["Cam 18 Test 1"]


@pytest.mark.parametrize("skill,table,test_id,query", [
    ("reading", "reading_test_attempts", "R1", {"test_id": ["cam18-1"]}),
    ("listening", "listening_test_attempts", "L1", {"id": ["L1"]}),
    ("listening", "dictation_attempts", "L1", {"test_id": ["L1"], "section": ["2"]}),
])
def test_resume_distinguishes_homework_and_standalone_attempts(wire, skill, table, test_id, query):
    from urllib.parse import parse_qs, urlsplit

    tables = _base_tables()
    attempt = {"user_id": UID, "status": "in_progress", "test_id": test_id,
               "resume_expires_at": (NOW + timedelta(days=1)).isoformat(), "section_num": 2}
    tables[table] = [
        {**attempt, "id": "homework", "started_at": _ts(), "class_assignment_item_id": "item-1"},
        {**attempt, "id": "practice", "started_at": _ts(hours=1)},
    ]
    homework, practice = [parse_qs(urlsplit(row["href"]).query)
                          for row in _run(_DB(tables), skill)["resume"]]
    assert homework == {**practice, "class_item": ["item-1"]}
    assert "class_item" not in practice
    for key, value in query.items():
        assert practice[key] == value


@pytest.mark.parametrize("skill,table,practice_id", [
    ("reading", "reading_test_attempts", "r-free"),
    ("listening", "listening_test_attempts", "l-free"),
    ("speaking", "sessions", "s-free"),
])
def test_resume_excludes_mock_sitting_attempts_by_skill(wire, skill, table, practice_id):
    future = (NOW + timedelta(days=1)).isoformat()
    tables = _base_tables()
    base = {"user_id": UID, "status": "in_progress", "resume_expires_at": future}
    if table == "sessions":
        tables[table] = [
            {**base, "id": "s-mock", "part": 1, "sitting_id": "sit-1", "started_at": _ts()},
            {**base, "id": practice_id, "part": 2, "sitting_id": None, "started_at": _ts(hours=1)},
        ]
    else:
        tid = "R1" if skill == "reading" else "L1"
        tables[table] = [
            {**base, "id": f"{skill}-mock", "test_id": tid, "sitting_id": "sit-1", "started_at": _ts()},
            {**base, "id": practice_id, "test_id": tid, "sitting_id": None, "started_at": _ts(hours=1)},
        ]
    if skill == "listening":
        tables["dictation_attempts"] = [
            {**base, "id": "d-free", "test_id": "L1", "section_num": 2, "started_at": _ts(hours=2)},
        ]
    db = _DB(tables)
    out = _run(db, skill)
    if skill == "speaking":
        assert [r["href"].split("session_id=")[1] for r in out["resume"]] == [practice_id]
    elif skill == "reading":
        assert len(out["resume"]) == 1
        assert out["resume"][0]["title"] == "Cam 18 R1"
    else:
        assert [r["kind"] for r in out["resume"]] == ["listening", "dictation"]
        # D-433: the hub card says it is dictation; the listening row keeps the plain name.
        assert [r["title"] for r in out["resume"]] == [
            "Cam 18 Test 1", "Chép chính tả Section 2 · Cam 18 Test 1"]
        assert ("dictation_attempts", "sitting_id", "null") not in db.is_filters
    assert (table, "sitting_id", "null") in db.is_filters


@pytest.mark.parametrize("section_num,test_id,expected", [
    (None, "L1", [("dictation", "Chép chính tả · Cam 18 Test 1")]),
    (0, "L1", [("dictation", "Chép chính tả · Cam 18 Test 1")]),
    (3, "L-gone", []),
    (None, "L-gone", []),
])
def test_dictation_resume_title_drops_missing_section_or_test_name(wire, section_num, test_id, expected):
    """D-433: no section → no "Section"; Mục 710: missing test row → no "Làm tiếp" card."""
    tables = _base_tables()
    tables["dictation_attempts"] = [{
        "id": "d1", "user_id": UID, "status": "in_progress", "test_id": test_id,
        "section_num": section_num, "started_at": _ts(),
        "resume_expires_at": (NOW + timedelta(days=1)).isoformat(),
    }]
    out = _run(_DB(tables), "listening")
    assert [(r["kind"], r["title"]) for r in out["resume"]] == expected


def test_writing_resume_is_the_newest_unsubmitted_draft(wire):
    t = _base_tables()
    t["writing_assignments"] = [{"id": "A1", "prompt_id": "p1", "status": "in_progress"},
                                {"id": "A2", "prompt_id": "p2", "status": "in_progress"}]
    t["writing_drafts"] = [
        {"assignment_id": "A1", "student_id": "s1", "word_count": 120, "updated_at": _ts(hours=1)},
        {"assignment_id": "A2", "student_id": "s1", "word_count": 40, "updated_at": _ts(hours=3)},
        {"assignment_id": "A9", "student_id": "other", "word_count": 400, "updated_at": _ts()},
    ]
    out = _run(_DB(t), "writing")
    assert out["resume"] == [{"kind": "writing", "title": "Cities", "state": "draft",
                              "href": "/writing/dashboard?view=all&assignment_id=A1",
                              "updated_at": _ts(hours=1)}]


# ── starter (FR-112, FR-126; T25s) ───────────────────────────────────────────

RT = "11111111-2222-3333-4444-555555555555"
ST = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"


def _reading_paper(**over):
    row = {"id": RT, "test_id": "R-01", "title": "Cambridge 19 Test 1", "test_type": "full",
           "status": "published", "exam_only": False, "is_public": True, "public_practice_enabled": True}
    return {**row, **over}


def _with_starter_papers(tables):
    tables["reading_public_practice_catalog"] = [_reading_paper()]
    tables["topics"].append({"id": ST, "title": "Hometown", "is_active": True, "part": 2})
    return tables


def test_starter_is_null_when_unset_even_for_a_first_visit(wire):
    out = _run(_DB(_base_tables()), "reading")
    assert out["resume"] == [] and out["history"] == [] and out["starter"] is None


def test_reading_starter_shows_for_a_first_visit(wire):
    wire["starters"] = {**wire["starters"], "reading": {"test_uuid": RT}}
    out = _run(_DB(_with_starter_papers(_base_tables())), "reading")
    assert out["starter"] == {
        "title": "Cambridge 19 Test 1", "meta": "Reading · Full test", "uses_credit": False,
        "href": "/core-player/launch?surface=reading_exam&test_id=R-01"}


@pytest.mark.parametrize("test_type,expected_meta", [
    ("full", "Listening · Full test"),
    ("mini", "Listening · Mini test"),
    ("drill", "Listening · Bài luyện"),
    ("practice", "Listening · Bài luyện"),
    ("", "Listening"),
    ("unknown_type", "Listening"),
    (None, "Listening"),
])
def test_listening_starter_meta_reflects_test_type(wire, test_type, expected_meta):
    wire["starters"] = {**wire["starters"], "listening": {"test_uuid": RT}}
    tables = _base_tables()
    tables["listening_public_practice_catalog"] = [{
        "id": RT, "title": "Listening Sample", "test_type": test_type, "status": "published",
        "exam_only": False, "is_public": True, "public_practice_enabled": True,
        "full_audio_storage_path": "a.mp3", "assembled_audio_storage_path": None,
    }]
    out = _run(_DB(tables), "listening")
    assert out["starter"]["meta"] == expected_meta


@pytest.mark.parametrize("test_type,expected_meta", [
    ("full", "Reading · Full test"),
    ("mini", "Reading · Mini test"),
    ("", "Reading"),
    ("weird", "Reading"),
])
def test_reading_starter_meta_reflects_test_type(wire, test_type, expected_meta):
    wire["starters"] = {**wire["starters"], "reading": {"test_uuid": RT}}
    tables = _with_starter_papers(_base_tables())
    tables["reading_public_practice_catalog"] = [_reading_paper(test_type=test_type)]
    out = _run(_DB(tables), "reading")
    assert out["starter"]["meta"] == expected_meta


def test_starter_is_null_after_the_paper_closes(wire):
    wire["starters"] = {**wire["starters"], "reading": {"test_uuid": RT}}
    tables = _with_starter_papers(_base_tables())
    for closed in (_reading_paper(status="draft"), _reading_paper(is_public=False)):
        tables["reading_public_practice_catalog"] = [closed]
        assert _run(_DB(tables), "reading")["starter"] is None
    # Held for an exam (or exam_only): the catalog view (mig 306) leaves it out.
    tables["reading_public_practice_catalog"] = []
    assert _run(_DB(tables), "reading")["starter"] is None


def test_speaking_starter_carries_session_params(wire):
    wire["starters"] = {**wire["starters"], "speaking": {"topic_id": ST}}
    out = _run(_DB(_with_starter_papers(_base_tables())), "speaking")
    assert out["starter"] == {
        "title": "Hometown", "meta": "Speaking Part 2", "uses_credit": True,
        "href": "/speaking?view=all",
        "session_params": {"mode": "practice", "part": 2, "topic": "Hometown"}}


def test_history_and_catalog_links_of_each_skill(wire):
    links = {skill: _run(_DB(_base_tables()), skill) for skill in ("speaking", "writing", "listening", "reading")}
    assert {skill: out["history_href"] for skill, out in links.items()} == {
        "speaking": "/speaking?tab=history#history",
        "writing": "/writing/dashboard?view=all",
        "listening": "/listening/analytics",
        "reading": "/reading/test",
    }
    assert links["speaking"]["catalog_href"] == "/speaking?view=all"


def test_speaking_starter_hidden_when_topic_inactive(wire):
    wire["starters"] = {**wire["starters"], "speaking": {"topic_id": ST}}
    tables = _with_starter_papers(_base_tables())
    tables["topics"][-1]["is_active"] = False
    assert _run(_DB(tables), "speaking")["starter"] is None


def test_starter_is_not_read_when_the_hub_will_not_show_it(wire, monkeypatch):
    calls = []

    async def starter_values():
        calls.append(1)
        return {**wire["starters"], "reading": {"test_uuid": RT}}

    monkeypatch.setattr(hub, "_starter_values", starter_values)
    tables = _with_starter_papers(_base_tables())
    tables["reading_test_attempts"] = [
        {"id": "r1", "user_id": UID, "status": "submitted", "test_id": "R1", "submitted_at": _ts(days=1)}]
    out = _run(_DB(tables), "reading")
    assert out["starter"] is None and calls == []
    assert _run(_DB(_with_starter_papers(_base_tables())), "reading")["starter"] is not None
    assert calls == [1]


def test_starter_read_failure_hides_only_the_starter(wire):
    wire["starters"] = RuntimeError("down")
    out = _run(_DB(_with_starter_papers(_base_tables())), "reading")
    assert out["starter"] is None and "starter" not in out["degraded"]
    assert out["degraded"] == []


# ── suggestions (FR-113) ──────────────────────────────────────────────────────


def _assigned(item_id, skill, *, due=None, submitted=None, missing=False, title=None):
    return {"item_id": item_id, "submitted_at": submitted, "is_missing": missing,
            "assignment": {"skill": skill, "title": title or item_id, "due_at": due}}


def test_suggestions_follow_source_order_cap_three_and_skill(wire):
    t = _base_tables()
    t["listening_test_attempts"] = [
        {"id": f"a{i}", "user_id": UID, "status": "submitted", "test_id": "L1", "submitted_at": _ts(days=i)}
        for i in range(3)]
    wire["assigned"] = (True, [
        _assigned("x-late", "listening", due=_ts(days=1), missing=True),
        _assigned("x-soon", "listening", due=(NOW + timedelta(days=2)).isoformat()),
        _assigned("x-done", "listening", submitted=_ts()),
        _assigned("x-writing", "writing"),
    ], False)
    out = _run(_DB(t), "listening")
    kinds = [s["kind"] for s in out["suggestions"]]
    # D-456: x-late is past its deadline and a Listening give takes no late
    # hand-in (closed), so it is not suggested any more.
    assert kinds == ["assigned", "least_practised"]
    assert [s["title"] for s in out["suggestions"][:1]] == ["x-soon"]
    least = out["suggestions"][1]
    assert least["title"] == "Mini test" and least["href"] == "/listening/mini-test"

    wire["assigned"] = (True, [_assigned(f"y{i}", "listening") for i in range(5)], False)
    assert [s["kind"] for s in _run(_DB(t), "listening")["suggestions"]] == ["assigned"] * 3


def test_no_source_means_no_suggestions(wire):
    t = _base_tables()
    t["listening_test_attempts"] = [{"id": "a1", "user_id": UID, "status": "submitted",
                                     "test_id": "L1", "submitted_at": _ts()}]  # fewer than 3
    assert _run(_DB(t), "listening")["suggestions"] == []


@pytest.mark.parametrize("written, title, href", [
    ("task2", "Task 1", "/writing/dashboard?view=all&tab=prompt-bank&task=task1"),
    ("task1_academic", "Task 2", "/writing/dashboard?view=all&tab=prompt-bank&task=task2"),
])
def test_writing_least_practised_opens_the_bank_on_that_task(wire, written, title, href):
    t = _base_tables()
    t["writing_essays"] = [
        {"id": f"e{i}", "student_id": "s1", "task_type": written, "status": "delivered", "created_at": _ts(days=i)}
        for i in range(1, 4)
    ]
    out = _run(_DB(t), "writing")
    least = [s for s in out["suggestions"] if s["kind"] == "least_practised"]
    assert [(s["title"], s["href"]) for s in least] == [(title, href)]


# ── catalog (FR-114) ──────────────────────────────────────────────────────────


def test_catalog_done_is_null_before_any_attempt(wire):
    out = _run(_DB(_base_tables()), "writing")
    assert out["catalog"] == [
        {"group": "task1", "label": "Task 1", "count": 1, "done": None,
         "href": "/writing/dashboard?view=all&tab=prompt-bank&task=task1"},
        {"group": "task2", "label": "Task 2", "count": 1, "done": None,
         "href": "/writing/dashboard?view=all&tab=prompt-bank&task=task2"},
    ]
    assert out["catalog_href"] == "/writing/dashboard?view=all&tab=prompt-bank"


def test_catalog_counts_distinct_papers_done(wire):
    t = _base_tables()
    t["reading_test_attempts"] = [
        {"id": "r1", "user_id": UID, "status": "submitted", "test_id": "R1", "submitted_at": _ts(days=2)},
        {"id": "r2", "user_id": UID, "status": "submitted", "test_id": "R1", "submitted_at": _ts(days=1)},
        {"id": "r3", "user_id": UID, "status": "submitted", "test_id": "R2", "submitted_at": _ts(),
         "sitting_id": "mock"},  # a mock sitting is Thi thử, not self-practice
    ]
    out = _run(_DB(t), "reading")
    assert [(g["group"], g["count"], g["done"]) for g in out["catalog"]] == [("full", 2, 1), ("mini", 0, 0)]


LISTENING_AREAS = [
    {"group": "lessons", "label": "Luyện nghe theo bài học", "count": None, "done": None,
     "href": "/listening/general"},
    {"group": "ielts", "label": "IELTS theo dạng và chương trình 80 ngày", "count": None, "done": None,
     "href": "/listening/ielts"},
    {"group": "browse", "label": "Kho bài nghe và chép chính tả", "count": None, "done": None,
     "href": "/listening/browse"},
]


def test_listening_catalog_leads_to_lessons_ielts_and_browse_before_any_attempt(wire):
    out = _run(_DB(_base_tables()), "listening")
    assert [g["group"] for g in out["catalog"]] == ["full", "mini", "lessons", "ielts", "browse"]
    # Whole dicts: an internal key in the response fails here.
    assert out["catalog"][2:] == LISTENING_AREAS
    assert out["suggestions"] == []


@pytest.mark.parametrize("done,expected", [
    (["L1"] * 3, "/listening/mini-test"),
    (["L2"] * 3, "/listening/tests"),
    (["L1", "L2", "L1", "L2"], "/listening/tests"),
])
def test_listening_areas_are_never_suggested_and_never_counted(wire, done, expected):
    t = _base_tables()
    t["listening_test_attempts"] = [
        {"id": f"a{i}", "user_id": UID, "status": "submitted", "test_id": tid, "submitted_at": _ts(days=i)}
        for i, tid in enumerate(done)]
    out = _run(_DB(t), "listening")
    assert [s["href"] for s in out["suggestions"]] == [expected]
    assert out["catalog"][2:] == LISTENING_AREAS


def test_only_listening_has_the_extra_areas(wire):
    groups = {skill: [g["group"] for g in _run(_DB(_base_tables()), skill)["catalog"]]
              for skill in ("reading", "writing", "speaking")}
    assert groups == {"reading": ["full", "mini"], "writing": ["task1", "task2"],
                      "speaking": ["part1", "part2", "part3", "full_test"]}


def test_done_never_exceeds_count(wire):
    t = _base_tables()
    t["reading_test_attempts"] = [
        # R9 is a class-assigned paper, not in the public catalogue.
        {"id": f"r{i}", "user_id": UID, "status": "submitted", "test_id": tid, "submitted_at": _ts(days=i)}
        for i, tid in enumerate(["R1", "R2", "R9"])]
    t["reading_tests"].append({"id": "R9", "title": "Class paper", "test_type": "full"})
    out = _run(_DB(t), "reading")
    full = out["catalog"][0]
    assert (full["count"], full["done"]) == (2, 2)

    t["topics"].append({"id": "t-off", "title": "Old topic", "is_active": False, "part": 1})
    t["sessions"] = [
        {"id": f"s{i}", "user_id": UID, "status": "completed", "part": 1, "mode": "practice",
         "topic": topic, "completed_at": _ts(days=i)}
        for i, topic in enumerate(["Topic 0", "Topic 3", "Old topic", "Unlisted"])]
    part1 = _run(_DB(t), "speaking")["catalog"][0]
    assert (part1["count"], part1["done"]) == (3, 2)


def test_writing_done_stays_null_after_essays(wire):
    t = _base_tables()
    t["writing_essays"] = [
        {"id": f"e{i}", "student_id": "s1", "task_type": "task2", "status": "delivered",
         "created_at": _ts(days=i)} for i in range(5)]
    out = _run(_DB(t), "writing")
    assert [(g["count"], g["done"]) for g in out["catalog"]] == [(1, None), (1, None)]
    assert all("keys" not in g for g in out["catalog"])


def test_speaking_full_test_is_one_history_entry_with_combined_band(wire):
    t = _base_tables()
    t["sessions"] = [
        {"id": f"ft{p}", "user_id": UID, "status": "completed", "part": p, "mode": "test_full",
         "topic": f"T{p}", "full_test_attempt_id": "A1", "overall_band": band,
         "completed_at": _ts(minutes=10 - p)}
        for p, band in ((1, 6.0), (2, 6.5), (3, 7.0))
    ] + [{"id": "p1", "user_id": UID, "status": "completed", "part": 1, "mode": "practice",
          "topic": "Topic 0", "overall_band": 5.5, "completed_at": _ts(days=1)}]
    history = _run(_DB(t), "speaking")["history"]
    assert [h["kind"] for h in history] == ["Full test", "Part 1"]
    assert history[0]["result"]["band"] == 6.5
    assert history[0]["href"] == "/full-test-result?session_id=ft1"


def test_speaking_full_test_with_a_part_still_grading_is_pending(wire):
    t = _base_tables()
    t["sessions"] = [
        {"id": "ft1", "user_id": UID, "status": "completed", "part": 1, "mode": "test_full",
         "full_test_attempt_id": "A1", "overall_band": 6.0, "completed_at": _ts()},
        {"id": "ft2", "user_id": UID, "status": "processing", "part": 2, "mode": "test_full",
         "full_test_attempt_id": "A1", "overall_band": None, "completed_at": None},
    ]
    history = _run(_DB(t), "speaking")["history"]
    assert len(history) == 1 and history[0]["result"]["pending"] is True
    assert history[0]["result"]["band"] is None


def test_speaking_part_with_its_own_attempt_id_keeps_its_band_and_link(wire):
    t = _base_tables()
    t["sessions"] = [
        {"id": f"old{p}", "user_id": UID, "status": "completed", "part": p, "mode": "test_full",
         "full_test_attempt_id": f"solo-{p}", "overall_band": 6.0, "completed_at": _ts(minutes=10 - p)}
        for p in (1, 2, 3)
    ]
    history = _run(_DB(t), "speaking")["history"]
    assert [h["title"] for h in history] == [f"Speaking Full Test Part {p}" for p in (3, 2, 1)]
    assert all(h["result"]["band"] == 6.0 and h["result"]["pending"] is False for h in history)
    assert [h["href"] for h in history] == [f"/result?id=old{p}" for p in (3, 2, 1)]


def test_speaking_history_shows_vietnamese_label_for_custom_topic(wire):
    """D-340 (item 317): /speaking history reads the learner label, the stored topic is untouched."""
    t = _base_tables()
    t["sessions"] = [
        {"id": "c1", "user_id": UID, "status": "completed", "part": 1, "mode": "practice",
         "topic": "Custom questions", "overall_band": 6.0, "completed_at": _ts()},
        {"id": "c2", "user_id": UID, "status": "completed", "part": 2, "mode": "practice",
         "topic": "Hometown", "overall_band": 6.5, "completed_at": _ts(days=1)},
        {"id": "c3", "user_id": UID, "status": "completed", "part": 3, "mode": "practice",
         "topic": None, "overall_band": 7.0, "completed_at": _ts(days=2)},
    ]
    history = _run(_DB(t), "speaking")["history"]
    assert [h["title"] for h in history] == ["Câu hỏi tự soạn", "Hometown", "Speaking Part 3"]
    assert t["sessions"][0]["topic"] == "Custom questions"


def test_writing_history_reads_without_review_mode_column(wire):
    t = _base_tables()
    t["writing_essays"] = [{"id": "e1", "student_id": "s1", "task_type": "task2", "status": "submitted",
                            "created_at": _ts()}]  # no review_mode key: before mig 384
    out = _run(_DB(t), "writing")
    assert "history" not in out["degraded"]
    assert out["history"][0]["source"] == "teacher_review"


def test_speaking_catalog_has_three_parts_and_full_test(wire):
    out = _run(_DB(_base_tables()), "speaking")
    assert [(g["group"], g["label"], g["count"], g["href"]) for g in out["catalog"]] == [
        ("part1", "Part 1", 3, "/speaking?view=all&tab=partbpart&part=1"),
        ("part2", "Part 2", 3, "/speaking?view=all&tab=partbpart&part=2"),
        ("part3", "Part 3", 3, "/speaking?view=all&tab=partbpart&part=3"),
        ("full_test", "Thi thử Speaking 3 Part (AI chấm)", None, "/full-test"),
    ]


def test_speaking_least_practised_reuses_part_link_href(wire):
    t = _base_tables()
    t["sessions"] = [
        {"id": "sp1", "user_id": UID, "status": "completed", "part": 1, "mode": "practice", "completed_at": _ts()},
        {"id": "sp2", "user_id": UID, "status": "completed", "part": 1, "mode": "practice", "completed_at": _ts()},
        {"id": "sp3", "user_id": UID, "status": "completed", "part": 2, "mode": "practice", "completed_at": _ts()},
    ]
    out = _run(_DB(t), "speaking")
    least = [s for s in out["suggestions"] if s["kind"] == "least_practised"]
    assert len(least) == 1
    assert least[0]["title"] == "Part 3"
    assert least[0]["href"] == "/speaking?view=all&tab=partbpart&part=3"


# ── history (FR-115, FR-077) ──────────────────────────────────────────────────


def test_history_five_newest_with_source_and_valid_result(wire):
    t = _base_tables()
    t["listening_test_attempts"] = [
        {"id": f"la{i}", "user_id": UID, "status": "submitted", "test_id": "L1", "score": 30,
         "band_estimate": 7.0, "grading_details": [{"q_num": n} for n in range(40)],
         "submitted_at": _ts(days=i)} for i in range(6)]
    t["listening_test_attempts"][0].update({"test_id": "L2", "grading_details": [{"q_num": 1}] * 10,
                                            "score": 6, "band_estimate": 4.0})
    out = _run(_DB(t), "listening")
    assert len(out["history"]) == 5
    first, second = out["history"][0], out["history"][1]
    assert first["source"] == "auto" and first["kind"] == "Mini test"
    assert first["result"] == {"band": None, "correct": 6, "total": 10, "pending": False, "state": None}
    assert second["result"]["band"] == 7.0
    assert first["href"] == "/listening/review?attempt_id=la0&from=mini"
    assert second["href"] == "/listening/review?attempt_id=la1&from=full"


def test_dictation_history_interleaves_by_real_ts_and_uses_accuracy_label(wire):
    t = _base_tables()
    t["listening_tests"].append({"id": "L-hidden", "title": "Hidden Paper", "test_type": "full",
                                 "status": "archived", "is_public": False})
    t["listening_test_attempts"] = [
        {"id": "la1", "user_id": UID, "status": "submitted", "test_id": "L1", "score": 30,
         "band_estimate": 7.0, "grading_details": [{"q_num": n} for n in range(40)],
         "submitted_at": "2026-11-23T02:00:00+00:00"},
        {"id": "la2", "user_id": UID, "status": "submitted", "test_id": "L2", "score": 6,
         "band_estimate": None, "grading_details": [{"q_num": 1}] * 10,
         "submitted_at": "2026-11-23T00:00:00+00:00"},
    ]
    t["dictation_sessions"] = [
        # 09:30+07:00 == 02:30+00:00 -> NEWEST (beats la1 at 02:00+00:00 despite string comparison!)
        {"id": "ds-new", "user_id": UID, "test_id": "L1", "section_num": 2,
         "accuracy": 0.845, "total_sentences": 12, "completed_at": "2026-11-23T09:30:00+07:00",
         "class_assignment_item_id": None, "results": [{"user_text": "secret"}]},
        # Homework session (still included, carries class_item) on hidden/archived test
        {"id": "ds-hw", "user_id": UID, "test_id": "L-hidden", "section_num": None,
         "accuracy": 1.0, "total_sentences": 5, "completed_at": "2026-11-23T01:30:00+00:00",
         "class_assignment_item_id": "ci-9"},
        # Total 0 sentences -> plain kind without accuracy
        {"id": "ds-zero", "user_id": UID, "test_id": "L2", "section_num": 1,
         "accuracy": 0, "total_sentences": 0, "completed_at": "2026-11-23T01:00:00+00:00",
         "class_assignment_item_id": None},
        # Older session that should be pushed out by cap 5
        {"id": "ds-old", "user_id": UID, "test_id": "L1", "section_num": 3,
         "accuracy": 0.5, "total_sentences": 4, "completed_at": "2026-11-22T20:00:00+00:00",
         "class_assignment_item_id": None},
        # Another user's session must never leak
        {"id": "ds-other", "user_id": "u2", "test_id": "L1", "section_num": 1,
         "accuracy": 0.9, "total_sentences": 10, "completed_at": "2026-11-23T02:59:00+00:00",
         "class_assignment_item_id": None},
    ]
    selects = []

    class _SpyDB(_DB):
        def table(self, name):
            q = super().table(name)
            orig = q.select
            def spy_select(cols="*", **kw):
                selects.append((name, cols))
                return orig(cols, **kw)
            q.select = spy_select
            return q

    out = _run(_SpyDB(t), "listening")
    hist = out["history"]
    assert len(hist) == 5
    assert [h["href"] for h in hist] == [
        "/listening/dictation/session?test_id=L1&session_id=ds-new",
        "/listening/review?attempt_id=la1&from=full",
        "/listening/dictation/session?test_id=L-hidden&session_id=ds-hw&class_item=ci-9",
        "/listening/dictation/session?test_id=L2&session_id=ds-zero",
        "/listening/review?attempt_id=la2&from=mini",
    ]
    assert hist[0]["kind"] == "Chép chính tả · chính xác 85%"
    assert hist[0]["title"].endswith("· Section 2")
    assert hist[0]["source"] == "auto"
    assert hist[0]["result"] == hub._result()
    assert hist[2]["title"] == "Hidden Paper"
    assert hist[2]["kind"] == "Chép chính tả · chính xác 100%"
    assert hist[3]["kind"] == "Chép chính tả"
    assert "results" not in str(hist) and "secret" not in str(hist)
    dict_cols = [cols for name, cols in selects if name == "dictation_sessions"]
    assert dict_cols and all("results" not in c and "correct_count" not in c for c in dict_cols)
    assert out["starter"] is None


@pytest.mark.parametrize("accuracy,expected", [
    # The report page computes Math.round(accuracy * 100) in floats: 0.285 * 100 is 28.499…
    (0.845, 85), (0.285, 28), (0.145, 14), (0.565, 56), (0.575, 57), ("0.8450", 85),
    (0, 0), (1, 100), (None, 0), ("nan", 0),
])
def test_dictation_accuracy_matches_the_report_page(accuracy, expected):
    assert hub._accuracy_pct(accuracy) == expected


def test_dictation_history_skips_deleted_blackeye_and_bad_metadata_still_fills_five(wire):
    from models.listening_blackeye import PROGRAMME

    t = _base_tables()
    t["listening_tests"].extend([
        {"id": "L-be-prog", "title": "BE Prog", "test_type": "full", "programme_id": PROGRAMME},
        {"id": "L-be-meta", "title": "BE Meta", "test_type": "full", "metadata": {"blackeye": {}}},
        {"id": "L-bad-meta", "title": "Corrupt", "test_type": "full", "metadata": "not-a-dict"},
    ])
    t["dictation_sessions"] = [
        {"id": "ds-del-null", "user_id": UID, "test_id": None, "section_num": 1,
         "accuracy": 0.9, "total_sentences": 5, "completed_at": _ts(minutes=1)},
        {"id": "ds-del-miss", "user_id": UID, "test_id": "L-gone", "section_num": 1,
         "accuracy": 0.9, "total_sentences": 5, "completed_at": _ts(minutes=2)},
        {"id": "ds-be-1", "user_id": UID, "test_id": "L-be-prog", "section_num": 1,
         "accuracy": 0.9, "total_sentences": 5, "completed_at": _ts(minutes=3)},
        {"id": "ds-be-2", "user_id": UID, "test_id": "L-be-meta", "section_num": 1,
         "accuracy": 0.9, "total_sentences": 5, "completed_at": _ts(minutes=4)},
        {"id": "ds-bad", "user_id": UID, "test_id": "L-bad-meta", "section_num": 1,
         "accuracy": 0.9, "total_sentences": 5, "completed_at": _ts(minutes=5)},
    ] + [
        {"id": f"ds-ok-{i}", "user_id": UID, "test_id": "L1", "section_num": 1,
         "accuracy": 0.8, "total_sentences": 5, "completed_at": _ts(minutes=10 + i)}
        for i in range(6)
    ]
    out = _run(_DB(t), "listening")
    assert [h["href"] for h in out["history"]] == [
        f"/listening/dictation/session?test_id=L1&session_id=ds-ok-{i}" for i in range(5)
    ]
    assert "history" not in out["degraded"]


def test_dictation_history_read_error_degrades_history_and_reading_skips_table(wire):
    t = _base_tables()
    out_listen = _run(_DB(t, fail=("dictation_sessions",)), "listening")
    assert "history" in out_listen["degraded"]
    assert out_listen["history"] == []

    queried = []

    class _TrackDB(_DB):
        def table(self, name):
            queried.append(name)
            return super().table(name)

    out_read = _run(_TrackDB(t, fail=("dictation_sessions",)), "reading")
    assert "dictation_sessions" not in queried
    assert "history" not in out_read["degraded"]


@pytest.mark.parametrize("skill,test_type,expected", [
    ("listening", "full", "/listening/review?attempt_id=a1&from=full"),
    ("listening", "mini", "/listening/review?attempt_id=a1&from=mini"),
    ("listening", "drill", "/listening/review?attempt_id=a1&from=drill"),
    ("listening", "practice", "/listening/review?attempt_id=a1&from=practice"),
    ("listening", None, "/listening/review?attempt_id=a1"),
    ("listening", "mystery", "/listening/review?attempt_id=a1"),
    ("reading", "full", "/reading/review?attempt_id=a1&from=full"),
    ("reading", "mini", "/reading/review?attempt_id=a1&from=mini"),
    ("reading", None, "/reading/review?attempt_id=a1&from=full"),
    ("reading", "drill", "/reading/review?attempt_id=a1"),
])
def test_review_href_origin_mapping(skill, test_type, expected):
    assert st.review_href(skill, "a1", test_type) == expected


def test_history_review_href_carries_valid_origin_and_omits_unknown(wire):
    t = _base_tables()
    t["listening_tests"].extend([
        {"id": "L-drill", "title": "Drill 1", "test_type": "drill"},
        {"id": "L-prac", "title": "Practice 1", "test_type": "practice"},
        {"id": "L-weird", "title": "Unknown 1", "test_type": "unknown"},
    ])
    t["listening_test_attempts"] = [
        {"id": "ld1", "user_id": UID, "status": "submitted", "test_id": "L-drill", "score": 4,
         "band_estimate": None, "grading_details": [{"q_num": 1}] * 5, "submitted_at": _ts(hours=1)},
        {"id": "lp1", "user_id": UID, "status": "submitted", "test_id": "L-prac", "score": 3,
         "band_estimate": None, "grading_details": [{"q_num": 1}] * 5, "submitted_at": _ts(hours=2)},
        {"id": "lw1", "user_id": UID, "status": "submitted", "test_id": "L-weird", "score": 2,
         "band_estimate": None, "grading_details": [{"q_num": 1}] * 5, "submitted_at": _ts(hours=3)},
    ]
    lis_out = _run(_DB(t), "listening")
    assert [h["href"] for h in lis_out["history"]] == [
        "/listening/review?attempt_id=ld1&from=drill",
        "/listening/review?attempt_id=lp1&from=practice",
        "/listening/review?attempt_id=lw1",
    ]

    t["reading_tests"] = [
        {"id": "R-mini", "test_id": "m1", "title": "Reading Mini", "test_type": "mini"},
        {"id": "R-null", "test_id": "n1", "title": "Reading Legacy", "test_type": None},
        {"id": "R-weird", "test_id": "w1", "title": "Reading Weird", "test_type": "unknown"},
    ]
    t["reading_test_attempts"] = [
        {"id": "rm1", "user_id": UID, "status": "submitted", "test_id": "R-mini", "score": 8,
         "band_estimate": None, "grading_details": [{"q_num": 1}] * 13, "submitted_at": _ts(hours=1)},
        {"id": "rn1", "user_id": UID, "status": "submitted", "test_id": "R-null", "score": 30,
         "band_estimate": 7.0, "grading_details": [{"q_num": 1}] * 40, "submitted_at": _ts(hours=2)},
        {"id": "rw1", "user_id": UID, "status": "submitted", "test_id": "R-weird", "score": 5,
         "band_estimate": None, "grading_details": [{"q_num": 1}] * 10, "submitted_at": _ts(hours=3)},
    ]
    rd_out = _run(_DB(t), "reading")
    assert [h["href"] for h in rd_out["history"]] == [
        "/reading/review?attempt_id=rm1&from=mini",
        "/reading/review?attempt_id=rn1&from=full",
        "/reading/review?attempt_id=rw1",
    ]


def test_writing_history_class_essay_is_teacher_review(wire):
    t = _base_tables()
    t["writing_essays"] = [
        {"id": "e1", "student_id": "s1", "task_type": "task2", "status": "delivered",
         "review_mode": None, "hide_subbands": False, "created_at": _ts(days=1)},
        {"id": "e2", "student_id": "s1", "task_type": "task2", "status": "grading",
         "review_mode": "ai_instant", "created_at": _ts()},
    ]
    t["writing_feedback_current"] = [{"essay_id": "e1", "overall_band_score": 6.5}]
    out = _run(_DB(t), "writing")
    assert [(h["source"], h["result"]["band"], h["result"]["pending"]) for h in out["history"]] == [
        ("ai_instant", None, True), ("teacher_review", 6.5, False)]
    assert out["history"][0]["href"] is None
    assert out["history"][1]["href"] == "/writing/result?essay_id=e1"


# ── access, 422, degraded (FR-117, FR-118) ────────────────────────────────────


@pytest.mark.parametrize("skill", hub.SKILLS)
def test_access_is_never_blocked(wire, skill):
    assert _run(_DB(_base_tables()), skill)["access"] == {"blocked": False}


def test_one_failing_part_degrades_only_its_block(wire):
    out = _run(_DB(_base_tables(), fail={"listening_test_attempts"}), "listening")
    # resume, attempts (catalog + suggestions) and history all read that table
    assert out["degraded"] == ["resume", "suggestions", "catalog", "history"]
    assert out["catalog"] == [] and out["history"] == [] and out["resume"] == []

    out = _run(_DB(_base_tables(), fail={"topics"}), "speaking")
    assert out["degraded"] == ["suggestions", "catalog"] and out["catalog"] == []

    wire["assigned"] = RuntimeError("class down")
    out = _run(_DB(_base_tables()), "reading")
    assert out["degraded"] == ["suggestions"] and out["catalog"]


def test_hub_get_shows_only_unsubmitted_homework_without_writing_ledgers(monkeypatch):
    from fastapi import FastAPI
    import database
    from routers import class_student, student_home
    from services import quiz_service
    from test_student_assigned import _two_student_ledger_db

    db, _ = _two_student_ledger_db()
    assignment = db.tables["class_assignments"][0]
    # The route reads the real clock: the new give is due a week from now so it
    # still takes a hand-in (D-456 hides a closed one).
    db.tables["class_assignments"].append({
        **assignment, "id": "unstarted", "title": "Still open",
        "due_at": (datetime.now(timezone.utc) + timedelta(days=7)).isoformat()})
    item = db.tables["class_assignment_items"][0]
    db.tables["class_assignment_items"].append({**item, "id": "unstarted-s1", "assignment_id": "unstarted"})

    async def authenticate(_authorization):
        return {"id": "u-1", "email": "a@example.com"}

    monkeypatch.setattr(student_home, "get_supabase_user", authenticate)
    monkeypatch.setattr(student_home, "thread_supabase_admin", lambda: _DB(_base_tables()))
    monkeypatch.setattr(database, "supabase_admin", db)
    monkeypatch.setattr(class_student, "supabase_admin", db)
    monkeypatch.setattr(quiz_service, "supabase_admin", db)
    app = FastAPI()
    app.include_router(student_home.router)
    response = TestClient(app).get("/api/student/skill-hub?skill=reading",
                                   headers={"Authorization": "Bearer learner-a"})
    assert response.status_code == 200
    assert db.writes == []
    assigned = [s["title"] for s in response.json()["suggestions"] if s["kind"] == "assigned"]
    assert assigned == ["Still open"]
    for item in db.tables["class_assignment_items"]:
        assert item["state"] == "assigned" and item["submitted_at"] is None


def test_unknown_skill_is_422(monkeypatch):
    from main import app

    async def user(_auth):
        return {"id": UID, "email": "a@example.com"}

    import routers.student_home as sh
    monkeypatch.setattr(sh, "get_supabase_user", user)
    client = TestClient(app)
    res = client.get("/api/student/skill-hub?skill=grammar", headers={"Authorization": "Bearer x"})
    assert res.status_code == 422
    with pytest.raises(ValueError):
        asyncio.run(hub.get_skill_hub_concurrent(lambda: _DB(), UID, "grammar"))


def test_response_model_accepts_every_skill_payload(wire):
    from models.student_skill_hub import StudentSkillHubResponse

    for skill in hub.SKILLS:
        StudentSkillHubResponse.model_validate(_run(_DB(_base_tables()), skill))
