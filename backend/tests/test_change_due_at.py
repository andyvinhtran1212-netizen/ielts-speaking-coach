"""ĐỔI HẠN NỘP — đường trong sản phẩm cho việc ngày 07/08 phải chạy SQL tay.

Hai chốt được ghim ở đây, và cả hai đều học từ chính lần chạy tay ấy:

  · SO SÁNH RỒI ĐỔI — người gọi phải nêu hạn màn hình đang hiện, nếu không một
    lệnh ghi đè lặng lẽ sẽ thay giá trị mới hơn bằng giá trị cũ (codex #996);
  · NÓI RA SỐ HỒ SƠ BỊ VIẾT LẠI — "nộp trễ" là suy ra lúc đọc, nên dời hạn viết
    lại hồ sơ đúng-hạn của những người đã nộp, theo CẢ HAI chiều.
"""

from __future__ import annotations

from datetime import datetime, timezone

import pytest

from services.class_assignment_service import (
    DueChangeRefused,
    change_assignment_due_at,
    compose_due_at,
    parse_due_time,
)

OLD = "2026-08-07T19:00:00+07:00"
NEW = "2026-08-09T19:00:00+07:00"
NOW_BEFORE_OLD = datetime(2026, 8, 5, 12, 0, 0, tzinfo=timezone.utc)
NOW_AFTER_OLD = datetime(2026, 8, 8, 12, 0, 0, tzinfo=timezone.utc)
EARLIER = "2026-08-06T19:00:00+07:00"


class _Resp:
    def __init__(self, data): self.data = data


class _NotFilter:
    def __init__(self, table):
        self._table = table

    def is_(self, field, _null):
        self._table._f.append((field, "NOT_NULL"))
        return self._table


class _Table:
    def __init__(self, name, rows, log, update_error=None, read_error=None):
        self._name, self._rows, self._log = name, rows, log
        self._update_error = update_error
        self._read_error = read_error
        self._f, self._patch, self._null = [], None, None
        self.not_ = _NotFilter(self)

    def select(self, *_a, **_k): return self
    def limit(self, *_a): return self
    def order(self, *_a, **_k): return self
    def range(self, *_a): return self

    def update(self, patch):
        self._patch = patch
        return self

    def eq(self, field, value):
        self._f.append((field, ("EQ", value)))
        return self

    def is_(self, field, _null):
        self._f.append((field, ("IS_NULL", None)))
        return self

    def in_(self, field, values):
        self._f.append((field, ("IN", set(values))))
        return self

    def execute(self):
        if self._patch is None and self._read_error:
            raise RuntimeError(self._read_error)
        hit = self._rows
        for f, cond in self._f:
            if cond == "NOT_NULL":
                hit = [r for r in hit if r.get(f) is not None]
            elif cond[0] == "IS_NULL":
                hit = [r for r in hit if r.get(f) is None]
            elif cond[0] == "IN":
                hit = [r for r in hit if r.get(f) in cond[1]]
            else:
                hit = [r for r in hit if r.get(f) == cond[1]]
        if self._patch is None:
            return _Resp(hit)
        if self._name == "class_assignments" and self._update_error:
            raise RuntimeError(self._update_error)
        for r in hit:
            r.update(self._patch)
        self._log.append((self._name, dict(self._patch), len(hit)))
        return _Resp(hit)


def _db(
    asg,
    items,
    log=None,
    assignment_update_error=None,
    memberships=None,
    membership_read_error=None,
):
    log = [] if log is None else log
    t = {
        "class_assignments": asg,
        "class_assignment_items": items,
        "student_cohort_memberships": [] if memberships is None else memberships,
    }
    db = type("DB", (), {})()
    db.table = lambda n: _Table(
        n, t.get(n, []), log,
        assignment_update_error if n == "class_assignments" else None,
        membership_read_error if n == "student_cohort_memberships" else None,
    )
    db._log = log
    return db


def _asg(**over):
    return [{"id": "a1", "cohort_id": "c1", "due_at": OLD,
             "status": "published", "title": "Grammar 1", **over}]


