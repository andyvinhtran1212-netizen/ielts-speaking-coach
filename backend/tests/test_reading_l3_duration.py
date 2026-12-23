"""D-119 (RD-MINI-DURATION-1): L3 importer computes default duration from question count."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from services.content_import_service import (
    build_reading_test_payloads,
    parse_reading_test,
    validate_reading_test,
)

_ADMIN_AUTH = {"Authorization": "Bearer fake.admin.jwt"}
_ADMIN_USER = {"id": "00000000-0000-0000-0000-00000000aaaa", "email": "admin@x"}


def _make_l3_md(
    question_count: int,
    *,
    time_limit_minutes: int | None = None,
    include_total_questions: bool = True,
) -> str:
    lines = [
        "---",
        "content_type: reading_full_test",
        f"test_id: AVR-DUR-{question_count}",
        "title: Duration Test",
        "module: academic",
        "passage_count: 1",
    ]
    if include_total_questions:
        lines.append(f"total_questions: {question_count}")
    if time_limit_minutes is not None:
        lines.append(f"time_limit_minutes: {time_limit_minutes}")
    lines.extend([
        "published: true",
        "passages:",
        "  - passage_order: 1",
        f"    slug: dur-p1-{question_count}",
        "    title: Passage One",
        "    body_markdown: Body text for reading passage long enough.",
        "    questions:",
    ])
    for n in range(1, question_count + 1):
        lines.extend([
            f"      - q_num: {n}",
            "        question_type: true_false_not_given",
            f"        prompt: Question {n}",
            '        answer: "TRUE"',
            "        skill_tag: detail",
        ])
    lines.append("---")
    return "\n".join(lines) + "\n"


@pytest.mark.parametrize("q_count,expected_minutes", [
    (40, 60),
    (13, 20),
    (7, 15),
    (3, 10),
])
def test_default_time_limit_uses_ceil5_and_min_10(q_count, expected_minutes):
    parsed = parse_reading_test(_make_l3_md(q_count))
    assert validate_reading_test(parsed) == []
    assert parsed.time_limit_minutes == expected_minutes
    assert parsed.as_preview()["time_limit_minutes"] == expected_minutes
    plan = build_reading_test_payloads(parsed)
    assert plan["test_row"]["time_limit_minutes"] == expected_minutes
    assert plan["test_row"]["total_questions"] == q_count


def test_explicit_time_limit_minutes_is_preserved():
    parsed = parse_reading_test(_make_l3_md(13, time_limit_minutes=25))
    assert validate_reading_test(parsed) == []
    assert parsed.time_limit_minutes == 25
    plan = build_reading_test_payloads(parsed)
    assert plan["test_row"]["time_limit_minutes"] == 25


def test_omitted_total_questions_counts_passage_questions_for_duration_and_db_row():
    parsed = parse_reading_test(_make_l3_md(7, include_total_questions=False))
    assert parsed.total_questions is None
    assert validate_reading_test(parsed) == []
    assert parsed.time_limit_minutes == 15
    assert parsed.as_preview()["time_limit_minutes"] == 15
    assert parsed.as_preview()["question_count"] == 7
    plan = build_reading_test_payloads(parsed)
    assert plan["test_row"]["time_limit_minutes"] == 15
    assert plan["test_row"]["total_questions"] == 7


def test_explicit_non_positive_time_limit_still_fails_validation():
    parsed = parse_reading_test(_make_l3_md(7, time_limit_minutes=0))
    errors = validate_reading_test(parsed)
    assert any(e["field"] == "time_limit_minutes" for e in errors)


def test_l3_dry_run_endpoint_returns_computed_duration():
    from main import app

    md = _make_l3_md(7, include_total_questions=False)
    mock_db = MagicMock()
    with patch("routers.admin_reading.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_reading.supabase_admin", mock_db):
        resp = TestClient(app).post(
            "/admin/reading/content/import?dry_run=true",
            files={"file": ("mini.md", md.encode("utf-8"), "text/markdown")},
            headers=_ADMIN_AUTH,
        )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["dry_run"] is True
    assert body["validation_errors"] == []
    assert body["parsed_data"]["time_limit_minutes"] == 15
    assert body["parsed_data"]["question_count"] == 7
    mock_db.table.return_value.insert.assert_not_called()


def _make_prose_bundle(question_count: int) -> tuple[str, str]:
    q_lines = "\n".join(f"**{i}** Statement {i}?" for i in range(1, question_count + 1))
    test_md = (
        f"# Mini Bundle {question_count}\n"
        "| Field | Value |\n"
        "| --- | --- |\n"
        f"| Test ID | MINI-PROSE-{question_count} |\n"
        "| Target band | 6.5 |\n\n"
        "## READING PASSAGE 1\n"
        "### Sample Passage\n"
        "Body paragraph text for the passage that is long enough.\n\n"
        f"### Questions 1-{question_count}\n"
        f"{q_lines}\n"
    )
    sol_lines = "\n".join(
        f"| {i} | True/False/Not Given | TRUE | 6.5 |"
        for i in range(1, question_count + 1)
    )
    return test_md, sol_lines


@pytest.mark.parametrize("q_count,expected_minutes", [(13, 20), (40, 60)])
def test_prose_bundle_computes_duration_from_question_count(q_count, expected_minutes):
    from services.reading_prose_import import build_parsed_reading_test_from_prose

    test_md, sol_md = _make_prose_bundle(q_count)
    parsed = build_parsed_reading_test_from_prose(test_md, sol_md, published=True)
    assert validate_reading_test(parsed) == []
    assert parsed.total_questions == q_count
    assert parsed.time_limit_minutes == expected_minutes
    assert parsed.as_preview()["time_limit_minutes"] == expected_minutes
    plan = build_reading_test_payloads(parsed)
    assert plan["test_row"]["time_limit_minutes"] == expected_minutes


def test_import_bundle_dry_run_and_commit_write_computed_duration_for_13_questions():
    from main import app

    test_md, sol_md = _make_prose_bundle(13)
    files = {
        "test_file": ("test.md", test_md.encode("utf-8"), "text/markdown"),
        "solution_file": ("sol.md", sol_md.encode("utf-8"), "text/markdown"),
    }
    mock_db = MagicMock()
    with patch("routers.admin_reading.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_reading.supabase_admin", mock_db):
        dry = TestClient(app).post(
            "/admin/reading/content/import-bundle?dry_run=true&mini=true",
            files=files,
            headers=_ADMIN_AUTH,
        )
    assert dry.status_code == 200, dry.text
    dry_body = dry.json()
    assert dry_body["validation_errors"] == []
    assert dry_body["parsed_data"]["time_limit_minutes"] == 20
    mock_db.table.return_value.insert.assert_not_called()

    inserted_rows: list[dict] = []

    class _Table:
        def __init__(self, name: str):
            self._name = name
            self._op = None
            self._payload = None

        def select(self, *_a, **_k):
            self._op = "select"
            return self

        def eq(self, *_a, **_k):
            return self

        def in_(self, *_a, **_k):
            return self

        def neq(self, *_a, **_k):
            return self

        def limit(self, *_a, **_k):
            return self

        def insert(self, payload):
            self._op = "insert"
            self._payload = payload
            return self

        def update(self, payload):
            self._op = "update"
            self._payload = payload
            return self

        def delete(self):
            self._op = "delete"
            return self

        def execute(self):
            if self._op == "insert":
                if isinstance(self._payload, dict):
                    inserted_rows.append({"table": self._name, "row": dict(self._payload)})
                    return MagicMock(data=[{"id": f"{self._name}-uuid-1"}])
                return MagicMock(data=[])
            return MagicMock(data=[])

    commit_db = MagicMock()
    commit_db.table.side_effect = _Table
    with patch("routers.admin_reading.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_reading.supabase_admin", commit_db):
        commit = TestClient(app).post(
            "/admin/reading/content/import-bundle?dry_run=false&mini=true",
            files=files,
            headers=_ADMIN_AUTH,
        )
    assert commit.status_code == 200, commit.text
    commit_body = commit.json()
    assert commit_body["validation_errors"] == []
    assert commit_body["action"] == "created"
    test_inserts = [entry["row"] for entry in inserted_rows if entry["table"] == "reading_tests"]
    assert len(test_inserts) == 1
    assert test_inserts[0]["time_limit_minutes"] == 20
    assert test_inserts[0]["total_questions"] == 13


class _InMemoryQuery:
    def select(self, cols="*", **_k):
        self.op = "select"
        raw = str(cols or "*").strip()
        self.select_cols = (
            [c.strip() for c in raw.split(",") if c.strip()]
            if raw and raw != "*"
            else None
        )
        return self

    def __init__(self, db: "_InMemoryReadingDB", table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.filters: list[tuple[str, str, object]] = []
        self.payload = None
        self.select_cols: list[str] | None = None
        self.order_col: str | None = None
        self.order_desc = False
        self.range_bounds: tuple[int, int] | None = None
        self.limit_val: int | None = None

    def eq(self, col: str, val):
        self.filters.append(("eq", col, val))
        return self

    def neq(self, col: str, val):
        self.filters.append(("neq", col, val))
        return self

    def in_(self, col: str, vals):
        self.filters.append(("in", col, list(vals)))
        return self

    def gt(self, col: str, val):
        self.filters.append(("gt", col, val))
        return self

    def like(self, col: str, pattern: str):
        self.filters.append(("like", col, pattern))
        return self

    def is_(self, col: str, val):
        self.filters.append(("eq", col, None if val == "null" else val))
        return self

    def limit(self, n):
        self.limit_val = n
        return self

    def order(self, col: str, desc: bool = False, **_k):
        self.order_col = col
        self.order_desc = desc
        return self

    def range(self, start: int, end: int):
        self.range_bounds = (start, end)
        return self

    def insert(self, payload):
        self.op = "insert"
        self.payload = payload
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = payload
        return self

    def delete(self):
        self.op = "delete"
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self.filters:
            cur = row.get(col)
            if op == "eq" and cur != val:
                return False
            if op == "neq" and cur == val:
                return False
            if op == "in" and cur not in val:
                return False
            if op == "gt" and (cur is None or str(cur) <= str(val)):
                return False
            if op == "like":
                prefix = str(val).rstrip("%")
                if not str(cur or "").startswith(prefix):
                    return False
        return True

    def execute(self):
        rows = self.db.rows.setdefault(self.table, [])
        if self.op == "select":
            matched = [r for r in rows if self._matches(r)]
            if self.order_col:
                matched.sort(key=lambda r: str(r.get(self.order_col) or ""), reverse=self.order_desc)
            if self.range_bounds is not None:
                start, end = self.range_bounds
                matched = matched[start:end + 1]
            if self.limit_val is not None:
                matched = matched[:self.limit_val]
            if self.select_cols is not None:
                projected = [{c: r[c] for c in self.select_cols if c in r} for r in matched]
            else:
                projected = [dict(r) for r in matched]
            return SimpleNamespace(data=projected, count=None)
        if self.op == "insert":
            items = self.payload if isinstance(self.payload, list) else [self.payload]
            inserted = []
            for item in items:
                row = dict(item)
                row.setdefault("id", self.db.next_id(self.table))
                rows.append(row)
                inserted.append(dict(row))
            return SimpleNamespace(data=inserted, count=None)
        if self.op == "update":
            updated = []
            for r in rows:
                if self._matches(r):
                    r.update(self.payload)
                    updated.append(dict(r))
            return SimpleNamespace(data=updated, count=None)
        if self.op == "delete":
            self.db.rows[self.table] = [r for r in rows if not self._matches(r)]
            return SimpleNamespace(data=[], count=None)
        return SimpleNamespace(data=[], count=None)


class _InMemoryReadingDB:
    def __init__(self, rows: dict[str, list[dict]] | None = None):
        self.rows = rows or {}
        self._seq = 0

    def next_id(self, table: str) -> str:
        self._seq += 1
        return f"{table}-{self._seq}"

    def table(self, name: str):
        return _InMemoryQuery(self, name)

    def rpc(self, name: str, params: dict | None = None):
        params = params or {}
        if name == "fn_guard_owned_mock_attempt":
            return SimpleNamespace(execute=lambda: SimpleNamespace(data={"allowed": True}))
        if name == "fn_resolve_mock_paper_access":
            return SimpleNamespace(execute=lambda: SimpleNamespace(data={
                "allowed": True,
                "attempt_purpose": "practice",
            }))
        if name == "fn_replace_content_version":
            def _run_replace():
                old_id = params.get("p_old_entity_id")
                new_id = params.get("p_new_entity_id")
                tests = self.rows.setdefault("reading_tests", [])
                old_row = next((r for r in tests if r.get("id") == old_id), None)
                new_row = next((r for r in tests if r.get("id") == new_id), None)
                if not old_row or not new_row:
                    raise RuntimeError("content_version_entity_not_found")
                if old_row.get("status") != "published":
                    raise RuntimeError("content_version_conflict: old_not_published")
                active = [
                    a for a in self.rows.get("reading_test_attempts", [])
                    if a.get("test_id") == old_id and a.get("status") == "in_progress"
                ]
                if active:
                    raise RuntimeError("content_version_blocked")
                cv = self.rows.setdefault("content_versions", [])
                old_cv = next((c for c in cv if c.get("entity_id") == old_id), None)
                old_ver = int(old_cv["version_no"]) if old_cv else 1
                family_id = old_cv["family_id"] if old_cv else old_id
                base_code = old_row["test_id"]
                old_code = f"{base_code}-v{old_ver}"
                old_row["test_id"] = old_code
                new_row["test_id"] = base_code
                new_row["status"] = "published"
                passages = self.rows.setdefault("reading_passages", [])
                old_order_to_slug = {
                    p.get("passage_order"): p.get("slug")
                    for p in passages if p.get("test_id") == old_id
                }
                for p in passages:
                    if p.get("test_id") == old_id and p.get("slug"):
                        p["slug"] = f"{p['slug']}-V{old_ver}"
                    elif p.get("test_id") == new_id:
                        orig = old_order_to_slug.get(p.get("passage_order"))
                        if orig:
                            p["slug"] = orig
                if old_cv:
                    old_cv["role"] = "old"
                    old_cv["replaced_by"] = new_id
                else:
                    cv.append({
                        "id": self.next_id("content_versions"),
                        "kind": params.get("p_kind"),
                        "entity_id": old_id,
                        "family_id": family_id,
                        "version_no": old_ver,
                        "role": "old",
                        "replaced_by": new_id,
                    })
                cv.append({
                    "id": self.next_id("content_versions"),
                    "kind": params.get("p_kind"),
                    "entity_id": new_id,
                    "family_id": family_id,
                    "version_no": old_ver + 1,
                    "role": "current",
                })
                return SimpleNamespace(data={
                    "old_code": old_code,
                    "new_version_no": old_ver + 1,
                    "family_id": family_id,
                })
            return SimpleNamespace(execute=_run_replace)
        return SimpleNamespace(execute=lambda: SimpleNamespace(data=[]))


def test_reimport_omitted_duration_preserves_existing_limit_across_submit_and_review():
    from main import app

    now = datetime.now(timezone.utc)
    learner = {"id": "00000000-0000-0000-0000-000000001234", "email": "learner@x"}
    db = _InMemoryReadingDB(rows={
        "reading_tests": [{
            "id": "rt-exist-uuid",
            "test_id": "AVR-DUR-13",
            "title": "Existing 13Q Mini",
            "module": "academic",
            "time_limit_minutes": 60,
            "passage_count": 1,
            "total_questions": 13,
            "status": "published",
        }],
        "reading_passages": [{
            "id": "rp-exist-uuid",
            "test_id": "rt-exist-uuid",
            "library": "l3_test",
            "slug": "dur-p1-13",
            "title": "Passage One",
            "body_markdown": "Original body",
            "passage_order": 1,
        }],
        "reading_questions": [
            {
                "id": f"rq-old-{n}",
                "passage_id": "rp-exist-uuid",
                "q_num": n,
                "question_type": "true_false_not_given",
                "prompt": f"Question {n}",
                "answer": {"answer": "TRUE"},
                "payload": {},
                "skill_tag": "detail",
            }
            for n in range(1, 14)
        ],
        "reading_test_attempts": [
            {
                "id": "11111111-1111-1111-1111-111111111111",
                "user_id": learner["id"],
                "test_id": "rt-exist-uuid",
                "status": "in_progress",
                "started_at": (now - timedelta(minutes=35)).isoformat(),
                "resume_expires_at": (now + timedelta(hours=2)).isoformat(),
                "answers": [],
            },
            {
                "id": "22222222-2222-2222-2222-222222222222",
                "user_id": learner["id"],
                "test_id": "rt-exist-uuid",
                "status": "submitted",
                "started_at": (now - timedelta(days=2)).isoformat(),
                "submitted_at": (now - timedelta(days=2) + timedelta(minutes=12)).isoformat(),
                "time_spent_seconds": 720,
                "score": 13,
                "grading_details": [
                    {"q_num": n, "correct": True, "user_answer": "TRUE", "passage_order": 1}
                    for n in range(1, 14)
                ],
                "skill_breakdown": {"detail": {"correct": 13, "total": 13}},
            },
        ],
    })

    client = TestClient(app)
    with patch("routers.admin_reading.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_reading.supabase_admin", db), \
         patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=learner)), \
         patch("routers.reading_student.supabase_admin", db):
        # 1) New 7-question test without explicit duration receives calculated default (15m).
        new_resp = client.post(
            "/admin/reading/content/import?dry_run=false",
            files={"file": ("new7.md", _make_l3_md(7).encode("utf-8"), "text/markdown")},
            headers=_ADMIN_AUTH,
        )
        assert new_resp.status_code == 200, new_resp.text
        new_body = new_resp.json()
        assert new_body["action"] == "created"
        assert new_body["parsed_data"]["time_limit_minutes"] == 15
        new_row = next(r for r in db.rows["reading_tests"] if r["test_id"] == "AVR-DUR-7")
        assert new_row["time_limit_minutes"] == 15

        # 2) Dry-run re-import of existing 13-question test with omitted duration previews preserved 60m.
        dry_reimport = client.post(
            "/admin/reading/content/import?dry_run=true",
            files={"file": ("exist13-dry.md", _make_l3_md(13).encode("utf-8"), "text/markdown")},
            headers=_ADMIN_AUTH,
        )
        assert dry_reimport.status_code == 200, dry_reimport.text
        assert dry_reimport.json()["dry_run"] is True
        assert dry_reimport.json()["parsed_data"]["time_limit_minutes"] == 60

        # 3) D-208 (RD-REIMPORT-GAP-1): active standalone in_progress attempt blocks commit re-import (409).
        blocked_reimport = client.post(
            "/admin/reading/content/import?dry_run=false",
            files={"file": ("exist13.md", _make_l3_md(13).encode("utf-8"), "text/markdown")},
            headers=_ADMIN_AUTH,
        )
        assert blocked_reimport.status_code == 409, blocked_reimport.text

        # Submit the active 35m attempt under the original 60m limit before re-importing.
        submit_active = client.post(
            "/api/reading/test/attempts/11111111-1111-1111-1111-111111111111/submit",
            headers={"Authorization": "Bearer fake.learner.jwt"},
            json={"answers": [{"q_num": n, "user_answer": "TRUE"} for n in range(1, 14)]},
        )
        assert submit_active.status_code == 200, submit_active.text
        assert submit_active.json()["score"] == 13

        # Re-importing existing 13-question test with omitted duration now succeeds and preserves 60m.
        reimport_resp = client.post(
            "/admin/reading/content/import?dry_run=false",
            files={"file": ("exist13.md", _make_l3_md(13).encode("utf-8"), "text/markdown")},
            headers=_ADMIN_AUTH,
        )
        assert reimport_resp.status_code == 200, reimport_resp.text
        reimport_body = reimport_resp.json()
        assert reimport_body["action"] == "replaced"
        assert reimport_body["parsed_data"]["time_limit_minutes"] == 60
        new_exist_row = next(r for r in db.rows["reading_tests"] if r["id"] == reimport_body["committed_id"])
        assert new_exist_row["time_limit_minutes"] == 60
        assert next(r for r in db.rows["reading_tests"] if r["id"] == "rt-exist-uuid")["time_limit_minutes"] == 60

        # 4) Post-reimport attempt at 35m elapsed still submits under preserved 60m limit.
        db.rows["reading_test_attempts"].append({
            "id": "33333333-3333-3333-3333-333333333333",
            "user_id": learner["id"],
            "test_id": "rt-exist-uuid",
            "status": "in_progress",
            "started_at": (now - timedelta(minutes=35)).isoformat(),
            "resume_expires_at": (now + timedelta(hours=2)).isoformat(),
            "answers": [],
        })
        submit_resp = client.post(
            "/api/reading/test/attempts/33333333-3333-3333-3333-333333333333/submit",
            headers={"Authorization": "Bearer fake.learner.jwt"},
            json={"answers": [{"q_num": n, "user_answer": "TRUE"} for n in range(1, 14)]},
        )
        assert submit_resp.status_code == 200, submit_resp.text
        assert submit_resp.json()["score"] == 13

        # 5) Review of historical, pre-reimport, and post-reimport attempts retains 60m.
        for att_id in (
            "22222222-2222-2222-2222-222222222222",
            "11111111-1111-1111-1111-111111111111",
            "33333333-3333-3333-3333-333333333333",
        ):
            rev = client.get(
                f"/api/reading/test/attempts/{att_id}/review",
                headers={"Authorization": "Bearer fake.learner.jwt"},
            )
            assert rev.status_code == 200, rev.text
            assert rev.json()["time_limit_minutes"] == 60

        # 6) Explicit time_limit_minutes on re-import previews and updates DB row.
        dry_explicit = client.post(
            "/admin/reading/content/import?dry_run=true",
            files={"file": ("exist13-explicit-dry.md", _make_l3_md(13, time_limit_minutes=25).encode("utf-8"), "text/markdown")},
            headers=_ADMIN_AUTH,
        )
        assert dry_explicit.status_code == 200, dry_explicit.text
        assert dry_explicit.json()["parsed_data"]["time_limit_minutes"] == 25

        explicit_resp = client.post(
            "/admin/reading/content/import?dry_run=false",
            files={"file": ("exist13-explicit.md", _make_l3_md(13, time_limit_minutes=25).encode("utf-8"), "text/markdown")},
            headers=_ADMIN_AUTH,
        )
        assert explicit_resp.status_code == 200, explicit_resp.text
        explicit_body = explicit_resp.json()
        assert explicit_body["action"] == "replaced"
        assert explicit_body["parsed_data"]["time_limit_minutes"] == 25
        explicit_row = next(r for r in db.rows["reading_tests"] if r["id"] == explicit_body["committed_id"])
        assert explicit_row["time_limit_minutes"] == 25


def test_import_bundle_reimport_preserves_existing_time_limit_minutes():
    from main import app

    test_md, sol_md = _make_prose_bundle(13)
    db = _InMemoryReadingDB(rows={
        "reading_tests": [{
            "id": "rt-prose-uuid",
            "test_id": "MINI-PROSE-13",
            "title": "Existing Prose Mini",
            "module": "academic",
            "time_limit_minutes": 45,
            "passage_count": 1,
            "total_questions": 13,
            "status": "published",
        }],
    })
    with patch("routers.admin_reading.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_reading.supabase_admin", db):
        dry = TestClient(app).post(
            "/admin/reading/content/import-bundle?dry_run=true&mini=true",
            files={
                "test_file": ("test.md", test_md.encode("utf-8"), "text/markdown"),
                "solution_file": ("sol.md", sol_md.encode("utf-8"), "text/markdown"),
            },
            headers=_ADMIN_AUTH,
        )
        assert dry.status_code == 200, dry.text
        assert dry.json()["dry_run"] is True
        assert dry.json()["parsed_data"]["time_limit_minutes"] == 45

        resp = TestClient(app).post(
            "/admin/reading/content/import-bundle?dry_run=false&mini=true",
            files={
                "test_file": ("test.md", test_md.encode("utf-8"), "text/markdown"),
                "solution_file": ("sol.md", sol_md.encode("utf-8"), "text/markdown"),
            },
            headers=_ADMIN_AUTH,
        )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["action"] == "replaced"
    assert body["parsed_data"]["time_limit_minutes"] == 45
    new_row = next(r for r in db.rows["reading_tests"] if r["id"] == body["committed_id"])
    assert new_row["time_limit_minutes"] == 45
    assert new_row["test_type"] == "mini"
    assert next(r for r in db.rows["reading_tests"] if r["id"] == "rt-prose-uuid")["time_limit_minutes"] == 45
