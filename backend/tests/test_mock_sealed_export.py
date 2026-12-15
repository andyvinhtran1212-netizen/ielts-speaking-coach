"""D-221 / MOCK-SEALED-EXPORT-1 (Option A): withhold unsealed mock exam data from account export."""

from __future__ import annotations

import asyncio
import io
import json
import zipfile
from types import SimpleNamespace

import pytest

from services import account_export as ex

U1 = "00000000-0000-0000-0000-000000009001"


class _FakeStorage(ex.StorageAdapter):
    def __init__(self):
        super().__init__(client=object())
        self.objects: dict[tuple[str, str], bytes] = {}

    def list_prefix(self, bucket, prefix):
        prefix = prefix.rstrip("/")
        return sorted(
            p for b, p in self.objects
            if b == bucket and (not prefix or p.startswith(prefix + "/"))
        )

    def download(self, bucket, path):
        return self.objects[(bucket, path)]

    def upload(self, bucket, path, data, content_type):
        assert content_type == "application/zip"
        self.objects[(bucket, path)] = data


def _full_mock_fixture():
    data = {
        "mock_exam_sittings.user_id": [
            {"id": "sit-sealed", "user_id": U1, "status": "graded", "sealed": True},
            {"id": "sit-pub", "user_id": U1, "status": "released", "sealed": False},
            {"id": "sit-void", "user_id": U1, "status": "void", "sealed": True},
        ],
        "mock_exam_reviews.sitting_id": [
            {"id": "rev-sealed", "sitting_id": "sit-sealed", "final_bands": {"overall": 7.5}},
            {"id": "rev-pub", "sitting_id": "sit-pub", "final_bands": {"overall": 6.5}},
            {"id": "rev-void", "sitting_id": "sit-void", "final_bands": {"overall": 5.5}},
        ],
        "sessions.user_id": [
            {"id": "sess-sealed", "user_id": U1, "sitting_id": "sit-sealed", "status": "completed", "overall_band": 7.5},
            {"id": "sess-pub", "user_id": U1, "sitting_id": "sit-pub", "status": "completed", "overall_band": 6.5},
            {"id": "sess-void", "user_id": U1, "sitting_id": "sit-void", "status": "completed", "overall_band": 5.5},
            {"id": "sess-free", "user_id": U1, "sitting_id": None, "status": "completed", "overall_band": 7.0},
        ],
        "responses.session_id": [
            {"id": "resp-sealed", "session_id": "sess-sealed", "transcript": "sealed speech", "audio_storage_path": f"{U1}/sess-sealed/q1.webm"},
            {"id": "resp-sealed-custom", "session_id": "sess-sealed", "transcript": "sealed custom", "audio_storage_path": f"{U1}/custom/sealed-extra.webm"},
            {"id": "resp-pub", "session_id": "sess-pub", "transcript": "published speech", "audio_storage_path": f"{U1}/sess-pub/q1.webm"},
            {"id": "resp-void", "session_id": "sess-void", "transcript": "void speech", "audio_storage_path": f"{U1}/sess-void/q1.webm"},
            {"id": "resp-free", "session_id": "sess-free", "transcript": "free speech", "audio_storage_path": f"{U1}/sess-free/q1.webm"},
        ],
        "questions.session_id": [
            {"id": "q-sealed", "session_id": "sess-sealed"},
            {"id": "q-pub", "session_id": "sess-pub"},
        ],
        "speaking_progress_marks.user_id": [
            {"id": "spm-sealed", "user_id": U1, "session_id": "sess-sealed", "response_id": "resp-sealed"},
            {"id": "spm-free", "user_id": U1, "session_id": "sess-free", "response_id": "resp-free"},
        ],
        "writing_essays.student_id": [
            {"id": "essay-sealed", "sitting_id": "sit-sealed", "body": "sealed essay"},
            {"id": "essay-pub", "sitting_id": "sit-pub", "body": "pub essay"},
            {"id": "essay-void", "sitting_id": "sit-void", "body": "void essay"},
            {"id": "essay-free", "sitting_id": None, "body": "free essay"},
        ],
        "writing_feedback.essay_id": [
            {"id": "wf-sealed", "essay_id": "essay-sealed", "overall_band_score": 7.5},
            {"id": "wf-pub", "essay_id": "essay-pub", "overall_band_score": 6.5},
            {"id": "wf-void", "essay_id": "essay-void", "overall_band_score": 5.5},
        ],
        "writing_grade_ratings.essay_id": [
            {"id": "wgr-sealed", "essay_id": "essay-sealed", "rating": 4},
            {"id": "wgr-pub", "essay_id": "essay-pub", "rating": 5},
        ],
        "writing_jobs.essay_id": [
            {"id": "wj-sealed", "essay_id": "essay-sealed"},
            {"id": "wj-pub", "essay_id": "essay-pub"},
        ],
        "instructor_reviews.essay_id": [
            {"id": "ir-sealed", "essay_id": "essay-sealed"},
            {"id": "ir-pub", "essay_id": "essay-pub"},
        ],
        "essay_regrade_requests.student_id": [
            {"id": "err-sealed", "essay_id": "essay-sealed"},
            {"id": "err-pub", "essay_id": "essay-pub"},
        ],
        "writing_assignments.student_id": [
            {"id": "wa-sealed", "essay_id": "essay-sealed"},
            {"id": "wa-pub", "essay_id": "essay-pub"},
        ],
        "writing_self_practice_sessions.user_id": [
            {"id": "wsp-sealed", "provisional_essay_id": "essay-sealed"},
            {"id": "wsp-free", "essay_id": "essay-free"},
        ],
        "reading_test_attempts.user_id": [
            {"id": "ra-sealed", "sitting_id": "sit-sealed", "band": 8.0},
            {"id": "ra-pub", "sitting_id": "sit-pub", "band": 7.0},
            {"id": "ra-void", "sitting_id": "sit-void", "band": 6.0},
            {"id": "ra-free", "sitting_id": None, "band": 7.5},
        ],
        "reading_attempt_answers.attempt_id": [
            {"attempt_id": "ra-sealed", "q_num": 1, "user_answer": "A"},
            {"attempt_id": "ra-pub", "q_num": 1, "user_answer": "B"},
            {"attempt_id": "ra-free", "q_num": 1, "user_answer": "C"},
        ],
        "listening_test_attempts.user_id": [
            {"id": "la-sealed", "sitting_id": "sit-sealed", "band": 7.5},
            {"id": "la-pub", "sitting_id": "sit-pub", "band": 6.5},
        ],
        "exercise_book_attempt_links.attempt_id": [
            {"attempt_id": "la-sealed", "activity_id": "act-1"},
            {"attempt_id": "la-pub", "activity_id": "act-1"},
        ],
        "listening_programme_feedback_reveals.attempt_id": [
            {"attempt_id": "la-sealed", "q_num": 2},
            {"attempt_id": "la-pub", "q_num": 2},
        ],
        "mock_item_attempts.learner_id": [
            {"id": "mia-sealed-r", "reading_attempt_id": "ra-sealed", "score_awarded": 1},
            {"id": "mia-sealed-l", "listening_attempt_id": "la-sealed", "score_awarded": 1},
            {"id": "mia-pub-r", "reading_attempt_id": "ra-pub", "score_awarded": 1},
        ],
        "mock_post_test_captures.learner_id": [
            {"id": "ptc-sealed-r", "reading_attempt_id": "ra-sealed"},
            {"id": "ptc-sealed-l", "listening_attempt_id": "la-sealed"},
            {"id": "ptc-pub-r", "reading_attempt_id": "ra-pub"},
        ],
        "mock_correction_sessions.learner_id": [
            {"id": "mcs-sealed", "item_attempt_id": "mia-sealed-r"},
            {"id": "mcs-pub", "item_attempt_id": "mia-pub-r"},
        ],
        "mock_error_hypotheses.learner_id": [
            {"id": "meh-sealed-item", "evidence_ids": ["mia-sealed-r"]},
            {"id": "meh-sealed-corr", "evidence_ids": ["mcs-sealed"]},
            {"id": "meh-pub", "evidence_ids": ["mia-pub-r"]},
        ],
        "grammar_recommendations.user_id": [
            {"id": "gr-sealed", "session_id": "sess-sealed", "grammar_issue": "tense"},
            {"id": "gr-pub", "session_id": "sess-pub", "grammar_issue": "articles"},
            {"id": "gr-free", "session_id": "sess-free", "grammar_issue": "clauses"},
        ],
        "kp_evidence.user_id": [
            {"id": "kpe-sealed-sess", "context": {"session_id": "sess-sealed"}},
            {"id": "kpe-sealed-resp", "context": {"response_id": "resp-sealed"}},
            {"id": "kpe-pub", "context": {"session_id": "sess-pub", "response_id": "resp-pub"}},
            {"id": "kpe-quiz", "context": {"quiz_session_id": "qs-1"}},
        ],
        "user_kp_mastery.user_id": [{"kp_id": "kp-1", "mastery": 0.8}],
        "user_kp_dimension_mastery.user_id": [{"kp_id": "kp-1", "dimension": "grammar", "mastery": 0.7}],
    }
    return data


