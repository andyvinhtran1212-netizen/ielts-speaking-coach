"""Course B05 pronunciation: content, batching and normalized feedback."""

from __future__ import annotations

import io
import json
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from pydub import AudioSegment
from pydub.generators import Sine

from services import course_pronunciation as cp
from scripts.setup_course_pronunciation import _load


ROOT = Path(__file__).resolve().parents[1]
CONTENT = ROOT / "data" / "course_pronunciation" / "C1-B05.json"
MIGRATION = ROOT / "migrations" / "222_course_pronunciation_submissions.sql"
HARDENING_MIGRATION = (
    ROOT / "migrations" / "223_course_pronunciation_service_role_grants.sql"
)


def _decoded(order: int, *, duration_ms: int = 4_000, text: str | None = None):
    return cp.DecodedRecording(
        sentence={
            "id": f"S{order}",
            "order": order,
            "text": text or f"Sentence number {order}",
        },
        audio=AudioSegment.silent(duration=duration_ms, frame_rate=16_000),
    )


def test_b05_content_has_exactly_fifteen_ordered_british_shadowing_sentences():
    data = json.loads(CONTENT.read_text(encoding="utf-8"))
    assert data["bank_code"] == "C1-B05"
    assert data["locale"] == "en-GB"
    assert (data["voice_engine"], data["voice"]) == ("kokoro", "bf_emma")
    assert data["playback_rates"] == [0.85, 1.0]
    assert [row["order"] for row in data["sentences"]] == list(range(1, 16))
    assert [row["id"] for row in data["sentences"]] == [
        f"C1-B05-PRON-V3-{order:02d}" for order in range(1, 16)
    ]
    assert len({row["id"] for row in data["sentences"]}) == 15
    assert data["sentences"][0]["text"] == (
        "Air quality in rural areas is much better than that in industrial zones."
    )
    assert data["sentences"][-1]["text"] == (
        "The bikes made in Vietnam are more expensive than the bikes from China."
    )


def test_setup_dry_validation_does_not_need_database_credentials():
    data, content_hash = _load(CONTENT)
    assert data["bank_code"] == "C1-B05"
    assert len(content_hash) == 64


def test_batching_caps_each_azure_call_at_three_sentences():
    batches = cp._pack_batches([_decoded(order) for order in range(1, 13)])
    assert [len(batch) for batch in batches] == [3, 3, 3, 3]


def test_invalid_browser_audio_fails_before_any_azure_call(monkeypatch):
    monkeypatch.setattr(cp.azure_pronunciation, "_convert_to_wav", lambda _data: None)
    with pytest.raises(cp.CoursePronunciationError) as caught:
        cp._decode_recording(
            cp.Recording("S1", b"not-audio", "audio/webm"),
            {"id": "S1", "order": 1, "text": "The air is cleaner."},
        )
    assert caught.value.status_code == 422
    assert "câu 1" in caught.value.message


def _wav(audio: AudioSegment) -> bytes:
    output = io.BytesIO()
    audio.export(output, format="wav")
    return output.getvalue()


def test_silent_browser_audio_is_rejected_before_any_azure_call(monkeypatch):
    silence = _wav(AudioSegment.silent(duration=1_000, frame_rate=16_000))
    monkeypatch.setattr(cp.azure_pronunciation, "_convert_to_wav", lambda data: data)
    with pytest.raises(cp.CoursePronunciationError) as caught:
        cp._decode_recording(
            cp.Recording("S1", silence, "audio/wav"),
            {"id": "S1", "order": 1, "text": "The air is cleaner."},
        )
    assert caught.value.status_code == 422
    assert "Không nghe thấy giọng nói" in caught.value.message


def test_quiet_but_audible_browser_audio_is_accepted(monkeypatch):
    quiet_tone = _wav(Sine(440).to_audio_segment(duration=1_000).apply_gain(-45))
    monkeypatch.setattr(cp.azure_pronunciation, "_convert_to_wav", lambda data: data)
    decoded = cp._decode_recording(
        cp.Recording("S1", quiet_tone, "audio/wav"),
        {"id": "S1", "order": 1, "text": "The air is cleaner."},
    )
    assert len(decoded.audio) == 1_000


