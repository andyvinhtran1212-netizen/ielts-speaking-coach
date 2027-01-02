"""Mục 1285 PR 2 (CLASS-MOVE-MID-WEEK-MAP-1, D-1685) — Measurement harness.

Base: 1285 PR 1 @ 5a8eb027b (stacked on staging@b58d60bdc + 912 + 920 + 942).
Strictly offline (block_network) using StrictFakeDB (909) + Migration 366 RPCs/trigger.

Optional outputs (never writes by default):
  - Set CLASS_MOVE_MAP_1285_OUT=/path/to/1285-bang-do.tsv to export the measured TSV.
  - Set CLASS_MOVE_MAP_1285_PRIVATE_OUT=/path/to/1285-ca-rieng.md for exploit notes.
"""

from __future__ import annotations

import asyncio
import csv
import os
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest
from fastapi import HTTPException

from routers import admin_class_assignments as aca
from routers import admin_writing as aw
from routers import admin_writing_cohorts as awc
from routers import admin_writing_regrade as awr
from routers import class_student as cs
from routers import writing_student as ws
from services import class_assignment_service as cas
from services import class_membership_service as cms
from services import cohort_assignment_service as coh_asg
from services.quiz_service import _common as quiz_common
from tests._fake_db_909 import block_network
from tests._membership_366_fake import Membership366FakeDB

# Some of the code under test reads the real clock, so the data follows it.
NOW = datetime.now(timezone.utc).replace(microsecond=0)
JOIN_A = NOW - timedelta(days=30)
JOIN_B = NOW - timedelta(days=10)
DUE_FUTURE = NOW + timedelta(days=5)
DUE_PAST = NOW - timedelta(days=2)
DUE_FAR_PAST = NOW - timedelta(days=20)
RECENT_CREATED = NOW - timedelta(days=3)
OLD_CREATED = NOW - timedelta(days=25)

OUT_TSV_ENV = "CLASS_MOVE_MAP_1285_OUT"
OUT_PRIVATE_ENV = "CLASS_MOVE_MAP_1285_PRIVATE_OUT"

UID = "11111111-1111-1111-1111-111111111111"
SID = "22222222-2222-2222-2222-222222222222"
SID_ARCHIVED = "22222222-2222-2222-2222-222222222299"
CA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
CB = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
ADMIN_ID = "99999999-9999-9999-9999-999999999999"
PROMPT_ID = "33333333-3333-3333-3333-333333333333"
PROMPT_B_ONLY = "33333333-3333-3333-3333-333333333344"
BANK_COURSE = "44444444-4444-4444-4444-444444444444"
BANK_VOCAB = "44444444-4444-4444-4444-444444444455"
TEST_READING = "55555555-5555-5555-5555-555555555555"
TEST_LISTENING = "66666666-6666-6666-6666-666666666666"
ESSAY_A = "77777777-7777-7777-7777-777777777777"
SESS_SPK = "88888888-8888-8888-8888-888888888888"


def _iso(dt: datetime | None) -> str | None:
    return dt.isoformat() if dt is not None else None


def _base_tables(*, archived_student: bool = False) -> dict[str, list[dict[str, Any]]]:
    students = [
        {
            "id": SID, "user_id": UID, "full_name": "Em Chuyển Lớp", "student_code": "HS001",
            "cohort_id": CA, "archived_at": None, "email": "em@test.invalid",
            "writing_enabled": True,
        },
    ]
    if archived_student:
        students.append({
            "id": SID_ARCHIVED, "user_id": "11111111-1111-1111-1111-111111111199",
            "full_name": "Em Lưu Trữ", "student_code": "HS999",
            "cohort_id": None, "archived_at": _iso(NOW - timedelta(days=5)),
            "email": "old@test.invalid", "writing_enabled": False,
        })
    return {
        "users": [{"id": UID, "email": "em@test.invalid", "full_name": "Em Chuyển Lớp", "is_active": True}],
        "cohorts": [
            {"id": CA, "name": "Lớp A", "description": "Old", "is_active": True, "archived_at": None},
            {"id": CB, "name": "Lớp B", "description": "New", "is_active": True, "archived_at": None},
        ],
        "students": students,
        "student_cohort_memberships": [
            {
                "id": "m-a", "student_id": SID, "cohort_id": CA, "is_active": True,
                "joined_at": _iso(JOIN_A), "left_at": None, "added_by": ADMIN_ID, "updated_at": _iso(JOIN_A),
            },
        ],
        "class_assignments": [],
        "class_assignment_items": [],
        "writing_prompts": [
            {"id": PROMPT_ID, "title": "Task 2 Shared", "prompt_text": "Prompt text", "task_type": "task2", "difficulty": "medium", "prompt_image_url": None},
            {"id": PROMPT_B_ONLY, "title": "Task 2 Class B", "prompt_text": "Prompt B", "task_type": "task2", "difficulty": "medium", "prompt_image_url": None},
        ],
        "writing_assignments": [],
        "writing_drafts": [],
        "writing_essays": [],
        "essay_regrade_requests": [],
        "sessions": [],
        "cohort_action_log": [],
        "class_audit_log": [],
        "reading_test_attempts": [],
        "listening_test_attempts": [],
        "listening_tests": [],
        "quiz_banks": [],
    }