def _ids(rows, key="id"):
    return [r[key] for r in rows]


def test_withhold_sealed_mock_keeps_published_void_and_regular_while_withholding_all_sealed_chains():
    data = _full_mock_fixture()
    left_out = ex.withhold_sealed_mock(data, [])

    # mock_exam_sittings rows stay present (no bands on sitting row itself)
    assert _ids(data["mock_exam_sittings.user_id"]) == ["sit-sealed", "sit-pub", "sit-void"]

    assert _ids(data["mock_exam_reviews.sitting_id"]) == ["rev-pub", "rev-void"]
    assert _ids(data["sessions.user_id"]) == ["sess-pub", "sess-void", "sess-free"]
    assert _ids(data["responses.session_id"]) == ["resp-pub", "resp-void", "resp-free"]
    assert _ids(data["questions.session_id"]) == ["q-pub"]
    assert _ids(data["speaking_progress_marks.user_id"]) == ["spm-free"]

    assert _ids(data["writing_essays.student_id"]) == ["essay-pub", "essay-void", "essay-free"]
    assert _ids(data["writing_feedback.essay_id"]) == ["wf-pub", "wf-void"]
    assert _ids(data["writing_grade_ratings.essay_id"]) == ["wgr-pub"]
    assert _ids(data["writing_jobs.essay_id"]) == ["wj-pub"]
    assert _ids(data["instructor_reviews.essay_id"]) == ["ir-pub"]
    assert _ids(data["essay_regrade_requests.student_id"]) == ["err-pub"]
    assert _ids(data["writing_assignments.student_id"]) == ["wa-pub"]
    assert _ids(data["writing_self_practice_sessions.user_id"]) == ["wsp-free"]

    assert _ids(data["reading_test_attempts.user_id"]) == ["ra-pub", "ra-void", "ra-free"]
    assert _ids(data["reading_attempt_answers.attempt_id"], "attempt_id") == ["ra-pub", "ra-free"]
    assert _ids(data["listening_test_attempts.user_id"]) == ["la-pub"]
    assert _ids(data["exercise_book_attempt_links.attempt_id"], "attempt_id") == ["la-pub"]
    assert _ids(data["listening_programme_feedback_reveals.attempt_id"], "attempt_id") == ["la-pub"]

    # Two-step mock correction chain & captures
    assert _ids(data["mock_item_attempts.learner_id"]) == ["mia-pub-r"]
    assert _ids(data["mock_post_test_captures.learner_id"]) == ["ptc-pub-r"]
    assert _ids(data["mock_correction_sessions.learner_id"]) == ["mcs-pub"]
    assert _ids(data["mock_error_hypotheses.learner_id"]) == ["meh-pub"]

    assert _ids(data["grammar_recommendations.user_id"]) == ["gr-pub", "gr-free"]
    assert _ids(data["kp_evidence.user_id"]) == ["kpe-pub", "kpe-quiz"]

    # Aggregates stay intact
    assert len(data["user_kp_mastery.user_id"]) == 1
    assert len(data["user_kp_dimension_mastery.user_id"]) == 1

    assert {"part": "mock_exam", "sitting_id": "sit-sealed", "reason": "results_not_published"} in left_out
    assert {
        "part": "mock_exam",
        "sitting_id": "sit-void",
        "reason": "mock_exam_void",
        "note": "Ca thi đã huỷ; dữ liệu xuất nguyên trạng, không phải kết quả chính thức",
    } in left_out


