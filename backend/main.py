import asyncio
import logging
import math
import os
import re
import sys
from contextlib import asynccontextmanager
from time import monotonic, perf_counter

# listening-fulltest-md-import hotfix — force UTF-8 stdio. Railway/Nixpacks can
# launch Python with an ASCII locale (UTF-8 Mode OFF → sys.stdout.encoding ==
# 'ascii'); under it ANY print()/stdout write of non-ASCII (e.g. Vietnamese
# chữa-bài content flowing through a library that prints, or a stdout log) raises
# `UnicodeEncodeError: 'ascii' codec can't encode …` and bubbles to a 500. This
# was the prod-only failure of POST /admin/listening/import-fulltest/commit
# (every local path passed; httpx bodies/headers are utf-8 either way — only the
# ASCII stdout differed). Reconfiguring here makes stdout/stderr utf-8 regardless
# of locale; PYTHONUTF8=1 (deploy env) covers locale-based encodes too.
for _std in (sys.stdout, sys.stderr):
    try:
        _std.reconfigure(encoding="utf-8", errors="backslashreplace")
    except Exception:        # pragma: no cover — non-reconfigurable stream
        pass

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from starlette.exceptions import HTTPException as StarletteHTTPException
from services.errors import safe_detail, GENERIC_MESSAGE
from config import settings
from database import supabase_admin
from routers.auth import get_supabase_user, router as auth_router
from routers.account_session import router as account_session_router
from services.activation_gate import require_active_learner
from services.api_docs import api_docs_kwargs
from services.cors_policy import allowed_origins as cors_allowed_origins
from routers.mock_attempt_flags import router as mock_attempt_flags_router
from services.server_timing import (
    format_header as format_server_timing_header,
    install_supabase_timing,
    reset_request as reset_server_timing_request,
    start_request as start_server_timing_request,
)
from routers.sessions import router as sessions_router
from routers.courses_public import router as courses_public_router
from routers.course_learner import router as course_learner_router
from routers.me_access import router as me_access_router
from routers.enrollment import router as enrollment_router
from routers.account_data import router as account_data_router
from routers.admin_commerce import router as admin_commerce_router
from routers.questions import router as questions_router
from routers.grading import router as grading_router
from routers.tts import router as tts_router
from routers.export import router as export_router
from routers.admin import router as admin_router
from routers.admin_core_attempt_evidence import router as admin_core_attempt_evidence_router
from routers.admin_staff_security import router as admin_staff_security_router
from services.core_operation_correlation import HEADER_NAME as CORE_OPERATION_HEADER, operation_hint_scope
from services.request_context import request_id_scope
from routers.cohorts import instructor_router as cohorts_instructor_router, router as cohorts_router
from routers.admin_courses import router as admin_courses_router
from routers.admin_class_lessons import router as admin_class_lessons_router
from routers.admin_course_lessons import router as admin_course_lessons_router
from routers.admin_class_assignments import router as admin_class_assignments_router
from routers.class_student import router as class_student_router
from routers.advanced_vocab import (
    router as advanced_vocab_router,
    admin_router as admin_advanced_vocab_router,
)
from routers.error_logs import router as error_logs_router
from routers.admin_flags import router as admin_flags_router
from routers.admin_settings import router as admin_settings_router
from routers.admin_library import router as admin_library_router
from routers.admin_learners import router as admin_learners_router
from routers.admin_speaking_mock_queue import router as admin_speaking_mock_queue_router
from routers.admin_search import router as admin_search_router
from routers.admin_attention import router as admin_attention_router
from routers.admin_incidents import router as admin_incidents_router
from routers.admin_learner_profile import router as admin_learner_profile_router
from routers.admin_care_notes import router as admin_care_notes_router
from routers.admin_overview import router as admin_overview_router
from routers.admin_exam_rooms import router as admin_exam_rooms_router
from routers.admin_ai import router as admin_ai_router
from routers.admin_writing import router as admin_writing_router
from routers.admin_writing_prompts import router as admin_writing_prompts_router
from routers.admin_writing_tips import router as admin_writing_tips_router
from routers.admin_writing_tips import content_router as admin_writing_content_router
from routers.admin_writing_cohorts import router as admin_writing_cohorts_router
from routers.admin_writing_regrade import router as admin_writing_regrade_router
from routers.admin_writing_assignments import router as admin_writing_assignments_router
from routers.admin_instructor_queue import router as admin_instructor_router
from routers.instructor import router as instructor_router
from routers.admin_instructors import router as admin_instructors_router
from routers.admin_students import router as admin_students_router
from routers.writing_student import router as writing_student_router
from routers.grammar import router as grammar_router
from routers.grammar_diagnostic import router as grammar_diagnostic_router
from routers.admin_grammar_diagnostic import router as admin_grammar_diagnostic_router
from routers.grammar_lesson import router as grammar_lesson_router
from routers.admin_grammar_lesson import router as admin_grammar_lesson_router
from routers.pronunciation import router as pronunciation_router
from routers.sitemap import router as sitemap_router
from routers.site_info import router as site_info_router
from routers.vocabulary import router as vocabulary_router
from routers.vocab_units import router as vocab_units_router
from routers.analytics import router as analytics_router
from routers.vocabulary_bank import router as vocabulary_bank_router
from routers.exercises import (
    user_router as exercises_user_router,
    admin_router as exercises_admin_router,
)
from routers.flashcards import user_router as flashcards_user_router
from routers.listening import (
    user_router as listening_user_router,
    admin_router as listening_admin_router,
)
from routers.listening_source_collection import router as listening_source_collection_router
from routers.health import router as health_router
from routers.dashboard import router as dashboard_router
from routers.student_home import router as student_home_router
from routers.admin_reading import router as admin_reading_content_router
from routers.admin_reading import questions_router as admin_reading_questions_router
from routers.admin_vocab import router as admin_vocab_content_router
from routers.vocabulary_sets import router as vocabulary_sets_router, admin_router as admin_vocabulary_sets_router
from routers.admin_topics import router as admin_topics_router
from routers.admin_quiz import router as admin_quiz_router
from routers.quiz import router as quiz_player_router
from routers.course_pronunciation import router as course_pronunciation_router
from routers.reading_student import router as reading_student_router
from routers.feedback import router as feedback_router
from routers.review_notes import router as review_notes_router
from routers.contact import router as contact_router
from routers.trial import router as trial_router
from routers.course_open_alerts import router as course_open_alerts_router
from routers.kp import router as kp_router
from routers.exams import router as exams_router
from routers.admin_exams import router as admin_exams_router
from routers.mock_exams import router as mock_exams_router
from routers.library import router as library_router
from routers.admin_exam_content import router as admin_exam_content_router
from routers.admin_mock_exams import router as admin_mock_exams_router
from routers.admin_mock_reviews import router as admin_mock_reviews_router
from routers.mock_corrections import (
    router as mock_corrections_router,
    admin_router as admin_mock_corrections_router,
)
from routers.speaking_insights import router as speaking_insights_router

# Configure logging to emit INFO+ to stdout (Railway captures stdout).
# Sprint 6.6: backend never called basicConfig before, so Python defaulted
# to WARNING — silencing every Sprint 6.5 matcher_match / anchor_resolve
# / grammar_recommendations_built diagnostic. force=True overrides
# uvicorn's pre-installed handlers so this config wins regardless of
# import order.
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s [%(levelname)s] %(name)s: %(message)s',
    handlers=[logging.StreamHandler(sys.stdout)],
    force=True,
)

# Starlette re-raises after our 500 handler; uvicorn logs that exception again.
from services.errors import ValidationLogFilter

logging.getLogger("uvicorn.error").addFilter(ValidationLogFilter())

# Reduce noise from common libraries (keep our app at INFO).
logging.getLogger("uvicorn.access").setLevel(logging.INFO)
from services.log_redaction import AccessLogRedactionFilter

