"""COURSE-EXPIRING-EMAIL-1 (D-356) — "your course expires soon" letters.

``services.course_expiry_mail`` queues the 7-day and 1-day letters from the
enrollment sweep; ``services.learner_email`` checks them again at send time
and renders them. Everything runs against the in-memory fake database."""

from __future__ import annotations

import asyncio
import json
import re
from pathlib import Path
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from postgrest.exceptions import APIError

from services import course_expiry_mail as cem
from services import learner_email as le
from tests._commerce_fake_db import FakeDB, _Query

NOW = datetime(2026, 12, 19, 14, 0, tzinfo=timezone.utc)  # 21:00 in Vietnam
USER = {"id": "u1", "email": "minhanh@example.com", "display_name": "Minh Anh"}
ONLINE = {"id": "p-online", "slug": "writing-online", "title": "Writing online", "kind": "online"}
CLASS = {"id": "p-class", "slug": "lop-thu-bay", "title": "Lớp thứ Bảy", "kind": "class"}
FORBIDDEN = re.compile(r"\b(bảo lưu|gia hạn|hoàn tiền|hoàn học phí|mua|bán|giá|em)\b", re.IGNORECASE)


class _UniqueQuery(_Query):
    def execute(self):
        if self._insert is not None and self._table == "learner_email_outbox":
            key = self._insert.get("dedupe_key")
            if any(r.get("dedupe_key") == key for r in self._db.tables.get(self._table, [])):
                raise APIError({"code": "23505", "message": "duplicate key value violates unique constraint"})
        if self._table in self._db.missing:
            raise APIError({"code": "PGRST205", "message": f"Could not find the table 'public.{self._table}'"})
        return super().execute()


class UniqueDB(FakeDB):
    """FakeDB plus the outbox's UNIQUE (dedupe_key) and missing tables."""

    def __init__(self, tables):
        super().__init__(tables=tables)
        self.missing: set[str] = set()

    def table(self, name):
        return _UniqueQuery(self, name)


def _ent(eid, *, user="u1", product="p-online", left=timedelta(days=5), age=timedelta(days=25),
         status="active", credits_expire_at=None):
    return {"id": eid, "user_id": user, "product_id": product, "status": status,
            "starts_at": (NOW - age).isoformat(), "expires_at": (NOW + left).isoformat(),
            "credits_expire_at": credits_expire_at}


@pytest.fixture
def db(monkeypatch):
    fake = UniqueDB({
        "entitlements": [],
        "course_products": [dict(ONLINE), dict(CLASS)],
        "account_deletion_requests": [],
        "learner_email_outbox": [],
        "users": [dict(USER)],
    })
    monkeypatch.setattr(cem, "supabase_admin", fake)
    monkeypatch.setattr(le, "supabase_admin", fake)
    return fake


def _outbox(db):
    return db.tables["learner_email_outbox"]


# ── Marks (DoD 9) ────────────────────────────────────────────────────────────


@pytest.mark.parametrize("left, age, expected", [
    (timedelta(days=6), timedelta(days=20), "7d"),          # ≤7 days, >1 day → 7d
    (timedelta(days=7), timedelta(days=20), "7d"),          # exactly 7 days still 7d
    (timedelta(days=7, minutes=1), timedelta(days=20), None),
    (timedelta(hours=30), timedelta(days=20), "7d"),
    (timedelta(hours=23), timedelta(days=20), "1d"),        # ≤1 day → 1d, never a late 7d
    (timedelta(days=1), timedelta(days=20), "1d"),
    (timedelta(seconds=-1), timedelta(days=20), None),      # already ended
    (timedelta(0), timedelta(days=20), None),
    (timedelta(days=5), timedelta(hours=23), None),         # started <24 h ago → no 7d
    (timedelta(hours=10), timedelta(hours=2), "1d"),        # a fresh grant still gets the 1d
])
def test_mark_for(left, age, expected):
    assert cem.mark_for(NOW - age, NOW + left, NOW) == expected


