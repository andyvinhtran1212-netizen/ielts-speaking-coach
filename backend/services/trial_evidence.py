"""FREETRIAL-0047 T001 (SA N21, N27): the reviewed evidence snapshot.

The view ``trial_private.v_user_activation_evidence`` (migration 371) lists, by
hand, the tables that only an activated account can write. This module is the
reviewable copy of that list plus the exempt routes it was reviewed against.
``tests/test_trial_evidence.py`` keeps the three in step: a new activation-exempt
route, or a table written by one, must be reviewed here before it can pass.
"""
from __future__ import annotations

# Tables the view reads. ``users`` is read by condition (is_active, access code,
# permissions, suspension, staff role), ``reading_test_attempts`` only where
# ``share_token IS NULL``.
EVIDENCE_ALLOWLIST_TABLES: frozenset[str] = frozenset({
    "user_code_assignments",
    "access_codes",
    "access_code_audit",
    "staff_security_audit",
    "students",
    "student_cohort_memberships",
    "class_assignment_items",
    "writing_essays",
    "writing_drafts",
    "writing_assignments",
    "essay_regrade_requests",
    "sessions",
    "quiz_sessions",
    "quiz_attempts",
    "vocabulary_exercise_attempts",
    "vocabulary_set_sessions",
    "vocab_unit_attempts",
    "advanced_vocab_question_attempts",
    "flashcard_reviews",
    "reading_test_attempts",
    "listening_test_attempts",
    "listening_attempts",
    "listening_sessions",
    "exam_attempts",
    "mock_exam_sittings",
    "mock_exam_assignments",
    "dictation_sessions",
    "grammar_diagnostic_sessions",
    "grammar_lesson_attempts",
    "course_writing_submissions",
    "course_section_submissions",
    "course_pronunciation_submissions",
    "users",
})

# Tables an account that was never activated can write through an exempt route,
# or that the trial path itself writes. They are never evidence.
EVIDENCE_EXCLUDED_TABLES: frozenset[str] = frozenset({
    "analytics_events", "error_logs", "user_feedback", "activation_attempts",
    "trial_accounts", "trial_usage", "trial_rate_events", "trial_writing_submissions",
    "trial_speaking_results", "trial_captcha_tokens", "trial_email_tombstones",
    "ai_usage_logs", "ai_budget_reservations", "grading_attempts",
    "enrollment_orders", "account_deletion_requests", "account_data_exports",
    "learner_active_sessions", "course_open_alerts", "course_open_alert_attempts",
    "contact_messages", "teacher_resource_opens",
})

