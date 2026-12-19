"""LEARNER-BOUGHT-NOT-STARTED-1 (D-333): the admin-only attention reason
``bought_not_started``. Runs the real learner_attention, directory and profile
services and routes over the in-memory stand-in of test_admin_learners; no
network, no AI."""

from __future__ import annotations

import asyncio
from datetime import timedelta
from unittest.mock import AsyncMock

import pytest
from postgrest.exceptions import APIError

from routers import admin_learner_profile as profile_mod
from routers import admin_learners as mod
from services import admin_learner_directory as directory
from services import admin_learner_profile as profile
from services import learner_attention, learner_care_notes, ops_thresholds, staff_scope, test_data_visibility
from test_admin_learners import DEFAULTS, NOW, U_ADMIN, U_LAN, U_MINH, _DB

COURSE, OTHER_COURSE, EMPTY_COURSE = "c0000000-0000-0000-0000-000000000001", "c0000000-0000-0000-0000-000000000002", "c0000000-0000-0000-0000-000000000003"
P_ONLINE, P_CLASS, P_OTHER, P_EMPTY = "p-online", "p-class", "p-other", "p-empty"


def _ago(**kw) -> str:
    return (NOW - timedelta(**kw)).isoformat()


def _ent(eid, product_id, course_id, *, user_id=U_MINH, starts_days_ago=4, status="active", expires_in_days=180,
         source="enrollment_order", source_ref=None):
    # Purchase rows point at a confirmed order "o-<eid>" seeded by the fixture.
    return {"id": eid, "user_id": user_id, "product_id": product_id, "course_id": course_id, "status": status,
            "source": source, "source_ref": source_ref or f"o-{eid}",
            "starts_at": _ago(days=starts_days_ago),
            "expires_at": None if expires_in_days is None else (NOW + timedelta(days=expires_in_days)).isoformat()}


def _orders(*ids, status="confirmed", received_vnd=None):
    return [{"id": f"o-{i}", "status": status, "received_vnd": received_vnd} for i in ids]


@pytest.fixture
def db(monkeypatch):
    fake = _DB()
    fake.rows.update({
        "course_products": [
            {"id": P_ONLINE, "kind": "online", "title": "IELTS 6.5 online", "course_id": COURSE},
            {"id": P_CLASS, "kind": "class", "title": "Lớp tối 3-5", "course_id": COURSE},
            {"id": "p-repractice", "kind": "repractice", "title": "Luyện lại", "course_id": COURSE},
            {"id": P_OTHER, "kind": "online", "title": "Writing nền tảng", "course_id": OTHER_COURSE},
            {"id": P_EMPTY, "kind": "online", "title": "Khoá chưa có bài", "course_id": EMPTY_COURSE},
        ],
        "course_lessons": [
            {"id": "l1", "course_id": COURSE, "is_published": True},
            {"id": "l2", "course_id": COURSE, "is_published": True},
            {"id": "l3", "course_id": OTHER_COURSE, "is_published": True},
            {"id": "l-draft", "course_id": EMPTY_COURSE, "is_published": False},
        ],
        "entitlements": [_ent("e1", P_ONLINE, COURSE)],
        "enrollment_orders": _orders("e1", "e2", "e3"),
        "course_lesson_progress": [],
    })
    for module in (directory, learner_attention, staff_scope, profile, learner_care_notes):
        monkeypatch.setattr(module, "supabase_admin", fake)
    monkeypatch.setattr(ops_thresholds, "get", AsyncMock(return_value=dict(DEFAULTS)))
    monkeypatch.setattr(test_data_visibility, "hide_for", lambda **_k: False)
    monkeypatch.setattr(mod, "require_admin", AsyncMock(return_value={"id": U_ADMIN, "email": "admin@example.test"}))
    monkeypatch.setattr(profile_mod, "require_admin", AsyncMock(return_value={"id": U_ADMIN}))
    return fake


def _person(user_id=U_MINH):
    return {"key": user_id, "user_id": user_id, "has_account": True, "last_active_at": _ago(hours=1)}