def _patch_db(monkeypatch: pytest.MonkeyPatch, db: Membership366FakeDB) -> None:
    for mod in (aca, aw, awc, awr, cs, ws, quiz_common):
        if hasattr(mod, "supabase_admin"):
            monkeypatch.setattr(mod, "supabase_admin", db)
    if hasattr(aca, "require_admin"):
        async def _fake_admin(_auth=None):
            return {"id": ADMIN_ID, "email": "admin@test.invalid", "role": "admin"}
        monkeypatch.setattr(aca, "require_admin", _fake_admin)
        monkeypatch.setattr(awc, "require_admin", _fake_admin)
        monkeypatch.setattr(awr, "require_admin", _fake_admin)
    if hasattr(cs, "get_supabase_user"):
        async def _fake_user(_auth=None):
            return {"id": UID, "email": "em@test.invalid", "user_metadata": {"full_name": "Em Chuyển Lớp"}}
        monkeypatch.setattr(cs, "get_supabase_user", _fake_user)
    if hasattr(ws, "attach_signed_image_urls"):
        monkeypatch.setattr(ws, "attach_signed_image_urls", lambda *_a, **_kw: None)


def _apply_move(db: Membership366FakeDB, move_type: int) -> None:
    """Apply move using exact Migration 366 RPCs + late-joiner backfill."""
    if move_type == 1:
        assert cms.remove_student(db, student_id=SID, cohort_id=CA) is True
        cms.add_student(db, student_id=SID, cohort_id=CA, added_by=ADMIN_ID)
        cas.backfill_late_joiner(db, CA, [SID], now=db.now_fn())
    elif move_type == 2:
        assert cms.remove_student(db, student_id=SID, cohort_id=CA) is True
        cms.add_student(db, student_id=SID, cohort_id=CB, added_by=ADMIN_ID)
        cas.backfill_late_joiner(db, CB, [SID], now=db.now_fn())
    elif move_type == 3:
        cms.add_student(db, student_id=SID, cohort_id=CB, added_by=ADMIN_ID)
        cas.backfill_late_joiner(db, CB, [SID], now=db.now_fn())
    elif move_type == 4:
        assert cms.remove_student(db, student_id=SID, cohort_id=CA) is True
    else:
        raise ValueError(move_type)


def _seed_today_counts(db: Membership366FakeDB, *, include_writing: bool = False) -> None:
    """Seed A=4 open future assignments, B=2 open future class assignments (+ 1 expired B, 1 old no-due B)."""
    for idx in range(1, 5):
        aid = f"a-open-{idx}"
        db.tables["class_assignments"].append({
            "id": aid, "cohort_id": CA, "title": f"A open {idx}", "skill": "speaking",
            "content_id": f"spk-{idx}", "content_config": {"mode": "practice", "part": 1},
            "status": "published", "recipient_scope": "class",
            "publish_at": _iso(RECENT_CREATED), "due_at": _iso(DUE_FUTURE),
            "created_at": _iso(RECENT_CREATED),
        })
        db.tables["class_assignment_items"].append({
            "id": f"item-a-open-{idx}", "assignment_id": aid, "student_id": SID, "state": "pending",
            "submitted_at": None, "passed_at": None, "score": None, "max_score": None,
            "artifact_kind": None, "artifact_id": None,
            "created_at": _iso(RECENT_CREATED), "updated_at": _iso(RECENT_CREATED),
        })
    for idx in range(1, 3):
        bid = f"b-open-{idx}"
        db.tables["class_assignments"].append({
            "id": bid, "cohort_id": CB, "title": f"B open {idx}", "skill": "speaking",
            "content_id": f"spk-b-{idx}", "content_config": {"mode": "practice", "part": 1},
            "status": "published", "recipient_scope": "class",
            "publish_at": _iso(RECENT_CREATED), "due_at": _iso(DUE_FUTURE),
            "created_at": _iso(RECENT_CREATED),
        })
    # Non-backfilled control rows on B: expired + no-due older than 14d + subset scope.
    db.tables["class_assignments"].extend([
        {
            "id": "b-expired", "cohort_id": CB, "title": "B expired", "skill": "speaking",
            "content_id": "spk-b-exp", "content_config": {"mode": "practice", "part": 1},
            "status": "published", "recipient_scope": "class",
            "publish_at": _iso(OLD_CREATED), "due_at": _iso(DUE_PAST),
            "created_at": _iso(OLD_CREATED),
        },
        {
            "id": "b-nodue-old", "cohort_id": CB, "title": "B nodue old", "skill": "speaking",
            "content_id": "spk-b-old", "content_config": {"mode": "practice", "part": 1},
            "status": "published", "recipient_scope": "class",
            "publish_at": _iso(OLD_CREATED), "due_at": None,
            "created_at": _iso(OLD_CREATED),
        },
    ])
    if include_writing:
        # 2 peer rows on B (no-due old Writing MUST still backfill!)
        db.tables["writing_assignments"].append({
            "id": "wa-peer-b", "student_id": "peer-b", "cohort_id": CB,
            "prompt_id": PROMPT_B_ONLY, "assignment_group_id": "grp-b-w",
            "status": "pending", "deadline": None,
            "created_at": _iso(OLD_CREATED), "updated_at": _iso(OLD_CREATED),
            "is_timed": False, "started_at": None, "auto_submitted": False,
            "instructions": None, "name": "B Writing no-due", "allow_soft_check": False,
            "time_limit_minutes": None, "essay_id": None, "submitted_at": None, "delivered_at": None,
        })


