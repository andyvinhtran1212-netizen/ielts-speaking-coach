"""WR-WORD-COUNT-RULE-1 (D-221): shared IELTS word-count contract across Writing services and routes."""

from __future__ import annotations

import asyncio
import io
import json
from pathlib import Path

import pytest
from starlette.datastructures import UploadFile

from models.writing_feedback import GraderConfig
from routers import admin_writing, writing_student
from services import essay_service, mock_exam_service
from services.gemini_writing_grader import GeminiWritingGrader
from services.writing_word_count import writing_word_count

_CASES_PATH = Path(__file__).resolve().parents[1] / "data" / "writing_word_count_cases.json"
_CASES = json.loads(_CASES_PATH.read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", _CASES, ids=lambda c: c["name"])
def test_shared_word_count_cases(case: dict):
    text = case["text"]
    expected = case["expected"]
    assert writing_word_count(text) == expected
    assert essay_service._word_count(text) == expected
    assert mock_exam_service._word_count(text) == expected


def test_writing_word_count_handles_none_and_non_string():
    assert writing_word_count(None) == 0
    assert writing_word_count(123) == 0  # type: ignore[arg-type]


def test_grader_prompt_fallback_uses_writing_word_count():
    grader = GeminiWritingGrader.__new__(GeminiWritingGrader)
    config = GraderConfig(
        task_type="task2",
        prompt_text="Discuss both views.",
        essay_text="shows , in 2010 , a rise — quickly .",
        analysis_level=3,
        word_count=None,
    )
    prompt = grader._build_user_prompt(config)
    assert "## Số từ (đã đếm chính xác)\n6 từ." in prompt


def test_student_extract_text_endpoint_uses_writing_word_count():
    raw_text = "shows , in 2010 , a rise — quickly ."
    upload = UploadFile(filename="draft.txt", file=io.BytesIO(raw_text.encode("utf-8")))
    out = asyncio.run(
        writing_student.extract_essay_text(
            file=upload,
            student={"id": "stu-1", "user_id": "u-1"},
        )
    )
    assert out["text"] == raw_text
    assert out["word_count"] == 6


def test_admin_extract_text_endpoint_uses_writing_word_count(monkeypatch):
    async def fake_admin(_authorization):
        return {"id": "admin-1", "role": "admin"}

    monkeypatch.setattr(admin_writing, "require_admin", fake_admin)
    raw_text = "well–known 2010–2015 - item one"
    upload = UploadFile(filename="essay.txt", file=io.BytesIO(raw_text.encode("utf-8")))
    out = asyncio.run(admin_writing.extract_essay_file(file=upload, authorization="Bearer tok"))
    assert out["extracted_text"] == raw_text
    assert out["word_count"] == 5


def test_mock_writing_minimum_word_gate_rejects_standalone_punctuation_padding():
    # 145 real words padded with 10 standalone punctuation tokens must count as 145 (< 150)
    # and fail the Task 1 auto-grade minimum gate; 150 real words pass.
    padded_145 = " ".join(["word"] * 145 + [",", ".", "-", "–", "—", "•", "…", "?", "!", "/"])
    wc_short = mock_exam_service._word_count(padded_145)
    assert wc_short == 145
    assert (
        mock_exam_service.writing_meets_min_words(
            {"task_type": "task1_academic", "word_count": wc_short}
        )
        is False
    )

    exact_150 = " ".join(["word"] * 148 + ["well–known"])  # 148 + 2 = 150
    wc_ok = mock_exam_service._word_count(exact_150)
    assert wc_ok == 150
    assert (
        mock_exam_service.writing_meets_min_words(
            {"task_type": "task1_academic", "essay_text": exact_150, "word_count": wc_ok}
        )
        is True
    )


def test_claim_and_skip_mock_writing_recount_stale_word_count(monkeypatch):
    stale_149 = " ".join(["word"] * 149 + ["—"])
    essay_row = {
        "id": "e-stale",
        "sitting_id": "sit-1",
        "task_type": "task1_academic",
        "essay_text": stale_149,
        "word_count": 150,  # stale pre-change count that counted standalone "—"
        "status": "pending",
        "grading_skipped_at": None,
        "grading_skipped_by": None,
    }
    updates: list[dict] = []

    class _FakeQuery:
        def __init__(self):
            self._payload: dict | None = None

        def select(self, *_args, **_kwargs):
            return self

        def update(self, payload: dict):
            self._payload = payload
            return self

        def in_(self, *_args, **_kwargs):
            return self

        def eq(self, *_args, **_kwargs):
            return self

        def is_(self, *_args, **_kwargs):
            return self

        def limit(self, *_args, **_kwargs):
            return self

        def execute(self):
            if self._payload is not None:
                essay_row.update(self._payload)
                updates.append(dict(self._payload))
            return type("Resp", (), {"data": [dict(essay_row)]})()

    class _FakeDB:
        def table(self, name: str):
            assert name == "writing_essays"
            return _FakeQuery()

    monkeypatch.setattr(mock_exam_service, "supabase_admin", _FakeDB())
    monkeypatch.setattr(
        essay_service,
        "claim_pending_for_grading",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("should not claim short essay")),
    )

    claimed = mock_exam_service.claim_mock_writing_grading(["e-stale"])
    assert claimed == {"queued": [], "short": ["e-stale"], "skipped": [], "needs_regrade": [], "failed": []}

    skipped = mock_exam_service.skip_mock_writing_grading("e-stale", admin_id="admin-1")
    assert skipped == {"ok": True, "essay_id": "e-stale", "grading_skipped": True}
    assert len(updates) == 1
    assert updates[0]["grading_skipped_by"] == "admin-1"


