"""
Test fixtures + bootstrap for backend tests.

Pytest loads this file before collecting any sibling test modules.  We use
that window to ensure the Supabase client can be imported even when no real
.env is present — handy in CI and when running pytest from the repo root.

The dummy values aren't valid credentials; tests that need to actually hit
Supabase (e.g. test_rls_vocab_integration, test_exercise_rls) detect their
own RLS_TEST_USER_* env vars and skip otherwise.
"""

import asyncio
import os
import socket
import sys

import pytest

os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_ANON_KEY", "test-anon-key")
os.environ.setdefault("SUPABASE_SERVICE_KEY", "test-service-key")
# Tests import `main.app` with the staging/production default: docs and the HTTP
# schema closed. Forced (not setdefault) so a developer's ENABLE_API_DOCS=1 in
# backend/.env cannot change what tests/test_api_docs_closed.py asserts.
os.environ["ENABLE_API_DOCS"] = "0"
# PC-J597: a developer's SENTRY_DSN must not send test errors to Sentry.
os.environ["SENTRY_DSN"] = ""
# Tests never download lesson content from Storage; a test that covers the sync
# builds its own store with a fake download.
os.environ["PRIVATE_CONTENT_SYNC_ENABLED"] = "false"


@pytest.fixture(autouse=True)
def _fresh_health_ready_probe(monkeypatch):
    """Readiness TTL/in-flight state belongs to one test's event loop and DB."""
    health = sys.modules.get("routers.health")
    if health is None:
        return

    monkeypatch.setattr(health, "_ready_probe_cache", None, raising=False)
    monkeypatch.setattr(health, "_ready_probe_lock", asyncio.Lock(), raising=False)
    monkeypatch.setattr(health, "_ready_probe_tasks", {}, raising=False)


# Sprint 5.2 — Writing permission gate is checked on every Writing
# submit. Pre-5.2 tests in test_admin_writing.py / test_writing_student_*
# don't seed access-code rows for their fixtures, so the live lookup
# returns [] and the gate (correctly) 403s — but the regression here
# is "old tests broke", not "the gate is wrong". Default the lookup to
# the admin-override permission set so unrelated tests stay green;
# tests that exercise the gate itself patch the same symbol locally
# (the local `with patch()` wins over this autouse override).
@pytest.fixture(autouse=True)
def _writing_permission_lookup_grants_all(monkeypatch):
    monkeypatch.setattr(
        "routers.admin_writing.get_student_access_code_permissions",
        lambda _student_id: ["all"],
        raising=False,
    )
    monkeypatch.setattr(
        "routers.writing_student.get_user_access_code_permissions",
        lambda _user_id: ["all"],
        raising=False,
    )


# The unhandled-exception handler in main.py fires a background INSERT into
# error_logs on the REAL Supabase (asyncio.to_thread → supabase_admin). Every
# test that deliberately provokes a 500 — the CORS-preflight suite does exactly
# that — therefore opened a live network call, and TestClient's teardown waits
# for that task to finish. With Supabase slow (2026-07-28) the whole suite hung
# at ~16% instead of finishing in ~60s. Same class of bug as the
# sync_writing_band_for_essay hang in test_admin_writing.py: a module-level
# supabase_admin used on a side-effect path no test thinks to patch.
#
# test_cors_5xx_diagnosability.py already patched this symbol locally — its
# decorator re-patches on top of this fixture, so nothing changes there.
@pytest.fixture(autouse=True)
def _no_live_error_log_insert(monkeypatch):
    try:
        import main
        monkeypatch.setattr(main, "_insert_error_log_safely",
                            lambda payload: None, raising=True)
    except Exception:
        pass


# W-03 — the learner activation gate (services/activation_gate.py) runs on every
# learner router and verifies the bearer through routers.auth.get_supabase_user.
# Hundreds of pre-W-03 tests patch get_supabase_user per ROUTER module (or not
# at all) and seed no `users` row, so a live gate would 401/403 them for a
# reason unrelated to what they test. Same approach as the Writing permission
# default above: tests run as an ACTIVE account by default, and the gate's own
# tests opt back into the real implementation with the `live_activation_gate`
# fixture below (tests/test_activation_gate*.py).
_ACTIVATION_GATE_ORIGINALS: dict = {}


