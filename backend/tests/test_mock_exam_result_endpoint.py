"""GET /api/mock-exams/sittings/{id}/result — TRF result endpoint (2026-07-12).

Pins the addition of listening_attempt_id/reading_attempt_id to the response,
which mock-result.html uses to link the student into the detailed chữa bài
for each skill once results are released."""
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from fastapi.testclient import TestClient


def _client() -> TestClient:
    from main import app
    return TestClient(app)


_USER = {"id": "00000000-0000-0000-0000-0000000000aa"}
_AUTH = {"Authorization": "Bearer faketoken"}
_SITTING_ID = "00000000-0000-0000-0000-0000000000bb"


_FULL_EXAM = {
    "listening_test_id": "lt-1", "reading_test_id": "rt-1",
    "writing_task1_prompt_id": "wp-1", "writing_task2_prompt_id": "wp-2",
    "speaking_topic_set": "topic-set-1",
}


@pytest.fixture(autouse=True)
def _exam_lookup(monkeypatch):
    """The result endpoint reads the exam to know which skills the sitting set;
    keep that off the database. Default: a full four-skill mock."""
    from routers import mock_exams
    monkeypatch.setattr(mock_exams.svc, "get_published_exam_by_id",
                        lambda _eid: dict(_FULL_EXAM))


def test_result_includes_attempt_ids_and_delivered_essays():
    sitting = {
        "id":                   _SITTING_ID,
        "user_id":              _USER["id"],
        "status":               "released",
        "listening_attempt_id": "l-attempt-1",
        "reading_attempt_id":   "r-attempt-1",
        "essay_task1_id":       "essay-1",
        "essay_task2_id":       "essay-2",
    }
    review = {
        "final_bands":         {"listening": 7.0, "reading": 7.0},
        "examiner_comment_vi": "Tốt",
        "per_skill_notes":     {},
        "released_at":         "2026-07-12T00:00:00Z",
    }
    with patch("routers.mock_exams.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.mock_exams.svc.get_sitting", return_value=sitting), \
         patch("routers.mock_exams.svc.lr_skill_states", return_value=[]), \
         patch("routers.mock_exams.review_wf.get_review_for_sitting", return_value=review), \
         patch("routers.mock_exams.essay_service.delivered_essay_ids",
               return_value={"essay-1", "essay-2"}):
        r = _client().get(
            "/api/mock-exams/sittings/" + _SITTING_ID + "/result", headers=_AUTH,
        )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["listening_attempt_id"] == "l-attempt-1"
    assert body["reading_attempt_id"] == "r-attempt-1"
    # both essays delivered → both linkable
    assert body["essay_task1_id"] == "essay-1"
    assert body["essay_task2_id"] == "essay-2"


def test_result_hides_undelivered_writing_essay():
    """Codex P2 (2026-07-12): release leaves a still-'graded' essay undelivered;
    that id must NOT be surfaced (writing-result.html only shows 'delivered', so
    it would be a dead-end link). Only the delivered essay comes back."""
    sitting = {
        "id":             _SITTING_ID,
        "user_id":        _USER["id"],
        "status":         "released",
        "essay_task1_id": "essay-1",   # delivered
        "essay_task2_id": "essay-2",   # still graded → not delivered
    }
    review = {"final_bands": {"writing": 6.0}}
    with patch("routers.mock_exams.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.mock_exams.svc.get_sitting", return_value=sitting), \
         patch("routers.mock_exams.svc.lr_skill_states", return_value=[]), \
         patch("routers.mock_exams.review_wf.get_review_for_sitting", return_value=review), \
         patch("routers.mock_exams.essay_service.delivered_essay_ids",
               return_value={"essay-1"}):
        r = _client().get(
            "/api/mock-exams/sittings/" + _SITTING_ID + "/result", headers=_AUTH,
        )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["essay_task1_id"] == "essay-1"
    assert body["essay_task2_id"] is None   # undelivered → hidden


