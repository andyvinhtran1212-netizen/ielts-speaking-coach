"""PC-J14 / BL-14 — the CI shard split runs every backend test exactly once.

`scripts/ci_pytest_shards.py verify` is the runtime proof in CI; these pin the
pieces it relies on: the file partition is total and disjoint, `verify` goes
red on a duplicate, missing or extra id, and the workflow's matrix, `run` and
`verify` agree on the shard count. PC-J582 adds the same split, kept advisory,
for the PostgreSQL 17 suite.
"""
from __future__ import annotations

import importlib.util
import json
import os
import re
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest
import yaml

BACKEND = Path(__file__).resolve().parent.parent
WORKFLOW = BACKEND.parent / ".github/workflows/backend-tests.yml"

_spec = importlib.util.spec_from_file_location(
    "ci_pytest_shards", BACKEND / "scripts/ci_pytest_shards.py"
)
shards = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(shards)


@pytest.fixture(autouse=True)
def _no_step_summary(monkeypatch):
    # In CI `verify` appends to the job summary; keep these fixtures out of it.
    monkeypatch.delenv("GITHUB_STEP_SUMMARY", raising=False)


def _weights() -> dict[str, float]:
    return json.loads(shards.WEIGHTS_FILE.read_text(encoding="utf-8"))


def test_discovery_includes_this_file_and_both_pytest_name_patterns():
    files = shards.test_files(BACKEND)
    assert "tests/test_ci_pytest_shards.py" in files
    assert "tests/smoke/test_gemini_smoke.py" in files
    assert any(f.endswith("_test.py") for f in files)
    assert "tests/conftest.py" not in files


@pytest.mark.parametrize("total", [1, 2, 3, 4, 5, 7])
def test_partition_assigns_every_file_to_exactly_one_shard(total):
    files = shards.test_files(BACKEND)
    parts = shards.partition(files, _weights(), total)
    assert len(parts) == total
    flat = [f for part in parts for f in part]
    assert sorted(flat) == files
    assert len(flat) == len(set(flat))


def test_partition_gives_unweighted_files_a_shard():
    parts = shards.partition(["tests/test_a.py", "tests/test_new.py"], {"tests/test_a.py": 9.0}, 2)
    assert sorted(f for p in parts for f in p) == ["tests/test_a.py", "tests/test_new.py"]


def test_lpt_balances_expensive_files_before_small_files():
    weights = dict(zip("abcdef", [9, 8, 7, 6, 5, 1]))
    parts = shards.partition(list(weights), weights, 3)
    loads = [sum(weights[name] for name in part) for part in parts]
    # LPT starts with 9/8/7, then places 6 with 7, 5 with 8 and 1 with 9.
    assert sorted(loads) == [10, 13, 13]
    assert max(loads) <= 1.3 * (sum(loads) / len(loads))


def test_partition_is_independent_of_input_order_and_breaks_ties_stably():
    weights = {name: 1.0 for name in "abcd"}
    assert shards.partition(list("dcba"), weights, 2) == [["a", "c"], ["b", "d"]]
    assert shards.partition(list("abcd"), weights, 2) == [["a", "c"], ["b", "d"]]


def test_new_files_use_median_of_current_files_not_removed_files():
    assert shards.file_durations(["a", "b", "new"], {"a": 2, "b": 8, "removed": 100}) == {
        "a": 2, "b": 8, "new": 5,
    }
    assert shards.file_durations(["new"], {}) == {"new": 1.0}
    assert shards.partition(["a", "b", "new"], {"a": 2, "b": 8}, 2) == [
        ["b"], ["a", "new"],
    ]


def _write(tmp_path, collected, shard_ids):
    (tmp_path / "collected.json").write_text(json.dumps({"collected": collected, "results": {}}))
    for i, ids in enumerate(shard_ids, 1):
        results = {n: {"outcome": "passed", "duration": 0.1} for n in ids}
        (tmp_path / f"shard-{i}.json").write_text(json.dumps({"collected": ids, "results": results}))


def _verify(tmp_path, total):
    return shards.main(["verify", "--dir", str(tmp_path), "--total", str(total)])


def test_verify_accepts_an_exact_split(tmp_path):
    _write(tmp_path, ["tests/a.py::t1", "tests/b.py::t2"], [["tests/a.py::t1"], ["tests/b.py::t2"]])
    assert _verify(tmp_path, 2) == 0


