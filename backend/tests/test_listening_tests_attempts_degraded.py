"""LIS-TESTS-ATTEMPTS-DEGRADED-1 (mục 441, D-502): GET /listening/tests must not present a failed attempt-history
read as "never attempted". A failure part-way through the read resets every per-user field and sets
``attempts_lookup_failed``; the normal path keeps the flag false and the numbers unchanged."""
from __future__ import annotations

from models.listening_programmes import ListeningTestListResponse
from routers.listening import student_fulltest
from tests.test_student_listening_full_test import _patch, _run, _seed_test, listening_router


# Keys that listening_score_fields spreads into an item only when a submitted attempt was read.
_SCORE_FIELD_KEYS = ("max_score", "score_mode", "self_check_count", "self_check_only")


def _seed_two_tests_with_history(fake):
    first = _seed_test(fake, test_id="A-1")
    second = _seed_test(fake, test_id="A-2")
    fake.tables["listening_test_attempts"].extend([
        {"id": "a1", "test_id": first["id"], "user_id": "user-1", "status": "submitted", "score": 35,
         "submitted_at": "2026-12-01T10:00:00Z", "created_at": "2026-12-01T09:00:00Z"},
        {"id": "a2", "test_id": first["id"], "user_id": "user-1", "status": "in_progress", "score": None,
         "created_at": "2026-12-02T09:00:00Z"},
        {"id": "b1", "test_id": second["id"], "user_id": "user-1", "status": "submitted", "score": 30,
         "submitted_at": "2026-12-03T10:00:00Z", "created_at": "2026-12-03T09:00:00Z"},
    ])
    return first, second


def _list(authz):
    out = _run(listening_router.list_published_listening_tests(limit=20, offset=0, authorization=authz))
    ListeningTestListResponse.model_validate(out)
    return out


def test_lookup_failing_part_way_resets_every_user_field_and_flags(monkeypatch):
    fake, authz = _patch(monkeypatch)
    _seed_two_tests_with_history(fake)
    real_fetch_all = student_fulltest.fetch_all

    def _fails_after_two_rows(*args, **kwargs):
        rows = real_fetch_all(*args, **kwargs)
        assert len(rows) == 3

        def _rows():
            yield rows[0]
            yield rows[1]
            raise RuntimeError("connection reset while reading attempts")
        return _rows()

    monkeypatch.setattr(student_fulltest, "fetch_all", _fails_after_two_rows)

    out = _list(authz)

    assert out["attempts_lookup_failed"] is True
    assert {item["test_id"] for item in out["items"]} == {"A-1", "A-2"}
    for item in out["items"]:
        assert item["user_attempt_count"] == 0
        assert item["user_submitted_attempt_count"] == 0
        assert item["user_best_score"] is None
        assert item["user_has_resumable_attempt"] is False
        assert item["user_latest_attempt_id"] is None
        assert not set(_SCORE_FIELD_KEYS) & set(item)


def test_normal_path_keeps_flag_false_and_numbers(monkeypatch):
    fake, authz = _patch(monkeypatch)
    first, second = _seed_two_tests_with_history(fake)

    out = _list(authz)

    assert out["attempts_lookup_failed"] is False
    by_id = {item["id"]: item for item in out["items"]}
    assert by_id[first["id"]]["user_attempt_count"] == 2
    assert by_id[first["id"]]["user_submitted_attempt_count"] == 1
    assert by_id[first["id"]]["user_best_score"] == 35
    assert by_id[first["id"]]["user_latest_attempt_id"] == "a1"
    assert set(_SCORE_FIELD_KEYS) & set(by_id[first["id"]])
    assert by_id[second["id"]]["user_attempt_count"] == 1
    assert by_id[second["id"]]["user_best_score"] == 30
    assert by_id[second["id"]]["user_latest_attempt_id"] == "b1"


def test_model_defaults_flag_to_false_for_old_payloads():
    assert ListeningTestListResponse(items=[], total=0, limit=20, offset=0).attempts_lookup_failed is False