def test_result_omits_attempt_ids_when_sitting_has_none():
    """A speaking-only or writing-only exam has no listening/reading attempt —
    the field must be None, not a KeyError or a stray placeholder."""
    sitting = {"id": _SITTING_ID, "user_id": _USER["id"], "status": "released"}
    review = {"final_bands": {"speaking": 7.0}}
    with patch("routers.mock_exams.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.mock_exams.svc.get_sitting", return_value=sitting), \
         patch("routers.mock_exams.svc.lr_skill_states", return_value=[]), \
         patch("routers.mock_exams.review_wf.get_review_for_sitting", return_value=review):
        r = _client().get(
            "/api/mock-exams/sittings/" + _SITTING_ID + "/result", headers=_AUTH,
        )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["listening_attempt_id"] is None
    assert body["reading_attempt_id"] is None
    assert body["essay_task1_id"] is None
    assert body["essay_task2_id"] is None


def test_result_hides_the_teachers_grading_time():
    """"Lưu & duyệt" stores grading time inside per_skill_notes. The learner page
    prints every note it gets, so it showed "writing_timing [object Object]"."""
    sitting = {"id": _SITTING_ID, "user_id": _USER["id"], "status": "released"}
    review = {"final_bands": {"writing": 6.5}, "per_skill_notes": {
        "reading": "Đọc kỹ câu hỏi hơn.", "speaking": {"fluency": 6},
        "writing_timing": {"task2": {"minutes": 4.2, "recorded_by": "admin-1"}},
        "added_later": "staff only",
    }}
    with patch("routers.mock_exams.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.mock_exams.svc.get_sitting", return_value=sitting), \
         patch("routers.mock_exams.svc.lr_skill_states", return_value=[]), \
         patch("routers.mock_exams.review_wf.get_review_for_sitting", return_value=review):
        r = _client().get(
            "/api/mock-exams/sittings/" + _SITTING_ID + "/result", headers=_AUTH,
        )
    assert r.status_code == 200, r.text
    assert r.json()["per_skill_notes"] == {
        "reading": "Đọc kỹ câu hỏi hơn.", "speaking": {"fluency": 6},
    }


# ── Per-task Writing outcome (2026-07-15) ─────────────────────────────
#
# The TRF only ever linked a DELIVERED essay and said NOTHING about a task that
# never got graded — a student with one graded task saw one link and a silent
# gap. writing_task_states reports what actually happened per task so the page
# can say it. Pure function: no DB, no mocks needed.

def _states(**kw):
    from services import mock_exam_service as svc
    sitting = {
        "essay_task1_id": kw.get("e1"), "essay_task2_id": kw.get("e2"),
        "writing_submission": {
            "task1": {"word_count": kw.get("wc1"), "text": kw.get("t1", "x " * (kw.get("wc1") or 0))},
            "task2": {"word_count": kw.get("wc2"), "text": kw.get("t2", "x " * (kw.get("wc2") or 0))},
        },
    }
    return {t["task"]: t for t in svc.writing_task_states(sitting, kw.get("delivered", set()))}


def test_writing_states_delivered_task_is_linkable():
    st = _states(e1="e1", e2="e2", wc1=180, wc2=300, delivered={"e1", "e2"})
    assert st["task1"]["state"] == "delivered" and st["task1"]["essay_id"] == "e1"
    assert st["task2"]["state"] == "delivered" and st["task2"]["essay_id"] == "e2"


def test_writing_states_too_short_reports_the_real_reason():
    """The reason is a FACT on the row (word count vs the IELTS minimum), not the
    admin's retest decision — the page must explain the gap even if nobody ticked
    anything."""
    st = _states(e1="e1", e2="e2", wc1=180, wc2=121, delivered={"e1"})
    assert st["task1"]["state"] == "delivered"          # graded task still shown
    assert st["task2"]["state"] == "too_short"
    assert st["task2"]["word_count"] == 121
    assert st["task2"]["min_words"] == 250              # Task 2 minimum, not Task 1's
    assert st["task2"]["essay_id"] is None              # unreadable → no dead-end link


def test_writing_states_task1_uses_its_own_minimum():
    st = _states(e1="e1", e2="e2", wc1=140, wc2=300, delivered={"e2"})
    assert st["task1"]["state"] == "too_short" and st["task1"]["min_words"] == 150
    assert st["task2"]["state"] == "delivered"


