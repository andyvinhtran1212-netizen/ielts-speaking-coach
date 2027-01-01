"""Unit + ZIP JSON tests for FR-097 course test redaction and spec 0100 course
column projection in ``services.account_export`` (zero Postgres required)."""

from __future__ import annotations

import asyncio
import io
import json
import zipfile
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from services import account_export as exp

NOW = datetime(2026, 12, 31, 12, 0, 0, tzinfo=timezone.utc)
PAST_DUE = (NOW - timedelta(hours=6)).isoformat()
FUTURE_DUE = (NOW + timedelta(days=2)).isoformat()

ASGS = {
    "a-unrel": {"id": "a-unrel", "due_at": FUTURE_DUE, "cohort_id": "c1", "result_release_mode": "teacher_release"},
    "a-score": {"id": "a-score", "due_at": FUTURE_DUE, "cohort_id": "c1", "result_release_mode": "teacher_release"},
    "a-corr": {"id": "a-corr", "due_at": FUTURE_DUE, "cohort_id": "c1", "result_release_mode": "teacher_release"},
    "a-full-fut": {"id": "a-full-fut", "due_at": FUTURE_DUE, "cohort_id": "c1", "result_release_mode": "teacher_release"},
    "a-full-all": {"id": "a-full-all", "due_at": FUTURE_DUE, "cohort_id": "c2", "result_release_mode": "teacher_release"},
    "a-full-past": {"id": "a-full-past", "due_at": PAST_DUE, "cohort_id": "c1", "result_release_mode": "teacher_release"},
    "a-unsub-tr": {"id": "a-unsub-tr", "due_at": PAST_DUE, "cohort_id": "c1", "result_release_mode": "teacher_release"},
    "a-imm-unsub": {"id": "a-imm-unsub", "due_at": FUTURE_DUE, "cohort_id": "c1", "result_release_mode": "immediate",
                    "content_config": {"completion_mode": "single_attempt"}},
    "a-imm-incomp": {"id": "a-imm-incomp", "due_at": FUTURE_DUE, "cohort_id": "c1", "result_release_mode": "immediate",
                     "content_config": {"completion_mode": "single_attempt"}},
    "a-null-unsub": {"id": "a-null-unsub", "due_at": FUTURE_DUE, "cohort_id": "c1", "result_release_mode": None,
                     "content_config": {"completion_mode": "single_attempt"}},
    "a-null-done": {"id": "a-null-done", "due_at": FUTURE_DUE, "cohort_id": "c1", "result_release_mode": None,
                    "content_config": {"completion_mode": "single_attempt"}},
    "a-imm": {"id": "a-imm", "due_at": FUTURE_DUE, "cohort_id": "c1", "result_release_mode": "immediate",
              "content_config": {"completion_mode": "single_attempt"}},
}
RANKS = {
    "i-score": 1,
    "i-corr": 2,
    "i-full-fut": 3,
    "i-full-all": 3,
    "i-full-past": 3,
    "i-unsub-tr": 3,  # bogus release row must be ignored when submitted_at is NULL
}


class _FakeResult:
    def __init__(self, rows):
        self._rows = rows

    def first(self):
        return self._rows[0] if self._rows else None

    def mappings(self):
        return SimpleNamespace(all=lambda: self._rows)


class _FakeConn:
    def __init__(self, *, has_release_col: bool = True, all_submitted_asgs: set[str] | None = None):
        self.has_release_col = has_release_col
        self.all_submitted_asgs = all_submitted_asgs or set()

    async def execute(self, stmt, params=None):
        s = str(stmt)
        if "information_schema.columns" in s:
            return _FakeResult([(1,)] if self.has_release_col else [])
        if "pg_attribute" in s and (params or {}).get("tbl") == "public.class_assignments":
            return _FakeResult([
                {"attname": "due_at"}, {"attname": "cohort_id"}, {"attname": "content_config"},
            ])
        if "pg_attribute" in s and (params or {}).get("tbl") == "public.students":
            return _FakeResult([(1,)])
        if "FROM public.class_assignments" in s:
            return _FakeResult(list(ASGS.values()))
        if "FROM public.course_result_releases" in s:
            ids = (params or {}).get("ids") or []
            return _FakeResult(
                [{"item_id": iid, "max_rank": RANKS[iid]} for iid in ids if iid in RANKS]
            )
        if "student_cohort_memberships" in s:
            aid = (params or {}).get("aid")
            if aid in self.all_submitted_asgs:
                return _FakeResult([{"submitted_count": 2, "unsubmitted_count": 0}])
            return _FakeResult([{"submitted_count": 1, "unsubmitted_count": 1}])
        return _FakeResult([])