def _reasons(db, *, thresholds=None, include_commerce=True, user_id=U_MINH, **kw):
    result = learner_attention.compute([_person(user_id)], dict(DEFAULTS) if thresholds is None else thresholds,
                                       now=NOW, history={}, include_commerce=include_commerce, **kw)
    return result, {r["code"]: r["text"] for r in result.reasons[user_id]}


def test_threshold_default_is_three_days_between_one_and_thirty():
    t = next(t for t in ops_thresholds.EDITABLE if t.key == "not_started_days")
    assert (t.default, t.min, t.max, t.nullable) == (3, 1, 30, False)
    assert t.label == "Mua khoá, chưa học"


def test_a_online_course_held_four_days_with_no_progress_is_raised(db):
    result, found = _reasons(db)
    assert found["bought_not_started"] == "Mua khoá, chưa học: IELTS 6.5 online · 4 ngày"
    assert result.sources_failed == []
    # Heaviest-first order: after inactive, before band_drop.
    order = learner_attention.ORDER
    assert order.index("inactive") < order.index("bought_not_started") < order.index("band_drop")


def test_b_access_that_starts_in_the_future_is_not_raised(db):
    db.rows["entitlements"] = [_ent("e1", P_ONLINE, COURSE, starts_days_ago=-2)]
    assert "bought_not_started" not in _reasons(db)[1]


def test_b_the_earliest_start_of_a_course_counts(db):
    db.rows["entitlements"] = [_ent("e1", P_ONLINE, COURSE, starts_days_ago=5),
                               _ent("e2", P_ONLINE, COURSE, starts_days_ago=-30)]
    assert _reasons(db)[1]["bought_not_started"].endswith("· 5 ngày")


def test_under_the_threshold_is_not_raised(db):
    db.rows["entitlements"] = [_ent("e1", P_ONLINE, COURSE, starts_days_ago=2)]
    assert "bought_not_started" not in _reasons(db)[1]


@pytest.mark.parametrize("entitlement", [
    _ent("e1", P_CLASS, COURSE),
    _ent("e1", "p-repractice", COURSE),
    _ent("e1", P_ONLINE, COURSE, status="revoked"),
    _ent("e1", P_ONLINE, COURSE, starts_days_ago=40, expires_in_days=-1),
])
def test_c_class_repractice_revoked_or_expired_access_is_not_raised(db, entitlement):
    db.rows["entitlements"] = [entitlement]
    result, found = _reasons(db)
    assert "bought_not_started" not in found and result.sources_failed == []


def test_c_access_without_an_end_date_counts(db):
    db.rows["entitlements"] = [_ent("e1", P_ONLINE, COURSE, expires_in_days=None)]
    assert "bought_not_started" in _reasons(db)[1]


@pytest.mark.parametrize("row", [
    {"opened_at": _ago(days=1), "completed_at": None},
    {"opened_at": None, "completed_at": _ago(days=1)},
])
def test_d_an_opened_or_completed_lesson_clears_it(db, row):
    db.rows["course_lesson_progress"] = [{"user_id": U_MINH, "lesson_id": "l2", **row}]
    assert "bought_not_started" not in _reasons(db)[1]


def test_d_a_progress_row_with_nothing_opened_is_not_a_start(db):
    """HOLD 5c226da: course_learner can write a row with both stamps empty."""
    db.rows["course_lesson_progress"] = [{"user_id": U_MINH, "lesson_id": "l2", "opened_at": None,
                                          "completed_at": None}]
    assert "bought_not_started" in _reasons(db)[1]


def test_d_progress_on_a_lesson_unpublished_later_still_counts(db):
    """Codex P2: unpublishing a lesson keeps the learner's progress; the course
    still has a published lesson, so it is available but already started."""
    db.rows["course_lessons"].append({"id": "l-hidden", "course_id": COURSE, "is_published": False})
    db.rows["course_lesson_progress"] = [{"user_id": U_MINH, "lesson_id": "l-hidden", "opened_at": _ago(days=2),
                                          "completed_at": None}]
    assert "bought_not_started" not in _reasons(db)[1]