def test_missing_sitting_row_and_null_sealed_fail_closed():
    data = {
        "mock_exam_sittings.user_id": [
            {"id": "sit-null", "user_id": U1, "status": "submitted", "sealed": None},
        ],
        "sessions.user_id": [
            {"id": "sess-orphan", "user_id": U1, "sitting_id": "sit-missing"},
            {"id": "sess-null-sealed", "user_id": U1, "sitting_id": "sit-null"},
            {"id": "sess-free", "user_id": U1, "sitting_id": None},
        ],
    }
    left_out = ex.withhold_sealed_mock(data, [])
    assert _ids(data["sessions.user_id"]) == ["sess-free"]
    assert {"part": "mock_exam", "sitting_id": "sit-missing", "reason": "results_not_published"} in left_out
    assert {"part": "mock_exam", "sitting_id": "sit-null", "reason": "results_not_published"} in left_out


def test_sittings_table_skipped_or_missing_withholds_all_mock_data_including_void():
    data = _full_mock_fixture()
    del data["mock_exam_sittings.user_id"]
    skipped = [{"table": "mock_exam_sittings", "reason": "table_not_present"}]

    left_out = ex.withhold_sealed_mock(data, skipped)

    assert data["mock_exam_reviews.sitting_id"] == []
    assert _ids(data["sessions.user_id"]) == ["sess-free"]
    assert _ids(data["responses.session_id"]) == ["resp-free"]
    assert _ids(data["writing_essays.student_id"]) == ["essay-free"]
    assert _ids(data["reading_test_attempts.user_id"]) == ["ra-free"]
    assert data["listening_test_attempts.user_id"] == []
    assert data["mock_item_attempts.learner_id"] == []
    assert data["mock_correction_sessions.learner_id"] == []
    assert data["mock_post_test_captures.learner_id"] == []
    assert data["mock_error_hypotheses.learner_id"] == []
    assert _ids(data["grammar_recommendations.user_id"]) == ["gr-free"]
    assert _ids(data["kp_evidence.user_id"]) == ["kpe-quiz"]
    assert {"part": "mock_exam", "sitting_id": "sit-void", "reason": "results_not_published"} in left_out
    assert not any(entry.get("reason") == "mock_exam_void" for entry in left_out)