logging.getLogger("uvicorn.access").addFilter(AccessLogRedactionFilter())
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)
logging.getLogger("urllib3").setLevel(logging.WARNING)

# Fixed name, not __name__: LOG_CAPTURE_LOGGERS (services/sentry_setup.py)
# matches "main", which __name__ only gives when started as "main:app" (PC-J610).
logger = logging.getLogger("main")
install_supabase_timing()

# PC-J597: no-op unless SENTRY_DSN is set; scrubbing in services/sentry_setup.py.
from services.sentry_setup import init_sentry, mark_handled as mark_sentry_handled

init_sentry(settings.SENTRY_DSN, pseudonym_key=settings.SENTRY_PSEUDONYM_KEY)

# /openapi.json, /docs, /docs/oauth2-redirect and /redoc are closed (404)
# unless ENABLE_API_DOCS is truthy — local development only. app.openapi()
# still builds the full schema for CI drift checks. See services/api_docs.py.
@asynccontextmanager
async def lifespan(_app: FastAPI):
    # H85: replaces the deprecated startup/shutdown event decorators.
    # The two bodies (startup_event / shutdown_event, defined below) are
    # unchanged and run in the same order: startup, serve, shutdown. They are
    # looked up when the lifespan runs, so they may be defined after ``app``.
    await startup_event()
    yield
    await shutdown_event()


app = FastAPI(
    title="IELTS Speaking Coach",
    version="1.0.0",
    lifespan=lifespan,
    **api_docs_kwargs(settings.ENABLE_API_DOCS),
)

# Exact, per-deployment allowlist (F11 + follow-up): production, staging and
# local development each accept only their own origins, and localhost is never
# allowed in production. Tier resolution and the lists live in
# services/cors_policy.py. No regex: a new frontend host must be added there
# explicitly. Generated *.vercel.app previews stay rejected by design (plan §7.1).
origins = cors_allowed_origins(
    settings.ENVIRONMENT,
    os.environ.get("RAILWAY_ENVIRONMENT_NAME"),
    settings.CORS_ALLOW_LOCALHOST,
)
logger.info("[cors] allowed origins: %s", ", ".join(origins) or "(none)")

# ONE definition, used by the CORSMiddleware below AND by the unhandled-exception
# handler. They were separate, and the handler simply had no methods/headers —
# which is how a 500 on a preflight came out as "method not allowed" (see
# _cors_headers_for_origin).
_CORS_METHODS = ["GET", "POST", "PATCH", "DELETE", "OPTIONS"]
# NB: beyond Authorization/Content-Type, the app sends X-Reading-Password /
# X-Reading-Anon (reading lock + share-link flows) and X-Request-ID
# (error-reporter). They MUST stay allowed or those flows' CORS preflight breaks.
_CORS_HEADERS = ["Authorization", "Content-Type",
                 "X-Reading-Password", "X-Reading-Anon", "X-Request-ID", CORE_OPERATION_HEADER,
                 "X-Show-Test-Data"]


def _cors_headers_for_origin(origin: str | None) -> dict:
    """CORS headers to attach to a response when the request Origin is allowed —
    reuses the SAME allowlist as the CORSMiddleware below (no duplication).

    Used by the unhandled-exception handler: an unhandled 500 unwinds OUTSIDE the
    CORSMiddleware (ServerErrorMiddleware is outermost), so its response would have
    NO Access-Control-Allow-Origin and the browser masks the real status as a
    generic CORS error (the failure mode that hid the compose-500). Attaching ACAO
    here lets the true 500 surface in the console.

    ALSO CARRIES METHODS/HEADERS, and that is not cosmetic. A 500 can land on a
    PREFLIGHT (OPTIONS) too, and a preflight answered with Allow-Origin but no
    Allow-Methods is read by the browser as "that method is not allowed" — the
    literal message a student hit in production on 2026-07-26:

        Method PATCH is not allowed by Access-Control-Allow-Methods
        in preflight response

    Every Listening/Reading answer save is a PATCH, so the browser blocked all of
    them BEFORE they left the machine: nothing reached the server, nothing was
    logged, and the student sat two full sections that were graded 0. Writing
    survived only because it is a POST. Repeating the middleware's own answer
    here keeps a failed preflight from mutating into a false "method not allowed".

    SECURITY: only echo an ALLOWED origin — never reflect an arbitrary one. Returns
    {} for a missing / non-allowed origin.
    """
    if origin and origin in origins:
        return {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Credentials": "true",
            "Access-Control-Allow-Methods": ", ".join(_CORS_METHODS),
            "Access-Control-Allow-Headers": ", ".join(_CORS_HEADERS),
            "Vary": "Origin",
        }
    return {}


from services.request_safety import RequestSafetyMiddleware

# Register inside CORS so even early 413/429 responses are browser-readable.
app.add_middleware(RequestSafetyMiddleware)

app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=True,
    # C-4.2 hardening — tighten from "*" to the methods/headers the app actually
    # uses (exact per-deployment origin allowlist + credentials; see above).
    allow_methods=_CORS_METHODS,
    allow_headers=_CORS_HEADERS,
    # Cache the CORS preflight (OPTIONS) response. Without this the browser
    # issues a fresh preflight before every authenticated request, which on
    # Railway adds ~300-500ms × N endpoints to first paint.
    #
    # 7200, NOT 86400. The old value came with the note "86400 is the maximum
    # Chromium honours" — that is simply wrong: Chromium caps
    # Access-Control-Max-Age at 7200 SECONDS (2 hours). Firefox caps at 86400
    # and Safari far lower, so 86400 bought nothing on the browser almost every
    # student uses, while making a BAD preflight — from any cause — stick to a
    # Firefox user's browser for a full day with no way for them to recover.
    # A student who loses their preflight loses every PATCH, i.e. every answer
    # they type (prod, 2026-07-26). Two hours is what Chrome actually gives us
    # and is a blast radius an exam can survive.
    max_age=7200,
)

# W-03 — every LEARNER router runs the activation gate (users.is_active).
# Exemptions (activation bootstrap, public content, share links, probes) and
# the staff-path skip live in ONE place: services/activation_gate.py.
# tests/test_activation_gate_inventory.py fails if a learner route is neither
# gated nor explicitly exempt. Staff-only routers keep their own role guards.
_ACTIVE_LEARNER = [Depends(require_active_learner)]

app.include_router(auth_router, dependencies=_ACTIVE_LEARNER)
app.include_router(account_session_router, dependencies=_ACTIVE_LEARNER)  # COURSEACCESS-0055 T009 (exempt routes)
app.include_router(sessions_router, dependencies=_ACTIVE_LEARNER)
app.include_router(questions_router, dependencies=_ACTIVE_LEARNER)

