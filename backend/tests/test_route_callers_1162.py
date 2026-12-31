"""Self-checks for scripts/route_callers.py (Mục 1162 · D-1520).

Does NOT read/assert product source regexes (TESTPOLICY-0057): tests the
inventory tool's classification logic directly against ``main.app`` routes and
synthetic seeded routes/callers, plus byte-identical determinism across 3 runs.
"""
from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
SCRIPT_PATH = REPO_ROOT / "scripts" / "route_callers.py"


def _load_tool():
    spec = importlib.util.spec_from_file_location("route_callers_1162", SCRIPT_PATH)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    import sys
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_route_callers_40_active_seeded_unused_seeded_dynamic_and_determinism(tmp_path):
    rc = _load_tool()
    routes = rc.extract_routes(REPO_ROOT)
    assert len(routes) >= 700

    overrides_path = REPO_ROOT / "scripts" / "route_callers_overrides.json"
    import json
    overrides = json.loads(overrides_path.read_text(encoding="utf-8")) if overrides_path.exists() else {}

    # Seed 1 completely unused route + 1 route called only via dynamic variable
    def _mk_route(method: str, path: str):
        regex, static_cnt, param_cnt, segs = rc._compile_route_pattern(path)
        return rc.RouteInfo(
            method=method, path=path, endpoint_module="selftest", endpoint_name="stub",
            endpoint_file="", endpoint_line=0, include_in_schema=True, docstring="MUC-1162",
            regex=regex, static_segments=static_cnt, param_count=param_cnt, segments=segs,
        )

    seeded_unused = _mk_route("GET", "/__selftest__/never-called-1162")
    seeded_dyn_a = _mk_route("POST", "/__selftest__/dyn/action-a")
    seeded_dyn_b = _mk_route("POST", "/__selftest__/dyn/action-b")
    dyn_caller = tmp_path / "dyn_caller.ts"
    dyn_caller.write_text("export const call = (act: string) => window.api.post(`/__selftest__/dyn/${act}`, {});\n", encoding="utf-8")

    aug_routes = sorted(routes + [seeded_unused, seeded_dyn_a, seeded_dyn_b], key=lambda r: (r.path, r.method))

    # 3 consecutive runs must yield byte-identical Markdown output
    outputs = []
    rows_first = None
    for _ in range(3):
        rows, counts = rc._classify_all(
            REPO_ROOT, aug_routes, extra_frontend_files=[dyn_caller], overrides=overrides,
        )
        if rows_first is None:
            rows_first = rows
        outputs.append(rc._render_markdown("6abab951a", rows, counts))
    assert outputs[0] == outputs[1] == outputs[2]

    by_key = {(r["method"], r["path"]): r for r in rows_first}

    # Seeded checks
    assert by_key[("GET", "/__selftest__/never-called-1162")]["label"] == rc.LABEL_UNUSED
    assert by_key[("POST", "/__selftest__/dyn/action-a")]["label"] == rc.LABEL_DYNAMIC
    assert by_key[("POST", "/__selftest__/dyn/action-b")]["label"] == rc.LABEL_DYNAMIC

    # 0 unresolved dynamic routes on real repo after manual overrides
    real_dynamic = [r for r in rows_first if not r["path"].startswith("/__selftest__/") and r["label"] == rc.LABEL_DYNAMIC]
    assert real_dynamic == [], f"Unresolved dynamic routes remain: {real_dynamic}"

    # Verify at least 40 real active routes across learner pages, exam rooms, grading, admin
    active_real = [r for r in rows_first if not r["path"].startswith("/__selftest__/") and r["label"] == rc.LABEL_ACTIVE]
    assert len(active_real) >= 40

    sample_40 = [
        ("GET", "/auth/me"),
        # /api/public-stats was retired from landing UI (pilot-landing.test.mjs).
        ("GET", "/api/student/tests"),
        ("GET", "/topics"),
        ("GET", "/api/student/today"),
        ("GET", "/api/student/skill-hub"),
        ("GET", "/api/vocabulary/bank/stats"),
        ("GET", "/api/vocabulary/bank/pending"),
        ("POST", "/api/vocabulary/bank/pending/bulk-confirm"),
        ("GET", "/api/flashcards/stacks"),
        ("GET", "/api/flashcards/due/count"),
        ("POST", "/api/flashcards/stacks/preview"),
        ("POST", "/api/flashcards/stacks"),
        ("DELETE", "/api/flashcards/stacks/{stack_id}"),
        ("GET", "/api/flashcards/vocab-topics"),
        ("POST", "/api/flashcards/{vocab_id}/review"),
        ("GET", "/api/reading/skill"),
        ("GET", "/api/reading/vocab"),
        ("GET", "/api/reading/test"),
        ("GET", "/api/reading/skill/{slug}"),
        ("POST", "/api/reading/skill/{slug}/check"),
        ("GET", "/api/reading/vocab/{slug}"),
        ("POST", "/api/reading/vocab/{slug}/check"),
        ("POST", "/api/reading/test/{test_id}/attempts"),
        ("GET", "/api/reading/test/{test_id}/boot"),
        ("POST", "/api/listening/tests/attempts/{attempt_id}/abandon"),
        ("POST", "/api/listening/tests/attempts/{attempt_id}/submit"),
        ("GET", "/api/grammar/diagnostics/sessions/{session_id}"),
        ("POST", "/api/grammar/diagnostics/sessions"),
        ("POST", "/api/grammar/diagnostics/sessions/{session_id}/next"),
        ("POST", "/api/grammar/diagnostics/sessions/{session_id}/responses"),
        ("GET", "/api/grammar/diagnostics/sessions/{session_id}/report"),
        ("POST", "/api/writing/my-assignments/{assignment_id}/submit"),
        ("PATCH", "/api/writing/my-assignments/{assignment_id}/draft"),
        ("POST", "/api/writing/my-assignments/{assignment_id}/start"),
        ("PATCH", "/sessions/{session_id}/complete"),
        ("POST", "/api/exercises/d1/sessions/{session_id}/complete"),
        ("POST", "/admin/error-logs/{log_id}/dismiss"),
        ("POST", "/admin/error-logs/{log_id}/undismiss"),
        ("POST", "/admin/mock-exams/{exam_id}/bulk-claim"),
        ("POST", "/admin/mock-exams/{exam_id}/bulk-release"),
    ]
    assert len(sample_40) == 40
    not_active = [(m, p, by_key.get((m, p), {}).get("label")) for m, p in sample_40 if by_key.get((m, p), {}).get("label") != rc.LABEL_ACTIVE]
    assert not_active == [], f"Expected 40/40 active, mismatches: {not_active}"

    # All 29 regression cases from 1162-tra-lai.md (sections 1, 2, 3)
    expected_29 = [
        # Section 1: pages under folders named `tests` (9)
        ("POST", "/admin/listening/tests/{test_id}/audio/assemble", rc.LABEL_ACTIVE),
        ("POST", "/admin/listening/tests/{test_id}/audio/full", rc.LABEL_ACTIVE),
        ("PATCH", "/admin/listening/tests/{test_id}/audio/mode", rc.LABEL_ACTIVE),
        ("POST", "/admin/listening/tests/{test_id}/audio/section/{section_num}", rc.LABEL_ACTIVE),
        ("DELETE", "/admin/listening/tests/{test_id}/hard", rc.LABEL_ACTIVE),
        ("POST", "/admin/listening/tests/{test_id}/audit/run", rc.LABEL_ACTIVE),
        ("DELETE", "/admin/listening/exercises/{exercise_id}/map-image", rc.LABEL_ACTIVE),
        ("GET", "/admin/listening/exercises/{exercise_id}/map-image/signed-url", rc.LABEL_ACTIVE),
        ("POST", "/admin/listening/exercises/{exercise_id}/upload-map-image", rc.LABEL_ACTIVE),
        ("GET", "/api/student/tests", rc.LABEL_ACTIVE),
        # Section 2: derived base / helper paths (13)
        ("GET", "/admin/access-codes/{code_id}/audit", rc.LABEL_ACTIVE),
        ("PATCH", "/admin/cohorts/{cohort_id}/lessons/{lesson_id}", rc.LABEL_ACTIVE),
        ("POST", "/admin/quiz/grammar-revisions/{canonical_code}/preview", rc.LABEL_ACTIVE),
        ("POST", "/admin/quiz/grammar-revisions/{canonical_code}/commit", rc.LABEL_ACTIVE),
        ("GET", "/api/quiz/banks/{bank_id}/course-timer", rc.LABEL_ACTIVE),
        ("POST", "/api/listening/tests/attempts/{attempt_id}/write-lease/renew", rc.LABEL_ACTIVE),
        ("GET", "/api/writing/my-assignments/{assignment_id}/admission-intents/{launch_nonce}", rc.LABEL_ACTIVE),
        ("POST", "/api/writing/my-assignments/{assignment_id}/admissions", rc.LABEL_ACTIVE),
        ("GET", "/api/writing/my-assignments/{assignment_id}/admissions/{command_id}", rc.LABEL_ACTIVE),
        ("POST", "/api/writing/my-assignments/{assignment_id}/admissions/{command_id}/execute", rc.LABEL_ACTIVE),
        ("POST", "/api/writing/my-assignments/{assignment_id}/admissions/{command_id}/reconcile", rc.LABEL_ACTIVE),
        ("POST", "/api/writing/my-assignments/{assignment_id}/baseline-entry", rc.LABEL_ACTIVE),
        ("GET", "/api/writing/my-assignments/{assignment_id}/entry", rc.LABEL_ACTIVE),
        # Section 3: enrollment actions active; APIRouter prefixes unused (6)
        ("POST", "/api/enrollment-orders/{order_code}/report-transfer", rc.LABEL_ACTIVE),
        ("POST", "/api/enrollment-orders/{order_code}/supplement", rc.LABEL_ACTIVE),
        ("POST", "/api/enrollment-orders/{order_code}/cancel", rc.LABEL_ACTIVE),
        ("GET", "/admin/exams", rc.LABEL_UNUSED),
        ("GET", "/api/exams", rc.LABEL_UNUSED),
        ("GET", "/admin/core-attempt-evidence", rc.LABEL_UNUSED),
    ]
    assert len(expected_29) == 29
    bad_29 = [
        (m, p, want, by_key.get((m, p), {}).get("label"))
        for m, p, want in expected_29
        if by_key.get((m, p), {}).get("label") != want
    ]
    assert bad_29 == [], f"1162-tra-lai.md regression mismatches: {bad_29}"

    # Second review: a Set's `.delete(key);` above the path was read as the HTTP
    # method, media served through a backend-built path was filed under scripts,
    # and page addresses or a GET were taken as proof of a write.
    second_review = [
        ("PATCH", "/api/library/me/marks/{shelf}/{kind}", rc.LABEL_ACTIVE),
        ("DELETE", "/api/library/me/marks/{shelf}/{kind}", rc.LABEL_ACTIVE),
        ("GET", "/api/library/media/{shelf}/{key}/{asset}", rc.LABEL_ACTIVE),
        ("POST", "/admin/courses", rc.LABEL_UNUSED),
        ("PATCH", "/admin/courses/{course_id}", rc.LABEL_UNUSED),
        ("POST", "/api/flashcards/stacks/{stack_id}/cards", rc.LABEL_UNUSED),
    ]
    bad_second = [
        (m, p, want, by_key.get((m, p), {}).get("label"))
        for m, p, want in second_review
        if by_key.get((m, p), {}).get("label") != want
    ]
    assert bad_second == [], f"second review mismatches: {bad_second}"


