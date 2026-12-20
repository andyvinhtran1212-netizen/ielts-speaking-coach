"""GET /api/speaking/progress-4w (SPK-PROGRESS-4W-1, D-369).

TESTPOLICY-0057: behaviour through the route handler with an in-memory
Supabase fake that really applies eq / is_ / or_ / gte / in_ filters.
"""

from __future__ import annotations

from datetime import datetime, timezone
import re
from unittest.mock import patch

import pytest
from fastapi import HTTPException, Response

from routers import speaking_insights as mod

# 11:00 VN on 20/12. Weeks (VN dates): 23–29/11, 30/11–06/12, 07–13/12, 14–20/12.
_NOW = datetime(2026, 12, 20, 4, 0, tzinfo=timezone.utc)
W0, W1, W2, W3 = (
    "2026-11-25T03:00:00+00:00",
    "2026-12-02T03:00:00+00:00",
    "2026-12-09T03:00:00+00:00",
    "2026-12-16T03:00:00+00:00",
)


class _Resp:
    def __init__(self, data):
        self.data = data


def _ts(value):
    if value is None:
        return None
    return datetime.fromisoformat(str(value).replace("Z", "+00:00"))


class _FakeTable:
    def __init__(self, rows, *, fail=False):
        self._rows = [dict(r) for r in rows]
        self._fail = fail

    def select(self, *_cols):
        return self

    def eq(self, field, value):
        self._rows = [r for r in self._rows if str(r.get(field)) == str(value)]
        return self

    def is_(self, field, value):
        assert value == "null"
        self._rows = [r for r in self._rows if r.get(field) is None]
        return self

    def gte(self, field, value):
        self._rows = [r for r in self._rows if r.get(field) and _ts(r[field]) >= _ts(value)]
        return self

    def in_(self, field, values):
        allowed = set(values)
        self._rows = [r for r in self._rows if r.get(field) in allowed]
        return self

    def or_(self, expression):
        m = re.fullmatch(
            r"completed_at\.gte\.(\S+?),and\(completed_at\.is\.null,started_at\.gte\.(\S+?)\)",
            expression,
        )
        assert m, expression
        cutoff = _ts(m.group(1))
        assert _ts(m.group(2)) == cutoff
        self._rows = [
            r for r in self._rows
            if (r.get("completed_at") and _ts(r["completed_at"]) >= cutoff)
            or (r.get("completed_at") is None and r.get("started_at") and _ts(r["started_at"]) >= cutoff)
        ]
        return self

    def order(self, field, desc=False):
        self._rows.sort(key=lambda r: str(r.get(field) or ""), reverse=desc)
        return self

    def range(self, start, end):
        self._rows = self._rows[start:end + 1]
        return self

    def execute(self):
        if self._fail:
            raise RuntimeError("db down")
        return _Resp(self._rows)


class _FakeDB:
    def __init__(self, sessions=(), marks=(), *, fail_table=None):
        self.sessions = list(sessions)
        self.marks = list(marks)
        self.fail_table = fail_table

    def table(self, name):
        rows = {"sessions": self.sessions, "speaking_progress_marks": self.marks}.get(name, [])
        return _FakeTable(rows, fail=name == self.fail_table)


def _session(sid, when, *, band_p=6.0, band_fc=6.0, user_id="u-1", status="completed",
             sitting_id=None, class_item=None, full_test=None, completed=True):
    return {
        "id": sid, "user_id": user_id, "status": status, "sitting_id": sitting_id,
        "class_assignment_item_id": class_item, "full_test_attempt_id": full_test,
        "band_p": band_p, "band_fc": band_fc,
        "started_at": when, "completed_at": when if completed else None,
    }


def _mark(sid, when, wpm, *, part=2, user_id="u-1", class_item=None):
    return {
        "user_id": user_id, "session_id": sid, "part": part, "words_per_minute": wpm,
        "recorded_at": when, "class_assignment_item_id": class_item,
    }