def test_batching_also_respects_short_audio_limit():
    batches = cp._pack_batches([
        _decoded(1, duration_ms=13_800),
        _decoded(2, duration_ms=13_800),
        _decoded(3, duration_ms=1_000),
    ])
    assert [[item.sentence["order"] for item in batch] for batch in batches] == [
        [1], [2, 3],
    ]
    assert all(
        sum(len(item.audio) for item in batch)
        + cp.SENTENCE_GAP_MS * (len(batch) - 1) <= cp.MAX_BATCH_MS
        for batch in batches
    )


def test_sentence_feedback_marks_omissions_and_weak_words():
    batch = [_decoded(1, text="The air is cleaner"), _decoded(2, text="Buses start earlier")]
    provider = {"words": [
        {"word": "The", "accuracy_score": 92, "error_type": "None", "phonemes": []},
        {"word": "air", "accuracy_score": 66, "error_type": "None", "phonemes": []},
        {"word": "cleaner", "accuracy_score": 81, "error_type": "None", "phonemes": []},
        {"word": "Buses", "accuracy_score": 90, "error_type": "None", "phonemes": []},
        {"word": "start", "accuracy_score": 88, "error_type": "None", "phonemes": []},
        {"word": "earlier", "accuracy_score": 85, "error_type": "None", "phonemes": []},
    ]}
    rows = cp._align_sentence_results(batch, provider)
    assert rows[0]["completeness_score"] == 75.0
    assert [(word["word"], word["error_type"]) for word in rows[0]["weak_words"]] == [
        ("air", "None"), ("is", "Omission"),
    ]
    assert rows[1]["accuracy_score"] == 87.7


@pytest.mark.parametrize(
    ("text", "spoken_words"),
    [
        (
            "If water reaches zero degrees Celsius, it freezes.",
            (
                "If", "water", "reaches", "zero", "degrees", "Celsius", "it",
                "freezes",
            ),
        ),
        (
            "The number rose sharply after twenty ten.",
            ("The", "number", "rose", "sharply", "after", "twenty", "ten"),
        ),
        (
            "The survey included one thousand two hundred workers.",
            (
                "The", "survey", "included", "one", "thousand", "two", "hundred",
                "workers",
            ),
        ),
    ],
)
def test_spelled_out_numeric_prompts_align_with_azure_words(text, spoken_words):
    words = [
        {"word": word, "accuracy_score": 90, "error_type": "None", "phonemes": []}
        for word in spoken_words
    ]

    rows = cp._align_sentence_results([_decoded(1, text=text)], {"words": words})

    assert rows[0]["completeness_score"] == 100.0
    assert [word["word"] for word in rows[0]["words"]] == [
        word["word"] for word in words
    ]
    assert "insertions" not in rows[0]


@pytest.mark.asyncio
async def test_course_batches_use_strict_british_reading_without_prosody_addon(monkeypatch):
    calls = []

    async def assess(**kwargs):
        calls.append(kwargs)
        return {"pronunciation_score": 80}

    monkeypatch.setattr(cp.azure_pronunciation, "assess_pronunciation", assess)
    batches = [[
        _decoded(1, duration_ms=500, text="The air is cleaner."),
        _decoded(2, duration_ms=500, text="The metro is reliable."),
    ]]
    assert await cp._grade_batches(
        batches,
        locale="en-GB",
        usage_user_id="user-1",
        usage_resource_id="submission-1",
        usage_attempt_no=2,
        usage_run_id="run-a",
    ) == [
        {"pronunciation_score": 80},
    ]
    assert calls[0]["locale"] == "en-GB"
    assert calls[0]["content_type"] == "audio/wav"
    assert calls[0]["enable_miscue"] is True
    assert calls[0]["enable_prosody"] is False
    assert calls[0]["reference_text"] == (
        "The air is cleaner. The metro is reliable."
    )
    assert calls[0]["usage_user_id"] == "user-1"
    assert calls[0]["usage_resource_id"] == "submission-1"
    assert calls[0]["usage_event_id"] == (
        "course-pronunciation:submission-1:attempt:2:run:run-a:batch:1"
    )
    assert calls[0]["audio_seconds"] == 1.0