@pytest.fixture(autouse=True)
def _activation_gate_defaults_active(monkeypatch):
    try:
        from services import activation_gate
    except Exception:
        return
    _ACTIVATION_GATE_ORIGINALS.setdefault("_enforce", activation_gate._enforce)
    _ACTIVATION_GATE_ORIGINALS.setdefault("lookup_is_active", activation_gate.lookup_is_active)
    # PC-J05 — the async twin used with USE_ASYNC_DB on gets the same default.
    _ACTIVATION_GATE_ORIGINALS.setdefault("alookup_is_active", activation_gate.alookup_is_active)
    # LEARNERCORE-0063 FR-094: the two inactive-open routes check their caller
    # in the handler; by default that caller is active too.
    _ACTIVATION_GATE_ORIGINALS.setdefault("aopen_learner_status", activation_gate.aopen_learner_status)

    async def _gate_passes(_request):
        return None

    async def _active(_user_id):
        return True

    monkeypatch.setattr(activation_gate, "_enforce", _gate_passes)
    monkeypatch.setattr(activation_gate, "lookup_is_active", lambda _user_id: True)
    monkeypatch.setattr(activation_gate, "alookup_is_active", _active)

    async def _open_active(_user_id):
        return activation_gate.OPEN_ACTIVE

    monkeypatch.setattr(activation_gate, "aopen_learner_status", _open_active)


# ACCOUNTDATA-0100 FR-003 — the deletion gate reads account_deletion_requests
# on every authenticated learner request. Default: no open request, so tests
# with a fake DB (and live_activation_gate tests) are unchanged. Tests of the
# deletion gate itself use the live_deletion_gate fixture.
_DELETION_GATE_ORIGINALS: dict = {}


@pytest.fixture(autouse=True)
def _deletion_gate_defaults_none(monkeypatch):
    try:
        from services import account_deletion_gate
    except Exception:
        return
    _DELETION_GATE_ORIGINALS.setdefault("lookup_open_request", account_deletion_gate.lookup_open_request)
    _DELETION_GATE_ORIGINALS.setdefault("alookup_open_request", account_deletion_gate.alookup_open_request)

    async def _none(_user_id):
        return False

    monkeypatch.setattr(account_deletion_gate, "lookup_open_request", lambda _user_id: False)
    monkeypatch.setattr(account_deletion_gate, "alookup_open_request", _none)


@pytest.fixture
def live_deletion_gate(monkeypatch):
    """Run the REAL account_deletion_requests lookup in this test."""
    from services import account_deletion_gate
    for name, fn in _DELETION_GATE_ORIGINALS.items():
        monkeypatch.setattr(account_deletion_gate, name, fn)
    return account_deletion_gate


# Codex r4427781861 — /auth/activate runs Steps 5–6 in its worker thread on
# that thread's own client (database.thread_supabase_admin). Tests replace
# routers.auth.supabase_admin with a fake; let the per-thread client follow it,
# so those steps write to the fake instead of opening a live Supabase client.
# Tests that need a distinct per-thread client patch thread_supabase_admin.
@pytest.fixture(autouse=True)
def _auth_thread_client_follows_patched_admin(monkeypatch):
    try:
        from routers import auth
    except Exception:
        return
    monkeypatch.setattr(auth, "thread_supabase_admin", lambda: auth.supabase_admin, raising=False)


# COURSEACCESS-0055 G04-T07: grading routes now ask credits.charge_plan,
# whose `credit_metering` read is strict (a lookup error is 503, never "off").
# With the network blocked every unpatched read would fail, so tests start with
# the flag cached as "no row" (= off, today's behaviour). A test that drives
# the flag patches runtime_flags.is_enabled_strict or calls clear_cache().
@pytest.fixture(autouse=True)
def _credit_metering_defaults_off(monkeypatch):
    try:
        from services import runtime_flags
    except Exception:
        return
    monkeypatch.setitem(runtime_flags._cache, "credit_metering", (None, float("inf")))


# EXAMMOCK-0071 FR-014 (HOLD on #2581): the learner audience gate reads
# `mock_exam_audiences_learner` strictly (a lookup error is 503, never "off").
# Same reason as above: tests start with the flag cached as "no row" (= off).
@pytest.fixture(autouse=True)
def _mock_exam_audiences_learner_defaults_off(monkeypatch):
    try:
        from services import runtime_flags
    except Exception:
        return
    monkeypatch.setitem(
        runtime_flags._cache, "mock_exam_audiences_learner", (None, float("inf"))
    )