# OFFICIAL grading route: POST /sessions/{id}/responses
#   → full pipeline: Whisper STT + Claude grading, returns band scores + feedback
app.include_router(grading_router, dependencies=_ACTIVE_LEARNER)
app.include_router(tts_router, dependencies=_ACTIVE_LEARNER)
# PDF export (GET /sessions/{id}/export/pdf) — ReportLab, pure Python, zero
# system deps (fonts-dejavu-core via nixpacks.toml). Works on Railway.
app.include_router(export_router, dependencies=_ACTIVE_LEARNER)
app.include_router(admin_router)
app.include_router(admin_core_attempt_evidence_router)
app.include_router(admin_staff_security_router)   # ADMINAAL2-0032 T006
app.include_router(cohorts_router)
app.include_router(cohorts_instructor_router)
app.include_router(admin_courses_router)
app.include_router(admin_commerce_router)
app.include_router(admin_class_lessons_router)
app.include_router(admin_course_lessons_router)
app.include_router(admin_class_assignments_router)
app.include_router(grammar_lesson_router, dependencies=_ACTIVE_LEARNER)
app.include_router(admin_grammar_lesson_router)
app.include_router(class_student_router, dependencies=_ACTIVE_LEARNER)
app.include_router(advanced_vocab_router, dependencies=_ACTIVE_LEARNER)
app.include_router(admin_advanced_vocab_router)
app.include_router(error_logs_router)
app.include_router(admin_flags_router)
app.include_router(admin_settings_router)
app.include_router(admin_library_router)  # LIBRARY-0061 T020 (G06-T20)
app.include_router(admin_learners_router)
app.include_router(admin_speaking_mock_queue_router)
app.include_router(admin_search_router)
app.include_router(admin_attention_router)
app.include_router(admin_incidents_router)
app.include_router(admin_learner_profile_router)
app.include_router(admin_care_notes_router)
app.include_router(admin_overview_router)
app.include_router(admin_exam_rooms_router)
app.include_router(admin_ai_router)
app.include_router(admin_writing_router)
app.include_router(admin_writing_prompts_router)
app.include_router(admin_writing_tips_router)
app.include_router(admin_writing_content_router)
app.include_router(admin_writing_cohorts_router)
app.include_router(admin_writing_regrade_router)
app.include_router(admin_writing_assignments_router)
app.include_router(admin_instructor_router)
app.include_router(instructor_router)
app.include_router(admin_instructors_router)
app.include_router(admin_students_router)
app.include_router(writing_student_router, dependencies=_ACTIVE_LEARNER)
app.include_router(courses_public_router, dependencies=_ACTIVE_LEARNER)
app.include_router(course_learner_router, dependencies=_ACTIVE_LEARNER)  # COURSELESSON-0064 T19b
app.include_router(me_access_router, dependencies=_ACTIVE_LEARNER)
app.include_router(enrollment_router, dependencies=_ACTIVE_LEARNER)
app.include_router(account_data_router, dependencies=_ACTIVE_LEARNER)  # ACCOUNTDATA-0100
app.include_router(grammar_router, dependencies=_ACTIVE_LEARNER)
app.include_router(grammar_diagnostic_router, dependencies=_ACTIVE_LEARNER)
app.include_router(admin_grammar_diagnostic_router)
app.include_router(pronunciation_router, dependencies=_ACTIVE_LEARNER)
app.include_router(sitemap_router)
app.include_router(site_info_router)
app.include_router(vocabulary_router, dependencies=_ACTIVE_LEARNER)
app.include_router(vocab_units_router, dependencies=_ACTIVE_LEARNER)
app.include_router(analytics_router, dependencies=_ACTIVE_LEARNER)
app.include_router(vocabulary_bank_router, dependencies=_ACTIVE_LEARNER)
app.include_router(exercises_user_router, dependencies=_ACTIVE_LEARNER)
app.include_router(exercises_admin_router)
app.include_router(flashcards_user_router, dependencies=_ACTIVE_LEARNER)
app.include_router(listening_user_router, dependencies=_ACTIVE_LEARNER)
app.include_router(listening_source_collection_router, dependencies=_ACTIVE_LEARNER)
app.include_router(listening_admin_router)
app.include_router(admin_reading_content_router)
app.include_router(admin_reading_questions_router)
app.include_router(admin_vocab_content_router)
app.include_router(vocabulary_sets_router, dependencies=_ACTIVE_LEARNER)
app.include_router(admin_vocabulary_sets_router)
app.include_router(admin_topics_router)
app.include_router(admin_quiz_router)
app.include_router(quiz_player_router, dependencies=_ACTIVE_LEARNER)
app.include_router(course_pronunciation_router, dependencies=_ACTIVE_LEARNER)
app.include_router(reading_student_router, dependencies=_ACTIVE_LEARNER)
app.include_router(mock_attempt_flags_router, dependencies=_ACTIVE_LEARNER)
app.include_router(feedback_router, dependencies=_ACTIVE_LEARNER)
app.include_router(review_notes_router, dependencies=_ACTIVE_LEARNER)
app.include_router(course_open_alerts_router, dependencies=_ACTIVE_LEARNER)
app.include_router(trial_router, dependencies=_ACTIVE_LEARNER)  # FREETRIAL-0047 T002; status exempt in activation_gate
app.include_router(contact_router, dependencies=_ACTIVE_LEARNER)  # ENROLL-0060 T07; exempt in activation_gate
app.include_router(kp_router, dependencies=_ACTIVE_LEARNER)
app.include_router(exams_router, dependencies=_ACTIVE_LEARNER)
app.include_router(admin_exams_router)
app.include_router(mock_exams_router, dependencies=_ACTIVE_LEARNER)
app.include_router(library_router, dependencies=_ACTIVE_LEARNER)  # LIBRARY-0061; public routes exempted
app.include_router(admin_exam_content_router)
app.include_router(admin_mock_exams_router)
app.include_router(admin_mock_reviews_router)
app.include_router(mock_corrections_router, dependencies=_ACTIVE_LEARNER)
app.include_router(admin_mock_corrections_router)
app.include_router(health_router)
app.include_router(dashboard_router, dependencies=_ACTIVE_LEARNER)
app.include_router(student_home_router, dependencies=_ACTIVE_LEARNER)
app.include_router(speaking_insights_router, dependencies=_ACTIVE_LEARNER)


# ── Public stats — no auth, for the marketing landing page ────────────
# Two exact COUNT queries per anonymous hit is a cheap amplification lever,
# so the per-process result is reused for a few minutes (failures briefly,
# so an outage isn't hammered either). Error detail stays in the server log.
_PUBLIC_STATS_TTL_SECONDS = 300.0
_PUBLIC_STATS_FAILURE_TTL_SECONDS = 30.0
_public_stats_cache: tuple[float, dict] | None = None


@app.get("/api/public-stats")
def public_stats():
    global _public_stats_cache
    now = perf_counter()
    if _public_stats_cache is not None and now < _public_stats_cache[0]:
        return dict(_public_stats_cache[1])
    try:
        users_res = (
            supabase_admin.table("users")
            .select("*", count="exact")
            .limit(0)
            .execute()
        )
        sessions_res = (
            supabase_admin.table("sessions")
            .select("*", count="exact")
            .eq("status", "completed")
            .limit(0)
            .execute()
        )
        stats = {
            "total_users": users_res.count or 0,
            "sessions_completed": sessions_res.count or 0,
        }
        ttl = _PUBLIC_STATS_TTL_SECONDS
    except Exception:
        logger.exception("[public-stats] count query failed")
        stats = {"total_users": None, "sessions_completed": None}
        ttl = _PUBLIC_STATS_FAILURE_TTL_SECONDS
    _public_stats_cache = (perf_counter() + ttl, stats)
    return dict(stats)


# ── PR1 single-source — per-request access-permission memo ────────────
# Speaking + /auth/me + writing all read the LIVE access-code permissions
# (get_user_access_code_permissions). This memo caches that lookup for the
# duration of ONE request so duplicate gates don't re-query; it is reset per
# request, so a revoke is always reflected on the next request (never cached
# across requests).
@app.middleware("http")
async def access_perm_memo_middleware(request: Request, call_next):
    from services.access_code_permissions import (
        begin_request_permission_memo,
        reset_request_permission_memo,
    )
    from services.activation_gate import (
        begin_request_memo as begin_activation_memo,
        current_memo as current_activation_memo,
        reset_request_memo as reset_activation_memo,
    )
    from services.staff_guard import (
        begin_request as begin_staff_guard_request,
        reset_request as reset_staff_guard_request,
    )
    from services.test_data_visibility import (
        SHOW_TEST_DATA_HEADER,
        begin_request as begin_test_data_request,
        reset_request as reset_test_data_request,
    )
    # A CORS preflight carries no auth and reaches no route — CORSMiddleware
    # answers it below us. Setting up a per-request permission memo for it is
    # pure risk: this middleware sits OUTSIDE CORSMiddleware, so anything it
    # raises turns a preflight into a 500 and the browser then blocks the real
    # request (Codex review, PR #861).
    if request.method == "OPTIONS" and request.headers.get("access-control-request-method"):
        return await call_next(request)
    token = begin_request_permission_memo()
    # W-03 — same per-request lifetime for the activation gate's memo (verified
    # bearer + confirmed-active ids), so a request never re-verifies its token.
    gate_token = begin_activation_memo()
    # Keep a reference to this request's memo dict on request.state so outer
    # exception handlers can read ONLY user.id even after the ContextVar resets.
    request.state.activation_memo = current_activation_memo()
    # ADMINAAL2-0032 — the staff guard reads the matched route template from
    # this scope and logs at most one would-block warning per request.
    staff_token = begin_staff_guard_request(request.scope)
    # TASK B2 — the admin "show test data" opt-in, read by list routes.
    test_data_token = begin_test_data_request(request.headers.get(SHOW_TEST_DATA_HEADER))
    try:
        return await call_next(request)
    finally:
        reset_test_data_request(test_data_token)
        reset_staff_guard_request(staff_token)
        reset_activation_memo(gate_token)
        reset_request_permission_memo(token)