@pytest.mark.asyncio
async def test_retry_runs_get_distinct_azure_usage_event_ids(monkeypatch):
    calls = []

    async def assess(**kwargs):
        calls.append(kwargs)
        return {"pronunciation_score": 80}

    monkeypatch.setattr(cp.azure_pronunciation, "assess_pronunciation", assess)
    batches = [[_decoded(1, duration_ms=500, text="The air is cleaner.")]]
    for run_id in ("run-first", "run-retry"):
        await cp._grade_batches(
            batches,
            locale="en-GB",
            usage_resource_id="submission-1",
            usage_attempt_no=1,
            usage_run_id=run_id,
        )

    assert calls[0]["usage_event_id"] != calls[1]["usage_event_id"]
    assert ":run:run-first:" in calls[0]["usage_event_id"]
    assert ":run:run-retry:" in calls[1]["usage_event_id"]


def test_all_empty_azure_batches_are_rejected_instead_of_saved_as_zero():
    silent_success = {
        "pronunciation_score": 0,
        "words": [{"word": "The", "accuracy_score": 0, "error_type": "Omission"}],
        "raw_payload": {"RecognitionStatus": "Success", "DisplayText": "."},
    }
    with pytest.raises(cp.CoursePronunciationError) as caught:
        cp._require_detected_speech([silent_success, silent_success])
    assert caught.value.status_code == 422
    assert "Không nghe thấy giọng nói" in caught.value.message


def test_actual_recognized_word_passes_provider_speech_guard():
    cp._require_detected_speech([{
        "words": [{"word": "cleaner", "accuracy_score": 31, "error_type": "Mispronunciation"}],
        "raw_payload": {"RecognitionStatus": "Success", "DisplayText": ""},
    }])


def test_migration_keeps_results_service_role_only_and_preserves_history():
    sql = MIGRATION.read_text(encoding="utf-8")
    assert "ALTER TABLE course_pronunciation_sets ENABLE ROW LEVEL SECURITY" in sql
    assert "ALTER TABLE course_pronunciation_submissions ENABLE ROW LEVEL SECURITY" in sql
    assert "UNIQUE (user_id, client_id)" in sql
    assert "course_pronunciation_sets(id) ON DELETE SET NULL" in sql
    assert "CREATE POLICY" not in sql


def test_course_migration_uses_the_next_unique_forward_number():
    assert MIGRATION.exists()
    assert not (ROOT / "migrations" / "215_course_pronunciation_submissions.sql").exists()
    assert [path.name for path in sorted((ROOT / "migrations").glob("222_*.sql"))] == [
        MIGRATION.name,
    ]
    assert [path.name for path in sorted((ROOT / "migrations").glob("223_*.sql"))] == [
        HARDENING_MIGRATION.name,
    ]


def test_course_tables_revoke_every_direct_client_role_privilege():
    sql = HARDENING_MIGRATION.read_text(encoding="utf-8")
    for table in ("course_pronunciation_sets", "course_pronunciation_submissions"):
        assert f"REVOKE ALL ON TABLE public.{table}" in sql
        assert f"GRANT ALL ON TABLE public.{table} TO service_role" in sql
    assert "FROM PUBLIC, anon, authenticated" in sql


def test_router_is_mounted_on_the_backend_app():
    main_source = (ROOT / "main.py").read_text(encoding="utf-8")
    assert "course_pronunciation_router" in main_source
    # W-03: mounted behind the learner activation gate (paid Azure scoring).
    assert "app.include_router(course_pronunciation_router, dependencies=_ACTIVE_LEARNER)" in main_source


def test_public_attempt_returns_idempotency_key_without_provider_payloads():
    public = cp._public_attempt({
        "id": "sub-1",
        "client_id": "client-1",
        "status": "completed",
        "results": {"sentences": [], "provider_payloads": [{"private": True}]},
    })
    assert public["client_id"] == "client-1"
    assert "provider_payloads" not in public["results"]


