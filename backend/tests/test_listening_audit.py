"""tests/test_listening_audit.py — listening content audit engine + GET endpoint.

The audit engine is PURE (rows in → issues out). We build realistic rows from
the real drill fixtures via listening_drill_import.parse_drill (same payload
shape the importer persists), assert a clean test flags nothing, then inject
each defect and assert exactly that check fires.
"""

from __future__ import annotations

import asyncio
import copy
import json
import pathlib

import pytest
from fastapi import HTTPException, UploadFile
import io

from services import listening_audit as audit
from services import listening_drill_import as drill
from routers import listening as listening_module

_FIX = pathlib.Path(__file__).parent / "fixtures" / "drills"


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def _drill(code: str):
    sj = json.loads((_FIX / f"ILR-LIS-DRL-{code}-L2-T1.json").read_text(encoding="utf-8"))
    tp = _FIX / f"ILR-LIS-DRL-{code}-L2-T1.timings.json"
    tim = json.loads(tp.read_text(encoding="utf-8")) if tp.exists() else None
    return drill.parse_drill(sj, tim)


def _rows(code: str, *, full_dur=400, transcript_ok=True):
    """Build (test, contents, exercises) DB-shaped rows from a drill fixture."""
    res = _drill(code)
    test = {
        "id": "t-uuid", "test_id": f"ILR-LIS-DRL-{code}-L2-T1", "status": "published",
        "metadata": res.test_metadata["metadata"],
        # Mig 157 — test_type là cột thật trên listening_tests.
        "test_type": res.test_metadata["test_type"],
        "full_audio_storage_path": "drills/x/full.mp3",
        "full_audio_duration_seconds": full_dur,
    }
    content = dict(res.content_row)
    content["id"] = "c-uuid"
    content["test_id"] = "t-uuid"
    content["updated_at"] = "2026-08-14T08:00:00+00:00"
    content["audio_duration_seconds"] = full_dur
    if not transcript_ok:
        content["transcript"] = ""
    exercises = []
    for i, ex in enumerate(res.exercise_rows):
        exercises.append({"id": f"ex-{i}", "content_id": "c-uuid",
                          "exercise_type": ex["exercise_type"], "order_num": ex["order_num"],
                          "updated_at": "2026-08-14T08:00:00+00:00",
                          "payload": copy.deepcopy(ex["payload"])})
    return test, [content], exercises


def _hydrate(code: str, **kw):
    t, c, e = _rows(code, **kw)
    return audit.hydrate_test(t, c, e), (t, c, e)


def _errs(issues):
    return [i for i in issues if i["severity"] == "error"]


# ── hydrate ────────────────────────────────────────────────────────────────

def test_hydrate_assembles_questions():
    h, _ = _hydrate("MCQ")
    assert h["test_type"] == "drill"
    assert len(h["sections"]) == 1
    assert len(h["all_questions"]) == 10
    q1 = next(q for q in h["all_questions"] if q["q_num"] == 1)
    assert q1["template_kind"] == "mcq_3option"
    assert q1["answer"]
    assert q1["exercise_updated_at"] == "2026-08-14T08:00:00+00:00"
    assert h["sections"][0]["content_updated_at"] == "2026-08-14T08:00:00+00:00"
    assert h["sections"][0]["audio_offset"] == 0
    assert q1["audio_window"] and q1["audio_window"]["end"] > q1["audio_window"]["start"]


def test_later_section_without_explicit_offset_is_not_playback_verifiable():
    t, contents, exercises = _rows("MCQ")
    contents[0]["section_num"] = 2
    t["metadata"] = {**(t.get("metadata") or {}), "section_offsets": {}}
    h = audit.hydrate_test(t, contents, exercises)
    assert h["sections"][0]["audio_offset"] is None


# ── structural: clean fixtures flag nothing (per type) ─────────────────────

@pytest.mark.parametrize("code", ["MCQ", "FORM", "NOTE", "TABLE", "MAP", "MATCH", "SUMM"])
def test_clean_drill_has_no_structural_errors(code):
    # MAP/MATCH/etc have no timings fixture → windows absent → expected timeline
    # errors; restrict the "clean" claim to non-timeline dims for those.
    h, _ = _hydrate(code)
    issues = audit.structural_checks(h)
    non_timeline_errs = [i for i in _errs(issues) if i["dimension"] != "timeline"]
    assert not non_timeline_errs, (code, non_timeline_errs)


def test_mcq_with_timings_fully_clean():
    h, _ = _hydrate("MCQ")  # MCQ has a timings fixture → windows present
    issues = audit.structural_checks(h) + audit.audio_bounds_checks(h)
    assert not _errs(issues), _errs(issues)


# ── structural: inject each defect ─────────────────────────────────────────

def test_missing_answer_flagged():
    t, c, e = _rows("MCQ")
    e[0]["payload"]["answers"][0]["answer"] = ""
    h = audit.hydrate_test(t, c, e)
    codes = {i["code"] for i in audit.structural_checks(h)}
    assert "no_answer" in codes


def test_gap_in_qnums_flagged():
    t, c, e = _rows("MCQ")
    # drop q_num 3 from questions + answers
    for key in ("questions", "answers"):
        e[0]["payload"][key] = [x for x in e[0]["payload"][key]
                                if int(str(x["q_num"])) != 3]
    e[0]["payload"]["audio_windows"].pop("3", None)
    h = audit.hydrate_test(t, c, e)
    codes = {i["code"] for i in audit.structural_checks(h)}
    assert "gap" in codes


def test_missing_and_bad_window_flagged():
    t, c, e = _rows("MCQ")
    e[0]["payload"]["audio_windows"]["1"] = {"start": 50, "end": 40, "section": "S3"}  # end<=start
    e[0]["payload"]["audio_windows"].pop("2", None)                                    # missing
    h = audit.hydrate_test(t, c, e)
    codes = {i["code"] for i in audit.structural_checks(h)}
    assert "bad_window" in codes and "no_window" in codes


def test_unknown_template_flagged():
    t, c, e = _rows("MCQ")
    e[0]["payload"]["template_kind"] = "totally_made_up"
    h = audit.hydrate_test(t, c, e)
    assert "unknown_template" in {i["code"] for i in audit.structural_checks(h)}


def test_mcq_missing_options_flagged():
    t, c, e = _rows("MCQ")
    for q in e[0]["payload"]["questions"]:
        q.pop("options", None)
    h = audit.hydrate_test(t, c, e)
    assert "no_options" in {i["code"] for i in audit.structural_checks(h)}


def test_empty_transcript_flagged():
    h, _ = _hydrate("MCQ", transcript_ok=False)
    assert "no_transcript" in {i["code"] for i in audit.structural_checks(h)}


# ── audio bounds ───────────────────────────────────────────────────────────

def test_no_audio_flagged():
    t, c, e = _rows("MCQ")
    t["full_audio_storage_path"] = None
    t["full_audio_duration_seconds"] = None
    for cc in c:
        cc["audio_duration_seconds"] = None
    h = audit.hydrate_test(t, c, e)
    assert "no_audio" in {i["code"] for i in audit.audio_bounds_checks(h)}