def test_writing_states_long_enough_but_undelivered_is_not_called_too_short():
    """A long essay that simply isn't readable yet must not be blamed on length —
    that would tell the student a falsehood about their own work."""
    st = _states(e1="e1", e2="e2", wc1=180, wc2=300, delivered=set())
    assert st["task1"]["state"] == "not_graded"
    assert st["task2"]["state"] == "not_graded"


def test_writing_states_missing_task_is_missing_not_too_short():
    st = _states(e1=None, e2="e2", wc1=None, wc2=300, delivered={"e2"})
    assert st["task1"]["state"] == "missing"
    assert st["task2"]["state"] == "delivered"


def test_result_payload_carries_writing_tasks_and_retest_flags():
    sitting = {
        "id": _SITTING_ID, "user_id": _USER["id"], "status": "released",
        "essay_task1_id": "essay-1", "essay_task2_id": "essay-2",
        "writing_submission": {"task1": {"word_count": 176}, "task2": {"word_count": 121}},
    }
    review = {"final_bands": {"writing": 5.0}, "retest_flags": {"writing": True, "reading": False}}
    with patch("routers.mock_exams.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.mock_exams.svc.get_sitting", return_value=sitting), \
         patch("routers.mock_exams.svc.lr_skill_states", return_value=[]), \
         patch("routers.mock_exams.review_wf.get_review_for_sitting", return_value=review), \
         patch("routers.mock_exams.essay_service.delivered_essay_ids", return_value={"essay-1"}):
        r = _client().get("/api/mock-exams/sittings/" + _SITTING_ID + "/result", headers=_AUTH)
    assert r.status_code == 200, r.text
    body = r.json()
    tasks = {t["task"]: t for t in body["writing_tasks"]}
    assert tasks["task1"]["state"] == "delivered"
    assert tasks["task2"]["state"] == "too_short" and tasks["task2"]["word_count"] == 121
    # only the flagged skills ride along — an unticked one is not an obligation
    assert body["retest_flags"] == {"writing": True}


def test_writing_states_text_without_essay_id_is_not_called_missing():
    """Codex P2 (PR #777): _promote_writing_essays is best-effort and can return
    without stamping an essay id (no students row), leaving captured text with no
    essay. Reporting that as 'missing' tells the student they never submitted
    work the row itself holds — a falsehood about their own essay."""
    st = _states(e1=None, e2=None, wc1=180, wc2=300, delivered=set())
    assert st["task1"]["state"] == "not_graded"
    assert st["task2"]["state"] == "not_graded"


def test_writing_states_missing_needs_genuinely_empty_text():
    st = _states(e1=None, e2=None, wc1=0, wc2=0, t1="", t2="", delivered=set())
    assert st["task1"]["state"] == "missing"
    assert st["task2"]["state"] == "missing"


def test_writing_states_short_text_without_essay_id_is_still_too_short():
    """Text present but under the minimum → the length IS the honest reason,
    essay id or not."""
    st = _states(e1=None, e2="e2", wc1=40, wc2=300, delivered={"e2"})
    assert st["task1"]["state"] == "too_short" and st["task1"]["word_count"] == 40


def test_result_omits_writing_tasks_when_the_sitting_has_no_writing():
    """Codex P2 (PR #777): an L/R-only retake is a supported assignment. The TRF
    renders every non-delivered task as a gap, so an unconditional two-task list
    would tell that student they failed to submit Writing they were never set."""
    sitting = {
        "id": _SITTING_ID, "user_id": _USER["id"], "status": "released",
        "essay_task1_id": None, "essay_task2_id": None, "writing_submission": {},
        "assigned_skills": ["listening", "reading"],   # retake without Writing
    }
    review = {"final_bands": {"listening": 6.0, "reading": 6.5}}
    with patch("routers.mock_exams.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.mock_exams.svc.get_sitting", return_value=sitting), \
         patch("routers.mock_exams.svc.lr_skill_states", return_value=[]), \
         patch("routers.mock_exams.review_wf.get_review_for_sitting", return_value=review), \
         patch("routers.mock_exams.essay_service.delivered_essay_ids", return_value=set()):
        r = _client().get("/api/mock-exams/sittings/" + _SITTING_ID + "/result", headers=_AUTH)
    assert r.status_code == 200, r.text
    assert r.json()["writing_tasks"] == []


