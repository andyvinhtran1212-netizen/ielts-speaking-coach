"""Run the backend pytest suite as CI shards — every test exactly once.

PC-J14 / BL-14: one serial job took 9–15 minutes of pytest (16 minutes with
setup) against a 25-minute budget. `.github/workflows/backend-tests.yml` now
splits the suite by test FILE across a matrix and proves the split:

    python scripts/ci_pytest_shards.py collect --out ci-pytest/collected.json
    python scripts/ci_pytest_shards.py run --total 4 --index 1 --out ci-pytest -- -v --tb=short
    python scripts/ci_pytest_shards.py verify --dir ci-pytest

`collect` records pytest's own collection of the whole `tests/` tree. Each
`run` records the node ids it collected and the outcome of every one of them.
`verify` fails unless the shards' node ids are pairwise disjoint and their
union equals the full collection, and unless each shard reported an outcome
for every id it collected. The only tolerated difference is a parametrize id
built from uuid4()/now(), which changes between any two pytest processes; it
must still be the same test function, collected the same number of times.

Files are assigned by longest-processing-time first over the per-file seconds
in `ci_pytest_shard_weights.json` (measured from CI shard reports); a file with
no weight gets the median, so a new test file is still assigned to a shard.
The weights only affect balance. `verify` prints refreshed weights when they
need updating. See `docs/CI_PYTEST_SHARDS.md` for the manual refresh procedure;
CI only uploads a candidate and never updates the committed snapshot.

Whole files stay together, so module/session fixtures and in-file ordering
behave as in the serial run. No test is selected or deselected: each shard
passes its file paths to pytest, and those files run as they would serially.

PC-J582: the PostgreSQL 17 advisory job shards its own subset the same way.
`--files` limits `collect`/`run` to the given test files (the shell expands the
workflow's globs) and `--weights` points `run` at that job's measured snapshot
`ci_pytest_pg17_shard_weights.json`, so `verify` proves the PG17 split too.

Item 1328: `run --lane-ports 5432 5433` runs one shard as two pytest processes
("lanes") on the same runner, one per local Postgres service. The lanes must
never share a cluster, because tests create roles and databases, which a cluster
shares; `lane_environment` stops the run when it cannot give a lane its own.
The lanes' reports are merged into the usual `shard-<n>.json`, so `verify` is
unchanged.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from collections import Counter, defaultdict
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

WEIGHTS_FILE = Path(__file__).with_name("ci_pytest_shard_weights.json")
TESTS_DIR = "tests"
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
POSTGRES_URL = re.compile(r"postgres(?:ql)?(?:\+\w+)?://", re.IGNORECASE)
# libpq reads these when an address leaves something out, so they could send two
# lanes to one cluster without any URL saying so.
LIBPQ_ADDRESS_VARS = ("PGHOST", "PGHOSTADDR", "PGPORT", "PGSERVICE", "PGSERVICEFILE")
HEARTBEAT_SECONDS = 60


def test_files(root: Path = Path(".")) -> list[str]:
    """Test modules under tests/, matched like pytest's default python_files."""
    found = set()
    for pattern in ("test_*.py", "*_test.py"):
        for path in (root / TESTS_DIR).rglob(pattern):
            if "__pycache__" not in path.parts:
                found.add(path.relative_to(root).as_posix())
    return sorted(found)


def selected_files(paths: list[str] | None) -> list[str]:
    """The whole suite, or exactly the named test files, which must all exist.

    A glob that matched nothing reaches here verbatim; refusing it keeps a typo
    from shrinking the selected suite without notice.
    """
    if not paths:
        return test_files()
    missing = sorted(p for p in paths if not Path(p).is_file())
    if missing:
        raise SystemExit(f"--files: no such test file: {', '.join(missing)}")
    return sorted(set(paths))


def file_durations(files: list[str], weights: dict[str, float]) -> dict[str, float]:
    """Use the measured median for new files, or one second without measurements."""
    known = [weights[f] for f in files if f in weights]
    default = statistics.median(known) if known else 1.0
    return {name: weights.get(name, default) for name in files}


def partition(files: list[str], weights: dict[str, float], total: int) -> list[list[str]]:
    durations = file_durations(files, weights)
    load = [0.0] * total
    shards: list[list[str]] = [[] for _ in range(total)]
    for name in sorted(files, key=lambda f: (-durations[f], f)):
        target = min(range(total), key=lambda i: (load[i], i))
        shards[target].append(name)
        load[target] += durations[name]
    return [sorted(s) for s in shards]