@pytest.mark.parametrize("line, method", [
    ("fetch('/x', {method: 'POST'})", "POST"),
    ("fetch('/x', { method: 'patch' })", "PATCH"),
    ("send(id, 'GET', path)", "GET"),
    ("marks.delete(key); fetch('/x', { method: 'POST' })", "POST"),
    ("fetch('/x')", None),
])
def test_explicit_method_is_read_from_the_line(line, method):
    assert _load_tool()._detect_method_hint(line) == method


def test_an_explicit_method_is_evidence_for_that_method_only(tmp_path):
    rc = _load_tool()

    def _mk(method):
        path = "/__selftest__/shared/path"
        regex, static_cnt, param_cnt, segs = rc._compile_route_pattern(path)
        return rc.RouteInfo(
            method=method, path=path, endpoint_module="selftest", endpoint_name="stub",
            endpoint_file="", endpoint_line=0, include_in_schema=True, docstring="",
            regex=regex, static_segments=static_cnt, param_count=param_cnt, segments=segs,
        )

    caller = tmp_path / "caller.ts"
    caller.write_text("export const read = () => fetch('/__selftest__/shared/path', { method: 'GET' });\n", encoding="utf-8")
    routes = [_mk("GET"), _mk("POST")]
    exact, first = rc._build_route_indexes(routes)
    static_hits, dynamic_hits = rc._scan_files_for_routes(tmp_path, [caller], routes, exact, first)
    assert set(static_hits) == {("GET", "/__selftest__/shared/path")}
    assert not dynamic_hits