def test_dedupe_key_uses_the_exact_vietnam_time_of_the_end():
    # 18:30 UTC on 23/12 is 01:30 on 24/12 in Vietnam.
    end = datetime(2026, 12, 23, 18, 30, tzinfo=timezone.utc)
    assert cem.dedupe_key("e1", end, "7d") == "course_expiring:e1:2026-12-24T01:30:00:7d"
    assert cem.dedupe_key("e1", end + timedelta(hours=3), "7d") != cem.dedupe_key("e1", end, "7d")


# ── Enqueue ──────────────────────────────────────────────────────────────────


def test_queues_one_7d_letter_without_an_email_in_the_payload(db):
    db.tables["entitlements"].append(_ent("e1", credits_expire_at=(NOW + timedelta(days=3)).isoformat()))
    summary = cem.enqueue(500, NOW)
    assert (summary.candidates, summary.queued, summary.duplicate, summary.skipped) == (1, 1, 0, 0)
    (row,) = _outbox(db)
    assert row["user_id"] == "u1" and row["template"] == "course_expiring"
    expected_end = (NOW + timedelta(days=5)).astimezone(le.VIETNAM_TIME).strftime("%Y-%m-%dT%H:%M:%S")
    assert row["dedupe_key"] == f"course_expiring:e1:{expected_end}:7d"
    assert row["payload"]["mark"] == "7d" and row["payload"]["product_slug"] == "writing-online"
    assert "@" not in json.dumps(row["payload"]) and "email" not in json.dumps(row["payload"]).lower()


def test_a_second_run_hits_the_unique_key_and_stays_green(db):
    db.tables["entitlements"].append(_ent("e1"))
    cem.enqueue(500, NOW)
    again = cem.enqueue(500, NOW + timedelta(minutes=5))
    assert (again.queued, again.duplicate) == (0, 1)
    assert len(_outbox(db)) == 1


def test_the_1d_letter_follows_the_7d_one(db):
    db.tables["entitlements"].append(_ent("e1", left=timedelta(days=3)))
    cem.enqueue(500, NOW)
    cem.enqueue(500, NOW + timedelta(days=2, hours=1))
    assert [r["payload"]["mark"] for r in _outbox(db)] == ["7d", "1d"]


def test_an_extension_earns_new_letters(db):
    db.tables["entitlements"].append(_ent("e1", left=timedelta(days=2)))
    cem.enqueue(500, NOW)
    db.tables["entitlements"][0]["expires_at"] = (NOW + timedelta(days=6)).isoformat()
    summary = cem.enqueue(500, NOW + timedelta(minutes=5))
    assert summary.queued == 1 and len({r["dedupe_key"] for r in _outbox(db)}) == 2


def test_only_online_courses_get_a_letter(db):
    db.tables["entitlements"] += [_ent("e1", product="p-class"), _ent("e2")]
    summary = cem.enqueue(500, NOW)
    assert (summary.candidates, summary.queued, summary.skipped) == (2, 1, 1)
    assert [r["payload"]["entitlement_id"] for r in _outbox(db)] == ["e2"]


def test_revoked_ended_and_far_entitlements_are_not_read(db):
    db.tables["entitlements"] += [
        _ent("e1", status="revoked"),
        _ent("e2", left=timedelta(hours=-1)),
        _ent("e3", left=timedelta(days=9)),
        {**_ent("e4"), "expires_at": None},
    ]
    summary = cem.enqueue(500, NOW)
    assert summary.candidates == 0 and _outbox(db) == []


def test_a_later_active_entitlement_for_the_same_course_skips_the_letter(db):
    db.tables["entitlements"] += [_ent("e1"), _ent("e2", left=timedelta(days=60), age=timedelta(days=1))]
    summary = cem.enqueue(500, NOW)
    assert summary.queued == 0 and summary.skipped == 1