@pytest.mark.parametrize(
    "shard_ids",
    [
        [["tests/a.py::t1"], ["tests/a.py::t1", "tests/b.py::t2"]],  # duplicate
        [["tests/a.py::t1"], []],                                       # missing
        [["tests/a.py::t1"], ["tests/b.py::t2", "tests/c.py::t3"]],   # extra
    ],
)
def test_verify_rejects_duplicate_missing_or_extra_ids(tmp_path, shard_ids):
    _write(tmp_path, ["tests/a.py::t1", "tests/b.py::t2"], shard_ids)
    assert _verify(tmp_path, 2) == 1


def test_verify_rejects_a_missing_shard_report(tmp_path):
    _write(tmp_path, ["tests/a.py::t1"], [["tests/a.py::t1"]])
    assert _verify(tmp_path, 2) == 1


def test_verify_tolerates_only_same_count_per_process_parametrize_ids(tmp_path):
    full = ["tests/r.py::t[2026-10-28T03:01:26]", "tests/r.py::t[2026-10-28T04:31:26]"]
    rerun = ["tests/r.py::t[2026-10-28T03:01:50]", "tests/r.py::t[2026-10-28T04:31:50]"]
    _write(tmp_path, full, [rerun])
    assert _verify(tmp_path, 1) == 0
    _write(tmp_path, full, [rerun[:1]])
    assert _verify(tmp_path, 1) == 1


def test_verify_rejects_a_collected_id_without_an_outcome(tmp_path):
    _write(tmp_path, ["tests/a.py::t1"], [["tests/a.py::t1"]])
    (tmp_path / "shard-1.json").write_text(json.dumps({"collected": ["tests/a.py::t1"], "results": {}}))
    assert _verify(tmp_path, 1) == 1


def test_manual_refresh_aggregates_all_test_phases_per_file(tmp_path):
    recorder = shards.Recorder(tmp_path / "shard-1.json")
    recorder.collected = ["tests/a.py::t1", "tests/a.py::t2"]
    from types import SimpleNamespace

    for nodeid in recorder.collected:
        for phase, duration in [("setup", 1.0), ("call", 3.0), ("teardown", 2.0)]:
            recorder.pytest_runtest_logreport(SimpleNamespace(
                nodeid=nodeid, duration=duration, when=phase, failed=False, skipped=False,
            ))
    recorder.pytest_sessionfinish(None)
    (tmp_path / "collected.json").write_text(json.dumps({"collected": recorder.collected}))
    output = tmp_path / "weights.json"
    assert shards.main([
        "verify", "--dir", str(tmp_path), "--total", "1", "--weights-out", str(output),
    ]) == 0
    assert json.loads(output.read_text()) == {"tests/a.py": 12.0}


def test_failed_parity_does_not_write_refresh_candidate(tmp_path):
    _write(tmp_path, ["tests/a.py::t1", "tests/b.py::t2"], [["tests/a.py::t1"]])
    output = tmp_path / "weights.json"
    assert shards.main([
        "verify", "--dir", str(tmp_path), "--total", "2", "--weights-out", str(output),
    ]) == 1
    assert not output.exists()


def _job_script(job) -> str:
    return "\n".join(step.get("run", "") for step in job["steps"])


def _shard_totals(job, cmd: str) -> list[str]:
    return re.findall(rf"ci_pytest_shards\.py {cmd} (?:--dir \S+ )?--total (\d+)", _job_script(job))


def test_selected_files_is_the_whole_suite_or_exactly_the_named_existing_files(monkeypatch):
    monkeypatch.chdir(BACKEND)
    assert shards.selected_files(None) == shards.test_files()
    named = ["tests/test_ci_pytest_shards.py", "tests/conftest.py", "tests/test_ci_pytest_shards.py"]
    assert shards.selected_files(named) == ["tests/conftest.py", "tests/test_ci_pytest_shards.py"]
    # An unmatched glob reaches the script verbatim and must not shrink the suite.
    with pytest.raises(SystemExit, match="no such test file: tests/test_nope_\\*.py"):
        shards.selected_files(["tests/test_ci_pytest_shards.py", "tests/test_nope_*.py"])


