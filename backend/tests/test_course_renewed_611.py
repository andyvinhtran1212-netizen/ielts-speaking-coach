"""Mục 611 (D-722): COURSE-RENEWED-TWO-ROWS-1.

Covers:
- `entitlements.has_later_entitlement` & `build_my_courses` `can_renew` across:
  single term, early renewal, re-buy after expiry, revoked renewal, unlimited
  future term, different courses, and two products of the same `course_id`;
- `course_learner._access_verdict` (latest unrevoked active term + expired
  path with future/revoked renewal);
- `student_course.build_online` + `assemble_course`: single merged row per
  online `course_code`, running credits only, `next_starts_at` / `next_credits`,
  two running terms summed, future-only term, unlimited latest term, pending
  order carried from any term, `class`/`repractice` untouched, and
  `other_products` excluding every owned slug of the course;
- Today banner (`student_today.derive_banner`) unchanged across all 4 cases.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from routers import course_learner
from routers import me_access
from services import entitlements as ent
from services import student_course as sc
from services import student_today as st

NOW = datetime(2027, 2, 1, 3, 0, tzinfo=timezone.utc)


def _iso(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _prod(pid: str, cid: str, slug: str, *, kind: str = "online", status: str = "open", title: str = "Writing 6.5"):
    return {
        "id": pid,
        "course_id": cid,
        "slug": slug,
        "kind": kind,
        "title": title,
        "short_title": title,
        "features": ["writing"],
        "review_mode": "ai_instant",
        "status": status,
        "is_public": True,
        "archived_at": None,
    }


def _access_item(
    eid: str,
    cid: str,
    pid: str,
    *,
    slug: str = "writing-65",
    status: str = "active",
    starts_at: datetime | None = None,
    expires_at: datetime | None = None,
    kind: str = "online",
    title: str = "Writing 6.5",
) -> ent.AccessItem:
    return ent.AccessItem(
        course_id=cid,
        product_id=pid,
        kind=kind,
        source="enrollment_order",
        starts_at=starts_at,
        expires_at=expires_at,
        status=status,
        review_mode="ai_instant",
        features=("writing",),
        credits_usable_until=expires_at,
        entitlement_id=eid,
        product=_prod(pid, cid, slug, kind=kind, title=title),
    )


def _courses_map(cid: str = "c-w", code: str = "W-65", name: str = "Writing 6.5"):
    return {cid: {"id": cid, "code": code, "name": name}}


def _bal(entries):
    return {
        "total": sum(b for _eid, _pid, b, _sf in entries),
        "items": [
            {
                "entitlement_id": eid,
                "product_id": pid,
                "product_kind": "online",
                "balance": b,
                "usable_from": _iso(sf),
                "usable_until": None,
                "carry_balance": 0,
                "carry_expires_at": None,
            }
            for eid, pid, b, sf in entries
        ],
    }


def test_build_my_courses_can_renew_across_four_core_cases():
    exp_5d = NOW + timedelta(days=5)
    exp_95d = NOW + timedelta(days=95)
    expired_2d = NOW - timedelta(days=2)
    courses = {**_courses_map("c-w", "W-65"), **_courses_map("c-r", "R-65", "Reading 6.5")}

    # 1) Single term inside renew window -> can_renew True.
    single = _access_item("e1", "c-w", "p-w", starts_at=NOW - timedelta(days=85), expires_at=exp_5d)
    other_course = _access_item("er", "c-r", "p-r", slug="reading-65", starts_at=NOW - timedelta(days=85), expires_at=exp_5d)
    res_single = me_access.build_my_courses([single, other_course], _bal([("e1", "p-w", 3, single.starts_at)]), courses, {}, NOW)
    by_code = {r["course_code"]: r for r in res_single["items"]}
    assert by_code["W-65"]["can_renew"] is True
    assert by_code["R-65"]["can_renew"] is True

    # 2) Early renewal (old 5d + future 95d) -> both False; other course untouched (True).
    future = _access_item("e2", "c-w", "p-w", starts_at=exp_5d, expires_at=exp_95d)
    res_early = me_access.build_my_courses([single, future, other_course], _bal([]), courses, {}, NOW)
    assert [r["can_renew"] for r in res_early["items"]] == [False, False, True]

    # 3) Re-buy after expiry (expired + active) -> both False.
    old_exp = _access_item("e0", "c-w", "p-w", status="expired", starts_at=NOW - timedelta(days=92), expires_at=expired_2d)
    rebuy = _access_item("e3", "c-w", "p-w", starts_at=expired_2d, expires_at=NOW + timedelta(days=88))
    res_rebuy = me_access.build_my_courses([old_exp, rebuy], _bal([]), courses, {}, NOW)
    assert [r["can_renew"] for r in res_rebuy["items"]] == [False, False]

    # 4) Renewal revoked -> old term can_renew returns to True.
    revoked_new = _access_item("e4", "c-w", "p-w", status="revoked", starts_at=exp_5d, expires_at=exp_95d)
    res_revoked = me_access.build_my_courses([single, revoked_new], _bal([]), courses, {}, NOW)
    assert res_revoked["items"][0]["can_renew"] is True
    assert res_revoked["items"][1]["can_renew"] is False


def test_has_later_entitlement_handles_unlimited_and_two_products_same_course():
    old = _access_item("e1", "c-w", "p-w-v1", slug="writing-v1", status="expired", expires_at=NOW - timedelta(days=1))
    unlimited = _access_item("e2", "c-w", "p-w-v2", slug="writing-v2", status="active", expires_at=None)
    assert ent.has_later_entitlement([old, unlimited], old) is True
    assert ent.has_later_entitlement([old, unlimited], unlimited) is False

    res = me_access.build_my_courses([old, unlimited], _bal([]), _courses_map(), {}, NOW)
    assert [r["can_renew"] for r in res["items"]] == [False, False]


def test_course_learner_access_verdict_picks_latest_active_and_respects_later_term(monkeypatch):
    exp_5d = NOW + timedelta(days=5)
    exp_95d = NOW + timedelta(days=95)
    old_active = _access_item("e1", "c-w", "p-w", starts_at=NOW - timedelta(days=85), expires_at=exp_5d)
    future_active = _access_item("e2", "c-w", "p-w", starts_at=exp_5d, expires_at=exp_95d)

    monkeypatch.setattr(ent, "has_course_access", lambda _u, _c: True)
    monkeypatch.setattr(ent, "list_access", lambda _u: [old_active, future_active])
    verdict = course_learner._access_verdict("u1", "c-w")
    assert verdict["ok"] is True
    assert verdict["item"].entitlement_id == "e2"
    assert verdict["item"].expires_at == exp_95d

    # Expired + unrevoked future term -> can_renew False
    old_exp = _access_item("e0", "c-w", "p-w", status="expired", expires_at=NOW - timedelta(days=1))
    monkeypatch.setattr(ent, "has_course_access", lambda _u, _c: False)
    monkeypatch.setattr(ent, "fetch_open_orders", lambda _u: {})
    monkeypatch.setattr(ent, "list_access", lambda _u: [old_exp, future_active])
    v_future = course_learner._access_verdict("u1", "c-w")
    assert v_future == {"ok": False, "expired": True, "can_renew": False}

    # Expired + revoked future term -> can_renew True
    revoked_future = _access_item("e3", "c-w", "p-w", status="revoked", starts_at=exp_5d, expires_at=exp_95d)
    monkeypatch.setattr(ent, "list_access", lambda _u: [old_exp, revoked_future])
    v_revoked = course_learner._access_verdict("u1", "c-w")
    assert v_revoked == {"ok": False, "expired": True, "can_renew": True}


def test_build_online_merges_early_renewal_sums_only_running_and_preserves_repractice(monkeypatch):
    monkeypatch.setattr(sc, "_lesson_progress_for", lambda _u, _c: None)
    exp_5d = NOW + timedelta(days=5)
    exp_95d = NOW + timedelta(days=95)
    raw = {
        "items": [
            {
                "course_code": "W-65", "product_slug": "w-v1", "title": "Writing 6.5",
                "kind": "online", "state": "active",
                "starts_at": _iso(NOW - timedelta(days=85)), "expires_at": _iso(exp_5d),
                "days_left": 5, "can_renew": False, "renew_order_code": None,
                "credits": {"balance": 3},
            },
            {
                "course_code": "W-65", "product_slug": "w-v2", "title": "Writing 6.5",
                "kind": "online", "state": "active",
                "starts_at": _iso(exp_5d), "expires_at": _iso(exp_95d),
                "days_left": 95, "can_renew": False, "renew_order_code": "ORD-1",
                "credits": {"balance": 40},
            },
            {
                "course_code": "W-65", "product_slug": "w-v1", "title": "Writing 6.5",
                "kind": "online", "state": "expired",
                "starts_at": _iso(NOW - timedelta(days=180)), "expires_at": _iso(NOW - timedelta(days=90)),
                "days_left": 0, "can_renew": False, "renew_order_code": None,
                "credits": {"balance": 0},
            },
            {
                "course_code": "CLS-1", "product_slug": "cls", "title": "Lớp IELTS",
                "kind": "repractice", "state": "active",
                "starts_at": None, "expires_at": None,
            },
        ],
    }
    res = sc.assemble_course(
        {
            "online": raw,
            "other_products": [
                {"slug": "w-v2", "title": "Writing v2", "status": "open", "expected_open_on": None},
                {"slug": "r-v1", "title": "Reading v1", "status": "open", "expected_open_on": None},
            ],
            "class": None,
            "assigned_open": (0, False),
        },
        user_id="u1",
        now=NOW,
    )
    assert len(res["online"]) == 1
    row = res["online"][0]
    assert row["course_code"] == "W-65"
    assert row["state"] == "active"
    assert row["days_left"] == 95
    assert row["credits_left"] == 3  # running only, NOT 43
    assert row["next_starts_at"] == _iso(exp_5d)
    assert row["next_credits"] == 40
    assert row["credits_left"] + row["next_credits"] == 43  # matches /account total
    assert row["can_renew"] is False
    assert row["renew_order_code"] == "ORD-1"
    assert [p["slug"] for p in res["other_products"]] == ["r-v1"]  # w-v2 owned, excluded

    # Class repractice stays separate.
    built = sc.build_online("u1", raw, now=NOW)
    assert built["repractice"] == [{"course_code": "CLS-1", "title": "Lớp IELTS"}]


def test_build_online_two_running_terms_future_only_and_unlimited(monkeypatch):
    monkeypatch.setattr(sc, "_lesson_progress_for", lambda _u, _c: None)
    raw = {
        "items": [
            {
                "course_code": "TWO", "product_slug": "two", "title": "Two",
                "kind": "online", "state": "active",
                "starts_at": _iso(NOW - timedelta(days=20)), "expires_at": _iso(NOW + timedelta(days=10)),
                "days_left": 10, "can_renew": False, "credits": {"balance": 5},
            },
            {
                "course_code": "TWO", "product_slug": "two", "title": "Two",
                "kind": "online", "state": "active",
                "starts_at": _iso(NOW - timedelta(days=5)), "expires_at": _iso(NOW + timedelta(days=25)),
                "days_left": 25, "can_renew": False, "credits": {"balance": 8},
            },
            {
                "course_code": "FUT", "product_slug": "fut", "title": "Future Only",
                "kind": "online", "state": "active",
                "starts_at": _iso(NOW + timedelta(days=5)), "expires_at": _iso(NOW + timedelta(days=95)),
                "days_left": 95, "can_renew": False, "credits": {"balance": 40},
            },
            {
                "course_code": "UNL", "product_slug": "unl", "title": "Unlimited",
                "kind": "online", "state": "active",
                "starts_at": _iso(NOW - timedelta(days=10)), "expires_at": None,
                "days_left": None, "can_renew": False, "credits": {"balance": 12},
            },
        ],
    }
    out = sc.build_online("u1", raw, now=NOW)
    by_code = {r["course_code"]: r for r in out["online"]}
    assert by_code["TWO"]["credits_left"] == 13
    assert by_code["TWO"]["days_left"] == 25
    assert by_code["FUT"]["starts_at"] == _iso(NOW + timedelta(days=5))
    assert by_code["FUT"]["days_left"] is None
    assert by_code["FUT"]["credits_left"] is None
    assert by_code["FUT"]["can_renew"] is False
    assert by_code["UNL"]["expires_at"] is None
    assert by_code["UNL"]["days_left"] is None
    assert [r["course_code"] for r in out["online"]] == ["TWO", "UNL", "FUT"]


def test_today_banner_unchanged_across_four_cases():
    exp_5d = NOW + timedelta(days=5)
    exp_95d = NOW + timedelta(days=95)
    expired_2d = NOW - timedelta(days=2)
    courses = _courses_map("c-w", "W-65")

    single = _access_item("e1", "c-w", "p-w", starts_at=NOW - timedelta(days=85), expires_at=exp_5d)
    assert st.derive_banner(
        "learning", me_access.build_my_courses([single], _bal([]), courses, {}, NOW)["items"], None, [],
    ) == "expiring"

    future = _access_item("e2", "c-w", "p-w", starts_at=exp_5d, expires_at=exp_95d)
    assert st.derive_banner(
        "learning", me_access.build_my_courses([single, future], _bal([]), courses, {}, NOW)["items"], None, [],
    ) is None

    old_exp = _access_item("e0", "c-w", "p-w", status="expired", starts_at=NOW - timedelta(days=92), expires_at=expired_2d)
    rebuy = _access_item("e3", "c-w", "p-w", starts_at=expired_2d, expires_at=NOW + timedelta(days=88))
    assert st.derive_banner(
        "learning", me_access.build_my_courses([old_exp, rebuy], _bal([]), courses, {}, NOW)["items"], None, [],
    ) is None

    revoked_new = _access_item("e4", "c-w", "p-w", status="revoked", starts_at=exp_5d, expires_at=exp_95d)
    assert st.derive_banner(
        "learning", me_access.build_my_courses([single, revoked_new], _bal([]), courses, {}, NOW)["items"], None, [],
    ) == "expiring"