def _items(*stamps):
    return [{"id": f"i{n}", "assignment_id": "a1", "submitted_at": s}
            for n, s in enumerate(stamps)]


def _timed_asg(**over):
    return _asg(skill="course", content_config={"time_limit_minutes": 30}, **over)


def _change(db, **kw):
    kw.setdefault("assignment_id", "a1")
    kw.setdefault("cohort_id", "c1")
    kw.setdefault("new_due_at", NEW)
    kw.setdefault("expected_due_at", OLD)
    return change_assignment_due_at(db, **kw)


# ── Đường thường ────────────────────────────────────────────────────────────

def test_moving_a_deadline_nobody_is_late_for_just_works():
    # Đúng ca thật của lớp TUE-FRI hôm 07/08: 11 lượt nộp, tất cả trước 19:00.
    asg = _asg()
    out = _change(_db(asg, _items("2026-08-07T14:00:00+07:00",
                                  "2026-08-06T21:00:00+07:00")))
    assert out["due_at"] == NEW
    assert out["flips"] == {"to_ontime": 0, "to_late": 0}
    assert asg[0]["due_at"] == NEW


def test_the_deadline_can_be_cleared_entirely():
    asg = _asg()
    out = _change(_db(asg, _items()), new_due_at=None)
    assert out["due_at"] is None and asg[0]["due_at"] is None


def test_an_assignment_with_no_deadline_can_be_given_one():
    asg = _asg(due_at=None)
    out = _change(_db(asg, _items()), expected_due_at=None)
    assert out["due_at"] == NEW


# ── Viết lại hồ sơ: phải ĐẾM rồi mới hỏi ────────────────────────────────────

def test_pushing_the_deadline_later_would_erase_a_late_mark_and_is_refused():
    """Dời về sau biến lượt nộp trễ thành đúng hạn — xoá dấu trễ của họ."""
    db = _db(_asg(), _items("2026-08-08T10:00:00+07:00",      # trễ so với 07/08
                            "2026-08-07T10:00:00+07:00"))     # vốn đúng hạn
    with pytest.raises(DueChangeRefused) as e:
        _change(db)
    assert e.value.payload["needs_confirm"] is True
    assert e.value.payload["flips"] == {"to_ontime": 1, "to_late": 0}


def test_pulling_the_deadline_earlier_would_accuse_someone_and_is_refused():
    """Dời về trước biến lượt nộp đúng hạn thành trễ — buộc tội ngược thời gian."""
    db = _db(_asg(), _items("2026-08-07T18:00:00+07:00"))
    with pytest.raises(DueChangeRefused) as e:
        _change(db, new_due_at="2026-08-07T12:00:00+07:00")
    assert e.value.payload["flips"] == {"to_ontime": 0, "to_late": 1}


def test_a_refused_change_does_not_touch_the_row():
    asg = _asg()
    with pytest.raises(DueChangeRefused):
        _change(_db(asg, _items("2026-08-08T10:00:00+07:00")))
    assert asg[0]["due_at"] == OLD, "từ chối thì đừng ghi"


def test_confirming_lets_it_through_and_reports_what_it_rewrote():
    asg = _asg()
    out = _change(_db(asg, _items("2026-08-08T10:00:00+07:00")),
                  confirm_rewrites=True,
                  confirmed_flips={"to_ontime": 1, "to_late": 0})
    assert asg[0]["due_at"] == NEW
    assert out["flips"] == {"to_ontime": 1, "to_late": 0}


def test_a_confirmation_that_names_no_number_is_not_a_confirmation():
    """Cờ suông không đủ: nó không chứng minh người bấm đã ĐỌC con số nào."""
    asg = _asg()
    with pytest.raises(DueChangeRefused) as e:
        _change(_db(asg, _items("2026-08-08T10:00:00+07:00")), confirm_rewrites=True)
    assert e.value.payload["needs_confirm"] is True
    assert asg[0]["due_at"] == OLD


