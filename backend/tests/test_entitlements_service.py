"""COURSEACCESS-0055 T003 — services/entitlements.py (plan 5.4)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock

import pytest

from services import entitlements as ent

NOW = datetime.now(timezone.utc)
COURSE = "11111111-1111-1111-1111-111111111111"
OTHER_COURSE = "22222222-2222-2222-2222-222222222222"
ONLINE = {"id": "p-online", "course_id": COURSE, "kind": "online", "features": ["speaking", "writing"],
          "review_mode": "ai_instant", "status": "open", "slug": "ielts-6", "title": "IELTS 6.0"}
CLASS = {"id": "p-class", "course_id": COURSE, "kind": "class", "features": ["writing"],
         "review_mode": "teacher_review", "status": "draft", "slug": "lop-6", "title": "Lớp 6.0"}


def _row(product, *, status="active", starts=-10, expires=20, credits_expire=None, review_mode=None, rid="e1",
         source="enrollment_order"):
    return {"id": rid, "product_id": product["id"], "course_id": product["course_id"], "source": source,
            "status": status, "starts_at": (NOW + timedelta(days=starts)).isoformat(),
            "expires_at": None if expires is None else (NOW + timedelta(days=expires)).isoformat(),
            "credits_expire_at": None if credits_expire is None else (NOW + timedelta(days=credits_expire)).isoformat(),
            "credits_closed_at": None, "review_mode": review_mode}


def _patch(monkeypatch, rows=(), products=(ONLINE, CLASS), memberships=(), codes=()):
    monkeypatch.setattr(ent, "fetch_entitlement_rows", lambda uid: list(rows))
    by_id = {p["id"]: p for p in products}
    monkeypatch.setattr(ent, "fetch_products", lambda ids: {i: by_id[i] for i in set(ids) if i in by_id})
    monkeypatch.setattr(ent, "fetch_membership_course_ids", lambda uid: list(memberships))
    monkeypatch.setattr(ent, "fetch_legacy_code_rows", lambda uid: list(codes))


def test_build_access_merges_three_sources_without_duplicate_class_rows():
    rows = [_row(ONLINE), _row(CLASS, rid="e2", source="class_conversion", expires=None)]
    codes = [{"id": "c1", "permissions": ["practice_part", "writing"], "expires_at": None}]
    items = ent.build_access(rows, {"p-online": ONLINE, "p-class": CLASS}, [COURSE, OTHER_COURSE], codes, NOW)
    sources = [(i.source, i.course_id) for i in items]
    # The cohort of COURSE is not listed again: an entitlements row exists for it.
    assert sources == [("enrollment_order", COURSE), ("class_conversion", COURSE),
                       ("class_membership", OTHER_COURSE), ("legacy_access_code", None)]
    assert items[-1].features == ("speaking", "writing") and items[-1].expires_at is None
    assert items[0].review_mode == "ai_instant" and items[1].review_mode == "teacher_review"


def test_entitlement_state_is_derived_from_expiry():
    assert ent.entitlement_state(_row(ONLINE, expires=1), NOW) == "active"
    assert ent.entitlement_state({"status": "active", "expires_at": NOW.isoformat()}, NOW) == "expired"
    assert ent.entitlement_state(_row(ONLINE, status="revoked"), NOW) == "revoked"
    assert ent.entitlement_state(_row(ONLINE, expires=None), NOW) == "active"


def _vn(day, hour, minute=0, second=0, month=11):
    return datetime(2026, month, day, hour, minute, second, tzinfo=timezone(timedelta(hours=7))).astimezone(timezone.utc)


@pytest.mark.parametrize("now, left", [
    (_vn(1, 0), 30), (_vn(1, 10), 30), (_vn(1, 23, 59), 30),  # opened on 1/11, whatever the hour
    (_vn(2, 0, 1), 29),
    (_vn(30, 12), 1), (_vn(30, 23, 59), 1),                   # the day before the last one
    (_vn(1, 0, 1, month=12), 1), (_vn(1, 23, 59, 58, month=12), 1),  # last day: still open, so never 0
    (_vn(1, 23, 59, 59, month=12), 0), (_vn(2, 9, month=12), 0),
])
def test_days_left_of_a_30_day_course_that_ends_at_the_end_of_the_day(now, left):
    assert ent.days_left(_vn(1, 23, 59, 59, month=12), now) == left


def test_days_left_counts_calendar_days_for_an_expiry_in_the_middle_of_a_day():
    expiry = _vn(20, 15)
    assert ent.days_left(expiry, _vn(18, 9)) == 2   # 2 days and 6 hours: was 3
    assert ent.days_left(expiry, _vn(18, 23)) == 2
    assert ent.days_left(expiry, _vn(19, 23)) == 1
    assert ent.days_left(expiry, _vn(20, 14, 59)) == 1
    assert ent.days_left(expiry, expiry) == 0


def test_days_left_changes_at_midnight_in_vietnam():
    expiry = _vn(20, 23, 59, 59)
    assert ent.days_left(expiry, _vn(10, 23, 59)) - ent.days_left(expiry, _vn(11, 0, 1)) == 1


def test_days_left_of_an_expiry_at_the_end_of_time_does_not_overflow():
    far = datetime(9999, 12, 31, 23, 59, 59, tzinfo=timezone.utc)
    assert ent.days_left(far, NOW) > 2_900_000


def test_days_left_is_none_without_an_expiry():
    assert ent.days_left(None, NOW) is None


def test_can_renew_three_cases_and_guards():
    def renew(**kw):
        args = dict(product=ONLINE, state="active", expires_at=NOW + timedelta(days=90), has_open_order=False,
                    window_days=30, now=NOW)
        return ent.can_renew(**{**args, **kw})

    assert renew() is False                                            # many days left
    assert renew(expires_at=NOW + timedelta(days=30)) is True          # inside the window
    assert renew(expires_at=NOW + timedelta(days=5), has_open_order=True) is False
    assert renew(state="expired", expires_at=NOW - timedelta(days=1)) is True
    assert renew(state="expired", product={**ONLINE, "status": "closed"}) is False
    assert renew(state="expired", product=CLASS) is False
    assert renew(state="revoked") is False


def test_has_ever_had_online_course_counts_expired_and_revoked(monkeypatch):
    _patch(monkeypatch, rows=[_row(ONLINE, expires=-5)])
    assert ent.has_ever_had_online_course("u") is True
    _patch(monkeypatch, rows=[_row(ONLINE, status="revoked")])
    assert ent.has_ever_had_online_course("u") is True
    _patch(monkeypatch, rows=[_row(CLASS)])
    assert ent.has_ever_had_online_course("u") is False
    _patch(monkeypatch, rows=[])
    assert ent.has_ever_had_online_course("u") is False


def test_has_ever_had_online_course_raises_on_read_error(monkeypatch):
    def boom(uid):
        raise RuntimeError("db down")
    monkeypatch.setattr(ent, "fetch_entitlement_rows", boom)
    with pytest.raises(RuntimeError):
        ent.has_ever_had_online_course("u")


def test_legacy_class_member_has_access_but_no_entitlement(monkeypatch):
    _patch(monkeypatch, memberships=[COURSE])
    assert ent.has_course_access("u", COURSE) is True
    assert ent.has_course_entitlement("u", COURSE) is False
    assert ent.has_course_access("u", OTHER_COURSE) is False


def test_has_course_entitlement_only_active_rows_and_kinds(monkeypatch):
    _patch(monkeypatch, rows=[_row(CLASS, expires=-1)])
    assert ent.has_course_entitlement("u", COURSE) is False
    _patch(monkeypatch, rows=[_row(CLASS)])
    assert ent.has_course_entitlement("u", COURSE) is True
    assert ent.has_course_entitlement("u", COURSE, kinds=["class", "repractice"]) is True
    assert ent.has_course_entitlement("u", COURSE, kinds=["online"]) is False
    # CR L1 on 37de4c62: a renewal or scheduled grant that starts later is not
    # an entitlement yet, like has_course_access.
    _patch(monkeypatch, rows=[_row(CLASS, starts=2, expires=40)])
    assert ent.has_course_entitlement("u", COURSE) is False


def test_has_course_access_ignores_expired_and_not_started(monkeypatch):
    _patch(monkeypatch, rows=[_row(ONLINE, expires=-1)])
    assert ent.has_course_access("u", COURSE) is False
    _patch(monkeypatch, rows=[_row(ONLINE, starts=2, expires=40)])
    assert ent.has_course_access("u", COURSE) is False


def test_a_live_membership_still_opens_the_course_beside_an_ended_entitlement(monkeypatch):
    """D-235 / Codex P2 on #2571: ``build_access`` only hides the derived
    membership row when an active, started entitlement exists for the course;
    beside an expired or not-yet-started entitlement, ``list_access`` keeps
    both rows and ``has_course_access`` remains True."""
    for row in (_row(CLASS, expires=-1), _row(CLASS, starts=2, expires=40)):
        _patch(monkeypatch, rows=[row], memberships=[COURSE])
        assert ent.has_course_access("u", COURSE) is True
        # D-235 contract change: non-live (expired / future) entitlement no longer hides class_membership.
        assert [i.source for i in ent.list_access("u") if i.course_id == COURSE] == [
            row["source"], "class_membership",
        ]
    _patch(monkeypatch, rows=[_row(CLASS, expires=-1)])
    assert ent.has_course_access("u", COURSE) is False


def test_build_access_keeps_live_class_unless_active_started_entitlement():
    # (1) active & started entitlement + class membership -> 1 row (deduplicated)
    active_items = ent.build_access([_row(ONLINE, starts=-1, expires=10)], {"p-online": ONLINE}, [COURSE], [], NOW)
    assert [(i.source, i.status) for i in active_items] == [("enrollment_order", "active")]

    # (2) expired entitlement + class membership -> 2 rows, class membership is active
    expired_items = ent.build_access([_row(ONLINE, expires=-1)], {"p-online": ONLINE}, [COURSE], [], NOW)
    assert [(i.source, i.status) for i in expired_items] == [
        ("enrollment_order", "expired"),
        ("class_membership", "active"),
    ]

    # (3) revoked entitlement + class membership -> 2 rows
    revoked_items = ent.build_access([_row(ONLINE, status="revoked")], {"p-online": ONLINE}, [COURSE], [], NOW)
    assert [(i.source, i.status) for i in revoked_items] == [
        ("enrollment_order", "revoked"),
        ("class_membership", "active"),
    ]

    # (4) future starts_at entitlement + class membership -> 2 rows
    future_items = ent.build_access([_row(ONLINE, starts=2, expires=40)], {"p-online": ONLINE}, [COURSE], [], NOW)
    assert [(i.source, i.status) for i in future_items] == [
        ("enrollment_order", "active"),
        ("class_membership", "active"),
    ]


def test_build_my_courses_includes_active_class_beside_expired_entitlement():
    from routers import me_access

    items = ent.build_access([_row(ONLINE, expires=-1)], {"p-online": ONLINE}, [COURSE], [], NOW)
    courses = {COURSE: {"id": COURSE, "code": "IELTS-6", "name": "IELTS 6.0"}}
    payload = me_access.build_my_courses(items, {"items": [], "total": 0}, courses, {}, NOW)
    assert [(row["source"], row["state"]) for row in payload["items"]] == [
        ("enrollment_order", "expired"),
        ("class_membership", "active"),
    ]


def test_build_my_courses_adds_features_to_every_row_and_keeps_the_old_keys():
    """ACCOUNT-LEGACY-CODE-LABEL-1 (D-259): a legacy code row names the skills it
    opens, a product row carries its own list, and no earlier key changes."""
    from routers import me_access

    codes = [{"id": "c1", "permissions": ["practice_part", "writing"], "expires_at": None}]
    items = ent.build_access([_row(ONLINE, expires=20)], {"p-online": ONLINE}, [], codes, NOW)
    courses = {COURSE: {"id": COURSE, "code": "IELTS-6", "name": "IELTS 6.0"}}
    payload = me_access.build_my_courses(items, {"items": [], "total": 0}, courses, {}, NOW)
    by_source = {row["source"]: row for row in payload["items"]}

    legacy = by_source["legacy_access_code"]
    assert legacy["features"] == ["speaking", "writing"]
    assert isinstance(legacy["features"], list)
    assert by_source["enrollment_order"]["features"] == ["speaking", "writing"]   # from the product (ONLINE)
    for row in payload["items"]:
        assert {"course_code", "product_slug", "title", "short_title", "kind", "source", "state", "starts_at",
                "expires_at", "days_left", "review_mode", "can_renew", "renew_order_code", "credits",
                "features"} <= set(row)
    assert legacy["kind"] is None and legacy["state"] == "active" and legacy["title"] is None


def test_build_my_courses_features_follow_the_item_for_a_product_row():
    from routers import me_access

    item = ent.AccessItem(course_id=COURSE, product_id="p-online", kind="online", source="enrollment_order",
                          starts_at=NOW - timedelta(days=1), expires_at=NOW + timedelta(days=20), status="active",
                          review_mode="ai_instant", features=("writing", "speaking"), entitlement_id="e1",
                          product=ONLINE)
    payload = me_access.build_my_courses([item], {"items": [], "total": 0}, {}, {}, NOW)
    assert payload["items"][0]["features"] == ["writing", "speaking"]
    assert payload["items"][0]["title"] == "IELTS 6.0" and payload["items"][0]["kind"] == "online"


def test_resolve_review_mode(monkeypatch):
    _patch(monkeypatch, rows=[_row(ONLINE, credits_expire=30)])
    assert ent.resolve_review_mode("u", context={"writing_assignment_id": "w"}) == "legacy"
    assert ent.resolve_review_mode("u", context={"class_assignment_item_id": "i"}) == "legacy"
    assert ent.resolve_review_mode("u") == "ai_instant"
    # The row's override wins over the product.
    _patch(monkeypatch, rows=[_row(ONLINE, review_mode="teacher_review")])
    assert ent.resolve_review_mode("u") == "teacher_review"
    # The usable Writing entitlement whose credits lapse first decides.
    online2 = {**ONLINE, "id": "p-online2", "review_mode": "teacher_review"}
    _patch(monkeypatch, rows=[_row(ONLINE, expires=60, rid="late"), _row(online2, expires=10, rid="soon")],
           products=(ONLINE, online2))
    assert ent.resolve_review_mode("u") == "teacher_review"
    assert ent.resolve_review_mode("u", entitlement_id="late") == "ai_instant"
    # No usable Writing entitlement: the review flow of today.
    _patch(monkeypatch, rows=[_row(ONLINE, expires=-1)])
    assert ent.resolve_review_mode("u") == "legacy"


def test_legacy_code_rows_fail_closed_and_skip_product_codes(monkeypatch):
    client = MagicMock()

    def table(name):
        t = MagicMock()
        if name == "user_code_assignments":
            t.select.return_value.eq.return_value.execute.return_value.data = [
                {"code_id": "c-legacy", "is_active": True}, {"code_id": "c-product", "is_active": True}]
        else:
            t.select.return_value.in_.return_value.execute.return_value.data = [
                {"id": "c-legacy", "permissions": ["writing"], "is_revoked": False, "is_active": True,
                 "expires_at": None, "product_id": None},
                {"id": "c-product", "permissions": ["writing"], "is_revoked": False, "is_active": True,
                 "expires_at": None, "product_id": "p-class"}]
            t.select.return_value.eq.return_value.execute.return_value.data = []
        return t

    client.table.side_effect = table
    monkeypatch.setattr(ent, "supabase_admin", client)
    assert [r["id"] for r in ent.fetch_legacy_code_rows("u")] == ["c-legacy"]

    broken = MagicMock()
    broken.table.return_value.select.return_value.eq.return_value.execute.side_effect = RuntimeError("down")
    monkeypatch.setattr(ent, "supabase_admin", broken)
    with pytest.raises(RuntimeError):
        ent.fetch_legacy_code_rows("u")
