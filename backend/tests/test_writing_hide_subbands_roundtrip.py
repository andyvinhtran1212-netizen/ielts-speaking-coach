"""End-to-end stateful behavioral round-trip for K-D52-S084 hide_subbands:

Admin bulk-delivers reviewed essays with hide_subbands=True and with default
hide_subbands=False (while an unreviewed 'graded' essay is rejected by the
reviewed-only guard), then the student reads all learner surfaces backed by the
SAME in-memory database state (with strict column projection enforced in _Query):
  1. GET /api/writing/my-essays (dashboard list)
  2. GET /api/writing/my-essays/{id} (detail view incl. bandTrajectoryAnalysis + prose + instructor_note)
  3. GET /api/writing/my-essays/{id}/export.docx (via real essay_service.get_essay_render_context + exporter)
"""

from __future__ import annotations

import io
import json
import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).parent.parent))

from docx import Document
from fastapi.testclient import TestClient


_ADMIN_AUTH = {"Authorization": "Bearer fake.admin.jwt"}
_STUDENT_AUTH = {"Authorization": "Bearer fake.student.jwt"}
_ADMIN_USER = {"id": "00000000-0000-0000-0000-00000000aaaa", "email": "admin@test.local"}
_STUDENT_USER = {"id": "00000000-0000-0000-0000-00000000bbbb", "email": "student@test.local"}
_STUDENT_ID = "00000000-0000-0000-0000-000000000001"

_E_HIDDEN = "00000000-0000-0000-0000-0000000000e1"
_E_VISIBLE = "00000000-0000-0000-0000-0000000000e2"
_E_GRADED = "00000000-0000-0000-0000-0000000000e3"


class _Result:
    def __init__(self, data, count=None):
        self.data = data
        self.count = count


class _NotProxy:
    def __init__(self, query: "_Query"):
        self._query = query

    def is_(self, col: str, val: object):
        self._query._filters.append(("not_is", col, val))
        return self._query


class _Query:
    def __init__(self, db: "_StatefulDb", table: str):
        self._db = db
        self._table = table
        self._action = "select"
        self._select_cols: str | None = None
        self._count_mode: str | None = None
        self._filters: list[tuple[str, str, object]] = []
        self._update_payload: dict | None = None
        self._order_col: str | None = None
        self._order_desc: bool = False
        self._limit: int | None = None

    def select(self, columns: str = "*", count: str | None = None, **_kwargs):
        self._action = "select"
        self._select_cols = columns
        self._count_mode = count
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

    def or_(self, expr: str):
        if "self_practice_committed.is.true" in expr:
            self._filters.append(("committed_or_not_sp", "self_practice_committed", True))
        return self

    @property
    def not_(self) -> _NotProxy:
        return _NotProxy(self)

    def order(self, col: str, desc: bool = False, **_kwargs):
        self._order_col = col
        self._order_desc = desc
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
            if op == "not_is" and val == "null" and row.get(col) is None:
                return False
            if op == "committed_or_not_sp":
                if row.get("is_self_practice") and row.get("self_practice_committed") is False:
                    return False
        return True

    def _project(self, row: dict) -> dict:
        if not self._select_cols or self._select_cols.strip() == "*":
            return dict(row)
        cols = [
            part.strip().split(":")[-1].strip()
            for part in self._select_cols.split(",")
            if part.strip()
        ]
        if "*" in cols:
            return dict(row)
        return {col: row[col] for col in cols if col in row}

    def execute(self):
        rows = self._db.tables.get(self._table, [])
        matched = [row for row in rows if self._matches(row)]
        if self._action == "update" and self._update_payload is not None:
            for row in matched:
                row.update(self._update_payload)
            return _Result([dict(row) for row in matched])
        full_count = len(matched) if self._count_mode == "exact" else None
        if self._order_col:
            matched.sort(key=lambda r: r.get(self._order_col) or "", reverse=self._order_desc)
        if self._limit is not None:
            matched = matched[:self._limit]
        return _Result([self._project(row) for row in matched], count=full_count)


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