# ── Sprint Perf-1 — Server-Timing observability ───────────────────────
@app.middleware("http")
async def server_timing_middleware(request: Request, call_next):
    """Emit W3C Server-Timing for API observability.

    Skip health probes so uptime checks stay minimal. All other routes get a
    total/auth/db/app breakdown; auth/db are accumulated by helper wrappers.

    Gated behind settings.ENABLE_SERVER_TIMING (default OFF). When disabled the
    request passes straight through — no timing bucket is started, so the
    record_stage() helpers no-op (their ContextVar bucket stays None) and no
    Server-Timing header is emitted. Flip ENABLE_SERVER_TIMING=true in .env to
    re-enable for a debugging session.
    """
    if not settings.ENABLE_SERVER_TIMING:
        return await call_next(request)
    if request.url.path.startswith("/health"):
        return await call_next(request)

    token = start_server_timing_request()
    start = perf_counter()
    try:
        response = await call_next(request)
        total_ms = (perf_counter() - start) * 1000
        response.headers["Server-Timing"] = format_server_timing_header(total_ms)
        # Perf P3.3 — the frontend (Vercel) and API (Railway) are cross-origin,
        # so the browser's PerformanceResourceTiming.serverTiming stays EMPTY
        # unless we opt the caller in with Timing-Allow-Origin. Reflect the
        # request Origin ONLY when it passes the SAME allowlist as CORS —
        # never echo an arbitrary origin (that would let a site CORS rejects opt
        # itself into reading our timings) and never fall back to `*`. A
        # same-origin caller has no Origin and can read timings without TAO.
        _origin = request.headers.get("origin")
        if _origin and _cors_headers_for_origin(_origin):
            response.headers["Timing-Allow-Origin"] = _origin
        return response
    finally:
        reset_server_timing_request(token)


# ── Sprint 12.3 — X-Request-ID middleware ─────────────────────────────
# Generate or propagate a request ID so frontend exception reports can
# correlate to backend error_logs rows (same UUID on both sides).
_SLOW_REQUEST_THRESHOLD_MS = 1000
_REQUEST_LOGGER = logging.getLogger("request")


def _normalize_request_id(value: str | None) -> str:
    import re
    import uuid

    if value is not None and re.fullmatch(r"[A-Za-z0-9._:-]{1,128}", value):
        return value
    return str(uuid.uuid4())


@app.middleware("http")
async def request_id_middleware(request: Request, call_next):
    request_id = _normalize_request_id(request.headers.get("x-request-id"))
    request.state.request_id = request_id
    start = perf_counter()
    status = 500
    try:
        with operation_hint_scope(request.headers.getlist(CORE_OPERATION_HEADER)), \
                request_id_scope(request_id):
            response = await call_next(request)
        status = response.status_code
        response.headers["X-Request-ID"] = request_id
        return response
    finally:
        duration_ms = (perf_counter() - start) * 1000
        if status >= 500 or duration_ms >= _SLOW_REQUEST_THRESHOLD_MS:
            path = getattr(request.scope.get("route"), "path", None) or request.url.path
            _REQUEST_LOGGER.warning(
                "request_id=%s method=%s path=%s status=%s duration_ms=%.1f",
                request_id, request.method, path, status, duration_ms,
            )


# SEC-20261028-01 — registered LAST so it is the outermost middleware: every
# layer below (incl. the router's trailing-slash 307) sees the public https
# scheme reported by the Railway edge instead of the internal http hop.
from services.forwarded_proto import ForwardedProtoMiddleware

app.add_middleware(ForwardedProtoMiddleware)


def _is_fk_violation(exc: Exception) -> bool:
    code = getattr(exc, "code", None)
    return str(code or "") == "23503" or bool(re.search(r"\b23503\b", str(exc)))


def _error_log_user_id(request: Request) -> str | None:
    """Read ONLY the verified user id from the memo dict attached to request.state.

    Never reads the ContextVar (reset before outer exception handlers run),
    never decodes JWTs or calls Supabase, and never exposes token/email/name.
    """
    memo = getattr(getattr(request, "state", None), "activation_memo", None)
    if not isinstance(memo, dict):
        return None
    user = memo.get("user")
    if not isinstance(user, dict):
        return None
    raw_id = user.get("id")
    if not isinstance(raw_id, str):
        return None
    uid = raw_id.strip()
    return uid or None


# ── Sprint 12.3 — fire-and-forget error_logs INSERT ───────────────────
def _insert_error_log_safely(payload: dict) -> None:
    """Persist a row to error_logs. Never raises — logging cannot
    escalate failures into user-visible 500s. Called from a background
    task so the response path is never blocked by Supabase latency."""
    try:
        supabase_admin.table("error_logs").insert(payload).execute()
    except Exception as e:
        if "user_id" in payload and _is_fk_violation(e):
            fallback = {k: v for k, v in payload.items() if k != "user_id"}
            try:
                supabase_admin.table("error_logs").insert(fallback).execute()
                return
            except Exception as retry_err:
                logger.error("[error_logs] Background INSERT retry failed: %s", retry_err)
                return
        logger.error("[error_logs] Background INSERT failed: %s", e)


# PC-J92 — handled 5xx HTTPExceptions (e.g. 503 activation_unavailable) are
# persisted too, but a broken dependency answers EVERY request with the same
# 5xx, so capture is bounded three ways. All limits are PER PROCESS (with N
# uvicorn workers / Railway replicas the effective ceilings are N x these):
#   * _HANDLED_5XX_LOG_LIMIT rows per (error_code, route template) per window;
#   * _HANDLED_5XX_LOG_GLOBAL_LIMIT rows per window across all keys, because an
#     outage 503s every route and each route template is its own key;
#   * _HANDLED_5XX_LOG_MAX_IN_FLIGHT inserts at once. Each insert holds a
#     default-executor worker for up to the sync client's 120 s timeout when
#     Supabase hangs, so a saturated capture is skipped instead of queued.
# Skipped rows are counted in _handled_5xx_log_dropped (by reason) and the
# first global / in-flight skip of each window logs one process warning.
_HANDLED_5XX_LOG_LIMIT = 10
_HANDLED_5XX_LOG_GLOBAL_LIMIT = 60
_HANDLED_5XX_LOG_WINDOW_S = 60.0
_HANDLED_5XX_LOG_MAX_KEYS = 512
_HANDLED_5XX_LOG_MAX_IN_FLIGHT = 4
_handled_5xx_log_windows: dict[tuple[str, str], list] = {}
# [window start, rows in window, saturation warning logged in window]
_handled_5xx_log_global_window: list = [float("-inf"), 0, False]
# Strong references: asyncio keeps only weak references to running tasks.
_handled_5xx_log_tasks: set = set()
_handled_5xx_log_dropped: dict[str, int] = {
    "key_limit": 0, "key_table_full": 0, "global_limit": 0, "in_flight": 0,
}
# Injectable so tests move this clock without patching time.monotonic globally.
_handled_5xx_clock = monotonic