class Recorder:
    """pytest plugin: collected node ids plus the final outcome of each."""

    def __init__(self, path: Path):
        self.path = path
        self.collected: list[str] = []
        self.results: dict[str, dict] = {}

    def pytest_collection_finish(self, session):
        self.collected = [item.nodeid for item in session.items]

    def pytest_runtest_logreport(self, report):
        entry = self.results.setdefault(report.nodeid, {"outcome": "passed", "duration": 0.0})
        entry["duration"] += report.duration
        if report.failed:
            entry["outcome"] = "failed" if report.when == "call" else "error"
        elif report.skipped and entry["outcome"] == "passed":
            entry["outcome"] = "xfailed" if hasattr(report, "wasxfail") else "skipped"

    def pytest_sessionfinish(self, session):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(
            json.dumps({"collected": self.collected, "results": self.results}),
            encoding="utf-8",
        )


def _function_id(nodeid: str) -> str:
    return nodeid.split("[", 1)[0]


def _pytest(args: list[str], out: Path) -> int:
    import pytest

    return int(pytest.main(args, plugins=[Recorder(out)]))


def cmd_collect(ns) -> int:
    targets = selected_files(ns.files) if ns.files else [TESTS_DIR]
    return _pytest(["--collect-only", "-qq", *targets], Path(ns.out))


def cmd_run(ns) -> int:
    weights = json.loads(Path(ns.weights).read_text(encoding="utf-8"))
    all_files = selected_files(ns.files)
    durations = file_durations(all_files, weights)
    files = partition(all_files, weights, ns.total)[ns.index - 1]
    seconds = sum(durations[name] for name in files)
    unknown = sum(name not in weights for name in files)
    print(f"shard {ns.index}/{ns.total}: {len(files)} test files; "
          f"estimated {seconds:.1f}s in tests; {unknown} files use the default duration")
    for name in files:
        print(f"  {name}")
    sys.stdout.flush()
    out = Path(ns.out) / f"shard-{ns.index}.json"
    if not ns.lane_ports:
        return _pytest([*files, *ns.pytest_args], out)
    return _run_lanes(files, weights, ns.lane_ports, ns.pytest_args, out)


def _lane_url(name: str, value: str, first: int, port: int) -> str:
    """The same Postgres URL on this lane's port, or a stop. Never echoes the value."""
    def refuse(why: str):
        raise SystemExit(f"--lane-ports: {name} holds a Postgres address that cannot be "
                         f"moved to port {port}: {why}")

    if not POSTGRES_URL.match(value) or len(POSTGRES_URL.findall(value)) != 1:
        refuse("it is not exactly one URL")
    try:
        url = urlsplit(value)
        current = url.port
    except ValueError:
        refuse("its host or port cannot be read")
    if url.hostname not in LOCAL_HOSTS:
        refuse("its host is not this machine")
    if current is None:
        refuse("it names no port")
    if current != first:
        refuse(f"its port is not {first}, the first of --lane-ports")
    if {key.lower() for key, _ in parse_qsl(url.query, keep_blank_values=True)} & {
            "host", "hostaddr", "port", "service"}:
        refuse("its query overrides the host or port")
    netloc = url.netloc.removesuffix(f":{current}") + f":{port}"
    return url._replace(netloc=netloc).geturl()


def lane_environment(environ: dict[str, str], ports: list[int], index: int) -> dict[str, str]:
    """`environ` with every Postgres address moved to this lane's own cluster.

    An address left on the shared port would let two lanes drop each other's
    roles and databases, which shows up as random red tests. So anything that
    names Postgres and cannot be moved stops the run, on every lane, before a
    test starts.
    """
    preset = [name for name in LIBPQ_ADDRESS_VARS if environ.get(name)]
    if preset:
        raise SystemExit(f"--lane-ports: unset {', '.join(preset)}; "
                         "libpq would use it for every lane")
    moved = {name: _lane_url(name, value, ports[0], ports[index])
             for name, value in environ.items() if POSTGRES_URL.search(value)}
    if not moved:
        raise SystemExit("--lane-ports: no variable holds a Postgres URL, so the lanes "
                         "would not know their clusters")
    return {**environ, **moved}


