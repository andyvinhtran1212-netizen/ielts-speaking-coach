"""End-to-end stateful behavioral round-trip for K-D52-S084 hide_subbands:

Admin bulk-delivers reviewed essays with hide_subbands=True and with default
hide_subbands=False (while an unreviewed 'graded' essay is rejected by the
reviewed-only guard), then the student reads all three learner surfaces backed
by the SAME in-memory database state:
  1. GET /api/writing/my-essays (dashboard list)
  2. GET /api/writing/my-essays/{id} (detail view)
  3. GET /api/writing/my-essays/{id}/export.docx (Word export via real exporter)
"""

from __future__ import annotations

import io
import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).parent.parent))

from docx import Document
from fastapi.testclient import TestClient

from models.writing_feedback import WritingFeedback


_ADMIN_AUTH = {"Authorization": "Bearer fake.admin.jwt"}
_STUDENT_AUTH = {"Authorization": "Bearer fake.student.jwt"}
_ADMIN_USER = {"id": "00000000-0000-0000-0000-00000000aaaa", "email": "admin@test.local"}
_STUDENT_USER = {"id": "00000000-0000-0000-0000-00000000bbbb", "email": "student@test.local"}
_STUDENT_ID = "00000000-0000-0000-0000-000000000001"

_E_HIDDEN = "00000000-0000-0000-0000-0000000000e1"
_E_VISIBLE = "00000000-0000-0000-0000-0000000000e2"
_E_GRADED = "00000000-0000-0000-0000-0000000000e3"


class _Result:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db: "_StatefulDb", table: str):
        self._db = db
        self._table = table
        self._action = "select"
        self._filters: list[tuple[str, str, object]] = []
        self._update_payload: dict | None = None
        self._limit: int | None = None

    def select(self, *_args, **_kwargs):
        self._action = "select"
        return self

    def update(self, payload: dict):
        self._action = "update"
        self._update_payload = payload
        return self

    def eq(self, col: str, val: object):
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col: str, vals: list[object]):
        self._filters.append(("in", col, list(vals)))
        return self

    def is_(self, col: str, val: object):
        self._filters.append(("is", col, val))
        return self

    def order(self, *_args, **_kwargs):
        return self

    def limit(self, count: int):
        self._limit = count
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self._filters:
            if op == "eq" and row.get(col) != val:
                return False
            if op == "in" and row.get(col) not in val:
                return False
            if op == "is" and val == "null" and row.get(col) is not None:
                return False
        return True

    def execute(self):
        rows = self._db.tables.get(self._table, [])
        matched = [row for row in rows if self._matches(row)]
        if self._action == "update" and self._update_payload is not None:
            for row in matched:
                row.update(self._update_payload)
            return _Result([dict(row) for row in matched])
        if self._limit is not None:
            matched = matched[:self._limit]
        return _Result([dict(row) for row in matched])


class _RpcCall:
    def __init__(self, db: "_StatefulDb", name: str, params: dict):
        self._db = db
        self._name = name
        self._params = params

    def execute(self):
        if self._name == "fn_deliver_writing_essay":
            eid = str(self._params["p_essay_id"])
            row = next((e for e in self._db.tables["writing_essays"] if e["id"] == eid and e.get("deleted_at") is None), None)
            if row is None:
                return _Result({"ok": False, "reason": "not_found"})
            if row["status"] != "reviewed":
                return _Result({"ok": False, "reason": "not_reviewed", "status": row["status"]})
            row["status"] = "delivered"
            row["delivered_at"] = "2026-12-08T10:00:00Z"
            row["delivery_method"] = self._params.get("p_method", "google_docs_paste")
            row["hide_subbands"] = bool(self._params.get("p_hide_subbands", False))
            return _Result({"ok": True})
        return _Result([])


class _StatefulDb:
    def __init__(self, essays: list[dict], feedbacks: list[dict]):
        self.tables = {
            "students": [{
                "id": _STUDENT_ID,
                "user_id": _STUDENT_USER["id"],
                "student_code": "S840",
                "full_name": "Student S084",
                "target_band": 7.0,
                "class_id": None,
                "content_expires_at": None,
            }],
            "writing_essays": essays,
            "writing_feedback": feedbacks,
            "writing_feedback_current": feedbacks,
        }

    def table(self, name: str) -> _Query:
        return _Query(self, name)

    def rpc(self, name: str, params: dict) -> _RpcCall:
        return _RpcCall(self, name, params)


def _feedback_payload(overall: float, ta: int, cc: int, lr: int, ga: int, summary: str) -> dict:
    return {
        "overallBandScore": overall,
        "overallBandScoreSummary": summary,
        "keyTakeaways": {
            "strengths": [f"Strength for {summary}"],
            "areasForImprovement": ["Vary sentence structures."],
        },
        "criteriaFeedback": {
            "mainCriterion":     {"title": "Task Response",       "explanation": "tr", "feedback": "good tr", "bandScore": ta},
            "coherenceCohesion": {"title": "Coherence & Cohesion", "explanation": "cc", "feedback": "good cc", "bandScore": cc},
            "lexicalResource":   {"title": "Lexical Resource",     "explanation": "lr", "feedback": "good lr", "bandScore": lr},
            "grammaticalRange":  {"title": "Grammatical Range",    "explanation": "ga", "feedback": "good ga", "bandScore": ga},
        },
        "mistakeAnalysis": [],
        "aiContentAnalysis": {"likelihood": 5, "explanation": "Natural essay."},
        "improvedEssay": "Improved text.",
    }


