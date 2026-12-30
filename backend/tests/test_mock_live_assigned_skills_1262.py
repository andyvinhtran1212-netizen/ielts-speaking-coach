"""Mục 1262 · MOCK-LIVE-ASSIGNED-SKILLS-1 (D-1656).

Calls real `mock_exam_service.admin_live_monitor` over FakeSupabase and feeds the
exact emitted JSON directly into `frontend/lib/admin-mock-live-model.mjs`'s
`normalizeLiveSnapshot` via node — zero hand-copied fixtures.

TESTPOLICY-0057 compliant: behavioral assertions only, zero source reads.
"""
from __future__ import annotations

import itertools
import json
import shutil
import subprocess
from pathlib import Path
from uuid import uuid4

import pytest

from tests.test_mock_exam_workflow import FakeSupabase, _seed_exam

REPO_ROOT = Path(__file__).resolve().parents[2]
MODEL_PATH = REPO_ROOT / "frontend" / "lib" / "admin-mock-live-model.mjs"

ALL_LRW = ("listening", "reading", "writing")
ALL_7_COMBOS = [
    list(combo)
    for r in (1, 2, 3)
    for combo in itertools.combinations(ALL_LRW, r)
]


@pytest.fixture
def fake_db(monkeypatch):
    fake = FakeSupabase()
    monkeypatch.setattr("services.mock_exam_service.supabase_admin", fake)
    monkeypatch.setattr("services.mock_review_workflow.supabase_admin", fake)
    monkeypatch.setattr("services.mock_exam_assignment_service.supabase_admin", fake)
    monkeypatch.setattr("services.mock_exam_audience_service.supabase_admin", fake)
    return fake


@pytest.fixture
def svc():
    from services import mock_exam_service
    return mock_exam_service


def _seed_combo_exam(fake, sections: list[str], *, exam_mode: str = "sequential",
                     speaking_topic_set=None, cohort_id=None):
    exam = _seed_exam(
        fake,
        cohort_id=cohort_id,
        listening="listening" in sections,
        reading="reading" in sections,
    )
    patch = {
        "exam_mode": exam_mode,
        "writing_task1_prompt_id": str(uuid4()) if "writing" in sections else None,
        "writing_task2_prompt_id": str(uuid4()) if "writing" in sections else None,
        "speaking_topic_set": speaking_topic_set,
        "active_section": sections[0] if exam_mode == "sequential" else "not_started",
        "is_open": True,
    }
    fake.table("mock_exams").update(patch).eq("id", exam["id"]).execute()
    return fake.table("mock_exams").select("*").eq("id", exam["id"]).execute().data[0]


def _seed_student(fake, cohort_id, name):
    uid = str(uuid4())
    fake.seed("students", {"id": str(uuid4()), "user_id": uid, "cohort_id": cohort_id, "full_name": name})
    fake.seed("users", {"id": uid, "display_name": name, "email": None})
    return uid


def _seed_sitting(fake, exam, user_id, assigned_skills):
    row = {
        "id": str(uuid4()), "mock_exam_id": exam["id"], "user_id": user_id,
        "status": "lrw_in_progress", "sealed": True,
        "listening_submitted_at": None, "reading_submitted_at": None,
        "writing_submitted_at": None,
        "listening_attempt_id": None, "reading_attempt_id": None,
        "speaking_session_ids": [], "writing_submission": {},
        "assigned_skills": assigned_skills, "needs_retest": False,
    }
    fake.seed("mock_exam_sittings", row)
    return row


def _run_normalize_batch(snapshots: list[dict]) -> list[dict | None]:
    node = shutil.which("node")
    assert node, "node binary required to run real web normalizer check"
    script = (
        f"import {{ normalizeLiveSnapshot }} from {json.dumps(MODEL_PATH.as_uri())};\n"
        "const chunks = [];\n"
        "for await (const c of process.stdin) chunks.push(c);\n"
        "const items = JSON.parse(Buffer.concat(chunks).toString('utf8'));\n"
        "process.stdout.write(JSON.stringify(items.map((x) => normalizeLiveSnapshot(x))));\n"
    )
    proc = subprocess.run(
        [node, "--input-type=module", "-e", script],
        input=json.dumps(snapshots),
        text=True,
        capture_output=True,
        check=True,
    )
    return json.loads(proc.stdout)