def test_result_includes_writing_tasks_when_writing_is_required():
    sitting = {
        "id": _SITTING_ID, "user_id": _USER["id"], "status": "released",
        "essay_task1_id": "essay-1", "essay_task2_id": "essay-2",
        "writing_submission": {"task1": {"word_count": 176, "text": "x"},
                               "task2": {"word_count": 121, "text": "x"}},
    }
    review = {"final_bands": {"writing": 5.0}}
    with patch("routers.mock_exams.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.mock_exams.svc.get_sitting", return_value=sitting), \
         patch("routers.mock_exams.svc.lr_skill_states", return_value=[]), \
         patch("routers.mock_exams.review_wf.get_review_for_sitting", return_value=review), \
         patch("routers.mock_exams.essay_service.delivered_essay_ids", return_value={"essay-1"}):
        r = _client().get("/api/mock-exams/sittings/" + _SITTING_ID + "/result", headers=_AUTH)
    assert len(r.json()["writing_tasks"]) == 2


# ── Why an L/R skill has no band (2026-07-15) ─────────────────────────
#
# The TRF grid lists only banded skills, so a bandless one vanished with no
# explanation. These states are kept apart because they are different truths:
# every stuck production sitting DID submit, on time, with 40 questions — telling
# those students "không nhận được bài làm" would be a lie about their own exam.

def _lr(**kw):
    from services import mock_exam_service as svc
    from unittest.mock import patch as _p
    # assigned_skills says WHICH skills this sitting runs — set it so
    # _sitting_lr_skills short-circuits instead of querying for the exam config.
    # Its own scoping is covered by the _sitting_lr_skills tests below.
    sitting = {"listening_attempt_id": kw.get("l_id"), "reading_attempt_id": None,
               "assigned_skills": kw.get("assigned", ["listening", "reading", "writing"])}
    rows = kw.get("row")

    class _Res:
        data = [rows] if rows else []

    class _Q:
        def select(self, *a, **k): return self
        def eq(self, *a, **k): return self
        def limit(self, *a, **k): return self
        def execute(self): return _Res()

    class _DB:
        def table(self, *a, **k): return _Q()

    with _p.object(svc, "supabase_admin", _DB()):
        return {s["skill"]: s for s in svc.lr_skill_states(sitting)}["listening"]


def _q(n_answered, total=40):
    return [{"q_num": i, "user_answer": ("x" if i <= n_answered else "")} for i in range(1, total + 1)]


def test_lr_no_attempt_is_the_only_never_received():
    st = _lr(l_id=None)
    assert st["state"] == "no_attempt"


def test_lr_submitted_but_blank_is_no_answers_not_never_received():
    """0/40 with zero answers = a blank paper that WAS received. Production's
    dd1106df is exactly this."""
    st = _lr(l_id="la-1", row={"score": 0, "band_estimate": None, "grading_details": _q(0)})
    assert st["state"] == "no_answers"
    assert st["answered"] == 0


def test_lr_answered_but_below_the_table_says_so_with_the_numbers():
    """6d9192a3 answered 3 of 40 — they attempted. Calling that a blank paper, or
    a lost submission, would both be false."""
    st = _lr(l_id="la-1", row={"score": 0, "band_estimate": None, "grading_details": _q(3)})
    assert st["state"] == "below_table"
    assert st["answered"] == 3 and st["max"] == 40


def test_lr_banded_skill_needs_no_excuse():
    st = _lr(l_id="la-1", row={"score": 30, "band_estimate": 7.0, "grading_details": _q(40)})
    assert st["state"] == "scored"


def test_lr_listening_max_excludes_self_check_but_preserves_answered():
    details = _q(3, total=10)
    details[0]["self_check"] = True
    details[-1]["self_check"] = True
    st = _lr(l_id="la-1", row={"score": 0, "band_estimate": None,
                              "grading_details": details})
    assert st["max"] == 8
    assert st["answered"] == 3
    assert st["state"] == "mixed_no_band"
    assert st["self_check_count"] == 2


