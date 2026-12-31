"""Báo cáo săn lỗi B2-01: ghi âm lại mà Azure không chạy vẫn giữ band cũ.

`_upsert_response` chỉ ghi những khoá CÓ MẶT trong `db_row`. Câu từng chấm có
Azure nên dòng `responses` đang mang `final_overall_band` / `final_band_p`. Ghi
âm lại, lần này Azure không chạy (lỗi, không có khoá, hoặc không được lấy
mẫu): trước bản sửa `db_row` không nhắc tới hai cột ấy, giá trị CŨ ở lại, và
`_compute_session_bands` ưu tiên `final_*` hơn `overall_band` ⇒ học viên thấy
điểm của bản ghi âm trước.

Chạy cả route với DB/AI giả (bộ khung của test_grading_pron_sample_window).
"""

from __future__ import annotations

from uuid import uuid4

import pytest

from routers import grading
from test_grading_pron_sample_window import _entitled, _route  # noqa: F401  (fixture)


@pytest.fixture(autouse=True)
def _azure_configured(monkeypatch):
    # 1142 / #4080: _azure_assess_bounded runs shared Azure preflight before ffmpeg.
    monkeypatch.setattr(grading.azure_pronunciation.settings, "AZURE_SPEECH_KEY", "k-test")
    monkeypatch.setattr(grading.azure_pronunciation.settings, "AZURE_SPEECH_REGION", "southeastasia")


def _old_row(question_id=None):
    return {"id": str(uuid4()), "question_id": question_id or str(uuid4()),
            "pronunciation_status": "completed", "grading_status": "completed",
            "overall_band": 7.0, "final_overall_band": 7.5, "final_band_p": 8.0}


def _azure_down(monkeypatch):
    async def down(**_k):
        raise RuntimeError("azure down")
    monkeypatch.setattr(grading.azure_pronunciation, "assess_pronunciation", down)


def test_rerecord_without_azure_clears_the_old_final_bands(monkeypatch):
    # `_route` gắn Azure giả ở cuối; bước cắt audio chạy ngay trước khi gọi
    # Azure, nên thay Azure bằng bản hỏng ở đó.
    def extract(_audio):
        _azure_down(monkeypatch)
        return b"WAV"
    r = _route(monkeypatch, part=2, duration=120.0, flag=False, extract=extract)
    assert r.result["pronunciation"]["status"] != "completed"
    assert "final_overall_band" in r.row and r.row["final_overall_band"] is None
    assert "final_band_p" in r.row and r.row["final_band_p"] is None
    assert r.row["overall_band"] is not None


def test_not_sampled_rerecord_clears_the_old_final_bands(monkeypatch):
    # Part 1, một câu khác đã được Azure nghe ⇒ câu này không được lấy mẫu.
    r = _route(monkeypatch, part=1, duration=20.0, flag=True, responses=[_old_row()])
    assert r.calls == []
    assert r.row.get("final_overall_band", "missing") is None
    assert r.row.get("final_band_p", "missing") is None


def test_azure_success_still_writes_its_own_final_bands(monkeypatch):
    r = _route(monkeypatch, part=2, duration=120.0, flag=False)
    assert r.result["pronunciation"]["status"] == "completed"
    assert r.row["final_band_p"] is not None
    assert r.row["final_overall_band"] is not None


def test_core_row_fallback_clears_final_bands_when_the_regrade_fails(monkeypatch):
    # Chấm hỏng (codex PR 942): core-row bỏ hai lệnh xoá `final_*`, mà
    # `_compute_session_bands` ưu tiên `final_*`, nên route phải xoá riêng.
    r = _route(monkeypatch, part=2, duration=120.0, flag=False, fail_full_save=True,
               grade_error=RuntimeError("grader down"))
    assert r.result["_ai_unavailable"] is True and r.result["partial"] is True
    assert r.saved[1]["grading_status"] == "failed"
    assert not {"final_overall_band", "final_band_p"} & set(r.saved[1])
    updates = [payload for table, action, payload in r.db.calls
               if table == "responses" and action == "update"]
    assert {"final_overall_band": None, "final_band_p": None} in updates


def test_rerecord_without_azure_drops_old_pronunciation_from_full_test_summary(monkeypatch):
    # CR #2696: dòng cũ có điểm Azure; ghi âm lại không có Azure. Dòng sau khi
    # upsert (khoá có mặt đè khoá cũ) không được để Full Test summary lấy chỉ
    # số phát âm của lần trước.
    from routers.sessions import _persisted_pronunciation_summary

    old = {**_old_row(), "pronunciation_score": 91.0, "pronunciation_fluency": 88.0,
           "pronunciation_accuracy": 90.0, "pronunciation_completeness": 95.0,
           "pronunciation_provider": "azure", "pronunciation_locale": "en-US",
           "pronunciation_payload": "{}"}
    assert _persisted_pronunciation_summary([old]) is not None

    def extract(_audio):
        _azure_down(monkeypatch)
        return b"WAV"
    r = _route(monkeypatch, part=2, duration=120.0, flag=False, extract=extract)
    merged = {**old, **r.row}
    assert merged["pronunciation_status"] is None
    assert merged["pronunciation_score"] is None
    assert merged["final_band_p"] is None and merged["final_overall_band"] is None
    assert _persisted_pronunciation_summary([merged]) is None


def test_core_row_fallback_rerecord_without_azure_drops_old_pronunciation(monkeypatch):
    # CR #2696 vòng 2: bản ghi đủ cột hỏng, core-row thành công. Core-row bỏ
    # các lệnh xoá `pronunciation_*`; bước dọn sau đó phải xoá riêng, chốt
    # theo đúng phiên bản bản ghi vừa lưu, để Full Test summary không lấy điểm
    # phát âm của lần trước.
    from routers.sessions import _persisted_pronunciation_summary

    old = {**_old_row(), "pronunciation_score": 91.0, "pronunciation_fluency": 88.0,
           "pronunciation_accuracy": 90.0, "pronunciation_completeness": 95.0,
           "pronunciation_payload": "{}"}

    def extract(_audio):
        _azure_down(monkeypatch)
        return b"WAV"
    r = _route(monkeypatch, part=2, duration=120.0, flag=False, extract=extract, fail_full_save=True)
    assert len(r.saved) == 2                            # đủ cột hỏng, rồi core-row
    core = r.saved[1]
    assert "pronunciation_status" not in core          # core-row nuốt lệnh xoá
    updates = [payload for table, action, payload in r.db.calls
               if table == "responses" and action == "update"]
    pron = [u for u in updates if "pronunciation_status" in u]
    assert pron, "phải có lệnh xoá riêng dữ liệu phát âm cũ"
    merged = {**old, **core}
    for u in updates:
        merged.update(u)
    assert merged["pronunciation_status"] is None
    assert merged["final_overall_band"] is None and merged["final_band_p"] is None
    assert _persisted_pronunciation_summary([merged]) is None


def test_core_row_fallback_does_not_touch_pronunciation_when_azure_ran(monkeypatch):
    # Azure chạy được: không có lệnh xoá phát âm nào sau đường lùi (dữ liệu
    # mới đã mất cùng core-row, nhưng không được xoá thứ không nên xoá).
    r = _route(monkeypatch, part=2, duration=120.0, flag=False, fail_full_save=True)
    assert r.result["pronunciation"]["status"] == "completed"
    updates = [payload for table, action, payload in r.db.calls
               if table == "responses" and action == "update"]
    assert not any("pronunciation_status" in u for u in updates)