# PC-J234: unhandled exceptions use the same per-process in-flight ceiling,
# with their own retained tasks and drop count. No per-key or row-rate limit.
_UNHANDLED_ERROR_LOG_MAX_IN_FLIGHT = _HANDLED_5XX_LOG_MAX_IN_FLIGHT
_UNHANDLED_ERROR_LOG_WINDOW_S = _HANDLED_5XX_LOG_WINDOW_S
_unhandled_error_log_tasks: set = set()
_unhandled_error_log_dropped: dict[str, int] = {"in_flight": 0}
# [window start, saturation warning logged in window]
_unhandled_error_log_window: list = [float("-inf"), False]
_unhandled_error_log_clock = monotonic


def _handled_5xx_log_skip(reason: str) -> bool:
    _handled_5xx_log_dropped[reason] += 1
    glob = _handled_5xx_log_global_window
    if reason in ("global_limit", "in_flight") and not glob[2]:
        glob[2] = True
        logger.warning("[error_logs] handled-5xx capture saturated (%s); skipping "
                       "rows for the rest of this window, dropped=%s",
                       reason, _handled_5xx_log_dropped)
    return False


def _handled_5xx_log_allowed(error_code: str, path: str) -> bool:
    """Fixed-window counters; runs on the event loop thread, so no lock.

    Checks run cheapest-to-recover first and a skipped row consumes no
    budget: in-flight inserts, then the per-key window, then the global one.
    """
    now = _handled_5xx_clock()
    glob = _handled_5xx_log_global_window
    if now - glob[0] >= _HANDLED_5XX_LOG_WINDOW_S:
        glob[:] = [now, 0, False]
    if len(_handled_5xx_log_tasks) >= _HANDLED_5XX_LOG_MAX_IN_FLIGHT:
        return _handled_5xx_log_skip("in_flight")
    key = (error_code, path)
    window = _handled_5xx_log_windows.get(key)
    fresh = window is None or now - window[0] >= _HANDLED_5XX_LOG_WINDOW_S
    if not fresh and window[1] >= _HANDLED_5XX_LOG_LIMIT:
        return _handled_5xx_log_skip("key_limit")
    if glob[1] >= _HANDLED_5XX_LOG_GLOBAL_LIMIT:
        return _handled_5xx_log_skip("global_limit")
    if fresh:
        if len(_handled_5xx_log_windows) >= _HANDLED_5XX_LOG_MAX_KEYS:
            for stale in [k for k, (started, _) in _handled_5xx_log_windows.items()
                          if now - started >= _HANDLED_5XX_LOG_WINDOW_S]:
                del _handled_5xx_log_windows[stale]
            if len(_handled_5xx_log_windows) >= _HANDLED_5XX_LOG_MAX_KEYS:
                return _handled_5xx_log_skip("key_table_full")
        window = _handled_5xx_log_windows[key] = [now, 0]
    window[1] += 1
    glob[1] += 1
    return True


def _bounded_traceback(trace: str, limit: int = 5000) -> str:
    """Bound a traceback while retaining both the request frame and root cause.

    Python 3.12 ExceptionGroup traces can exceed the error_logs column budget.
    Keeping only the prefix removes the final frames — usually the only useful
    callsite — so split the budget between the head and tail instead.
    """
    if len(trace) <= limit:
        return trace
    marker = "\n... [traceback truncated; tail preserved] ...\n"
    head_size = (limit - len(marker)) // 2
    tail_size = limit - len(marker) - head_size
    return trace[:head_size] + marker + trace[-tail_size:]


_SENSITIVE_QUERY_KEYS = {
    "access_token", "api_key", "authorization", "code", "password",
    "refresh_token", "secret", "share_token", "token",
}


# Routes whose ``q`` is a learner search: a name, e-mail or learner code that
# must not be stored in ``error_logs`` (ADMINIA-0074 FR-075; G09-T05 review N1).
_LEARNER_SEARCH_ROUTES = frozenset({"/admin/search", "/instructor/search", "/admin/learners"})


def _safe_error_request_context(request: Request) -> tuple[str, dict | None]:
    """Return a route template and redacted query values for diagnostics.

    Capability values can be embedded in path parameters (for example Reading
    share links).  Logging the resolved URL would turn the error table and
    process log into a second credential store, so prefer Starlette's route
    template and never persist raw path parameter values.
    """
    route = request.scope.get("route")
    # An exception raised before routing has no trustworthy template. Do not
    # fall back to the concrete path: it may itself be a bearer capability.
    route_template = getattr(route, "path", None) or "<unmatched-route>"
    query = None
    if request.query_params and "/listening" not in str(route_template):
        learner_search = str(route_template) in _LEARNER_SEARCH_ROUTES
        query = {
            key: "[redacted]" if key.lower() in _SENSITIVE_QUERY_KEYS
            or (learner_search and key.lower() == "q") else value[:256]
            for key, value in request.query_params.items()
        }
    return str(route_template)[:500], query