@pytest.mark.asyncio
async def test_two_retries_cannot_both_spend_azure_calls(monkeypatch):
    failed = {"id": "sub-1", "bank_id": "bank-1", "status": "failed"}
    states = iter([failed, {**failed, "status": "processing"}])
    exercise = {
        "id": "set-1", "title": "Shadowing", "locale": "en-GB",
        "provider": "azure", "voice": "bf_emma",
        "sentences": [{"id": "S1", "order": 1, "text": "The air is cleaner."}],
    }

    class EmptyUpdate:
        data = []

    class Query:
        def update(self, _payload): return self
        def eq(self, *_args): return self
        def execute(self): return EmptyUpdate()

    db = type("DB", (), {"table": lambda self, _name: Query()})()
    grade = AsyncMock()
    monkeypatch.setattr(cp, "supabase_admin", db)
    monkeypatch.setattr(cp, "_assignment_item", lambda *_args: {"id": "item-1"})
    monkeypatch.setattr(cp, "_set_for_bank", lambda *_args: exercise)
    monkeypatch.setattr(cp, "_existing_by_client", lambda *_args: next(states))
    monkeypatch.setattr(cp, "_decode_all", lambda *_args: [_decoded(1, text="The air is cleaner.")])
    monkeypatch.setattr(cp, "_grade_batches", grade)

    with pytest.raises(cp.CoursePronunciationError) as caught:
        await cp.submit(
            user_id="user-1", bank_id="bank-1", client_id="client-1",
            recordings=[cp.Recording("S1", b"audio", "audio/webm")],
        )
    assert caught.value.status_code == 409
    grade.assert_not_awaited()


# ── Mục 773 (D-964): deduplicate & sort weakest words in pronunciation summary ──

def _azure_payload(words: list[dict], *, pron: float = 70.0, fluency: float = 72.0) -> dict:
    return {
        "NBest": [{
            "PronScore": pron,
            "FluencyScore": fluency,
            "AccuracyScore": 71.0,
            "CompletenessScore": 90.0,
            "Words": words,
        }]
    }


def _word(text: str, score: float | None, err: str = "None") -> dict:
    item: dict = {"Word": text, "ErrorType": err}
    if score is not None:
        item["AccuracyScore"] = score
    return item


def test_m773_dedups_case_insensitively_lowest_first_and_keeps_scores_words():
    from services import azure_pronunciation as az

    payload = _azure_payload([
        _word("the", 40),
        _word("think", 50),
        _word("the", 45),
        _word("the", 30),
        _word("The", 55),
        _word("weather", 58),
    ])
    out = az._normalize(payload)
    line = next(x for x in out["short_summary"] if "luyện phát âm các từ:" in x)
    assert line == 'Bạn nên dành thêm thời gian luyện phát âm các từ: "the", "think", "weather".'
    assert out["pronunciation_score"] == 70.0
    assert out["fluency_score"] == 72.0
    assert out["accuracy_score"] == 71.0
    assert out["completeness_score"] == 90.0
    assert [w["word"] for w in out["words"]] == ["the", "think", "the", "the", "The", "weather"]
    assert out["weak_phonemes"] == az.extract_weak_phonemes(payload)


def test_m773_skips_blank_words_and_omits_line_when_none_remain():
    from services import azure_pronunciation as az

    only_blank = az._normalize(_azure_payload([
        _word("", 20, err="Mispronunciation"),
        _word("   ", 10, err="Mispronunciation"),
    ]))
    assert not any("luyện phát âm các từ:" in x for x in only_blank["short_summary"])

    no_weak = az._normalize(_azure_payload([_word("hello", 95)]))
    assert not any("luyện phát âm các từ:" in x for x in no_weak["short_summary"])

    mixed = az._normalize(_azure_payload([
        _word("   ", 5, err="Mispronunciation"),
        _word("think", 42),
    ]))
    line = next(x for x in mixed["short_summary"] if "luyện phát âm các từ:" in x)
    assert line == 'Bạn nên dành thêm thời gian luyện phát âm các từ: "think".'


def test_m773_unscored_last_ties_preserve_spoken_order_and_limit_4():
    from services import azure_pronunciation as az

    payload = _azure_payload([
        _word("omitted", None, err="Omission"),
        _word("alpha", 55),
        _word("beta", 40),
        _word("gamma", 40),
        _word("delta", 20),
        _word("epsilon", 50),
        _word("zeta", 35),
    ])
    out = az._normalize(payload)
    line = next(x for x in out["short_summary"] if "luyện phát âm các từ:" in x)
    # Lowest 4 distinct: delta(20), zeta(35), beta(40), gamma(40) — spoken order on tie.
    assert line == 'Bạn nên dành thêm thời gian luyện phát âm các từ: "delta", "zeta", "beta", "gamma".'

    unscored_tail = az._normalize(_azure_payload([
        _word("omitted", None, err="Omission"),
        _word("alpha", 50),
    ]))
    tail_line = next(x for x in unscored_tail["short_summary"] if "luyện phát âm các từ:" in x)
    assert tail_line == 'Bạn nên dành thêm thời gian luyện phát âm các từ: "alpha", "omitted".'