def test_a_submission_landing_between_the_warning_and_the_retry_stops_it():
    """Giáo viên xác nhận HAI hồ sơ, hệ thống sắp viết lại BA.

    Chốt so-sánh-rồi-đổi chỉ canh `class_assignments.due_at` nên nó không thấy
    danh sách lượt nộp vừa dài thêm — phải so chính con số (codex #1005).
    """
    asg = _asg()
    db = _db(asg, _items("2026-08-08T10:00:00+07:00",
                         "2026-08-08T11:00:00+07:00",   # em nộp xen vào
                         "2026-08-08T12:00:00+07:00"))
    with pytest.raises(DueChangeRefused, match="vừa đổi") as e:
        _change(db, confirm_rewrites=True,
                confirmed_flips={"to_ontime": 2, "to_late": 0})
    assert e.value.payload["stale_confirmation"] is True
    assert e.value.payload["flips"] == {"to_ontime": 3, "to_late": 0}
    assert e.value.payload["confirmed_flips"] == {"to_ontime": 2, "to_late": 0}
    assert asg[0]["due_at"] == OLD, "con số đã khác thì đừng ghi"


def test_confirming_the_refreshed_number_goes_through():
    asg = _asg()
    out = _change(_db(asg, _items("2026-08-08T10:00:00+07:00",
                                  "2026-08-08T11:00:00+07:00")),
                  confirm_rewrites=True,
                  confirmed_flips={"to_ontime": 2, "to_late": 0})
    assert asg[0]["due_at"] == NEW
    assert out["flips"] == {"to_ontime": 2, "to_late": 0}


def test_students_who_never_handed_in_are_not_counted_as_rewritten():
    # Hạn đổi thì "chưa nộp" vẫn là "chưa nộp" — đếm họ vào là báo động giả.
    out = _change(_db(_asg(), _items(None, None, "2026-08-07T09:00:00+07:00")))
    assert out["flips"] == {"to_ontime": 0, "to_late": 0}
    assert out["submitted_count"] == 1


# ── Hạn của bài có đồng hồ đứng yên sau lần mở đầu tiên ─────────────────────

def test_started_timed_course_deadline_cannot_be_extended():
    asg = _timed_asg()
    items = _items(None)
    items[0]["opened_at"] = "2026-08-07T10:00:00+07:00"

    with pytest.raises(DueChangeRefused, match="đã bắt đầu") as exc:
        _change(_db(asg, items))

    assert exc.value.payload["timed_started"] is True
    assert exc.value.payload["opened_count"] == 1
    assert asg[0]["due_at"] == OLD


def test_started_timed_course_deadline_cannot_be_shortened_or_cleared():
    asg = _timed_asg()
    items = _items(None, None)
    items[1]["opened_at"] = "2026-08-07T10:00:00+07:00"

    with pytest.raises(DueChangeRefused, match="đã bắt đầu"):
        _change(_db(asg, items), new_due_at=None)

    assert asg[0]["due_at"] == OLD


def test_unstarted_timed_course_deadline_can_still_change():
    asg = _timed_asg()
    out = _change(_db(asg, _items(None)))
    assert out["due_at"] == NEW


def test_opened_non_timed_assignment_keeps_existing_due_change_rules():
    asg = _asg(skill="course", content_config={"pass_pct": 75})
    items = _items(None)
    items[0]["opened_at"] = "2026-08-07T10:00:00+07:00"
    out = _change(_db(asg, items))
    assert out["due_at"] == NEW


def test_database_race_guard_is_returned_as_a_clear_refusal():
    asg = _timed_asg()
    db = _db(
        asg, _items(None),
        assignment_update_error="timed_course_due_locked_after_start",
    )

    with pytest.raises(DueChangeRefused, match="đã bắt đầu") as exc:
        _change(db)

    assert exc.value.payload["timed_started"] is True
    assert exc.value.payload["conflict"] is True
    assert asg[0]["due_at"] == OLD


# ── So sánh rồi đổi ─────────────────────────────────────────────────────────

def test_a_stale_screen_is_refused_instead_of_overwriting_a_newer_deadline():
    """Giữa lúc mở trang và lúc bấm, người khác đã đổi hạn. Ghi tiếp là thay
    một giá trị MỚI HƠN bằng cái cũ, im lặng (codex #996)."""
    asg = _asg(due_at="2026-08-10T19:00:00+07:00")
    with pytest.raises(DueChangeRefused, match="đã đổi từ lúc mở trang") as e:
        _change(_db(asg, _items()))
    assert e.value.payload["conflict"] is True
    assert asg[0]["due_at"] == "2026-08-10T19:00:00+07:00"


