"""Self-checks for scripts/build_two_writes_table_1161.py (Mục 1161 · D-1519)."""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

SCRIPT_PATH = Path(__file__).resolve().parents[1] / "scripts" / "build_two_writes_table_1161.py"


def _load_builder():
    spec = importlib.util.spec_from_file_location("build_two_writes_table_1161_test", SCRIPT_PATH)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_import_graph_follows_to_thread_and_ignores_same_name_collision(tmp_path):
    bt = _load_builder()
    (tmp_path / "routers").mkdir()
    (tmp_path / "services").mkdir()
    (tmp_path / "routers" / "__init__.py").write_text("", encoding="utf-8")
    (tmp_path / "services" / "__init__.py").write_text("", encoding="utf-8")

    # Module A: real imported helper called via asyncio.to_thread(real_writer)
    (tmp_path / "services" / "real_svc.py").write_text(
        """
def _cache_set(db, payload):
    return db.table("real_cache").insert(payload).execute()

def real_writer(db, payload):
    return _cache_set(db, payload)
""",
        encoding="utf-8",
    )

    # Module B: UNRELATED module with identically named _cache_set
    (tmp_path / "services" / "unrelated_svc.py").write_text(
        """
def _cache_set(db, payload):
    return db.table("question_cache").insert(payload).execute()
""",
        encoding="utf-8",
    )

    # Module C: route using asyncio.to_thread, raw SQL, and RPC
    (tmp_path / "routers" / "sample_router.py").write_text(
        """
import asyncio
from functools import partial
from services.real_svc import real_writer

async def route_to_thread(db):
    return await asyncio.to_thread(real_writer, db, {})

async def route_partial(db):
    fn = partial(real_writer, db)
    return await asyncio.to_thread(fn, {})

def route_raw_sql(engine):
    return engine.execute("INSERT INTO course_lesson_progress (user_id, lesson_id) VALUES (1, 2)")

def route_rpc(db):
    return db.rpc("fn_sample_write", {}).execute()
""",
        encoding="utf-8",
    )

    analyzer = bt.ImportGraphAnalyzer(tmp_path, rpc_table_map={"fn_sample_write": {"vocab_set_attempts"}})

    r1 = bt.RouteInfo(method="POST", path="/api/a", module="routers.sample_router", endpoint_name="route_to_thread", source_file="routers/sample_router.py")
    analyzer.resolve_route(r1)
    assert "real_cache" in r1.writes
    assert "question_cache" not in r1.writes

    r2 = bt.RouteInfo(method="POST", path="/api/b", module="routers.sample_router", endpoint_name="route_partial", source_file="routers/sample_router.py")
    analyzer.resolve_route(r2)
    assert "real_cache" in r2.writes
    assert "question_cache" not in r2.writes

    r3 = bt.RouteInfo(method="POST", path="/api/c", module="routers.sample_router", endpoint_name="route_raw_sql", source_file="routers/sample_router.py")
    analyzer.resolve_route(r3)
    assert "course_lesson_progress" in r3.sql_writes

    r4 = bt.RouteInfo(method="POST", path="/api/d", module="routers.sample_router", endpoint_name="route_rpc", source_file="routers/sample_router.py")
    analyzer.resolve_route(r4)
    assert "vocab_set_attempts" in r4.rpc_writes


def test_priority_sessions_speaking_p7_not_zero_and_disjoint_writing_dropped():
    bt = _load_builder()
    assert bt._classify_priority("/sessions/{session_id}/complete", "routers.sessions")[0] == 2

    a = bt.RouteInfo(
        method="PATCH", path="/api/writing/self-practice/sessions/{id}/draft",
        module="routers.writing_self_practice", endpoint_name="save", source_file="routers/writing_self_practice.py",
        writes={"writing_essays"}, priority=1, domain_label="Lưu/nộp các phòng",
    )
    b = bt.RouteInfo(
        method="POST", path="/api/writing/my-assignments/{id}/submit",
        module="routers.writing_student", endpoint_name="submit", source_file="routers/writing_student.py",
        writes={"writing_essays"}, priority=1, domain_label="Lưu/nộp các phòng",
    )
    selected, dropped, _ = bt._build_pairs([a, b])
    assert selected == []
    assert len(dropped) == 1
    assert "tách miền dòng" in dropped[0].reason

    # Verify P7 routes can be selected (cap no longer 0)
    p7a = bt.RouteInfo(
        method="POST", path="/api/misc/a", module="routers.misc", endpoint_name="a", source_file="routers/misc.py",
        writes={"misc_tbl"}, priority=7, domain_label="Khác",
    )
    p7b = bt.RouteInfo(
        method="POST", path="/api/misc/b", module="routers.misc", endpoint_name="b", source_file="routers/misc.py",
        writes={"misc_tbl"}, priority=7, domain_label="Khác",
    )
    sel7, _, _ = bt._build_pairs([p7a, p7b])
    assert len(sel7) == 1 and sel7[0].priority == 7