@pytest.mark.parametrize("source", ["admin_grant", "access_code", "class_conversion"])
def test_k_access_not_bought_is_not_raised(db, source):
    """HOLD 5c226da: only a confirmed purchase is "Mua khoá"."""
    db.rows["entitlements"] = [_ent("e1", P_ONLINE, COURSE, starts_days_ago=20, source=source, source_ref="x-1")]
    result, found = _reasons(db)
    assert "bought_not_started" not in found and result.sources_failed == []


def test_k_paid_order_versus_grant_side_by_side(db):
    db.rows["entitlements"] = [_ent("e1", P_ONLINE, COURSE, starts_days_ago=5),
                               _ent("g1", P_OTHER, OTHER_COURSE, starts_days_ago=9, source="admin_grant",
                                    source_ref="req-1")]
    assert _reasons(db)[1]["bought_not_started"] == "Mua khoá, chưa học: IELTS 6.5 online · 5 ngày"


def test_k_an_old_grant_does_not_pull_a_new_purchase_over_the_threshold(db):
    db.rows["entitlements"] = [_ent("g1", P_ONLINE, COURSE, starts_days_ago=30, source="admin_grant",
                                    source_ref="req-1"),
                               _ent("e1", P_ONLINE, COURSE, starts_days_ago=1)]
    assert "bought_not_started" not in _reasons(db)[1]
    db.rows["entitlements"][1] = _ent("e1", P_ONLINE, COURSE, starts_days_ago=4)
    assert _reasons(db)[1]["bought_not_started"].endswith("· 4 ngày")


def test_k_an_order_that_is_not_confirmed_is_not_raised(db):
    db.rows["enrollment_orders"] = _orders("e1", status="cancelled")
    assert "bought_not_started" not in _reasons(db)[1]
    db.rows["enrollment_orders"] = []
    assert "bought_not_started" not in _reasons(db)[1]


def test_k_a_renewal_confirmed_from_an_order_counts(db):
    renewal = {**_ent("e2", P_ONLINE, COURSE, starts_days_ago=6), "renews_entitlement_id": "e-old"}
    db.rows["entitlements"] = [renewal]
    assert _reasons(db)[1]["bought_not_started"].endswith("· 6 ngày")


def test_e_progress_on_another_course_does_not_count(db):
    db.rows["entitlements"].append(_ent("e2", P_OTHER, OTHER_COURSE, starts_days_ago=6))
    db.rows["course_lesson_progress"] = [{"user_id": U_MINH, "lesson_id": "l3", "opened_at": _ago(days=1)},
                                         {"user_id": U_LAN, "lesson_id": "l1", "opened_at": _ago(days=1)}]
    assert _reasons(db)[1]["bought_not_started"] == "Mua khoá, chưa học: IELTS 6.5 online · 4 ngày"


def test_f_a_course_without_a_published_lesson_is_skipped(db):
    db.rows["entitlements"] = [_ent("e1", P_EMPTY, EMPTY_COURSE, starts_days_ago=9)]
    result, found = _reasons(db)
    assert "bought_not_started" not in found and result.sources_failed == []


@pytest.mark.parametrize("table", ["entitlements", "enrollment_orders", "course_products", "course_lessons",
                                   "course_lesson_progress"])
def test_g_a_failed_read_names_the_source_and_keeps_other_reasons(db, table):
    db.fail.add(table)
    people = [_person(), {"key": "idle", "user_id": U_LAN, "has_account": True, "last_active_at": _ago(days=30)}]
    result = learner_attention.compute(people, dict(DEFAULTS), now=NOW, history={}, include_commerce=True)
    assert "course_access" in result.sources_failed
    assert result.unread == []
    assert result.reasons[U_MINH] == []
    assert [r["code"] for r in result.reasons["idle"]] == ["inactive"]