def _seed_state() -> _StatefulDb:
    essays = [
        {
            "id": _E_HIDDEN, "student_id": _STUDENT_ID, "task_type": "task2",
            "prompt_text": "Essay one prompt", "prompt_image_url": None,
            "essay_text": "Essay one body.", "status": "reviewed",
            "created_at": "2026-12-08T01:00:00Z", "delivered_at": None,
            "student_first_viewed_at": None, "hide_subbands": False,
            "is_flagged": False, "flag_reasons": [], "flagged_at": None,
            "error_message": None, "instructor_note": None, "deleted_at": None,
            "self_practice_committed": True,
        },
        {
            "id": _E_VISIBLE, "student_id": _STUDENT_ID, "task_type": "task2",
            "prompt_text": "Essay two prompt", "prompt_image_url": None,
            "essay_text": "Essay two body.", "status": "reviewed",
            "created_at": "2026-12-08T02:00:00Z", "delivered_at": None,
            "student_first_viewed_at": None, "hide_subbands": False,
            "is_flagged": False, "flag_reasons": [], "flagged_at": None,
            "error_message": None, "instructor_note": None, "deleted_at": None,
            "self_practice_committed": True,
        },
        {
            "id": _E_GRADED, "student_id": _STUDENT_ID, "task_type": "task2",
            "prompt_text": "Essay three unreviewed prompt", "prompt_image_url": None,
            "essay_text": "Essay three body.", "status": "graded",
            "created_at": "2026-12-08T03:00:00Z", "delivered_at": None,
            "student_first_viewed_at": None, "hide_subbands": False,
            "is_flagged": False, "flag_reasons": [], "flagged_at": None,
            "error_message": None, "instructor_note": None, "deleted_at": None,
            "self_practice_committed": True,
        },
    ]
    feedbacks = [
        {
            "id": "fb-1", "essay_id": _E_HIDDEN, "version": 1, "source": "ai",
            "parent_version": None, "provenance": None,
            "created_at": "2026-12-08T01:30:00Z",
            "overall_band_score": 7.5, "band_main_criterion": 7.0,
            "band_coherence_cohesion": 7.0, "band_lexical_resource": 9.0,
            "band_grammatical_range": 7.0,
            "feedback_json": _feedback_payload(7.5, 7, 7, 9, 7, "Qualitative summary hidden scores"),
        },
        {
            "id": "fb-2", "essay_id": _E_VISIBLE, "version": 1, "source": "ai",
            "parent_version": None, "provenance": None,
            "created_at": "2026-12-08T02:30:00Z",
            "overall_band_score": 6.5, "band_main_criterion": 6.0,
            "band_coherence_cohesion": 7.0, "band_lexical_resource": 6.0,
            "band_grammatical_range": 7.0,
            "feedback_json": _feedback_payload(6.5, 6, 7, 6, 7, "Qualitative summary visible scores"),
        },
        {
            "id": "fb-3", "essay_id": _E_GRADED, "version": 1, "source": "ai",
            "parent_version": None, "provenance": None,
            "created_at": "2026-12-08T03:30:00Z",
            "overall_band_score": 8.0, "band_main_criterion": 8.0,
            "band_coherence_cohesion": 8.0, "band_lexical_resource": 8.0,
            "band_grammatical_range": 8.0,
            "feedback_json": _feedback_payload(8.0, 8, 8, 8, 8, "Unreviewed summary"),
        },
    ]
    return _StatefulDb(essays, feedbacks)


def _docx_all_text(raw: bytes) -> str:
    doc = Document(io.BytesIO(raw))
    chunks = [p.text for p in doc.paragraphs]
    for table in doc.tables:
        for row in table.rows:
            chunks.extend(cell.text for cell in row.cells)
    return "\n".join(chunks)


