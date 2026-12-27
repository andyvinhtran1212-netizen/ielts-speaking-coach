"""Mục 697 (D-821): FLASHCARD-REVIEW-READ-FAIL-1 behavioral tests."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest
from fastapi import HTTPException

from routers import flashcards as fc

NOW = datetime.now(timezone.utc)
USER_ID = "u-1"
VOCAB_ID = "v-1"


class _Res:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, sb: _FakeSB, table: str):
        self.sb = sb
        self.table = table

    def select(self, *_a, **_k):
        return self

    def eq(self, *_a, **_k):
        return self

    def limit(self, *_a, **_k):
        return self

    def execute(self):
        if self.table == "user_vocabulary":
            return _Res([{"id": VOCAB_ID, "headword": "resilient"}])
        if self.table == "flashcard_reviews":
            if self.sb.fail_reviews_read:
                raise self.sb.fail_reviews_read
            return _Res(list(self.sb.reviews))
        return _Res([])


class _Rpc:
    def __init__(self, sb: _FakeSB, name: str, params: dict):
        self.sb = sb
        self.name = name
        self.params = params

    def execute(self):
        self.sb.rpc_calls.append(dict(self.params))
        cid = self.params["p_client_review_id"]
        if cid in self.sb.receipts:
            saved = dict(self.sb.receipts[cid])
            saved["replayed"] = True
            return _Res([saved])
        row = {
            "interval_days": self.params["p_interval"],
            "ease_factor": self.params["p_ease"],
            "review_count": (self.sb.reviews[0]["review_count"] if self.sb.reviews else 0) + 1,
            "lapse_count": (self.sb.reviews[0]["lapse_count"] if self.sb.reviews else 0) + self.params["p_lapse_delta"],
            "next_review_at": self.params["p_next_review_at"],
            "replayed": False,
        }
        self.sb.reviews = [{
            "interval_days": row["interval_days"],
            "ease_factor": row["ease_factor"],
            "review_count": row["review_count"],
            "lapse_count": row["lapse_count"],
            "last_reviewed_at": self.params["p_last_reviewed_at"],
            "next_review_at": row["next_review_at"],
        }]
        self.sb.receipts[cid] = {
            "client_review_id": cid,
            "vocabulary_id": self.params["p_vocab_id"],
            "rating": self.params["p_rating"],
            **row,
        }
        return _Res([row])


class _FakeSB:
    def __init__(self, reviews=None, *, fail_reviews_read=None):
        self.reviews = list(reviews or [])
        self.fail_reviews_read = fail_reviews_read
        self.rpc_calls: list[dict] = []
        self.receipts: dict[str, dict] = {}

    def table(self, name: str):
        return _Query(self, name)

    def rpc(self, name: str, params: dict):
        return _Rpc(self, name, params)


def _wire(monkeypatch, sb: _FakeSB):
    kp_calls: list[tuple] = []
    monkeypatch.setattr(fc, "_require_flashcards_enabled", lambda _u: None)
    monkeypatch.setattr(fc, "_user_sb", lambda _t: sb)
    monkeypatch.setattr(fc, "_load_review_receipt", lambda _sb, _u, cid: sb.receipts.get(cid))
    monkeypatch.setattr(fc, "enforce_flashcard_rate_limit", lambda **_k: None)
    monkeypatch.setattr(fc.kp_evidence, "record_srs_review", lambda *a, **kw: kp_calls.append((a, kw)))
    return kp_calls


def test_review_read_failure_returns_503_skips_rpc_and_kp_and_logs_class_only(monkeypatch, caplog):
    mature_row = {
        "interval_days": 60,
        "ease_factor": 2.7,
        "review_count": 8,
        "lapse_count": 0,
        "last_reviewed_at": (NOW - timedelta(days=60)).isoformat(),
        "next_review_at": NOW.isoformat(),
    }
    sb = _FakeSB(reviews=[mature_row], fail_reviews_read=RuntimeError("SECRET-USER-TOKEN-123"))
    kp_calls = _wire(monkeypatch, sb)
    cid = str(uuid4())
    body = fc.ReviewRequest(rating="good", client_review_id=cid)

    with caplog.at_level("WARNING"), pytest.raises(HTTPException) as exc:
        fc._submit_review_sync(USER_ID, "tok", VOCAB_ID, body)

    assert exc.value.status_code == 503
    assert exc.value.detail == "Máy chủ đang bận. Bạn thử lại nhé."
    assert sb.rpc_calls == []
    assert kp_calls == []
    combined = " ".join(r.getMessage() for r in caplog.records)
    assert "RuntimeError" in combined
    assert "SECRET-USER-TOKEN-123" not in combined

    # Retry with the same client_review_id after DB recovers -> computes from 60-day row.
    sb.fail_reviews_read = None
    out = fc._submit_review_sync(USER_ID, "tok", VOCAB_ID, body)
    assert len(sb.rpc_calls) == 1
    assert out["interval_days"] > 60
    assert out["review_count"] == 9
    assert len(kp_calls) == 1


def test_first_review_with_no_existing_row_still_saves(monkeypatch):
    sb = _FakeSB(reviews=[])
    kp_calls = _wire(monkeypatch, sb)
    body = fc.ReviewRequest(rating="good", client_review_id=str(uuid4()))

    out = fc._submit_review_sync(USER_ID, "tok", VOCAB_ID, body)
    assert len(sb.rpc_calls) == 1
    assert out["review_count"] == 1
    assert len(kp_calls) == 1


def test_lost_ack_retry_during_read_failure_returns_503_then_replays_saved_result(monkeypatch):
    mature_row = {
        "interval_days": 30,
        "ease_factor": 2.6,
        "review_count": 5,
        "lapse_count": 0,
        "last_reviewed_at": (NOW - timedelta(days=30)).isoformat(),
        "next_review_at": NOW.isoformat(),
    }
    sb = _FakeSB(reviews=[mature_row])
    kp_calls = _wire(monkeypatch, sb)
    cid = str(uuid4())
    body = fc.ReviewRequest(rating="good", client_review_id=cid)

    # First call commits (ACK lost to client).
    first = fc._submit_review_sync(USER_ID, "tok", VOCAB_ID, body)
    assert len(sb.rpc_calls) == 1
    assert len(kp_calls) == 1

    # Second call hits a transient flashcard_reviews read failure -> 503, no extra write.
    sb.fail_reviews_read = ConnectionError("read timeout")
    with pytest.raises(HTTPException) as exc:
        fc._submit_review_sync(USER_ID, "tok", VOCAB_ID, body)
    assert exc.value.status_code == 503
    assert exc.value.detail == "Máy chủ đang bận. Bạn thử lại nhé."
    assert len(sb.rpc_calls) == 1
    assert len(kp_calls) == 1

    # Third call succeeds -> returns the saved receipt as replay, no extra KP write.
    sb.fail_reviews_read = None
    replayed = fc._submit_review_sync(USER_ID, "tok", VOCAB_ID, body)
    assert replayed["replayed"] is True
    assert replayed["review_count"] == first["review_count"]
    assert replayed["interval_days"] == first["interval_days"]
    assert len(kp_calls) == 1