def test_lr_reading_max_keeps_all_grading_rows():
    from services import mock_exam_service as svc

    db = MagicMock()
    db.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = [
        {"score": 0, "band_estimate": None,
         "grading_details": [{"user_answer": "x", "self_check": True}, {"user_answer": "y"}]},
    ]
    with patch.object(svc, "supabase_admin", db):
        st, = svc.lr_skill_states({"assigned_skills": ["reading"], "reading_attempt_id": "ra-1"})
    assert st["max"] == 2
    assert st["answered"] == 2


def test_lr_dangling_attempt_id_reads_as_never_received_not_blank():
    """A sitting pointing at an attempt that isn't there is broken data — calling
    it a blank paper would blame the student for our bug."""
    st = _lr(l_id="la-1", row=None)
    assert st["state"] == "no_attempt"


def test_lr_states_skip_a_skill_the_sitting_never_ran():
    """Codex P2 (PR #780): a writing-only retake has no Listening. Emitting a
    state for it rendered "Không nhận được bài làm" to a student who was never
    set the skill — the same falsehood writing_task_states already guards, made
    again one function over."""
    from services import mock_exam_service as svc
    sitting = {"assigned_skills": ["writing"], "listening_attempt_id": None,
               "reading_attempt_id": None}
    assert svc.lr_skill_states(sitting) == []


def test_lr_states_cover_only_the_assigned_lr_skill():
    from services import mock_exam_service as svc
    sitting = {"assigned_skills": ["reading", "writing"],
               "listening_attempt_id": None, "reading_attempt_id": None}
    assert [s["skill"] for s in svc.lr_skill_states(sitting)] == ["reading"]


def test_sitting_lr_skills_falls_back_to_the_exam_config():
    """No assigned_skills = a normal sitting → the exam's configured sections
    decide (a Reading+Writing exam runs no Listening)."""
    from unittest.mock import patch as _p
    from services import mock_exam_service as svc
    with _p.object(svc, "get_published_exam_by_id",
                   return_value={"reading_test_id": "r-1", "listening_test_id": None}):
        assert svc._sitting_lr_skills({"mock_exam_id": "ex-1"}) == {"reading"}


@pytest.mark.parametrize("answered", [0, 3])
def test_self_check_mode_precedes_blank_below_table_and_stale_band(answered):
    details = [{**row, "self_check": True} for row in _q(answered, total=3)]
    st = _lr(l_id="la-1", row={"score": 0, "band_estimate": 4.0, "grading_details": details})
    assert st["state"] == "self_check_only"
    assert st["score"] is None and st["max"] == 0 and st["self_check_count"] == 3


def test_short_scored_paper_is_not_below_band_table_even_with_a_historical_band():
    st = _lr(l_id="la-1", row={"score": 12, "band_estimate": 4.0, "grading_details": _q(12, total=12)})
    assert st["state"] == "no_band" and st["max"] == 12


@pytest.mark.parametrize(
    ("module", "score", "answered", "expected_state"),
    [
        ("general_training", 38, 40, "general_training_raw"),
        ("general_training", 0, 0, "no_answers"),
        ("academic", 3, 40, "below_table"),
    ],
)
def test_lr_reading_general_training_vs_academic_below_table(module, score, answered, expected_state):
    from services import mock_exam_service as svc

    class _Res:
        def __init__(self, data):
            self.data = data

    class _Q:
        def __init__(self, table):
            self.table = table

        def select(self, *a, **k): return self
        def eq(self, *a, **k): return self
        def limit(self, *a, **k): return self

        def execute(self):
            if self.table == "reading_test_attempts":
                return _Res([{"test_id": "rt-1", "score": score, "band_estimate": None,
                              "grading_details": _q(answered, total=40)}])
            if self.table == "reading_tests":
                return _Res([{"module": module}])
            return _Res([])

    class _DB:
        def table(self, name):
            return _Q(name)

    with patch.object(svc, "supabase_admin", _DB()):
        st, = svc.lr_skill_states({"assigned_skills": ["reading"], "reading_attempt_id": "ra-gt"})
    assert st["state"] == expected_state
    assert st["score"] == score
    assert st["max"] == 40
    assert st["answered"] == answered