def test_run_shards_only_the_named_files_with_the_given_weights(tmp_path, monkeypatch):
    monkeypatch.chdir(BACKEND)
    weights = tmp_path / "w.json"
    weights.write_text(json.dumps({"tests/test_ci_pytest_shards.py": 9.0}))
    calls = []
    monkeypatch.setattr(shards, "_pytest", lambda args, out: calls.append((args, out)) or 0)
    files = ["tests/test_ci_pytest_shards.py", "tests/test_migration_357_public_schema_create_revoke.py"]
    for index in (1, 2):
        assert shards.main([
            "run", "--total", "2", "--index", str(index), "--weights", str(weights),
            "--files", *files, "--out", str(tmp_path), "--", "-q",
        ]) == 0
    assert calls == [
        (["tests/test_ci_pytest_shards.py", "-q"], tmp_path / "shard-1.json"),
        (["tests/test_migration_357_public_schema_create_revoke.py", "-q"], tmp_path / "shard-2.json"),
    ]
    calls.clear()
    assert shards.main(["collect", "--files", *files, "--out", str(tmp_path / "c.json")]) == 0
    assert calls == [(["--collect-only", "-qq", *files], tmp_path / "c.json")]


def test_workflow_pg17_shards_stay_advisory_and_verified():
    text = WORKFLOW.read_text(encoding="utf-8")
    workflow = yaml.safe_load(text)
    jobs = workflow["jobs"]
    pg17, verify = jobs["backend-pg17"], jobs["backend-pg17-verify"]
    matrix = pg17["strategy"]["matrix"]["shard"]
    total = len(matrix)
    assert total > 1 and matrix == list(range(1, total + 1))
    assert pg17["strategy"]["fail-fast"] is False
    assert pg17["name"].endswith(f"/{total}")
    assert _shard_totals(pg17, "run") == [str(total)]
    assert _shard_totals(verify, "verify") == [str(total)]
    script = _job_script(pg17)
    assert "--weights scripts/ci_pytest_pg17_shard_weights.json --files $PG17_TEST_FILES" in script
    assert "--durations=20" in script
    assert "collect --files $PG17_TEST_FILES" in _job_script(verify)
    assert (BACKEND / "scripts/ci_pytest_pg17_shard_weights.json").is_file()
    files = workflow["env"]["PG17_TEST_FILES"].split()
    assert "tests/test_migration_*.py" in files
    assert "tests/test_staging_clone_preflight_postgres.py" in files
    # Each shard owns a postgres:17 service and keeps the 30-minute budget (#462 / D-524 C1).
    assert pg17["services"]["postgres"]["image"] == "postgres:17"
    assert pg17["timeout-minutes"] == 30
    # Advisory: never required by the aggregate `backend` context.
    for job in (pg17, verify):
        assert job["continue-on-error"] is True
    assert set(verify["needs"]) == {"changes", "backend-pg17"}
    assert not {"backend-pg17", "backend-pg17-verify"} & set(jobs["backend"]["needs"])
    # The `backend` job downloads `backend-pytest-*`; PG17 reports must not match.
    uploads = [
        step["with"]["name"] for step in pg17["steps"] + verify["steps"]
        if step.get("uses", "").startswith("actions/upload-artifact")
    ]
    assert uploads == ["backend-pg17-shard-${{ matrix.shard }}", "backend-pg17-weights"]


def test_workflow_matrix_run_and_verify_agree_on_shard_count():
    text = WORKFLOW.read_text(encoding="utf-8")
    jobs = yaml.safe_load(text)["jobs"]
    matrix = jobs["backend-shard"]["strategy"]["matrix"]["shard"]
    total = len(matrix)
    assert matrix == list(range(1, total + 1))
    assert _shard_totals(jobs["backend-shard"], "run") == [str(total)]
    assert _shard_totals(jobs["backend"], "verify") == [str(total)]
    assert jobs["backend-shard"]["name"].endswith(f"/{total}")
    assert jobs["backend-shard"]["timeout-minutes"] == 40
    assert "--durations=20" in text
    # The required context for main and staging-promotion-gate.yml.
    assert jobs["backend"]["name"] == "Backend (pytest + anchor drift)"
    assert set(jobs["backend"]["needs"]) == {"changes", "backend-shard", "backend-collect"}
    # Still reports after a red shard; skipped only on a PR whose every file is
    # a spec no test reads or a frontend-only file outside backend pytest inputs.
    # Push runs always evaluate the gate to true.
    assert jobs["backend"]["if"] == (
        "${{ always() && (github.event_name == 'push' "
        "|| (needs.changes.outputs.run_tests != 'false' "
        "&& needs.changes.outputs.run_backend != 'false')) }}"
    )
    pg17_if = (
        # Item 1335: pushes follow the `changes` decision too.
        "${{ !cancelled() && needs.changes.outputs.run_tests != 'false' "
        "&& needs.changes.outputs.run_pg17 != 'false' }}"
    )
    assert yaml.safe_load(text)["jobs"]["backend-pg17"]["if"] == pg17_if
    assert yaml.safe_load(text)["jobs"]["backend-pg17-verify"]["if"] == pg17_if
    # A job-level skip of a matrix job reports an unexpanded name, so the
    # required "shard N/4" checks would never report: the shard job must run.
    assert jobs["backend-shard"]["if"] == "${{ !cancelled() }}"