# AUDIODEPR-0051 FR-016: question_tts_ai defaults on when live (on_error=False).
# Offline tests start cached as "no row" (= default True); tests driving the
# flag clear_cache() or stub runtime_flags.is_enabled.
@pytest.fixture(autouse=True)
def _question_tts_ai_defaults_on(monkeypatch):
    try:
        from services import runtime_flags
    except Exception:
        return
    monkeypatch.setitem(runtime_flags._cache, "question_tts_ai", (None, float("inf")))


# SCOREPAIR-0102 FR-007: writing_score_pairs_record defaults off in prod and
# in unrelated unit tests so mocked deliver/_deliver_essay tests do zero extra
# unpatched Supabase queries; tests for score pairs clear_cache() or stub it.
@pytest.fixture(autouse=True)
def _writing_score_pairs_defaults_off(monkeypatch):
    try:
        from services import runtime_flags
    except Exception:
        return
    monkeypatch.setitem(
        runtime_flags._cache, "writing_score_pairs_record", (False, float("inf"))
    )


@pytest.fixture
def live_activation_gate(monkeypatch):
    """Run the REAL activation gate (and is_active lookup) in this test."""
    from services import activation_gate
    monkeypatch.setattr(activation_gate, "_enforce", _ACTIVATION_GATE_ORIGINALS["_enforce"])
    monkeypatch.setattr(activation_gate, "lookup_is_active",
                        _ACTIVATION_GATE_ORIGINALS["lookup_is_active"])
    monkeypatch.setattr(activation_gate, "alookup_is_active",
                        _ACTIVATION_GATE_ORIGINALS["alookup_is_active"])
    monkeypatch.setattr(activation_gate, "aopen_learner_status",
                        _ACTIVATION_GATE_ORIGINALS["aopen_learner_status"])
    return activation_gate


# COURSEACCESS-0055 T009 — the single-session gate runs inside the activation
# gate. Many tests stub runtime_flags.is_enabled to answer True for every key,
# which would switch it on by accident; keep it off unless a test opts in with
# the `live_session_gate` fixture (tests/test_session_gate.py).
_SESSION_GATE_ORIGINALS: dict = {}


@pytest.fixture(autouse=True)
def _session_gate_defaults_off(monkeypatch):
    try:
        from services import session_gate
    except Exception:
        return
    _SESSION_GATE_ORIGINALS.setdefault("flag_on", session_gate.flag_on)

    async def _off():
        return False

    monkeypatch.setattr(session_gate, "flag_on", _off)
    # G04-T16: a test that opts into the gate but not into login events must
    # never reach a real database from login_events.record (which swallows
    # the error, as it does in production).
    try:
        from services import login_events
    except Exception:
        return

    class _NoLoginEventsDB:
        def table(self, _name):
            raise RuntimeError("login_events: no database in tests unless a test provides one")

    monkeypatch.setattr(login_events, "supabase_admin", _NoLoginEventsDB())


@pytest.fixture
def live_session_gate(monkeypatch):
    """Run the REAL single-session flag read in this test."""
    from services import session_gate
    monkeypatch.setattr(session_gate, "flag_on", _SESSION_GATE_ORIGINALS["flag_on"])
    return session_gate


@pytest.fixture(autouse=True)
def _reset_quiz_bank_content_cache():
    """PC-J434 — the quiz player caches bank questions and word cards per
    process. Each test builds its own fake DB under the same bank/topic ids,
    so one test's cached content must never answer another's read."""
    try:
        from services import quiz_service
        quiz_service._bank_content_cache.clear()
        quiz_service._word_cards_cache.clear()
    except Exception:
        pass
    yield


@pytest.fixture(autouse=True)
def _reset_listening_gist_burst_window():
    """W-03 — Listening gist grading keeps a module-global per-user minute
    window; clear it so one test's attempts never throttle another's."""
    try:
        from routers import listening
        listening._gist_attempts.clear()
    except Exception:
        pass
    yield


# F09 — /auth/activate records every attempt through the Postgres RPC
# fn_activate_attempt_check (migration 334) and fails closed when it cannot.
# Activation tests drive fake Supabase clients that know nothing about that
# RPC, so the limiter allows by default; its own tests opt back into the real
# implementation with the `live_activate_rate_limit` fixture below.
_ACTIVATE_RATE_LIMIT_ORIGINAL: dict = {}