def test_7_section_combos_x_4_assigned_shapes_server_to_web(fake_db, svc):
    snapshots = []
    expectations = []
    for combo in ALL_7_COMBOS:
        cohort = str(uuid4())
        exam = _seed_combo_exam(fake_db, combo, cohort_id=cohort)
        u_none = _seed_student(fake_db, cohort, "None")
        u_exact = _seed_student(fake_db, cohort, "Exact")
        u_plus_spk = _seed_student(fake_db, cohort, "PlusSpk")
        u_missing = _seed_student(fake_db, cohort, "MissingOne")

        missing_one = combo[:-1] if len(combo) > 1 else ["speaking"]
        _seed_sitting(fake_db, exam, u_none, None)
        _seed_sitting(fake_db, exam, u_exact, list(combo))
        _seed_sitting(fake_db, exam, u_plus_spk, [*combo, "speaking"])
        _seed_sitting(fake_db, exam, u_missing, missing_one)

        snap = svc.admin_live_monitor(exam["id"])
        snapshots.append(snap)
        expected_counts = {
            s: sum(
                1
                for assigned in (None, combo, [*combo, "speaking"], missing_one)
                if assigned is None or s in assigned
            )
            for s in combo
        }
        expectations.append((combo, expected_counts))

    normalized_list = _run_normalize_batch(snapshots)
    for (combo, expected_counts), snap, norm in zip(expectations, snapshots, normalized_list):
        assert norm is not None, f"normalizeLiveSnapshot returned null for combo={combo}"
        assert norm["droppedStudents"] == 0, f"unexpected drop for combo={combo}"
        assert len(norm["students"]) == 4
        for s in combo:
            assert snap["sections"][s]["expected"] == expected_counts[s], f"server expected mismatch {combo}/{s}"
            assert norm["sections"][s]["expected"] == expected_counts[s], f"web expected mismatch {combo}/{s}"
        # Speaking-only student row on a 1-section exam still appears with empty sections.
        if len(combo) == 1:
            spk_only = next(st for st in norm["students"] if st["studentName"] == "MissingOne")
            assert spk_only["sections"] == {}


def test_roster_with_all_4_skills_and_zero_sittings_opens_cleanly(fake_db, svc, monkeypatch):
    monkeypatch.setattr("services.mock_exam_audience_service.enabled", lambda: True)
    cohort = str(uuid4())
    exam = _seed_combo_exam(fake_db, ["listening", "reading"], cohort_id=cohort, speaking_topic_set=None)
    u1 = _seed_student(fake_db, cohort, "Chua Vao")
    sid = fake_db.rows("students")[0]["id"]
    fake_db.seed("mock_exam_audiences", {
        "id": str(uuid4()), "exam_id": exam["id"], "purpose": "main",
        "user_id": u1, "student_id": sid, "selected": True,
        "skills": ["listening", "reading", "writing", "speaking"],
    })
    snap = svc.admin_live_monitor(exam["id"])
    assert snap["exam"]["roster_source"] == "audiences"
    assert snap["students"][0]["assigned_skills"] == ["listening", "reading", "writing", "speaking"]
    norm = _run_normalize_batch([snap])[0]
    assert norm is not None
    assert norm["droppedStudents"] == 0
    assert len(norm["students"]) == 1
    assert norm["students"][0]["started"] is False
    assert norm["students"][0]["speaking"]["required"] is False
    assert set(norm["students"][0]["sections"].keys()) == {"listening", "reading"}


def test_exam_without_speaking_assigned_4_skills_not_required_and_with_speaking_respects_assignment(fake_db, svc):
    cohort_no = str(uuid4())
    exam_no = _seed_combo_exam(fake_db, ["listening", "reading"], cohort_id=cohort_no, speaking_topic_set=None)
    u_all = _seed_student(fake_db, cohort_no, "AllFourNoSpk")
    _seed_sitting(fake_db, exam_no, u_all, ["listening", "reading", "writing", "speaking"])

    cohort_yes = str(uuid4())
    exam_yes = _seed_combo_exam(fake_db, ["listening", "reading"], cohort_id=cohort_yes, speaking_topic_set={"part1": ["t1"]})
    u_no_spk = _seed_student(fake_db, cohort_yes, "NoSpkAssigned")
    u_with_spk = _seed_student(fake_db, cohort_yes, "WithSpkAssigned")
    u_none = _seed_student(fake_db, cohort_yes, "NullAssigned")
    _seed_sitting(fake_db, exam_yes, u_no_spk, ["listening", "reading"])
    _seed_sitting(fake_db, exam_yes, u_with_spk, ["listening", "speaking"])
    _seed_sitting(fake_db, exam_yes, u_none, None)

    snap_no = svc.admin_live_monitor(exam_no["id"])
    snap_yes = svc.admin_live_monitor(exam_yes["id"])
    norm_no, norm_yes = _run_normalize_batch([snap_no, snap_yes])

    assert norm_no is not None and norm_no["droppedStudents"] == 0
    assert norm_no["students"][0]["speaking"]["required"] is False

    assert norm_yes is not None and norm_yes["droppedStudents"] == 0
    by_name = {s["studentName"]: s for s in norm_yes["students"]}
    assert by_name["NoSpkAssigned"]["speaking"]["required"] is False
    assert by_name["WithSpkAssigned"]["speaking"]["required"] is True
    assert by_name["NullAssigned"]["speaking"]["required"] is True


def test_retake_with_extra_writing_on_no_writing_exam_opens_cleanly(fake_db, svc):
    cohort = str(uuid4())
    exam = _seed_combo_exam(fake_db, ["listening", "reading"], exam_mode="retake", cohort_id=cohort)
    u = _seed_student(fake_db, cohort, "RetakeExtraW")
    _seed_sitting(fake_db, exam, u, ["listening", "writing"])

    snap = svc.admin_live_monitor(exam["id"])
    # Server keeps retake behavior unchanged: writing still present in raw snapshot.
    assert "writing" in snap["students"][0]["sections"]

    norm = _run_normalize_batch([snap])[0]
    assert norm is not None
    assert norm["droppedStudents"] == 0
    assert list(norm["students"][0]["sections"].keys()) == ["listening"]