# --- item 1328: two pytest processes per shard, each with its own cluster ----

_LOCAL = "postgres://u:secret@localhost:5432/postgres"


def test_lane_environment_moves_every_postgres_address_and_nothing_else():
    environ = {
        "TEST_PG_URL": _LOCAL,
        "LOOPBACK": "postgresql+asyncpg://u:secret@127.0.0.1:5432/aver_ux_ci",
        "V6": "postgresql://[::1]:5432/x?sslmode=disable",
        "SUPABASE_URL": "http://localhost:5432/",
        "REQUIRE_PG": "1",
    }
    assert shards.lane_environment(environ, [5432, 5433], 0) == environ
    assert shards.lane_environment(environ, [5432, 5433], 1) == {
        "TEST_PG_URL": "postgres://u:secret@localhost:5433/postgres",
        "LOOPBACK": "postgresql+asyncpg://u:secret@127.0.0.1:5433/aver_ux_ci",
        "V6": "postgresql://[::1]:5433/x?sslmode=disable",
        "SUPABASE_URL": "http://localhost:5432/",
        "REQUIRE_PG": "1",
    }


@pytest.mark.parametrize("value, reason", [
    ("postgres://u:secret@localhost/postgres", "names no port"),
    ("postgres://u:secret@127.0.0.1/postgres", "names no port"),
    ("postgres://u:secret@localhost:5439/postgres", "port is not 5432"),
    ("postgres://u:secret@db.example:5432/postgres", "not this machine"),
    ("postgres://u:secret@localhost:5432,localhost:5434/postgres", "cannot be read"),
    ("postgres://u:secret@localhost:5432/postgres?port=5439", "query overrides"),
    (f"a={_LOCAL}", "not exactly one URL"),
    (f"{_LOCAL} {_LOCAL}", "not exactly one URL"),
])
@pytest.mark.parametrize("lane", [0, 1])
def test_an_address_that_cannot_move_stops_every_lane_without_printing_it(value, reason, lane):
    with pytest.raises(SystemExit, match=reason) as stop:
        shards.lane_environment({"TEST_PG_URL": _LOCAL, "OTHER_DB": value}, [5432, 5433], lane)
    assert "OTHER_DB" in str(stop.value) and "secret" not in str(stop.value)


def test_libpq_defaults_or_no_address_at_all_stop_the_lanes():
    with pytest.raises(SystemExit, match="unset PGPORT"):
        shards.lane_environment({"TEST_PG_URL": _LOCAL, "PGPORT": "5432"}, [5432, 5433], 1)
    with pytest.raises(SystemExit, match="no variable holds a Postgres URL"):
        shards.lane_environment({"REQUIRE_PG": "1"}, [5432, 5433], 1)


@pytest.mark.parametrize("ports", [["5432"], ["5432", "5432"]])
def test_lane_ports_must_be_two_different_ports(ports, tmp_path):
    with pytest.raises(SystemExit):
        shards.main(["run", "--total", "1", "--index", "1", "--out", str(tmp_path),
                     "--lane-ports", *ports])


def _run_lanes(root, files: dict[str, str], environ=None, **popen):
    """A real `run --lane-ports` over throwaway test files, in its own process."""
    (root / "tests").mkdir()
    for name, body in files.items():
        (root / "tests" / name).write_text(body)
    env = {k: v for k, v in os.environ.items()
           if k not in shards.LIBPQ_ADDRESS_VARS and not shards.POSTGRES_URL.search(v)
           and k != "GITHUB_STEP_SUMMARY"}
    weights = root / "w.json"
    weights.write_text(json.dumps({f"tests/{name}": 1.0 for name in files}))
    return subprocess.Popen(
        [sys.executable, str(BACKEND / "scripts/ci_pytest_shards.py"), "run", "--total", "1",
         "--index", "1", "--out", "report", "--weights", str(weights),
         "--lane-ports", "5432", "5433", "--", "-v", "-p", "no:cacheprovider"],
        cwd=root, env={**env, "TEST_PG_URL": _LOCAL, **(environ or {})}, text=True,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, **popen)


