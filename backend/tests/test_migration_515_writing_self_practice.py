"""PG + static checks for migration 515 (WRITINGSELF-0106 / D-020 K-D20c)."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import tempfile
import time
from urllib.parse import urlparse
from uuid import uuid4

import pytest

BACKEND = Path(__file__).resolve().parents[1]
MIGRATION = BACKEND / "migrations" / "515_writing_self_practice.sql"
ROLLBACK = BACKEND / "migrations" / "rollback" / "515_writing_self_practice.sql"
REGISTER_TSV = BACKEND / "migrations" / "register.tsv"
FORWARD_POLICY_TSV = BACKEND / "migrations" / "forward-policy.tsv"

PREREQ_SQL = """
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role BYPASSRLS; END IF;
END $$;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.update_updated_at_column()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    NEW.updated_at := clock_timestamp();
    RETURN NEW;
END;
$$;

CREATE TABLE public.users (
    id uuid PRIMARY KEY,
    email text NOT NULL DEFAULT 'u@example.test',
    role text NOT NULL DEFAULT 'student',
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.students (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    full_name text NOT NULL DEFAULT 'Learner',
    student_code text NOT NULL DEFAULT 'STU-1'
);

CREATE TABLE public.student_cohort_memberships (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    cohort_id uuid NOT NULL,
    is_active boolean NOT NULL DEFAULT true
);

CREATE TABLE public.writing_prompts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    task_type text NOT NULL DEFAULT 'task2',
    title text NOT NULL DEFAULT 'Prompt',
    is_active boolean NOT NULL DEFAULT true,
    exam_only boolean NOT NULL DEFAULT false
);

CREATE TABLE public.writing_essays (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    task_type text NOT NULL DEFAULT 'task2',
    status text NOT NULL DEFAULT 'pending',
    review_mode text,
    analysis_level text NOT NULL DEFAULT 'standard',
    selected_model text,
    word_count integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    delivered_at timestamptz,
    error_message text,
    sitting_id uuid,
    grading_skipped_at timestamptz,
    deleted_at timestamptz
);

CREATE TABLE public.writing_assignments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    essay_id uuid REFERENCES public.writing_essays(id) ON DELETE SET NULL,
    student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    prompt_id uuid REFERENCES public.writing_prompts(id) ON DELETE SET NULL,
    deadline timestamptz
);

CREATE TABLE public.writing_jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    essay_id uuid NOT NULL REFERENCES public.writing_essays(id) ON DELETE CASCADE,
    job_type text NOT NULL DEFAULT 'analyze',
    status text NOT NULL DEFAULT 'queued',
    max_attempts integer NOT NULL DEFAULT 3
);

CREATE OR REPLACE FUNCTION public.fn_deliver_writing_essay_instant(p_essay_id uuid)
RETURNS jsonb
LANGUAGE sql
AS $$
    SELECT jsonb_build_object('status', 'delivered', 'essay_id', p_essay_id);
