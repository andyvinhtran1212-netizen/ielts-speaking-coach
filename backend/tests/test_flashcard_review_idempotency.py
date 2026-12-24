"""Route-level source contract for replay-safe flashcard reviews."""

from pathlib import Path


SOURCE = (
    Path(__file__).resolve().parents[1] / "routers" / "flashcards.py"
).read_text(encoding="utf-8")


def _submit_source() -> str:
    return SOURCE.split("async def submit_review(", 1)[1].split(
        '@user_router.get("/stats")', 1,
    )[0]


def test_existing_receipt_bypasses_limit_and_input_drift_conflicts(monkeypatch):
    import asyncio
    import uuid
    from types import SimpleNamespace
    from unittest.mock import MagicMock

    import pytest
    from fastapi import HTTPException
    from routers import flashcards

    rid = uuid.uuid4()
    fake_sb = MagicMock()
    calls: list[str] = []

    async def _fake_user(_auth):
        return {"id": "u-1"}

    monkeypatch.setattr(flashcards, "get_supabase_user", _fake_user)
    monkeypatch.setattr(flashcards, "_require_flashcards_enabled", lambda _u: None)
    monkeypatch.setattr(flashcards, "_user_sb", lambda _t: fake_sb)
    monkeypatch.setattr(
        flashcards,
        "_load_review_receipt",
        lambda _sb, _uid, _rid: {"vocabulary_id": "v-1", "rating": "good"},
    )
    monkeypatch.setattr(
        flashcards,
        "enforce_flashcard_rate_limit",
        lambda **_k: calls.append("limit"),
    )

    body = flashcards.ReviewRequest(rating="easy", client_review_id=rid)
    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(flashcards.submit_review("v-1", body, authorization="Bearer tok"))
    assert exc_info.value.status_code == 409
    assert exc_info.value.detail == "Thẻ này đã được lưu với mức đánh giá khác. Tải lại trang để ôn tiếp."
    assert calls == []
    assert _submit_source().index("existing_receipt = _load_review_receipt") < _submit_source().index("enforce_flashcard_rate_limit(")


def test_quota_boundary_rechecks_a_concurrently_committed_receipt():
    block = _submit_source()
    assert "except HTTPException as limit_error:" in block
    assert "if limit_error.status_code != 429 or not body.client_review_id:" in block
    assert block.count("_load_review_receipt(sb, user_id, client_review_id)") == 2
    assert "if not existing_receipt:\n                raise" in block


def test_atomic_rpc_receipt_is_authoritative_and_kp_evidence_runs_once():
    block = _submit_source()
    assert 'sb.rpc("fn_apply_srs_review_idempotent"' in block
    assert '"p_client_review_id": client_review_id' in block
    assert '"p_rating":           body.rating' in block
    assert 'replayed = persisted.get("replayed")' in block
    assert "if not replayed:\n        kp_evidence.record_srs_review(" in block
    assert '"replayed":       replayed' in block
    assert 'table("flashcard_review_log").insert' not in block
    assert "if _is_review_idempotency_conflict(e):" in block
    assert '"already bound to different input" in str(e).lower()' not in block


def test_idempotency_lookup_fails_closed():
    helper = SOURCE.split("def _load_review_receipt(", 1)[1].split(
        '@user_router.post("/{vocab_id}/review")', 1,
    )[0]
    assert "raise HTTPException(500, \"Could not verify review idempotency.\")" in helper
