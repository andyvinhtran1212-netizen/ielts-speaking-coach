"""Mục 1395 (D-1856): route-level Vietnamese refusal wording & zero ID/secret leak."""
from __future__ import annotations

from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import AsyncMock

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from routers import admin_mock_exams as exams_router
from routers import admin_mock_reviews as reviews_router
from services import mock_exam_service as svc
from services import mock_review_workflow as wf


ADMIN_1 = "11111111-1111-4111-8111-111111111111"
ADMIN_2 = "22222222-2222-4222-8222-222222222222"
REVIEW_ID = "33333333-3333-4333-8333-333333333333"
SITTING_ID = "44444444-4444-4444-8444-444444444444"
EXAM_ID = "55555555-5555-4555-8555-555555555555"
USER_ID = "66666666-6666-4666-8666-666666666666"


class _Q:
    def __init__(self, db, table):
        self.db = db
        self.table = table
        self.op = None
        self.payload = None
        self.filters = []
        self.in_filters = []
        self.limit_n = None

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = deepcopy(payload)
        return self

    def eq(self, col, val):
        self.filters.append(("eq", col, val))
        return self

    def neq(self, col, val):
        self.filters.append(("neq", col, val))
        return self

    def in_(self, col, vals):
        self.in_filters.append((col, list(vals)))
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def _matches(self, row):
        for op, col, val in self.filters:
            if op == "eq" and row.get(col) != val:
                return False
            if op == "neq" and row.get(col) == val:
                return False
        for col, vals in self.in_filters:
            if row.get(col) not in vals:
                return False
        return True

    def execute(self):
        if self.op == "select":
            rows = self.db.tables.get(self.table, [])
            out = [deepcopy(r) for r in rows if self._matches(r)]
            return SimpleNamespace(data=out[: self.limit_n] if self.limit_n else out)
        rows = self.db.tables.setdefault(self.table, [])
        if self.op == "update":
            changed = []
            for r in rows:
                if self._matches(r):
                    r.update(deepcopy(self.payload))
                    r["updated_at"] = f"2026-12-30T12:00:00.{self.db.tick:06d}+00:00"
                    self.db.tick += 1
                    changed.append(deepcopy(r))
            return SimpleNamespace(data=changed)
        raise AssertionError(self.op)


class _DB:
    def __init__(self, *, review_status="queued", claimed_by=None, sitting_status="all_submitted"):
        self.tick = 10
        self.tables = {
            "mock_exam_reviews": [{
                "id": REVIEW_ID,
                "sitting_id": SITTING_ID,
                "status": review_status,
                "claimed_by": claimed_by,
                "final_bands": {"listening": 6.0, "reading": 6.0, "writing": 6.0},
                "ai_draft": {},
                "per_skill_notes": {},
                "retest_flags": {},
                "updated_at": "2026-12-30T12:00:00.000001+00:00",
            }],
            "mock_exam_sittings": [{
                "id": SITTING_ID,
                "mock_exam_id": EXAM_ID,
                "user_id": USER_ID,
                "status": sitting_status,
                "sealed": True,
                "essay_task1_id": None,
                "essay_task2_id": None,
                "speaking_session_ids": [],
                "writing_submission": {},
            }],
            "mock_exams": [{
                "id": EXAM_ID,
                "exam_mode": "sequential",
                "listening_test_id": "l-1",
                "reading_test_id": "r-1",
                "writing_task1_prompt_id": "w-1",
                "writing_task2_prompt_id": "w-2",
                "speaking_topic_set": None,
            }],
            "writing_essays": [],
        }

    def table(self, name):
        return _Q(self, name)


def _client(monkeypatch, db, admin_id=ADMIN_1):
    monkeypatch.setattr(wf, "supabase_admin", db)
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(reviews_router, "require_admin", AsyncMock(return_value={"id": admin_id}))
    monkeypatch.setattr(exams_router, "require_admin", AsyncMock(return_value={"id": admin_id}))
    monkeypatch.setattr(wf, "_unconvertible_skills_detail", lambda _sid, exam=None: {})
    monkeypatch.setattr(wf, "_writing_pending_tasks", lambda _sid, **_kw: [])
    app = FastAPI()
    app.include_router(reviews_router.router)
    app.include_router(exams_router.router)
    return TestClient(app)


def _assert_no_ids(text: str):
    for forbidden in (ADMIN_1, ADMIN_2, REVIEW_ID, SITTING_ID, EXAM_ID, USER_ID):
        assert forbidden not in text, f"leaked id {forbidden} in {text!r}"