def test_a_later_entitlement_for_another_user_or_course_does_not_skip(db):
    db.tables["course_products"].append({"id": "p-two", "slug": "two", "title": "Hai", "kind": "online"})
    db.tables["entitlements"] += [
        _ent("e1"),
        _ent("e2", user="u2", left=timedelta(days=60)),
        _ent("e3", product="p-two", left=timedelta(days=60)),
        _ent("e4", left=timedelta(days=60), status="revoked"),
    ]
    cem.enqueue(500, NOW)
    assert [r["payload"]["entitlement_id"] for r in _outbox(db)] == ["e1"]


def test_a_learner_with_an_open_deletion_request_gets_no_letter(db):
    db.tables["entitlements"] += [_ent("e1"), _ent("e2", user="u2")]
    db.tables["account_deletion_requests"] += [{"user_id": "u1", "status": "pending"},
                                               {"user_id": "u2", "status": "cancelled"}]
    summary = cem.enqueue(500, NOW)
    assert summary.skipped == 1
    assert [r["user_id"] for r in _outbox(db)] == ["u2"]


def test_no_deletion_table_means_nobody_is_pending(db, caplog):
    db.missing.add("account_deletion_requests")
    db.tables["entitlements"].append(_ent("e1"))
    with caplog.at_level("INFO"):
        summary = cem.enqueue(500, NOW)
    assert summary.queued == 1
    assert "course_expiring deletion_check skipped=no_table" in caplog.text


def test_another_insert_error_still_fails_the_step(db):
    db.tables["entitlements"].append(_ent("e1"))
    db.write_errors["learner_email_outbox"] = RuntimeError("down")
    with pytest.raises(RuntimeError):
        cem.enqueue(500, NOW)


def test_the_limit_caps_new_letters_and_takes_the_soonest_end_first(db):
    db.tables["entitlements"] += [_ent("far", user="u2", left=timedelta(days=6)), _ent("near", left=timedelta(days=2))]
    summary = cem.enqueue(1, NOW)
    assert summary.queued == 1
    assert [r["payload"]["entitlement_id"] for r in _outbox(db)] == ["near"]


def test_handled_and_skipped_rows_do_not_starve_later_candidates(db, monkeypatch):
    # Codex P2: more candidates than one batch, the first ones already queued
    # or skipped (offline course); later ones must still get their letter.
    monkeypatch.setattr(cem, "PAGE", 2)
    db.tables["entitlements"] += [_ent(f"c{i}", user=f"u{i}", product="p-class", left=timedelta(days=2, minutes=i))
                                  for i in range(3)]
    db.tables["entitlements"] += [_ent(f"e{i}", user=f"v{i}", left=timedelta(days=3, minutes=i)) for i in range(5)]
    runs = [cem.enqueue(2, NOW + timedelta(minutes=5 * n)) for n in range(3)]
    assert [r.queued for r in runs] == [2, 2, 1]
    assert sorted(r["payload"]["entitlement_id"] for r in _outbox(db)) == [f"e{i}" for i in range(5)]
    # Already-queued letters are found by reading the outbox, not by failing inserts.
    inserts_before = db.calls.count(("learner_email_outbox", "insert"))
    again = cem.enqueue(2, NOW + timedelta(minutes=20))
    assert (again.queued, again.duplicate) == (0, 5)
    assert db.calls.count(("learner_email_outbox", "insert")) == inserts_before


def test_a_race_with_another_run_is_counted_as_duplicate(db, monkeypatch):
    db.tables["entitlements"].append(_ent("e1"))
    cem.enqueue(500, NOW)
    monkeypatch.setattr(cem, "_existing_keys", lambda keys: set())   # the other run inserted after our read
    summary = cem.enqueue(500, NOW + timedelta(minutes=5))
    assert (summary.queued, summary.duplicate) == (0, 1)


# ── Send-time check (DoD 3, 8) ───────────────────────────────────────────────