class _LaneLog(threading.Thread):
    """Prints a lane's output as it arrives, each line with the lane's name.

    pytest -v writes a test's name first and its result later on the same line,
    so a hung test is a line without an end. `heartbeat` prints such a line.
    """

    def __init__(self, label: str, stream, lock: threading.Lock):
        super().__init__(daemon=True)
        self.label, self.stream, self.lock = label, stream, lock
        self.pending = b""
        self.reported = b""

    def run(self):
        while chunk := os.read(self.stream.fileno(), 65536):
            *lines, self.pending = (self.pending + chunk).split(b"\n")
            if lines:
                self._print(lines)
        if self.pending:
            self._print([self.pending])
            self.pending = b""

    def _print(self, lines: list[bytes]):
        with self.lock:
            for line in lines:
                print(f"{self.label} {line.decode('utf-8', 'replace')}")
            sys.stdout.flush()

    def heartbeat(self):
        pending = self.pending
        if pending and pending == self.reported:
            self._print([b"still running: " + pending])
        self.reported = pending


def _run_lanes(files, weights, ports, pytest_args, out: Path) -> int:
    """One pytest process per Postgres port; one merged shard report.

    Whole files stay together inside a lane, as they do inside a shard.
    """
    lanes = [lane for lane in partition(files, weights, len(ports)) if lane]
    environments = [lane_environment(dict(os.environ), ports, i) for i in range(len(lanes))]
    work = Path(tempfile.mkdtemp(prefix="pytest-lanes-"))
    lock = threading.Lock()
    started = time.monotonic()
    running = []
    for index, (lane, env) in enumerate(zip(lanes, environments), 1):
        # Tests that write to a fixed name under the temp directory stay apart.
        env["TMPDIR"] = str(work / f"tmp-{index}")
        Path(env["TMPDIR"]).mkdir()
        report = work / f"lane-{index}.json"
        print(f"[lane {index}] Postgres port {ports[index - 1]}, {len(lane)} test files:")
        for name in lane:
            print(f"[lane {index}]   {name}")
        sys.stdout.flush()
        process = subprocess.Popen(
            [sys.executable, "-u", __file__, "lane", "--out", str(report), "--files", *lane,
             "--", *pytest_args, "-o", f"cache_dir={work / f'cache-{index}'}"],
            env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        log = _LaneLog(f"[lane {index}]", process.stdout, lock)
        log.start()
        running.append((index, process, log, report))

    waiting = list(running)
    beat = started
    ended = {}
    while waiting:
        time.sleep(0.2)
        for entry in list(waiting):
            index, process, log, _ = entry
            if process.poll() is not None:
                ended[index] = time.monotonic() - started
                waiting.remove(entry)
        if time.monotonic() - beat >= HEARTBEAT_SECONDS:
            beat = time.monotonic()
            for _, _, log, _ in waiting:
                log.heartbeat()

    codes, collected, results = [], [], {}
    for index, process, log, report in running:
        log.join(timeout=10)
        code = process.returncode
        if report.is_file():
            data = json.loads(report.read_text(encoding="utf-8"))
            collected += data["collected"]
            results.update(data["results"])
        else:
            print(f"::error::lane {index} ended without a report")
            code = code or 1
        codes.append(code)
        print(f"[lane {index}] exit {code} after {ended[index]:.0f}s")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps({"collected": collected, "results": results}), encoding="utf-8")
    return next((code for code in codes if code), 0)


def cmd_lane(ns) -> int:
    return _pytest([*ns.files, *ns.pytest_args], Path(ns.out))


