"""Tests for Mục 37 (SPK-FOLLOWUP-1, D-085 / D-475).

Covers every test requirement (a)-(h) in 37.md with zero real AI calls and zero
DB mutations.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException, UploadFile

from routers import grading as grading_router
from routers import pronunciation as pron_router
from routers import questions as questions_router
from routers import sessions as sessions_router
from routers.admin import sessions as admin_sessions_router
from services import ai_router, credits, speaking_followup


class _Resp:
    def __init__(self, data=None, count=None):
        self.data = data if data is not None else []
        self.count = count


class _FakeTable:
    def __init__(self, store: dict[str, list[dict]], name: str, on_insert=None):
        self._store = store
        self._name = name
        self._on_insert = on_insert
        self._op = "select"
        self._filters: list[tuple[str, str, object]] = []
        self._order: str | None = None
        self._limit: int | None = None
        self._payload = None

    def select(self, *_args, **_kwargs):
        self._op = "select"
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = payload
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = payload
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in", col, list(vals)))
        return self

    def is_(self, col, val):
        self._filters.append(("is", col, val))
        return self

    def gt(self, col, val):
        self._filters.append(("gt", col, val))
        return self

    def order(self, col):
        self._order = col
        return self

    def limit(self, n):
        self._limit = n
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self._filters:
            if op == "eq" and row.get(col) != val:
                return False
            if op == "in" and row.get(col) not in val:
                return False
            if op == "is" and val == "null" and row.get(col) is not None:
                return False
            if op == "gt":
                cur = row.get(col)
                if cur is None or str(cur) <= str(val):
                    return False
        return True

    def execute(self):
        rows = self._store.setdefault(self._name, [])
        if self._op == "insert":
            if self._on_insert is not None:
                self._on_insert(self._name, self._payload)
            items = self._payload if isinstance(self._payload, list) else [self._payload]
            inserted = []
            for item in items:
                row = dict(item)
                row.setdefault("id", f"{self._name}-{len(rows) + 1}")
                rows.append(row)
                inserted.append(dict(row))
            return _Resp(inserted)
        if self._op == "update":
            updated = []
            for row in rows:
                if self._matches(row):
                    row.update(self._payload)
                    updated.append(dict(row))
            return _Resp(updated)
        matched = [dict(r) for r in rows if self._matches(r)]
        if self._order:
            matched.sort(key=lambda r: r.get(self._order) or 0)
        if self._limit is not None:
            matched = matched[: self._limit]
        return _Resp(matched, count=len(matched))


class _FakeDB:
    def __init__(self, store: dict[str, list[dict]], on_insert=None):
        self.store = store
        self._on_insert = on_insert

    def table(self, name: str):
        return _FakeTable(self.store, name, on_insert=self._on_insert)


def _eligible_session(session_id: str = "sess-1", user_id: str = "user-1", **overrides) -> dict:
    row = {
        "id": session_id,
        "user_id": user_id,
        "part": 3,
        "mode": "practice",
        "status": "in_progress",
        "sitting_id": None,
        "class_assignment_item_id": None,
        "topic": "Technology",
        "created_at": datetime.now(timezone.utc).isoformat(),
        "last_activity_at": datetime.now(timezone.utc).isoformat(),
        "resume_expires_at": "2099-01-01T00:00:00+00:00",
        "expires_at": None,
    }
    row.update(overrides)
    return row


def _base_store(session: dict, *, graded_last: bool = True, grading_status: str = "completed") -> dict[str, list[dict]]:
    responses = []
    if graded_last:
        responses.append({
            "id": "r-3",
            "session_id": session["id"],
            "question_id": "q-3",
            "transcript": "I think remote work helps families save commuting time.",
            "grading_status": grading_status,
            "overall_band": 7.0 if grading_status == "completed" else None,
            "final_band_p": 7.0 if grading_status == "completed" else None,
            "final_overall_band": 7.0 if grading_status == "completed" else None,
            "feedback": {"band_fc": 7.0, "band_lr": 7.0, "band_gra": 7.0, "band_p": 7.0}
            if grading_status == "completed"
            else None,
        })
    return {
        "sessions": [session],
        "questions": [
            {"id": "q-1", "session_id": session["id"], "part": 3, "order_num": 1, "question_text": "Q1?", "question_type": "opinion"},
            {"id": "q-2", "session_id": session["id"], "part": 3, "order_num": 2, "question_text": "Q2?", "question_type": "analysis"},
            {"id": "q-3", "session_id": session["id"], "part": 3, "order_num": 3, "question_text": "How has remote work changed family life?", "question_type": "comparison"},
        ],
        "responses": responses,
    }


def _patch_auth_and_resume(monkeypatch, user_id: str = "user-1"):
    async def _fake_user(_auth):
        return {"id": user_id, "email": "qa@example.com"}

    monkeypatch.setattr(questions_router, "get_supabase_user", _fake_user)
    monkeypatch.setattr(sessions_router, "get_supabase_user", _fake_user)
    monkeypatch.setattr(grading_router, "get_supabase_user", _fake_user)
    monkeypatch.setattr(questions_router, "require_resume_active", lambda _s: None)
    monkeypatch.setattr(sessions_router, "require_resume_active", lambda _s: None)
    monkeypatch.setattr(grading_router, "require_resume_active", lambda _s: None)


def test_flag_off_returns_404_and_calls_no_ai(monkeypatch):
    """(a) Default flag OFF -> 404, zero AI calls, zero DB writes."""
    _patch_auth_and_resume(monkeypatch)
    monkeypatch.setattr(questions_router.settings, "SPEAKING_FOLLOWUP_ENABLED", False)
    db = _FakeDB(_base_store(_eligible_session()))
    monkeypatch.setattr(questions_router, "supabase_admin", db)
    gen_mock = AsyncMock(return_value="Why do you think that happens?")
    monkeypatch.setattr(speaking_followup, "generate_followup_question", gen_mock)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(questions_router.create_followup_question("sess-1", authorization="Bearer tok"))

    assert exc.value.status_code == 404
    assert gen_mock.await_count == 0
    assert len(db.store["questions"]) == 3


@pytest.mark.parametrize(
    "overrides,expected_status",
    [
        ({"part": 1}, 400),
        ({"part": 2}, 400),
        ({"mode": "test_part"}, 400),
        ({"mode": "test_full"}, 400),
        ({"sitting_id": "sit-1"}, 400),
        ({"class_assignment_item_id": "cai-1"}, 400),
        ({"status": "completed"}, 409),
    ],
)
def test_ineligible_sessions_rejected(monkeypatch, overrides, expected_status):
    """(b) & (b') Only open, self-selected Part 3 practice sessions allowed."""
    _patch_auth_and_resume(monkeypatch)
    monkeypatch.setattr(questions_router.settings, "SPEAKING_FOLLOWUP_ENABLED", True)
    db = _FakeDB(_base_store(_eligible_session(**overrides)))
    monkeypatch.setattr(questions_router, "supabase_admin", db)
    gen_mock = AsyncMock(return_value="Follow-up?")
    monkeypatch.setattr(speaking_followup, "generate_followup_question", gen_mock)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(questions_router.create_followup_question("sess-1", authorization="Bearer tok"))

    assert exc.value.status_code == expected_status
    assert gen_mock.await_count == 0
    assert len(db.store["questions"]) == 3


def test_last_question_must_be_graded(monkeypatch):
    """Rejects follow-up generation before the last Part 3 question is graded."""
    _patch_auth_and_resume(monkeypatch)
    monkeypatch.setattr(questions_router.settings, "SPEAKING_FOLLOWUP_ENABLED", True)

    for store in (
        _base_store(_eligible_session(), graded_last=False),
        _base_store(_eligible_session(), graded_last=True, grading_status="failed"),
    ):
        db = _FakeDB(store)
        monkeypatch.setattr(questions_router, "supabase_admin", db)
        with pytest.raises(HTTPException) as exc:
            asyncio.run(questions_router.create_followup_question("sess-1", authorization="Bearer tok"))
        assert exc.value.status_code == 409
        assert len(db.store["questions"]) == 3


def test_idempotent_double_call_inserts_one_row(monkeypatch):
    """(c) Calling endpoint twice inserts exactly 1 row and skips AI on retry."""
    _patch_auth_and_resume(monkeypatch)
    monkeypatch.setattr(questions_router.settings, "SPEAKING_FOLLOWUP_ENABLED", True)
    db = _FakeDB(_base_store(_eligible_session()))
    monkeypatch.setattr(questions_router, "supabase_admin", db)
    gen_mock = AsyncMock(return_value="How might employers adapt to that change?")
    monkeypatch.setattr(speaking_followup, "generate_followup_question", gen_mock)

    first = asyncio.run(questions_router.create_followup_question("sess-1", authorization="Bearer tok"))
    second = asyncio.run(questions_router.create_followup_question("sess-1", authorization="Bearer tok"))

    assert first["created"] is True
    assert second["created"] is False
    assert first["question"]["id"] == second["question"]["id"]
    assert first["question"]["question_type"] == "followup"
    assert first["question"]["order_num"] == 4
    assert gen_mock.await_count == 1
    assert len([q for q in db.store["questions"] if q.get("question_type") == "followup"]) == 1


def test_concurrent_unique_violation_returns_winning_row(monkeypatch):
    """(c') Losing race on uq_questions_session_part_order returns winning row."""
    _patch_auth_and_resume(monkeypatch)
    monkeypatch.setattr(questions_router.settings, "SPEAKING_FOLLOWUP_ENABLED", True)
    store = _base_store(_eligible_session())
    winner = {
        "id": "q-winner",
        "session_id": "sess-1",
        "part": 3,
        "order_num": 4,
        "question_text": "What role should schools play in preparing for that?",
        "question_type": "followup",
    }

    def _simulate_race(table_name, _payload):
        if table_name == "questions":
            store["questions"].append(dict(winner))
            raise Exception("23505 duplicate key value violates unique constraint uq_questions_session_part_order")

    db = _FakeDB(store, on_insert=_simulate_race)
    monkeypatch.setattr(questions_router, "supabase_admin", db)
    monkeypatch.setattr(
        speaking_followup,
        "generate_followup_question",
        AsyncMock(return_value="Could this shift widen inequality?"),
    )

    result = asyncio.run(questions_router.create_followup_question("sess-1", authorization="Bearer tok"))

    assert result["created"] is False
    assert result["question"]["id"] == "q-winner"
    assert len([q for q in store["questions"] if q.get("question_type") == "followup"]) == 1


def test_generation_error_inserts_no_row(monkeypatch):
    """(g) Provider/validation error returns 502 and leaves questions untouched."""
    _patch_auth_and_resume(monkeypatch)
    monkeypatch.setattr(questions_router.settings, "SPEAKING_FOLLOWUP_ENABLED", True)
    db = _FakeDB(_base_store(_eligible_session()))
    monkeypatch.setattr(questions_router, "supabase_admin", db)
    monkeypatch.setattr(
        speaking_followup,
        "generate_followup_question",
        AsyncMock(side_effect=ai_router.AnthropicAttemptError("timeout")),
    )

    with pytest.raises(HTTPException) as exc:
        asyncio.run(questions_router.create_followup_question("sess-1", authorization="Bearer tok"))

    assert exc.value.status_code == 502
    assert len(db.store["questions"]) == 3


def test_ai_router_uses_configured_model_and_logs_speaking_followup_usage(monkeypatch):
    """(h) Uses config.SPEAKING_FOLLOWUP_MODEL and logs feature='speaking_followup'."""
    logged_rows: list[dict] = []

    async def _fake_log_claude_async(**kw):
        logged_rows.append(kw)

    monkeypatch.setattr(ai_router.ai_usage_logger, "log_claude_async", _fake_log_claude_async)
    monkeypatch.setattr(ai_router.ai_usage_logger, "schedule_usage_log", lambda coro: asyncio.create_task(coro))
    monkeypatch.setattr(ai_router.ai_model_overrides, "get_override", lambda *_a, **_kw: None)
    monkeypatch.setattr("services.rate_limit.enforce_ai_kill_switch", lambda *_a, **_kw: None)

    fake_response = SimpleNamespace(
        content=[SimpleNamespace(type="text", text="Why do some people prefer working from home?")],
        usage=SimpleNamespace(input_tokens=42, output_tokens=11, cache_read_input_tokens=0, cache_write_input_tokens=0),
        stop_reason="end_turn",
    )
    fake_client = SimpleNamespace(
        messages=SimpleNamespace(create=AsyncMock(return_value=fake_response))
    )
    custom_settings = SimpleNamespace(
        ANTHROPIC_API_KEY="sk-test",
        ANTHROPIC_MODEL_SPEAKING_FOLLOWUP="",
        ANTHROPIC_MODEL_FAST="claude-haiku-5-5",
        SPEAKING_FOLLOWUP_MODEL="claude-haiku-5-5",
        ANTHROPIC_TIMEOUT_SECONDS=15.0,
    )

    async def _run():
        res = await speaking_followup.generate_followup_question(
            original_question="How has remote work changed family life?",
            transcript="It lets parents spend more time with kids.",
            user_id="user-1",
            session_id="sess-1",
            client=fake_client,
            settings_obj=custom_settings,
        )
        await asyncio.sleep(0)
        return res

    text = asyncio.run(_run())

    assert text == "Why do some people prefer working from home?"
    create_kwargs = fake_client.messages.create.await_args.kwargs
    assert create_kwargs["model"] == "claude-haiku-5-5"
    assert len(logged_rows) == 1
    assert logged_rows[0]["feature"] == "speaking_followup"
    assert logged_rows[0]["model"] == "claude-haiku-5-5"
    assert logged_rows[0]["user_id"] == "user-1"
    assert logged_rows[0]["session_id"] == "sess-1"


def test_all_three_band_functions_ignore_followup_responses(monkeypatch):
    """(d) Session, admin regrade, and pronunciation expected bands stay identical."""
    store = {
        "sessions": [_eligible_session()],
        "questions": [
            {"id": "q-1", "session_id": "sess-1", "part": 3, "order_num": 1, "question_type": "opinion"},
            {"id": "q-2", "session_id": "sess-1", "part": 3, "order_num": 2, "question_type": "followup"},
        ],
        "responses": [
            {
                "id": "r-1",
                "session_id": "sess-1",
                "question_id": "q-1",
                "grading_status": "completed",
                "overall_band": 6.5,
                "final_overall_band": 6.5,
                "final_band_p": 6.5,
                "feedback": {"band_fc": 6.0, "band_lr": 7.0, "band_gra": 6.5, "band_p": 6.5},
            },
        ],
    }
    db = _FakeDB(store)
    monkeypatch.setattr(sessions_router, "supabase_admin", db)
    monkeypatch.setattr(admin_sessions_router, "supabase_admin", db)

    before_session = sessions_router._compute_session_bands("sess-1")
    before_regrade = admin_sessions_router._regrade_compute_session_bands("sess-1")
    before_pron = pron_router._expected_session_bands(store["responses"], followup_question_ids={"q-2"})

    # Add a wildly different graded follow-up response (band 9.0)
    store["responses"].append({
        "id": "r-2",
        "session_id": "sess-1",
        "question_id": "q-2",
        "grading_status": "completed",
        "overall_band": 9.0,
        "final_overall_band": 9.0,
        "final_band_p": 9.0,
        "feedback": {"band_fc": 9.0, "band_lr": 9.0, "band_gra": 9.0, "band_p": 9.0},
    })

    after_session = sessions_router._compute_session_bands("sess-1")
    after_regrade = admin_sessions_router._regrade_compute_session_bands("sess-1")
    after_pron = pron_router._expected_session_bands(store["responses"], followup_question_ids={"q-2"})

    assert after_session == before_session
    assert after_regrade == before_regrade
    assert after_pron == before_pron
    assert after_session["overall_band"] == 6.5
    assert after_regrade["overall_band"] == 6.5
    assert after_pron["overall_band"] == 6.5

    # Unanswered or failed follow-up must not block admin regrade completeness.
    store["responses"].pop()
    assert admin_sessions_router._regrade_incomplete_response_ids("sess-1") == []


def test_complete_session_excludes_followup_from_asked_and_saved(monkeypatch):
    """(f) All-bands-null completion succeeds whether followup is skipped or failed."""
    _patch_auth_and_resume(monkeypatch)
    monkeypatch.setattr(sessions_router, "bind_owned_attempt", lambda _s: None)

    for followup_case in ("none", "skipped", "failed"):
        store = {
            "sessions": [_eligible_session()],
            "questions": [
                {"id": "q-1", "session_id": "sess-1", "part": 3, "order_num": 1, "question_type": "opinion"},
            ],
            "responses": [
                {
                    "id": "r-1",
                    "session_id": "sess-1",
                    "question_id": "q-1",
                    "grading_status": "failed",
                    "overall_band": None,
                    "feedback": None,
                },
            ],
        }
        if followup_case in ("skipped", "failed"):
            store["questions"].append(
                {"id": "q-f", "session_id": "sess-1", "part": 3, "order_num": 2, "question_type": "followup"}
            )
        if followup_case == "failed":
            store["responses"].append({
                "id": "r-f",
                "session_id": "sess-1",
                "question_id": "q-f",
                "grading_status": "failed",
                "overall_band": None,
                "feedback": None,
            })

        db = _FakeDB(store)
        monkeypatch.setattr(sessions_router, "supabase_admin", db)
        result = asyncio.run(sessions_router.complete_session("sess-1", authorization="Bearer tok"))
        assert result["status"] == "completed"


def test_grading_followup_skips_credits_but_keeps_daily_rate_limit(monkeypatch):
    """(e) & (e') Follow-up skips acharge_plan/_reserve_speaking_credit, keeps rate limit."""
    _patch_auth_and_resume(monkeypatch)
    store = {
        "sessions": [_eligible_session()],
        "questions": [
            {"id": "q-f", "session_id": "sess-1", "part": 3, "order_num": 4, "question_text": "Why?", "question_type": "followup"},
        ],
        "responses": [],
    }
    db = _FakeDB(store)
    monkeypatch.setattr(grading_router, "supabase_admin", db)

    async def _fake_aexecute(fn):
        return fn(db).execute()

    monkeypatch.setattr(grading_router, "aexecute", _fake_aexecute)
    monkeypatch.setattr(grading_router, "require_speaking_entitlement", lambda *_a, **_kw: None)
    monkeypatch.setattr(grading_router, "bind_owned_attempt", lambda _s: None)
    monkeypatch.setattr(grading_router, "refuse_if_class_session_archived", AsyncMock(return_value=None))

    charge_mock = AsyncMock(return_value=credits.ChargePlan(metered=True, reason="online"))
    reserve_mock = AsyncMock()
    rate_mock = MagicMock()
    record_mock = MagicMock()
    monkeypatch.setattr(grading_router.credits, "acharge_plan", charge_mock)
    monkeypatch.setattr(grading_router, "_reserve_speaking_credit", reserve_mock)
    monkeypatch.setattr(grading_router, "enforce_grading_rate_limit", rate_mock)
    monkeypatch.setattr(grading_router, "record_grading_attempt", record_mock)

    # Stop cleanly right after rate-limit & credit decision via empty audio (422).
    empty_upload = UploadFile(filename="a.webm", file=BytesIO(b""))
    with pytest.raises(HTTPException) as exc:
        asyncio.run(
            grading_router.grade_response_endpoint(
                session_id="sess-1",
                question_id="q-f",
                audio_file=empty_upload,
                background_tasks=MagicMock(),
                authorization="Bearer tok",
            )
        )

    assert exc.value.status_code == 422
    assert charge_mock.await_count == 0
    assert reserve_mock.await_count == 0
    assert rate_mock.call_count == 1
    assert record_mock.call_count == 1

    # Regular Part 3 question must still invoke acharge_plan normally.
    store["questions"].append(
        {"id": "q-reg", "session_id": "sess-1", "part": 3, "order_num": 3, "question_text": "Q?", "question_type": "opinion"}
    )
    with pytest.raises(HTTPException) as exc_reg:
        asyncio.run(
            grading_router.grade_response_endpoint(
                session_id="sess-1",
                question_id="q-reg",
                audio_file=UploadFile(filename="b.webm", file=BytesIO(b"")),
                background_tasks=MagicMock(),
                authorization="Bearer tok",
            )
        )
    assert exc_reg.value.status_code == 422
    assert charge_mock.await_count == 1


def test_get_session_exposes_followup_enabled_only_when_flag_on_and_eligible(monkeypatch):
    """get_session reports followup_enabled=False when flag is off or session ineligible."""
    _patch_auth_and_resume(monkeypatch)
    monkeypatch.setattr(sessions_router, "attach_playback_urls", AsyncMock(return_value=None))
    monkeypatch.setattr(
        sessions_router.retention_policy,
        "content_window",
        lambda _uid: sessions_router.retention_policy.DEFAULT_WINDOW,
    )
    monkeypatch.setattr(sessions_router, "_eligible_for_previous_same_topic", lambda _s: False)

    store = _base_store(_eligible_session())
    monkeypatch.setattr(sessions_router, "supabase_admin", _FakeDB(store))

    monkeypatch.setattr(sessions_router.settings, "SPEAKING_FOLLOWUP_ENABLED", False)
    off = asyncio.run(sessions_router.get_session("sess-1", MagicMock(), authorization="Bearer tok"))
    assert off["followup_enabled"] is False

    monkeypatch.setattr(sessions_router.settings, "SPEAKING_FOLLOWUP_ENABLED", True)
    on = asyncio.run(sessions_router.get_session("sess-1", MagicMock(), authorization="Bearer tok"))
    assert on["followup_enabled"] is True

    store_p1 = _base_store(_eligible_session(part=1))
    monkeypatch.setattr(sessions_router, "supabase_admin", _FakeDB(store_p1))
    p1 = asyncio.run(sessions_router.get_session("sess-1", MagicMock(), authorization="Bearer tok"))
    assert p1["followup_enabled"] is False


def test_followup_reads_the_columns_the_resume_check_needs(monkeypatch):
    """The session read must name real columns: ``sessions`` has no
    ``last_activity_at`` or ``expires_at`` (Postgres answers 42703), and
    ``require_resume_active`` needs ``resume_expires_at``."""
    async def _fake_user(_auth):
        return {"id": "user-1", "email": "qa@example.com"}

    seen: list[str] = []

    class _RecordingTable(_FakeTable):
        def select(self, columns="*", **kwargs):
            if self._name == "sessions":
                seen.append(columns)
            return super().select(columns, **kwargs)

    class _RecordingDB(_FakeDB):
        def table(self, name: str):
            return _RecordingTable(self.store, name)

    monkeypatch.setattr(questions_router, "get_supabase_user", _fake_user)
    monkeypatch.setattr(questions_router.settings, "SPEAKING_FOLLOWUP_ENABLED", True)
    monkeypatch.setattr(questions_router, "supabase_admin", _RecordingDB(_base_store(_eligible_session())))
    monkeypatch.setattr(
        speaking_followup, "generate_followup_question",
        AsyncMock(return_value="Why do you think that happens?"),
    )

    result = asyncio.run(questions_router.create_followup_question("sess-1", authorization="Bearer tok"))

    assert result["created"] is True
    columns = {c.strip() for c in seen[0].split(",")}
    assert "resume_expires_at" in columns
    assert not columns & {"last_activity_at", "expires_at"}


class _ProjectingTable(_FakeTable):
    """Returns only the selected columns, as PostgREST does."""

    _columns = "*"

    def select(self, columns="*", **_kwargs):
        self._columns = columns
        return super().select(columns)

    def execute(self):
        res = super().execute()
        if self._op == "select" and self._columns != "*":
            keep = [c.strip() for c in self._columns.split(",")]
            res.data = [{c: row.get(c) for c in keep} for row in res.data]
        return res


class _ProjectingDB(_FakeDB):
    def table(self, name: str):
        return _ProjectingTable(self.store, name, on_insert=self._on_insert)


@pytest.mark.parametrize("expiry,status", [("2099-01-01T00:00:00+00:00", None), ("2020-01-01T00:00:00+00:00", 410), (None, 410)])
def test_followup_uses_the_real_resume_deadline(monkeypatch, expiry, status):
    """The real lifecycle guard runs on exactly the columns the route selects."""
    guard = questions_router.require_resume_active
    _patch_auth_and_resume(monkeypatch)
    monkeypatch.setattr(questions_router, "require_resume_active", guard)
    monkeypatch.setattr(questions_router.settings, "SPEAKING_FOLLOWUP_ENABLED", True)
    db = _ProjectingDB(_base_store(_eligible_session(resume_expires_at=expiry)))
    monkeypatch.setattr(questions_router, "supabase_admin", db)
    gen_mock = AsyncMock(return_value="How might employers adapt to that change?")
    monkeypatch.setattr(speaking_followup, "generate_followup_question", gen_mock)

    call = questions_router.create_followup_question("sess-1", authorization="Bearer tok")
    if status is None:
        assert asyncio.run(call)["created"] is True
        return
    with pytest.raises(HTTPException) as exc:
        asyncio.run(call)
    assert exc.value.status_code == status
    assert gen_mock.await_count == 0


@pytest.mark.parametrize("mode", ["practice", "test_full"])
def test_flag_off_session_without_followup_keeps_its_band_and_a_failed_read_saves_nothing(monkeypatch, mode):
    """Flag off: same band as before; if the question-type read fails, the
    session is not finalized with a guessed band, and a retry succeeds."""
    _patch_auth_and_resume(monkeypatch)
    monkeypatch.setattr(sessions_router, "bind_owned_attempt", lambda _s: None)
    monkeypatch.setattr(sessions_router.settings, "SPEAKING_FOLLOWUP_ENABLED", False)
    db = _FakeDB(_base_store(_eligible_session(mode=mode)))
    monkeypatch.setattr(sessions_router, "supabase_admin", db)

    def _down(*_a):
        raise RuntimeError("questions read failed")

    with monkeypatch.context() as m:
        m.setattr(speaking_followup, "load_followup_question_ids", _down)
        with pytest.raises(HTTPException) as exc:
            asyncio.run(sessions_router.complete_session("sess-1", authorization="Bearer tok"))
    assert exc.value.status_code == 422
    assert db.store["sessions"][0]["status"] == "in_progress"
    assert db.store["sessions"][0].get("overall_band") is None

    result = asyncio.run(sessions_router.complete_session("sess-1", authorization="Bearer tok"))
    assert result["status"] == "completed" and result["overall_band"] == 7.0