def test_the_same_instant_written_differently_is_not_a_conflict():
    # '+07:00' và 'Z' có thể là cùng một mốc; so chuỗi sẽ báo tranh chấp giả.
    asg = _asg(due_at="2026-08-07T12:00:00+00:00")
    out = _change(_db(asg, _items()), expected_due_at=OLD)
    assert out["due_at"] == NEW


def test_setting_the_deadline_it_already_has_is_refused_as_a_no_op():
    with pytest.raises(DueChangeRefused, match="giống hệt"):
        _change(_db(_asg(), _items()), new_due_at=OLD)


def test_an_assignment_from_another_class_is_not_found():
    with pytest.raises(DueChangeRefused, match="Không tìm thấy"):
        _change(_db(_asg(cohort_id="c-KHAC"), _items()))


# ── Giờ hạn dựng ở máy chủ, theo múi giờ Việt Nam ───────────────────────────

def test_the_deadline_is_composed_in_vietnam_time_not_the_browsers():
    # Một giáo viên đang ở nước ngoài không được vô tình đặt hạn theo múi giờ
    # của họ — cùng lý do `create_assignment` dựng giờ ở máy chủ.
    assert compose_due_at("2026-08-09", parse_due_time(None)).endswith("19:00:00+07:00")
    assert compose_due_at("2026-08-09", parse_due_time("21:30")).endswith("21:30:00+07:00")
    assert compose_due_at(None, parse_due_time("19:00")) is None


# ── D-1172 (Mục 900): Dời hạn về sớm hơn cảnh báo em đã mở mà chưa nộp ──────

def _item(idx, *, student_id, submitted_at=None, opened_at=None):
    return {
        "id": f"i{idx}",
        "assignment_id": "a1",
        "student_id": student_id,
        "submitted_at": submitted_at,
        "opened_at": opened_at,
    }


def test_clean_change_returns_opened_unsubmitted_zero():
    asg = _asg()
    out = _change(_db(asg, _items()), new_due_at=EARLIER, now=NOW_BEFORE_OLD)
    assert out["flips"] == {"to_ontime": 0, "to_late": 0}
    assert out["opened_unsubmitted"] == 0


def test_pulling_active_deadline_earlier_warns_opened_unsubmitted_with_exact_copy():
    asg = _asg()
    items = [
        _item(1, student_id="s1", opened_at="2026-08-05T10:00:00+07:00"),
        _item(2, student_id="s2", opened_at="2026-08-05T11:00:00+07:00"),
        _item(3, student_id="s3", opened_at="2026-08-05T09:00:00+07:00",
              submitted_at="2026-08-05T09:30:00+07:00"),  # đã nộp → không đếm
        _item(4, student_id="s4", opened_at=None),  # chưa mở → không đếm
    ]
    with pytest.raises(DueChangeRefused) as exc:
        _change(_db(asg, items), new_due_at=EARLIER, now=NOW_BEFORE_OLD)
    assert str(exc.value) == (
        "2 em đã mở bài mà chưa nộp. Bài nộp sau hạn mới sẽ không được tính."
    )
    assert "không nộp được nữa" not in str(exc.value)
    assert exc.value.payload["needs_confirm"] is True
    assert exc.value.payload["flips"] == {"to_ontime": 0, "to_late": 0}
    assert exc.value.payload["opened_unsubmitted"] == 2
    assert asg[0]["due_at"] == OLD


def test_moving_later_or_clearing_due_does_not_warn_opened_unsubmitted():
    items = [_item(1, student_id="s1", opened_at="2026-08-05T10:00:00+07:00")]
    out_later = _change(_db(_asg(), items), new_due_at=NEW, now=NOW_BEFORE_OLD)
    assert out_later["due_at"] == NEW
    assert out_later["opened_unsubmitted"] == 0

    out_clear = _change(_db(_asg(), items), new_due_at=None, now=NOW_BEFORE_OLD)
    assert out_clear["due_at"] is None
    assert out_clear["opened_unsubmitted"] == 0