# Catch-all: ensures any unhandled exception still returns JSON + CORS headers
# (without this, Starlette's raw 500 page can strip CORS headers). Sprint
# 12.3 extended this to capture the exception into the error_logs table
# via asyncio.create_task fire-and-forget — the response is returned
# immediately; logging happens in the background.
def _backend_release_sha() -> str | None:
    value = (os.environ.get("RAILWAY_GIT_COMMIT_SHA") or "").strip().lower()
    if 7 <= len(value) <= 64 and all(c in "0123456789abcdef" for c in value):
        return value
    return None


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception):
    from services.session_gate import TIMED_START_REFUSED_DETAIL, timed_start_refusal
    if timed_start_refusal(exc):
        # COURSEACCESS-0055 T009 (mig 388): a timed start refused because the
        # account's session changed while it waited. Nothing was started.
        mark_sentry_handled(exc)
        return JSONResponse(status_code=409, content={"detail": TIMED_START_REFUSED_DETAIL},
                            headers=_cors_headers_for_origin(request.headers.get("origin")))
    from services.mock_paper_policy import safe_database_error
    policy_error = safe_database_error(exc, operator=request.url.path.startswith(("/api/admin/", "/admin/")))
    if policy_error is not None:
        mark_sentry_handled(exc)  # PC-J601 P3-2: a mapped 4xx/503, not a crash
        status, detail = policy_error
        return JSONResponse(status_code=status, content={"detail": detail},
                            headers=_cors_headers_for_origin(request.headers.get("origin")))
    import asyncio as _asyncio
    import traceback as _traceback
    import uuid as _uuid

    from services.errors import find_validation_error, redacted_traceback, summarize_validation_error

    request_id = getattr(request.state, "request_id", None) or str(_uuid.uuid4())
    safe_path, safe_query = _safe_error_request_context(request)
    # PC-J225: str() of a validation error (pydantic, or FastAPI's
    # Request/ResponseValidationError — also when wrapped as a cause/context)
    # quotes the rejected input; log and persist only its type/loc summary and
    # a traceback whose exception lines are replaced the same way.
    validation_error = find_validation_error(exc)
    if validation_error is not None:
        summary = summarize_validation_error(validation_error)
        if validation_error is not exc:
            summary = f"{exc.__class__.__name__} <- {summary}"
        message = summary
        stack = redacted_traceback(exc)
    else:
        message = str(exc) or exc.__class__.__name__
        stack = _traceback.format_exc()
    private_listening = "/listening" in request.url.path
    if private_listening:
        # A failed DB/client call may quote complete learner/content rows.
        # Keep only a fixed diagnostic envelope; no free text or traceback.
        message, stack = "Listening request failed", ""
        mark_sentry_handled(exc)
    # The Sentry SDK reports this exception itself, with its stack trace;
    # sentry_skip keeps this line from becoming a second, trace-less event.
    logger.error("[error] Unhandled exception on %s (req=%s): %s",
                 safe_path, request_id, message if validation_error is not None or private_listening else exc,
                 extra={"sentry_skip": True})

    backend_release = _backend_release_sha()
    extra = {
        "method": request.method,
        "query":  safe_query,
    }
    if backend_release:
        extra["release"] = backend_release
    payload = {
        "level":      "error",
        "source":     "backend",
        "message":    message[:1000],
        "stack":      _bounded_traceback(stack),
        "url":        safe_path,
        "request_id": request_id,
        "extra": extra,
    }
    user_id = _error_log_user_id(request)
    if user_id:
        payload["user_id"] = user_id
    try:
        now = _unhandled_error_log_clock()
        window = _unhandled_error_log_window
        if now - window[0] >= _UNHANDLED_ERROR_LOG_WINDOW_S:
            window[:] = [now, False]
        # This check and task registration run without yielding on the loop.
        if len(_unhandled_error_log_tasks) >= _UNHANDLED_ERROR_LOG_MAX_IN_FLIGHT:
            _unhandled_error_log_dropped["in_flight"] += 1
            if not window[1]:
                window[1] = True
                logger.warning("[error_logs] unhandled capture saturated (in_flight); "
                               "skipping row, dropped=%s", _unhandled_error_log_dropped)
        else:
            task = _asyncio.create_task(
                _asyncio.to_thread(_insert_error_log_safely, payload)
            )
            _unhandled_error_log_tasks.add(task)
            task.add_done_callback(_unhandled_error_log_tasks.discard)
    except RuntimeError:
        # No running loop (e.g. during shutdown) — swallow.
        pass

    # P0-5: do NOT leak the raw exception to the client — return a safe dict
    # ({error_code, message, ref}); the full exc is logged above + persisted to
    # error_logs. `ref` == request_id so support can correlate.
    # PR-B: attach CORS headers when the Origin is allowed — this handler runs
    # OUTSIDE the CORSMiddleware (the exception unwound past it), so without this
    # the 500 carries no ACAO and the browser reports a generic CORS error,
    # masking the real status (the trap that cost 4 hypotheses on the compose-500).
    headers = {"X-Request-ID": request_id}
    cors = _cors_headers_for_origin(request.headers.get("origin"))
    headers.update(cors)

    # A PREFLIGHT MUST SUCCEED, NOT MERELY CARRY THE RIGHT HEADERS.
    #
    # Three custom middlewares wrap OUTSIDE CORSMiddleware (they are registered
    # after it, and Starlette builds the stack outside-in), so an OPTIONS
    # preflight passes through them BEFORE CORSMiddleware can short-circuit it.
    # If any of them raises, the preflight unwinds here.
    #
    # Answering 500 fails the preflight no matter what headers ride along: the
    # Fetch spec requires an ok status, so the browser blocks the real request
    # and the student loses every PATCH — i.e. every answer they type (prod,
    # 2026-07-26). Adding Allow-Methods alone only changed which console message
    # they got (Codex review, PR #861).
    #
    # So answer the preflight the way CORSMiddleware would have: 200, no body.
    # This is safe because a preflight carries no data and grants nothing on its
    # own — the REAL request still runs every gate. If the broken component is
    # still broken it now fails on that request instead, which is logged, is
    # visible to the client, and is a diagnosable 500 rather than an invisible
    # CORS block. The exception is still logged + persisted above either way.
    if request.method == "OPTIONS" and cors \
            and request.headers.get("access-control-request-method"):
        logger.error(
            "[cors] preflight for %s raised (req=%s) — answering 200 so the real "
            "request can surface the failure instead of being blocked client-side",
            request.url.path, request_id,
        )
        return Response(status_code=200, headers=headers)

    return JSONResponse(
        status_code=500,
        content={
            "detail":     {"error_code": "internal_error",
                           "message": GENERIC_MESSAGE, "ref": request_id},
            "request_id": request_id,
        },
        headers=headers,
    )


def _json_safe_numbers(value):
    if isinstance(value, float) and not math.isfinite(value):
        return str(value)  # 'inf' / '-inf' / 'nan'
    if isinstance(value, dict):
        return {key: _json_safe_numbers(child) for key, child in value.items()}
    if isinstance(value, list):
        return [_json_safe_numbers(child) for child in value]
    return value


# PC-J188: expose only the public validation diagnostics. Rejected input and
# validator context can contain sensitive values; exclude them before encoding.
# Keep F10 (#1754)'s non-finite-number guard so malformed JSON numbers cannot
# turn a validation error into a 500 during response serialization.
@app.exception_handler(RequestValidationError)
async def request_validation_handler(request: Request, exc: RequestValidationError):
    from services.validation_messages import format_validation_message
    raw_errors = exc.errors()
    errors = [
        {key: error[key] for key in ("loc", "msg", "type") if key in error}
        for error in raw_errors
    ]
    message = format_validation_message(raw_errors)
    return JSONResponse(
        status_code=422,
        content={
            "detail": _json_safe_numbers(jsonable_encoder(errors)),
            "message": message,
        },
    )


# ── P0-5 / C-1.3 — sanitize EXPLICIT HTTPExceptions before they reach the client.
# The ~131 `raise HTTPException(500, f"…{e}")` sites are served by Starlette's
# HTTPException handler (NOT the generic Exception handler above), so they bypass
# the sanitization. This handler routes every HTTPException through safe_detail():
# 4xx pass through unchanged (intentional client-error messages); 5xx string /
# unstructured details are replaced with a safe {error_code, message, ref} + the
# original is logged. Structured 5xx dicts that already carry an error_code (e.g.
# response_persist_failed) pass through untouched.
@app.exception_handler(StarletteHTTPException)
async def http_exception_handler(request: Request, exc: StarletteHTTPException):
    import uuid as _uuid
    from services.session_gate import TIMED_START_REFUSED_DETAIL, timed_start_refusal
    if timed_start_refusal(exc.__cause__ or exc.__context__):
        # A start route mapped 388's refusal to its own error (often 500/503);
        # the learner gets the one 409 that says what happened.
        exc = StarletteHTTPException(409, TIMED_START_REFUSED_DETAIL, headers=getattr(exc, "headers", None))
    request_id = getattr(request.state, "request_id", None) or str(_uuid.uuid4())
    detail = safe_detail(exc.status_code, "Listening request failed" if "/listening" in request.url.path and exc.status_code >= 500 and not (isinstance(exc.detail, dict) and "error_code" in exc.detail) else exc.detail, ref=request_id)
    if exc.status_code >= 500:
        # PC-J92 — persist handled 5xx to error_logs like the unhandled handler
        # (fire-and-forget, never raises). Only the error_code, route template,
        # method and request id: no body, query, token, message or DB trace.
        try:
            import asyncio as _asyncio
            error_code = detail.get("error_code") if isinstance(detail, dict) else None
            error_code = str(error_code or "internal_error")[:100]
            safe_path, _ = _safe_error_request_context(request)
            if _handled_5xx_log_allowed(error_code, safe_path):
                is_expected_gate = exc.status_code == 503 and (
                    error_code in ("feature_disabled", "reading_reimport_in_progress")
                    or (
                        error_code == "feature_unavailable"
                        and safe_path == "/admin/vocabulary/curated-availability"
                        and getattr(exc, "_expected_unavailable_warning", False) is True
                    )
                )
                backend_release = _backend_release_sha()
                extra = {
                    "method":      request.method,
                    "status_code": exc.status_code,
                    "error_code":  error_code,
                    "handled":     True,
                }
                if backend_release:
                    extra["release"] = backend_release
                payload = {
                    "level":      "warning" if is_expected_gate else "error",
                    "source":     "backend",
                    "message":    f"HTTP {exc.status_code} {error_code}",
                    "url":        safe_path,
                    "request_id": request_id,
                    "extra": extra,
                }
                user_id = _error_log_user_id(request)
                if user_id:
                    payload["user_id"] = user_id
                task = _asyncio.create_task(
                    _asyncio.to_thread(_insert_error_log_safely, payload)
                )
                _handled_5xx_log_tasks.add(task)
                task.add_done_callback(_handled_5xx_log_tasks.discard)
        except Exception as e:
            logger.error("[error_logs] handled-5xx capture skipped (req=%s): %s",
                         request_id, e.__class__.__name__)
    headers = dict(getattr(exc, "headers", None) or {})
    headers.setdefault("X-Request-ID", request_id)
    return JSONResponse(status_code=exc.status_code,
                        content={"detail": detail}, headers=headers)