def _queued(db, **kw):
    db.tables["entitlements"].append(_ent("e1", **kw))
    cem.enqueue(500, NOW)
    (row,) = _outbox(db)
    return row["payload"]


def test_still_wanted_while_nothing_changed(db):
    assert cem.still_wanted(_queued(db), NOW + timedelta(minutes=5)) is True


@pytest.mark.parametrize("change", [
    lambda e, db: e.update(status="revoked"),
    lambda e, db: e.update(expires_at=(NOW + timedelta(days=40)).isoformat()),
    lambda e, db: db.tables["entitlements"].append(_ent("e9", left=timedelta(days=90))),
    lambda e, db: db.tables["entitlements"].remove(e),
])
def test_not_wanted_after_a_change(db, change):
    payload = _queued(db)
    change(db.tables["entitlements"][0], db)
    assert cem.still_wanted(payload, NOW + timedelta(minutes=5)) is False


def test_not_wanted_once_the_course_has_ended(db):
    payload = _queued(db, left=timedelta(hours=5))
    assert cem.still_wanted(payload, NOW + timedelta(hours=6)) is False


# ── Rendering (DoD 12) ───────────────────────────────────────────────────────


@pytest.fixture
def site(monkeypatch):
    for name, value in (("LEARNER_EMAIL_FROM", "hocvien@averlearning.com"), ("LEARNER_EMAIL_REPLY_TO", ""),
                        ("PUBLIC_SITE_URL", "https://www.averlearning.com/"), ("SITE_CONTACT_REPLY_HOURS", "")):
        monkeypatch.setattr(le.settings, name, value)
    monkeypatch.setenv("RESEND_API_KEY", "re_test_key")
    monkeypatch.setattr(le, "_now", lambda: NOW)


def _payload(mark="7d", credits_expire_at=None):
    return {"entitlement_id": "e1", "product_slug": "writing-online", "product_title": "Writing online",
            "expires_at": "2026-12-24T14:00:00+00:00", "credits_expire_at": credits_expire_at, "mark": mark}


def test_7d_letter_names_the_end_time_and_the_re_enrol_link(site):
    email = le.render("course_expiring", {**_payload(), "renew_open": True}, USER)
    assert email.subject == "Khoá Writing online còn dưới 7 ngày nữa là hết hạn học"
    assert "Học được tới: 21:00, 24/12/2026" in email.text
    assert "Khoá Writing online trên tài khoản của bạn còn dưới 7 ngày nữa là hết hạn." in email.text
    assert "Muốn học tiếp sau thời điểm này: đăng ký lại tại https://www.averlearning.com/courses/writing-online" in email.text
    assert "Bạn nhận thư này vì tài khoản của bạn đang học khoá Writing online." in email.text
    assert "Lượt chấm AI" not in email.text
    assert "minhanh@example.com" not in email.text and "@" not in email.text
    assert not FORBIDDEN.search(email.subject + "\n" + email.text)
    assert "{" not in email.text and "\n\n\n" not in email.text


def test_1d_letter_says_less_than_a_day(site):
    assert le.render("course_expiring", _payload("1d"), USER).subject.endswith("còn dưới 1 ngày nữa là hết hạn học")


def test_credits_line_only_when_the_credits_end_on_another_day(site):
    same_day = le.render("course_expiring", _payload(credits_expire_at="2026-12-24T03:00:00+00:00"), USER)
    assert "Lượt chấm AI" not in same_day.text
    other_day = le.render("course_expiring", _payload(credits_expire_at="2026-12-21T14:00:00+00:00"), USER)
    assert "Lượt chấm AI của khoá dùng được tới 21:00, 21/12/2026." in other_day.text


def test_no_site_url_drops_the_link_but_still_renders(site, monkeypatch):
    monkeypatch.setattr(le.settings, "PUBLIC_SITE_URL", "")
    email = le.render("course_expiring", _payload(), USER)
    assert "/courses/" not in email.text and "Học được tới" in email.text