def test_adding_deadline_to_no_due_assignment_warns_opened_unsubmitted():
    asg = _asg(due_at=None)
    items = [_item(1, student_id="s1", opened_at="2026-08-05T10:00:00+07:00")]
    with pytest.raises(DueChangeRefused) as exc:
        _change(_db(asg, items), expected_due_at=None, new_due_at=NEW, now=NOW_BEFORE_OLD)
    assert exc.value.payload["needs_confirm"] is True
    assert exc.value.payload["flips"] == {"to_ontime": 0, "to_late": 0}
    assert exc.value.payload["opened_unsubmitted"] == 1


def test_already_expired_old_deadline_does_not_warn_opened_unsubmitted():
    asg = _asg()
    items = [_item(1, student_id="s1", opened_at="2026-08-05T10:00:00+07:00")]
    out = _change(_db(asg, items), new_due_at=EARLIER, now=NOW_AFTER_OLD)
    assert out["due_at"] == EARLIER
    assert out["opened_unsubmitted"] == 0


def test_left_cohort_learners_are_excluded_from_opened_unsubmitted():
    items = [
        _item(1, student_id="s-active", opened_at="2026-08-05T10:00:00+07:00"),
        _item(2, student_id="s-left", opened_at="2026-08-05T10:00:00+07:00"),
    ]
    memberships = [
        {"id": "m1", "cohort_id": "c1", "student_id": "s-left",
         "is_active": False, "left_at": "2026-08-05T11:00:00+00:00"},
        {"id": "m2", "cohort_id": "c1", "student_id": "s-active",
         "is_active": True, "left_at": None},
    ]
    with pytest.raises(DueChangeRefused) as exc:
        _change(
            _db(_asg(), items, memberships=memberships),
            new_due_at=EARLIER,
            now=NOW_BEFORE_OLD,
        )
    assert exc.value.payload["opened_unsubmitted"] == 1

    # All opened-unsubmitted left the class → goes straight through with 0.
    all_left_items = [_item(2, student_id="s-left", opened_at="2026-08-05T10:00:00+07:00")]
    out = _change(
        _db(_asg(), all_left_items, memberships=memberships),
        new_due_at=EARLIER,
        now=NOW_BEFORE_OLD,
    )
    assert out["due_at"] == EARLIER
    assert out["opened_unsubmitted"] == 0


def test_left_membership_read_error_keeps_raw_opened_count():
    items = [
        _item(1, student_id="s1", opened_at="2026-08-05T10:00:00+07:00"),
        _item(2, student_id="s2", opened_at="2026-08-05T10:00:00+07:00"),
    ]
    with pytest.raises(DueChangeRefused) as exc:
        _change(
            _db(_asg(), items, membership_read_error="boom"),
            new_due_at=EARLIER,
            now=NOW_BEFORE_OLD,
        )
    assert exc.value.payload["opened_unsubmitted"] == 2


def test_opened_unsubmitted_decrease_passes_and_increase_reprompts():
    asg = _asg()
    # Teacher confirmed 2; 1 submitted (early enough not to flip) → count dropped to 1 → PASS.
    items_decreased = [
        _item(1, student_id="s1", opened_at="2026-08-05T10:00:00+07:00"),
        _item(2, student_id="s2", opened_at="2026-08-05T10:00:00+07:00",
              submitted_at="2026-08-05T11:00:00+07:00"),
    ]
    out = _change(
        _db(asg, items_decreased),
        new_due_at=EARLIER,
        now=NOW_BEFORE_OLD,
        confirm_rewrites=True,
        confirmed_flips={"to_ontime": 0, "to_late": 0},
        confirmed_opened_unsubmitted=2,
    )
    assert out["due_at"] == EARLIER
    assert out["opened_unsubmitted"] == 1

    # Teacher confirmed 1; another student opened → count rose to 2 → RE-PROMPT.
    asg2 = _asg()
    items_increased = [
        _item(1, student_id="s1", opened_at="2026-08-05T10:00:00+07:00"),
        _item(2, student_id="s2", opened_at="2026-08-05T12:00:00+07:00"),
    ]
    with pytest.raises(DueChangeRefused) as exc:
        _change(
            _db(asg2, items_increased),
            new_due_at=EARLIER,
            now=NOW_BEFORE_OLD,
            confirm_rewrites=True,
            confirmed_flips={"to_ontime": 0, "to_late": 0},
            confirmed_opened_unsubmitted=1,
        )
    assert exc.value.payload["stale_confirmation"] is True
    assert exc.value.payload["opened_unsubmitted"] == 2
    assert exc.value.payload["confirmed_opened_unsubmitted"] == 1
    assert asg2[0]["due_at"] == OLD


