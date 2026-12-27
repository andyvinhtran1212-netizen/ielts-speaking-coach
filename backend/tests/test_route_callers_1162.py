"""Self-checks for scripts/route_callers.py (Mục 1162 · D-1520).

Does NOT read/assert product source regexes (TESTPOLICY-0057): tests the
inventory tool's classification logic directly against ``main.app`` routes and
synthetic seeded routes/callers, plus byte-identical determinism across 3 runs.
"""
from __future__ import annotations

import importlib.util
from pathlib import Path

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
        ("GET", "/api/public-stats"),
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