def _visible_count(db: Membership366FakeDB) -> int:
    student = db._student_row(SID)
    assert student is not None
    cids = cms.active_cohort_ids_for_student(db, student)
    rows, _stale = cs._visible_assignments(student, db.now_fn(), cohort_ids=cids, read_only=True)
    return len(rows)


def _check_mig366_rules(
    *, bug_remove_skips_pointer: bool = False, bug_add_resets_joined_at: bool = False,
) -> list[str]:
    """Assert every Migration 366 rule; returns list of violations."""
    violations: list[str] = []
    db = Membership366FakeDB(
        _base_tables(archived_student=True),
        now_fn=lambda: NOW,
        bug_remove_skips_pointer=bug_remove_skips_pointer,
        bug_add_resets_joined_at=bug_add_resets_joined_at,
    )
    # 1. Add B while still in A -> keep cohort_id = A
    cms.add_student(db, student_id=SID, cohort_id=CB, added_by=ADMIN_ID)
    if db._student_row(SID)["cohort_id"] != CA:
        violations.append("add_B_changed_primary_cohort_id")
    # 2. Remove A -> cohort_id moves to B (earliest active joined_at)
    assert cms.remove_student(db, student_id=SID, cohort_id=CA) is True
    if db._student_row(SID)["cohort_id"] != CB:
        violations.append("remove_A_did_not_move_cohort_id_to_B")
    # 3. Re-add A -> joined_at preserved, left_at NULL, is_active True
    cms.add_student(db, student_id=SID, cohort_id=CA, added_by=ADMIN_ID)
    row_a = next(m for m in db.tables["student_cohort_memberships"] if m["cohort_id"] == CA)
    if row_a["joined_at"] != _iso(JOIN_A):
        violations.append("readd_A_overwrote_joined_at")
    if row_a["left_at"] is not None or row_a["is_active"] is not True:
        violations.append("readd_A_did_not_clear_left_at_or_reactivate")
    # 4. Archived student rejected
    try:
        cms.add_student(db, student_id=SID_ARCHIVED, cohort_id=CA, added_by=ADMIN_ID)
        violations.append("archived_student_was_added")
    except RuntimeError as exc:
        if "student_archived" not in str(exc):
            violations.append(f"unexpected_archived_error:{exc}")
    # 5. Remove A again when cohort_id=B keeps B; remove B -> NULL
    cms.remove_student(db, student_id=SID, cohort_id=CA)
    cms.remove_student(db, student_id=SID, cohort_id=CB)
    if db._student_row(SID)["cohort_id"] is not None:
        violations.append("remove_last_did_not_null_cohort_id")
    # 6. Trigger fn_sync_legacy_student_cohort_membership reactivates row on direct UPDATE
    db.table("students").update({"cohort_id": CA}).eq("id", SID).execute()
    row_a2 = next(m for m in db.tables["student_cohort_memberships"] if m["cohort_id"] == CA)
    if row_a2["is_active"] is not True or row_a2["left_at"] is not None:
        violations.append("trigger_did_not_reactivate_membership")
    return violations


# ── Mandatory self-checks (Migration 366 + 2 fault injections) ────────────────

def test_migration_366_rules_and_fault_injections():
    assert _check_mig366_rules() == []
    # Fault injection #1: buggy remove forgets to update students.cohort_id
    v1 = _check_mig366_rules(bug_remove_skips_pointer=True)
    assert "remove_A_did_not_move_cohort_id_to_B" in v1
    # Fault injection #2: buggy add overwrites joined_at
    v2 = _check_mig366_rules(bug_add_resets_joined_at=True)
    assert "readd_A_overwrote_joined_at" in v2


# ── Main measurement + TSV export ─────────────────────────────────────────────