def test_a_suffix_helper_call_that_wraps_after_the_open_bracket_is_followed(tmp_path):
    rc = _load_tool()
    path = "/api/__selftest__/{attempt_id}/lease/renew"
    regex, static_cnt, param_cnt, segs = rc._compile_route_pattern(path)
    route = rc.RouteInfo(
        method="POST", path=path, endpoint_module="selftest", endpoint_name="stub",
        endpoint_file="", endpoint_line=0, include_in_schema=True, docstring="",
        regex=regex, static_segments=static_cnt, param_count=param_cnt, segments=segs,
    )
    caller = tmp_path / "lease.ts"
    caller.write_text(
        "const leaseRequest = (attemptId: string, suffix = '', body?: unknown) => window.api.postWith(\n"
        "  `/api/__selftest__/${attemptId}/lease${suffix}`, body ?? {},\n"
        ");\n"
        "const reply = bounded(() => leaseRequest(\n"
        "  attempt.id, '/renew', { token },\n"
        "));\n", encoding="utf-8")
    exact, first = rc._build_route_indexes([route])
    static_hits, _ = rc._scan_files_for_routes(tmp_path, [caller], [route], exact, first)
    assert static_hits.get(("POST", path)) == ["lease.ts:4"]


_ALL_METHODS = {"GET", "POST", "PUT", "PATCH", "DELETE"}


