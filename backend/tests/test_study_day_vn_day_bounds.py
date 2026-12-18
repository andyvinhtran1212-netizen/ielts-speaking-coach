"""Unit tests for `services.study_day.vn_day_bounds` (D-238 / TZ-DATE-FILTER-VN-1)."""

from __future__ import annotations

import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

import pytest
from fastapi import HTTPException

from services.study_day import VN_TZ, vn_day_bounds


def _in_bounds(ts: datetime, gte_iso: str | None, lt_iso: str | None, lte_iso: str | None) -> bool:
    if gte_iso is not None and not (ts >= datetime.fromisoformat(gte_iso)):
        return False
    if lt_iso is not None and not (ts < datetime.fromisoformat(lt_iso)):
        return False
    if lte_iso is not None and not (ts <= datetime.fromisoformat(lte_iso)):
        return False
    return True


def test_vn_day_bounds_single_day_vn_boundaries_real_datetime():
    gte_iso, lt_iso, lte_iso = vn_day_bounds("2026-04-15", "2026-04-15")
    assert gte_iso == "2026-04-15T00:00:00+07:00"
    assert lt_iso == "2026-04-16T00:00:00+07:00"
    assert lte_iso is None

    # Exact VN boundary instants compared as real datetimes (and their UTC equivalents).
    before_start_vn = datetime(2026, 4, 14, 23, 59, 59, 999999, tzinfo=VN_TZ)
    at_start_vn = datetime(2026, 4, 15, 0, 0, 0, tzinfo=VN_TZ)
    early_morning_vn_utc = datetime(2026, 4, 14, 17, 0, 0, tzinfo=timezone.utc)  # 00:00 VN
    end_of_day_vn = datetime(2026, 4, 15, 23, 59, 59, tzinfo=VN_TZ)
    end_of_day_frac_vn = datetime(2026, 4, 15, 23, 59, 59, 999999, tzinfo=VN_TZ)
    next_midnight_vn = datetime(2026, 4, 16, 0, 0, 0, tzinfo=VN_TZ)
    next_midnight_utc = datetime(2026, 4, 15, 17, 0, 0, tzinfo=timezone.utc)  # 00:00 next VN day

    assert _in_bounds(before_start_vn, gte_iso, lt_iso, lte_iso) is False
    assert _in_bounds(at_start_vn, gte_iso, lt_iso, lte_iso) is True
    assert _in_bounds(early_morning_vn_utc, gte_iso, lt_iso, lte_iso) is True
    assert _in_bounds(end_of_day_vn, gte_iso, lt_iso, lte_iso) is True
    assert _in_bounds(end_of_day_frac_vn, gte_iso, lt_iso, lte_iso) is True
    assert _in_bounds(next_midnight_vn, gte_iso, lt_iso, lte_iso) is False
    assert _in_bounds(next_midnight_utc, gte_iso, lt_iso, lte_iso) is False


def test_vn_day_bounds_dec_31_year_rollover_and_leap_day():
    gte_iso, lt_iso, lte_iso = vn_day_bounds("2026-12-31", "2026-12-31")
    assert gte_iso == "2026-12-31T00:00:00+07:00"
    assert lt_iso == "2027-01-01T00:00:00+07:00"
    assert lte_iso is None

    assert _in_bounds(datetime(2026, 12, 31, 23, 59, 59, tzinfo=VN_TZ), gte_iso, lt_iso, lte_iso) is True
    assert _in_bounds(datetime(2027, 1, 1, 0, 0, 0, tzinfo=VN_TZ), gte_iso, lt_iso, lte_iso) is False

    leap_gte, leap_lt, leap_lte = vn_day_bounds("2024-02-28", "2024-02-29")
    assert leap_gte == "2024-02-28T00:00:00+07:00"
    assert leap_lt == "2024-03-01T00:00:00+07:00"
    assert leap_lte is None