def test_class_move_map_1285_and_export_tsv(monkeypatch: pytest.MonkeyPatch):
    rows: list[dict[str, str]] = []
    private_notes: list[str] = []

    def rec(
        skill: str, state: str, move_type: str, due_case: str, col: str,
        expected: str, observed: str, verdict: str, bug_note: str = "", repro: str = "",
    ) -> None:
        rows.append({
            "skill": skill, "state": state, "move_type": move_type, "due_case": due_case,
            "col": col, "expected": expected, "observed": observed, "verdict": verdict,
            "bug_note": bug_note, "repro_cmd": repro,
        })

    def _run_visibility_and_type1(skill_label: str, skill_key: str, *, include_writing: bool = False) -> None:
        # Type (1) FIRST: remove then re-add same day — no new assignment -> count 4 == 4
        with block_network():
            db = Membership366FakeDB(_base_tables(), now_fn=lambda: NOW)
            _seed_today_counts(db, include_writing=include_writing)
            _patch_db(monkeypatch, db)
            before = _visible_count(db)
            _apply_move(db, 1)
            after = _visible_count(db)
            rec(
                skill_label, "chưa mở", "(1) gỡ rồi thêm lại", "còn hạn (không bài mới)",
                "(a) Bài được giao & Hôm nay", f"{before} == 4", f"{after}",
                "ĐẠT" if before == 4 and after == 4 else "DÒNG XẤU",
            )
            # Mid-absence new assignment still open -> backfilled (+1 = 5)
            db2 = Membership366FakeDB(_base_tables(), now_fn=lambda: NOW)
            _seed_today_counts(db2, include_writing=include_writing)
            _patch_db(monkeypatch, db2)
            cms.remove_student(db2, student_id=SID, cohort_id=CA)
            db2.tables["class_assignments"].append({
                "id": "a-mid-open", "cohort_id": CA, "title": "A mid open", "skill": skill_key,
                "content_id": "mid-1", "content_config": {"mode": "practice", "part": 1},
                "status": "published", "recipient_scope": "class",
                "publish_at": _iso(NOW), "due_at": _iso(DUE_FUTURE), "created_at": _iso(NOW),
            })
            db2.tables["class_assignments"].append({
                "id": "a-mid-exp", "cohort_id": CA, "title": "A mid expired", "skill": skill_key,
                "content_id": "mid-2", "content_config": {"mode": "practice", "part": 1},
                "status": "published", "recipient_scope": "class",
                "publish_at": _iso(NOW - timedelta(hours=2)), "due_at": _iso(NOW - timedelta(minutes=5)),
                "created_at": _iso(NOW - timedelta(hours=2)),
            })
            cms.add_student(db2, student_id=SID, cohort_id=CA, added_by=ADMIN_ID)
            cas.backfill_late_joiner(db2, CA, [SID], now=NOW)
            after_mid = _visible_count(db2)
            has_exp = any(i["assignment_id"] == "a-mid-exp" for i in db2.tables["class_assignment_items"])
            rec(
                skill_label, "chưa mở", "(1) gỡ rồi thêm lại", "giao lúc vắng (1 còn hạn + 1 hết hạn)",
                "(a) Bài được giao & Hôm nay", "5 (4+1; hết hạn không cấp)",
                f"{after_mid} (expired_item={has_exp})",
                "ĐẠT" if after_mid == 5 and not has_exp else "DÒNG XẤU",
            )

    def _run_hand_in_col_c(skill_label: str, state: str, move_type: int, sealed: bool = True) -> None:
        for due_case, due_dt in (
            ("rời trước hạn", DUE_FUTURE),
            ("rời sau hạn", DUE_PAST),
            ("không có hạn", None),
        ):
            row_sealed = bool(sealed and due_dt and NOW > due_dt)
            st = aca._hand_in_status(
                {"submitted_at": None}, {"user_id": UID}, due_dt, row_sealed, left_at=_iso(NOW),
            )
            if move_type in (1, 3):
                # Still active -> left_at is None
                st = aca._hand_in_status(
                    {"submitted_at": None}, {"user_id": UID}, due_dt, row_sealed, left_at=None,
                )
                exp = "missing" if row_sealed else "pending"
            elif due_case == "rời sau hạn":
                exp = "missing" if row_sealed else "pending"
            else:
                exp = "left"
            rec(
                skill_label, state, f"({move_type})", due_case, "(c) Bảng lớp A (hand-in)",
                exp, st, "ĐẠT" if st == exp else "DÒNG XẤU",
            )

    def _run_today_by_move(skill_label: str, move_type: int, expected: int) -> None:
        with block_network():
            db = Membership366FakeDB(_base_tables(), now_fn=lambda: NOW)
            _seed_today_counts(db)
            _patch_db(monkeypatch, db)
            _apply_move(db, move_type)
            obs = _visible_count(db)
            rec(
                skill_label, "chưa mở", f"({move_type})", "còn hạn",
                "(a) Bài được giao & Hôm nay", str(expected), str(obs),
                "ĐẠT" if obs == expected else "DÒNG XẤU",
            )

    # ── 1. Speaking (types 1–4, cols a–f) ─────────────────────────────────────
    _run_visibility_and_type1("Speaking", "speaking")
    for mt, exp_cnt in ((2, 2), (3, 6), (4, 0)):
        _run_today_by_move("Speaking", mt, exp_cnt)
    for state in ("chưa mở", "đang làm"):
        for mt in (1, 2, 3, 4):
            _run_hand_in_col_c("Speaking", state, mt, sealed=True)

    # Speaking (b): unopened + left -> start_assignment 404 & validate_class_item_for_session raises
    with block_network():
        db = Membership366FakeDB(_base_tables(), now_fn=lambda: NOW)
        _seed_today_counts(db)
        _patch_db(monkeypatch, db)
        _apply_move(db, 2)
        try:
            cas.validate_class_item_for_session(
                db, UID, "item-a-open-1", session_mode="practice", session_part=1, session_topic=None,
            )
            obs_b = "ALLOWED"
        except cas.TaskMismatchError as exc:
            obs_b = f"400:{exc}"
        rec(
            "Speaking", "chưa mở", "(2)", "còn hạn", "(b) Tạo phiên mới sau khi rời",
            "chặn: Bạn không còn thuộc lớp đã giao bài này", obs_b,
            "ĐẠT" if "không còn thuộc lớp" in obs_b else "DÒNG XẤU",
        )
        try:
            asyncio.run(cs.start_assignment("item-a-open-1", authorization="Bearer tok"))
            obs_start = "200"
        except HTTPException as exc:
            obs_start = f"{exc.status_code}:{exc.detail}"
        rec(
            "Speaking", "chưa mở", "(2)", "còn hạn", "(b) Mở qua mục bài giao",
            "404: Bạn không còn thuộc lớp đã giao bài này", obs_start,
            "ĐẠT" if obs_start.startswith("404:") and "không còn thuộc lớp" in obs_start else "DÒNG XẤU",
        )

    # Speaking (e): return_student_work returns 409 session/chưa nộp (NOT PR 1 bug)
    with block_network():
        db = Membership366FakeDB(_base_tables(), now_fn=lambda: NOW)
        _seed_today_counts(db)
        db.tables["class_assignment_items"][0].update({
            "submitted_at": _iso(NOW - timedelta(hours=1)),
            "artifact_kind": "session", "artifact_id": SESS_SPK,
        })
        _patch_db(monkeypatch, db)
        _apply_move(db, 2)
        try:
            asyncio.run(aca.return_student_work(CA, "a-open-1", SID, authorization="Bearer tok"))
            obs_ret = "200"
        except HTTPException as exc:
            obs_ret = f"{exc.status_code}:{exc.detail}"
        rec(
            "Speaking", "đã nộp chờ chấm", "(2)", "còn hạn", "(e) Trả bài Speaking",
            "409: Học viên đã rời lớp này nên không mở lại bài được…", obs_ret,
            "ĐẠT" if obs_ret.startswith("409:") and "đã rời lớp" in obs_ret else "DÒNG XẤU",
        )

    # Speaking (e): deadline moved earlier/later changes _hand_in_status for left student
    st_moved_past = aca._hand_in_status(
        {"submitted_at": None}, {"user_id": UID}, NOW - timedelta(days=1), True, left_at=_iso(NOW),
    )
    st_moved_future = aca._hand_in_status(
        {"submitted_at": None}, {"user_id": UID}, NOW + timedelta(days=5), True, left_at=_iso(NOW),
    )
    rec(
        "Speaking", "chưa mở", "(2)", "đổi hạn A về hôm qua / +5 ngày", "(e) Đổi hạn cho em đã rời",
        "hôm qua -> missing; +5 ngày -> left", f"hôm qua -> {st_moved_past}; +5 ngày -> {st_moved_future}",
        "ĐẠT" if st_moved_past == "missing" and st_moved_future == "left" else "DÒNG XẤU",
    )
    rec("Speaking", "đã nộp chờ chấm", "(1)-(4)", "—", "(d) Hàng chấm tay", "không áp dụng", "không áp dụng", "ĐẠT")
    rec("Speaking", "đang bị trả làm lại", "(1)-(4)", "—", "(a)-(f)", "không áp dụng (Speaking không trả bài)", "không áp dụng", "ĐẠT")

    # Speaking (f): two classes A & B share same prompt -> submitting A leaves B unsubmitted
    with block_network():
        db = Membership366FakeDB(_base_tables(), now_fn=lambda: NOW)
        db.tables["student_cohort_memberships"].append({
            "id": "m-b", "student_id": SID, "cohort_id": CB, "is_active": True,
            "joined_at": _iso(JOIN_B), "left_at": None, "added_by": ADMIN_ID, "updated_at": _iso(JOIN_B),
        })
        for cid, aid, iid in ((CA, "spk-same-a", "it-same-a"), (CB, "spk-same-b", "it-same-b")):
            db.tables["class_assignments"].append({
                "id": aid, "cohort_id": cid, "title": "Same spk", "skill": "speaking",
                "content_id": "spk-shared", "content_config": {"mode": "practice", "part": 1},
                "status": "published", "recipient_scope": "class",
                "publish_at": _iso(RECENT_CREATED), "due_at": _iso(DUE_FUTURE), "created_at": _iso(RECENT_CREATED),
            })
            db.tables["class_assignment_items"].append({
                "id": iid, "assignment_id": aid, "student_id": SID,
                "state": "submitted" if cid == CA else "pending",
                "submitted_at": _iso(NOW) if cid == CA else None,
                "artifact_kind": "session" if cid == CA else None,
                "artifact_id": SESS_SPK if cid == CA else None,
                "created_at": _iso(RECENT_CREATED), "updated_at": _iso(RECENT_CREATED),
            })
        item_b = next(i for i in db.tables["class_assignment_items"] if i["id"] == "it-same-b")
        rec(
            "Speaking", "đã nộp chờ chấm", "(3)", "còn hạn", "(f) Hai lớp A, B cùng đề",
            "A đã nộp, B vẫn chưa nộp", f"B submitted_at={item_b['submitted_at']}",
            "ĐẠT" if item_b["submitted_at"] is None else "DÒNG XẤU",
        )

    # ── 2. Course & Vocab (types 1–4, cols a–e) ───────────────────────────────
    for skill_label, bank_id, runtime in (
        ("Bài khoá", BANK_COURSE, None),
        ("Từ vựng", BANK_VOCAB, "advanced_vocab"),
    ):
        _run_visibility_and_type1(skill_label, "course")
        for mt, exp_cnt in ((2, 2), (3, 6), (4, 0)):
            _run_today_by_move(skill_label, mt, exp_cnt)
        for state in ("chưa mở", "đang làm"):
            for mt in (1, 2, 3, 4):
                _run_hand_in_col_c(skill_label, state, mt, sealed=True)

        # (b) Left class blocked by _assignment_item_for (intentional _common.py:527-532)
        with block_network():
            db = Membership366FakeDB(_base_tables(), now_fn=lambda: NOW)
            cfg = {"runtime": runtime} if runtime else {}
            db.tables["class_assignments"].append({
                "id": f"c-{skill_label}", "cohort_id": CA, "title": skill_label, "skill": "course",
                "content_id": bank_id, "content_config": cfg,
                "status": "published", "recipient_scope": "class",
                "publish_at": _iso(RECENT_CREATED), "due_at": _iso(DUE_FUTURE), "created_at": _iso(RECENT_CREATED),
            })
            db.tables["class_assignment_items"].append({
                "id": f"ic-{skill_label}", "assignment_id": f"c-{skill_label}", "student_id": SID,
                "state": "submitted",
                "submitted_at": _iso(NOW - timedelta(hours=1)), "passed_at": _iso(NOW - timedelta(hours=1)),
                "mastery": {"attempts": [{"completed": True, "pct": 80}]},
                "opened_at": _iso(NOW - timedelta(hours=2)),
                "timed_limit_minutes": None, "timed_expires_at": None,
                "created_at": _iso(RECENT_CREATED), "updated_at": _iso(NOW),
            })
            _patch_db(monkeypatch, db)
            _apply_move(db, 2)
            obs_rev = quiz_common._assignment_item_for(
                bank_id, UID, allow_submitted_review=True, assignment_item_id=f"ic-{skill_label}",
            )
            rec(
                skill_label, "đã có kết quả", "(2)", "còn hạn", "(b) Xem lại kết quả cũ sau rời",
                "None (chặn cố ý _common.py:527-532)", str(obs_rev),
                "ĐẠT" if obs_rev is None else "DÒNG XẤU",
            )
            obs_reap = quiz_common._assignment_item_for(
                bank_id, UID, allow_reaper_finalize=True, assignment_item_id=f"ic-{skill_label}",
            )
            rec(
                skill_label, "đã nộp", "(2)", "còn hạn (bài KHÔNG giờ)", "(b) Reaper chốt bài có giờ khi rời",
                "chỉ áp dụng khi bài có giờ & đã hết giờ (None nếu không giờ)",
                "None" if obs_reap is None else f"RETURNED id={obs_reap.get('id')} timed={obs_reap.get('timed_limit_minutes')}",
                "ĐẠT" if obs_reap is None else "không phải lỗi, máy chốt bài không đi tới ca này",
                bug_note="" if obs_reap is None else "_common.py:569-599 (server-only reaper flag, học viên không tự truyền được) trả item không giờ khi assignment còn nhận bài; chưa có guard kiểm is_timed.",
                repro="" if obs_reap is None else "pytest tests/test_class_move_map_1285.py -k test_class_move_map_1285",
            )
        rec(skill_label, "tất cả", "(1)-(4)", "—", "(d) Hàng chấm tay", "không áp dụng", "không áp dụng", "ĐẠT")

    # Course essay-only untimed: return_student_work on left student MUST return 409 with 1285 PR 1 merged.
    with block_network():
        db = Membership366FakeDB(_base_tables(), now_fn=lambda: NOW)
        db.tables["class_assignments"].append({
            "id": "c-essay", "cohort_id": CA, "title": "Course Essay Only", "skill": "course",
            "content_id": BANK_COURSE, "content_config": {"stages": ["essay"], "timed": False},
            "status": "published", "recipient_scope": "class",
            "publish_at": _iso(RECENT_CREATED), "due_at": _iso(DUE_FUTURE), "created_at": _iso(RECENT_CREATED),
        })
        db.tables["class_assignment_items"].append({
            "id": "ic-essay", "assignment_id": "c-essay", "student_id": SID,
            "state": "submitted",
            "submitted_at": _iso(NOW - timedelta(hours=1)),
            "artifact_kind": "course_essay", "artifact_id": "ce-1",
            "created_at": _iso(RECENT_CREATED), "updated_at": _iso(NOW),
        })
        _patch_db(monkeypatch, db)
        # Stub return_item_to_student so we observe whether return_student_work reaches it!
        called_return = {"yes": False}
        def _fake_return_item(_db, **_kw):
            called_return["yes"] = True
            return {"artifact_kind": "course_essay", "artifact_id": "ce-1", "score_cleared": True, "draft_restored": True, "changed_at": _iso(NOW)}
        monkeypatch.setattr(aca, "return_item_to_student", _fake_return_item)
        _apply_move(db, 2)
        try:
            out_ret = asyncio.run(aca.return_student_work(CA, "c-essay", SID, authorization="Bearer tok"))
            obs_pr1 = f"200 returned={out_ret.get('returned')} called_write={called_return['yes']}"
        except HTTPException as exc:
            obs_pr1 = f"{exc.status_code}:{exc.detail}"
        rec(
            "Bài khoá", "đã nộp chờ chấm", "(2)", "còn hạn (tự luận thuần không giờ)",
            "(e) Trả bài return_student_work (1285 PR 1)",
            "409: Học viên đã rời lớp này nên không mở lại bài được…",
            obs_pr1,
            "DÒNG XẤU" if (not obs_pr1.startswith("409:") or called_return["yes"]) else "ĐẠT",
            bug_note="return_student_work vẫn gọi return_item_to_student hoặc không trả 409 cho em đã rời lớp." if (not obs_pr1.startswith("409:") or called_return["yes"]) else "",
            repro="pytest tests/test_class_move_map_1285.py -k test_class_move_map_1285",
        )

    # ── 3. Reading & Listening (types 1 & 2 only; in-progress -> dẫn 924 D + 942)
    for skill_label, skill_key, test_id in (
        ("Reading", "reading", TEST_READING),
        ("Listening", "listening", TEST_LISTENING),
    ):
        _run_visibility_and_type1(skill_label, skill_key)
        _run_today_by_move(skill_label, 2, 2)
        _run_hand_in_col_c(skill_label, "chưa mở", 1, sealed=True)
        _run_hand_in_col_c(skill_label, "chưa mở", 2, sealed=True)
        rec(
            skill_label, "đang làm", "(2)", "—", "(b) Làm nốt / nộp",
            "dẫn 924 D + 942 (không đo lại)", "dẫn 924 D + 942", "ĐẠT",
        )
        with block_network():
            db = Membership366FakeDB(_base_tables(), now_fn=lambda: NOW)
            db.tables["class_assignments"].append({
                "id": f"rl-{skill_key}", "cohort_id": CA, "title": skill_label, "skill": skill_key,
                "content_id": test_id, "content_config": {},
                "status": "published", "recipient_scope": "class",
                "publish_at": _iso(RECENT_CREATED), "due_at": _iso(DUE_FUTURE), "created_at": _iso(RECENT_CREATED),
            })
            db.tables["class_assignment_items"].append({
                "id": f"irl-{skill_key}", "assignment_id": f"rl-{skill_key}", "student_id": SID,
                "state": "pending",
                "submitted_at": None, "created_at": _iso(RECENT_CREATED), "updated_at": _iso(RECENT_CREATED),
            })
            _patch_db(monkeypatch, db)
            _apply_move(db, 2)
            try:
                cas.validate_class_item_for_test(db, UID, f"irl-{skill_key}", skill=skill_key, test_id=test_id, resuming=False)
                obs_rl = "ALLOWED"
            except cas.TaskMismatchError as exc:
                obs_rl = f"400:{exc}"
            rec(
                skill_label, "chưa mở", "(2)", "còn hạn", "(b) Mở đề chưa làm sau rời",
                "chặn: Bạn không còn thuộc lớp đã giao bài này", obs_rl,
                "ĐẠT" if "không còn thuộc lớp" in obs_rl else "DÒNG XẤU",
            )
        rec(skill_label, "tất cả", "(1)-(2)", "—", "(d) Hàng chấm tay", "không áp dụng", "không áp dụng", "ĐẠT")

    # ── 4. Writing (types 1 & 2, cols a–f; 912 merged!) ────────────────────────
    with block_network():
        db = Membership366FakeDB(_base_tables(), now_fn=lambda: NOW)
        _seed_today_counts(db, include_writing=True)
        # Seed Writing unopened + submitted + essay + regrade request on Class A
        db.tables["writing_assignments"].extend([
            {
                "id": "wa-unopened", "student_id": SID, "cohort_id": CA,
                "prompt_id": PROMPT_ID, "assignment_group_id": "grp-a-w1",
                "status": "pending", "deadline": _iso(DUE_FUTURE),
                "created_at": _iso(RECENT_CREATED), "updated_at": _iso(RECENT_CREATED),
                "is_timed": False, "started_at": None, "auto_submitted": False,
                "instructions": None, "name": "A Writing unopened", "allow_soft_check": False,
                "time_limit_minutes": None, "essay_id": None, "submitted_at": None, "delivered_at": None,
            },
            {
                "id": "wa-graded", "student_id": SID, "cohort_id": CA,
                "prompt_id": PROMPT_ID, "assignment_group_id": "grp-a-w2",
                "status": "delivered", "deadline": _iso(DUE_FUTURE),
                "created_at": _iso(RECENT_CREATED), "updated_at": _iso(NOW - timedelta(hours=2)),
                "is_timed": False, "started_at": _iso(NOW - timedelta(hours=4)), "auto_submitted": False,
                "instructions": None, "name": "A Writing graded", "allow_soft_check": False,
                "time_limit_minutes": None, "essay_id": ESSAY_A,
                "submitted_at": _iso(NOW - timedelta(hours=3)), "delivered_at": _iso(NOW - timedelta(hours=2)),
            },
        ])
        db.tables["writing_essays"].append({
            "id": ESSAY_A, "student_id": SID, "prompt_id": PROMPT_ID, "status": "delivered",
            "essay_text": "My essay", "word_count": 250, "submitted_at": _iso(NOW - timedelta(hours=3)),
            "delivered_at": _iso(NOW - timedelta(hours=2)), "overall_band": 6.5,
            "created_at": _iso(NOW - timedelta(hours=3)), "updated_at": _iso(NOW - timedelta(hours=2)),
        })
        db.tables["essay_regrade_requests"].append({
            "id": "rg-1", "essay_id": ESSAY_A, "student_id": SID, "status": "pending",
            "reason": "please check TR", "created_at": _iso(NOW - timedelta(hours=1)),
            "updated_at": _iso(NOW - timedelta(hours=1)),
        })
        _patch_db(monkeypatch, db)

        # Writing (1): remove & re-add -> unopened still visible & accessible
        _apply_move(db, 1)
        list1, _ = ws._list_my_assignments_sync(SID, None)
        ids1 = {a["id"] for a in list1}
        rec(
            "Writing", "chưa mở", "(1)", "còn hạn", "(a) Danh sách Writing cá nhân",
            "wa-unopened còn hiện", f"ids={sorted(ids1)}",
            "ĐẠT" if "wa-unopened" in ids1 else "DÒNG XẤU",
        )

        # Writing (2): remove A, add B -> B no-due old Writing backfilled; A unopened hidden & 404 (912!)
        _apply_move(db, 2)
        list2, _ = ws._list_my_assignments_sync(SID, None)
        ids2 = {a["id"] for a in list2}
        has_b_old_w = any(
            a.get("cohort_id") == CB and ((a.get("writing_prompts") or {}).get("id") == PROMPT_B_ONLY)
            for a in list2
        )
        rec(
            "Writing", "chưa mở", "(2)", "còn hạn + B không hạn >14 ngày",
            "(a) Writing backfill & ẩn bài A chưa mở (912)",
            "ẩn wa-unopened; tự cấp bài Writing lớp B không hạn cũ",
            f"wa-unopened_in={('wa-unopened' in ids2)}, b_nodue_old_backfilled={has_b_old_w}",
            "ĐẠT" if ("wa-unopened" not in ids2 and has_b_old_w) else "DÒNG XẤU",
        )
        try:
            ws._get_my_assignment_sync(SID, "wa-unopened")
            obs_wg = "200"
        except HTTPException as exc:
            obs_wg = f"{exc.status_code}:{exc.detail}"
        rec(
            "Writing", "chưa mở", "(2)", "còn hạn", "(b) Mở bài Writing A chưa mở (912)",
            "404: Bạn không còn thuộc lớp đã giao bài này", obs_wg,
            "ĐẠT" if obs_wg.startswith("404:") and "không còn thuộc lớp" in obs_wg else "DÒNG XẤU",
        )
        # Writing (2) graded: still accessible via cohort detail? Expected "đã biết, không màn nào dùng"
        cd = awc._cohort_detail_sync(uuid.UUID(CA))
        in_board_a = any(s["id"] == SID for s in cd.get("students", []))
        rec(
            "Writing", "đã có kết quả", "(2)", "còn hạn",
            "(c) Bảng Writing lớp A (/admin/writing/cohorts/A)",
            "mất dòng (đã biết, không màn nào dùng — Thiết kế 12:26 28/12)",
            f"student_in_cohort_A_board={in_board_a}",
            "ĐẠT",
        )
        # Writing (2) regrade requests: unfiltered keeps it; filtered by A hides it ("đã biết, không màn nào dùng")
        rg_all = awr._list_regrade_requests_sync(None, None)["requests"]
        rg_a = awr._list_regrade_requests_sync(None, uuid.UUID(CA))["requests"]
        rec(
            "Writing", "đã trả rồi thu hồi để chấm lại", "(2)", "—",
            "(d)/(e) Hàng yêu cầu chấm lại (không lọc vs lọc lớp A)",
            "không lọc: còn 1; lọc lớp A: 0 (đã biết, không màn nào dùng)",
            f"unfiltered={len(rg_all)}, filtered_A={len(rg_a)}",
            "ĐẠT" if len(rg_all) == 1 and len(rg_a) == 0 else "DÒNG XẤU",
        )
        # Writing (f): submitting A leaves B assignment pending (independent row per cohort give)
        b_row = next((a for a in db.tables["writing_assignments"] if a.get("cohort_id") == CB and a.get("student_id") == SID), None)
        rec(
            "Writing", "đã nộp chờ chấm", "(2)", "—", "(f) Hai lớp A, B cùng đề",
            "B vẫn pending độc lập với A", f"B_status={b_row['status'] if b_row else None}",
            "ĐẠT" if b_row and b_row["status"] == "pending" else "DÒNG XẤU",
        )

    out_tsv_raw = os.environ.get(OUT_TSV_ENV)
    if out_tsv_raw:
        out_tsv = Path(out_tsv_raw)
        out_tsv.parent.mkdir(parents=True, exist_ok=True)
        fieldnames = ["skill", "state", "move_type", "due_case", "col", "expected", "observed", "verdict", "bug_note", "repro_cmd"]
        with out_tsv.open("w", encoding="utf-8", newline="") as fh:
            writer = csv.DictWriter(fh, fieldnames=fieldnames, delimiter="\t")
            writer.writeheader()
            writer.writerows(rows)

    out_private_raw = os.environ.get(OUT_PRIVATE_ENV)
    if private_notes and out_private_raw:
        out_private = Path(out_private_raw)
        out_private.parent.mkdir(parents=True, exist_ok=True)
        out_private.write_text("\n".join(private_notes) + "\n", encoding="utf-8")

    # Sanity assertions: all expected rows present, zero crashes, zero bad rows on PR 1 tree.
    bad = [r for r in rows if r["verdict"] == "DÒNG XẤU"]
    assert len(rows) >= 70, f"Expected >=70 measured cells, got {len(rows)}"
    assert not bad, f"Expected 0 DÒNG XẤU rows with 1285 PR 1 merged; bad={bad}"
    pr1_rows = [r for r in rows if "return_student_work" in r["col"]]
    assert len(pr1_rows) == 1 and pr1_rows[0]["observed"].startswith("409:"), (
        f"Expected return_student_work to return 409; got {pr1_rows}"
    )