def _build_fixture_data() -> dict[str, list[dict]]:
    items = []
    sections = []
    writings = []
    prons = []
    sessions = []
    attempts = []
    words = []
    kps = []
    specs = [
        ("i-unrel", "a-unrel", "b-1"),
        ("i-score", "a-score", "b-2"),
        ("i-corr", "a-corr", "b-3"),
        ("i-full-fut", "a-full-fut", "b-4"),
        ("i-full-all", "a-full-all", "b-5"),
        ("i-full-past", "a-full-past", "b-6"),
        ("i-imm", "a-imm", "b-7"),
        ("i-unsub-tr", "a-unsub-tr", "b-8"),
        ("i-imm-unsub", "a-imm-unsub", "b-9"),
        ("i-imm-incomp", "a-imm-incomp", "b-10"),
        ("i-null-unsub", "a-null-unsub", "b-11"),
        ("i-null-done", "a-null-done", "b-12"),
    ]
    for iid, aid, bid in specs:
        submitted_at = None if iid in {"i-unsub-tr", "i-imm-unsub", "i-null-unsub"} else "2026-12-30T10:00:00Z"
        if iid == "i-imm-incomp":
            mastery = {"attempts": []}
        else:
            mastery = {"attempts": [{"pct": 90, "next_action": "completed"}]}
        items.append({
            "id": iid, "assignment_id": aid, "student_id": "stu-1",
            "state": "opened" if submitted_at is None else "submitted",
            "submitted_at": submitted_at,
            "score": 90, "mastery": mastery,
            "passed_at": "2026-12-30T10:00:00Z", "internal_item_col": f"INT_ITEM_{iid}",
        })
        sections.append({
            "id": f"sec-{iid}", "bank_id": bid, "user_id": "u1",
            "class_assignment_item_id": iid, "section": "reading", "attempt_no": 1,
            "answers": {"q1": f"MY_ANS_{iid}"},
            "answer_key": [{"id": "q1", "answer": f"ANSKEY_{iid}", "explain": f"EXPLAIN_{iid}"}],
            "content_snapshot": {"answers": [{"answer": f"SNAPKEY_{iid}"}], "translation": f"TRANS_{iid}"},
            "total": 10, "correct": 9, "score": 90.0, "duration_sec": 120,
            "extra_sec_col": f"EXT_SEC_{iid}",
        })
        writings.append({
            "id": f"wr-{iid}", "bank_id": bid, "user_id": "u1",
            "class_assignment_item_id": iid, "attempt_no": 1,
            "total": 1, "clean": 1, "model": f"MODEL_{iid}", "graded_at": "2026-12-30T10:05:00Z",
            "items": [{
                "qid": "w1", "prompt": f"Prompt {iid}", "answer": f"MY_WRITING_{iid}",
                "corrected": f"CORRECTED_{iid}", "issues": [{"note": f"ISSUE_{iid}"}],
                "explain": f"WEXPLAIN_{iid}", "feedback": {"reason": f"WFB_{iid}"},
                "error": f"WERR_{iid}", "ok": True, "status": "accepted", "score": 1,
                "key_sha": f"KEYSHA_{iid}",
                "revision": {
                    "answer": f"MY_REV_{iid}",
                    "status": "accepted",
                    "score": 1,
                    "ok": True,
                    "corrected": f"REV_CORR_{iid}",
                    "issues": [{"note": f"REV_ISSUE_{iid}"}],
                    "feedback": {"reason": f"REV_FB_{iid}"},
                    "model": f"REV_MODEL_{iid}",
                    "graded_at": "2026-12-30T10:10:00Z",
                },
            }],
        })
        prons.append({
            "id": f"pr-{iid}", "client_id": f"PR_CID_{iid}",
            "bank_id": bid, "user_id": "u1",
            "class_assignment_item_id": iid, "attempt_no": 1, "status": "completed",
            "provider": f"PROVIDER_{iid}", "locale": "en-GB", "voice": "bf_emma",
            "pronunciation_score": 88.0, "accuracy_score": 89.0,
            "fluency_score": 85.0, "completeness_score": 91.0,
            "graded_at": "2026-12-30T10:06:00Z",
            "results": {
                "exercise_title": f"Title {iid}",
                "sentences": [{"id": "s1", "order": 1, "text": f"Speak {iid}", "accuracy_score": 89.0}],
                "batch_summaries": [{"pronunciation_score": 88.0}],
                "provider_payloads": [{"raw": f"AZURE_{iid}"}],
            },
        })
        sessions.append({
            "id": f"ses-{iid}", "bank_id": bid, "user_id": "u1",
            "class_assignment_item_id": iid, "total_correct": 9, "total_wrong": 1,
            "accuracy": 0.9, "words_mastered": 5, "words_carried_over": 0,
            "grammar_revision": f"GRAMMAR_REV_{iid}",
        })
        attempts.append({
            "id": f"att-{iid}", "user_id": "u1", "session_id": f"ses-{iid}",
            "bank_id": bid, "item_key": f"word-{iid}",
            "is_correct": True, "answer_given": f"CHOICE_{iid}", "client_id": f"CID_{iid}",
        })
        words.append({
            "id": f"ws-{iid}", "user_id": "u1", "bank_id": bid, "item_key": f"word-{iid}",
            "last_session_id": "later-ses",
            "correct_count": 9, "wrong_count": 1, "status": "mastered",
        })
        if iid == "i-unrel":
            # Same bank_id as sealed item, but a different word practiced via immediate session.
            words.append({
                "id": "ws-peer-imm", "user_id": "u1", "bank_id": bid, "item_key": "word-other-imm",
                "last_session_id": "ses-i-imm",
                "correct_count": 4, "wrong_count": 0, "status": "mastered",
            })
        kps.append({
            "id": f"kp-{iid}", "source": "quiz", "created_at": "2026-12-30T10:07:00Z",
            "signal": 1, "context": {"session_id": f"ses-{iid}"},
        })

    return {
        "class_assignment_items.student_id": items,
        "course_section_submissions.user_id": sections,
        "course_writing_submissions.user_id": writings,
        "course_pronunciation_submissions.user_id": prons,
        "course_result_releases.student_id": [
            {
                "id": "rel-1", "assignment_id": "a-score", "item_id": "i-score",
                "student_id": "stu-1", "level": "score", "level_rank": 1,
                "source": "manual_class", "note": "Good start",
                "released_by": "STAFF_UUID_SECRET", "request_key": "REQ_KEY_SECRET",
            }
        ],
        "course_lesson_progress.user_id": [
            {
                "user_id": "u1", "lesson_id": "les-1",
                "video_position_seconds": 30, "max_position_seconds": 60,
                "open_epoch": 3, "position_epoch": 3, "position_seq": 9,
            }
        ],
        "quiz_sessions.user_id": sessions,
        "quiz_attempts.user_id": attempts,
        "quiz_word_stats.user_id": words,
        "kp_evidence.user_id": kps,
    }


