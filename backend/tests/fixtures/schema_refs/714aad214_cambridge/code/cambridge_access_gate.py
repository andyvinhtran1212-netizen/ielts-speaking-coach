"""Verbatim excerpt from 714aad2146b521fbdfb1444beac7481695435037:backend/services/cambridge_access_gate.py
(lines 121-141, 2026-12-17 503 incident where students.is_active did not exist in migrations)."""


def learner_cambridge_cohort_status(db, user_id: str | None):
    if not user_id:
        return "outside"
    students = (
        db.table("students")
        .select("id,cohort_id,is_active,archived_at")
        .eq("user_id", str(user_id))
        .execute()
        .data
    ) or []
    return "active" if students else "outside"