def test_result_reports_overall_readiness():
    """G02-T05 (FR-02-004): the TRF gets how many skills are banded and how many
    an Overall needs, so a 1-skill result never draws a ring with a number."""
    sitting = {"id": _SITTING_ID, "user_id": _USER["id"], "status": "released"}
    review = {"final_bands": {"writing": 9.0, "overall": 9.0}}
    with patch("routers.mock_exams.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.mock_exams.svc.get_sitting", return_value=sitting), \
         patch("routers.mock_exams.svc.lr_skill_states", return_value=[]), \
         patch("routers.mock_exams.review_wf.get_review_for_sitting", return_value=review), \
         patch("routers.mock_exams.essay_service.delivered_essay_ids", return_value=set()):
        r = _client().get(
            "/api/mock-exams/sittings/" + _SITTING_ID + "/result", headers=_AUTH,
        )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["final_bands"] == {"writing": 9.0, "overall": 9.0}
    assert (body["banded_skill_count"], body["overall_min_skills"]) == (1, 4)


def _result_with(sitting, review, exam=None, exam_error=None):
    def lookup(_eid):
        if exam_error:
            raise exam_error
        return exam
    with patch("routers.mock_exams.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.mock_exams.svc.get_sitting", return_value=sitting), \
         patch("routers.mock_exams.svc.lr_skill_states", return_value=[]), \
         patch("routers.mock_exams.review_wf.get_review_for_sitting", return_value=review), \
         patch("routers.mock_exams.svc.get_published_exam_by_id", side_effect=lookup), \
         patch("routers.mock_exams.essay_service.delivered_essay_ids", return_value=set()):
        r = _client().get(
            "/api/mock-exams/sittings/" + _SITTING_ID + "/result", headers=_AUTH,
        )
    assert r.status_code == 200, r.text
    return r.json()


def _sitting(**kw):
    return {"id": _SITTING_ID, "user_id": _USER["id"], "status": "released",
            "mock_exam_id": "exam-1", **kw}


def test_result_sitting_skills_for_a_listening_reading_retake():
    """An L/R-only retake set two skills; the TRF must not list Writing and
    Speaking as missing work, and shows no Writing task cards."""
    body = _result_with(_sitting(assigned_skills=["listening", "reading"]),
                        {"final_bands": {"listening": 6.0, "reading": 6.5, "overall": 6.5}},
                        exam=dict(_FULL_EXAM))
    assert body["sitting_skills"] == ["listening", "reading"]
    assert body["writing_tasks"] == []


def test_result_sitting_skills_for_a_sequential_mock_with_only_listening_reading():
    """CR (#2376): a normal sequential mock that configures only Listening and
    Reading. The examiner's band form still carries Writing (the admin opens an
    empty Writing step), but the student was set no Writing, so it is neither
    "còn thiếu" nor two "chưa nộp bài" task cards."""
    exam = {"exam_mode": "sequential", "listening_test_id": "lt-1",
            "reading_test_id": "rt-1", "writing_task1_prompt_id": None,
            "writing_task2_prompt_id": None, "speaking_topic_set": None}
    body = _result_with(_sitting(), {"final_bands": {"listening": 6.0, "reading": 6.5}},
                        exam=exam)
    assert body["sitting_skills"] == ["listening", "reading"]
    assert body["writing_tasks"] == []


def test_result_sitting_skills_for_a_full_four_skill_mock():
    sitting = _sitting(essay_task1_id=None, essay_task2_id=None, writing_submission={})
    body = _result_with(sitting, {"final_bands": {"listening": 6.0}}, exam=dict(_FULL_EXAM))
    assert body["sitting_skills"] == ["listening", "reading", "writing", "speaking"]
    assert [t["task"] for t in body["writing_tasks"]] == ["task1", "task2"]


def test_result_sitting_skills_keep_a_live_speaking_band():
    """Speaking assessed live counts even when the exam had no speaking set."""
    exam = {**_FULL_EXAM, "speaking_topic_set": None}
    body = _result_with(_sitting(), {"final_bands": {"listening": 6.0, "speaking": 6.0}}, exam=exam)
    assert body["sitting_skills"] == ["listening", "reading", "writing", "speaking"]