@pytest.mark.parametrize("code", ["PGRST205", "42P01"])
def test_g_tables_not_there_yet_read_as_no_course(db, monkeypatch, code):
    real = db.table

    class _Missing:
        def __getattr__(self, _name):
            return lambda *_a, **_k: self

        def execute(self):
            raise APIError({"message": "relation does not exist", "code": code})

    monkeypatch.setattr(db, "table", lambda name: _Missing() if name == "course_lessons" else real(name))
    result, found = _reasons(db)
    assert "bought_not_started" not in found and result.sources_failed == []


@pytest.mark.parametrize("stored", [0, 31, "3", None])
def test_h_an_out_of_range_stored_threshold_uses_the_default(monkeypatch, stored):
    values = ops_thresholds._resolve({"not_started_days": stored})
    assert values["not_started_days"] == 3


def test_i_teacher_and_class_summary_reads_never_get_it(db):
    _, found = _reasons(db, include_commerce=False)
    assert "bought_not_started" not in found
    # Default is off: callers that do not ask (teacher area, class summary) never compute it.
    result = learner_attention.compute([_person()], dict(DEFAULTS), now=NOW, history={})
    assert result.reasons[U_MINH] == [] and "course_access" not in result.sources_failed


def test_i_the_class_scoped_summary_has_no_purchase_reason(db):
    person = directory.resolve(f"u-{U_MINH}")
    out, _failed = directory.summary(person, dict(DEFAULTS), now=NOW, cohort_ids=frozenset())
    assert "Mua khoá" not in str(out)
    admin_out, _ = directory.summary(person, dict(DEFAULTS), now=NOW)
    assert "Mua khoá" not in str(admin_out)


def test_j_admin_list_and_profile_routes_answer_200_with_the_new_code(db):
    from fastapi.testclient import TestClient
    import main

    client = TestClient(main.app)
    listed = client.get("/admin/learners", headers={"Authorization": "Bearer x"})
    assert listed.status_code == 200, listed.text
    row = next(r for r in listed.json()["items"] if r["ref"] == f"u-{U_MINH}")
    assert {"code": "bought_not_started", "text": "Mua khoá, chưa học: IELTS 6.5 online · 4 ngày"} in row["attention"]
    filtered = client.get("/admin/learners", params={"attention": "any"}, headers={"Authorization": "Bearer x"})
    assert filtered.status_code == 200 and f"u-{U_MINH}" in {r["ref"] for r in filtered.json()["items"]}

    overview = client.get(f"/admin/learners/u-{U_MINH}/overview", headers={"Authorization": "Bearer x"})
    assert overview.status_code == 200, overview.text
    alerts = overview.json()["alerts"]
    assert {"code": "bought_not_started", "text": "Mua khoá, chưa học: IELTS 6.5 online · 4 ngày",
            "action": "Xem khoá và quyền"} in alerts["open"]
    assert "bought_not_started" not in alerts["checked_off"]


def test_j_profile_says_undecided_when_the_read_failed(db):
    db.fail.add("entitlements")
    out = asyncio.run(profile_mod.get_learner_overview(f"u-{U_MINH}", "Bearer x"))
    assert "bought_not_started" in out["alerts"]["undecided"]
    assert "bought_not_started" not in out["alerts"]["checked_off"]
    assert "course_access" in out["sources_failed"]


def test_k_a_confirmed_order_received_as_zero_is_not_a_purchase(db):
    """HOLD 46347a0: received_vnd = 0 is an explicit "no money"; NULL is "amount
    not written down" and still a purchase; a real amount is a purchase."""
    db.rows["entitlements"] = [_ent("e1", P_ONLINE, COURSE, starts_days_ago=5),
                               _ent("e2", P_OTHER, OTHER_COURSE, starts_days_ago=6)]
    db.rows["enrollment_orders"] = [*_orders("e1", received_vnd=0), *_orders("e2", received_vnd=1990000)]
    assert _reasons(db)[1]["bought_not_started"] == "Mua khoá, chưa học: Writing nền tảng · 6 ngày"
    db.rows["enrollment_orders"] = [*_orders("e1", received_vnd=None), *_orders("e2", received_vnd=0)]
    assert _reasons(db)[1]["bought_not_started"] == "Mua khoá, chưa học: IELTS 6.5 online · 5 ngày"