def test_the_dispatcher_skips_a_letter_that_no_longer_applies(db, site):
    payload = _queued(db)
    db.tables["entitlements"][0]["status"] = "revoked"
    _outbox(db)[0].update(status="pending", attempts=0, next_attempt_at=(NOW - timedelta(minutes=1)).isoformat(),
                          sent_at=None, last_error_code=None, to_email=None)
    sent = []

    def handler(request):
        sent.append(request)
        return httpx.Response(200, json={"id": "re_1"})

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await le.dispatch_due(50, client=client, now=NOW + timedelta(minutes=5))

    summary = asyncio.run(go())
    assert summary.skipped == 1 and sent == []
    assert _outbox(db)[0]["last_error_code"] == "no_longer_applies"
    assert payload["entitlement_id"] == "e1"


def test_the_dispatcher_sends_a_letter_still_due(db, site):
    _queued(db)
    _outbox(db)[0].update(status="pending", attempts=0, next_attempt_at=(NOW - timedelta(minutes=1)).isoformat(),
                          sent_at=None, last_error_code=None, to_email=None)
    sent = []

    def handler(request):
        sent.append(json.loads(request.content))
        return httpx.Response(200, json={"id": "re_1"})

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await le.dispatch_due(50, client=client, now=NOW + timedelta(minutes=5))

    summary = asyncio.run(go())
    assert summary.sent == 1
    assert sent[0]["to"] == ["minhanh@example.com"] and "hết hạn học" in sent[0]["subject"]


# ── HOLD 19/12 (Andy): same-day move, stale mark, deletion after queueing ────


def _dispatch(db, now):
    sent = []

    def handler(request):
        sent.append(json.loads(request.content))
        return httpx.Response(200, json={"id": "re_1"})

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await le.dispatch_due(50, client=client, now=now)

    return asyncio.run(go()), sent


def _make_due(db, now):
    for row in _outbox(db):
        if row.get("status") in (None, "pending") and not row.get("attempts"):
            row.update(status="pending", attempts=0, next_attempt_at=(now - timedelta(minutes=1)).isoformat(),
                       sent_at=None, last_error_code=None, to_email=None)


def test_moving_the_end_a_few_hours_on_the_same_day_gets_a_correct_letter(db, site):
    # 18:00 → 21:00 Vietnam time on the same day, while the first letter waits.
    end = datetime(2026, 12, 23, 11, 0, tzinfo=timezone.utc)
    db.tables["entitlements"].append({**_ent("e1"), "expires_at": end.isoformat()})
    cem.enqueue(500, NOW)
    db.tables["entitlements"][0]["expires_at"] = (end + timedelta(hours=3)).isoformat()
    summary = cem.enqueue(500, NOW + timedelta(minutes=5))
    assert (summary.queued, summary.duplicate) == (1, 0)
    _make_due(db, NOW + timedelta(minutes=10))
    result, sent = _dispatch(db, NOW + timedelta(minutes=10))
    assert (result.sent, result.skipped) == (1, 1)
    (letter,) = sent
    assert "Học được tới: 21:00, 23/12/2026" in letter["text"]
    old, new = _outbox(db)
    assert (old["status"], old["last_error_code"]) == ("skipped", "no_longer_applies")
    assert new["status"] == "sent"


def test_a_7d_letter_delayed_into_the_last_day_is_dropped_and_the_1d_goes_once(db, site):
    db.tables["entitlements"].append(_ent("e1", left=timedelta(days=3)))
    cem.enqueue(500, NOW)                       # 7d queued, never sent (e.g. no transport)
    later = NOW + timedelta(days=2, hours=14)   # 10 hours left
    cem.enqueue(500, later)                     # 1d queued
    _make_due(db, later)
    result, sent = _dispatch(db, later)
    assert (result.sent, result.skipped) == (1, 1)
    assert "còn dưới 1 ngày" in sent[0]["subject"]
    by_mark = {r["payload"]["mark"]: r for r in _outbox(db)}
    assert by_mark["7d"]["status"] == "skipped" and by_mark["1d"]["status"] == "sent"
    again = cem.enqueue(500, later + timedelta(minutes=5))
    assert (again.queued, again.duplicate) == (0, 1)