def test_window_past_end_flagged():
    # MCQ windows reach ~273s; a 120s audio makes them overrun.
    h, _ = _hydrate("MCQ", full_dur=120)
    assert "window_past_end" in {i["code"] for i in audit.audio_bounds_checks(h)}


# ── LLM audit parsing ──────────────────────────────────────────────────────

def test_parse_llm_audit_valid():
    raw = 'noise [{"q_num":3,"code":"answer_in_script","severity":"error","message":"đáp án không có trong script"}] tail'
    out = audit.parse_llm_audit(raw)
    assert len(out) == 1 and out[0]["q_num"] == 3 and out[0]["severity"] == "error"
    assert out[0]["dimension"] == "solution"
    assert out[0]["source"] == "llm"


def test_parse_llm_audit_garbage_is_inconclusive():
    out = audit.parse_llm_audit("the model refused to answer")
    assert out and out[0]["code"] == "audit_inconclusive" and out[0]["severity"] == "warning"


def test_issue_source_backfill_preserves_corrupt_entries_to_fail_closed():
    out = audit.with_issue_sources([{"code": "no_window"}, "corrupt"])
    assert out[0]["source"] == "structural"
    assert out[1] == "corrupt"


# ── GET endpoint ───────────────────────────────────────────────────────────

class _AuditGetStub:
    """Serves listening_tests/content/exercises + an empty listening_audit."""
    def __init__(self, test, contents, exercises):
        self._data = {"listening_tests": [test], "listening_content": contents,
                      "listening_exercises": exercises, "listening_audit": []}
    def table(self, name): self._t = name; return self
    def select(self, *a, **k): return self
    def eq(self, *a, **k): return self
    def in_(self, *a, **k): return self
    def limit(self, *a, **k): return self
    def execute(self): return type("R", (), {"data": self._data.get(self._t, [])})()