$$;
"""


def _find_pg_bins() -> Path | None:
    candidates = [
        shutil.which("psql"),
        "/opt/homebrew/bin/psql",
        "/usr/local/bin/psql",
    ]
    for c in candidates:
        if c:
            p = Path(c).parent
            if all((p / b).is_file() for b in ("initdb", "pg_ctl", "psql")):
                return p
    return None


@contextmanager
def _pg_runner():
    """Yield (dsn_base_fn, run_sql_fn) backed by TEST_PG_URL or an ephemeral local PG cluster."""
    raw = os.environ.get("TEST_PG_URL", "")
    if raw and shutil.which("psql"):
        parsed = urlparse(raw)
        assert parsed.scheme in {"postgres", "postgresql"}
        assert parsed.hostname in {"127.0.0.1", "localhost", "::1"} and not parsed.query
        env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
        env["PGCONNECT_TIMEOUT"] = "5"
        psql_bin = shutil.which("psql")

        def _url(db: str) -> str:
            return parsed._replace(path="/" + db).geturl()

        def _run(db: str, sql: str, check: bool = True):
            res = subprocess.run(
                [psql_bin, _url(db), "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-f", "-"],
                input=sql, capture_output=True, text=True, env=env, timeout=45,
            )
            if check:
                assert res.returncode == 0, res.stderr
                return res.stdout.strip()
            return res

        yield _run
        return

    bins = _find_pg_bins()
    if not bins:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("Migration 515 PG tests require TEST_PG_URL or local initdb/pg_ctl/psql")
        pytest.skip("Neither TEST_PG_URL nor local initdb/pg_ctl/psql is available")

    with tempfile.TemporaryDirectory(prefix="aver_pg515_") as tmp:
        tmp_path = Path(tmp)
        data_dir = tmp_path / "data"
        pw_file = tmp_path / "pw"
        pw_file.write_text("averpass\n", encoding="utf-8")
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]

        env = {"PATH": f"{bins}:/usr/local/bin:/usr/bin:/bin", "LC_ALL": "C.UTF-8", "PGPASSWORD": "averpass"}
        init = subprocess.run(
            [str(bins / "initdb"), "-D", str(data_dir), "--username=postgres",
             "--auth-host=scram-sha-256", "--auth-local=trust", "--pwfile", str(pw_file),
             "--no-locale", "--encoding=UTF8"],
            env=env, capture_output=True, text=True, timeout=45,
        )
        if init.returncode != 0:
            if os.environ.get("REQUIRE_PG") != "1" and "Operation not permitted" in init.stderr:
                pytest.skip("Local sandbox blocks PostgreSQL initdb shared memory")
            assert init.returncode == 0, init.stderr
        start = subprocess.run(
            [str(bins / "pg_ctl"), "-D", str(data_dir), "-l", str(tmp_path / "pg.log"),
             "-o", f"-h 127.0.0.1 -k '' -p {port} -F", "-w", "start"],
            env=env, capture_output=True, text=True, timeout=45,
        )
        assert start.returncode == 0, start.stderr
        try:
            def _run(db: str, sql: str, check: bool = True):
                res = subprocess.run(
                    [str(bins / "psql"), f"postgresql://postgres:averpass@127.0.0.1:{port}/{db}",
                     "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-f", "-"],
                    input=sql, capture_output=True, text=True, env=env, timeout=45,
                )
                if check:
                    assert res.returncode == 0, res.stderr
                    return res.stdout.strip()
                return res

            yield _run
        finally:
            subprocess.run(
                [str(bins / "pg_ctl"), "-D", str(data_dir), "-m", "immediate", "-w", "stop"],
                env=env, capture_output=True, text=True, timeout=30,
            )


@pytest.fixture(scope="module")
def pg_db():
    with _pg_runner() as run:
        db = "m515_" + uuid4().hex[:12]
        run("postgres", f"CREATE DATABASE {db};")
        try:
            run(db, PREREQ_SQL)
            sql_515 = MIGRATION.read_text(encoding="utf-8")
            run(db, sql_515)
            run(db, sql_515)  # idempotency
            yield lambda sql, check=True: run(db, sql, check=check), db, run
        finally:
            run("postgres", f"DROP DATABASE IF EXISTS {db} WITH (FORCE);")


# ── Static checks ─────────────────────────────────────────────────────────────

def test_515_ledgers_and_sql_hygiene():
    assert MIGRATION.is_file()
    assert ROLLBACK.is_file()
    sql = MIGRATION.read_text(encoding="utf-8")
    assert "BEGIN;" in sql and "SET LOCAL lock_timeout = '5s';" in sql
    assert "ENABLE ROW LEVEL SECURITY" in sql
    assert "FROM PUBLIC, anon, authenticated" in sql

    reg_rows = [r for r in REGISTER_TSV.read_text(encoding="utf-8").splitlines() if r.startswith("515\t")]
    assert len(reg_rows) == 1
    assert "515_writing_self_practice.sql" in reg_rows[0]

    fp_rows = [r for r in FORWARD_POLICY_TSV.read_text(encoding="utf-8").splitlines() if r.startswith("515_writing_self_practice.sql\t")]
    assert len(fp_rows) == 1
    assert "\tpending_feature\twriting_self_practice\t" in fp_rows[0]

    from services.account_data_inventory import entries
    covered = {e.table for e in entries()}
    assert {
        "writing_self_practice_sessions",
        "writing_self_practice_daily_quota",
        "writing_self_practice_quota_events",
    }.issubset(covered)


# ── Real PostgreSQL checks ────────────────────────────────────────────────────

def _seed_learner(psql_fn) -> tuple[str, str, str]:
    uid = str(uuid4())
    sid = str(uuid4())
    pid = str(uuid4())
    psql_fn(f"""
        INSERT INTO public.users (id, email) VALUES ('{uid}', '{uid}@example.test');
        INSERT INTO public.students (id, user_id, full_name, student_code)
        VALUES ('{sid}', '{uid}', 'Lan Anh', 'LA-{sid[:4]}');
        INSERT INTO public.writing_prompts (id, task_type, title, is_active, exam_only)
        VALUES ('{pid}', 'task2', 'Environment', true, false);
    """)
    return uid, sid, pid


def test_rls_and_grants_block_client_roles(pg_db):
    psql_fn, _, _ = pg_db
    for role in ("anon", "authenticated"):
        res = psql_fn(
            f"SET ROLE {role}; SELECT count(*) FROM public.writing_self_practice_sessions;",
            check=False,
        )
        assert res.returncode != 0
        res_rpc = psql_fn(
            f"SET ROLE {role}; SELECT public.fn_writing_self_practice_reserve('{uuid4()}', '{uuid4()}', '{uuid4()}');",
            check=False,
        )
        assert res_rpc.returncode != 0


def test_session_trigger_word_count_and_unique_in_progress(pg_db):
    psql_fn, _, _ = pg_db
    uid, sid, pid = _seed_learner(psql_fn)
    sess_id = psql_fn(f"""
        INSERT INTO public.writing_self_practice_sessions (student_id, user_id, prompt_id, draft_text)
        VALUES ('{sid}', '{uid}', '{pid}', 'hello   world   again')
        RETURNING id;
    """)
    assert psql_fn(f"SELECT word_count FROM public.writing_self_practice_sessions WHERE id='{sess_id}';") == "3"

    # Second active session for same (student_id, prompt_id) must fail.
    dup = psql_fn(f"""
        INSERT INTO public.writing_self_practice_sessions (student_id, user_id, prompt_id, draft_text)
        VALUES ('{sid}', '{uid}', '{pid}', 'dup');
    """, check=False)
    assert dup.returncode != 0

    # Verify trg_writing_self_practice_sessions_updated_at fires on UPDATE.
    before_ts = psql_fn(f"SELECT updated_at FROM public.writing_self_practice_sessions WHERE id='{sess_id}';")
    psql_fn(f"UPDATE public.writing_self_practice_sessions SET draft_text = 'four words are here' WHERE id='{sess_id}';")
    after_row = psql_fn(
        f"SELECT word_count, (updated_at > '{before_ts}'::timestamptz) "
        f"FROM public.writing_self_practice_sessions WHERE id='{sess_id}';"
    )
    assert after_row == "4|t"

    # Once submitted, a new retry session on the same prompt is allowed.
    psql_fn(f"UPDATE public.writing_self_practice_sessions SET status='submitted' WHERE id='{sess_id}';")
    retry_id = psql_fn(f"""
        INSERT INTO public.writing_self_practice_sessions (student_id, user_id, prompt_id, draft_text)
        VALUES ('{sid}', '{uid}', '{pid}', 'retry')
        RETURNING id;
    """)
    assert retry_id != sess_id


def test_uq_writing_jobs_active_analyze(pg_db):
    psql_fn, _, _ = pg_db
    _, sid, _ = _seed_learner(psql_fn)
    eid = psql_fn(f"INSERT INTO public.writing_essays (student_id) VALUES ('{sid}') RETURNING id;")
    psql_fn(f"INSERT INTO public.writing_jobs (essay_id, job_type, status) VALUES ('{eid}', 'analyze', 'queued');")
    dup = psql_fn(
        f"INSERT INTO public.writing_jobs (essay_id, job_type, status) VALUES ('{eid}', 'analyze', 'running');",
        check=False,
    )
    assert dup.returncode != 0


def test_reserve_limit_configurable_no_cap_and_concurrent_final_slot(pg_db):
    psql_fn, db, run_raw = pg_db
    uid, sid, pid = _seed_learner(psql_fn)

    # Use p_daily_limit = 4 (proves no hardcoded <= 3 cap in DB).
    for i in range(3):
        s = psql_fn(f"""
            INSERT INTO public.writing_self_practice_sessions (student_id, user_id, prompt_id, status)
            VALUES ('{sid}', '{uid}', '{pid}', 'in_progress') RETURNING id;
        """)
        req = str(uuid4())
        r = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_reserve('{uid}', '{s}', '{req}', 4, 30);"))
        assert r["status"] == "reserved" and r["used_count"] == i + 1
        eid = psql_fn(f"INSERT INTO public.writing_essays (student_id, is_self_practice, self_practice_prompt_id, self_practice_committed) VALUES ('{sid}', true, '{pid}', false) RETURNING id;")
        st = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_stage_essay('{req}', {r['lease_generation']}, '{eid}');"))
        assert st["status"] == "staged"
        c = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_commit('{s}', '{req}', {r['lease_generation']}, '{eid}', 'sha', 100);"))
        assert c["status"] == "committed"

    # Now used_count == 3 with limit == 4 -> 1 final slot left; race two distinct request_ids concurrently.
    pid2 = str(uuid4())
    psql_fn(f"INSERT INTO public.writing_prompts (id) VALUES ('{pid2}');")
    s_a = psql_fn(f"INSERT INTO public.writing_self_practice_sessions (student_id, user_id, prompt_id) VALUES ('{sid}', '{uid}', '{pid}') RETURNING id;")
    s_b = psql_fn(f"INSERT INTO public.writing_self_practice_sessions (student_id, user_id, prompt_id) VALUES ('{sid}', '{uid}', '{pid2}') RETURNING id;")

    def _call(sess, req):
        raw = run_raw(db, f"SELECT public.fn_writing_self_practice_reserve('{uid}', '{sess}', '{req}', 4, 30);")
        return json.loads(raw)

    with ThreadPoolExecutor(max_workers=2) as pool:
        f1 = pool.submit(_call, s_a, str(uuid4()))
        f2 = pool.submit(_call, s_b, str(uuid4()))
        outcomes = [f1.result(), f2.result()]

    statuses = sorted(o["status"] for o in outcomes)
    assert statuses == ["limit_reached", "reserved"]


def test_fenced_lease_in_progress_expiry_takeover_and_refund(pg_db):
    psql_fn, _, _ = pg_db
    uid, sid, pid = _seed_learner(psql_fn)
    sess = psql_fn(
        f"INSERT INTO public.writing_self_practice_sessions (student_id, user_id, prompt_id) "
        f"VALUES ('{sid}', '{uid}', '{pid}') RETURNING id;"
    )
    req1, req2 = str(uuid4()), str(uuid4())

    r1 = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_reserve('{uid}', '{sess}', '{req1}', 3, 30);"))
    assert r1["status"] == "reserved" and r1["lease_generation"] == 1

    # Duplicate submit with same request_id while lease live -> submission_in_progress
    dup_same = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_reserve('{uid}', '{sess}', '{req1}', 3, 30);"))
    assert dup_same["status"] == "submission_in_progress"

    # Expire lease manually and take over with req2 -> refunds req1 and increments generation to 2
    psql_fn(f"UPDATE public.writing_self_practice_sessions SET submit_lease_expires_at = now() - interval '5 seconds' WHERE id='{sess}';")
    r2 = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_reserve('{uid}', '{sess}', '{req2}', 3, 30);"))
    assert r2["status"] == "reserved" and r2["lease_generation"] == 2 and r2["used_count"] == 1

    # Stale executor holding gen=1 must be rejected by both commit and release
    eid_stale = psql_fn(f"INSERT INTO public.writing_essays (student_id, is_self_practice) VALUES ('{sid}', true) RETURNING id;")
    stale_commit = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_commit('{sess}', '{req1}', 1, '{eid_stale}', 'sha', 50);"))
    assert stale_commit["status"] == "stale_lease"
    stale_rel = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_release('{req2}', 1, NULL);"))
    assert stale_rel["status"] == "stale_lease"

    # Valid commit with gen=2 -> committed; replay with req2 -> replay
    eid_good = psql_fn(
        f"INSERT INTO public.writing_essays (student_id, is_self_practice, self_practice_prompt_id, self_practice_committed) "
        f"VALUES ('{sid}', true, '{pid}', false) RETURNING id;"
    )
    staged_good = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_stage_essay('{req2}', 2, '{eid_good}');"))
    assert staged_good["status"] == "staged"
    committed = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_commit('{sess}', '{req2}', 2, '{eid_good}', 'sha', 50);"))
    assert committed["status"] == "committed" and committed["essay_id"] == eid_good
    replay = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_reserve('{uid}', '{sess}', '{req2}', 3, 30);"))
    assert replay["status"] == "already_committed" and replay["essay_id"] == eid_good

    # Release by essay_id on terminal AI fail refunds quota once and is idempotent
    rel1 = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_release(NULL, NULL, '{eid_good}');"))
    assert rel1["status"] == "refunded"
    assert psql_fn(f"SELECT used_count FROM public.writing_self_practice_daily_quota WHERE user_id='{uid}' AND quota_date='{rel1['quota_date']}';") == "0"
    rel2 = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_release(NULL, NULL, '{eid_good}');"))
    assert rel2["status"] == "already_refunded"

    # Refunded request_id on an in_progress session can reacquire
    sess2 = psql_fn(
        f"INSERT INTO public.writing_self_practice_sessions (student_id, user_id, prompt_id) "
        f"VALUES ('{sid}', '{uid}', '{pid}') RETURNING id;"
    )
    req3 = str(uuid4())
    res3 = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_reserve('{uid}', '{sess2}', '{req3}', 3, 30);"))
    assert res3["used_count"] == 1
    json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_release('{req3}', {res3['lease_generation']}, NULL);"))
    reacq = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_reserve('{uid}', '{sess2}', '{req3}', 3, 30);"))
    assert reacq["status"] == "reserved" and reacq["reacquired"] is True and reacq["used_count"] == 1


def test_admin_queue_page_v1_and_v2_filters(pg_db):
    psql_fn, _, _ = pg_db
    uid, sid, pid = _seed_learner(psql_fn)
    cohort_id = str(uuid4())
    psql_fn(f"INSERT INTO public.student_cohort_memberships (student_id, cohort_id) VALUES ('{sid}', '{cohort_id}');")
    e_class = psql_fn(f"INSERT INTO public.writing_essays (student_id, is_self_practice) VALUES ('{sid}', false) RETURNING id;")
    e_self = psql_fn(f"INSERT INTO public.writing_essays (student_id, is_self_practice, self_practice_prompt_id) VALUES ('{sid}', true, '{pid}') RETURNING id;")

    v1 = json.loads(psql_fn(
        "SELECT public.fn_admin_writing_queue_page(NULL, NULL, NULL, NULL, false, 25, 0);"
    ))
    assert e_class in v1["essay_ids"] and e_self in v1["essay_ids"]

    only_self = json.loads(psql_fn(
        "SELECT public.fn_admin_writing_queue_page_v2(NULL, NULL, NULL, NULL, false, true, 25, 0);"
    ))
    assert e_self in only_self["essay_ids"] and e_class not in only_self["essay_ids"]
    row_self = next(r for r in only_self["essay_rows"] if r["id"] == e_self)
    assert row_self["is_self_practice"] is True

    by_cohort = json.loads(psql_fn(
        f"SELECT public.fn_admin_writing_queue_page_v2(NULL, '{cohort_id}', NULL, NULL, false, NULL, 25, 0);"
    ))
    assert e_class in by_cohort["essay_ids"] and e_self not in by_cohort["essay_ids"]

    # Uncommitted provisional self-practice row MUST stay invisible in v1/v2 queues (M3).
    e_uncommitted = psql_fn(
        f"INSERT INTO public.writing_essays (student_id, is_self_practice, self_practice_prompt_id, self_practice_committed) "
        f"VALUES ('{sid}', true, '{pid}', false) RETURNING id;"
    )
    v2_only = json.loads(psql_fn(
        "SELECT public.fn_admin_writing_queue_page_v2(NULL, NULL, NULL, NULL, false, true, 25, 0);"
    ))
    assert e_uncommitted not in v2_only["essay_ids"]
    v1_all = json.loads(psql_fn(
        "SELECT public.fn_admin_writing_queue_page(NULL, NULL, NULL, NULL, false, 25, 0);"
    ))
    assert e_uncommitted not in v1_all["essay_ids"]
    psql_fn(f"DELETE FROM public.writing_essays WHERE id='{e_uncommitted}';")


def test_flagged_lease_fencing_and_provisional_reclaim_pg(pg_db):
    psql_fn, _, _ = pg_db
    uid, sid, pid = _seed_learner(psql_fn)

    # M1: Stage provisional essay on gen=1, expire lease, verify gen=2 reserve deletes it & returns reclaimed_essay_id.
    sess1 = psql_fn(
        f"INSERT INTO public.writing_self_practice_sessions (student_id, user_id, prompt_id) "
        f"VALUES ('{sid}', '{uid}', '{pid}') RETURNING id;"
    )
    req1, req2 = str(uuid4()), str(uuid4())
    r1 = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_reserve('{uid}', '{sess1}', '{req1}', 3, 30);"))
    prov1 = psql_fn(
        f"INSERT INTO public.writing_essays (student_id, is_self_practice, self_practice_prompt_id, self_practice_committed) "
        f"VALUES ('{sid}', true, '{pid}', false) RETURNING id;"
    )
    st1 = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_stage_essay('{req1}', {r1['lease_generation']}, '{prov1}');"))
    assert st1["status"] == "staged"
    psql_fn(f"UPDATE public.writing_self_practice_sessions SET submit_lease_expires_at = now() - interval '5 seconds' WHERE id='{sess1}';")
    r2 = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_reserve('{uid}', '{sess1}', '{req2}', 3, 30);"))
    assert r2["status"] == "reserved" and r2["reclaimed_essay_id"] == prov1 and r2["lease_generation"] == 2
    assert psql_fn(f"SELECT deleted_at IS NOT NULL FROM public.writing_essays WHERE id='{prov1}';") == "t"
    assert json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_reap_orphan('{prov1}', NULL);"))["status"] == "reaped"
    psql_fn(f"DELETE FROM public.writing_essays WHERE id='{prov1}';")
    prov2 = psql_fn(
        f"INSERT INTO public.writing_essays (student_id, is_self_practice, self_practice_prompt_id, self_practice_committed) "
        f"VALUES ('{sid}', true, '{pid}', false) RETURNING id;"
    )
    # Committing an unstaged/mismatched essay_id MUST fail with stale_lease (M1).
    unstaged_c = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_commit('{sess1}', '{req2}', 2, '{prov2}', 'sha2', 3);"))
    assert unstaged_c["status"] == "stale_lease"
    st2 = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_stage_essay('{req2}', 2, '{prov2}');"))
    assert st2["status"] == "staged"
    c2 = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_commit('{sess1}', '{req2}', 2, '{prov2}', 'sha2', 3);"))
    assert c2["status"] == "committed"
    assert psql_fn(f"SELECT self_practice_committed FROM public.writing_essays WHERE id='{prov2}';") == "t"

    # C1: Flagged lease claim gen=1 -> expire -> gen=2 takeover; stale gen=1 commit_flagged MUST fail.
    sess_f = psql_fn(
        f"INSERT INTO public.writing_self_practice_sessions (student_id, user_id, prompt_id) "
        f"VALUES ('{sid}', '{uid}', '{pid}') RETURNING id;"
    )
    freq1, freq2 = str(uuid4()), str(uuid4())
    f1 = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_claim_flagged('{uid}', '{sess_f}', '{freq1}', 30);"))
    assert f1["status"] == "claimed" and f1["lease_generation"] == 1
    psql_fn(f"UPDATE public.writing_self_practice_sessions SET submit_lease_expires_at = now() - interval '5 seconds' WHERE id='{sess_f}';")
    f2 = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_claim_flagged('{uid}', '{sess_f}', '{freq2}', 30);"))
    assert f2["status"] == "claimed" and f2["lease_generation"] == 2
    e_flag_stale = psql_fn(
        f"INSERT INTO public.writing_essays (student_id, is_self_practice, self_practice_prompt_id, self_practice_committed) "
        f"VALUES ('{sid}', true, '{pid}', false) RETURNING id;"
    )
    e_flag_win = psql_fn(
        f"INSERT INTO public.writing_essays (student_id, is_self_practice, self_practice_prompt_id, self_practice_committed) "
        f"VALUES ('{sid}', true, '{pid}', false) RETURNING id;"
    )
    stale_fc = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_commit_flagged('{sess_f}', '{freq1}', 1, '{e_flag_stale}', 'fsha1');"))
    assert stale_fc["status"] == "stale_lease"
    psql_fn(f"DELETE FROM public.writing_essays WHERE id='{e_flag_stale}';")
    # Committing unstaged e_flag_win on gen=2 MUST fail until staged (M1).
    unstaged_fc = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_commit_flagged('{sess_f}', '{freq2}', 2, '{e_flag_win}', 'fsha2');"))
    assert unstaged_fc["status"] == "stale_lease"
    sf_win = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_stage_flagged('{sess_f}', '{freq2}', 2, '{e_flag_win}');"))
    assert sf_win["status"] == "staged"
    win_fc = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_commit_flagged('{sess_f}', '{freq2}', 2, '{e_flag_win}', 'fsha2');"))
    assert win_fc["status"] == "committed" and win_fc["essay_id"] == e_flag_win
    assert psql_fn(f"SELECT self_practice_committed FROM public.writing_essays WHERE id='{e_flag_win}';") == "t"

    # Expired lease WITHOUT a newer reserve takeover MUST be rejected by stage/commit & flagged stage/commit.
    sess_exp = psql_fn(
        f"INSERT INTO public.writing_self_practice_sessions (student_id, user_id, prompt_id) "
        f"VALUES ('{sid}', '{uid}', '{pid}') RETURNING id;"
    )
    req_exp = str(uuid4())
    r_exp = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_reserve('{uid}', '{sess_exp}', '{req_exp}', 3, 30);"))
    e_exp = psql_fn(
        f"INSERT INTO public.writing_essays (student_id, is_self_practice, self_practice_prompt_id, self_practice_committed) "
        f"VALUES ('{sid}', true, '{pid}', false) RETURNING id;"
    )
    assert json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_stage_essay('{req_exp}', {r_exp['lease_generation']}, '{e_exp}');"))["status"] == "staged"
    # Active lease MUST protect essay from premature reap.
    assert json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_reap_orphan('{e_exp}', NULL);"))["status"] == "lease_active"
    psql_fn(f"UPDATE public.writing_self_practice_sessions SET submit_lease_expires_at = now() - interval '5 seconds' WHERE id='{sess_exp}';")
    assert json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_stage_essay('{req_exp}', {r_exp['lease_generation']}, '{e_exp}');"))["status"] == "stale_lease"
    assert json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_commit('{sess_exp}', '{req_exp}', {r_exp['lease_generation']}, '{e_exp}', 'sha_exp', 3);"))["status"] == "stale_lease"
    assert json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_reap_orphan('{e_exp}', NULL);"))["status"] == "reaped"
    psql_fn(f"DELETE FROM public.writing_essays WHERE id='{e_exp}';")

    uid_fe, sid_fe, pid_fe = _seed_learner(psql_fn)
    sess_f_exp = psql_fn(
        f"INSERT INTO public.writing_self_practice_sessions (student_id, user_id, prompt_id) "
        f"VALUES ('{sid_fe}', '{uid_fe}', '{pid_fe}') RETURNING id;"
    )
    freq_exp = str(uuid4())
    rf_exp = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_claim_flagged('{uid_fe}', '{sess_f_exp}', '{freq_exp}', 30);"))
    ef_exp = psql_fn(
        f"INSERT INTO public.writing_essays (student_id, is_self_practice, self_practice_prompt_id, self_practice_committed) "
        f"VALUES ('{sid_fe}', true, '{pid_fe}', false) RETURNING id;"
    )
    assert json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_stage_flagged('{sess_f_exp}', '{freq_exp}', {rf_exp['lease_generation']}, '{ef_exp}');"))["status"] == "staged"
    psql_fn(f"UPDATE public.writing_self_practice_sessions SET submit_lease_expires_at = now() - interval '5 seconds' WHERE id='{sess_f_exp}';")
    assert json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_stage_flagged('{sess_f_exp}', '{freq_exp}', {rf_exp['lease_generation']}, '{ef_exp}');"))["status"] == "stale_lease"
    assert json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_commit_flagged('{sess_f_exp}', '{freq_exp}', {rf_exp['lease_generation']}, '{ef_exp}', 'fsha_exp');"))["status"] == "stale_lease"
    # Clean up expired uncommitted row via reap_orphan so rollback tests don't trip M6 if reusing db.
    assert json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_reap_orphan('{ef_exp}', NULL);"))["status"] == "reaped"
    psql_fn(f"DELETE FROM public.writing_essays WHERE id='{ef_exp}';")


def test_reap_orphan_concurrent_commit_and_reap_orders_pg(pg_db):
    psql_fn, _, _ = pg_db

    # Order 1: Concurrent Commit acquires advisory/row lock first -> Reap waits -> Commit wins -> Reap returns already_committed.
    uid1, sid1, pid1 = _seed_learner(psql_fn)
    s1 = psql_fn(
        f"INSERT INTO public.writing_self_practice_sessions (student_id, user_id, prompt_id) "
        f"VALUES ('{sid1}', '{uid1}', '{pid1}') RETURNING id;"
    )
    req1 = str(uuid4())
    r1 = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_reserve('{uid1}', '{s1}', '{req1}', 3, 60);"))
    e1 = psql_fn(
        f"INSERT INTO public.writing_essays (student_id, is_self_practice, self_practice_prompt_id, self_practice_committed, created_at) "
        f"VALUES ('{sid1}', true, '{pid1}', false, now() - interval '20 minutes') RETURNING id;"
    )
    assert json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_stage_essay('{req1}', {r1['lease_generation']}, '{e1}');"))["status"] == "staged"

    def _tx_commit_hold():
        out = psql_fn(
            f"BEGIN; "
            f"SELECT public.fn_writing_self_practice_commit('{s1}', '{req1}', {r1['lease_generation']}, '{e1}', 'sha_o1', 3); "
            f"SELECT pg_sleep(0.5); "
            f"COMMIT;"
        )
        return json.loads(out.splitlines()[0])

    def _tx_reap_wait():
        time.sleep(0.15)
        return json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_reap_orphan('{e1}', now() - interval '15 minutes');"))

    with ThreadPoolExecutor(max_workers=2) as pool:
        f_commit = pool.submit(_tx_commit_hold)
        f_reap = pool.submit(_tx_reap_wait)
        res_commit, res_reap = f_commit.result(), f_reap.result()

    assert res_commit["status"] == "committed" and res_reap["status"] == "already_committed"
    assert psql_fn(f"SELECT self_practice_committed || ':' || (deleted_at IS NULL) FROM public.writing_essays WHERE id='{e1}';") == "true:true"
    assert psql_fn(f"SELECT state FROM public.writing_self_practice_quota_events WHERE request_id='{req1}';") == "committed"

    # Order 2: Lease expired + Reap acquires lock first -> late Commit waits -> Reap wins (tombstones + refunds once) -> Commit returns stale_lease.
    uid2, sid2, pid2 = _seed_learner(psql_fn)
    s2 = psql_fn(
        f"INSERT INTO public.writing_self_practice_sessions (student_id, user_id, prompt_id) "
        f"VALUES ('{sid2}', '{uid2}', '{pid2}') RETURNING id;"
    )
    req2 = str(uuid4())
    r2 = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_reserve('{uid2}', '{s2}', '{req2}', 3, 30);"))
    e2 = psql_fn(
        f"INSERT INTO public.writing_essays (student_id, is_self_practice, self_practice_prompt_id, self_practice_committed, created_at) "
        f"VALUES ('{sid2}', true, '{pid2}', false, now() - interval '20 minutes') RETURNING id;"
    )
    assert json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_stage_essay('{req2}', {r2['lease_generation']}, '{e2}');"))["status"] == "staged"
    psql_fn(f"UPDATE public.writing_self_practice_sessions SET submit_lease_expires_at = now() - interval '5 seconds' WHERE id='{s2}';")

    def _tx_reap_hold():
        out = psql_fn(
            f"BEGIN; "
            f"SELECT public.fn_writing_self_practice_reap_orphan('{e2}', now() - interval '15 minutes'); "
            f"SELECT pg_sleep(0.5); "
            f"COMMIT;"
        )
        return json.loads(out.splitlines()[0])

    def _tx_late_commit_wait():
        time.sleep(0.15)
        return json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_commit('{s2}', '{req2}', {r2['lease_generation']}, '{e2}', 'sha_o2', 3);"))

    with ThreadPoolExecutor(max_workers=2) as pool:
        f_reap2 = pool.submit(_tx_reap_hold)
        f_commit2 = pool.submit(_tx_late_commit_wait)
        res_reap2, res_commit2 = f_reap2.result(), f_commit2.result()

    assert res_reap2["status"] == "reaped" and res_commit2["status"] == "stale_lease"
    assert psql_fn(f"SELECT self_practice_committed || ':' || (deleted_at IS NOT NULL) FROM public.writing_essays WHERE id='{e2}';") == "false:true"
    assert psql_fn(f"SELECT state FROM public.writing_self_practice_quota_events WHERE request_id='{req2}';") == "refunded"
    qdate2 = r2["quota_date"]
    assert psql_fn(f"SELECT used_count FROM public.writing_self_practice_daily_quota WHERE user_id='{uid2}' AND quota_date='{qdate2}';") == "0"
    # Retry reap_orphan after tombstone (simulating failed credit release retry) stays idempotent with zero double-refund.
    retry_reap2 = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_reap_orphan('{e2}', now() - interval '15 minutes');"))
    assert retry_reap2["status"] == "reaped"
    assert psql_fn(f"SELECT used_count FROM public.writing_self_practice_daily_quota WHERE user_id='{uid2}' AND quota_date='{qdate2}';") == "0"
    psql_fn(f"DELETE FROM public.writing_essays WHERE id='{e2}';")


def test_migration_515_preflight_requires_384(pg_db):
    _, _, run_raw = pg_db
    bad_db = "m515_no384_" + uuid4().hex[:10]
    run_raw("postgres", f"CREATE DATABASE {bad_db};")
    try:
        prereq_no_384 = PREREQ_SQL.replace("review_mode text,\n", "")
        prereq_no_384 = re.sub(
            r"CREATE OR REPLACE FUNCTION public\.fn_deliver_writing_essay_instant.*?^\$\$;",
            "",
            prereq_no_384,
            flags=re.S | re.M,
        )
        run_raw(bad_db, prereq_no_384)
        res = run_raw(bad_db, MIGRATION.read_text(encoding="utf-8"), check=False)
        assert res.returncode != 0
        assert "requires migration 384" in res.stderr
    finally:
        run_raw("postgres", f"DROP DATABASE IF EXISTS {bad_db} WITH (FORCE);")


def test_rollback_refuses_populated_and_succeeds_empty(pg_db):
    psql_fn, _, run_raw = pg_db
    rollback_sql = ROLLBACK.read_text(encoding="utf-8")

    # Module DB has populated self-practice data -> rollback MUST refuse
    uid, sid, pid = _seed_learner(psql_fn)
    psql_fn(f"INSERT INTO public.writing_self_practice_sessions (student_id, user_id, prompt_id) VALUES ('{sid}', '{uid}', '{pid}');")
    refused = psql_fn(rollback_sql, check=False)
    assert refused.returncode != 0
    assert "keep 515" in refused.stderr

    # Clean empty DB -> 515 + rollback 515 must leave schema clean
    clean_db = "m515_rb_" + uuid4().hex[:10]
    run_raw("postgres", f"CREATE DATABASE {clean_db};")
    try:
        run_raw(clean_db, PREREQ_SQL)
        run_raw(clean_db, MIGRATION.read_text(encoding="utf-8"))
        run_raw(clean_db, rollback_sql)
        tbl = run_raw(clean_db, "SELECT to_regclass('public.writing_self_practice_sessions') IS NULL;")
        assert tbl == "t"
        fn_v2 = run_raw(clean_db, "SELECT to_regprocedure('public.fn_admin_writing_queue_page_v2(text,uuid,boolean,text,boolean,boolean,integer,integer)') IS NULL;")
        assert fn_v2 == "t"
        fn_stage = run_raw(clean_db, "SELECT to_regprocedure('public.fn_writing_self_practice_stage_essay(uuid,bigint,uuid)') IS NULL;")
        assert fn_stage == "t"
        fn_cf = run_raw(clean_db, "SELECT to_regprocedure('public.fn_writing_self_practice_claim_flagged(uuid,uuid,uuid,integer)') IS NULL;")
        assert fn_cf == "t"
        fn_sf = run_raw(clean_db, "SELECT to_regprocedure('public.fn_writing_self_practice_stage_flagged(uuid,uuid,bigint,uuid)') IS NULL;")
        assert fn_sf == "t"
        fn_cmf = run_raw(clean_db, "SELECT to_regprocedure('public.fn_writing_self_practice_commit_flagged(uuid,uuid,bigint,uuid,text)') IS NULL;")
        assert fn_cmf == "t"
        fn_ro = run_raw(clean_db, "SELECT to_regprocedure('public.fn_writing_self_practice_reap_orphan(uuid,timestamptz)') IS NULL;")
        assert fn_ro == "t"
        fn_rer = run_raw(clean_db, "SELECT to_regprocedure('public.fn_writing_self_practice_reap_expired_reservations(integer)') IS NULL;")
        assert fn_rer == "t"
        col_committed = run_raw(clean_db, "SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='writing_essays' AND column_name='self_practice_committed';")
        assert col_committed == "0"
        v1_after = json.loads(run_raw(clean_db, "SELECT public.fn_admin_writing_queue_page(NULL, NULL, NULL, NULL, false, 25, 0);"))
        assert v1_after["total"] == 0

        # M6: Even with populated rollback override ON, uncommitted rows MUST block rollback until cleaned up.
        run_raw(clean_db, MIGRATION.read_text(encoding="utf-8"))
        _, sid_rb, pid_rb = _seed_learner(lambda sql, check=True: run_raw(clean_db, sql, check=check))
        uncomm_id = run_raw(
            clean_db,
            f"INSERT INTO public.writing_essays (student_id, is_self_practice, self_practice_prompt_id, self_practice_committed) "
            f"VALUES ('{sid_rb}', true, '{pid_rb}', false) RETURNING id;",
        )
        override_rb = "SET LOCAL aver.allow_writing_self_practice_rollback = 'on';\n" + rollback_sql
        refused_uncomm = run_raw(clean_db, override_rb, check=False)
        assert refused_uncomm.returncode != 0
        assert "uncommitted" in refused_uncomm.stderr
        run_raw(clean_db, f"DELETE FROM public.writing_essays WHERE id='{uncomm_id}';")
        res_ok = run_raw(clean_db, override_rb, check=False)
        assert res_ok.returncode == 0, res_ok.stderr
    finally:
        run_raw("postgres", f"DROP DATABASE IF EXISTS {clean_db} WITH (FORCE);")


def test_r3_stage_validation_prestage_reap_and_rollback_lock_pg(pg_db):
    psql_fn, _, run_raw = pg_db
    uid, sid, pid = _seed_learner(psql_fn)
    _, sid_other, pid_other = _seed_learner(psql_fn)

    # 1) [R3-stage] stage_essay & stage_flagged lock writing_essays and reject deleted/committed/foreign/wrong-prompt essays.
    sess = psql_fn(
        f"INSERT INTO public.writing_self_practice_sessions (student_id, user_id, prompt_id) "
        f"VALUES ('{sid}', '{uid}', '{pid}') RETURNING id;"
    )
    req = str(uuid4())
    r = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_reserve('{uid}', '{sess}', '{req}', 3, 60);"))
    gen = r["lease_generation"]

    e_del = psql_fn(
        f"INSERT INTO public.writing_essays (student_id, is_self_practice, self_practice_prompt_id, self_practice_committed, deleted_at) "
        f"VALUES ('{sid}', true, '{pid}', false, now()) RETURNING id;"
    )
    e_comm = psql_fn(
        f"INSERT INTO public.writing_essays (student_id, is_self_practice, self_practice_prompt_id, self_practice_committed) "
        f"VALUES ('{sid}', true, '{pid}', true) RETURNING id;"
    )
    e_foreign = psql_fn(
        f"INSERT INTO public.writing_essays (student_id, is_self_practice, self_practice_prompt_id, self_practice_committed) "
        f"VALUES ('{sid_other}', true, '{pid}', false) RETURNING id;"
    )
    e_wrong_p = psql_fn(
        f"INSERT INTO public.writing_essays (student_id, is_self_practice, self_practice_prompt_id, self_practice_committed) "
        f"VALUES ('{sid}', true, '{pid_other}', false) RETURNING id;"
    )
    for bad_eid in (e_del, e_comm, e_foreign, e_wrong_p):
        assert json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_stage_essay('{req}', {gen}, '{bad_eid}');"))["status"] == "stale_lease"
    psql_fn(f"DELETE FROM public.writing_essays WHERE id IN ('{e_del}', '{e_comm}', '{e_foreign}', '{e_wrong_p}');")
    psql_fn(f"UPDATE public.writing_self_practice_sessions SET submit_lease_expires_at = now() - interval '5 seconds' WHERE id='{sess}';")

    # Also verify [R3-stage] for stage_flagged on bad essays:
    uid_f, sid_f, pid_f = _seed_learner(psql_fn)
    sess_f = psql_fn(
        f"INSERT INTO public.writing_self_practice_sessions (student_id, user_id, prompt_id) "
        f"VALUES ('{sid_f}', '{uid_f}', '{pid_f}') RETURNING id;"
    )
    freq = str(uuid4())
    rf = json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_claim_flagged('{uid_f}', '{sess_f}', '{freq}', 60);"))
    ef_del = psql_fn(
        f"INSERT INTO public.writing_essays (student_id, is_self_practice, self_practice_prompt_id, self_practice_committed, deleted_at) "
        f"VALUES ('{sid_f}', true, '{pid_f}', false, now()) RETURNING id;"
    )
    ef_wrong_p = psql_fn(
        f"INSERT INTO public.writing_essays (student_id, is_self_practice, self_practice_prompt_id, self_practice_committed) "
        f"VALUES ('{sid_f}', true, '{pid_other}', false) RETURNING id;"
    )
    for bad_feid in (ef_del, ef_wrong_p):
        assert json.loads(psql_fn(f"SELECT public.fn_writing_self_practice_stage_flagged('{sess_f}', '{freq}', {rf['lease_generation']}, '{bad_feid}');"))["status"] == "stale_lease"
    psql_fn(f"DELETE FROM public.writing_essays WHERE id IN ('{ef_del}', '{ef_wrong_p}');")

    # 2) [M1/R3-prestage] Pre-stage crash (provisional_essay_id IS NULL) past lease expiry is refunded by reap_expired_reservations!
    reap_pre = json.loads(psql_fn("SELECT public.fn_writing_self_practice_reap_expired_reservations(50);"))
    assert reap_pre["refunded_count"] >= 1
    assert psql_fn(f"SELECT state FROM public.writing_self_practice_quota_events WHERE request_id='{req}';") == "refunded"
    assert psql_fn(f"SELECT used_count FROM public.writing_self_practice_daily_quota WHERE user_id='{uid}' AND quota_date='{r['quota_date']}';") == "0"
    assert psql_fn(f"SELECT status FROM public.writing_self_practice_sessions WHERE id='{sess}';") == "in_progress"

    # 3) [M6-rollback] Concurrent provisional insert vs rollback/515 with ACCESS EXCLUSIVE lock on writing_essays.
    rb_db = "m515_lock_" + uuid4().hex[:10]
    run_raw("postgres", f"CREATE DATABASE {rb_db};")
    try:
        run_raw(rb_db, PREREQ_SQL)
        run_raw(rb_db, MIGRATION.read_text(encoding="utf-8"))
        _, sid_lk, pid_lk = _seed_learner(lambda sql, check=True: run_raw(rb_db, sql, check=check))
        rollback_sql = "SET LOCAL aver.allow_writing_self_practice_rollback = 'on';\n" + ROLLBACK.read_text(encoding="utf-8")

        def _tx_rollback_lock():
            # Inject pg_sleep inside transaction via DO block before COMMIT to hold LOCK TABLE writing_essays!
            body = rollback_sql.replace(
                "COMMIT;",
                "SELECT pg_sleep(0.5);\nCOMMIT;",
            )
            return run_raw(rb_db, body, check=False)

        def _tx_concurrent_insert():
            time.sleep(0.15)
            return run_raw(
                rb_db,
                f"INSERT INTO public.writing_essays (student_id, is_self_practice, self_practice_prompt_id, self_practice_committed) "
                f"VALUES ('{sid_lk}', true, '{pid_lk}', false) RETURNING id;",
                check=False,
            )

        with ThreadPoolExecutor(max_workers=2) as pool:
            f_rb = pool.submit(_tx_rollback_lock)
            f_ins = pool.submit(_tx_concurrent_insert)
            res_rb, res_ins = f_rb.result(), f_ins.result()

        # Rollback holds ACCESS EXCLUSIVE on writing_essays before guard check and drops columns at COMMIT,
        # so the concurrent provisional insert blocks and fails cleanly instead of sneaking in after the guard!
        assert res_rb.returncode == 0, res_rb.stderr
        assert res_ins.returncode != 0
        assert "self_practice_committed" in res_ins.stderr or "does not exist" in res_ins.stderr
    finally:
        run_raw("postgres", f"DROP DATABASE IF EXISTS {rb_db} WITH (FORCE);")