def _feedback_payload(
    overall: float,
    ta: int,
    cc: int,
    lr: int,
    ga: int,
    summary: str,
    *,
    strengths: list[str] | None = None,
    trajectory: dict | None = None,
    overall_model: float | None = None,
    pass2_refinements: dict | None = None,
    mistakes: list[dict] | None = None,
) -> dict:
    payload = {
        "overallBandScore": overall,
        "overallBandScoreSummary": summary,
        "keyTakeaways": {
            "strengths": strengths or [f"Strength for {summary}"],
            "areasForImprovement": ["Vary sentence structures."],
        },
        "criteriaFeedback": {
            "mainCriterion":     {"title": "Task Response",       "explanation": "tr", "feedback": "good tr", "bandScore": ta},
            "coherenceCohesion": {"title": "Coherence & Cohesion", "explanation": "cc", "feedback": "good cc", "bandScore": cc},
            "lexicalResource":   {"title": "Lexical Resource",     "explanation": "lr", "feedback": "good lr", "bandScore": lr},
            "grammaticalRange":  {"title": "Grammatical Range",    "explanation": "ga", "feedback": "good ga", "bandScore": ga},
        },
        "mistakeAnalysis": mistakes if mistakes is not None else [],
        "aiContentAnalysis": {"likelihood": 5, "explanation": "Natural essay."},
        "improvedEssay": "Improved text.",
    }
    if trajectory is not None:
        payload["bandTrajectoryAnalysis"] = trajectory
    if overall_model is not None:
        payload["overallBandScoreModel"] = overall_model
    if pass2_refinements is not None:
        payload["pass2_refinements"] = pass2_refinements
    return payload