def test_bulk_mark_delivered_hide_subbands_round_trip_across_all_student_surfaces():
    from main import app

    db = _seed_state()

    def _render_ctx(eid: str) -> dict:
        essay = next(e for e in db.tables["writing_essays"] if e["id"] == eid)
        fb = next(f for f in db.tables["writing_feedback"] if f["essay_id"] == eid)
        return {
            "feedback": WritingFeedback(**fb["feedback_json"]),
            "essay_text": essay["essay_text"],
            "prompt_text": essay["prompt_text"],
            "task_type": essay["task_type"],
            "student_name": "Student S084",
            "student_code": "S840",
        }

    client = TestClient(app)
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", db), \
         patch("routers.admin_writing.writing_assignment_status_sync.mark_assignment_delivered"), \
         patch("routers.admin_writing.writing_score_pairs.record_delivery"), \
         patch("routers.writing_student.get_supabase_user", new=AsyncMock(return_value=_STUDENT_USER)), \
         patch("routers.writing_student.supabase_admin", db), \
         patch("routers.writing_student.essay_service.get_essay_render_context", side_effect=_render_ctx):

        # 1. Admin bulk-delivers reviewed _E_HIDDEN + unreviewed _E_GRADED with hide_subbands=True.
        r_hidden = client.post(
            "/admin/writing/essays/bulk-mark-delivered",
            json={"essay_ids": [_E_HIDDEN, _E_GRADED], "hide_subbands": True},
            headers=_ADMIN_AUTH,
        )
        assert r_hidden.status_code == 200
        hidden_body = r_hidden.json()
        assert hidden_body["delivered"] == [_E_HIDDEN]
        assert hidden_body["hide_subbands"] is True
        assert hidden_body["skipped"] == [{"id": _E_GRADED, "status": "graded", "reason": "not_reviewed"}]

        # 2. Admin bulk-delivers reviewed _E_VISIBLE with default hide_subbands (omitted -> False).
        r_visible = client.post(
            "/admin/writing/essays/bulk-mark-delivered",
            json={"essay_ids": [_E_VISIBLE]},
            headers=_ADMIN_AUTH,
        )
        assert r_visible.status_code == 200
        assert r_visible.json()["delivered"] == [_E_VISIBLE]
        assert r_visible.json()["hide_subbands"] is False

        # 3a. Student dashboard list hides band for _E_HIDDEN, shows 6.5 for _E_VISIBLE, None for _E_GRADED.
        r_list = client.get("/api/writing/my-essays", headers=_STUDENT_AUTH)
        assert r_list.status_code == 200
        by_id = {row["id"]: row for row in r_list.json()["essays"]}
        assert by_id[_E_HIDDEN]["status"] == "delivered"
        assert by_id[_E_HIDDEN]["overall_band_score"] is None
        assert by_id[_E_VISIBLE]["status"] == "delivered"
        assert by_id[_E_VISIBLE]["overall_band_score"] == 6.5
        assert by_id[_E_GRADED]["status"] == "graded"
        assert by_id[_E_GRADED]["overall_band_score"] is None

        # 3b. Student detail redacts all scores for _E_HIDDEN while keeping narrative; keeps scores for _E_VISIBLE.
        r_det_hidden = client.get(f"/api/writing/my-essays/{_E_HIDDEN}", headers=_STUDENT_AUTH)
        assert r_det_hidden.status_code == 200
        det_hidden = r_det_hidden.json()
        assert det_hidden["essay"]["hide_subbands"] is True
        for col in ("overall_band_score", "band_main_criterion", "band_coherence_cohesion",
                    "band_lexical_resource", "band_grammatical_range"):
            assert det_hidden["feedback"][col] is None, col
        fj_hidden = det_hidden["feedback"]["feedback_json"]
        assert "overallBandScore" not in fj_hidden
        assert "criteriaFeedback" not in fj_hidden
        assert fj_hidden["overallBandScoreSummary"] == "Qualitative summary hidden scores"

        r_det_visible = client.get(f"/api/writing/my-essays/{_E_VISIBLE}", headers=_STUDENT_AUTH)
        assert r_det_visible.status_code == 200
        det_visible = r_det_visible.json()
        assert det_visible["essay"]["hide_subbands"] is False
        assert det_visible["feedback"]["overall_band_score"] == 6.5
        assert det_visible["feedback"]["band_lexical_resource"] == 6.0
        assert "criteriaFeedback" in det_visible["feedback"]["feedback_json"]

        # Unreviewed essay stays gated (403 on export, feedback=None on detail).
        r_det_graded = client.get(f"/api/writing/my-essays/{_E_GRADED}", headers=_STUDENT_AUTH)
        assert r_det_graded.status_code == 200
        assert r_det_graded.json()["feedback"] is None

        # 3c. Student Word exports honour hide_subbands; unreviewed essay returns 403.
        r_docx_hidden = client.get(f"/api/writing/my-essays/{_E_HIDDEN}/export.docx", headers=_STUDENT_AUTH)
        assert r_docx_hidden.status_code == 200
        hidden_text = _docx_all_text(r_docx_hidden.content)
        assert "Qualitative summary hidden scores" in hidden_text
        assert "Strength for Qualitative summary hidden scores" in hidden_text
        assert "7.5" not in hidden_text
        assert "9" not in hidden_text
        assert "Criteria Breakdown" not in hidden_text
        assert "good lr" not in hidden_text

        r_docx_visible = client.get(f"/api/writing/my-essays/{_E_VISIBLE}/export.docx", headers=_STUDENT_AUTH)
        assert r_docx_visible.status_code == 200
        visible_text = _docx_all_text(r_docx_visible.content)
        assert "6.5" in visible_text
        assert "Criteria Breakdown" in visible_text
        assert "good lr" in visible_text

        r_docx_graded = client.get(f"/api/writing/my-essays/{_E_GRADED}/export.docx", headers=_STUDENT_AUTH)
        assert r_docx_graded.status_code == 403