# W-4 — owner-scope violations from the instructor accessor/services raise
# PermissionError; map them to a generic 403 (never 500, never name the object so
# B can't infer A's resource exists). The instructor route layer relies on this.
@app.exception_handler(PermissionError)
async def permission_error_handler(request: Request, exc: PermissionError):
    import uuid as _uuid
    request_id = getattr(request.state, "request_id", None) or str(_uuid.uuid4())
    return JSONResponse(
        status_code=403,
        content={"detail": "Bạn không có quyền với tài nguyên này."},
        headers={"X-Request-ID": request_id},
    )


async def startup_event():
    # Plan Phase 0 (B2): fixture mode must FAIL CLOSED on production — abort
    # the process before serving a single request.
    from services.provider_fixtures import assert_fixture_mode_safe
    assert_fixture_mode_safe()

    # 1142 / D-1477: install the explicit 40-worker default I/O executor before
    # loop_monitor and any background loop so /health/async-db reports live
    # busy/queued counts under both asyncio and uvloop.
    from services import io_threads
    io_threads.install_io_executor()

    # A TestClient/embedded server can restart the lifespan in one interpreter;
    # rebuild the sync PostgREST pool if the preceding shutdown closed it.
    from database import init_supabase_http_client
    init_supabase_http_client()

    from services.vocab_content import vocab_service
    logger.info(
        "[startup] VocabContentService init took %.1fms (source=%s, articles=%d)",
        vocab_service.startup_load_ms,
        vocab_service._source,
        len(vocab_service._all_articles),
    )

    logger.info("Server started")

    # P0-1 (C-1.1) async-DB scaffold. The event-loop-lag monitor always runs —
    # it's the baseline instrument (read it with USE_ASYNC_DB OFF = "before").
    # The async client + its timing wrapper are built ONLY when the flag is on,
    # so flag-off is a true no-op (no extra client, no patched async builders).
    from services import loop_monitor
    loop_monitor.start()
    if settings.USE_ASYNC_DB:
        from services.server_timing import install_supabase_async_timing
        from database import init_supabase_async
        install_supabase_async_timing()
        await init_supabase_async()
        logger.info("[async-db] USE_ASYNC_DB=on — async client initialised, timing wrapped")
    else:
        logger.info("[async-db] USE_ASYNC_DB=off — sync path only (scaffold no-op)")

    # AIOPS-0024 — admin AI model overrides. Request paths read an in-process
    # snapshot; this loop refreshes it every AI_MODEL_OVERRIDE_TTL_SECONDS
    # (30–60 s). A failed read leaves env/code-default routing in force.
    from services import ai_model_overrides, background_loops
    background_loops.start_loop(
        "ai_model_overrides",
        ai_model_overrides.run_refresher(),
        interval_s=ai_model_overrides.ttl_seconds(),
        initial_delay_s=0.0,
    )

    # Sprint W-MM — writing grading reaper. A grading BG task runs in-process; a
    # Railway restart/OOM/timeout mid-grade orphans the essay in 'grading' with
    # no error (no exception ⇒ no _mark_failed). This loop periodically sweeps
    # stuck writing_jobs and requeues / terminal-fails them. Disable via env
    # WRITING_REAPER_ENABLED=false.
    if settings.WRITING_REAPER_ENABLED:
        import asyncio as _asyncio_reaper
        from services import essay_service, writing_prompt_analysis

        async def _writing_reaper_loop():
            while True:
                await _asyncio_reaper.sleep(settings.WRITING_REAPER_INTERVAL_SECONDS)
                try:
                    res = await essay_service.reap_stuck_grading_jobs()
                    prompt_res = await _asyncio_reaper.to_thread(
                        writing_prompt_analysis.reap_stuck_prompt_analyses,
                    )
                    if res.get("read_failed") or prompt_res.get("read_failed"):
                        background_loops.record_error("writing_reaper", "ReadFailed")
                    else:
                        background_loops.record_ok("writing_reaper")
                    if (
                        res.get("requeued")
                        or res.get("failed")
                        or res.get("missing_job_claimed")
                        or res.get("missing_job_over_24h")
                    ):
                        logger.info("[writing-reaper] sweep %s", res)
                    if prompt_res.get("failed"):
                        logger.info("[writing-reaper] prompt-analysis sweep %s", prompt_res)
                except _asyncio_reaper.CancelledError:
                    raise
                except Exception as exc:
                    background_loops.record_error("writing_reaper", type(exc).__name__)
                    logger.exception("[writing-reaper] sweep failed")

        background_loops.start_loop(
            "writing_reaper",
            _writing_reaper_loop(),
            interval_s=settings.WRITING_REAPER_INTERVAL_SECONDS,
            initial_delay_s=settings.WRITING_REAPER_INTERVAL_SECONDS,
        )
        logger.info(
            "[writing-reaper] started (interval=%ss, std-timeout=%ss)",
            settings.WRITING_REAPER_INTERVAL_SECONDS,
            settings.WRITING_STUCK_JOB_TIMEOUT_SECONDS,
        )
    else:
        background_loops.register(
            "writing_reaper",
            interval_s=settings.WRITING_REAPER_INTERVAL_SECONDS,
            initial_delay_s=settings.WRITING_REAPER_INTERVAL_SECONDS,
            enabled=False,
        )

    # Full Test finalizer backstop — the finalizer runs in-process for up to
    # ~220 s; a restart leaves the parts 'submitted' with no result forever.
    if settings.FULL_TEST_REAPER_ENABLED:
        import asyncio as _asyncio_ft
        from routers import sessions as _sessions_router

        async def _full_test_reaper_loop():
            while True:
                await _asyncio_ft.sleep(settings.FULL_TEST_REAPER_INTERVAL_SECONDS)
                try:
                    res = await _asyncio_ft.to_thread(_sessions_router.reap_stuck_full_tests)
                    for session_ids in res.get("observe_groups") or ():
                        await _sessions_router.observe_speaking_background(session_ids)
                    if res.get("read_failed"):
                        background_loops.record_error("full_test_reaper", "ReadFailed")
                    else:
                        background_loops.record_ok("full_test_reaper")
                    if res.get("candidates"):
                        logger.info("[ft-reaper] sweep %s", res)
                except _asyncio_ft.CancelledError:
                    raise
                except Exception as exc:
                    background_loops.record_error("full_test_reaper", type(exc).__name__)
                    logger.exception("[ft-reaper] sweep failed")

        background_loops.start_loop(
            "full_test_reaper",
            _full_test_reaper_loop(),
            interval_s=settings.FULL_TEST_REAPER_INTERVAL_SECONDS,
            initial_delay_s=settings.FULL_TEST_REAPER_INTERVAL_SECONDS,
        )
    else:
        background_loops.register(
            "full_test_reaper",
            interval_s=settings.FULL_TEST_REAPER_INTERVAL_SECONDS,
            initial_delay_s=settings.FULL_TEST_REAPER_INTERVAL_SECONDS,
            enabled=False,
        )

    # Retake self-timing backstop — collect a retaker's expired section / finalise
    # a past-window sitting even if their browser is gone (no invigilator). Runs
    # sync svc call in a thread so it never blocks the loop. Disable via
    # RETAKE_REAPER_ENABLED=false.
    if settings.RETAKE_REAPER_ENABLED:
        import asyncio as _asyncio_retake
        from services import mock_exam_service as _mock_svc

        async def _retake_reaper_loop():
            while True:
                await _asyncio_retake.sleep(settings.RETAKE_REAPER_INTERVAL_SECONDS)
                try:
                    res = await _asyncio_retake.to_thread(
                        _mock_svc.reap_expired_retake_sittings,
                        settings.RETAKE_REAPER_GRACE_SECONDS,
                    )
                    if res.get("read_failed"):
                        background_loops.record_error("retake_reaper", "ReadFailed")
                    else:
                        background_loops.record_ok("retake_reaper")
                    if res.get("collected"):
                        logger.info("[retake-reaper] sweep %s", res)
                except _asyncio_retake.CancelledError:
                    raise
                except Exception as exc:
                    background_loops.record_error("retake_reaper", type(exc).__name__)
                    logger.exception("[retake-reaper] sweep failed")

        background_loops.start_loop(
            "retake_reaper",
            _retake_reaper_loop(),
            interval_s=settings.RETAKE_REAPER_INTERVAL_SECONDS,
            initial_delay_s=settings.RETAKE_REAPER_INTERVAL_SECONDS,
        )
        logger.info(
            "[retake-reaper] started (interval=%ss, grace=%ss)",
            settings.RETAKE_REAPER_INTERVAL_SECONDS,
            settings.RETAKE_REAPER_GRACE_SECONDS,
        )
    else:
        background_loops.register(
            "retake_reaper",
            interval_s=settings.RETAKE_REAPER_INTERVAL_SECONDS,
            initial_delay_s=settings.RETAKE_REAPER_INTERVAL_SECONDS,
            enabled=False,
        )

    # Timed Course assessment backstop. The browser submits at zero for a
    # responsive UX, but correctness cannot depend on that tab staying alive.
    # This server loop seals open sessions and records the canonical verdict
    # after the clock (or earlier class deadline) plus a short race grace.
    if settings.COURSE_TIMER_REAPER_ENABLED:
        import asyncio as _asyncio_course_timer
        from services import quiz_service as _quiz_svc

        async def _course_timer_reaper_loop():
            while True:
                await _asyncio_course_timer.sleep(
                    settings.COURSE_TIMER_REAPER_INTERVAL_SECONDS,
                )
                try:
                    res = await _asyncio_course_timer.to_thread(
                        _quiz_svc.reap_expired_course_assessments,
                        settings.COURSE_TIMER_REAPER_GRACE_SECONDS,
                    )
                    if res.get("read_failed"):
                        background_loops.record_error("course_timer_reaper", "ReadFailed")
                    else:
                        background_loops.record_ok("course_timer_reaper")
                    if res.get("finalized") or res.get("failed"):
                        logger.info("[course-timer-reaper] sweep %s", res)
                except _asyncio_course_timer.CancelledError:
                    raise
                except Exception as exc:
                    background_loops.record_error("course_timer_reaper", type(exc).__name__)
                    logger.exception("[course-timer-reaper] sweep failed")

        background_loops.start_loop(
            "course_timer_reaper",
            _course_timer_reaper_loop(),
            interval_s=settings.COURSE_TIMER_REAPER_INTERVAL_SECONDS,
            initial_delay_s=settings.COURSE_TIMER_REAPER_INTERVAL_SECONDS,
        )
        logger.info(
            "[course-timer-reaper] started (interval=%ss, grace=%ss)",
            settings.COURSE_TIMER_REAPER_INTERVAL_SECONDS,
            settings.COURSE_TIMER_REAPER_GRACE_SECONDS,
        )
    else:
        background_loops.register(
            "course_timer_reaper",
            interval_s=settings.COURSE_TIMER_REAPER_INTERVAL_SECONDS,
            initial_delay_s=settings.COURSE_TIMER_REAPER_INTERVAL_SECONDS,
            enabled=False,
        )

    # INACTIVEWRITE-0035 follow-up — daily row-growth alert. Learners write
    # Vocabulary/flashcard rows through Supabase REST with no rate limit; this
    # flags abnormal per-user growth into error_logs for admins only. The first
    # run follows startup (deploys restart the process more often than daily);
    # the check itself de-duplicates per user/table/UTC day.
    if settings.ROW_GROWTH_ALERT_ENABLED:
        import asyncio as _asyncio_row_growth
        from services import row_growth_alert as _row_growth

        async def _row_growth_alert_loop():
            await _asyncio_row_growth.sleep(settings.ROW_GROWTH_ALERT_STARTUP_DELAY_SECONDS)
            while True:
                try:
                    res = await _asyncio_row_growth.to_thread(
                        _row_growth.run_row_growth_check,
                        threshold=settings.ROW_GROWTH_ALERT_THRESHOLD,
                    )
                    if res.get("failed_tables"):
                        background_loops.record_error("row_growth_alert", "TableReadFailed")
                    else:
                        background_loops.record_ok("row_growth_alert")
                    logger.info("[row-growth] check %s", res)
                except _asyncio_row_growth.CancelledError:
                    raise
                except Exception as exc:
                    background_loops.record_error("row_growth_alert", type(exc).__name__)
                    logger.exception("[row-growth] check failed")
                await _asyncio_row_growth.sleep(settings.ROW_GROWTH_ALERT_INTERVAL_SECONDS)

        background_loops.start_loop(
            "row_growth_alert",
            _row_growth_alert_loop(),
            interval_s=settings.ROW_GROWTH_ALERT_INTERVAL_SECONDS,
            initial_delay_s=settings.ROW_GROWTH_ALERT_STARTUP_DELAY_SECONDS,
        )
        logger.info(
            "[row-growth] started (interval=%ss, threshold=%s)",
            settings.ROW_GROWTH_ALERT_INTERVAL_SECONDS,
            settings.ROW_GROWTH_ALERT_THRESHOLD,
        )
    else:
        background_loops.register(
            "row_growth_alert",
            interval_s=settings.ROW_GROWTH_ALERT_INTERVAL_SECONDS,
            initial_delay_s=settings.ROW_GROWTH_ALERT_STARTUP_DELAY_SECONDS,
            enabled=False,
        )

    # Lesson content kept out of the public repo: copy it from private Storage
    # to disk in a background thread. Requests never call Storage for it.
    if settings.PRIVATE_CONTENT_SYNC_ENABLED:
        from services.private_content import store as _private_content
        _private_content.start()