def test_get_audit_endpoint(monkeypatch):
    async def _ok(_a): return {"id": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    t, c, e = _rows("MCQ")
    t["id"] = "t-uuid"
    monkeypatch.setattr(listening_module, "supabase_admin", _AuditGetStub(t, c, e))
    out = _run(listening_module.admin_get_test_audit(test_id="t-uuid", authorization="x"))
    assert out["question_count"] == 10
    assert out["test_type"] in {"full", "mini", "drill", "practice"}
    assert out["live"]["health"]["status"] == "passed"
    assert out["saved"] is None
    section = out["sections"][0]
    assert section["content_updated_at"] == "2026-08-14T08:00:00+00:00"
    assert section["questions"][0]["exercise_updated_at"] == "2026-08-14T08:00:00+00:00"
    assert "options" in section["questions"][0]
    assert "trap_mechanisms" in section["questions"][0]


def test_get_audit_backfills_saved_issue_provenance(monkeypatch):
    async def _ok(_a): return {"id": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    t, c, e = _rows("MCQ")
    stub = _AuditGetStub(t, c, e)
    stub._data["listening_audit"] = [{
        "test_id": "t-uuid",
        "issues": [
            {"code": "no_window", "severity": "error", "resolved": False},
            {"code": "answer_in_script", "severity": "error", "resolved": False},
        ],
    }]
    monkeypatch.setattr(listening_module, "supabase_admin", stub)
    out = _run(listening_module.admin_get_test_audit(test_id="t-uuid", authorization="x"))
    assert [issue["source"] for issue in out["saved"]["issues"]] == ["structural", "llm"]


def test_get_audit_requires_admin(monkeypatch):
    async def _deny(_a): raise HTTPException(403, "no")
    monkeypatch.setattr(listening_module, "require_admin", _deny)
    with pytest.raises(HTTPException) as ex:
        _run(listening_module.admin_get_test_audit(test_id="x", authorization=None))
    assert ex.value.status_code == 403


@pytest.mark.parametrize("marker", ["variant", "exercise_type"])
@pytest.mark.parametrize("with_saved", [False, True])
def test_get_programme_form_has_unknown_health_instead_of_standard_defects(monkeypatch, marker, with_saved):
    async def _ok(_a): return {"id": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    t, c, e = _rows("MCQ")
    if marker == "variant":
        e[0]["payload"] = {"variant": "programme_form_v1", "questions": [{"q_num": 1}],
                           "self_review": {"1": {"reference_answers": ["example"]}}, "audio_windows": {}}
    else:
        e[0]["exercise_type"] = "programme_form"
    stub = _AuditGetStub(t, c, e)
    saved = {"test_id": "t-uuid", "status": "has_issues", "issues": [],
             "health": {"error_count": 1, "warning_count": 0, "status": "has_issues"},
             "audited_at": "2026-08-14T02:00:00Z"}
    if with_saved:
        stub._data["listening_audit"] = [saved]
    monkeypatch.setattr(listening_module, "supabase_admin", stub)
    monkeypatch.setattr(audit, "run_structural", lambda _h: pytest.fail("standard audit must not run"))
    with pytest.raises(HTTPException) as err:
        _run(listening_module.admin_get_test_audit(test_id="t-uuid", authorization="x"))
    assert err.value.status_code == 409
    assert err.value.detail["code"] == "unsupported_audit_contract"
    assert err.value.detail["uuid"] == "t-uuid"
    assert err.value.detail["test_id"] == t["test_id"]
    assert "Health chưa được xác minh" in err.value.detail["message"]
    assert err.value.detail["saved"] == (saved if with_saved else None)


# ── per-question in-place edit (PATCH exercises/{id}/questions/{q}) ─────────

class _EditStub:
    """Serves exercise/content/test for the edit ctx + captures the payload
    written back on update."""
    def __init__(self, ex, content, test):
        self._rows = {"listening_exercises": [ex], "listening_content": [content],
                      "listening_tests": [test]}
        self.updated_payload = None
        self.last_update = None
    def table(self, name): self._t = name; return self
    def select(self, *a, **k): return self
    def eq(self, *a, **k): return self
    def limit(self, *a, **k): return self
    def update(self, patch):
        self.last_update = patch
        self.updated_payload = patch.get("payload")
        return self
    def execute(self): return type("R", (), {"data": self._rows.get(self._t, [])})()


class _EditNoWriteStub(_EditStub):
    def execute(self):
        if self._t == "listening_exercises" and self.last_update is not None:
            return type("R", (), {"data": []})()
        return super().execute()


def _edit_ctx(code="MCQ"):
    t, c, e = _rows(code)
    ex = e[0]
    ex["content_id"] = c[0]["id"]
    return ex, c[0], t


def _patch(monkeypatch, exercise_id, q_num, body, stub):
    from routers.listening import QuestionEditRequest
    async def _ok(_a): return {"id": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    monkeypatch.setattr(listening_module, "supabase_admin", stub)
    return _run(listening_module.admin_edit_exercise_question(
        exercise_id=exercise_id, q_num=q_num,
        body=QuestionEditRequest(**body), authorization="x"))


def test_edit_answer_and_solution(monkeypatch):
    ex, c, t = _edit_ctx()
    stub = _EditStub(ex, c, t)
    out = _patch(monkeypatch, ex["id"], 1,
                 {"answer": "C", "solution": "vì trong script nói C", "alternatives": ["c"]}, stub)
    assert "answer" in out["changed"] and "solution" in out["changed"]
    # payload written back with the new answer + notes + solutions.why_correct
    ans1 = next(a for a in stub.updated_payload["answers"] if int(str(a["q_num"])) == 1)
    assert ans1["answer"] == "C" and ans1["notes"] == "vì trong script nói C"
    assert stub.updated_payload["solutions"]["1"]["why_correct"] == "vì trong script nói C"
    assert stub.updated_payload["solutions"]["1"]["answer"] == "C"
    assert out["updated_at"] == stub.last_update["updated_at"]


def _keep_change_edit_ctx():
    ex, content, test = _edit_ctx()
    ex["payload"].update({
        "variant": "keep_change", "template_kind": "keep_change",
        "questions": [
            {"q_num": 1, "prompt": "Cedar Avenue.", "printed_value": "Cedar Avenue."},
            {"q_num": 2, "prompt": "Northfield ZX4 8QP", "printed_value": "Northfield ZX4 8QP"},
        ],
        "answers": [
            {"q_num": 1, "answer": "KEEP", "alternatives": [], "keep_change_action": "KEEP"},
            {"q_num": 2, "answer": "Westfield ZX4 9QP", "alternatives": ["9QP"],
             "keep_change_action": "CHANGE"},
        ],
    })
    return ex, content, test


@pytest.mark.parametrize("q_num, patch, expected_action, expected_answer, alternatives, accepted, rejected", [
    (2, {"answer": "KEEP"}, "KEEP", "KEEP", [], "KEEP", "CHANGE: Westfield ZX4 9QP"),
    (2, {"prompt": "Northfield ZX4 8QP", "answer": "KEEP", "alternatives": [], "solution": "Correct as printed"},
     "KEEP", "KEEP", [], "KEEP", "CHANGE: Westfield ZX4 9QP"),
    (2, {"answer": " keep "}, "KEEP", " keep ", [], "KEEP", "CHANGE: Westfield ZX4 9QP"),
    (1, {"answer": "Birch Avenue", "alternatives": ["Birch Ave"]},
     "CHANGE", "Birch Avenue", ["Birch Ave"], "CHANGE: Birch Ave", "KEEP"),
])
def test_edit_keep_change_switches_action_and_grades_reloaded_key(
    monkeypatch, q_num, patch, expected_action, expected_answer, alternatives, accepted, rejected,
):
    from services import listening_test_grader as grader
    ex, c, t = _keep_change_edit_ctx()
    original = copy.deepcopy(ex["payload"])
    stub = _EditStub(ex, c, t)
    out = _patch(monkeypatch, ex["id"], q_num, patch, stub)
    persisted = stub.updated_payload
    answer = next(a for a in persisted["answers"] if a["q_num"] == q_num)
    assert (answer["keep_change_action"], answer["answer"], answer["alternatives"]) == (
        expected_action, expected_answer, alternatives)
    assert "keep_change_action" in out["changed"]
    assert out["question"]["answer"] == expected_answer
    assert ex["payload"] == original
    other_idx = 0 if q_num == 2 else 1
    assert persisted["questions"][other_idx] == original["questions"][other_idx]
    assert persisted["answers"][other_idx] == original["answers"][other_idx]
    key = [a for a in grader.collect_answer_key([{**ex, "payload": persisted}]) if a["q_num"] == q_num]
    assert grader.grade_attempt([{"q_num": q_num, "user_answer": accepted}], key)["score"] == 1
    assert grader.grade_attempt([{"q_num": q_num, "user_answer": rejected}], key)["score"] == 0
    reloaded = _EditStub({**ex, "payload": persisted}, c, t)
    _patch(monkeypatch, ex["id"], q_num, {"prompt": persisted["questions"][q_num - 1]["prompt"]}, reloaded)
    assert reloaded.updated_payload["answers"] == persisted["answers"]


def test_edit_keep_change_prompt_updates_printed_key_used_by_grader(monkeypatch):
    from services import listening_test_grader as grader
    ex, c, t = _keep_change_edit_ctx()
    stub = _EditStub(ex, c, t)
    out = _patch(monkeypatch, ex["id"], 2, {
        "prompt": "Southfield ZX4 8QP", "alternatives": ["Northfield ZX4 8QP"],
    }, stub)
    question = stub.updated_payload["questions"][1]
    assert question["prompt"] == question["printed_value"] == "Southfield ZX4 8QP"
    assert "printed_value" in out["changed"]
    key = [a for a in grader.collect_answer_key([{**ex, "payload": stub.updated_payload}]) if a["q_num"] == 2]
    # The old printed text is now a valid correction variant; the new printed text is not.
    assert key[0]["printed_value"] == "Southfield ZX4 8QP"
    assert grader.grade_attempt([{"q_num": 2, "user_answer": "CHANGE: Northfield ZX4 8QP"}], key)["score"] == 1
    assert grader.grade_attempt([{"q_num": 2, "user_answer": "CHANGE: Southfield ZX4 8QP"}], key)["score"] == 0


@pytest.mark.parametrize("q_num, patch", [
    (1, {"answer": ""}),
    (1, {"answer": "CHANGE"}),
    (1, {"answer": "CHANGE: "}),
    (1, {"answer": "KEEP: Cedar Avenue"}),
    (1, {"answer": "KEEP", "alternatives": ["Birch Avenue"]}),
    (2, {"alternatives": ["KEEP"]}),
    (2, {"alternatives": ["CHANGE: 9QP"]}),
    (2, {"alternatives": [" "]}),
    (2, {"answer": " northfield zx4 8qp. "}),
    (2, {"alternatives": ["Northfield ZX4 8QP"]}),
    (2, {"prompt": " westfield ZX4 9qp. "}),
    (2, {"prompt": ""}),
])
def test_edit_keep_change_rejects_contradictory_keys_without_write(monkeypatch, q_num, patch):
    ex, c, t = _keep_change_edit_ctx()
    original = copy.deepcopy(ex["payload"])
    stub = _EditStub(ex, c, t)
    with pytest.raises(HTTPException) as err:
        _patch(monkeypatch, ex["id"], q_num, patch, stub)
    assert err.value.status_code == 422
    assert stub.last_update is None
    assert ex["payload"] == original



@pytest.mark.parametrize("patch", [{"prompt": "Repaired printed value"}, {"alternatives": ["Westfield"]}])
def test_edit_keep_change_validates_and_repairs_entire_key(monkeypatch, patch):
    ex, c, t = _keep_change_edit_ctx()
    ex["payload"]["answers"][1]["keep_change_action"] = "KEEP"
    stub = _EditStub(ex, c, t)
    _patch(monkeypatch, ex["id"], 2, patch, stub)
    assert stub.updated_payload["answers"][1]["keep_change_action"] == "CHANGE"
    assert stub.updated_payload["questions"][1]["printed_value"] == stub.updated_payload["questions"][1]["prompt"]


def test_edit_keep_change_prompt_requires_answer_entry(monkeypatch):
    ex, c, t = _keep_change_edit_ctx()
    ex["payload"]["answers"] = []
    stub = _EditStub(ex, c, t)
    with pytest.raises(HTTPException) as err:
        _patch(monkeypatch, ex["id"], 1, {"prompt": "Birch Avenue"}, stub)
    assert err.value.status_code == 422
    assert stub.last_update is None


def test_standard_question_editor_cannot_rewrite_programme_response_contract(monkeypatch):
    ex, c, t = _edit_ctx()
    ex["payload"] = {"variant": "programme_form_v1", "questions": [{"q_num": 1}],
                     "self_review": {"1": {"reference_answers": ["example"]}}, "audio_windows": {}}
    original = copy.deepcopy(ex["payload"])
    stub = _EditStub(ex, c, t)
    with pytest.raises(HTTPException) as err:
        _patch(monkeypatch, ex["id"], 1, {"prompt": "rewrite", "answer": "A"}, stub)
    assert err.value.status_code == 409
    assert stub.last_update is None
    assert ex["payload"] == original


def test_edit_rejects_stale_version_token(monkeypatch):
    ex, c, t = _edit_ctx()
    stub = _EditStub(ex, c, t)
    with pytest.raises(HTTPException) as err:
        _patch(monkeypatch, ex["id"], 1, {
            "answer": "Z",
            "expected_updated_at": "2026-08-13T08:00:00+00:00",
        }, stub)
    assert err.value.status_code == 409
    assert stub.updated_payload is None


def test_edit_accepts_matching_version_token(monkeypatch):
    ex, c, t = _edit_ctx()
    stub = _EditStub(ex, c, t)
    out = _patch(monkeypatch, ex["id"], 1, {
        "answer": "C",
        "expected_updated_at": ex["updated_at"],
    }, stub)
    assert out["question"]["exercise_updated_at"] == out["updated_at"]


def test_edit_matching_token_but_unconfirmed_write_is_conflict(monkeypatch):
    ex, c, t = _edit_ctx()
    stub = _EditNoWriteStub(ex, c, t)
    with pytest.raises(HTTPException) as err:
        _patch(monkeypatch, ex["id"], 1, {
            "answer": "C", "expected_updated_at": ex["updated_at"],
        }, stub)
    assert err.value.status_code == 409


def test_edit_audio_window(monkeypatch):
    ex, c, t = _edit_ctx()
    stub = _EditStub(ex, c, t)
    out = _patch(monkeypatch, ex["id"], 2, {"audio_window": {"start": 10, "end": 25}}, stub)
    assert "audio_window" in out["changed"]
    assert stub.updated_payload["audio_windows"]["2"] == {"start": 10.0, "end": 25.0, "section": "S3"}
    assert out["ok"] is True


def test_edit_missing_audio_window_infers_content_section(monkeypatch):
    ex, c, t = _edit_ctx()
    c["section_num"] = 3
    ex["payload"]["audio_windows"].pop("2", None)
    stub = _EditStub(ex, c, t)
    _patch(monkeypatch, ex["id"], 2, {"audio_window": {"start": 10, "end": 25}}, stub)
    assert stub.updated_payload["audio_windows"]["2"] == {"start": 10.0, "end": 25.0, "section": "S3"}


def test_edit_clear_audio_window_is_persisted(monkeypatch):
    ex, c, t = _edit_ctx()
    stub = _EditStub(ex, c, t)
    assert "2" in ex["payload"]["audio_windows"]
    out = _patch(monkeypatch, ex["id"], 2, {"audio_window": None}, stub)
    assert "audio_window" in out["changed"]
    assert "2" not in stub.updated_payload["audio_windows"]
    assert out["question"]["audio_window"] is None


def test_edit_bad_window_rejected(monkeypatch):
    ex, c, t = _edit_ctx()
    stub = _EditStub(ex, c, t)
    with pytest.raises(HTTPException) as e:
        _patch(monkeypatch, ex["id"], 2, {"audio_window": {"start": 30, "end": 20}}, stub)
    assert e.value.status_code == 422


def test_edit_unknown_qnum_404(monkeypatch):
    ex, c, t = _edit_ctx()
    stub = _EditStub(ex, c, t)
    with pytest.raises(HTTPException) as e:
        _patch(monkeypatch, ex["id"], 999, {"answer": "X"}, stub)
    assert e.value.status_code == 404


def test_edit_recheck_clears_issue(monkeypatch):
    # break Q1's window in the stored payload, then fix it via PATCH → issue clears
    ex, c, t = _edit_ctx()
    ex["payload"]["audio_windows"]["1"] = {"start": 50, "end": 40, "section": "S3"}
    stub = _EditStub(ex, c, t)
    out = _patch(monkeypatch, ex["id"], 1, {"audio_window": {"start": 40, "end": 55}}, stub)
    assert out["ok"] is True
    assert not [i for i in out["issues"] if i["severity"] == "error"]


def test_edit_nothing_to_change_422(monkeypatch):
    ex, c, t = _edit_ctx()
    stub = _EditStub(ex, c, t)
    with pytest.raises(HTTPException) as e:
        _patch(monkeypatch, ex["id"], 1, {}, stub)
    assert e.value.status_code == 422


# ── POST audit/run + PATCH triage ───────────────────────────────────────────

class _AuditRunStub:
    def __init__(self, test, contents, exercises, existing_audit=None):
        self._data = {"listening_tests": [test], "listening_content": contents,
                      "listening_exercises": exercises,
                      "listening_audit": [existing_audit] if existing_audit else []}
        self.inserted = None
        self.updated = None
    def table(self, name): self._t = name; return self
    def select(self, *a, **k): return self
    def eq(self, *a, **k): return self
    def in_(self, *a, **k): return self
    def limit(self, *a, **k): return self
    def insert(self, row): self.inserted = row; return self
    def update(self, patch): self.updated = patch; return self
    def execute(self):
        data = self._data.get(self._t, [])
        if self._t == "listening_audit" and self.inserted is not None:
            data = [self.inserted]
        elif self._t == "listening_audit" and self.updated is not None and data:
            data = [{**data[0], **self.updated}]
        return type("R", (), {"data": data})()


class _FakeProvider:
    def __init__(self, raw=None, exc=None): self._raw = raw; self._exc = exc
    async def invoke(self, system, user, **kw):
        if self._exc: raise self._exc
        return self._raw


def test_programme_full_audit_never_calls_provider_or_rewrites_saved_audit(monkeypatch):
    async def _ok(_a): return {"id": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    t, c, e = _rows("MCQ")
    e[0]["exercise_type"] = "programme_form"
    saved = {"test_id": "t-uuid", "status": "passed", "issues": [], "health": {"status": "passed"}}
    stub = _AuditRunStub(t, c, e, existing_audit=copy.deepcopy(saved))
    monkeypatch.setattr(listening_module, "supabase_admin", stub)
    monkeypatch.setattr(listening_module, "_audit_provider", lambda: pytest.fail("paid provider must not be built"))
    with pytest.raises(HTTPException) as err:
        _run(listening_module.admin_run_test_audit(test_id="t-uuid", authorization="x"))
    assert err.value.status_code == 409
    assert stub.inserted is None and stub.updated is None
    assert stub._data["listening_audit"] == [saved]


def test_audit_run_persists_with_llm(monkeypatch):
    async def _ok(_a): return {"id": "admin-1"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    t, c, e = _rows("MCQ"); t["id"] = "t-uuid"
    stub = _AuditRunStub(t, c, e)
    monkeypatch.setattr(listening_module, "supabase_admin", stub)
    monkeypatch.setattr(listening_module, "_audit_provider",
                        lambda: _FakeProvider(raw='[{"q_num":4,"code":"answer_in_script","severity":"error","message":"đáp án không thấy trong script"}]'))
    out = _run(listening_module.admin_run_test_audit(
        test_id="t-uuid",
        body=listening_module.AuditRunRequest(request_id="run_test_001"),
        authorization="x",
    ))
    # structural clean + 1 LLM error → has_issues, persisted via INSERT
    assert out["status"] == "has_issues"
    assert any(i["code"] == "answer_in_script" and i["q_num"] == 4 for i in out["issues"])
    assert stub.inserted is not None and stub.inserted["test_id"] == "t-uuid"
    assert stub.inserted["health"]["llm_model"]
    assert stub.inserted["audited_at"] == out["audited_at"]
    assert out["audited_at"].endswith("+00:00")
    assert stub.inserted["updated_at"] == out["audited_at"]
    assert stub.inserted["health"]["request_id"] == out["request_id"] == "run_test_001"
    assert all(issue["source"] in {"structural", "llm"} for issue in out["issues"])


def test_audit_run_llm_skipped_when_no_provider(monkeypatch):
    async def _ok(_a): return {"id": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    t, c, e = _rows("MCQ"); t["id"] = "t-uuid"
    stub = _AuditRunStub(t, c, e)
    monkeypatch.setattr(listening_module, "supabase_admin", stub)
    monkeypatch.setattr(listening_module, "_audit_provider", lambda: None)
    out = _run(listening_module.admin_run_test_audit(test_id="t-uuid", authorization="x"))
    assert any(i["code"] == "llm_skipped" for i in out["issues"])
    # structural clean + only a warning → passed
    assert out["status"] == "passed"


def test_audit_run_llm_error_is_inconclusive(monkeypatch):
    async def _ok(_a): return {"id": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    t, c, e = _rows("MCQ"); t["id"] = "t-uuid"
    stub = _AuditRunStub(t, c, e)
    monkeypatch.setattr(listening_module, "supabase_admin", stub)
    monkeypatch.setattr(listening_module, "_audit_provider",
                        lambda: _FakeProvider(exc=RuntimeError("boom")))
    out = _run(listening_module.admin_run_test_audit(test_id="t-uuid", authorization="x"))
    assert any(i["code"] == "audit_inconclusive" for i in out["issues"])


def test_audit_triage_updates_status_and_resolves(monkeypatch):
    from routers.listening import AuditTriageRequest
    async def _ok(_a): return {"id": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    existing = {"test_id": "t-uuid", "status": "has_issues", "updated_at": "2026-08-14T02:00:00+00:00",
                "issues": [{"q_num": 1, "code": "x", "severity": "error", "resolved": False},
                           {"q_num": 2, "code": "y", "severity": "error", "resolved": False}]}
    t, c, e = _rows("MCQ"); t["id"] = "t-uuid"
    stub = _AuditRunStub(t, c, e, existing_audit=existing)
    monkeypatch.setattr(listening_module, "supabase_admin", stub)
    out = _run(listening_module.admin_triage_test_audit(
        test_id="t-uuid", body=AuditTriageRequest(status="fixed", notes="đã sửa", resolved_indexes=[0, 1], expected_updated_at=existing["updated_at"]),
        authorization="x"))
    assert stub.updated["status"] == "fixed"
    assert stub.updated["issues"][0]["resolved"] is True
    assert stub.updated["issues"][1]["resolved"] is True
    assert out["updated_at"]


@pytest.mark.parametrize("indexes", [[9], [-1], [0, 0]])
def test_audit_triage_rejects_invalid_or_duplicate_indexes(monkeypatch, indexes):
    from routers.listening import AuditTriageRequest
    async def _ok(_a): return {"id": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    existing = {"test_id": "t-uuid", "status": "has_issues", "updated_at": "2026-08-14T02:00:00+00:00",
                "issues": [{"code": "x", "severity": "error", "resolved": False}]}
    t, c, e = _rows("MCQ")
    stub = _AuditRunStub(t, c, e, existing_audit=existing)
    monkeypatch.setattr(listening_module, "supabase_admin", stub)
    with pytest.raises(HTTPException) as err:
        _run(listening_module.admin_triage_test_audit(
            test_id="t-uuid", body=AuditTriageRequest(resolved_indexes=indexes, expected_updated_at=existing["updated_at"]),
            authorization="x"))
    assert err.value.status_code == 422


@pytest.mark.parametrize("status", ["passed", "fixed"])
def test_audit_triage_blocks_clean_status_with_unresolved_error(monkeypatch, status):
    from routers.listening import AuditTriageRequest
    async def _ok(_a): return {"id": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    existing = {"test_id": "t-uuid", "status": "has_issues", "updated_at": "2026-08-14T02:00:00+00:00",
                "issues": [{"code": "x", "severity": "error", "resolved": False}]}
    t, c, e = _rows("MCQ")
    stub = _AuditRunStub(t, c, e, existing_audit=existing)
    monkeypatch.setattr(listening_module, "supabase_admin", stub)
    with pytest.raises(HTTPException) as err:
        _run(listening_module.admin_triage_test_audit(
            test_id="t-uuid", body=AuditTriageRequest(status=status, expected_updated_at=existing["updated_at"]), authorization="x"))
    assert err.value.status_code == 422


def test_audit_triage_404_when_no_audit(monkeypatch):
    from routers.listening import AuditTriageRequest
    async def _ok(_a): return {"id": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    t, c, e = _rows("MCQ"); t["id"] = "t-uuid"
    stub = _AuditRunStub(t, c, e, existing_audit=None)
    monkeypatch.setattr(listening_module, "supabase_admin", stub)
    with pytest.raises(HTTPException) as ex:
        _run(listening_module.admin_triage_test_audit(
            test_id="t-uuid", body=AuditTriageRequest(status="fixed", expected_updated_at="2026-08-14T02:00:00+00:00"), authorization="x"))
    assert ex.value.status_code == 404


def test_audit_triage_rejects_stale_version(monkeypatch):
    from routers.listening import AuditTriageRequest
    async def _ok(_a): return {"id": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    existing = {"test_id": "t-uuid", "status": "has_issues",
                "updated_at": "2026-08-14T02:00:00+00:00", "issues": []}
    t, c, e = _rows("MCQ")
    stub = _AuditRunStub(t, c, e, existing_audit=existing)
    monkeypatch.setattr(listening_module, "supabase_admin", stub)
    with pytest.raises(HTTPException) as err:
        _run(listening_module.admin_triage_test_audit(
            test_id="t-uuid",
            body=AuditTriageRequest(status="pending", expected_updated_at="2026-08-14T01:00:00+00:00"),
            authorization="x",
        ))
    assert err.value.status_code == 409
    assert stub.updated is None


# ── het-block no_options + options editing ──────────────────────────────────

def test_mcq_hetblock_shortanswer_not_flagged():
    """An mcq exercise item with a WORD answer + no options is a valid
    short-answer (het-block) — must NOT flag no_options."""
    t, c, e = _rows("MCQ")
    q = e[0]["payload"]["questions"][0]
    q.pop("options", None)
    e[0]["payload"]["answers"][0]["answer"] = "Hadley"   # word, not a letter
    h = audit.hydrate_test(t, c, e)
    assert "no_options" not in {i["code"] for i in audit.structural_checks(h)}


def test_mcq_letter_answer_missing_options_still_flagged():
    t, c, e = _rows("MCQ")
    q = e[0]["payload"]["questions"][0]
    q.pop("options", None)
    e[0]["payload"]["answers"][0]["answer"] = "B"        # letter → real MCQ
    h = audit.hydrate_test(t, c, e)
    assert "no_options" in {i["code"] for i in audit.structural_checks(h)}


def test_edit_clear_options(monkeypatch):
    ex, c, t = _edit_ctx()   # MCQ drill, q1 has options
    stub = _EditStub(ex, c, t)
    out = _patch(monkeypatch, ex["id"], 1, {"options": []}, stub)
    assert "options" in out["changed"]
    q1 = next(q for q in stub.updated_payload["questions"] if int(str(q["q_num"])) == 1)
    assert "options" not in q1   # cleared → het-block short-answer


def test_edit_set_options(monkeypatch):
    ex, c, t = _edit_ctx()
    stub = _EditStub(ex, c, t)
    opts = [{"letter": "A", "text": "aa"}, {"letter": "B", "text": "bb"}, {"letter": "C", "text": "cc"}]
    out = _patch(monkeypatch, ex["id"], 1, {"options": opts}, stub)
    q1 = next(q for q in stub.updated_payload["questions"] if int(str(q["q_num"])) == 1)
    assert q1["options"] == opts


def test_matching_editor_reads_and_persists_shared_option_bank(monkeypatch):
    ex, c, t = _edit_ctx("MATCH")
    hydrated = audit.hydrate_test(t, [c], [ex])
    canonical_bank = ex["payload"]["metadata"]["match_options"]
    assert hydrated["all_questions"][0]["options"] == canonical_bank

    stub = _EditStub(ex, c, t)
    # Q1-Q5 in MATCH carry answers C, F, A, E, B; trimming unused distractor G keeps all 5 selectable.
    replacement = [{"letter": ch, "text": f"Room {ch}"} for ch in "ABCDEF"]
    out = _patch(monkeypatch, ex["id"], hydrated["all_questions"][0]["q_num"], {"options": replacement}, stub)
    assert stub.updated_payload["metadata"]["match_options"] == replacement
    assert stub.updated_payload["metadata"]["letter_options"] == list("ABCDEF")
    assert out["question"]["options"] == replacement


# ── plan_label map answer leak (MOCKREPAIR-0016 L012-03) ────────────────────

# Same layout as the ILR-LIS-012 Q16–20 plan: every tested room printed next to
# its letter, so the map hands the learner all five answers.
_LEAKY_PLAN_SVG = (
    "<svg viewBox='0 0 600 400' xmlns='http://www.w3.org/2000/svg'>"
    "<text x='278' y='200'>inner doors</text>"
    "<text x='110' y='120' font-weight='bold'>C</text><text x='102' y='140'>IT suite</text>"
    "<text x='285' y='120' font-weight='bold'>F</text><text x='262' y='140'>Welcome desk</text>"
    "<text x='450' y='120' font-weight='bold'>D</text><text x='420' y='140'>Cafe space</text>"
    "<text x='115' y='240' font-weight='bold'>A</text><text x='100' y='260'>Activity hall</text>"
    "<text x='275' y='240' font-weight='bold'>B</text><text x='260' y='260'>Craft studio</text>"
    "<text x='400' y='240' font-weight='bold'>G</text><text x='385' y='260'>Storeroom</text>"
    "<text x='285' y='340' font-weight='bold'>E</text><text x='245' y='345'>Garden room</text>"
    "<text x='250' y='395'>ENTRANCE</text></svg>"
)
# The corrected plan: letters A–H plus the labels the task gives away on purpose.
_CLEAN_PLAN_SVG = (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 440">'
    + "".join(f'<text x="{40 * i}" y="20">{ch}</text>' for i, ch in enumerate("EABGCDFH"))
    + '<text x="470" y="229">Welcome desk</text><text x="200" y="128">Storeroom</text>'
    '<text x="378" y="221">inner doors</text><text x="552" y="245">Entrance</text>'
    '<text x="35" y="28">N</text></svg>'
)
_PLAN_PROMPTS = {16: "IT suite", 17: "Cafe space", 18: "Activity hall",
                 19: "Craft studio", 20: "Garden room"}


def _plan_payload(**over):
    payload = {
        "template_kind": "plan_label",
        "instruction": "Label the plan below. Write the correct letter, A-H, next to questions 16-20.",
        "metadata": {"letter_options": list("ABCDEFGH")},
        "map_svg": _LEAKY_PLAN_SVG,
        "questions": [{"q_num": n, "prompt": p} for n, p in _PLAN_PROMPTS.items()],
        "answers": [{"q_num": n, "answer": a} for n, a in zip(_PLAN_PROMPTS, "CDABE")],
        "audio_windows": {str(n): {"start": n, "end": n + 5} for n in _PLAN_PROMPTS},
    }
    payload.update(over)
    return payload


def _plan_hydrate(payload):
    test = {"id": "t-uuid", "test_id": "ILR-LIS-PLAN", "metadata": {},
            "full_audio_storage_path": "x.mp3", "full_audio_duration_seconds": 400}
    content = {"id": "c-uuid", "section_num": 2, "transcript": "script"}
    ex = {"id": "ex-plan", "content_id": "c-uuid", "order_num": 1, "payload": payload}
    return audit.hydrate_test(test, [content], [ex])


def _map_issues(issues):
    return [i for i in issues if i["code"] in ("map_leaks_answer", "map_raster_unchecked")]


def test_map_svg_printing_tested_location_flags_that_question():
    issues = _map_issues(audit.structural_checks(_plan_hydrate(_plan_payload())))
    by_q = {i["q_num"]: i for i in issues}
    assert sorted(by_q) == [16, 17, 18, 19, 20]
    q16 = by_q[16]
    assert (q16["code"], q16["severity"], q16["dimension"], q16["source"]) == (
        "map_leaks_answer", "error", "question", "structural")
    assert '"IT suite"' in q16["message"]


def test_map_svg_with_only_letters_and_given_labels_is_clean():
    payload = _plan_payload(map_svg=_CLEAN_PLAN_SVG)
    assert audit.plan_label_map_findings(payload) == []
    assert _map_issues(audit.structural_checks(_plan_hydrate(payload))) == []


def test_raster_only_map_is_an_unchecked_warning_not_an_error():
    payload = _plan_payload(map_svg=None, map_image_storage_path="tests/x/maps/plan.png")
    issues = _map_issues(audit.structural_checks(_plan_hydrate(payload)))
    assert [(i["code"], i["severity"], i["q_num"]) for i in issues] == [
        ("map_raster_unchecked", "warning", 16)]
    assert "16–20" in issues[0]["message"]
    # A signed URL injected by the student endpoint counts as raster too.
    assert [f["code"] for f in audit.plan_label_map_findings(
        _plan_payload(map_svg=None, map_image_url="https://x/map.png"))] == ["map_raster_unchecked"]


def test_map_leak_normalises_case_punctuation_accents_and_tspans():
    svg = ("<svg><text>A</text><text>Water-lily <tspan x='1' dy='12'>HOUSE</tspan></text>"
           "<text>Caf&#233;</text><text>spa</text></svg>")
    payload = _plan_payload(map_svg=svg, questions=[
        {"q_num": 1, "prompt": "Water Lily House"},
        {"q_num": 2, "prompt": "Café space"},          # split over two <text> lines
        {"q_num": 3, "prompt": "3. Spa"},              # q-number prefix ignored
        {"q_num": 4, "prompt": "A"},                   # a lone marker letter is not a leak
        {"q_num": 5, "prompt": "Cactus House"},
        {"q_num": 6, "prompt": "Lily"},                # whole words inside a longer label still leak
    ])
    found = {f["q_num"]: f["leaked"] for f in audit.plan_label_map_findings(payload)}
    assert found == {1: "Water Lily House", 3: "Spa", 6: "Lily"}


def test_map_leak_matches_whole_words_only():
    payload = _plan_payload(map_svg="<svg><text>Greenhouse</text><text>Hall B</text></svg>",
                            questions=[{"q_num": 1, "prompt": "house"},
                                       {"q_num": 2, "prompt": "Hall"}])
    assert [f["q_num"] for f in audit.plan_label_map_findings(payload)] == [2]


def test_map_check_ignores_non_plan_label_and_missing_visual():
    assert audit.plan_label_map_findings({"template_kind": "matching",
                                          "map_svg": _LEAKY_PLAN_SVG}) == []
    # No visual at all is no_map_image's job, not a map-leak finding.
    issues = audit.structural_checks(_plan_hydrate(_plan_payload(map_svg=None)))
    assert _map_issues(issues) == []
    assert {i["code"] for i in issues if i["q_num"] == 16} >= {"no_map_image"}


def test_existing_map_drill_fixture_has_no_map_findings():
    h, _ = _hydrate("MAP")
    assert _map_issues(audit.structural_checks(h)) == []


def test_map_issue_codes_backfill_as_structural():
    saved = [{"code": "map_leaks_answer"}, {"code": "map_raster_unchecked"}, {"code": "answer_not_in_options"}]
    assert {i["source"] for i in audit.with_issue_sources(saved)} == {"structural"}


# ── LISTENING-ANSWER-IN-OPTIONS-1 (D-243) ───────────────────────────────────

def test_structural_checks_flags_answer_not_in_options_and_skips_gapfill_or_hetblock():
    # MCQ answer/alternative outside A/B/C -> answer_not_in_options error.
    t, c, e = _rows("MCQ")
    e[0]["payload"]["answers"][0]["answer"] = "F"
    e[0]["payload"]["answers"][1]["alternatives"] = ["Z"]
    issues = [i for i in audit.structural_checks(audit.hydrate_test(t, c, e))
              if i["code"] == "answer_not_in_options"]
    assert [(i["q_num"], i["severity"], i["dimension"], i["source"]) for i in issues] == [
        (1, "error", "question", "structural"),
        (2, "error", "question", "structural"),
    ]

    # Matching (A-G) with answer H, mcq_multi (A-E) with "B, Z", and plan_label (A-H) with "I".
    tm, cm, em = _rows("MATCH")
    em[0]["payload"]["answers"][0]["answer"] = "H"
    assert [i["q_num"] for i in audit.structural_checks(audit.hydrate_test(tm, cm, em))
            if i["code"] == "answer_not_in_options"] == [1]

    tmm, cmm, emm = _rows("MCQM")
    emm[0]["payload"]["answers"][0]["answer"] = "B, Z"
    assert [i["q_num"] for i in audit.structural_checks(audit.hydrate_test(tmm, cmm, emm))
            if i["code"] == "answer_not_in_options"] == [1]

    plan_bad = _plan_payload(map_svg=_CLEAN_PLAN_SVG)
    plan_bad["answers"][0]["answer"] = "I"
    assert [i["q_num"] for i in audit.structural_checks(_plan_hydrate(plan_bad))
            if i["code"] == "answer_not_in_options"] == [16]

    # Gap-fill (FORM) and het-block short-answer carry no option letters -> 0 answer_not_in_options.
    hf, _ = _hydrate("FORM")
    assert not [i for i in audit.structural_checks(hf) if i["code"] == "answer_not_in_options"]


def test_patch_rejects_out_of_options_answer_alternatives_or_options_without_db_write(monkeypatch):
    # 1. MCQ answer / alternatives outside A/B/C -> 422 naming Q1, DB untouched.
    ex, c, t = _edit_ctx("MCQ")
    original = copy.deepcopy(ex["payload"])
    stub = _EditStub(ex, c, t)
    for bad_patch in (
        {"answer": "F"},
        {"answer": "CD"},
        {"answer": "   "},
        {"alternatives": ["Z"]},
        {"options": [{"letter": "A", "text": "only A"}, {"letter": "C", "text": "only C"}]},  # Q1 answer is B
    ):
        with pytest.raises(HTTPException) as err:
            _patch(monkeypatch, ex["id"], 1, bad_patch, stub)
        assert err.value.status_code == 422
        assert "1" in str(err.value.detail)
        assert stub.last_update is None
        assert ex["payload"] == original


def test_patch_shared_bank_validates_all_questions_in_block_and_lists_offending_qnums(monkeypatch):
    ex, c, t = _edit_ctx("MATCH")  # Q1..Q5 answers are C, F, A, E, B
    original = copy.deepcopy(ex["payload"])
    stub = _EditStub(ex, c, t)
    with pytest.raises(HTTPException) as err:
        _patch(
            monkeypatch,
            ex["id"],
            3,  # Q3 itself is "A" (valid in A/B), but Q1=C, Q2=F, Q4=E break!
            {"options": [{"letter": "A", "text": "First"}, {"letter": "B", "text": "Second"}]},
            stub,
        )
    assert err.value.status_code == 422
    assert "[1, 2, 4]" in str(err.value.detail)
    assert stub.last_update is None
    assert ex["payload"] == original


def test_patch_prompt_on_already_mismatched_question_still_succeeds_200(monkeypatch):
    ex, c, t = _edit_ctx("MCQ")
    ex["payload"]["answers"][0]["answer"] = "Z"  # pre-existing broken answer in DB
    stub = _EditStub(ex, c, t)
    out = _patch(monkeypatch, ex["id"], 1, {"prompt": "Updated prompt text?"}, stub)
    assert "prompt" in out["changed"]
    assert stub.updated_payload["questions"][0]["prompt"] == "Updated prompt text?"
    assert any(i["code"] == "answer_not_in_options" and i["q_num"] == 1 for i in out["issues"])
    assert out["ok"] is False


def _relabel(options):
    """Re-key an option list the way import_cambridge_canonical_qa.py persists it."""
    return [{"label": o["letter"], "text": o.get("text", "")} for o in options]


def test_structural_checks_flags_out_of_options_answer_on_label_keyed_cambridge_options():
    # Per-question MCQ options keyed by `label` (Cambridge importer shape).
    t, c, e = _rows("MCQ")
    for q in e[0]["payload"]["questions"]:
        if q.get("options"):
            q["options"] = _relabel(q["options"])
    clean = audit.structural_checks(audit.hydrate_test(t, c, copy.deepcopy(e)))
    assert not [i for i in clean if i["code"] == "answer_not_in_options"]
    e[0]["payload"]["answers"][0]["answer"] = "F"
    assert [i["q_num"] for i in audit.structural_checks(audit.hydrate_test(t, c, e))
            if i["code"] == "answer_not_in_options"] == [1]

    # Shared bank in metadata.match_options keyed by `label`.
    tm, cm, em = _rows("MATCH")
    meta = em[0]["payload"]["metadata"]
    meta["match_options"] = _relabel(meta["match_options"])
    meta.pop("letter_options", None)
    clean = audit.structural_checks(audit.hydrate_test(tm, cm, copy.deepcopy(em)))
    assert not [i for i in clean if i["code"] == "answer_not_in_options"]
    em[0]["payload"]["answers"][0]["answer"] = "H"
    assert [i["q_num"] for i in audit.structural_checks(audit.hydrate_test(tm, cm, em))
            if i["code"] == "answer_not_in_options"] == [1]


def test_structural_checks_accepts_parenthesized_multi_select_answer():
    t, c, e = _rows("MCQM")
    e[0]["payload"]["answers"][0]["answer"] = "(B, E)"
    assert not [i for i in audit.structural_checks(audit.hydrate_test(t, c, copy.deepcopy(e)))
                if i["code"] == "answer_not_in_options"]
    e[0]["payload"]["answers"][0]["answer"] = "(B, Z)"
    assert [i["q_num"] for i in audit.structural_checks(audit.hydrate_test(t, c, e))
            if i["code"] == "answer_not_in_options"] == [1]


def test_patch_accepts_parenthesized_multi_select_answer_and_rejects_bad_letter(monkeypatch):
    ex, c, t = _edit_ctx("MCQM")
    q_num = int(str(ex["payload"]["answers"][0]["q_num"]))
    stub = _EditStub(ex, c, t)
    out = _patch(monkeypatch, ex["id"], q_num, {"answer": "(B, E)"}, stub)
    assert "answer" in out["changed"]
    saved = next(a for a in stub.updated_payload["answers"] if int(str(a["q_num"])) == q_num)
    assert saved["answer"] == "(B, E)"

    ex, c, t = _edit_ctx("MCQM")
    original = copy.deepcopy(ex["payload"])
    stub = _EditStub(ex, c, t)
    with pytest.raises(HTTPException) as err:
        _patch(monkeypatch, ex["id"], q_num, {"answer": "(B, Z)"}, stub)
    assert err.value.status_code == 422
    assert stub.last_update is None
    assert ex["payload"] == original


# ── Mục 899 (D-1171): LIS-AUDIT-SAVE-OVERWRITES-WHY-1 ───────────────────────

def test_patch_answer_only_keeps_notes_and_why_correct_and_syncs_solution_answer(monkeypatch):
    ex, c, t = _edit_ctx("MCQ")
    ex["payload"]["answers"][0]["notes"] = "admin note"
    ex["payload"]["solutions"] = {"1": {"answer": "A", "why_correct": "learner sees this"}}
    stub = _EditStub(ex, c, t)

    out = _patch(monkeypatch, ex["id"], 1, {"answer": "B"}, stub)
    assert out["changed"] == ["answer"]
    saved_ans = stub.updated_payload["answers"][0]
    saved_sol = stub.updated_payload["solutions"]["1"]
    assert saved_ans["answer"] == "B"
    assert saved_ans["notes"] == "admin note"
    assert saved_sol["answer"] == "B"
    assert saved_sol["why_correct"] == "learner sees this"


def test_patch_answer_only_does_not_create_missing_solution_entry(monkeypatch):
    ex, c, t = _edit_ctx("MCQ")
    ex["payload"].pop("solutions", None)
    stub = _EditStub(ex, c, t)

    _patch(monkeypatch, ex["id"], 1, {"answer": "B"}, stub)
    assert "solutions" not in stub.updated_payload


def test_patch_solution_only_updates_notes_and_why_correct(monkeypatch):
    ex, c, t = _edit_ctx("MCQ")
    ex["payload"]["answers"][0]["notes"] = "old note"
    ex["payload"]["solutions"] = {"1": {"answer": "A", "why_correct": "old why"}}
    stub = _EditStub(ex, c, t)

    out = _patch(monkeypatch, ex["id"], 1, {"solution": "new explanation"}, stub)
    assert out["changed"] == ["solution"]
    assert stub.updated_payload["answers"][0]["notes"] == "new explanation"
    assert stub.updated_payload["solutions"]["1"]["why_correct"] == "new explanation"
    assert stub.updated_payload["solutions"]["1"]["answer"] == "A"


def test_patch_matching_answer_only_does_not_rewrite_shared_option_bank(monkeypatch):
    ex, c, t = _edit_ctx("MATCH")
    orig_bank = copy.deepcopy(ex["payload"]["metadata"]["match_options"])
    stub = _EditStub(ex, c, t)

    out = _patch(monkeypatch, ex["id"], 1, {"answer": "B"}, stub)
    assert "answer" in out["changed"]
    assert "options" not in out["changed"]
    assert stub.updated_payload["metadata"]["match_options"] == orig_bank


def test_get_audit_includes_why_correct_only_when_nonempty_and_different_from_notes(monkeypatch):
    t, c, e = _rows("MCQ")
    e[0]["payload"]["answers"][0]["notes"] = "note 1"
    e[0]["payload"]["solutions"] = {"1": {"answer": "A", "why_correct": "different why"}}
    # Q2: equal -> omitted
    e[0]["payload"]["answers"][1]["notes"] = "same text"
    e[0]["payload"]["solutions"]["2"] = {"answer": "B", "why_correct": "same text"}
    # Q3: blank -> omitted
    e[0]["payload"]["answers"][2]["notes"] = "note 3"
    e[0]["payload"]["solutions"]["3"] = {"answer": "C", "why_correct": "   "}

    async def _admin(_auth): return {"id": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _admin)
    monkeypatch.setattr(listening_module, "_fetch_test_audit_rows", lambda _tid: (t, c, e))
    monkeypatch.setattr(listening_module, "_load_audit_row", lambda _tid: None)

    out = _run(listening_module.admin_get_test_audit(t["id"], authorization="Bearer t"))
    qs = {q["q_num"]: q for q in out["sections"][0]["questions"]}
    assert qs[1]["why_correct"] == "different why"
    assert "why_correct" not in qs[2]
    assert "why_correct" not in qs[3]
