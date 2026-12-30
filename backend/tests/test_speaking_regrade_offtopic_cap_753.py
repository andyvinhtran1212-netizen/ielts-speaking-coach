"""Mục 753 (D-929 / D-918): SPEAKING-REGRADE-OFFTOPIC-CAP-1 tests.

Pins every requirement of 753.md with fake AI (0 live AI calls):
  - Practice off-topic: overall 7.0 -> 5.0, band_fc stays 7.0
  - Exam off-topic: band_fc 7.0 -> 4.0, overall <= 5.0, note prepended, session aggregate matches
  - AI below cap is never raised (practice 4.0 stays 4.0; exam FC 3.5 stays 3.5)
  - On-topic verdict preserved without penalty or off_topic_penalty_applied
  - Re-transcribed audio drops off_topic_verdict and does not penalize
  - Corrupt / _failed / missing / non-bool is_on_topic never penalizes and drops verdict key
  - Stale off_topic_penalty_applied is never copied from prior feedback
  - AI call count equals 688 (exactly 1 _claude_grade call, zero judge calls)
"""

from __future__ import annotations

import asyncio
import json

import pytest

from routers import sessions as sessions_mod
from routers.admin import sessions as admin_sessions
from test_speaking_regrade_keep_signals_688 import (
    _FakeDB,
    _old_feedback,
    _patch_regrade,
    _resp,
    _session,
)


def _run(monkeypatch, *, mode="practice", old_fb=None, new_grading=None, transcript=None, stt_text=None, extra_resp=None):
    resp = _resp(feedback=old_fb) if transcript is None else _resp(transcript=transcript, feedback=old_fb)
    if extra_resp:
        resp.update(extra_resp)
    db = _FakeDB(responses=[resp], sessions=[_session(mode)])
    grade_mock = _patch_regrade(monkeypatch, db, new_grading or {}, stt_text=stt_text)
    monkeypatch.setattr(sessions_mod, "supabase_admin", db)
    out = asyncio.run(admin_sessions._run_regrade_response(db.tables["responses"][0], _session(mode), "Q?", "a@b.c"))
    saved_resp = db.tables["responses"][0]
    saved_fb = json.loads(saved_resp["feedback"])
    session_bands = admin_sessions._regrade_compute_session_bands("s1")
    return out, saved_resp, saved_fb, session_bands, grade_mock


def test_practice_off_topic_caps_overall_at_5_without_criterion_bands(monkeypatch):
    out, saved_resp, saved_fb, session_bands, grade_mock = _run(
        monkeypatch,
        mode="practice",
        old_fb=_old_feedback(off_topic_verdict={"is_on_topic": False, "reasoning": "off topic"}),
        # Practice grading has no band_fc / band_lr / band_gra criterion bands.
        new_grading={"overall_band": 7.0, "fc_feedback": "Good flow."},
    )
    assert out["overall_band"] == 5.0
    assert saved_resp["overall_band"] == 5.0
    assert "band_fc" not in saved_fb
    assert saved_fb["off_topic_verdict"] == {"is_on_topic": False, "reasoning": "off topic"}
    assert saved_fb["off_topic_penalty_applied"] is True
    assert session_bands["overall_band"] == 5.0
    assert session_bands == sessions_mod._compute_session_bands("s1")
    assert grade_mock.call_count == 1


def test_exam_off_topic_caps_fc_at_4_and_overall_at_5_after_pronunciation_merge(monkeypatch):
    out, saved_resp, saved_fb, session_bands, grade_mock = _run(
        monkeypatch,
        mode="test_full",
        old_fb=_old_feedback(off_topic_verdict={"is_on_topic": False, "reasoning": "wrong topic"}),
        new_grading={"band_fc": 7.0, "band_lr": 7.0, "band_gra": 7.0, "overall_band": 7.0, "fc_feedback": "Fluent."},
        extra_resp={"pronunciation_score": 85, "pronunciation_fluency": 85},
    )
    assert saved_fb["band_fc"] == 4.0
    assert saved_fb["overall_band"] <= 5.0
    assert saved_resp["overall_band"] == saved_fb["overall_band"]
    assert out["overall_band"] == saved_fb["overall_band"]
    assert saved_fb["off_topic_penalty_applied"] is True
    assert saved_fb["fc_feedback"].lstrip().startswith("⚠")
    assert session_bands["band_fc"] == 4.0
    assert session_bands == sessions_mod._compute_session_bands("s1")
    assert grade_mock.call_count == 1


def test_exam_two_response_session_matches_first_grade_formula(monkeypatch):
    r1 = _resp(
        feedback=json.dumps({
            "band_fc": 7.0,
            "band_lr": 7.0,
            "band_gra": 7.0,
            "band_p": 7.0,
            "overall_band": 7.0,
        }),
    )
    r1["id"] = "r1"
    r1["overall_band"] = 7.0
    r2 = _resp(
        feedback=_old_feedback(off_topic_verdict={"is_on_topic": False, "reasoning": "off topic"}),
    )
    r2["id"] = "r2"
    db = _FakeDB(responses=[r1, r2], sessions=[_session("test_full")])
    grade_mock = _patch_regrade(
        monkeypatch,
        db,
        {"band_fc": 7.0, "band_lr": 7.0, "band_gra": 7.0, "band_p": 7.0, "overall_band": 7.0},
    )
    monkeypatch.setattr(sessions_mod, "supabase_admin", db)

    asyncio.run(admin_sessions._run_regrade_response(r2, _session("test_full"), "Q2?", "a@b.c"))
    saved_r2 = next(r for r in db.tables["responses"] if r["id"] == "r2")
    saved_fb2 = json.loads(saved_r2["feedback"])
    assert saved_fb2["band_fc"] == 4.0
    assert saved_fb2["overall_band"] == 5.0
    assert saved_r2["overall_band"] == 5.0
    assert saved_fb2["off_topic_penalty_applied"] is True

    regrade_bands = admin_sessions._regrade_compute_session_bands("s1")
    first_grade_bands = sessions_mod._compute_session_bands("s1")
    assert regrade_bands == first_grade_bands
    assert regrade_bands["band_fc"] == 5.5
    assert regrade_bands["overall_band"] == 6.5
    assert grade_mock.call_count == 1