def test_result_sitting_skills_is_null_when_the_exam_lookup_fails_or_is_missing():
    """No guess: the TRF then names no missing skill; Writing cards stay as before."""
    sitting = _sitting(essay_task1_id=None, essay_task2_id=None, writing_submission={})
    body = _result_with(sitting, {"final_bands": {"writing": 6.0}}, exam_error=RuntimeError("db down"))
    assert body["sitting_skills"] is None
    assert len(body["writing_tasks"]) == 2
    body = _result_with(sitting, {"final_bands": {"writing": 6.0}}, exam=None)
    assert body["sitting_skills"] is None


def _get_result(sitting_extra=None, exam=None, exam_raises=False, bands=None, audience=None, audience_raises=False):
    """Helper for the RESULTSHEET-0065 T22 fields: one released sitting."""
    from routers import mock_exams
    sitting = {"id": _SITTING_ID, "user_id": _USER["id"], "status": "released",
               "mock_exam_id": "exam-1", **(sitting_extra or {})}
    review = {"final_bands": {"writing": 6.0} if bands is None else bands}

    def _exam(_eid):
        if exam_raises:
            raise RuntimeError("db down")
        return None if exam is None else dict(exam)

    def _audience(_eid, _uid):
        if audience_raises:
            raise RuntimeError("audience read failed")
        return audience

    with patch("routers.mock_exams.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.mock_exams.svc.get_sitting", return_value=sitting), \
         patch("routers.mock_exams.svc.lr_skill_states", return_value=[]), \
         patch.object(mock_exams.svc, "get_published_exam_by_id", _exam), \
         patch.object(mock_exams.svc, "_audience_row", _audience), \
         patch("routers.mock_exams.review_wf.get_review_for_sitting", return_value=review), \
         patch("routers.mock_exams.essay_service.delivered_essay_ids", return_value=set()):
        return _client().get("/api/mock-exams/sittings/" + _SITTING_ID + "/result", headers=_AUTH)


