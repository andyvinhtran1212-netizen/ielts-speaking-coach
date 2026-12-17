import logging
from datetime import date, datetime, timedelta, timezone

import pytest

from services import model_retirement as mr


@pytest.fixture(autouse=True)
def _reset_warned():
    mr._warned.clear()
    yield
    mr._warned.clear()


def test_table_matches_spec_fr015():
    tts = date(2027, 1, 6)
    stt = date(2027, 2, 26)
    for m in ("tts-1", "tts-1-hd", "gpt-4o-mini-tts"):
        assert mr.RETIREMENTS[m].retires_on == tts
    for m in ("whisper-1", "gpt-4o-transcribe", "gpt-4o-mini-transcribe",
              "gpt-4o-transcribe-diarize"):
        assert mr.RETIREMENTS[m].retires_on == stt
    assert all(r.source_url.startswith("https://") for r in mr.RETIREMENTS.values())


def test_dated_snapshots_have_their_own_dates():
    for m in ("gpt-4o-mini-tts-2025-03-20", "gpt-4o-mini-tts-2025-12-15"):
        assert mr.RETIREMENTS[m].retires_on == date(2027, 1, 6)
    assert mr.RETIREMENTS["gpt-4o-mini-transcribe-2025-12-15"].retires_on == date(2027, 2, 26)
    old = "gpt-4o-mini-transcribe-2025-03-20"
    assert mr.RETIREMENTS[old].retires_on == date(2027, 1, 20)
    assert not mr.is_retired(old, date(2027, 1, 19))
    assert mr.is_retired(old, date(2027, 1, 20))
    # the two transcribe snapshots must not share a date
    assert not mr.is_retired("gpt-4o-mini-transcribe-2025-12-15", date(2027, 1, 20))
    assert mr.is_retired("gpt-4o-mini-tts-2025-12-15", date(2027, 1, 6))


def test_before_window_is_ok_and_silent(caplog):
    caplog.set_level(logging.WARNING)
    st = mr.guard_model("tts-1", date(2026, 11, 30))
    assert st.state == "ok" and st.days_left == 37
    assert "[model_retirement]" not in caplog.text


def test_warns_inside_window_once_per_day(caplog):
    caplog.set_level(logging.WARNING)
    day = date(2026, 12, 7)  # exactly 30 days before 2027-01-06
    assert mr.guard_model("tts-1", day).state == "warn"
    mr.guard_model("tts-1", day)
    assert caplog.text.count("[model_retirement]") == 1
    mr.guard_model("tts-1", day + timedelta(days=1))
    assert caplog.text.count("[model_retirement]") == 2
    assert "gpt-realtime-2.1-mini" in caplog.text


def test_last_day_before_retirement_still_allowed():
    assert mr.guard_model("tts-1", date(2027, 1, 5)).state == "warn"


def test_blocked_from_retirement_day_utc():
    just_before = datetime(2027, 1, 5, 23, 59, tzinfo=timezone.utc)
    assert mr.guard_model("tts-1", just_before).state == "warn"
    on_day = datetime(2027, 1, 6, 0, 0, tzinfo=timezone.utc)
    with pytest.raises(mr.ModelRetiredError) as e:
        mr.guard_model("tts-1", on_day)
    assert e.value.status.replacement == "gpt-realtime-2.1-mini"
    assert "2027-01-06" in str(e.value)
    assert mr.is_retired("tts-1", date(2027, 3, 1))


def test_non_utc_datetime_is_converted():
    # 2027-01-06 05:00 in UTC+7 is still 2027-01-05 22:00 UTC.
    tz = timezone(timedelta(hours=7))
    assert not mr.is_retired("tts-1", datetime(2027, 1, 6, 5, 0, tzinfo=tz))


def test_stt_dates_independent_of_tts():
    assert not mr.is_retired("whisper-1", date(2027, 2, 25))
    assert mr.is_retired("whisper-1", date(2027, 2, 26))
    assert mr.is_retired("tts-1", date(2027, 1, 7))


@pytest.mark.parametrize("model", ["gpt-transcribe", "gpt-6.1-terra", "", None])
def test_unknown_model_never_blocked(model, caplog):
    caplog.set_level(logging.WARNING)
    st = mr.guard_model(model, date(2030, 1, 1))
    assert st.state == "ok"
    assert "[model_retirement]" not in caplog.text