def _route(bt, label, tables, priority=1):
    method, path = label.split(" ", 1)
    return bt.RouteInfo(method=method, path=path, module="routers.x", endpoint_name=path, source_file="routers/x.py",
                        writes=set(tables), priority=priority, domain_label="x")


def test_save_and_submit_pairs_are_chosen_before_automatic_picks():
    bt = _load_builder()
    named = [_route(bt, label, {"quiz_sessions"}, 5) for label in (
        "POST /api/quiz/sessions/{session_id}/progress", "PATCH /api/quiz/sessions/{session_id}")]
    crowd = [_route(bt, f"POST /api/a/{i:02d}", {"quiz_sessions"}, 1) for i in range(20)]
    selected, _, _ = bt._build_pairs(crowd + named)
    chosen = {frozenset((p.route_a.label, p.route_b.label)) for p in selected}
    assert frozenset(r.label for r in named) in chosen
    assert len(selected) == bt.MAX_PAIRS == len(chosen)


def test_one_row_per_route_pair_and_no_slot_for_page_lease_calls():
    bt = _load_builder()
    a = _route(bt, "POST /api/a", {"t1", "t2"})
    b = _route(bt, "POST /api/b", {"t1", "t2"})
    lease = _route(bt, "POST /api/a/renderer-affinity", {"t1"})
    selected, _, _ = bt._build_pairs([a, b, lease])
    assert [(p.table, p.route_a.label, p.route_b.label) for p in selected] == [("t1, t2", "POST /api/a", "POST /api/b")]


def test_rpc_writes_to_tables_older_than_the_migrations_folder_are_kept(tmp_path):
    bt = _load_builder()
    (tmp_path / "001_a.sql").write_text(
        """
ALTER TABLE public.sessions ADD COLUMN tokens int;
CREATE FUNCTION fn_add_tokens(p_id uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    PERFORM 1 FROM sessions WHERE id = p_id FOR UPDATE NOWAIT;
    UPDATE sessions SET tokens = 1 WHERE id = p_id;
END $$;
""",
        encoding="utf-8",
    )
    assert bt.build_rpc_table_map_from_migrations(tmp_path) == {"fn_add_tokens": {"sessions"}}

    real = bt.build_rpc_table_map_from_migrations(bt.BACKEND_DIR / "migrations")
    assert "sessions" in real["fn_create_session_daily_capped_v4"]
    assert "sessions" in real["increment_session_tokens"]


def test_writes_filtered_by_different_columns_stay_paired():
    """One row with session_id = S and assignment_id = A is hit by both writes."""
    bt = _load_builder()
    a = _route(bt, "POST /api/a", {"t1"})
    b = _route(bt, "POST /api/b", {"t1"})
    a.write_keys["t1"] = {"session_id"}
    b.write_keys["t1"] = {"assignment_id"}
    selected, dropped, _ = bt._build_pairs([a, b])
    assert dropped == []
    assert [(p.table, p.shared_keys) for p in selected] == [("t1", ["assignment_id", "session_id"])]


def test_sql_held_in_a_module_constant_counts_for_the_route_that_runs_it(tmp_path):
    bt = _load_builder()
    routers = tmp_path / "routers"
    routers.mkdir()
    (routers / "__init__.py").write_text("", encoding="utf-8")
    (routers / "sql_store.py").write_text(
        "from sqlalchemy import text\n"
        "_HEAD = 'INSERT INTO public.note_rows (id) VALUES (:id)'\n"
        "SAVE_NOTE = text(_HEAD + ' RETURNING id')\n"
        "DROP_MARK = text('DELETE FROM mark_rows WHERE id = :id')\n", encoding="utf-8")
    (routers / "sample_router.py").write_text(
        "from sqlalchemy import text\n"
        "from routers import sql_store\n"
        "from routers.sql_store import SAVE_NOTE\n"
        "_TOUCH = text('UPDATE seen_rows SET at = now()')\n"
        "_UNUSED = text('UPDATE other_rows SET at = now()')\n"
        "async def own(conn):\n    await conn.execute(_TOUCH)\n"
        "async def imported(conn):\n    await conn.execute(SAVE_NOTE)\n"
        "async def through_module(conn):\n    await conn.execute(sql_store.DROP_MARK)\n", encoding="utf-8")
    analyzer = bt.ImportGraphAnalyzer(tmp_path, rpc_table_map={})
    found = {}
    for name in ("own", "imported", "through_module"):
        route = bt.RouteInfo(method="POST", path=f"/{name}", module="routers.sample_router",
                             endpoint_name=name, source_file="routers/sample_router.py")
        analyzer.resolve_route(route)
        found[name] = route.all_writes
    assert found == {"own": {"seen_rows"}, "imported": {"note_rows"}, "through_module": {"mark_rows"}}