@pytest.mark.parametrize("source, methods", [
    ("fetch(BASE + '/__selftest__/items/' + encodeURIComponent(id), {\n  method: 'DELETE',\n  headers: h(),\n});", {"DELETE"}),
    ("fetch(`/__selftest__/items/${id}`, {\n  headers: { method: 'POST' }, // method: 'PUT'\n  method: 'GET',\n});", {"GET"}),
    ("fetch(`/__selftest__/items/${id}`, {\n  headers: h(),\n});", {"GET"}),
    ("fetch(\n  `/__selftest__/items/${id}`,\n  {\n    body: '})',\n    method: isNew ? 'POST' : 'PUT',\n  },\n);", {"POST", "PUT"}),
    ("api.patchWith<{ a?: string; b: () => void }>(\n  '/__selftest__/items/{item_id}',\n  `/__selftest__/items/${id}`,\n  body,\n);", {"PATCH"}),
    ("window.api['delete'](\n  `/__selftest__/items/${id}`,\n);", {"DELETE"}),
    ("client().post(\n  encode(\n    `/__selftest__/items/${id}`,\n  ),\n);", {"POST"}),
    ("sendJson(\n  'PUT',\n  `/__selftest__/items/${id}`,\n);", {"PUT"}),
    ("on ? api.patch(`/__selftest__/items/${id}`, b) : api.delete(`/__selftest__/items/${id}`);", {"PATCH", "DELETE"}),
    ("cache.get(key, () => load(\n  `/__selftest__/items/${id}`,\n));", _ALL_METHODS),
    ("fetch(`/__selftest__/items/${id}`, {\n  ...options,\n});", _ALL_METHODS),
    ("fetch(`/__selftest__/items/${id}`, {\n  method,\n});", _ALL_METHODS),
    ("fetch(`/__selftest__/items/${id}`, {\n  method: a ? 'POST' : b ? 'PUT' : 'PATCH',\n});", _ALL_METHODS),
    ("fetch(`/__selftest__/items/${id}`, {\n  method: 'POST',\n  ...options,\n});", _ALL_METHODS),
    ("fetch(new Request(\n  `/__selftest__/items/${id}`,\n  options,\n));", _ALL_METHODS),
])
def test_the_method_comes_from_the_whole_request_call(tmp_path, source, methods):
    rc = _load_tool()
    path = "/__selftest__/items/{item_id}"
    regex, static_cnt, param_cnt, segs = rc._compile_route_pattern(path)
    routes = [rc.RouteInfo(
        method=method, path=path, endpoint_module="selftest", endpoint_name="stub",
        endpoint_file="", endpoint_line=0, include_in_schema=True, docstring="",
        regex=regex, static_segments=static_cnt, param_count=param_cnt, segments=segs,
    ) for method in sorted(_ALL_METHODS)]
    caller = tmp_path / "caller.tsx"
    caller.write_text(f"const label = <p>Don't stop</p>;\n{source}\n", encoding="utf-8")
    exact, first = rc._build_route_indexes(routes)
    static_hits, dynamic_hits = rc._scan_files_for_routes(tmp_path, [caller], routes, exact, first)
    assert {method for method, _ in {**static_hits, **dynamic_hits}} == methods