# Exempt routes reviewed for this snapshot (origin/staging d053657e). T013 adds the
# /api/trial/* pairs and must extend this set in the same change.
REVIEWED_EXEMPT_ROUTES: frozenset[tuple[str, str]] = frozenset({
    ("DELETE", "/api/courses/{slug}/open-alerts"),
    ("DELETE", "/api/library/me/marks/{shelf}/{kind}"),
    ("GET", "/api/account/data-export"),
    ("GET", "/api/account/data-export/{export_id}/download"),
    ("GET", "/api/account/deletion-request"),
    ("GET", "/api/account/login-events"),
    ("GET", "/api/account/session/status"),
    ("GET", "/api/trial/status"),
    ("GET", "/api/courses"),
    ("GET", "/api/courses/{slug}"),
    ("GET", "/api/courses/{slug}/preview/{lesson_code}"),
    ("GET", "/api/enrollment-orders/me"),
    ("GET", "/api/enrollment-orders/{order_code}"),
    ("GET", "/api/grammar/article/{category}/{slug}"),
    ("GET", "/api/grammar/article/{category}/{slug}/exercise"),
    ("GET", "/api/grammar/categories"),
    ("GET", "/api/grammar/category/{slug}"),
    ("GET", "/api/grammar/compare/{slug}"),
    ("GET", "/api/grammar/exercises"),
    ("GET", "/api/grammar/groups"),
    ("GET", "/api/grammar/home"),
    ("GET", "/api/grammar/roadmap/{slug}"),
    ("GET", "/api/grammar/search"),
    ("GET", "/api/library/me/marks"),
    ("GET", "/api/library/media/{shelf}/{key}/{asset}"),
    ("GET", "/api/library/speaking"),
    ("GET", "/api/library/speaking/index"),
    ("GET", "/api/library/speaking/{slug}"),
    ("GET", "/api/library/summary"),
    ("GET", "/api/library/writing-guides"),
    ("GET", "/api/library/writing-guides/index"),
    ("GET", "/api/library/writing-guides/{slug}"),
    ("GET", "/api/library/writing-samples"),
    ("GET", "/api/library/writing-samples/index"),
    ("GET", "/api/library/writing-samples/{slug}"),
    ("GET", "/api/me/courses"),
    ("GET", "/api/teacher-resources"),
    ("POST", "/api/teacher-resources/{resource_id}/files/{kind}/open"),
    ("GET", "/api/me/credits"),
    ("GET", "/api/me/credits/summary"),
    ("GET", "/api/me/open-alerts"),
    ("GET", "/api/public-stats"),
    ("GET", "/api/public/site-info"),
    ("GET", "/api/reading/test/attempts/{attempt_id}/review"),
    ("GET", "/api/reading/test/attempts/{attempt_id}/review-flags"),
    ("GET", "/api/reading/test/share/{share_token}/boot"),
    ("GET", "/api/student/today"),
    ("GET", "/api/vocabulary/articles"),
    ("GET", "/api/vocabulary/articles/{category}/{slug}"),
    ("GET", "/api/vocabulary/categories"),
    ("GET", "/api/vocabulary/categories/{category}/cards"),
    ("GET", "/api/vocabulary/directory"),
    ("GET", "/api/vocabulary/exam"),
    ("GET", "/api/vocabulary/exam/{list_slug}/cards"),
    ("GET", "/api/vocabulary/pathways"),
    ("GET", "/api/vocabulary/search"),
    ("GET", "/api/vocabulary/units"),
    ("GET", "/api/vocabulary/units/{unit_slug}"),
    ("GET", "/api/writing/prompt-bank"),
    ("GET", "/auth/check-active"),
    ("GET", "/auth/me"),
    ("GET", "/auth/profile"),
    ("GET", "/health"),
    ("GET", "/health/async-db"),
    ("GET", "/health/grammar-check"),
    ("GET", "/health/quiz-write"),
    ("GET", "/health/ready"),
    ("GET", "/health/runtime"),
    ("GET", "/sitemap-grammar.xml"),
    ("PATCH", "/api/library/me/marks/{shelf}/{kind}"),
    ("PATCH", "/api/reading/test/attempts/{attempt_id}/answers"),
    ("PATCH", "/api/reading/test/attempts/{attempt_id}/review-flags"),
    ("PATCH", "/auth/profile"),
    ("POST", "/api/account/data-export"),
    ("POST", "/api/account/deletion-request"),
    ("POST", "/api/account/deletion-request/cancel"),
    ("POST", "/api/account/session/claim"),
    ("POST", "/api/account/sessions/revoke-all"),
    ("POST", "/api/analytics/events"),
    ("POST", "/api/courses/{slug}/open-alerts"),
    ("POST", "/api/enrollment-orders"),
    ("POST", "/api/enrollment-orders/{order_code}/cancel"),
    ("POST", "/api/enrollment-orders/{order_code}/report-transfer"),
    ("POST", "/api/enrollment-orders/{order_code}/supplement"),
    ("POST", "/api/error-logs"),
    ("POST", "/api/feedback"),
    ("POST", "/api/reading/test/attempts/{attempt_id}/renderer-affinity"),
    ("POST", "/api/reading/test/attempts/{attempt_id}/submit"),
    ("POST", "/api/reading/test/share/{share_token}/attempts"),
    ("POST", "/api/contact"),
    ("POST", "/auth/activate"),
})

# Allowlisted tables the view reads only for the rows that prove activation. An
# exempt route may write these tables, but only rows the view filters out
# (rejected attempts record a target user without activating anyone).
EVIDENCE_FILTERED_TABLES: dict[str, frozenset[str]] = {
    "access_code_audit": frozenset({
        "promote_role_rejected", "enroll_reassign_rejected", "enroll_rejected_cohort_archived"}),
}

# Exempt routes that write, and the tables they write (reviewed). A route not
# listed here only reads, or writes the caller's own account bookkeeping outside
# the evidence tables; the reviewer of a new route lists it here.
EXEMPT_ROUTE_WRITES: dict[tuple[str, str], frozenset[str]] = {
    ("POST", "/api/error-logs"): frozenset({"error_logs"}),
    ("POST", "/api/analytics/events"): frozenset({"analytics_events"}),
    ("POST", "/api/feedback"): frozenset({"user_feedback"}),
    ("POST", "/auth/activate"): frozenset({"activation_attempts", "access_code_audit"}),
    ("POST", "/api/contact"): frozenset({"contact_messages"}),
    ("POST", "/api/teacher-resources/{resource_id}/files/{kind}/open"): frozenset({"teacher_resource_opens"}),
    ("POST", "/api/enrollment-orders"): frozenset({"enrollment_orders"}),
    ("POST", "/api/account/deletion-request"): frozenset({"account_deletion_requests"}),
    ("POST", "/api/account/data-export"): frozenset({"account_data_exports"}),
    ("POST", "/api/account/session/claim"): frozenset({"learner_active_sessions"}),
}