async def _call(db, user_id="u-1", now=_NOW):
    async def _auth(_hdr):
        return {"id": user_id}

    class _FixedDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return now if tz is not None else now.replace(tzinfo=None)

    resp = Response()
    with patch.object(mod, "supabase_admin", db), \
         patch.object(mod, "get_supabase_user", side_effect=_auth), \
         patch.object(mod, "datetime", _FixedDatetime):
        out = await mod.get_progress_4w(resp, authorization="Bearer t")
    return out, resp


def _wk(out, metric):
    return [getattr(w, metric) for w in out.weeks]


@pytest.mark.asyncio
async def test_four_vn_weeks_bands_need_two_sittings_and_summary_uses_first_and_last_data_week():
    sessions = [
        _session("a1", W0, band_p=5.0, band_fc=5.5), _session("a2", W0, band_p=6.0, band_fc=6.5),
        _session("b1", W1, band_p=7.0),                          # one sitting only → null
        _session("d1", W3, band_p=6.0, band_fc=6.0), _session("d2", W3, band_p=7.0, band_fc=7.0),
    ]
    out, resp = await _call(_FakeDB(sessions))

    assert resp.headers["cache-control"] == "private, no-store"
    assert [w.label for w in out.weeks] == ["3 tuần trước", "2 tuần trước", "Tuần trước", "7 ngày qua"]
    assert [(w.start, w.end) for w in out.weeks] == [
        ("2026-11-23", "2026-11-29"), ("2026-11-30", "2026-12-06"),
        ("2026-12-07", "2026-12-13"), ("2026-12-14", "2026-12-20"),
    ]
    assert _wk(out, "band_p") == [5.5, None, None, 6.5]
    assert _wk(out, "band_fc") == [6.0, None, None, 6.5]
    assert [w.n_sessions for w in out.weeks] == [2, 1, 0, 2]
    assert (out.min_sessions, out.min_answers) == (2, 5)
    s = out.summary.band_p
    assert (s.first_week, s.last_week, s.first, s.last, s.delta) == (0, 3, 5.5, 6.5, 1.0)
    assert out.summary.wpm is None


@pytest.mark.asyncio
async def test_full_test_sessions_count_as_one_sitting():
    # Three Part sessions of one Full Test = 1 sitting → below the threshold.
    one_test = [_session(f"ft{i}", W3, band_p=6.0, full_test="fta-1") for i in range(3)]
    out, _ = await _call(_FakeDB(one_test))
    assert _wk(out, "band_p")[3] is None
    assert out.weeks[3].n_sessions == 1

    # Plus a separate Part session → 2 sittings; the band averages all 4 sessions.
    out, _ = await _call(_FakeDB(one_test + [_session("solo", W3, band_p=7.0)]))
    assert _wk(out, "band_p")[3] == 6.25
    assert out.weeks[3].n_sessions == 2


@pytest.mark.asyncio
async def test_week_boundary_is_midnight_vietnam_time():
    # 23:59 VN on 13/12 → "Tuần trước"; 00:00 VN on 14/12 → "7 ngày qua".
    before, after = "2026-12-13T16:59:00+00:00", "2026-12-13T17:00:00+00:00"
    sessions = [
        _session("x1", before, band_p=5.0), _session("x2", before, band_p=5.0),
        _session("y1", after, band_p=7.0), _session("y2", after, band_p=7.0),
    ]
    out, _ = await _call(_FakeDB(sessions))
    assert _wk(out, "band_p") == [None, None, 5.0, 7.0]

    # The oldest block starts 00:00 VN on 23/11: 23:59 VN on 22/11 is outside.
    outside = [_session(f"o{i}", "2026-11-22T16:59:00+00:00", band_p=4.0) for i in range(2)]
    out, _ = await _call(_FakeDB(outside))
    assert _wk(out, "band_p") == [None, None, None, None]


@pytest.mark.asyncio
async def test_completed_at_null_falls_back_to_started_at():
    sessions = [
        _session("n1", W2, band_p=6.0, completed=False),
        _session("n2", W2, band_p=7.0, completed=False),
    ]
    out, _ = await _call(_FakeDB(sessions))
    assert _wk(out, "band_p") == [None, None, 6.5, None]