def cmd_verify(ns) -> int:
    base = Path(ns.dir)
    expected = json.loads((base / "collected.json").read_text(encoding="utf-8"))["collected"]
    shard_paths = sorted(base.glob("shard-*.json"))
    problems: list[str] = []
    if ns.total and len(shard_paths) != ns.total:
        problems.append(f"expected {ns.total} shard reports, found {len(shard_paths)}")

    owner: dict[str, str] = {}
    outcomes: Counter = Counter()
    per_file: defaultdict[str, float] = defaultdict(float)
    for path in shard_paths:
        data = json.loads(path.read_text(encoding="utf-8"))
        for nodeid in data["collected"]:
            if nodeid in owner:
                problems.append(f"{nodeid} collected by {owner[nodeid]} and {path.name}")
            owner[nodeid] = path.name
        unreported = set(data["collected"]) - set(data["results"])
        if unreported:
            problems.append(f"{path.name}: {len(unreported)} collected ids have no outcome, "
                            f"e.g. {sorted(unreported)[0]}")
        for nodeid, entry in data["results"].items():
            outcomes[entry["outcome"]] += 1
            per_file[nodeid.split("::", 1)[0]] += entry["duration"]

    if len(expected) != len(set(expected)):
        problems.append("full collection itself contains duplicate node ids")
    missing = set(expected) - set(owner)
    extra = set(owner) - set(expected)
    # A few tests parametrize with uuid4()/now(), so their ids differ between
    # ANY two pytest processes (serial runs included). Accept a mismatch only
    # as the same test function collected the same number of times.
    unstable = Counter(_function_id(n) for n in missing)
    if unstable == Counter(_function_id(n) for n in extra):
        missing = extra = set()
    for label, ids in (("never run by any shard", missing), ("not in full collection", extra)):
        if ids:
            problems.append(f"{len(ids)} ids {label}, e.g. {sorted(ids)[:3]}")

    lines = [
        f"full collection: {len(expected)} ids; shards: {len(shard_paths)}; "
        f"union: {len(owner)}; missing: {len(missing)}; extra: {len(extra)}",
        "per-process parametrize ids: "
        + (", ".join(f"{k} x{v}" for k, v in sorted(unstable.items())) or "none"),
        "outcomes: " + ", ".join(f"{k}={v}" for k, v in sorted(outcomes.items())),
    ]
    shard_seconds = []
    for path in shard_paths:
        data = json.loads(path.read_text(encoding="utf-8"))
        seconds = sum(e["duration"] for e in data["results"].values())
        shard_seconds.append(seconds)
        lines.append(f"{path.stem}: {len(data['collected'])} ids, {seconds:.0f}s in tests")
    if shard_seconds and sum(shard_seconds) > 0:
        mean = statistics.mean(shard_seconds)
        lines.append(f"longest/mean test duration: {max(shard_seconds) / mean:.3f} "
                     f"(target <= 1.300; mean {mean:.0f}s)")
    print("\n".join(lines))
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as fh:
            fh.write("### Backend pytest shard parity\n\n" + "\n".join(f"- {l}" for l in lines) + "\n")
    # A failed parity check must never produce a partial refresh candidate.
    if ns.weights_out and not problems:
        Path(ns.weights_out).write_text(
            json.dumps({k: round(v, 2) for k, v in sorted(per_file.items())}, indent=0) + "\n",
            encoding="utf-8",
        )
    for problem in problems:
        print(f"::error::{problem}")
    return 1 if problems else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("collect")
    p.add_argument("--out", required=True)
    p.add_argument("--files", nargs="+", help="collect only these test files")
    p.set_defaults(func=cmd_collect)
    p = sub.add_parser("run")
    p.add_argument("--total", type=int, required=True)
    p.add_argument("--index", type=int, required=True, help="1-based")
    p.add_argument("--out", required=True)
    p.add_argument("--files", nargs="+", help="shard only these test files")
    p.add_argument("--weights", default=str(WEIGHTS_FILE), help="per-file seconds snapshot")
    p.add_argument("--lane-ports", nargs="+", type=int, default=[],
                   help="local Postgres ports; one pytest process runs per port")
    p.add_argument("pytest_args", nargs="*")
    p.set_defaults(func=cmd_run)
    p = sub.add_parser("lane")  # started by `run --lane-ports`
    p.add_argument("--out", required=True)
    p.add_argument("--files", nargs="+", required=True)
    p.add_argument("pytest_args", nargs="*")
    p.set_defaults(func=cmd_lane)
    p = sub.add_parser("verify")
    p.add_argument("--dir", required=True)
    p.add_argument("--total", type=int, default=0)
    p.add_argument("--weights-out")
    p.set_defaults(func=cmd_verify)
    ns = parser.parse_args(argv)
    if ns.cmd == "run" and not 1 <= ns.index <= ns.total:
        parser.error("--index must be within 1..--total")
    if ns.cmd == "run" and ns.lane_ports and (
            len(ns.lane_ports) < 2 or len(set(ns.lane_ports)) != len(ns.lane_ports)):
        parser.error("--lane-ports needs at least two different ports")
    return ns.func(ns)


if __name__ == "__main__":
    # `python scripts/ci_pytest_shards.py` puts scripts/ first on sys.path;
    # `python -m pytest` (the serial CI command) puts the cwd there instead.
    # Match the latter so imports resolve exactly as in the serial run.
    sys.path[0] = os.getcwd()
    sys.exit(main())