@pytest.mark.parametrize("bad_evidence", ["not-a-list", {"bad": 1}, [123], None])
def test_unreadable_mock_error_hypotheses_fail_closed_when_sealed_sitting_exists(bad_evidence):
    data = {
        "mock_exam_sittings.user_id": [
            {"id": "sit-sealed", "user_id": U1, "status": "graded", "sealed": True},
        ],
        "mock_error_hypotheses.learner_id": [
            {"id": "meh-valid", "evidence_ids": ["unrelated-id"]},
            {"id": "meh-bad", "evidence_ids": bad_evidence},
        ],
    }
    left_out = ex.withhold_sealed_mock(data, [])
    assert data["mock_error_hypotheses.learner_id"] == []
    assert {"part": "mock_error_hypotheses", "reason": "unreadable_evidence_ids_with_sealed_mock"} in left_out


def test_run_one_omits_sealed_pdf_and_audio_from_zip(monkeypatch):
    data = _full_mock_fixture()
    storage = _FakeStorage()
    storage.objects[("audio-responses", f"{U1}/sess-sealed/q1.webm")] = b"sealed-audio"
    storage.objects[("audio-responses", f"{U1}/custom/sealed-extra.webm")] = b"sealed-custom-audio"
    storage.objects[("audio-responses", f"{U1}/sess-pub/q1.webm")] = b"pub-audio"
    storage.objects[("audio-responses", f"{U1}/sess-void/q1.webm")] = b"void-audio"
    storage.objects[("audio-responses", f"{U1}/sess-free/q1.webm")] = b"free-audio"

    claim = ex.Claim(id="exp-1", user_id=U1, claim_token="tok-1", owner="w1")

    async def fake_claim_next(_engine, _owner, _lease):
        return claim

    async def fake_collect_rows(_engine, _uid):
        return data, []

    async def fake_renew(_engine, _claim, _lease):
        return True

    async def fake_complete(_engine, _claim, _size, _days):
        return SimpleNamespace(isoformat=lambda: "2026-12-22T00:00:00+00:00")

    async def fake_send_letter(*_args, **_kwargs):
        return None

    async def fake_pdf(session_id):
        return b"%PDF-" + session_id.encode()

    monkeypatch.setattr(ex, "claim_next", fake_claim_next)
    monkeypatch.setattr(ex, "collect_rows", fake_collect_rows)
    monkeypatch.setattr(ex, "renew", fake_renew)
    monkeypatch.setattr(ex, "complete", fake_complete)
    monkeypatch.setattr(ex, "_send_ready_letter", fake_send_letter)

    result = asyncio.run(ex.run_one(
        engine=object(),
        owner="w1",
        storage=storage,
        lease_seconds=300,
        max_bytes=10_000_000,
        link_days=7,
        render_pdf=fake_pdf,
    ))
    assert result == "ready"
    blob = storage.objects[(ex.EXPORT_BUCKET, claim.path)]
    with zipfile.ZipFile(io.BytesIO(blob)) as zf:
        names = set(zf.namelist())
        assert "speaking/sess-sealed.pdf" not in names
        assert "speaking/sess-pub.pdf" in names
        assert "speaking/sess-void.pdf" in names
        assert "speaking/sess-free.pdf" in names

        assert f"recordings/{U1}/sess-sealed/q1.webm" not in names
        assert f"recordings/{U1}/custom/sealed-extra.webm" not in names
        assert f"recordings/{U1}/sess-pub/q1.webm" in names
        assert f"recordings/{U1}/sess-void/q1.webm" in names
        assert f"recordings/{U1}/sess-free/q1.webm" in names

        manifest = json.loads(zf.read("manifest.json"))
        assert {"part": "mock_exam", "sitting_id": "sit-sealed", "reason": "results_not_published"} in manifest["left_out"]
        assert any(
            item.get("sitting_id") == "sit-void" and item.get("reason") == "mock_exam_void"
            for item in manifest["left_out"]
        )