def test_off_topic_never_raises_bands_already_below_cap(monkeypatch):
    _out_p, _sr_p, fb_p, sb_p, _gm_p = _run(
        monkeypatch,
        mode="practice",
        old_fb=_old_feedback(off_topic_verdict={"is_on_topic": False, "reasoning": "off topic"}),
        new_grading={"overall_band": 4.0},
    )
    assert fb_p["overall_band"] == 4.0
    assert "band_fc" not in fb_p
    assert sb_p["overall_band"] == 4.0
    assert sb_p == sessions_mod._compute_session_bands("s1")
    assert fb_p["off_topic_penalty_applied"] is True

    _out_e, _sr_e, fb_e, sb_e, _gm_e = _run(
        monkeypatch,
        mode="test_full",
        old_fb=_old_feedback(off_topic_verdict={"is_on_topic": False, "reasoning": "off topic"}),
        new_grading={"band_fc": 3.5, "band_lr": 3.5, "band_gra": 3.5, "overall_band": 3.5},
    )
    assert fb_e["band_fc"] == 3.5
    assert fb_e["overall_band"] == 3.5
    assert sb_e["band_fc"] == 3.5
    assert sb_e == sessions_mod._compute_session_bands("s1")
    assert fb_e["off_topic_penalty_applied"] is True


def test_on_topic_verdict_kept_without_penalty(monkeypatch):
    _out, saved_resp, saved_fb, session_bands, grade_mock = _run(
        monkeypatch,
        mode="test_full",
        old_fb=_old_feedback(
            off_topic_verdict={"is_on_topic": True, "reasoning": "answers prompt"},
            off_topic_penalty_applied=True,
        ),
        new_grading={"band_fc": 7.0, "band_lr": 7.0, "band_gra": 7.0, "overall_band": 7.0},
    )
    assert saved_fb["band_fc"] == 7.0
    assert saved_fb["overall_band"] == 7.0
    assert saved_resp["overall_band"] == 7.0
    assert session_bands["overall_band"] == 7.0
    assert saved_fb["off_topic_verdict"] == {"is_on_topic": True, "reasoning": "answers prompt"}
    assert "off_topic_penalty_applied" not in saved_fb
    assert grade_mock.call_count == 1


def test_retranscribed_drops_off_topic_verdict_and_does_not_penalize(monkeypatch):
    out, saved_resp, saved_fb, session_bands, grade_mock = _run(
        monkeypatch,
        mode="test_full",
        transcript="hi",
        stt_text=(
            "Actually I answered the question in full detail about my hometown and local transport. "
            "Every morning I take the bus along the main avenue near the river park, meet several "
            "neighbors on the way to work, and enjoy seeing how clean and quiet the streets stay "
            "throughout the entire week."
        ),
        old_fb=_old_feedback(
            off_topic_verdict={"is_on_topic": False, "reasoning": "too short"},
            off_topic_penalty_applied=True,
        ),
        new_grading={"band_fc": 7.0, "band_lr": 7.0, "band_gra": 7.0, "overall_band": 7.0},
    )
    assert out["re_transcribed"] is True
    assert "off_topic_verdict" not in saved_fb
    assert "off_topic_penalty_applied" not in saved_fb
    assert saved_fb["band_fc"] == 7.0
    assert saved_resp["overall_band"] == 7.0
    assert session_bands["overall_band"] == 7.0
    assert grade_mock.call_count == 1


@pytest.mark.parametrize("raw_fb", [
    None,
    "{not-valid-json",
    json.dumps({"_failed": True, "off_topic_verdict": {"is_on_topic": False, "reasoning": "bad"}}),
    json.dumps({"off_topic_penalty_applied": True}),
    json.dumps({"off_topic_verdict": {"reasoning": "missing bool"}}),
    json.dumps({"off_topic_verdict": {"is_on_topic": "false", "reasoning": "string bool"}}),
    json.dumps({"off_topic_verdict": {"is_on_topic": 0, "reasoning": "int bool"}}),
    json.dumps({"off_topic_verdict": {"off_topic": True, "reason": "wrong schema"}}),
])
def test_corrupt_failed_or_invalid_verdict_does_not_penalize_or_keep_key(monkeypatch, raw_fb):
    _out, saved_resp, saved_fb, session_bands, grade_mock = _run(
        monkeypatch,
        mode="test_full",
        old_fb=raw_fb,
        new_grading={"band_fc": 7.0, "band_lr": 7.0, "band_gra": 7.0, "overall_band": 7.0},
    )
    assert saved_fb["band_fc"] == 7.0
    assert saved_fb["overall_band"] == 7.0
    assert saved_resp["overall_band"] == 7.0
    assert session_bands["overall_band"] == 7.0
    assert "off_topic_verdict" not in saved_fb
    assert "off_topic_penalty_applied" not in saved_fb
    assert grade_mock.call_count == 1