def test_a_deletion_request_opened_after_queueing_stops_the_send(db, site):
    _queued(db)
    db.tables["account_deletion_requests"].append({"user_id": "u1", "status": "pending"})
    _make_due(db, NOW + timedelta(minutes=5))
    result, sent = _dispatch(db, NOW + timedelta(minutes=5))
    assert result.skipped == 1 and sent == []
    assert _outbox(db)[0]["last_error_code"] == "no_longer_applies"


def test_send_time_deletion_check_treats_a_missing_table_as_nobody_pending(db):
    payload = _queued(db)
    db.missing.add("account_deletion_requests")
    assert cem.still_wanted(payload, NOW + timedelta(minutes=5)) is True


# ── Phản biện 19/12 22:49 VN: wording ────────────────────────────────────────


def test_a_title_that_starts_with_khoa_is_not_doubled(site):
    payload = {**_payload(), "product_title": "Khoá IELTS Writing online"}
    email = le.render("course_expiring", payload, USER)
    text = email.subject + "\n" + email.text
    assert "Khoá IELTS Writing online trên tài khoản của bạn" in email.text
    assert "đang học Khoá IELTS Writing online." in email.text
    assert not re.search(r"\bkhoá\s+khoá\b", text, re.IGNORECASE)


def test_no_credits_line_once_the_credits_end_has_passed(site):
    past = (NOW - timedelta(hours=1)).isoformat()
    email = le.render("course_expiring", _payload(credits_expire_at=past), USER)
    assert "Lượt chấm AI" not in email.text
    assert "Học được tới: 21:00, 24/12/2026" in email.text


def test_a_title_that_already_says_khoa_is_not_doubled(site):
    # COURSE-LABEL-NO-DOUBLE-1 (D-362): the title already starts with "Khoá".
    payload = {**_payload(), "product_title": "Khoá Writing online"}
    email = le.render("course_expiring", payload, USER)
    assert email.subject == "Khoá Writing online còn dưới 7 ngày nữa là hết hạn học"
    assert "Khoá Writing online trên tài khoản của bạn" in email.text
    assert "đang học Khoá Writing online." in email.text
    assert "khoá khoá" not in (email.subject + email.text).lower()


# ── COURSE-EXPIRING-RENEW-LINE-1 (D-378): re-enrol line only when buyable ────

_EXTENSION = json.loads(
    (Path(__file__).resolve().parents[2] / "frontend" / "tests" / "fixtures" / "extension-policy.json")
    .read_text(encoding="utf-8")
)["text"]
_RENEW = "Muốn học tiếp sau thời điểm này: đăng ký lại tại https://www.averlearning.com/courses/writing-online"
_OPEN = {**ONLINE, "is_public": True, "archived_at": None, "status": "open"}


def test_the_extension_rule_is_the_approved_help_wording():
    assert le.EXTENSION_POLICY == _EXTENSION


@pytest.fixture
def buyable(monkeypatch):
    """renew_open's inputs, each one switchable by a test."""
    state = {"product": dict(_OPEN), "enabled": True, "ready": True, "window": 30}

    class _Cfg:
        @property
        def ready(self):
            return state["ready"]

        @property
        def renew_window_days(self):
            return state["window"]

    monkeypatch.setattr(le.orders, "enrollment_config", lambda: _Cfg())
    monkeypatch.setattr(le.orders, "orders_enabled", lambda: state["enabled"])
    monkeypatch.setattr(le.orders, "fetch_product_by_slug",
                        lambda slug: dict(state["product"]) if slug == state["product"]["slug"] else None)
    return state