@pytest.fixture(autouse=True)
def _activate_rate_limit_allows(monkeypatch):
    try:
        from routers import auth
    except Exception:
        return
    _ACTIVATE_RATE_LIMIT_ORIGINAL.setdefault("fn", auth._rate_limit_activate)
    monkeypatch.setattr(auth, "_rate_limit_activate", lambda _user_id: None)


@pytest.fixture
def live_activate_rate_limit(monkeypatch):
    """Run the REAL /auth/activate rate limit (the RPC call) in this test."""
    from routers import auth
    monkeypatch.setattr(auth, "_rate_limit_activate", _ACTIVATE_RATE_LIMIT_ORIGINAL["fn"])
    return auth


# ── CỔNG CHO TEST TỐN TIỀN: MỘT CỜ RIÊNG, KHÔNG PHẢI BIỂU THỨC MARKER ───────
#
# `addopts = -m "not smoke"` trong pytest.ini là lớp một, nhưng nó KHÔNG đủ:
# bất kỳ `-m` nào trên dòng lệnh cũng ghi đè addopts. `pytest tests -m asyncio`
# — một câu lệnh hoàn toàn bình thường — sẽ thu lại test smoke, mà marker
# `smoke` của nó còn tự tắt luôn hai chốt chặn mạng bên dưới. Khoá cửa xong để
# chìa ngay dưới thảm (codex cục bộ 08/08 vòng 2).
#
# Hook dưới đây loại chúng ở tầng THU THẬP, độc lập hoàn toàn với `-m`. Muốn
# chạy thì phải nói ra bằng một cờ chỉ dùng cho việc ấy:
#     pytest tests/smoke --run-smoke
def pytest_addoption(parser):
    parser.addoption(
        "--run-smoke", action="store_true", default=False,
        help="Chạy cả test gọi dịch vụ ngoài và TỐN TIỀN THẬT (mặc định: bỏ).",
    )


def pytest_collection_modifyitems(config, items):
    if config.getoption("--run-smoke"):
        return
    skip = pytest.mark.skip(reason="test tốn tiền thật — thêm --run-smoke nếu cố ý")
    for item in items:
        if item.get_closest_marker("smoke"):
            item.add_marker(skip)


# ── KHÔNG TEST NÀO ĐƯỢC GỌI RA NGOÀI ────────────────────────────────────────
#
# Ngày 08/08 `tests/smoke/test_gemini_smoke.py` chạy khoảng 24 lượt trong một
# ngày — mỗi lần `pytest tests/` chạy tay và mỗi lần `git push` (hook pre-push
# cũng gọi cả bộ, kể cả push XOÁ NHÁNH). Không ai biết cho tới khi nhìn thấy bài
# văn mẫu trong log của Google.
#
# ── DỰNG NGAY LÚC IMPORT, KHÔNG PHẢI LÚC CHẠY TEST ──────────────────────────
# Bản đầu của tôi dựng chốt bằng fixture autouse — tức là chỉ có hiệu lực khi
# một test BẮT ĐẦU CHẠY. Nhưng nhiều lời gọi mạng xảy ra sớm hơn thế: import
# `main` là dựng `vocab_service`, và nó truy vấn Supabase NGAY LÚC IMPORT, tức
# là trong lúc pytest còn đang thu thập. Chốt dựng muộn nhìn không thấy gì
# (codex cục bộ 08/08 vòng 3, P1).
#
# `conftest.py` được import TRƯỚC mọi module test, nên dựng ở tầng module là
# sớm nhất có thể mà không phải viết một plugin riêng.
#
# ── VÌ SAO PHẢI CÓ CẢ CHỐT SDK ──────────────────────────────────────────────
# SDK Gemini đi bằng gRPC — thư viện C tự mở kết nối ở tầng dưới, KHÔNG đụng
# `socket.socket.connect` của Python. Tôi biết vì đã phá thử: chạy chính test
# smoke dưới chốt socket thì nó VẪN gọi tới Google và VẪN pass sau 40 giây.
_LOCAL_HOSTS = {"127.0.0.1", "::1", "localhost", ""}

_REAL_CONNECT = socket.socket.connect
_REAL_GETADDRINFO = socket.getaddrinfo


def _blocked_connect(self, address, *a, **k):
    host = address[0] if isinstance(address, tuple) else str(address)
    if host not in _LOCAL_HOSTS:
        raise RuntimeError(
            f"Test gọi ra ngoài: {host}. Bộ test phải chạy được khi rút mạng. "
            "Hãy mock lời gọi, hoặc đánh dấu @pytest.mark.smoke / "
            "@pytest.mark.livenet nếu nó CỐ Ý cần mạng."
        )
    return _REAL_CONNECT(self, address, *a, **k)