def _item_routes(rc, methods=tuple(sorted(_ALL_METHODS))):
    path = "/__selftest__/items/{item_id}"
    regex, static_cnt, param_cnt, segs = rc._compile_route_pattern(path)
    return [rc.RouteInfo(
        method=method, path=path, endpoint_module="selftest", endpoint_name="stub",
        endpoint_file="", endpoint_line=0, include_in_schema=True, docstring="",
        regex=regex, static_segments=static_cnt, param_count=param_cnt, segments=segs,
    ) for method in methods]


@pytest.mark.parametrize("source, methods", [
    ('client.patch(f"/__selftest__/items/{item}", json={})', {"PATCH"}),
    ('client.request(\n    "DELETE",\n    BASE + "/items/" + item,\n)', {"DELETE"}),
    ('call(f"{HOST}/__selftest__/items/%s" % item, method="PUT" if new else "POST")', {"PUT", "POST"}),
    ('CASES = [("GET PATCH", "/__selftest__/items/{}".format(1))]', {"GET", "PATCH"}),
    ('urlopen(f"{HOST}/__selftest__/items/{item}")', {"GET"}),
    ('request(f"/__selftest__/items/{item}", method=verb)', _ALL_METHODS),
    ('store.get(key, lambda: load(f"/__selftest__/items/{item}"))', _ALL_METHODS),
    ('def read():\n    """GET \'/__selftest__/items/1\' is documented here."""\n    return 1  # "/__selftest__/items/1"', set()),
])
def test_python_callers_are_read_from_the_syntax_tree(tmp_path, source, methods):
    rc = _load_tool()
    routes = _item_routes(rc)
    caller = tmp_path / "caller.py"
    caller.write_text(f'BASE = "/__selftest__"\n{source}\n', encoding="utf-8")
    exact, first = rc._build_route_indexes(routes)
    static_hits, dynamic_hits = rc._scan_files_for_routes(tmp_path, [caller], routes, exact, first)
    assert {method for method, _ in {**static_hits, **dynamic_hits}} == methods


def test_a_route_decorator_is_not_a_caller_of_its_own_route(tmp_path):
    rc = _load_tool()
    routes = _item_routes(rc, ("GET",))
    source = tmp_path / "router.py"
    source.write_text(
        'router = APIRouter(prefix="/__selftest__/items/1")\n'
        '@router.get(\n    "/__selftest__/items/{item_id}",\n)\n'
        "async def read(item_id):\n    return item_id\n", encoding="utf-8")
    exact, first = rc._build_route_indexes(routes)
    found = rc._scan_files_for_routes(tmp_path, [source], routes, exact, first, skip_own_route_def=True)
    assert found == ({}, {})


def test_a_hand_note_gives_way_to_a_call_and_an_unread_method_is_reported(tmp_path):
    rc = _load_tool()
    page = tmp_path / "frontend/app/page.tsx"
    page.parent.mkdir(parents=True)
    page.write_text(
        "const url = `/__selftest__/items/${id}`;\nawait api.post(\n  `/__selftest__/items/${id}`,\n);\n", encoding="utf-8")
    nobody = {f"{method} /__selftest__/items/{{item_id}}": {"label": rc.LABEL_UNUSED, "note": "read by hand"}
              for method in ("POST", "PUT")}
    rows, _ = rc._classify_all(tmp_path, _item_routes(rc, ("GET", "POST", "PUT")), overrides=nobody)
    assert {row["method"]: (row["label"], row["note"]) for row in rows} == {
        "GET": (rc.LABEL_ACTIVE, rc.NOTE_METHOD_UNREAD),  # only the variable names it
        "POST": (rc.LABEL_ACTIVE, ""),  # the note is outdated
        "PUT": (rc.LABEL_UNUSED, "read by hand"),
    }