@pytest.mark.parametrize("change", [
    {},
    {"product": {**_OPEN, "status": "closed"}},
    {"product": {**_OPEN, "status": "coming_soon"}},
    {"product": {**_OPEN, "is_public": False}},
    {"product": {**_OPEN, "archived_at": "2026-12-01T00:00:00+00:00"}},
    {"product": {**_OPEN, "kind": "class"}},
    {"enabled": False},
    {"ready": False},
    {"window": 3},
    {"window": 6},
], ids=["open", "closed", "coming_soon", "private", "archived", "class", "orders_off", "orders_paused",
        "window_3", "window_6"])
def test_only_a_course_taking_orders_gets_the_re_enrol_line(buyable, change):
    buyable.update(change)
    assert le.renew_open("writing-online") is (change == {})


def test_window_of_exactly_7_days_still_invites(buyable):
    buyable["window"] = 7
    assert le.renew_open("writing-online") is True


def test_no_slug_or_unknown_course_never_invites(buyable):
    assert le.renew_open("") is False
    assert le.renew_open("not-a-course") is False


@pytest.mark.parametrize("mark", ["7d", "1d"])
def test_both_marks_follow_the_same_rule(site, mark):
    with_line = le.render("course_expiring", {**_payload(mark), "renew_open": True}, USER)
    without = le.render("course_expiring", {**_payload(mark), "renew_open": False}, USER)
    unset = le.render("course_expiring", _payload(mark), USER)
    assert _RENEW in with_line.text
    assert "/courses/" not in without.text and "/courses/" not in unset.text


@pytest.mark.parametrize("reply_to", ["", "hotro@averlearning.com"])
def test_extension_rule_only_when_replies_reach_someone(site, monkeypatch, reply_to):
    monkeypatch.setattr(le.settings, "LEARNER_EMAIL_REPLY_TO", reply_to)
    email = le.render("course_expiring", {**_payload(), "renew_open": True}, USER)
    assert (_EXTENSION in email.text) is bool(reply_to)
    assert "{" not in email.text and "\n\n\n" not in email.text
    if reply_to:
        # The rule comes before the re-enrol line, then the reply line.
        assert email.text.index(_EXTENSION) < email.text.index(_RENEW) < email.text.index("Cần hỏi: trả lời thư này")


def _due_letter(db):
    _queued(db)
    _outbox(db)[0].update(status="pending", attempts=0, next_attempt_at=(NOW - timedelta(minutes=1)).isoformat(),
                          sent_at=None, last_error_code=None, to_email=None)


def test_dispatch_checks_the_course_at_send_time_and_adds_the_line(db, site, buyable):
    _due_letter(db)
    summary, sent = _dispatch(db, NOW + timedelta(minutes=5))
    assert summary.sent == 1 and _RENEW in sent[0]["text"]
    assert "renew_open" not in _outbox(db)[0]["payload"]  # decided per send, never stored


def test_dispatch_of_a_closed_course_sends_without_the_line(db, site, buyable):
    buyable["product"] = {**_OPEN, "status": "closed"}
    _due_letter(db)
    summary, sent = _dispatch(db, NOW + timedelta(minutes=5))
    assert summary.sent == 1 and "/courses/" not in sent[0]["text"]


@pytest.mark.parametrize("failure", ["product", "flag"])
def test_a_failed_course_read_still_sends_the_letter_without_the_line(db, site, buyable, monkeypatch, failure):
    def boom(*_a, **_k):
        raise le.orders.OrdersUnavailable("enrollment_orders") if failure == "flag" else RuntimeError("db down")

    monkeypatch.setattr(le.orders, "orders_enabled" if failure == "flag" else "fetch_product_by_slug", boom)
    _due_letter(db)
    summary, sent = _dispatch(db, NOW + timedelta(minutes=5))
    assert summary.sent == 1 and summary.retry == 0
    assert _outbox(db)[0]["status"] == "sent"
    assert "/courses/" not in sent[0]["text"] and "Học được tới" in sent[0]["text"]