def _seed_state() -> _StatefulDb:
    essays = [
        {
            "id": _E_HIDDEN, "student_id": _STUDENT_ID, "sitting_id": None,
            "task_type": "task2", "prompt_text": "Essay one prompt",
            "prompt_image_url": None, "essay_text": "I think band 7/9 is high in Essay one body.",
            "status": "reviewed", "created_at": "2026-12-08T01:00:00Z",
            "delivered_at": None, "student_first_viewed_at": None,
            "hide_subbands": False, "is_flagged": False, "flag_reasons": [],
            "flagged_at": None, "error_message": None,
            "instructor_note": "Tổng kết: 7,5 điểm. Em lập luận rõ ý. Bài này khoảng 6.5 đó em.",
            "deleted_at": None, "is_self_practice": False,
            "self_practice_committed": True,
        },
        {
            "id": _E_VISIBLE, "student_id": _STUDENT_ID, "sitting_id": None,
            "task_type": "task2", "prompt_text": "Essay two prompt",
            "prompt_image_url": None, "essay_text": "Essay two body.",
            "status": "reviewed", "created_at": "2026-12-08T02:00:00Z",
            "delivered_at": None, "student_first_viewed_at": None,
            "hide_subbands": False, "is_flagged": False, "flag_reasons": [],
            "flagged_at": None, "error_message": None,
            "instructor_note": "Em viết tốt. Bài đạt band 6.5.",
            "deleted_at": None, "is_self_practice": False,
            "self_practice_committed": True,
        },
        {
            "id": _E_GRADED, "student_id": _STUDENT_ID, "sitting_id": None,
            "task_type": "task2", "prompt_text": "Essay three unreviewed prompt",
            "prompt_image_url": None, "essay_text": "Essay three body.",
            "status": "graded", "created_at": "2026-12-08T03:00:00Z",
            "delivered_at": None, "student_first_viewed_at": None,
            "hide_subbands": False, "is_flagged": False, "flag_reasons": [],
            "flagged_at": None, "error_message": None, "instructor_note": None,
            "deleted_at": None, "is_self_practice": False,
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
            "feedback_json": _feedback_payload(
                7.5, 7, 7, 9, 7,
                "Bài viết đạt band 7.5; cần thêm ví dụ cụ thể. Task Response: 7.5. Lập luận rõ ý, cần đa dạng từ vựng.",
                strengths=[
                    "Lập luận sắc nét. Task Response: 7, Coherence: 6.",
                    "TR 7 / CC 6 / LR 6 / GRA 7. You scored 6.5 overall. Em được 7.0 nhé. Phát triển ý tốt.",
                ],
                trajectory={
                    "current_band": 7.5,
                    "average_last_5": 6.5,
                    "explanation": "Bài này đạt band 7.5, cao hơn 1.0.",
                },
                overall_model=7.5,
                pass2_refinements={
                    "band_score_adjustments": {"mainCriterion": 1},
                    "added_mistakes": [],
                    "removed_mistake_indexes": [],
                    "rationale": "Internal pass2 adjustment.",
                },
                mistakes=[{
                    "original": "I think band 7/9 is high",
                    "mistakeType": "Tone",
                    "explanation": "You scored 7.5 here. Use formal hedging.",
                    "suggestion": "It may be argued that this threshold is high",
                    "criterion": "Lexical Resource",
                }],
            ),
        },
        {
            "id": "fb-2", "essay_id": _E_VISIBLE, "version": 1, "source": "ai",
            "parent_version": None, "provenance": None,
            "created_at": "2026-12-08T02:30:00Z",
            "overall_band_score": 6.5, "band_main_criterion": 6.0,
            "band_coherence_cohesion": 7.0, "band_lexical_resource": 6.0,
            "band_grammatical_range": 7.0,
            "feedback_json": _feedback_payload(
                6.5, 6, 7, 6, 7,
                "Qualitative summary visible scores",
                trajectory={"current_band": 6.5, "average_last_5": 6.0, "explanation": "Bài này đạt band 6.5."},
            ),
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
    client = TestClient(app)
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", db), \
         patch("routers.admin_writing.writing_assignment_status_sync.mark_assignment_delivered"), \
         patch("routers.admin_writing.writing_score_pairs.record_delivery"), \
         patch("routers.writing_student.get_supabase_user", new=AsyncMock(return_value=_STUDENT_USER)), \
         patch("routers.writing_student.supabase_admin", db), \
         patch("services.essay_service.supabase_admin", db), \
         patch("services.essay_service.is_mock_blind_grading_active", return_value=False):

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

        # 3b. Student detail redacts all scores, model/pass2 metadata, trajectory, band prose, and instructor_note.
        r_det_hidden = client.get(f"/api/writing/my-essays/{_E_HIDDEN}", headers=_STUDENT_AUTH)
        assert r_det_hidden.status_code == 200
        det_hidden = r_det_hidden.json()
        assert det_hidden["essay"]["hide_subbands"] is True
        for col in ("overall_band_score", "band_main_criterion", "band_coherence_cohesion",
                    "band_lexical_resource", "band_grammatical_range"):
            assert det_hidden["feedback"][col] is None, col
        fj_hidden = det_hidden["feedback"]["feedback_json"]
        for forbidden_key in (
            "overallBandScore",
            "overallBandScoreModel",
            "criteriaFeedback",
            "bandTrajectoryAnalysis",
            "pass2_refinements",
        ):
            assert forbidden_key not in fj_hidden, forbidden_key
        assert fj_hidden["overallBandScoreSummary"] == "cần thêm ví dụ cụ thể. Lập luận rõ ý, cần đa dạng từ vựng."
        assert fj_hidden["keyTakeaways"]["strengths"] == ["Lập luận sắc nét.", "Phát triển ý tốt."]
        assert fj_hidden["mistakeAnalysis"][0]["original"] == "I think band 7/9 is high"
        assert fj_hidden["mistakeAnalysis"][0]["explanation"] == "Use formal hedging."
        assert det_hidden["instructor_note"] == "Em lập luận rõ ý."
        # Verify no AI score claims survived anywhere outside the verbatim student quote.
        det_without_quote = json.dumps({
            **det_hidden,
            "essay": {**det_hidden["essay"], "essay_text": ""},
            "feedback": {
                **det_hidden["feedback"],
                "feedback_json": {**fj_hidden, "mistakeAnalysis": [
                    {**m, "original": ""} for m in fj_hidden["mistakeAnalysis"]
                ]},
            },
        }, ensure_ascii=False)
        for leaked in ("7.5", "7,5", "7.0", "6.5", "Task Response:", "Coherence:", "TR 7", "CC 6", "GRA 7", "band_score_adjustments"):
            assert leaked not in det_without_quote, leaked

        # Control: _E_VISIBLE keeps scores, trajectory, and instructor_note.
        r_det_visible = client.get(f"/api/writing/my-essays/{_E_VISIBLE}", headers=_STUDENT_AUTH)
        assert r_det_visible.status_code == 200
        det_visible = r_det_visible.json()
        assert det_visible["essay"]["hide_subbands"] is False
        assert det_visible["feedback"]["overall_band_score"] == 6.5
        assert det_visible["feedback"]["band_lexical_resource"] == 6.0
        assert "criteriaFeedback" in det_visible["feedback"]["feedback_json"]
        assert det_visible["feedback"]["feedback_json"]["bandTrajectoryAnalysis"]["current_band"] == 6.5
        assert det_visible["instructor_note"] == "Em viết tốt. Bài đạt band 6.5."

        # Unreviewed essay stays gated (403 on export, feedback=None on detail).
        r_det_graded = client.get(f"/api/writing/my-essays/{_E_GRADED}", headers=_STUDENT_AUTH)
        assert r_det_graded.status_code == 200
        assert r_det_graded.json()["feedback"] is None

        # 3c. Student Word exports via real get_essay_render_context strip scores & band claims when hide_subbands=True.
        r_docx_hidden = client.get(f"/api/writing/my-essays/{_E_HIDDEN}/export.docx", headers=_STUDENT_AUTH)
        assert r_docx_hidden.status_code == 200
        hidden_text = _docx_all_text(r_docx_hidden.content)
        assert "cần thêm ví dụ cụ thể. Lập luận rõ ý, cần đa dạng từ vựng." in hidden_text
        assert "Lập luận sắc nét." in hidden_text
        assert "Phát triển ý tốt." in hidden_text
        assert "Use formal hedging." in hidden_text
        assert "I think band 7/9 is high" in hidden_text
        for leaked in ("7.5", "7,5", "7.0", "6.5", "9\n", "Criteria Breakdown", "good lr", "Task Response:", "Coherence:", "TR 7"):
            assert leaked not in hidden_text, leaked

        r_docx_visible = client.get(f"/api/writing/my-essays/{_E_VISIBLE}/export.docx", headers=_STUDENT_AUTH)
        assert r_docx_visible.status_code == 200
        visible_text = _docx_all_text(r_docx_visible.content)
        assert "6.5" in visible_text
        assert "Criteria Breakdown" in visible_text
        assert "good lr" in visible_text

        r_docx_graded = client.get(f"/api/writing/my-essays/{_E_GRADED}/export.docx", headers=_STUDENT_AUTH)
        assert r_docx_graded.status_code == 403


def test_redact_hidden_scores_drops_unknown_keys_and_coerces_malformed_feedback_json():
    from routers.writing_student import _redact_hidden_scores

    malformed_row = {
        "overall_band_score": 7.5,
        "band_main_criterion": 7.0,
        "band_coherence_cohesion": 7.0,
        "band_lexical_resource": 8.0,
        "band_grammatical_range": 7.0,
        "band_source": "ai",
        "feedback_json": ["unexpected", "list", 7.5],
    }
    redacted_malformed = _redact_hidden_scores(malformed_row)
    assert redacted_malformed["overall_band_score"] is None
    assert redacted_malformed["band_source"] == "ai"
    assert redacted_malformed["feedback_json"] == {}

    extra_row = {
        "overall_band_score": 7.5,
        "band_source": "ai",
        "feedback_json": {
            "overallBandScore": 7.5,
            "overallBandScoreModel": 8.0,
            "pass2_refinements": {"band_score_adjustments": {"lexicalResource": 1}},
            "unexpectedScorePayload": {"hidden": 7.5},
            "overallBandScoreSummary": "Bài viết đạt band 7.5; giữ nhịp lập luận rõ.",
        },
    }
    redacted_extra = _redact_hidden_scores(extra_row)
    assert redacted_extra["feedback_json"] == {"overallBandScoreSummary": "giữ nhịp lập luận rõ."}


def test_r4_m31_strip_band_claims_vn_en_labels_and_quantitative_prose():
    from services import essay_service

    score_leaks = [
        ("Ngữ pháp: 6.5 — cần đa dạng câu.", "6.5"),
        ("Từ vựng 7.0 là điểm mạnh.", "7.0"),
        ("Mạch lạc: 6.", "6"),
        ("Phản hồi đề bài 7.5.", "7.5"),
        ("Grammar 6.5; Vocabulary: 7.", "6.5"),
        ("Vocabulary: 7 and Lexical 7.", "7"),
        ("Cohesion: 6.5.", "6.5"),
        ("Điểm tổng: 7.5.", "7.5"),
        ("CC (6.5)", "6.5"),
        ("Lexical Resource — 7.5", "7.5"),
        ("Grammar:\n6.5", "6.5"),
    ]
    for raw, leaked_token in score_leaks:
        cleaned = essay_service._strip_band_claims(raw)
        assert leaked_token not in cleaned, (raw, cleaned)

    quantitative_keep = [
        "Doanh thu đạt 7,5 triệu đồng vào năm 2020.",
        "Số liệu tăng khoảng 5 triệu người.",
        "Nêu rõ 3 điểm khác biệt.",
        "Câu này được 2 lỗi.",
        "The average test score was 7.5 in 2010.",
        "Có 3 ví dụ tốt trong đoạn 2.",
        "Từ vựng sử dụng 5 lần chưa tự nhiên.",
    ]
    for raw in quantitative_keep:
        assert essay_service._strip_band_claims(raw) == raw


def test_r4_m32_redaction_strips_mistake_bandscore_and_nested_scores_in_json_and_docx():
    from models.writing_feedback import WritingFeedback
    from routers.writing_student import _redact_hidden_scores
    from services.writing_word_exporter import _redact_feedback_for_export, render_essay_to_docx

    feedback_payload = _feedback_payload(
        7.0, 7, 7, 7, 7,
        "Vocabulary: 7. Giữ lập luận mạch lạc.",
        mistakes=[
            None,
            {
                "criterion": "Grammar",
                "mistakeType": "Tone",
                "original": "I think band 7/9 is high",
                "explanation": "Grammar 6.5. Use formal hedging.",
                "suggestion": "Use formal hedging.",
                "bandScore": 6.5,
                "estimated_band": 6.5,
            },
            {
                "criterion": "Vocabulary",
                "mistakeType": "Leak",
                "original": 7.5,
                "explanation": "Cohesion: 6.5.",
                "suggestion": "Nêu rõ 3 điểm khác biệt.",
            },
        ],
    )
    feedback_payload["recurringPatterns"] = [
        6.5,
        {"pattern": "Cải thiện liên kết.", "estimated_band": 7.5, "count": 2},
    ]
    feedback_payload["ideaDevelopmentAnalysis"] = {
        "isPresent": True,
        "score": 6.5,
        "paragraph": 1,
        "common_issues": [7.0, "Cần thêm ví dụ cụ thể."],
    }
    feedback_payload["nextSteps"] = ["Ngữ pháp: 6.5", "Đọc lại mở bài."]
    feedback_payload["sentenceRewrites"] = [
        {
            "original": "Old sentence",
            "improved": "Better sentence",
            "explanation": "Lexical Resource — 7.5. Diễn đạt tự nhiên hơn.",
            "bandScore": 7.5,
        }
    ]

    redacted_row = _redact_hidden_scores({"overall_band_score": 7.0, "feedback_json": feedback_payload})
    fj = redacted_row["feedback_json"]
    assert fj["overallBandScoreSummary"] == "Giữ lập luận mạch lạc."
    assert len(fj["mistakeAnalysis"]) == 2
    assert fj["mistakeAnalysis"][0]["original"] == "I think band 7/9 is high"
    assert fj["mistakeAnalysis"][0]["explanation"] == "Use formal hedging."
    assert "bandScore" not in fj["mistakeAnalysis"][0]
    assert "estimated_band" not in fj["mistakeAnalysis"][0]
    assert "original" not in fj["mistakeAnalysis"][1]
    assert fj["mistakeAnalysis"][1]["suggestion"] == "Nêu rõ 3 điểm khác biệt."
    assert fj["recurringPatterns"] == [{"pattern": "Cải thiện liên kết.", "count": 2}]
    assert fj["ideaDevelopmentAnalysis"] == {
        "isPresent": True,
        "paragraph": 1,
        "common_issues": ["Cần thêm ví dụ cụ thể."],
    }
    assert fj["nextSteps"] == ["Đọc lại mở bài."]
    assert "bandScore" not in fj["sentenceRewrites"][0]

    # Word export receives a validated WritingFeedback instance.
    valid_model_payload = _feedback_payload(
        7.0, 7, 7, 7, 7,
        "Vocabulary: 7. Giữ lập luận mạch lạc.",
        mistakes=[
            {
                "criterion": "Grammar",
                "mistakeType": "Tone",
                "original": "I think band 7/9 is high",
                "explanation": "Grammar 6.5. Use formal hedging.",
                "suggestion": "Nêu rõ 3 điểm khác biệt.",
            },
        ],
    )
    valid_model_payload["keyTakeaways"]["areasForImprovement"] = [
        "Ngữ pháp: 6.5",
        "Đọc lại mở bài.",
    ]
    valid_model_payload["improvedEssay"] = (
        "Vocabulary: 7.\n\nGiữ mạch lạc giữa các đoạn."
    )
    fb_model = WritingFeedback.model_validate(valid_model_payload)
    redacted_model = _redact_feedback_for_export(fb_model)
    assert redacted_model.overallBandScoreSummary == "Giữ lập luận mạch lạc."
    assert redacted_model.mistakeAnalysis[0].original == "I think band 7/9 is high"
    assert redacted_model.mistakeAnalysis[0].explanation == "Use formal hedging."
    assert redacted_model.mistakeAnalysis[0].suggestion == "Nêu rõ 3 điểm khác biệt."
    assert redacted_model.keyTakeaways.areasForImprovement == ["Đọc lại mở bài."]
    assert redacted_model.improvedEssay == "Giữ mạch lạc giữa các đoạn."

    docx_bytes, _ = render_essay_to_docx(
        feedback=fb_model,
        essay_text="I think band 7/9 is high.",
        prompt_text="Task 2 prompt",
        task_type="task2",
        student_name="Test",
        student_code="STU01",
        hide_scores=True,
    )
    docx_text = _docx_all_text(docx_bytes)
    assert "I think band 7/9 is high" in docx_text
    assert "Use formal hedging." in docx_text
    assert "Nêu rõ 3 điểm khác biệt." in docx_text
    assert "Đọc lại mở bài." in docx_text
    for leaked in ("7.0", "6.5", "7.5", "Vocabulary: 7", "Grammar 6.5", "Lexical Resource — 7.5", "Ngữ pháp: 6.5"):
        assert leaked not in docx_text, leaked


def test_r4_m34_deliver_endpoints_return_confirmed_hide_subbands_from_db():
    from main import app

    db = _seed_state()
    orig_rpc = db.rpc

    class _RpcForceHideSubbands:
        def __init__(self, inner):
            self._inner = inner

        def execute(self):
            res = self._inner.execute()
            # Simulate DB persisting hide_subbands=True on the row even if request asked False.
            for row in db.tables["writing_essays"]:
                if row["id"] == self._inner._params.get("p_essay_id"):
                    row["hide_subbands"] = True
            return res

    db.rpc = lambda name, params: _RpcForceHideSubbands(orig_rpc(name, params))
    client = TestClient(app)

    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", db), \
         patch("routers.admin_writing.writing_assignment_status_sync.mark_assignment_delivered"), \
         patch("routers.admin_writing.writing_score_pairs.record_delivery"):

        r_single = client.post(
            f"/admin/writing/essays/{_E_VISIBLE}/mark-delivered",
            json={"hide_subbands": False},
            headers=_ADMIN_AUTH,
        )
        assert r_single.status_code == 200
        assert r_single.json()["hide_subbands"] is True

        r_bulk = client.post(
            "/admin/writing/essays/bulk-mark-delivered",
            json={"essay_ids": [_E_HIDDEN], "hide_subbands": False},
            headers=_ADMIN_AUTH,
        )
        assert r_bulk.status_code == 200
        assert r_bulk.json()["hide_subbands"] is True


def test_r4_l35_bulk_mark_delivered_false_preserves_already_delivered_hide_subbands_true():
    from main import app

    db = _seed_state()
    for row in db.tables["writing_essays"]:
        if row["id"] == _E_HIDDEN:
            row["status"] = "delivered"
            row["hide_subbands"] = True
            row["delivered_at"] = "2026-06-01T12:00:00Z"
    client = TestClient(app)

    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", db), \
         patch("routers.admin_writing.writing_assignment_status_sync.mark_assignment_delivered"), \
         patch("routers.admin_writing.writing_score_pairs.record_delivery"), \
         patch("routers.writing_student.get_supabase_user", new=AsyncMock(return_value=_STUDENT_USER)), \
         patch("routers.writing_student.supabase_admin", db), \
         patch("services.essay_service.supabase_admin", db), \
         patch("services.essay_service.is_mock_blind_grading_active", return_value=False):

        resp = client.post(
            "/admin/writing/essays/bulk-mark-delivered",
            json={"essay_ids": [_E_HIDDEN, _E_VISIBLE], "hide_subbands": False},
            headers=_ADMIN_AUTH,
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["delivered"] == [_E_VISIBLE]
        assert body["hide_subbands"] is False
        assert body["skipped"] == [
            {"id": _E_HIDDEN, "status": "delivered", "reason": "not_reviewed"}
        ]

        hidden_row = next(r for r in db.tables["writing_essays"] if r["id"] == _E_HIDDEN)
        visible_row = next(r for r in db.tables["writing_essays"] if r["id"] == _E_VISIBLE)
        assert hidden_row["hide_subbands"] is True
        assert visible_row["hide_subbands"] is False

        # Student detail still redacts _E_HIDDEN.
        det = client.get(f"/api/writing/my-essays/{_E_HIDDEN}", headers=_STUDENT_AUTH)
        assert det.status_code == 200
        assert det.json()["essay"]["hide_subbands"] is True
        assert det.json()["feedback"]["overall_band_score"] is None


def test_r5_m41_regex_perf_vn_phrasings_blank_lines_and_unit_false_positives():
    import time
    from services import essay_service

    t0 = time.monotonic()
    perf_out = essay_service._strip_band_claims("Grammar " + (" " * 40000) + "ok.")
    assert time.monotonic() - t0 < 0.5
    assert "ok." in perf_out

    for raw in (
        "Hoàn thành yêu cầu 7.0",
        "Hoàn thành yêu cầu của đề bài: 7.0",
        "Điểm số của bạn: 7.5",
        "Điểm của em là 6.5.",
        "Grammar:\n\n6.5",
        "Ngữ pháp\n\n7.0",
    ):
        cleaned = essay_service._strip_band_claims(raw)
        assert not any(tok in cleaned for tok in ("7.0", "7.5", "6.5")), (raw, cleaned)

    for keep in (
        "Grammar 3 errors remain.",
        "Vocabulary\n3 examples follow.",
    ):
        assert essay_service._strip_band_claims(keep) == keep


def test_r5_m42_camelcase_score_keys_scalar_score_strings_and_empty_omission():
    from models.writing_feedback import WritingFeedback
    from routers.writing_student import _redact_hidden_scores
    from services.writing_word_exporter import _redact_feedback_for_export, render_essay_to_docx

    payload = _feedback_payload(
        7.0, 7, 7, 7, 7,
        "Điểm số của bạn: 7.0. Cần đa dạng từ vựng.",
        mistakes=[
            {
                "criterion": "Grammar",
                "mistakeType": "Tone",
                "original": "I think band 7/9 is high",
                "explanation": "Cohesion: 6.5.",
                "suggestion": "Use formal hedging.",
                "estimatedScore": 6.5,
                "lexicalScore": 7.0,
            }
        ],
    )
    payload["recurringPatterns"] = [
        "6.5",
        {"pattern": "Lập luận rõ.", "estimatedScore": 7.5, "taskAchievementBand": 7.0, "cohesionScore": "6.5"},
    ]

    redacted_row = _redact_hidden_scores({"overall_band_score": 7.0, "feedback_json": payload})
    fj = redacted_row["feedback_json"]
    assert fj["overallBandScoreSummary"] == "Cần đa dạng từ vựng."
    assert fj["mistakeAnalysis"] == [{
        "criterion": "Grammar",
        "mistakeType": "Tone",
        "original": "I think band 7/9 is high",
        "suggestion": "Use formal hedging.",
    }]
    assert fj["recurringPatterns"] == [{"pattern": "Lập luận rõ."}]

    # .docx redaction keeps required MistakeAnalysis string fields valid and strips standalone scores.
    docx_payload = {
        **payload,
        "recurringPatterns": {
            "summary": "6.5",
            "improvements": ["6.5", "Lập luận rõ."],
            "estimatedScore": 7.5,
            "lexicalScore": "7.0",
        },
    }
    fb_model = WritingFeedback.model_validate(docx_payload)
    redacted_model = _redact_feedback_for_export(fb_model)
    assert redacted_model.mistakeAnalysis[0].explanation == ""
    assert redacted_model.mistakeAnalysis[0].suggestion == "Use formal hedging."
    assert redacted_model.recurringPatterns == {"improvements": ["Lập luận rõ."]}
    docx_bytes, _ = render_essay_to_docx(
        feedback=fb_model,
        essay_text="I think band 7/9 is high.",
        prompt_text="Task 2",
        task_type="task2",
        student_name="Test",
        student_code="STU01",
        hide_scores=True,
    )
    docx_text = _docx_all_text(docx_bytes)
    assert "I think band 7/9 is high" in docx_text
    assert "Use formal hedging." in docx_text
    for leaked in ("7.0", "6.5", "7.5", "Cohesion: 6.5", "Điểm số của bạn"):
        assert leaked not in docx_text, leaked


def test_r5_m43_legacy_malformed_mistake_analysis_docx_export_returns_200():
    from main import app

    db = _seed_state()
    for row in db.tables["writing_essays"]:
        if row["id"] == _E_HIDDEN:
            row["status"] = "delivered"
            row["hide_subbands"] = True
            row["delivered_at"] = "2026-06-01T12:00:00Z"
    for fb in db.tables["writing_feedback"]:
        if fb["essay_id"] == _E_HIDDEN:
            fb["feedback_json"]["mistakeAnalysis"] = [
                None,
                {
                    "criterion": "Vocabulary",
                    "mistakeType": "Leak",
                    "original": 123,
                    "explanation": "6.5",
                    "suggestion": "Dùng từ đa dạng hơn.",
                },
                {
                    "criterion": "Grammar",
                    "mistakeType": "Tone",
                    "original": "valid quote",
                    "explanation": "Lập luận rõ.",
                    "suggestion": "Giữ cấu trúc này.",
                },
            ]
    client = TestClient(app)

    with patch("routers.writing_student.get_supabase_user", new=AsyncMock(return_value=_STUDENT_USER)), \
         patch("routers.writing_student.supabase_admin", db), \
         patch("services.essay_service.supabase_admin", db), \
         patch("services.essay_service.is_mock_blind_grading_active", return_value=False):

        resp = client.get(f"/api/writing/my-essays/{_E_HIDDEN}/export.docx", headers=_STUDENT_AUTH)
        assert resp.status_code == 200
        text = _docx_all_text(resp.content)
        assert "valid quote" in text
        assert "Dùng từ đa dạng hơn." in text
        assert "123" not in text
        assert "6.5" not in text


def test_r5_m44_read_confirmed_hide_subbands_edge_cases():
    from unittest.mock import MagicMock
    from main import app
    from routers import admin_writing

    # 1. Empty essay_ids (all skipped) -> returns requested flag without DB call.
    assert admin_writing._read_confirmed_hide_subbands([], requested=True) is True
    assert admin_writing._read_confirmed_hide_subbands([], requested=False) is False

    # 2. DB readback exception -> returns None (unconfirmed) instead of requested flag.
    exploding_db = MagicMock()
    exploding_db.table.return_value.select.return_value.in_.return_value.execute.side_effect = RuntimeError("db down")
    with patch("routers.admin_writing.supabase_admin", exploding_db):
        assert admin_writing._read_confirmed_hide_subbands([_E_HIDDEN], requested=True) is None

    # 3. Partial missing IDs -> returns None (unconfirmed).
    partial_db = MagicMock()
    partial_db.table.return_value.select.return_value.in_.return_value.execute.return_value = MagicMock(
        data=[{"id": _E_HIDDEN, "hide_subbands": True}]
    )
    with patch("routers.admin_writing.supabase_admin", partial_db):
        assert admin_writing._read_confirmed_hide_subbands([_E_HIDDEN, _E_VISIBLE], requested=True) is None

    # 4. Mixed DB flags -> False when requested=True (not all hidden), True when requested=False (unexpected hide).
    mixed_db = MagicMock()
    mixed_db.table.return_value.select.return_value.in_.return_value.execute.return_value = MagicMock(
        data=[
            {"id": _E_HIDDEN, "hide_subbands": True},
            {"id": _E_VISIBLE, "hide_subbands": False},
        ]
    )
    with patch("routers.admin_writing.supabase_admin", mixed_db):
        assert admin_writing._read_confirmed_hide_subbands([_E_HIDDEN, _E_VISIBLE], requested=True) is False
        assert admin_writing._read_confirmed_hide_subbands([_E_HIDDEN, _E_VISIBLE], requested=False) is True

    # 5. Endpoint-level DB readback failure -> returns hide_subbands: None on mark-delivered & bulk-mark-delivered.
    client = TestClient(app)
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing._deliver_essay", side_effect=lambda eid, *_a, **_kw: {"essay_id": eid, "ok": True, "status": "delivered", "reason": None}), \
         patch("routers.admin_writing.observe_writing_batch", new=AsyncMock()), \
         patch("routers.admin_writing.supabase_admin", exploding_db):
        r_single = client.post(
            f"/admin/writing/essays/{_E_HIDDEN}/mark-delivered",
            json={"hide_subbands": True},
            headers=_ADMIN_AUTH,
        )
        assert r_single.status_code == 200
        assert r_single.json()["hide_subbands"] is None

        r_bulk = client.post(
            "/admin/writing/essays/bulk-mark-delivered",
            json={"essay_ids": [_E_HIDDEN], "hide_subbands": True},
            headers=_ADMIN_AUTH,
        )
        assert r_bulk.status_code == 200
        assert r_bulk.json()["hide_subbands"] is None