def _blocked_getaddrinfo(host, *a, **k):
    # `socket.create_connection` giải tên TRƯỚC khi connect. Chặn mỗi connect
    # thì resolver chậm hoặc đứt mạng vẫn làm bộ test TREO — đúng cảnh đã ghi
    # trong ghi chú dự án (mất mạng ⇒ treo ~16%, không phải đỏ).
    if str(host) not in _LOCAL_HOSTS:
        raise RuntimeError(
            f"Test tra tên miền ra ngoài: {host}. Bộ test phải chạy được khi rút "
            "mạng — hãy mock lời gọi, hoặc đánh dấu @pytest.mark.smoke / "
            "@pytest.mark.livenet nếu nó CỐ Ý cần mạng."
        )
    return _REAL_GETADDRINFO(host, *a, **k)


socket.socket.connect = _blocked_connect
socket.getaddrinfo = _blocked_getaddrinfo


def _may_use_network(item) -> bool:
    """Ca này có được phép ra ngoài không.

    `smoke` = cố ý tốn tiền. `livenet` = cố ý cần dịch vụ thật (Supabase/RLS,
    thăm dò sức khoẻ đường ghi) — không tốn tiền, và chúng tự bỏ qua khi thiếu
    biến môi trường, nên chặn chúng là làm hỏng một đường kiểm đã có mà chẳng
    được gì.
    """
    return any(item.get_closest_marker(m) for m in ("smoke", "livenet"))


_GEMINI_ORIG: dict = {}


def _blocked_gemini(*_a, **_k):
    raise RuntimeError(
        "Test gọi Gemini THẬT (tốn tiền). Hãy mock `generate_content` / "
        "`generate_content_async`, hoặc đánh dấu @pytest.mark.smoke."
    )


def _set_gemini(blocked: bool) -> None:
    try:
        import google.generativeai as genai
    except Exception:
        return
    for name in ("generate_content", "generate_content_async"):
        _GEMINI_ORIG.setdefault(name, getattr(genai.GenerativeModel, name, None))
        target = _blocked_gemini if blocked else _GEMINI_ORIG[name]
        if target is not None:
            setattr(genai.GenerativeModel, name, target)


# Dựng NGAY LÚC IMPORT, cùng lý do với chốt socket bên trên: một lời gọi xảy ra
# trong lúc THU THẬP thì chưa hook nào chạy, mà đường gRPC của Gemini lại là
# đường chốt socket không thấy (codex cục bộ 08/08 vòng 5).
def _set_network(blocked: bool) -> None:
    socket.socket.connect = _blocked_connect if blocked else _REAL_CONNECT
    socket.getaddrinfo = _blocked_getaddrinfo if blocked else _REAL_GETADDRINFO


_set_gemini(blocked=True)


# HOOK, không phải fixture autouse — và đó là điểm mấu chốt.
#
# Fixture autouse có phạm vi HÀM, nên nó chạy SAU những fixture phạm vi module.
# `test_stack_rls.py` đăng nhập trong fixture phạm vi module: tới lúc autouse
# kịp mở cổng thì lời gọi mạng đã bị chặn và cả bộ lỗi, dù nó mang đúng dấu
# `livenet` (codex cục bộ 08/08 vòng 4). `pytest_runtest_setup` chạy TRƯỚC mọi
# fixture của ca ấy.
def pytest_runtest_setup(item):
    # HAI quyền TÁCH RỜI, không phải một.
    #
    # `livenet` nói "tôi cần Supabase thật", không nói "tôi được phép tiêu tiền".
    # Gộp chúng làm một thì một test RLS vô tình đi qua đường chấm sẽ gọi API
    # tính tiền mà chẳng ai nêu `--run-smoke` (codex cục bộ 08/08 vòng 5).
    _set_network(blocked=not _may_use_network(item))
    _set_gemini(blocked=item.get_closest_marker("smoke") is None)


def pytest_runtest_teardown(item, nextitem):
    # Về trạng thái chặn giữa hai ca: một ca `livenet` không được để cổng mở
    # cho ca thường chạy sau nó.
    _set_network(blocked=True)
    _set_gemini(blocked=True)