@pytest.mark.asyncio
async def test_self_practice_only_and_other_users_are_invisible():
    sessions = [
        _session("ok1", W3, band_p=6.0), _session("ok2", W3, band_p=6.0),
        _session("mock1", W3, band_p=9.0, sitting_id="sit-1"),
        _session("mock2", W3, band_p=9.0, sitting_id="sit-1"),
        _session("cls1", W3, band_p=9.0, class_item="item-1"),
        _session("cls2", W3, band_p=9.0, class_item="item-1"),
        _session("live", W3, band_p=9.0, status="in_progress"),
        _session("other1", W3, band_p=9.0, user_id="u-2"),
        _session("other2", W3, band_p=9.0, user_id="u-2"),
    ]
    marks = (
        [_mark("ok1", W3, 100 + i) for i in range(5)]
        + [_mark("mock1", W3, 300) for _ in range(5)]
        + [_mark("ok1", W3, 300, class_item="item-1") for _ in range(5)]
        + [_mark("other1", W3, 300, user_id="u-2") for _ in range(5)]
    )
    out, _ = await _call(_FakeDB(sessions, marks))
    assert out.weeks[3].band_p == 6.0
    assert out.weeks[3].n_sessions == 2
    assert out.weeks[3].wpm == 102.0
    assert out.weeks[3].n_answers == 5

    # The other learner sees only their own rows.
    other, _ = await _call(_FakeDB(sessions, marks), user_id="u-2")
    assert other.weeks[3].band_p == 9.0
    assert other.weeks[3].wpm == 300.0


@pytest.mark.asyncio
async def test_pace_is_part_2_and_3_median_with_five_answers_and_the_shared_ceiling():
    sessions = [_session("s", W2), _session("t", W3)]
    ceiling = mod.MAX_PLAUSIBLE_WPS * 60
    marks = (
        # Week 2: four Part 2–3 answers + Part 1 answers → below 5, null.
        [_mark("s", W2, 120, part=2) for _ in range(2)]
        + [_mark("s", W2, 130, part=3) for _ in range(2)]
        + [_mark("s", W2, 90, part=1) for _ in range(6)]
        # Week 3: five valid answers + one above the ceiling (left out).
        + [_mark("t", W3, v, part=3) for v in (100, 104, 110, 116, 120)]
        + [_mark("t", W3, ceiling + 1, part=2)]
    )
    out, _ = await _call(_FakeDB(sessions, marks))
    assert _wk(out, "wpm") == [None, None, None, 110.0]
    assert [w.n_answers for w in out.weeks] == [0, 0, 4, 5]


@pytest.mark.asyncio
async def test_a_week_of_part_1_and_a_week_of_part_3_show_their_own_bands():
    sessions = (
        [_session(f"p1-{i}", W2, band_p=5.0, band_fc=5.0) for i in range(2)]
        + [_session(f"p3-{i}", W3, band_p=6.5, band_fc=6.0) for i in range(2)]
    )
    out, _ = await _call(_FakeDB(sessions))
    assert _wk(out, "band_p") == [None, None, 5.0, 6.5]
    assert out.summary.band_p.delta == 1.5
    assert out.summary.band_fc.delta == 1.0


@pytest.mark.asyncio
@pytest.mark.parametrize("table", ["sessions", "speaking_progress_marks"])
async def test_a_read_failure_is_503_never_zeros(table):
    db = _FakeDB([_session("a", W3), _session("b", W3)], [_mark("a", W3, 100)], fail_table=table)
    with pytest.raises(HTTPException) as caught:
        await _call(db)
    assert caught.value.status_code == 503


@pytest.mark.asyncio
async def test_missing_user_is_401():
    async def _no_user(_hdr):
        return {}

    with patch.object(mod, "get_supabase_user", side_effect=_no_user):
        with pytest.raises(HTTPException) as caught:
            await mod.get_progress_4w(Response(), authorization="Bearer t")
    assert caught.value.status_code == 401
