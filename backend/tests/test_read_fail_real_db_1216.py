"""Unit tests for Mục 1216 Commit 2 (`--db real`) harness.

Runs 100% offline in the sandbox (zero Postgres, zero loopback TCP required).
"""
from __future__ import annotations

import asyncio
import base64
import json
import os
import subprocess
import sys
from pathlib import Path

import httpx
import pytest

BACKEND_DIR = Path(__file__).resolve().parent.parent
TESTS_DIR = Path(__file__).resolve().parent
SCRIPTS_DIR = BACKEND_DIR / "scripts"
for _p in (str(BACKEND_DIR), str(TESTS_DIR), str(SCRIPTS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import measure_read_fail_wrong_write_1194 as m1194  # noqa: E402
import read_fail_real_db_1216 as r1216  # noqa: E402


def _base_env(**overrides: str) -> dict[str, str]:
    env = {
        "REAL_DB_PG_URL": "postgresql://postgres@127.0.0.1:55953",
        "REAL_DB_NAME": "aver_1216_test",
        "REAL_DB_TEMPLATE": "aver_tpl",
        "REAL_DB_PGRST_URL": "http://127.0.0.1:4410",
        "REAL_DB_PGRST_BIN": "/usr/local/bin/postgrest",
        "REAL_DB_PROXY_PORT": "4411",
        "REAL_DB_APP_PORT": "4412",
        "REAL_DB_JWT_SECRET": "fake-local-test-secret-1216",
    }
    env.update(overrides)
    return env


@pytest.mark.parametrize(
    "bad_url",
    [
        "",
        "http://example.com:4410",
        "https://supabase.co",
        "http://10.0.0.5:4410",
        "http://127.0.0.1@evil.com:4410",
        "ftp://127.0.0.1:4410",
    ],
)
def test_ensure_local_url_rejects_non_local(bad_url: str) -> None:
    with pytest.raises(r1216.LocalOnlyError):
        r1216.ensure_local_url(bad_url, name="TEST_URL")


@pytest.mark.parametrize(
    "good_url",
    [
        "http://127.0.0.1:4410",
        "http://localhost:4410",
        "http://[::1]:4410",
        "postgresql://postgres@127.0.0.1:55953",
        "postgresql://postgres@localhost:5432",
    ],
)
def test_ensure_local_url_accepts_loopback(good_url: str) -> None:
    assert r1216.ensure_local_url(good_url, name="TEST_URL") == good_url


def test_config_from_env_rejects_remote_pg_and_unsafe_db_name() -> None:
    with pytest.raises(r1216.LocalOnlyError):
        r1216.RealDbConfig.from_env(_base_env(REAL_DB_PG_URL="postgresql://u:p@db.prod.example.com:5432"))
    with pytest.raises(r1216.LocalOnlyError):
        r1216.RealDbConfig.from_env(_base_env(REAL_DB_PGRST_URL="https://remote.example.com"))
    with pytest.raises(r1216.LocalOnlyError):
        r1216.RealDbConfig.from_env(_base_env(REAL_DB_NAME="production_main"))

    cfg = r1216.RealDbConfig.from_env(_base_env())
    cmds = r1216.build_fresh_db_commands(cfg)
    assert len(cmds) == 2
    assert "aver_1216_test" in " ".join(cmds[0])
    assert "aver_tpl" in " ".join(cmds[0])
    assert "permissions" in " ".join(cmds[1])


def test_cli_db_real_rejects_non_local_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for k, v in _base_env(REAL_DB_PGRST_URL="http://remote-host.internal:4410").items():
        monkeypatch.setenv(k, v)
    with pytest.raises(r1216.LocalOnlyError):
        m1194.main(["--db", "real"])


def test_cli_db_real_exits_nonzero_without_postgres(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    out_file = tmp_path / "1216-bang.md"
    for k, v in _base_env(
        REAL_DB_PG_URL="postgresql://postgres@127.0.0.1:59999",
        REAL_DB_OUTPUT_PATH=str(out_file),
    ).items():
        monkeypatch.setenv(k, v)
    rc = m1194.main(["--db", "real"])
    assert rc != 0
    out = capsys.readouterr().out
    assert "real_db_done rc=2" in out
    assert out_file.exists()
    assert "Chưa đo" in out_file.read_text(encoding="utf-8")


def test_real_db_suite_row_sort_and_flush_caches_and_milestones(tmp_path: Path) -> None:
    # #4: reversed Postgres row order MUST diff empty after canonical sort.
    snap_a = {
        "rows": [
            {"id": "11111111-1111-4111-8111-111111111111", "label": "alpha", "updated_at": "2026-01-01T00:00:00Z"},
            {"id": "22222222-2222-4222-8222-222222222222", "label": "beta", "updated_at": "2026-01-01T00:00:00Z"},
        ]
    }
    snap_b_reversed = {
        "rows": [
            {"id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "label": "beta", "updated_at": "2026-02-01T00:00:00Z"},
            {"id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "label": "alpha", "updated_at": "2026-02-01T00:00:00Z"},
        ]
    }
    assert r1216.diff_real_db_snapshots(snap_a, snap_b_reversed) == {}

    # #3: flush_server_caches covers real cache modules including
    # feature_flags._buyer_cache and quiz_service._common VersionedContentCache.
    import types
    class _ClearableCache:
        def __init__(self) -> None:
            self.items = {"b1": 1}
        def clear(self) -> None:
            self.items.clear()
    fake_bank_cache = _ClearableCache()
    fake_cards_cache = _ClearableCache()
    fake_mods = {
        "services.feature_flags": types.SimpleNamespace(_buyer_cache={"u1": True}),
        "services.quiz_service._common": types.SimpleNamespace(
            _bank_content_cache=fake_bank_cache,
            _word_cards_cache=fake_cards_cache,
        ),
    }
    saved = {k: sys.modules.get(k) for k in fake_mods}
    try:
        sys.modules.update(fake_mods)
        cleared = r1216.flush_server_caches()
        assert "services.feature_flags._buyer_cache.clear()" in cleared
        assert "services.quiz_service._common._bank_content_cache.clear()" in cleared
        assert "services.quiz_service._common._word_cards_cache.clear()" in cleared
        assert fake_mods["services.feature_flags"]._buyer_cache == {}
        assert fake_bank_cache.items == {}
        assert fake_cards_cache.items == {}
    finally:
        for k, v in saved.items():
            if v is None:
                sys.modules.pop(k, None)
            else:
                sys.modules[k] = v

    # #5: run_real_db_suite wires verify_milestones() and writes the table.
    out_file = tmp_path / "suite-1216.md"
    cfg = r1216.RealDbConfig.from_env(_base_env(REAL_DB_OUTPUT_PATH=str(out_file)))

    def _fake_measure(spec: r1216.RealDbRouteSpec, _cfg: r1216.RealDbConfig, fault_idx: int | None) -> dict:
        if fault_idx is None:
            return {
                "status": 200,
                "read_sequence": ["GET /users"],
                "rpc_calls": 1,
                "rpc_names": ["fn_demo"],
                "seed_snap": {},
                "snap": {"t": [{"v": 1}]},
                "body": {"score": 7.0},
            }
        return {
            "status": 503,
            "replay_status": 200,
            "rpc_calls": 1,
            "rpc_names": ["fn_demo"],
            "snap": {},
            "replay_snap": {"t": [{"v": 1}]},
            "body": None,
            "fake_was_clean_reject": spec.order == 1,
        }

    rows, milestones, rc = r1216.run_real_db_suite(cfg, measure_fn=_fake_measure)
    assert rc == 0
    assert len(rows) == 15
    assert milestones.fake_clean_reject_matches_real is True
    assert milestones.two_runs_identical is True
    assert out_file.exists()


def test_make_reading_live_measure_fn_runs_full_loop_end_to_end(tmp_path: Path) -> None:
    from starlette.applications import Starlette
    from starlette.responses import JSONResponse
    from starlette.routing import Route

    cloned_count = 0
    sql_calls: list[str] = []

    def _clone(_cfg: r1216.RealDbConfig) -> None:
        nonlocal cloned_count
        cloned_count += 1

    def _run_sql(_db_url: str, sql: str) -> str:
        sql_calls.append(sql)
        if sql.startswith("SELECT relname"):
            return "reading_test_attempts\nreading_tests"
        if sql.startswith("SELECT COALESCE(json_object_agg"):
            assert '"reading_test_attempts"' in sql and '"reading_tests"' in sql
            return '{"reading_test_attempts": [{"id":"11111111-1111-4111-8111-111111111111","status":"in_progress"}]}'
        return ""

    async def _upstream(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=[{"id": "11111111-1111-4111-8111-111111111111"}])

    proxy_app, proxy_state = r1216.create_fault_proxy_app(
        "http://127.0.0.1:4410",
        transport=httpx.MockTransport(_upstream),
    )

    async def _fake_reading_handler(_req) -> JSONResponse:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=proxy_app),
            base_url="http://127.0.0.1",
        ) as pclient:
            r = await pclient.get("/rest/v1/reading_tests?select=*")
            if r.status_code >= 500:
                return JSONResponse({"detail": "timeout"}, status_code=503)
        return JSONResponse({"score": 8.0, "correct_count": 35})

    fake_app = Starlette(routes=[
        Route("/api/reading/test/{test_id}/attempts", _fake_reading_handler, methods=["POST"]),
        Route("/api/reading/test/attempts/{attempt_id}/submit", _fake_reading_handler, methods=["POST"]),
        Route("/api/listening/tests/{test_id}/attempts", _fake_reading_handler, methods=["POST"]),
        Route("/api/listening/tests/attempts/{attempt_id}/answers", _fake_reading_handler, methods=["PATCH"]),
        Route("/api/listening/tests/attempts/{attempt_id}/submit", _fake_reading_handler, methods=["POST"]),
        Route("/sessions", _fake_reading_handler, methods=["POST"]),
        Route("/sessions/{session_id}/responses", _fake_reading_handler, methods=["POST"]),
        Route("/api/flashcards/{vocab_id}/review", _fake_reading_handler, methods=["POST"]),
        Route("/api/vocabulary-sets/sessions/{session_id}/submit", _fake_reading_handler, methods=["POST"]),
        Route("/api/vocabulary-sets/{set_id}/sessions", _fake_reading_handler, methods=["POST"]),
        Route("/api/vocabulary-sets/sessions/{session_id}/answers", _fake_reading_handler, methods=["POST"]),
        Route("/api/quiz/course/full-retry", _fake_reading_handler, methods=["POST"]),
        Route("/api/quiz/course/pronunciation/submit", _fake_reading_handler, methods=["POST"]),
        Route("/sessions/finalize-full-test", _fake_reading_handler, methods=["POST"]),
        Route("/api/mock-exams/{code}/sittings", _fake_reading_handler, methods=["POST"]),
    ])

    fake_baseline = tmp_path / "fake-baseline.md"
    fake_baseline.write_text(
        "| `POST /api/listening/tests/{test_id}/attempts` | 1 | `reading_tests` | Từ chối sạch |\n",
        encoding="utf-8",
    )
    out_file = tmp_path / "reading-e2e.md"
    cfg = r1216.RealDbConfig.from_env(_base_env(
        REAL_DB_OUTPUT_PATH=str(out_file),
        REAL_DB_FAKE_BASELINE_TABLE=str(fake_baseline),
    ))
    measure_fn = r1216.make_reading_live_measure_fn(
        app=fake_app,
        proxy_app=proxy_app,
        proxy_state=proxy_state,
        run_sql=_run_sql,
        clone_db=_clone,
    )
    rows, milestones, rc = r1216.run_real_db_suite(cfg, measure_fn=measure_fn)
    # All 15 routes measured as Từ chối sạch -> rc == 0
    assert rc == 0
    assert cloned_count == 60  # (2 clean + 1 fault + 1 replay) * 15 supported routes
    assert len(rows) == 15
    assert all(r.label == r1216.LABEL_CLEAN_REJECT for r in rows)
    assert milestones.fake_clean_reject_matches_real is True
    assert milestones.without_1191_reading_red is None
    assert "without_1191_reading_red" in milestones.notes
    assert milestones.two_runs_identical is True
    assert out_file.exists()
    text = out_file.read_text(encoding="utf-8")
    assert "Từ chối sạch" in text
    assert "Giới hạn phép so giờ" in text
    assert "notes" in text


def test_proxy_fault_injection_get_head_and_rpc_counting() -> None:
    async def _run() -> None:
        upstream_hits: list[str] = []

        async def _upstream_handler(request: httpx.Request) -> httpx.Response:
            upstream_hits.append(f"{request.method} {request.url.path}")
            return httpx.Response(200, json={"ok": True, "path": request.url.path})

        upstream_transport = httpx.MockTransport(_upstream_handler)
        app, state = r1216.create_fault_proxy_app("http://127.0.0.1:4410", transport=upstream_transport)

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://proxy.local") as client:
            # Arm fault at 2nd GET/HEAD for 2 consecutive reads.
            r_arm = await client.post("/_fault_ctrl", json={"action": "arm", "fault_at": 2, "fault_count": 2})
            assert r_arm.status_code == 200

            r1 = await client.get("/rest/v1/reading_tests?id=eq.1")
            r2 = await client.head("/rest/v1/reading_test_attempts")
            r3 = await client.get("/rest/v1/users")
            r4 = await client.post("/rest/v1/rpc/fn_guard_owned_mock_attempt", json={})
            r5 = await client.get("/rest/v1/reading_tests?id=eq.2")

            assert r1.status_code == 200
            assert r2.status_code == 500
            assert r3.status_code == 500
            assert r3.json()["code"] == "57014"
            assert r4.status_code == 200
            assert r5.status_code == 200

            # Auth user endpoint works with synthetic JWT payload.
            tok_payload = base64.urlsafe_b64encode(json.dumps({"sub": "u1", "email": "t@example.com"}).encode()).rstrip(b"=").decode()
            r_auth = await client.get("/auth/v1/user", headers={"Authorization": f"Bearer h.{tok_payload}.s"})
            assert r_auth.status_code == 200
            assert r_auth.json()["id"] == "u1"

            # Storage sign endpoint works.
            r_stor = await client.post("/storage/v1/object/sign/audio", json={"paths": ["a.mp3"]})
            assert r_stor.status_code == 200
            assert r_stor.json()[0]["path"] == "a.mp3"

            snap = state.snapshot()
            assert snap["reads"] == 4
            assert snap["injected_count"] == 2
            assert snap["rpc_calls"] == 1
            assert snap["rpc_names"] == ["fn_guard_owned_mock_attempt"]
            assert "POST /rpc/fn_guard_owned_mock_attempt" in upstream_hits

    asyncio.run(_run())


def test_ordinal_id_normalization_and_mismatch_detection() -> None:
    snap_clean = {
        "attempts": [{"id": "11111111-1111-4111-8111-111111111111", "submitted_at": "2026-01-01T00:00:00Z"}],
        "artifacts": [{"id": "22222222-2222-4222-8222-222222222222", "attempt_id": "11111111-1111-4111-8111-111111111111"}],
    }
    snap_same_rel = {
        "attempts": [{"id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "submitted_at": "2026-01-02T00:00:00Z"}],
        "artifacts": [{"id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "attempt_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}],
    }
    snap_wrong_fk = {
        "attempts": [{"id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "submitted_at": "2026-01-02T00:00:00Z"}],
        "artifacts": [{"id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "attempt_id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc"}],
    }
    assert r1216.diff_real_db_snapshots(snap_clean, snap_same_rel) == {}
    diff = r1216.diff_real_db_snapshots(snap_clean, snap_wrong_fk)
    assert diff  # FK mismatch MUST be caught (never dropped)
    assert any("id" in cols for cols in diff.values())


def test_response_check_catches_wrong_score_on_200() -> None:
    clean_body = {
        "attempt_id": "11111111-1111-4111-8111-111111111111",
        "test_id": "22222222-2222-4222-8222-222222222222",
        "score": 8.0,
        "correct_count": 35,
        "submitted_at": "2026-01-01T00:00:00Z",
    }
    same_body = {
        "attempt_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "test_id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "score": 8.0,
        "correct_count": 35,
        "submitted_at": "2026-01-05T00:00:00Z",
    }
    wrong_score = dict(same_body, score=4.0, correct_count=10)

    ok, _ = r1216.compare_response_bodies(clean_body, same_body)
    assert ok is True

    lbl, note, _ = r1216.classify_real_db_fault(
        clean_status=200,
        fault_status=200,
        replay_status=None,
        seed_snap={},
        clean_snap={},
        fault_snap={},
        replay_snap=None,
        clean_body=clean_body,
        fault_body=wrong_score,
        check_response=True,
    )
    assert lbl == r1216.LABEL_WRONG_WRITE_OK
    assert "score" in note


def test_unstable_clean_read_sequence_becomes_unmeasured() -> None:
    ok, _ = r1216.check_clean_read_sequence_determinism(
        ["GET /users", "GET /reading_tests"],
        ["GET /users", "GET /mock_exams"],
    )
    assert ok is False
    lbl, _, _ = r1216.classify_real_db_fault(
        clean_status=200,
        fault_status=200,
        replay_status=None,
        seed_snap={},
        clean_snap={},
        fault_snap={},
        replay_snap=None,
        clean_reads_stable=False,
    )
    assert lbl == r1216.LABEL_UNMEASURED


def test_15_routes_and_milestones_and_markdown_render() -> None:
    assert len(r1216.TARGET_15_REAL_DB_ROUTES) == 15
    assert [s.order for s in r1216.TARGET_15_REAL_DB_ROUTES] == list(range(1, 16))
    assert ("POST", "/api/reading/test/attempts/{attempt_id}/submit") in r1216.RESPONSE_CHECK_ROUTES
    assert ("POST", "/api/listening/tests/attempts/{attempt_id}/submit") in r1216.RESPONSE_CHECK_ROUTES
    assert ("POST", "/api/reading/test/{test_id}/attempts") in r1216.RESPONSE_CHECK_ROUTES

    report = r1216.verify_milestones(
        reading_labels_without_1191=[r1216.LABEL_WRONG_WRITE_OK],
        fake_clean_reject_route_label=r1216.LABEL_CLEAN_REJECT,
        run1_labels={("POST /sessions", 1): r1216.LABEL_CLEAN_REJECT},
        run2_labels={("POST /sessions", 1): r1216.LABEL_CLEAN_REJECT},
    )
    assert report.without_1191_reading_red is True
    assert report.fake_clean_reject_matches_real is True
    assert report.two_runs_identical is True

    md = r1216.render_real_db_table(
        [
            r1216.RealDbRow(
                order=1,
                method="POST",
                path="/api/reading/test/{test_id}/attempts",
                read_idx=1,
                rpc_calls=2,
                rpc_names=("fn_a", "fn_b"),
                fault_kind="read_fail_1x",
                fault_status=503,
                replay_status=200,
                fault_diff="từ chối, 0 ghi, gửi lại đạt",
                replay_diff="giống lượt sạch",
                label=r1216.LABEL_CLEAN_REJECT,
            )
        ],
        base_label="test",
        milestones=report,
    )
    assert "Số RPC" in md
    assert "fn_a, fn_b" in md
    assert "1/15" in md


_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa"
_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb"


def test_extra_log_row_does_not_renumber_exam_tables() -> None:
    clean = {"reading_test_attempts": [{"id": _A + "1", "score": 3}]}
    fault = {
        "error_logs": [{"id": _B + "9", "message": "timeout"}],
        "reading_test_attempts": [{"id": _B + "1", "score": 3}],
    }
    assert set(r1216.diff_real_db_snapshots(clean, fault)) == {"error_logs"}


def test_refusal_that_only_logged_is_a_clean_reject() -> None:
    seed = {"reading_test_attempts": [{"id": _A + "1", "status": "in_progress"}]}
    clean = {"reading_test_attempts": [{"id": _A + "1", "status": "submitted"}]}
    log = {"error_logs": [{"id": _B + "9", "message": "timeout"}]}

    def _label(fault_snap: dict) -> str:
        return r1216.classify_real_db_fault(
            clean_status=200, fault_status=500, replay_status=200, seed_snap=seed,
            clean_snap=clean, fault_snap=fault_snap, replay_snap={**clean, **log},
        )[0]

    assert _label({**seed, **log}) == r1216.LABEL_CLEAN_REJECT
    # A learner row written before the refusal is still reported.
    assert _label({**clean, **log}) == r1216.LABEL_ERR_AFTER_WRITE


def test_two_different_clean_runs_leave_the_route_unmeasured(tmp_path: Path) -> None:
    cfg = r1216.RealDbConfig.from_env(_base_env(REAL_DB_OUTPUT_PATH=str(tmp_path / "bang.md")))
    calls = 0

    def _measure(_spec, _cfg, _fault):
        nonlocal calls
        calls += 1
        return {"status": 200, "body": {}, "read_sequence": ["GET /a"], "snap": {"codes": [{"code": f"rnd{calls}"}]}}

    rows, _milestones, rc = r1216.run_real_db_suite(cfg, measure_fn=_measure)
    assert rc == 1
    assert {r.label for r in rows} == {r1216.LABEL_UNMEASURED}
    assert "codes(code)" in rows[0].fault_diff


def test_clock_values_without_at_suffix_compare_by_presence() -> None:
    assert r1216.compare_response_bodies({"server_now": "x", "score": 1}, {"server_now": "y", "score": 1})[0]
    assert not r1216.compare_response_bodies({"server_now": "x"}, {"server_now": None})[0]
    assert not r1216.compare_response_bodies({"time_spent_seconds": 3, "score": 1}, {"time_spent_seconds": 4, "score": 2})[0]


def test_flush_clears_the_buyer_and_course_caches() -> None:
    from services import course_outline, feature_flags
    from services.quiz_service import _common as quiz_common

    feature_flags._buyer_cache["u"] = (9e9, True)
    course_outline._course_lesson_binding_cache = (None, True, 9e9)
    quiz_common._bank_content_cache._entries[("bank-1", (1, "t"))] = (9e9, [{"id": "q1"}])
    quiz_common._word_cards_cache._entries["topic-1"] = (9e9, [{"word": "a"}])
    cleared = r1216.flush_server_caches()
    assert feature_flags._buyer_cache == {}
    assert course_outline._course_lesson_binding_cache is None
    assert quiz_common._bank_content_cache._entries == {}
    assert quiz_common._word_cards_cache._entries == {}
    assert "services.quiz_service._common._bank_content_cache.clear()" in cleared
    assert "services.quiz_service._common._word_cards_cache.clear()" in cleared


def test_listening_seed_sql_includes_required_migration_columns() -> None:
    assert "test_type" in r1216.LISTENING_SEED_SQL
    assert "'test_section'" in r1216.LISTENING_SEED_SQL
    assert "audio_storage_path" in r1216.LISTENING_SEED_SQL
    assert "audio_duration_seconds" in r1216.LISTENING_SEED_SQL
    assert "audio_size_bytes" in r1216.LISTENING_SEED_SQL
    assert "accent_tag" in r1216.LISTENING_SEED_SQL
    assert "transcript" in r1216.LISTENING_SEED_SQL
    assert "resume_expires_at" in r1216.LISTENING_ATTEMPT_SQL
    assert "interval '1 hour'" in r1216.LISTENING_ATTEMPT_SQL


def test_next_batch_seed_sql_includes_required_migration_columns() -> None:
    assert "flashcard_enabled" in r1216.FLASHCARD_SEED_SQL
    assert "user_vocabulary" in r1216.FLASHCARD_SEED_SQL
    assert "flashcard_reviews" in r1216.FLASHCARD_SEED_SQL
    assert "vocabulary_id" in r1216.FLASHCARD_SEED_SQL
    assert "ease_factor" in r1216.FLASHCARD_SEED_SQL
    assert "vocab_cards" in r1216.VOCAB_SET_SEED_SQL
    assert "vocabulary_sets" in r1216.VOCAB_SET_SEED_SQL
    assert "vocabulary_set_revisions" in r1216.VOCAB_SET_SEED_SQL
    assert "published_revision" in r1216.VOCAB_SET_SEED_SQL
    assert "created_by" in r1216.VOCAB_SET_SEED_SQL
    assert "vocabulary_set_sessions" in r1216.VOCAB_SESSION_LEARN_SQL
    assert "start_payload" in r1216.VOCAB_SESSION_LEARN_SQL
    assert "'test'" in r1216.VOCAB_SESSION_TEST_SQL
    assert "mock_exams" in r1216.MOCK_EXAM_SEED_SQL
    assert "exam_mode" in r1216.MOCK_EXAM_SEED_SQL
    assert "'sequential'" in r1216.MOCK_EXAM_SEED_SQL
    assert len(r1216.SUPPORTED_LIVE_PATHS) == 15


def test_final_batch_seed_sql_and_wav_and_ai_stub_restore() -> None:
    import io
    import wave

    assert len(r1216.SUPPORTED_LIVE_PATHS) == len(r1216.TARGET_15_REAL_DB_ROUTES) == 15
    assert r1216.SUPPORTED_LIVE_PATHS == {s.path for s in r1216.TARGET_15_REAL_DB_ROUTES}

    # Speaking scopes + session/question + Full Test 9/1/5 chain.
    assert "practice_single" in r1216.SPEAKING_ACCESS_CODE_SQL
    assert "practice_full" in r1216.SPEAKING_ACCESS_CODE_SQL
    assert "resume_expires_at" in r1216.SPEAKING_SESSION_SQL
    assert "full_test_attempt_id" in r1216.FULL_TEST_SEED_SQL
    assert "generate_series(1, 9)" in r1216.FULL_TEST_SEED_SQL
    assert "generate_series(1, 5)" in r1216.FULL_TEST_SEED_SQL
    assert "grading_status" in r1216.FULL_TEST_SEED_SQL
    assert "overall_band" in r1216.FULL_TEST_SEED_SQL

    # Course assignment & pronunciation schema constraints.
    assert "cohorts" in r1216.COURSE_SEED_SQL
    assert "students" in r1216.COURSE_SEED_SQL
    assert "quiz_banks" in r1216.COURSE_SEED_SQL
    assert "class_assignments" in r1216.COURSE_SEED_SQL
    assert "'course'" in r1216.COURSE_SEED_SQL
    assert "class_assignment_items" in r1216.COURSE_SEED_SQL
    assert "retry_full" in r1216.COURSE_SEED_SQL
    assert "course_pronunciation_sets" in r1216.COURSE_PRON_SET_SQL
    assert "content_hash" in r1216.COURSE_PRON_SET_SQL
    assert "playback_rates" in r1216.COURSE_PRON_SET_SQL

    # Synthetic WAV is valid mono 16kHz 16-bit PCM >= 350 ms.
    wav_bytes = r1216._make_synthetic_wav_bytes()
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        assert wf.getnchannels() == 1
        assert wf.getsampwidth() == 2
        assert wf.getframerate() == 16_000
        assert wf.getnframes() >= int(16_000 * 0.7)

    # AI/STT stubs install deterministically and always restore original callables.
    from routers import grading as grading_router
    from services import course_pronunciation as cp_service

    orig_stt = grading_router.transcribe_from_bytes
    orig_grade = grading_router.claude_grader.grade_response
    orig_judge = grading_router.get_judge
    orig_grammar = grading_router.get_grammar_check_service
    orig_pron_safe = grading_router._assess_pronunciation_safe
    orig_pron_sampled = grading_router._assess_pronunciation_sampled
    with r1216._fake_ai_providers_for_route("/sessions/{session_id}/responses"):
        assert grading_router.transcribe_from_bytes is not orig_stt
        assert grading_router.claude_grader.grade_response is not orig_grade
        stt_out = asyncio.run(grading_router.transcribe_from_bytes(wav_bytes, filename="answer.wav"))
        assert stt_out["duration_seconds"] >= 15.0
        assert len(stt_out["transcript"].split()) >= 40
        grade_out = asyncio.run(grading_router.claude_grader.grade_response())
        assert grade_out["overall_band"] == 6.0
    assert grading_router.transcribe_from_bytes is orig_stt
    assert grading_router.claude_grader.grade_response is orig_grade
    assert grading_router.get_judge is orig_judge
    assert grading_router.get_grammar_check_service is orig_grammar
    assert grading_router._assess_pronunciation_safe is orig_pron_safe
    assert grading_router._assess_pronunciation_sampled is orig_pron_sampled

    orig_azure = cp_service.azure_pronunciation.assess_pronunciation
    with r1216._fake_ai_providers_for_route("/api/quiz/course/pronunciation/submit"):
        assert cp_service.azure_pronunciation.assess_pronunciation is not orig_azure
        az_out = asyncio.run(cp_service.azure_pronunciation.assess_pronunciation())
        assert cp_service._provider_detected_speech(az_out) is True
    assert cp_service.azure_pronunciation.assess_pronunciation is orig_azure


def test_fake_baseline_matching_is_line_scoped(tmp_path: Path) -> None:
    fake_baseline = tmp_path / "fake-baseline-mismatch.md"
    fake_baseline.write_text(
        "| 1 | `POST /api/reading/test/{test_id}/attempts` | 1 | Từ chối sạch |\n"
        "| 3 | `POST /api/listening/tests/{test_id}/attempts` | 1 | Ghi sai mà báo xong |\n",
        encoding="utf-8",
    )
    cfg = r1216.RealDbConfig.from_env(_base_env(
        REAL_DB_OUTPUT_PATH=str(tmp_path / "out.md"),
        REAL_DB_FAKE_BASELINE_TABLE=str(fake_baseline),
    ))

    def _measure(spec, _cfg, fault_idx):
        if spec.order != 3:
            return {"status": "unmeasured", "reason": "skip", "read_sequence": []}
        if fault_idx is None:
            return {"status": 200, "read_sequence": ["GET /a"], "snap": {"t": [{"v": 1}]}}
        return {"status": 503, "replay_status": 200, "snap": {}, "replay_snap": {"t": [{"v": 1}]}}

    _rows, milestones, rc = r1216.run_real_db_suite(cfg, measure_fn=_measure)
    assert rc == 1
    assert milestones.fake_clean_reject_matches_real is None
    assert "khong_tim_thay" in milestones.notes["fake_clean_reject_matches_real"]


LISTENING_START = "POST /api/listening/tests/{test_id}/attempts"


def test_fake_milestone_compares_the_same_table_and_keeps_a_disagreement() -> None:
    fake = [[LISTENING_START, "page", "2", "users", "Từ chối sạch"],
            [LISTENING_START, "page", "3", "listening_tests", "Từ chối sạch"]]
    clean = r1216.LABEL_CLEAN_REJECT
    # The sign-in read is refused on every route: it is not evidence.
    assert r1216.match_fake_clean_reject(fake, {(LISTENING_START, "users"): [clean]}) is None
    assert r1216.match_fake_clean_reject(fake, {(LISTENING_START, "listening_tests"): [clean]}) == (
        LISTENING_START, "listening_tests", clean)
    worse = {(LISTENING_START, "listening_tests"): [clean, r1216.LABEL_WRONG_WRITE_OK]}
    assert r1216.match_fake_clean_reject(fake, worse)[2] == r1216.LABEL_WRONG_WRITE_OK


def test_reading_milestone_is_filled_from_the_table_measured_without_the_fix(tmp_path: Path) -> None:
    def _skip(_spec, _cfg, _idx):
        return {"status": "unmeasured", "reason": "skip", "read_sequence": []}

    def _milestone(label: str):
        table = tmp_path / "without-1191.md"
        table.write_text(
            f"| 2 | `{r1216.READING_SUBMIT_ROUTE}` | 1 | Từ chối sạch |\n"
            f"| 2 | `{r1216.READING_SUBMIT_ROUTE}` | 7 | {label} |\n"
            f"| 5 | `POST /api/other` | 7 | Kẹt |\n", encoding="utf-8")
        cfg = r1216.RealDbConfig.from_env(_base_env(
            REAL_DB_OUTPUT_PATH=str(tmp_path / "out.md"), REAL_DB_BASELINE_NO_1191_TABLE=str(table)))
        return r1216.run_real_db_suite(cfg, measure_fn=_skip)[1]

    assert _milestone("Ghi sai mà báo xong").without_1191_reading_red is True
    assert _milestone("Đạt").without_1191_reading_red is False


def test_measurement_run_overrides_real_provider_keys() -> None:
    env = {"ANTHROPIC_API_KEY": "real", "GEMINI_API_KEY": "real", "HTTPS_PROXY": "http://proxy:3128"}
    r1216.m1194.block_outbound_calls(env)
    assert "real" not in env.values()
    assert env["HTTPS_PROXY"] == env["grpc_proxy"] == "http://127.0.0.1:9"


def test_fake_speaking_grade_fills_both_response_shapes() -> None:
    from routers import grading as grading_router

    with r1216._fake_ai_providers_for_route("/sessions/{session_id}/responses"):
        grade = asyncio.run(grading_router.claude_grader.grade_response())
    for is_practice in (True, False):
        payload = grading_router._build_response_payload(
            is_practice, response_id="r", partial=False, transcript="t", duration_sec=25.0,
            confidence=0.9, assessment_confidence="high", score_confidence="high",
            grading=grade, signals={},
        )
        assert payload["overall_band"] == 6.0


def test_flashcard_switch_is_on_only_while_the_route_is_measured() -> None:
    from routers import flashcards as flashcards_router

    before = flashcards_router.settings.FLASHCARD_ENABLED
    with r1216._fake_ai_providers_for_route("/api/flashcards/{vocab_id}/review"):
        assert flashcards_router.settings.FLASHCARD_ENABLED is True
    assert flashcards_router.settings.FLASHCARD_ENABLED is before


def test_refused_seed_marks_only_its_own_route_unmeasured(tmp_path: Path) -> None:
    base = {
        "status": 200, "body": {}, "snap": {}, "seed_snap": {},
        "read_sequence": ["GET /things"], "rpc_calls": 0, "rpc_names": [],
    }

    def _measure(spec, _cfg, _fault):
        if spec.path == "/api/flashcards/{vocab_id}/review":
            raise RuntimeError('psql failed: ERROR:  column "gone" does not exist\nLINE 1: ...')
        return dict(base)

    cfg = r1216.RealDbConfig.from_env(_base_env(
        REAL_DB_OUTPUT_PATH=str(tmp_path / "bang.md"),
        REAL_DB_PRIVATE_CASES_PATH=str(tmp_path / "rieng.md"),
    ))
    rows, _milestones, rc = r1216.run_real_db_suite(cfg, measure_fn=_measure)
    unmeasured = [r for r in rows if r.label == r1216.LABEL_UNMEASURED]
    assert rc == 1
    assert [r.path for r in unmeasured] == ["/api/flashcards/{vocab_id}/review"]
    assert 'column "gone" does not exist' in unmeasured[0].fault_diff
    assert len({(r.method, r.path) for r in rows}) == 15


def test_full_test_finalizer_keeps_its_polls_without_the_waiting(monkeypatch: pytest.MonkeyPatch) -> None:
    from routers import sessions as sessions_router

    polls: list[int] = []
    done: list[str] = []

    async def _no_observe(_ids: list[str]) -> None:
        return None

    def _ready(_ids: list[str]) -> bool:
        polls.append(1)
        return len(polls) == 3

    monkeypatch.setattr(sessions_router, "_check_all_responses_graded", _ready)
    monkeypatch.setattr(sessions_router, "_complete_session_internal", done.append)
    monkeypatch.setattr(sessions_router, "observe_speaking_background", _no_observe)
    with r1216._fake_ai_providers_for_route("/sessions/finalize-full-test"):
        asyncio.run(asyncio.wait_for(sessions_router._bg_finalize_full_test(["a", "b", "c"]), timeout=2))
    assert (len(polls), done) == (3, ["a", "b", "c"])
    assert sessions_router.asyncio is asyncio


def test_flush_drops_the_knowledge_point_index(monkeypatch: pytest.MonkeyPatch) -> None:
    from services import kp_evidence

    monkeypatch.setattr(kp_evidence, "_kp_index", {("grammar", "x", ""): "id"})
    r1216.flush_server_caches()
    assert kp_evidence._kp_index is None


SHELL = SCRIPTS_DIR / "run_1216_real_db.sh"


def _fake_cluster(
    tmp_path: Path,
    live: str,
    *,
    marker: str | None = r1216.DISPOSABLE_MARKER_VALUE,
    symlink_marker: bool = False,
) -> tuple[Path, Path]:
    """A psql that says which data folder it serves, records any other call, then fails."""
    log, own = tmp_path / "psql.log", tmp_path / "own"
    own.mkdir()
    (tmp_path / "other").mkdir()
    marker_path = own / r1216.DISPOSABLE_MARKER_NAME
    if symlink_marker:
        target = tmp_path / "marker_target"
        target.write_text(r1216.DISPOSABLE_MARKER_VALUE + "\n", encoding="utf-8")
        marker_path.symlink_to(target)
    elif marker is not None:
        marker_path.write_text(marker + "\n", encoding="utf-8")
    fake = tmp_path / "psql"
    fake.write_text(
        f'#!/bin/bash\ncase "$*" in *"SHOW data_directory"*) echo "{tmp_path / live}"; '
        f'[ -z "${{PGHOSTADDR:-}}" ]; exit;; esac\n'
        f'echo "${{PGHOSTADDR:-none}} $*" >> "{log}"\nexit 9\n')
    fake.chmod(0o755)
    return log, own


def _run_shell(
    tmp_path: Path,
    live: str = "own",
    *,
    marker: str | None = r1216.DISPOSABLE_MARKER_VALUE,
    symlink_marker: bool = False,
    **overrides: str,
) -> tuple[int, str]:
    log, own = _fake_cluster(tmp_path, live, marker=marker, symlink_marker=symlink_marker)
    env = {
        "PATH": f"{tmp_path}{os.pathsep}/usr/bin{os.pathsep}/bin",
        "REAL_DB_PG_URL": "postgresql://postgres@127.0.0.1:55953", "REAL_DB_PG_DATA": str(own),
        "REAL_DB_NAME": "aver_1216_test", "REAL_DB_PGRST_BIN": "/bin/false",
        "REAL_DB_PY": sys.executable, "REAL_DB_WORKDIR": str(tmp_path), **overrides,
    }
    done = subprocess.run(["bash", str(SHELL)], env=env, capture_output=True, text=True, timeout=30)
    return done.returncode, log.read_text() if log.exists() else ""


@pytest.mark.parametrize("bad", [
    {"REAL_DB_PG_URL": "postgresql://postgres@db.example.invalid:5432"},
    {"REAL_DB_PG_URL": "postgresql://postgres@db.example.invalid:5432/x?application_name=@127.0.0.1:1"},
    {"REAL_DB_PG_URL": "postgresql://a@127.0.0.1:1@db.example.invalid:5432"},
    {"REAL_DB_PG_URL": "postgresql://postgres@127.0.0.1:1,db.example.invalid:5432"},
    {"REAL_DB_PG_URL": "postgresql://postgres@127.0.0.1:1/?host=db.example.invalid&x="},
    {"REAL_DB_NAME": "postgres"},
    {"REAL_DB_NAME": "test"},
    {"REAL_DB_NAME": "prod_test"},
    {"REAL_DB_NAME": "prod_test_85"},
    {"REAL_DB_NAME": "my85db"},
    {"REAL_DB_NAME": "aver_test"},
    {"REAL_DB_NAME": "aver_1216"},
    {"REAL_DB_NAME": 'x"; drop database "test'},
    {"REAL_DB_NAME": "aver_1216_test", "REAL_DB_TEMPLATE": "aver_1216_test"},
    {"REAL_DB_TEMPLATE": 'aver_tpl" owner "x'},
    {"live": "other"},
    {"live": "missing"},
    {"marker": None},
    {"marker": "wrong-marker"},
    {"symlink_marker": True},
    {"REAL_DB_PG_DATA": "/no/such/folder"},
])
def test_shell_refuses_before_any_database_command(tmp_path: Path, bad: dict) -> None:
    assert _run_shell(tmp_path, **bad) == (2, "")


@pytest.mark.parametrize("bad_name", [
    "test", "prod_test", "prod_test_85", "my85db", "aver_test", "aver_1216", "AVER_1216_TEST", "postgres",
])
def test_python_refuses_loose_db_names(bad_name: str) -> None:
    with pytest.raises(r1216.LocalOnlyError):
        r1216.ensure_safe_test_db_name(bad_name)


def test_shell_ignores_an_inherited_server_address(tmp_path: Path) -> None:
    code, calls = _run_shell(tmp_path, PGHOSTADDR="203.0.113.9")
    assert code == 9 and calls.startswith("none ") and "drop database" in calls


@pytest.mark.parametrize("live,declared,marker,symlink_marker,reaches", [
    ("own", True, r1216.DISPOSABLE_MARKER_VALUE, False, True),
    ("own", True, None, False, False),
    ("own", True, "wrong-marker", False, False),
    ("own", True, r1216.DISPOSABLE_MARKER_VALUE, True, False),
    ("other", True, r1216.DISPOSABLE_MARKER_VALUE, False, False),
    ("missing", True, r1216.DISPOSABLE_MARKER_VALUE, False, False),
    ("own", False, r1216.DISPOSABLE_MARKER_VALUE, False, False),
])
def test_each_rebuild_from_python_checks_the_cluster_first(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
        live: str, declared: bool, marker: str | None, symlink_marker: bool, reaches: bool) -> None:
    log, own = _fake_cluster(tmp_path, live, marker=marker, symlink_marker=symlink_marker)
    monkeypatch.setenv("PATH", f"{tmp_path}{os.pathsep}/usr/bin{os.pathsep}/bin")
    monkeypatch.setenv("PGHOSTADDR", "203.0.113.9")
    cfg = r1216.RealDbConfig.from_env(_base_env(**({"REAL_DB_PG_DATA": str(own)} if declared else {})))
    measure = r1216.make_reading_live_measure_fn()
    spec = r1216.TARGET_15_REAL_DB_ROUTES[0]
    with pytest.raises(subprocess.CalledProcessError if reaches else r1216.LocalOnlyError):
        measure(spec, cfg, None)
    calls = log.read_text() if log.exists() else ""
    assert (calls.startswith("none ") and "drop database" in calls) if reaches else calls == ""


def test_a_response_pointing_at_another_seeded_paper_is_not_a_pass() -> None:
    paper, other, made_1, made_2 = (f"00000000-0000-4000-8000-00000000000{n}" for n in "1234")
    seed = {"reading_tests": [{"id": paper}, {"id": other}]}

    def label(fault_body: dict[str, str]) -> str:
        return r1216.classify_real_db_fault(
            clean_status=200, fault_status=200, replay_status=None, seed_snap=seed, clean_snap=seed,
            fault_snap=seed, replay_snap=None, clean_body={"attempt_id": made_1, "test_id": paper},
            fault_body=fault_body, check_response=True)[0]

    assert label({"attempt_id": made_2, "test_id": paper}) == r1216.LABEL_PASS
    assert label({"attempt_id": made_2, "test_id": other}) == r1216.LABEL_WRONG_WRITE_OK


def test_two_measurements_that_disagree_fail_the_run() -> None:
    key = ("/x", 1)
    same = r1216.verify_milestones(run1_labels={key: "a"}, run2_labels={key: "a"})
    differ = r1216.verify_milestones(run1_labels={key: "a"}, run2_labels={key: "b"})
    assert r1216.suite_exit_code([], same) == 0
    assert r1216.suite_exit_code([], differ) == 1


def test_old_base_run_imports_the_old_backend_first(tmp_path: Path) -> None:
    code = ("import sys, measure_read_fail_wrong_write_1194 as m; p = sys.path;"
            f"print(p.index({str(tmp_path)!r}) < p.index(str(m.BACKEND_DIR)))")
    env = {**os.environ, "PYTHONPATH": m1194.old_base_pythonpath(tmp_path)}
    done = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True, timeout=120)
    assert done.stdout.strip().endswith("True"), done.stderr[-500:]