def test_saving_lesson_progress_counts_as_a_write_to_the_progress_table():
    bt = _load_builder()
    analyzer = bt.ImportGraphAnalyzer(
        bt.BACKEND_DIR, rpc_table_map=bt.build_rpc_table_map_from_migrations(bt.BACKEND_DIR / "migrations"))
    route = bt.RouteInfo(method="PATCH", path="/api/course/lessons/{lesson_id}/progress",
                         module="routers.course_learner", endpoint_name="save_progress",
                         source_file="routers/course_learner.py")
    analyzer.resolve_route(route)
    assert "course_lesson_progress" in route.all_writes


def test_a_query_kept_in_a_variable_or_a_table_from_a_lookup_counts_as_a_write(tmp_path):
    bt = _load_builder()
    routers = tmp_path / "routers"
    routers.mkdir()
    (routers / "__init__.py").write_text("", encoding="utf-8")
    (routers / "sample_router.py").write_text(
        "_KINDS = {'a': ('a_id', 'a_attempts'), 'b': ('b_id', 'b_attempts')}\n"
        "def held(db):\n"
        "    drafts = db.table('drafts')\n"
        "    drafts.update({'x': 1}).eq('user_id', 'u').execute()\n"
        "def looked_up(db, kind):\n"
        "    binding = _KINDS.get(kind)\n"
        "    col, table = binding\n"
        "    db.table(table).update({col: 1}).execute()\n"
        "def only_reads(db):\n"
        "    drafts = db.table('drafts')\n"
        "    return drafts.select('*').execute()\n", encoding="utf-8")
    analyzer = bt.ImportGraphAnalyzer(tmp_path, rpc_table_map={"fn_x": {"a_attempts", "b_attempts"}})
    found = {}
    for name in ("held", "looked_up", "only_reads"):
        route = bt.RouteInfo(method="POST", path=f"/{name}", module="routers.sample_router",
                             endpoint_name=name, source_file="routers/sample_router.py")
        analyzer.resolve_route(route)
        found[name] = route
    assert {name: route.all_writes for name, route in found.items()} == {
        "held": {"drafts"}, "looked_up": {"a_attempts", "b_attempts"}, "only_reads": set()}
    assert found["held"].write_keys["drafts"] == {"user_id"}
    assert "drafts" in found["only_reads"].reads


def test_a_quoted_sql_body_does_not_borrow_the_block_after_it(tmp_path):
    bt = _load_builder()
    (tmp_path / "001_a.sql").write_text(
        """
CREATE TABLE note_rows (id int);
CREATE FUNCTION fn_ready() RETURNS boolean LANGUAGE sql AS 'SELECT true';
CREATE FUNCTION fn_quoted() RETURNS void LANGUAGE sql AS 'DELETE FROM note_rows';
DO $$ BEGIN UPDATE note_rows SET id = 1; END $$;
""",
        encoding="utf-8",
    )
    assert bt.build_rpc_table_map_from_migrations(tmp_path) == {"fn_ready": set(), "fn_quoted": {"note_rows"}}


def test_a_dispatch_table_leads_to_the_functions_it_names(tmp_path):
    bt = _load_builder()
    routers = tmp_path / "routers"
    routers.mkdir()
    (routers / "__init__.py").write_text("", encoding="utf-8")
    (routers / "sample_router.py").write_text(
        "def _save(db):\n    db.table('note_rows').insert({}).execute()\n"
        "HANDLERS = {'save': _save}\n"
        "def run(db, kind):\n    return HANDLERS[kind](db)\n", encoding="utf-8")
    analyzer = bt.ImportGraphAnalyzer(tmp_path, rpc_table_map={})
    route = bt.RouteInfo(method="POST", path="/run", module="routers.sample_router",
                         endpoint_name="run", source_file="routers/sample_router.py")
    analyzer.resolve_route(route)
    assert route.all_writes == {"note_rows"}