def _export_to_zip_json(data: dict[str, list[dict]], *, has_release_col: bool = True) -> tuple[dict[str, list[dict]], dict]:
    conn = _FakeConn(has_release_col=has_release_col, all_submitted_asgs={"a-full-all"})
    present = {
        "class_assignments", "course_result_releases",
        "student_cohort_memberships", "students", "class_assignment_items",
    }
    asyncio.run(exp._redact_unreleased_course_tests(conn, data, present, now=NOW))
    left_out = exp.filter_allowed_columns_for_export(data)
    blob = exp.build_zip(data, {}, {}, left_out, now=NOW, max_bytes=10 * 1024 * 1024)
    parsed: dict[str, list[dict]] = {}
    with zipfile.ZipFile(io.BytesIO(blob), "r") as zf:
        manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
        for name in zf.namelist():
            if name.startswith("data/") and name.endswith(".json"):
                parsed[name[5:-5]] = json.loads(zf.read(name).decode("utf-8"))
    return parsed, manifest


def _by_item(rows: list[dict], key: str = "class_assignment_item_id") -> dict[str, dict]:
    return {r[key]: r for r in rows}


def test_zip_json_redacts_every_release_level_and_strips_internal_course_cols():
    parsed, manifest = _export_to_zip_json(_build_fixture_data())
    raw_all = json.dumps(parsed, ensure_ascii=False)

    # Internal columns/keys never appear anywhere in the exported ZIP JSON.
    for secret in (
        "INT_ITEM_", "EXT_SEC_", "MODEL_", "REV_MODEL_", "KEYSHA_", "PROVIDER_",
        "AZURE_", "GRAMMAR_REV_", "CID_", "PR_CID_", "STAFF_UUID_SECRET", "REQ_KEY_SECRET",
        "open_epoch", "position_epoch", "position_seq",
    ):
        assert secret not in raw_all, secret
    assert {"part": "course", "reason": "internal_notes"} in manifest["left_out"]

    items = _by_item(parsed["class_assignment_items.student_id"], "id")
    secs = _by_item(parsed["course_section_submissions.user_id"])
    wrs = _by_item(parsed["course_writing_submissions.user_id"])
    prs = _by_item(parsed["course_pronunciation_submissions.user_id"])
    sess = _by_item(parsed["quiz_sessions.user_id"])
    words_by_key = {(r["bank_id"], r["item_key"]): r for r in parsed["quiz_word_stats.user_id"]}

    # 1. unreleased & unsubmitted teacher_release (even with bogus rank=3 release row):
    #    score, section, correctness, writing grading/revision, pronunciation scores, answers all hidden.
    for iid, bid in (("i-unrel", "b-1"), ("i-unsub-tr", "b-8")):
        assert items[iid]["score"] is None and items[iid]["mastery"] is None
        assert secs[iid]["correct"] is None and secs[iid]["total"] is None
        assert secs[iid]["score"] is None and secs[iid]["answer_key"] is None
        assert secs[iid]["content_snapshot"] is None
        assert secs[iid]["answers"] == {"q1": f"MY_ANS_{iid}"}
        assert wrs[iid]["clean"] is None
        witem = wrs[iid]["items"][0]
        assert witem["answer"] == f"MY_WRITING_{iid}"
        assert "ok" not in witem and "corrected" not in witem
        rev = witem["revision"]
        assert rev["answer"] == f"MY_REV_{iid}"
        for key in ("ok", "status", "score", "graded_at", "corrected", "issues", "feedback", "model"):
            assert key not in rev, (iid, key)
        assert prs[iid]["pronunciation_score"] is None and "client_id" not in prs[iid]
        assert prs[iid]["results"] == {
            "exercise_title": f"Title {iid}",
            "sentences": [{"id": "s1", "order": 1, "text": f"Speak {iid}"}],
        }
        assert sess[iid]["total_correct"] is None
        assert words_by_key[(bid, f"word-{iid}")]["correct_count"] is None
    # Same bank_id word practiced in an immediate session stays intact.
    assert words_by_key[("b-1", "word-other-imm")]["correct_count"] == 4
    assert "withheld_until_released" not in words_by_key[("b-1", "word-other-imm")]

    # 1b. unsubmitted / incomplete immediate or NULL single_attempt items are corr_sealed.
    for iid, bid in (("i-imm-unsub", "b-9"), ("i-imm-incomp", "b-10"), ("i-null-unsub", "b-11")):
        assert items[iid]["mastery"] is None
        assert secs[iid]["correct"] is None and secs[iid]["score"] is None
        assert secs[iid]["answer_key"] is None and secs[iid]["content_snapshot"] is None
        assert wrs[iid]["clean"] is None and "ok" not in wrs[iid]["items"][0]
        assert prs[iid]["pronunciation_score"] is None
        assert sess[iid]["total_correct"] is None
        assert words_by_key[(bid, f"word-{iid}")]["correct_count"] is None

    # 2. score only: overall score shown; per-section, correctness, answers, grading still hidden.
    assert items["i-score"]["score"] == 90 and items["i-score"]["mastery"] is None
    assert secs["i-score"]["correct"] is None and secs["i-score"]["score"] is None
    assert secs["i-score"]["answer_key"] is None and secs["i-score"]["content_snapshot"] is None
    assert wrs["i-score"]["clean"] is None and "ok" not in wrs["i-score"]["items"][0]
    assert "ok" not in wrs["i-score"]["items"][0]["revision"]
    assert prs["i-score"]["pronunciation_score"] is None
    assert "batch_summaries" not in prs["i-score"]["results"]
    assert sess["i-score"]["total_correct"] is None
    assert words_by_key[("b-2", "word-i-score")]["correct_count"] is None
    assert parsed["course_result_releases.student_id"][0]["note"] == "Good start"

    # 3. score_correctness & full before due_at (not all submitted): answers/corrections still hidden.
    for iid in ("i-corr", "i-full-fut"):
        assert items[iid]["score"] == 90 and items[iid]["mastery"] is not None
        assert secs[iid]["correct"] == 9 and secs[iid]["total"] == 10 and secs[iid]["score"] == 90.0
        assert secs[iid]["answer_key"] is None and secs[iid]["content_snapshot"] is None
        assert wrs[iid]["clean"] == 1 and wrs[iid]["items"][0]["ok"] is True
        for key in ("corrected", "issues", "explain", "feedback", "error"):
            assert key not in wrs[iid]["items"][0], (iid, key)
        rev = wrs[iid]["items"][0]["revision"]
        assert rev["ok"] is True and rev["answer"] == f"MY_REV_{iid}"
        for key in ("corrected", "issues", "feedback", "model"):
            assert key not in rev, (iid, key)
        assert prs[iid]["pronunciation_score"] == 88.0
        assert "batch_summaries" in prs[iid]["results"]
        assert "provider_payloads" not in prs[iid]["results"]
        assert sess[iid]["total_correct"] == 9

    # 4. full (all active submitted), full (after due_at), immediate, and NULL-mode completed: exported whole (minus internal cols).
    for iid in ("i-full-all", "i-full-past", "i-imm", "i-null-done"):
        assert secs[iid]["answer_key"] is not None and secs[iid]["content_snapshot"] is not None
        assert wrs[iid]["items"][0]["corrected"] == f"CORRECTED_{iid}"
        assert wrs[iid]["items"][0]["revision"]["corrected"] == f"REV_CORR_{iid}"
        assert "model" not in wrs[iid]["items"][0]["revision"]
        assert prs[iid]["pronunciation_score"] == 88.0 and "client_id" not in prs[iid]
        assert "withheld_until_released" not in items[iid]
        assert "withheld_until_released" not in secs[iid]
        assert "withheld_until_released" not in wrs[iid]
        assert "withheld_until_released" not in prs[iid]


def test_zip_json_pre_473_does_not_redact_but_still_projects_allowed_columns():
    parsed, _ = _export_to_zip_json(_build_fixture_data(), has_release_col=False)
    secs = _by_item(parsed["course_section_submissions.user_id"])
    wrs = _by_item(parsed["course_writing_submissions.user_id"])
    for iid in ("i-unrel", "i-score", "i-corr", "i-full-fut", "i-full-all", "i-full-past", "i-imm"):
        assert secs[iid]["answer_key"] is not None
        assert wrs[iid]["items"][0]["corrected"] == f"CORRECTED_{iid}"
        assert "model" not in wrs[iid]