_SEEN = """
import os, tempfile
def test_seen():
    print("SEEN", os.environ["TEST_PG_URL"].rsplit(":", 1)[1], tempfile.gettempdir())
    assert {ok}
"""


def test_lanes_run_every_file_once_on_their_own_port_and_merge_one_report(tmp_path):
    files = {"test_a.py": _SEEN.format(ok=False), "test_b.py": _SEEN.format(ok=False),
             "test_c.py": "def test_c():\n    pass\n"}
    process = _run_lanes(tmp_path, files)
    output, _ = process.communicate(timeout=120)
    assert process.returncode == 1, output
    seen = [line.split("SEEN ", 1)[1].split() for line in output.splitlines() if "SEEN 5" in line]
    assert sorted(port for port, _ in seen) == ["5432/postgres", "5433/postgres"]
    assert len({folder for _, folder in seen}) == 2
    report = json.loads((tmp_path / "report/shard-1.json").read_text())
    assert sorted(report["collected"]) == [
        "tests/test_a.py::test_seen", "tests/test_b.py::test_seen", "tests/test_c.py::test_c"]
    assert {k: v["outcome"] for k, v in report["results"].items()} == {
        "tests/test_a.py::test_seen": "failed", "tests/test_b.py::test_seen": "failed",
        "tests/test_c.py::test_c": "passed"}


def test_a_lane_that_dies_turns_the_shard_red(tmp_path):
    process = _run_lanes(tmp_path, {
        "test_a.py": "import os\ndef test_die():\n    os._exit(0)\n",
        "test_b.py": "def test_ok():\n    pass\n"})
    output, _ = process.communicate(timeout=120)
    assert process.returncode == 1, output
    assert "lane 1 ended without a report" in output
    report = json.loads((tmp_path / "report/shard-1.json").read_text())
    assert report["collected"] == ["tests/test_b.py::test_ok"]


def test_an_address_that_cannot_move_stops_before_any_test_runs(tmp_path):
    process = _run_lanes(tmp_path, {"test_a.py": "def test_a():\n    pass\n"},
                         {"OTHER_DB": "postgres://u:secret@127.0.0.1/x"})
    output, _ = process.communicate(timeout=120)
    assert process.returncode == 1 and "OTHER_DB" in output
    assert "PASSED" not in output and "secret" not in output


def test_a_hung_test_is_named_in_the_log_while_the_shard_still_runs(tmp_path, monkeypatch):
    """A job killed at its time limit keeps only what was already printed."""
    log_read, log_write = os.pipe()
    printed = []
    monkeypatch.setattr("builtins.print", lambda *args, **kwargs: printed.append(args[0]))
    with os.fdopen(log_read, "rb") as stream:
        log = shards._LaneLog("[lane 2]", stream, threading.Lock())
        log.start()
        os.write(log_write, b"tests/test_a.py::test_done PASSED\ntests/test_b.py::test_hangs ")
        for _ in range(100):
            if log.pending:
                break
            time.sleep(0.05)
        assert printed == ["[lane 2] tests/test_a.py::test_done PASSED"]
        log.heartbeat()
        log.heartbeat()
        os.close(log_write)
        log.join(timeout=10)
    assert printed[1] == "[lane 2] still running: tests/test_b.py::test_hangs "


@pytest.mark.parametrize("job", ["backend-shard", "backend-pg17"])
def test_workflow_gives_every_lane_its_own_identical_postgres(job):
    job = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))["jobs"][job]
    services = list(job["services"].values())
    published = [port.split(":")[0] for service in services for port in service["ports"]]
    lane_ports = re.search(r"--lane-ports ((?:\d+ )+)", _job_script(job)).group(1).split()
    assert published == lane_ports and len(set(lane_ports)) == 2
    # Same image, start condition, database and health check; only the port differs.
    first, second = ({k: v for k, v in s.items() if k != "ports"} for s in services)
    assert first == second
    ports = [int(port) for port in lane_ports]
    environ = {k: str(v) for k, v in job["env"].items()}
    moved = shards.lane_environment(environ, ports, 1)
    assert [k for k in environ if moved[k] != environ[k]] == [
        k for k in environ if k.endswith(("PG_URL", "DATABASE_URL"))]