def test_undelivered_mock_writing_task_states_agrees_with_min_word_gate_on_stale_count():
    stale_149 = " ".join(["word"] * 149 + ["—"])
    assert (
        mock_exam_service.writing_meets_min_words(
            {"task_type": "task1_academic", "essay_text": stale_149, "word_count": 150}
        )
        is False
    )

    sitting = {
        "essay_task1_id": "e-stale-t1",
        "essay_task2_id": "e-delivered-t2",
        "writing_submission": {
            "task1": {"text": stale_149, "word_count": 150},
            "task2": {"text": " ".join(["word"] * 249 + ["—"]), "word_count": 250},
        },
    }
    states = {
        item["task"]: item
        for item in mock_exam_service.writing_task_states(sitting, delivered={"e-delivered-t2"})
    }
    assert states["task1"] == {
        "task": "task1",
        "label": "Task 1",
        "state": "too_short",
        "word_count": 149,
        "min_words": 150,
        "essay_id": None,
    }
    # Already-delivered historical tasks keep their stored word_count untouched.
    assert states["task2"] == {
        "task": "task2",
        "label": "Task 2",
        "state": "delivered",
        "word_count": 250,
        "min_words": 250,
        "essay_id": "e-delivered-t2",
    }


def test_admin_writing_queue_recounts_pending_stale_word_count_and_preserves_delivered(monkeypatch):
    stale_pending_149 = " ".join(["word"] * 149 + ["-"])
    stale_delivered_249 = " ".join(["word"] * 249 + ["-"])
    essays_by_id = {
        "e-pending-stale": {
            "id": "e-pending-stale",
            "student_id": "stu-1",
            "sitting_id": "sit-1",
            "task_type": "task1_academic",
            "essay_text": stale_pending_149,
            "word_count": 150,  # stale pre-change count that counted standalone "-"
            "status": "pending",
            "analysis_level": 3,
            "selected_model": "gemini-2.5-pro",
            "created_at": "2026-12-15T00:00:00Z",
            "delivered_at": None,
            "error_message": None,
            "grading_skipped_at": None,
            "grading_skipped_by": None,
            "is_self_practice": False,
            "self_practice_committed": True,
        },
        "e-delivered-hist": {
            "id": "e-delivered-hist",
            "student_id": "stu-1",
            "sitting_id": "sit-1",
            "task_type": "task2",
            "essay_text": stale_delivered_249,
            "word_count": 250,  # historical delivered count must stay preserved
            "status": "delivered",
            "analysis_level": 3,
            "selected_model": "gemini-2.5-pro",
            "created_at": "2026-12-14T00:00:00Z",
            "delivered_at": "2026-12-14T02:00:00Z",
            "error_message": None,
            "grading_skipped_at": None,
            "grading_skipped_by": None,
            "is_self_practice": False,
            "self_practice_committed": True,
        },
    }

    class _FakeTableQuery:
        def __init__(self, table_name: str):
            self._table = table_name
            self._in_ids: list[str] | None = None
            self._eq_id: str | None = None
            self._eq_status: str | None = None
            self._update_payload: dict | None = None

        def select(self, *_args, **_kwargs):
            return self

        def update(self, payload: dict):
            self._update_payload = payload
            return self

        def is_(self, *_args, **_kwargs):
            return self

        @property
        def not_(self):
            return self

        def eq(self, col: str, val):
            if col == "id":
                self._eq_id = str(val)
            elif col == "status":
                self._eq_status = str(val)
            return self

        def in_(self, col: str, vals):
            if col == "id":
                self._in_ids = [str(v) for v in vals]
            return self

        def order(self, *_args, **_kwargs):
            return self

        def range(self, *_args, **_kwargs):
            return self

        def limit(self, *_args, **_kwargs):
            return self

        def execute(self):
            if self._table == "writing_essays":
                if self._update_payload is not None and self._eq_id:
                    essays_by_id[self._eq_id].update(self._update_payload)
                    return type("Resp", (), {"data": [dict(essays_by_id[self._eq_id])]})()
                rows = [dict(r) for r in essays_by_id.values()]
                if self._eq_id is not None:
                    rows = [r for r in rows if r["id"] == self._eq_id]
                if self._in_ids is not None:
                    wanted = set(self._in_ids)
                    rows = [r for r in rows if r["id"] in wanted]
                if self._eq_status is not None:
                    rows = [r for r in rows if r["status"] == self._eq_status]
                return type("Resp", (), {"data": rows})()
            if self._table == "students":
                return type(
                    "Resp",
                    (),
                    {"data": [{"id": "stu-1", "full_name": "Nguyen Van A", "student_code": "HV-01", "target_band": 6.5}]},
                )()
            return type("Resp", (), {"data": []})()

    class _FakeRpcQuery:
        def execute(self):
            # Snapshot from fn_admin_writing_queue_page omits essay_text and carries stored word_count.
            snap_rows = []
            for eid in ("e-pending-stale", "e-delivered-hist"):
                raw = dict(essays_by_id[eid])
                raw.pop("essay_text", None)
                raw["student_full_name"] = "Nguyen Van A"
                raw["student_code"] = "HV-01"
                raw["deadline"] = None
                snap_rows.append(raw)
            return type(
                "Resp",
                (),
                {
                    "data": {
                        "essay_ids": ["e-pending-stale", "e-delivered-hist"],
                        "essay_rows": snap_rows,
                        "total": 2,
                    }
                },
            )()

    class _FakeDB:
        def table(self, name: str):
            return _FakeTableQuery(name)

        def rpc(self, name: str, _params: dict):
            assert name == "fn_admin_writing_queue_page"
            return _FakeRpcQuery()

    fake_db = _FakeDB()
    monkeypatch.setattr(essay_service, "supabase_admin", fake_db)
    monkeypatch.setattr(mock_exam_service, "supabase_admin", fake_db)
    monkeypatch.setattr(essay_service, "is_mock_blind_trial_active", lambda: False)
    monkeypatch.setattr(essay_service, "attach_signed_image_urls", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(essay_service, "current_prompt_image_for_essay", lambda _eid: None)

    # 1) Auto-grade holds the stale-count pending essay as short (< 150 canonical words).
    claimed = mock_exam_service.claim_mock_writing_grading(["e-pending-stale"])
    assert claimed == {"queued": [], "short": ["e-pending-stale"], "skipped": [], "needs_regrade": [], "failed": []}

    # 2) Paginated queue RPC, legacy list_essays, and single-essay detail all expose
    #    recounted word_count=149 (< 150) for pending while preserving 250 on delivered.
    page = essay_service.list_essays_page(mock=True, limit=25, offset=0)
    by_id_page = {row["id"]: row for row in page["items"]}
    assert by_id_page["e-pending-stale"]["word_count"] == 149
    assert "essay_text" not in by_id_page["e-pending-stale"]
    assert by_id_page["e-delivered-hist"]["word_count"] == 250

    legacy_rows = essay_service.list_essays(mock=True)
    by_id_list = {row["id"]: row for row in legacy_rows}
    assert by_id_list["e-pending-stale"]["word_count"] == 149
    assert by_id_list["e-delivered-hist"]["word_count"] == 250

    detail = essay_service.get_essay_with_feedback("e-pending-stale")
    assert detail["word_count"] == 149

    # 3) Admin skip action succeeds on the recounted short pending essay.
    skipped = mock_exam_service.skip_mock_writing_grading("e-pending-stale", admin_id="admin-1")
    assert skipped == {"ok": True, "essay_id": "e-pending-stale", "grading_skipped": True}


@pytest.mark.parametrize("failure_mode", ["throw", "omit"])
def test_admin_writing_queue_fails_closed_when_pending_recount_unavailable(monkeypatch, failure_mode):
    from fastapi import HTTPException

    class _FakeTableQuery:
        def __init__(self, table_name: str):
            self._table = table_name

        def select(self, *_args, **_kwargs):
            return self

        def in_(self, *_args, **_kwargs):
            return self

        def execute(self):
            if self._table == "writing_essays":
                if failure_mode == "throw":
                    raise RuntimeError("postgrest unavailable")
                return type("Resp", (), {"data": []})()
            return type("Resp", (), {"data": []})()

    class _FakeDB:
        def table(self, name: str):
            return _FakeTableQuery(name)

        def rpc(self, name: str, _params: dict):
            assert name == "fn_admin_writing_queue_page"
            snap_row = {
                "id": "e-pending-stale",
                "student_id": "stu-1",
                "sitting_id": "sit-1",
                "task_type": "task1_academic",
                "word_count": 150,
                "status": "pending",
                "analysis_level": 3,
                "selected_model": "gemini-2.5-pro",
                "created_at": "2026-12-15T00:00:00Z",
                "delivered_at": None,
                "error_message": None,
                "grading_skipped_at": None,
                "is_self_practice": False,
                "student_full_name": "Nguyen Van A",
                "student_code": "HV-01",
                "deadline": None,
            }
            return type(
                "Rpc",
                (),
                {
                    "execute": lambda _self: type(
                        "Resp",
                        (),
                        {
                            "data": {
                                "essay_ids": ["e-pending-stale"],
                                "essay_rows": [snap_row],
                                "total": 1,
                            }
                        },
                    )()
                },
            )()

    monkeypatch.setattr(essay_service, "supabase_admin", _FakeDB())
    monkeypatch.setattr(essay_service, "is_mock_blind_trial_active", lambda: False)

    with pytest.raises(HTTPException) as exc_info:
        essay_service.list_essays_page(mock=True, status="pending", limit=25, offset=0)
    assert exc_info.value.status_code == 503