def test_vn_day_bounds_preserves_full_datetime_lte_and_unset_inputs():
    assert vn_day_bounds(None, None) == (None, None, None)
    assert vn_day_bounds("", "") == (None, None, None)

    gte_iso, lt_iso, lte_iso = vn_day_bounds("2026-04-01T08:30:00+07:00", "2026-04-30T18:00:00Z")
    assert gte_iso == "2026-04-01T08:30:00+07:00"
    assert lt_iso is None
    assert lte_iso == "2026-04-30T18:00:00Z"

    # Mixed pure date_from and full datetime date_to (including lowercase z normalization).
    mixed_gte, mixed_lt, mixed_lte = vn_day_bounds("2026-04-01", "2026-04-01T12:00:00.123456z")
    assert mixed_gte == "2026-04-01T00:00:00+07:00"
    assert mixed_lt is None
    assert mixed_lte == "2026-04-01T12:00:00.123456Z"

    # Postgres space separator and naive datetime remain valid and inclusive on date_to.
    pg_gte, pg_lt, pg_lte = vn_day_bounds("2026-04-01 09:00:00+00", "2026-04-01T23:59:59")
    assert pg_gte == "2026-04-01 09:00:00+00"
    assert pg_lt is None
    assert pg_lte == "2026-04-01T23:59:59"

    # Basic ISO-8601 datetimes preserve gte/lte semantics; ±15:59 offset bounds are accepted.
    basic_gte, basic_lt, basic_lte = vn_day_bounds("20260401T120000Z", "20260430T235959+1559")
    assert basic_gte == "20260401T120000Z"
    assert basic_lt is None
    assert basic_lte == "20260430T235959+1559"

    # Basic ISO-8601 without seconds normalizes cleanly for PostgreSQL while preserving lte.
    short_gte, short_lt, short_lte = vn_day_bounds("20260401T0830Z", "20260401T1830-15:59")
    assert short_gte == "2026-04-01T08:30:00+00:00"
    assert short_lt is None
    assert short_lte == "2026-04-01T18:30:00-15:59"

    # Naive basic ISO-8601, 9 ASCII fractional digits, and historical fixed +07:00 dates stay valid.
    frac_gte, frac_lt, frac_lte = vn_day_bounds("20260401T120000", "20260401T120000.123456789Z")
    assert frac_gte == "20260401T120000"
    assert frac_lt is None
    assert frac_lte == "20260401T120000.123456789Z"

    ext_frac_gte, ext_frac_lt, ext_frac_lte = vn_day_bounds("2026-04-01T12:00:00.123456789+07:00", "1968-01-01")
    assert ext_frac_gte == "2026-04-01T12:00:00.123456789+07:00"
    assert ext_frac_lt == "1968-01-02T00:00:00+07:00"
    assert ext_frac_lte is None


@pytest.mark.parametrize(
    "bad_value",
    [
        "not-a-date",
        "2026/04/01",
        "01-04-2026",
        "20260401",
        "2026-W14-1",
        "2026-02-29",
        "2026-13-01",
        "2026-04-31",
        "2026-04-01T25:00:00Z",
        "2026-04-01T10:00:00+16:00",
        "2026-04-01T10:00:00-16:00",
        "2026-04-01T10:00:00+23:59",
        "2026-04-01T10:00:00+25:00",
        "2026-04-01T10:00:00+00:60",
        "2026-04-01T10:00:00-00:60",
        "20260401T120000+1600",
        "20260401T120000+0060",
        "20260401T120000.123456٧Z",
        "2026-04-01T12:00:00.123456٧Z",
        "٢٠٢٦-٠٤-٠١",
        "20260229T120000Z",
        "   ",
        "2026-04-01 ",
        "2026-04-01,or(id.eq.1)",
    ],
)
def test_vn_day_bounds_rejects_invalid_formats_with_400(bad_value):
    with pytest.raises(HTTPException) as from_exc:
        vn_day_bounds(date_from=bad_value)
    assert from_exc.value.status_code == 400
    assert "date_from" in str(from_exc.value.detail)

    with pytest.raises(HTTPException) as to_exc:
        vn_day_bounds(date_to=bad_value)
    assert to_exc.value.status_code == 400
    assert "date_to" in str(to_exc.value.detail)


def test_vn_day_bounds_rejects_max_date_overflow_on_date_to():
    with pytest.raises(HTTPException) as exc:
        vn_day_bounds(date_to="9999-12-31")
    assert exc.value.status_code == 400
    assert "date_to" in str(exc.value.detail)