def test_result_marks_a_cohort_exam_as_assigned():
    r = _get_result(exam={**_FULL_EXAM, "cohort_id": "cohort-1"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["is_assigned"] is True
    assert body["assigned_skills"] == body["sitting_skills"]


def test_result_marks_an_open_exam_as_not_assigned():
    body = _get_result(exam={**_FULL_EXAM, "cohort_id": None}).json()
    assert body["is_assigned"] is False


def test_result_assigned_skills_follow_a_partial_sitting():
    body = _get_result(sitting_extra={"assigned_skills": ["listening", "reading"]},
                       exam={**_FULL_EXAM, "cohort_id": "c"}, bands={"listening": 7.0}).json()
    assert body["is_assigned"] is True
    assert body["assigned_skills"] == ["listening", "reading"]


def test_result_is_assigned_unknown_when_the_exam_cannot_be_read():
    for kwargs in ({"exam": None}, {"exam_raises": True}):
        r = _get_result(**kwargs)
        assert r.status_code == 200, r.text
        assert r.json()["is_assigned"] is None


def test_result_marks_a_selected_audience_learner_as_assigned_without_a_cohort():
    """FR-054: a learner added on their own (no cohort) and selected on the exam's
    audience list sat an assigned exam."""
    body = _get_result(exam={**_FULL_EXAM, "id": "exam-1", "cohort_id": None},
                       audience={"exam_id": "exam-1", "user_id": _USER["id"], "selected": True}).json()
    assert body["is_assigned"] is True


def test_result_a_learner_not_selected_on_the_audience_list_is_not_assigned():
    """No selected row for THIS learner (the exam having a list is not enough)."""
    body = _get_result(exam={**_FULL_EXAM, "id": "exam-1", "cohort_id": None}, audience=None).json()
    assert body["is_assigned"] is False


def test_result_is_assigned_unknown_when_the_audience_cannot_be_read():
    r = _get_result(exam={**_FULL_EXAM, "id": "exam-1", "cohort_id": None}, audience_raises=True)
    assert r.status_code == 200, r.text
    assert r.json()["is_assigned"] is None


def test_result_audience_learner_with_a_partial_sitting_still_lists_only_the_skills_run():
    body = _get_result(sitting_extra={"assigned_skills": ["listening", "reading"]},
                       exam={**_FULL_EXAM, "id": "exam-1", "cohort_id": None},
                       audience={"selected": True}, bands={"listening": 7.0}).json()
    assert body["is_assigned"] is True
    assert body["assigned_skills"] == ["listening", "reading"]


def test_result_is_assigned_unknown_when_the_sitting_skills_cannot_be_read():
    """assigned_skills would be null (read as "all four" by the sheet): is_assigned
    must be unknown too, so no Overall line is drawn on a guess."""
    from routers import mock_exams
    with patch.object(mock_exams, "_sitting_skills", return_value=None):
        body = _get_result(exam={**_FULL_EXAM, "cohort_id": "c"}).json()
    assert body["assigned_skills"] is None
    assert body["is_assigned"] is None


# ── Post-release score edits (MOCKORG-0086 FR-148 / mục 840) ────────────────


def _fake_score_edits_client(rows=None, error=None):
    captured = {"select": None}

    class _Q:
        def select(self, cols):
            captured["select"] = cols
            return self
        def eq(self, *_a): return self
        def order(self, *_a, **_k): return self
        def execute(self):
            if error is not None:
                raise error
            return type("R", (), {"data": rows or []})()

    class _SB:
        def table(self, name):
            assert name == "mock_exam_score_edits"
            return _Q()

    return _SB(), captured


def test_result_exposes_only_skill_and_edited_at_and_flags_stale_feedback():
    rows = [
        {"skill": "writing", "created_at": "2026-12-24T10:00:00Z", "reason": "SECRET", "actor_id": "staff-1"},
        {"skill": "writing", "created_at": "2026-12-24T08:00:00Z", "reason": "OLD", "actor_id": "staff-2"},
        {"skill": "reading", "created_at": "2026-12-24T09:00:00Z", "reason": "FIX", "actor_id": "staff-1"},
    ]
    fake_sb, captured = _fake_score_edits_client(rows=rows)
    with patch("database.supabase_admin", fake_sb):
        body = _get_result(bands={"listening": 6.5, "reading": 6.5, "writing": 6.5, "speaking": 6.5}).json()
    assert captured["select"] == "skill, created_at"
    assert body["score_edits"] == [
        {"skill": "writing", "edited_at": "2026-12-24T10:00:00Z"},
        {"skill": "reading", "edited_at": "2026-12-24T09:00:00Z"},
    ]
    assert body["stale_feedback_skills"] == ["writing"]
    assert body["feedback_predates_score_edit"] is True
    assert "SECRET" not in str(body) and "staff-1" not in str(body)


def test_result_listening_reading_edit_does_not_flag_stale_feedback():
    rows = [{"skill": "listening", "created_at": "2026-12-24T10:00:00Z"}]
    fake_sb, _ = _fake_score_edits_client(rows=rows)
    with patch("database.supabase_admin", fake_sb):
        body = _get_result(bands={"listening": 7.0}).json()
    assert body["stale_feedback_skills"] == []
    assert body["feedback_predates_score_edit"] is False


def test_result_score_edits_missing_table_returns_empty_and_error_returns_none():
    fake_missing, _ = _fake_score_edits_client(
        error=RuntimeError("PGRST205 could not find the table public.mock_exam_score_edits")
    )
    with patch("database.supabase_admin", fake_missing):
        body = _get_result(bands={"reading": 6.5}).json()
    assert body["score_edits"] == []
    assert body["stale_feedback_skills"] == []
    assert body["feedback_predates_score_edit"] is False

    fake_err, _ = _fake_score_edits_client(error=RuntimeError("db timeout"))
    with patch("database.supabase_admin", fake_err):
        body = _get_result(bands={"reading": 6.5}).json()
    assert body["score_edits"] is None
    assert body["stale_feedback_skills"] is None
    assert body["feedback_predates_score_edit"] is None