@pytest.mark.parametrize("status,holder,expected", [
    ("claimed", ADMIN_1, "Bạn đã nhận hồ sơ này rồi. Tải lại bảng để chấm tiếp."),
    ("claimed", ADMIN_2, "Hồ sơ này do admin khác nhận."),
    ("reviewed", ADMIN_2, "Hồ sơ này không còn chờ nhận. Tải lại bảng để xem."),
    ("released", ADMIN_1, "Hồ sơ này không còn chờ nhận. Tải lại bảng để xem."),
])
def test_claim_refusals(monkeypatch, status, holder, expected):
    db = _DB(review_status=status, claimed_by=holder)
    r = _client(monkeypatch, db).post(f"/admin/mock-reviews/{REVIEW_ID}/claim")
    assert r.status_code == 409
    assert r.json()["detail"] == expected
    _assert_no_ids(r.json()["detail"])


def test_claim_not_found(monkeypatch):
    db = _DB()
    db.tables["mock_exam_reviews"].clear()
    r = _client(monkeypatch, db).post(f"/admin/mock-reviews/{REVIEW_ID}/claim")
    assert r.status_code == 404
    assert isinstance(r.json()["detail"], str)
    _assert_no_ids(r.json()["detail"])


def test_release_claim_refusals(monkeypatch):
    db = _DB(review_status="claimed", claimed_by=ADMIN_2)
    r = _client(monkeypatch, db).post(f"/admin/mock-reviews/{REVIEW_ID}/release-claim")
    assert r.status_code == 403
    assert r.json()["detail"] == "Hồ sơ này do admin khác nhận."
    _assert_no_ids(r.json()["detail"])


def test_save_final_bands_refusals(monkeypatch):
    # Queued / unclaimed
    db_q = _DB(review_status="queued", claimed_by=None)
    r_q = _client(monkeypatch, db_q).post(f"/admin/mock-reviews/{REVIEW_ID}/final-bands", json={
        "final_bands": {"listening": 6, "reading": 6, "writing": 6},
    })
    assert r_q.status_code == 403
    assert r_q.json()["detail"] == "Bạn chưa nhận hồ sơ này. Bấm Nhận bài để chấm rồi lưu lại."
    _assert_no_ids(r_q.json()["detail"])

    # Held by another admin
    db_other = _DB(review_status="claimed", claimed_by=ADMIN_2)
    r_other = _client(monkeypatch, db_other).post(f"/admin/mock-reviews/{REVIEW_ID}/final-bands", json={
        "final_bands": {"listening": 6, "reading": 6, "writing": 6},
    })
    assert r_other.status_code == 403
    assert r_other.json()["detail"] == "Hồ sơ này do admin khác nhận."
    _assert_no_ids(r_other.json()["detail"])

    # Missing reading band
    db_miss = _DB(review_status="claimed", claimed_by=ADMIN_1)
    r_miss = _client(monkeypatch, db_miss).post(f"/admin/mock-reviews/{REVIEW_ID}/final-bands", json={
        "final_bands": {"listening": 6, "writing": 6},
    })
    assert r_miss.status_code == 400
    assert r_miss.json()["detail"] == "Còn thiếu band Đọc. Nhập band rồi lưu lại."
    _assert_no_ids(r_miss.json()["detail"])

    # Invalid band out of range & non-numeric
    r_oor = _client(monkeypatch, db_miss).post(f"/admin/mock-reviews/{REVIEW_ID}/final-bands", json={
        "final_bands": {"listening": 10, "reading": 6, "writing": 6},
    })
    assert r_oor.status_code == 400
    assert "0 đến 9" in r_oor.json()["detail"]
    _assert_no_ids(r_oor.json()["detail"])

    # Released
    db_rel = _DB(review_status="released", claimed_by=ADMIN_1)
    r_rel = _client(monkeypatch, db_rel).post(f"/admin/mock-reviews/{REVIEW_ID}/final-bands", json={
        "final_bands": {"listening": 6, "reading": 6, "writing": 6},
    })
    assert r_rel.status_code == 409
    assert "Kết quả đã công bố nên không đổi được nữa." in r_rel.json()["detail"]
    _assert_no_ids(r_rel.json()["detail"])


def test_release_refusals(monkeypatch):
    # Void sitting
    db_void = _DB(review_status="reviewed", claimed_by=ADMIN_1, sitting_status="void")
    r_void = _client(monkeypatch, db_void).post(f"/admin/mock-reviews/{REVIEW_ID}/release", json={"channel": "in_app"})
    assert r_void.status_code == 409
    assert r_void.json()["detail"] == "Lượt thi đã bị huỷ."
    _assert_no_ids(r_void.json()["detail"])

    # Not yet finalized
    db_unfin = _DB(review_status="claimed", claimed_by=ADMIN_1)
    r_unfin = _client(monkeypatch, db_unfin).post(f"/admin/mock-reviews/{REVIEW_ID}/release", json={"channel": "in_app"})
    assert r_unfin.status_code == 409
    assert r_unfin.json()["detail"] == "Chưa chốt band nên chưa công bố được. Bấm Lưu & chốt band trước."
    _assert_no_ids(r_unfin.json()["detail"])

    # Invalid channel
    r_ch = _client(monkeypatch, db_unfin).post(f"/admin/mock-reviews/{REVIEW_ID}/release", json={"channel": "carrier-pigeon"})
    assert r_ch.status_code == 400
    assert "carrier-pigeon" not in r_ch.json()["detail"]
    _assert_no_ids(r_ch.json()["detail"])