async def shutdown_event():
    # Perf (B) — release the shared token-verification keep-alive pool cleanly.
    from routers.auth import close_auth_http_client
    await close_auth_http_client()
    # The service-role Supabase client owns an explicit sync HTTP/1.1 pool;
    # release it only when the process is actually shutting down.
    from database import close_supabase_async, close_supabase_http_client
    close_supabase_http_client()
    # USE_ASYNC_DB's client (if startup built one) has its own HTTP/1.1 pool.
    await close_supabase_async()
    # 1142 / D-1477: non-blocking executor release (never stalls 30 s shutdown).
    from services import io_threads
    io_threads.shutdown_io_executor()


def _list_active_topics(part: int | None = None):
    query = (
        supabase_admin.table("topics")
        .select("id, title, category, part")
        .eq("is_active", True)
        .order("part")
        .order("title")
    )
    if part is not None:
        query = query.eq("part", part)
    return query.execute()


@app.get("/topics", dependencies=_ACTIVE_LEARNER)
async def get_topics(
    part: int | None = None,
    authorization: str | None = Header(default=None),
):
    """Return active topics for authenticated users, optionally filtered by part (1/2/3)."""
    await get_supabase_user(authorization)

    try:
        res = await asyncio.to_thread(_list_active_topics, part)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Lỗi khi tải topics: {exc}")

    return res.data or []