def test_flips_and_opened_unsubmitted_merge_into_one_refusal():
    asg = _asg()
    items = [
        _item(1, student_id="s1", submitted_at="2026-08-07T10:00:00+07:00"),  # flips to late
        _item(2, student_id="s2", opened_at="2026-08-05T10:00:00+07:00"),     # opened unsubmitted
    ]
    with pytest.raises(DueChangeRefused) as exc:
        _change(_db(asg, items), new_due_at=EARLIER, now=NOW_BEFORE_OLD)
    assert exc.value.payload["needs_confirm"] is True
    assert exc.value.payload["flips"] == {"to_ontime": 0, "to_late": 1}
    assert exc.value.payload["opened_unsubmitted"] == 1

    # Confirming only flips without confirmed_opened_unsubmitted still refuses.
    with pytest.raises(DueChangeRefused) as exc2:
        _change(
            _db(asg, items),
            new_due_at=EARLIER,
            now=NOW_BEFORE_OLD,
            confirm_rewrites=True,
            confirmed_flips={"to_ontime": 0, "to_late": 1},
        )
    assert exc2.value.payload["needs_confirm"] is True

    # Confirming both lets it through.
    out = _change(
        _db(asg, items),
        new_due_at=EARLIER,
        now=NOW_BEFORE_OLD,
        confirm_rewrites=True,
        confirmed_flips={"to_ontime": 0, "to_late": 1},
        confirmed_opened_unsubmitted=1,
    )
    assert out["due_at"] == EARLIER
    assert out["flips"] == {"to_ontime": 0, "to_late": 1}
    assert out["opened_unsubmitted"] == 1


@pytest.mark.asyncio
async def test_router_forwards_confirmed_opened_unsubmitted_and_logs_it(monkeypatch):
    import routers.admin_class_assignments as r

    seen = {}
    logged_details = {}

    async def _fake_admin(_auth):
        return {"user_id": "u1", "email": "t@aver.test"}

    def _fake_change(_db, **kw):
        seen.update(kw)
        return {
            "assignment_id": kw["assignment_id"],
            "due_at": kw["new_due_at"],
            "previous_due_at": kw["expected_due_at"],
            "flips": {"to_ontime": 0, "to_late": 0},
            "opened_unsubmitted": 3,
            "assignment_title": "Grammar 1",
            "changed_at": "2026-08-05T12:00:00+00:00",
            "submitted_count": 0,
        }

    def _fake_log(_db, **kw):
        logged_details.update(kw["details"])
        return True

    monkeypatch.setattr(r, "require_admin", _fake_admin)
    monkeypatch.setattr(r, "_require_cohort", lambda _cid: None)
    monkeypatch.setattr(r, "change_assignment_due_at", _fake_change)
    monkeypatch.setattr(r, "log_class_action", _fake_log)

    body = r.DuePatch(
        due_date="2026-08-06",
        due_time="19:00",
        expected_due_at=OLD,
        confirm_rewrites=True,
        confirmed_flips={"to_ontime": 0, "to_late": 0},
        confirmed_opened_unsubmitted=3,
    )
    out = await r.update_assignment_due("c1", "a1", body, authorization="Bearer tok")
    assert seen["confirmed_opened_unsubmitted"] == 3
    assert logged_details["opened_unsubmitted"] == 3
    assert out["opened_unsubmitted"] == 3
    assert out["audit_logged"] is True