def test_retest_flags_released_has_no_sitting_id(monkeypatch):
    db = _DB(review_status="released", claimed_by=ADMIN_1)
    r = _client(monkeypatch, db).post(
        f"/admin/mock-exams/sittings/{SITTING_ID}/retest-flags",
        json={"retest_flags": {"reading": True}},
    )
    assert r.status_code == 409
    assert "Kết quả đã công bố nên không đổi được nữa." in r.json()["detail"]
    _assert_no_ids(r.json()["detail"])


def test_bulk_unknown_error_does_not_leak_secret(monkeypatch):
    secret = "SUPER_SECRET_DB_TOKEN_987654"
    db = _DB(review_status="queued", claimed_by=None)
    client = _client(monkeypatch, db)

    monkeypatch.setattr(wf, "claim", lambda *_a, **_kw: (_ for _ in ()).throw(RuntimeError(secret)))
    r_claim = client.post(f"/admin/mock-exams/{EXAM_ID}/bulk-claim", json={"sitting_ids": [SITTING_ID]})
    assert r_claim.status_code == 200
    assert r_claim.json()["skipped"][0]["reason"] == "Chưa xử lý được bài này. Tải lại bảng rồi thử lại."
    assert secret not in str(r_claim.json())

    db2 = _DB(review_status="claimed", claimed_by=ADMIN_1)
    client2 = _client(monkeypatch, db2)
    monkeypatch.setattr(wf, "save_final_bands", lambda *_a, **_kw: (_ for _ in ()).throw(RuntimeError(secret)))
    r_save = client2.post(f"/admin/mock-exams/{EXAM_ID}/bulk-final-bands", json={"sitting_ids": [SITTING_ID]})
    assert r_save.status_code == 200
    assert r_save.json()["skipped"][0]["reason"] == "Chưa xử lý được bài này. Tải lại bảng rồi thử lại."
    assert secret not in str(r_save.json())

    db3 = _DB(review_status="reviewed", claimed_by=ADMIN_1)
    client3 = _client(monkeypatch, db3)
    monkeypatch.setattr(wf, "release_results", lambda *_a, **_kw: (_ for _ in ()).throw(RuntimeError(secret)))
    r_rel = client3.post(f"/admin/mock-exams/{EXAM_ID}/bulk-release", json={"sitting_ids": [SITTING_ID]})
    assert r_rel.status_code == 200
    assert r_rel.json()["skipped"][0]["reason"] == "Chưa xử lý được bài này. Tải lại bảng rồi thử lại."
    assert secret not in str(r_rel.json())


def test_compute_overall_missing_skill_vietnamese():
    with pytest.raises(wf.ValidationError, match="Còn thiếu band Đọc"):
        wf.compute_overall({"listening": 6, "writing": 6}, ("listening", "reading", "writing"))


@pytest.mark.parametrize("path,body,code", [
    ("claim", None, 409),
    ("release-claim", None, 403),
    ("final-bands", {"final_bands": {"listening": 6, "reading": 6, "writing": 6}}, 409),
    ("final-bands", {"final_bands": {"listening": 6, "reading": 6, "writing": 6}, "decision_version": "0" * 64}, 409),
    ("release", {"channel": "in_app"}, 409),
    ("release", {"channel": "in_app", "decision_version": "0" * 64}, 409),
])
def test_voided_review_says_the_sitting_was_cancelled_on_every_path(monkeypatch, path, body, code):
    """void_sitting() marks BOTH rows void and keeps claimed_by, so a stale tab meets this state."""
    db = _DB(review_status="void", claimed_by=ADMIN_1, sitting_status="void")
    before = deepcopy(db.tables)
    r = _client(monkeypatch, db).post(f"/admin/mock-reviews/{REVIEW_ID}/{path}", json=body)
    assert (r.status_code, r.json()["detail"]) == (code, "Lượt thi đã bị huỷ.")
    assert db.tables == before


def test_bulk_claim_names_a_cancelled_sitting(monkeypatch):
    db = _DB(review_status="void", claimed_by=ADMIN_1, sitting_status="void")
    monkeypatch.setattr(wf, "supabase_admin", db)
    out = wf.bulk_claim_sittings([SITTING_ID], ADMIN_2)
    assert out == {"claimed": [], "skipped": [{"sitting_id": SITTING_ID, "reason": "Lượt thi đã bị huỷ."}]}
