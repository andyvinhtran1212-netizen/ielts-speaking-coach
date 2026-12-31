"""TEACHERKIT-0111: viewer and admin API of the teacher resource library.

The service client is an in-memory fake (tables + bucket). Files are invented
bytes, not teaching content.
"""

from __future__ import annotations

import copy
import gc
import io
import json
import types
import uuid
import zipfile
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import Depends, FastAPI, HTTPException
from fastapi.testclient import TestClient
from postgrest.exceptions import APIError

from routers import admin_teacher_resources, teacher_resources
from services import storage_limits, teacher_resources as kits

TEACHER, ADMIN = str(uuid.uuid4()), str(uuid.uuid4())
KIT = str(uuid.uuid4())
KEYS = {"teacher_resource_access": ("user_id", "source")}
PDF = b"%PDF-1.4 fake"


class _Query:
    def __init__(self, db, table):
        self.db, self.table, self.filters = db, table, []
        self.op, self.payload, self.window, self.sort, self.columns = "select", None, None, [], ""

    def select(self, columns="*"):
        self.columns = columns
        return self

    def _write(self, op, payload):
        self.op, self.payload = op, payload
        return self

    def insert(self, payload):
        return self._write("insert", payload)

    def update(self, payload):
        return self._write("update", payload)

    def upsert(self, payload, on_conflict):
        assert on_conflict == ",".join(KEYS[self.table])
        return self._write("upsert", payload)

    def _where(self, test):
        self.filters.append(test)
        return self

    def eq(self, col, val):
        return self._where(lambda r: r.get(col) == val)

    def lt(self, col, val):
        return self._where(lambda r: r[col] < val)

    def is_(self, col, val):
        assert val == "null"
        return self._where(lambda r: r.get(col) is None)

    def ilike(self, col, val):
        return self._where(lambda r: r[col].lower() == val.replace("\\", "").lower())

    def order(self, col, desc=False):
        self.sort.append((col, desc))
        return self

    def limit(self, n):
        self.window = (0, n - 1)
        return self

    def range(self, start, end):
        self.window = (start, end)
        return self

    def _embed(self, row):
        row = copy.deepcopy(row)
        tables = self.db.tables
        if "teacher_resource_files(" in self.columns:
            row["teacher_resource_files"] = [f for f in tables["teacher_resource_files"] if f["resource_id"] == row["id"]]
        if "users!teacher_resource_access_user_id_fkey(" in self.columns or "users(" in self.columns:
            row["users"] = next((u for u in tables["users"] if u["id"] == row["user_id"]), None)
        if "teacher_resources(" in self.columns:
            row["teacher_resources"] = next((k for k in tables["teacher_resources"] if k["id"] == row["resource_id"]), None)
        return row

    def execute(self):
        self.db.calls.append((self.table, self.op))
        if (self.table, self.op) in self.db.fail:
            raise RuntimeError("db down")
        rows = self.db.tables[self.table]
        stamp = datetime.now(timezone.utc).isoformat()
        if self.op == "upsert":
            keys = KEYS[self.table]
            rows[:] = [r for r in rows if any(r[k] != self.payload[k] for k in keys)]
        if self.op in ("insert", "upsert"):
            defaults = {"id": len(rows) + 1, "opened_at": stamp}
            if self.table == "teacher_resources":
                defaults = _package(str(uuid.uuid4()), published=False, blank=True)
            rows.append({**defaults, **copy.deepcopy(self.payload)})
            return type("Res", (), {"data": [rows[-1]]})
        hit = [r for r in rows if all(f(r) for f in self.filters)]
        if self.op == "update":
            for r in hit:
                r.update(self.payload)
        for col, desc in reversed(self.sort):
            hit.sort(key=lambda r: str(r[col]).zfill(12) if col == "id" else r[col] or "", reverse=desc)
        if self.window:
            hit = hit[self.window[0]:self.window[1] + 1]
        return type("Res", (), {"data": [self._embed(r) for r in hit]})


class _Bucket:
    def __init__(self, db):
        self.db = db

    def upload(self, path, data, options):
        if "upload" in self.db.fail:
            raise RuntimeError("storage down")
        assert path not in self.db.objects and options["x-upsert"] == "false" and options["cache-control"] == "0"
        self.db.objects[path] = data

    def remove(self, paths):
        if "remove" in self.db.fail:
            raise RuntimeError("storage down")
        for path in paths:
            self.db.objects.pop(path)

    def create_signed_url(self, path, ttl, options):
        assert path in self.db.objects
        self.db.signed.append((path, ttl, options))
        return {"signedURL": f"https://storage.invalid/{len(self.db.signed)}?token=fake"}


class _DB:
    def __init__(self):
        self.tables = {name: [] for name in (
            "teacher_resources", "teacher_resource_files", "teacher_resource_access", "teacher_resource_opens",
            "governance_audit")}
        self.tables["users"] = [
            {"id": TEACHER, "email": "Teacher@example.test", "display_name": "Cô Giả", "role": "instructor"},
            {"id": ADMIN, "email": "admin@example.test", "display_name": "Admin", "role": "admin"},
        ]
        self.fail, self.calls, self.objects, self.signed = set(), [], {}, []
        self.storage = self

    def table(self, name):
        return _Query(self, name)

    def rpc(self, name, params):
        """replace_teacher_resource_file; the real one runs in test_teacher_resources_schema."""
        assert name == "replace_teacher_resource_file"
        return type("Call", (), {"execute": lambda _self: self._replace(params)})()

    def _replace(self, p):
        if "refused" in self.fail:
            raise APIError({"message": "boom", "code": "23514"})
        if "lost before" in self.fail:
            raise RuntimeError("connection lost")
        files = self.tables["teacher_resource_files"]
        old = next((f for f in files if (f["resource_id"], f["kind"]) == (p["p_resource_id"], p["p_kind"])), None)
        if old:
            files.remove(old)
        files.append({**{k[2:]: v for k, v in p.items()}, "uploaded_at": datetime.now(timezone.utc).isoformat()})
        if "lost after" in self.fail:
            raise RuntimeError("connection lost")
        return type("Res", (), {"data": old and old["object_path"]})

    def from_(self, bucket):
        assert bucket == "teacher-resources"
        return _Bucket(self)


def _package(id_=KIT, *, published=True, blank=False):
    filled = {"skill": "speaking", "target_band": 5.5, "minutes": 90, "summary": "Mô tả giả", "source_kind": "self_written"}
    return {
        "id": id_, "title": "Gói giả", **({k: None for k in filled} if blank else filled),
        "teaching_idea": None, "source_note": None, "internal_note": "chỉ admin thấy", "published": published,
        "published_at": "2026-12-31T00:00:00+00:00" if published else None,
        "created_at": "2026-12-31T00:00:00+00:00", "updated_at": "2026-12-31T00:00:00+00:00",
    }


def _add_files(db, kinds=tuple(kits.KINDS)):
    for kind in kinds:
        path = f"{KIT}/{kind}/old"
        db.objects[path] = b"old"
        db.tables["teacher_resource_files"].append({
            "resource_id": KIT, "kind": kind, "object_path": path, "filename": f"Bài {kind}{kits.KINDS[kind][1]}",
            "size_bytes": 3, "sha256": "0" * 64, "uploaded_at": "2026-12-31T00:00:00+00:00"})


def _grant(db, source="manual", expires=None, revoked=None):
    db.tables["teacher_resource_access"].append({
        "user_id": TEACHER, "source": source, "granted_at": "2026-12-31T00:00:00+00:00",
        "expires_at": expires.isoformat() if expires else None, "revoked_at": revoked})


@pytest.fixture
def db(monkeypatch):
    fake = _DB()
    for module in (kits, teacher_resources, admin_teacher_resources):
        monkeypatch.setattr(module, "supabase_admin", fake)
    monkeypatch.setattr(kits.settings, "TEACHER_RESOURCES_ENABLED", True)
    fake.tables["teacher_resources"].append(_package())
    _add_files(fake)
    return fake


@pytest.fixture
def client(db, monkeypatch):
    async def user(authorization):
        if not authorization:
            raise HTTPException(401, "no token")
        return {"id": {"Bearer teacher": TEACHER, "Bearer admin": ADMIN}[authorization]}

    async def admin(authorization):
        found = await user(authorization)
        if found["id"] != ADMIN:
            raise HTTPException(403, "admin only")
        return found

    monkeypatch.setattr(teacher_resources, "get_supabase_user", user)
    monkeypatch.setattr(admin_teacher_resources, "require_admin", admin)
    monkeypatch.setattr(teacher_resources.staff_guard, "holds_admin_privilege",
                        lambda found, _authorization, *, db: found["id"] == ADMIN)
    app = FastAPI()
    app.include_router(teacher_resources.router)
    app.include_router(admin_teacher_resources.router)
    return TestClient(app, headers={"Authorization": "Bearer teacher"}, raise_server_exceptions=False)


AS_ADMIN = {"Authorization": "Bearer admin"}
OPEN = f"/api/teacher-resources/{KIT}/files/slides_pdf/open"
VIEWER_CALLS = [("GET", "/api/teacher-resources", None), ("POST", OPEN, {"mode": "view"})]


def pptx(*extra):
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        archive.writestr("[Content_Types].xml", b"<Types/>")
        for name in ("ppt/presentation.xml", *extra):
            archive.writestr(name, b"x")
    return out.getvalue()


def put(client, kind, data, name="tệp.pdf"):
    return client.post(f"/admin/teacher-resources/{KIT}/files/{kind}", files={"file": (name, data)}, headers=AS_ADMIN)


# ── Flag and access ──────────────────────────────────────────────────────────


def test_flag_off_hides_every_route_and_reads_nothing(client, db, monkeypatch):
    monkeypatch.setattr(kits.settings, "TEACHER_RESOURCES_ENABLED", False)
    for router in (teacher_resources.router, admin_teacher_resources.router):
        for route in router.routes:
            path = route.path.format(resource_id=KIT, kind="slides_pdf")
            for method in route.methods:
                assert client.request(method, path, json={}, headers=AS_ADMIN).status_code == 404, (method, path)
    assert db.calls == []


@pytest.mark.parametrize("method,path,body", VIEWER_CALLS)
@pytest.mark.parametrize("state", ["none", "expired", "revoked"])
def test_without_an_open_grant_there_is_no_view_even_for_an_instructor(client, db, method, path, body, state):
    if state != "none":
        _grant(db, expires=kits.now() - timedelta(seconds=1) if state == "expired" else None,
               revoked="2026-12-31T00:00:00+00:00" if state == "revoked" else None)
    assert client.request(method, path, json=body).status_code == 403
    assert db.signed == [] and db.tables["teacher_resource_opens"] == []


@pytest.mark.parametrize("method,path,body", VIEWER_CALLS)
def test_an_unreadable_grant_fails_closed(client, db, method, path, body):
    db.fail.add(("teacher_resource_access", "select"))
    assert client.request(method, path, json=body).status_code == 503
    assert db.signed == []


def test_a_revoked_manual_grant_does_not_close_the_rental_one(client, db):
    _grant(db, revoked="2026-12-31T00:00:00+00:00")
    _grant(db, "rental", expires=kits.now() + timedelta(days=1))
    assert client.get("/api/teacher-resources").status_code == 200


def test_viewer_sees_published_packages_without_internal_fields(client, db):
    _grant(db)
    db.tables["teacher_resources"].append(_package(str(uuid.uuid4()), published=False))
    body = client.get("/api/teacher-resources").json()
    assert [i["id"] for i in body["items"]] == [KIT]
    assert [f["kind"] for f in body["items"][0]["files"]] == list(kits.KINDS)
    text = json.dumps(body, ensure_ascii=False)
    assert "chỉ admin thấy" not in text and "object_path" not in text and "/old" not in text


@pytest.mark.parametrize("method,path,body", VIEWER_CALLS)
def test_a_suspended_account_cannot_use_its_grant(client, db, method, path, body):
    _grant(db)
    db.tables["users"][0]["suspended_at"] = "2026-12-31T00:00:00+00:00"
    assert client.request(method, path, json=body).status_code == 403
    db.tables["users"][0]["suspended_at"] = None
    db.fail.add(("users", "select"))
    assert client.request(method, path, json=body).status_code == 503
    assert db.signed == [] and db.tables["teacher_resource_opens"] == []


@pytest.mark.parametrize("method,path,body", VIEWER_CALLS)
@pytest.mark.parametrize("deleting", [False, True])
def test_the_real_gate_lets_an_inactive_teacher_in_unless_a_deletion_is_open(
        client, db, monkeypatch, live_activation_gate, method, path, body, deleting):
    """Mounted as in main.py: behind require_active_learner (FR-002)."""
    from routers import auth
    from services import account_deletion_gate, activation_gate

    async def user(_authorization):
        return {"id": TEACHER}

    async def open_request(_user_id):
        return deleting

    async def not_active(*_args):
        return False

    monkeypatch.setattr(auth, "get_supabase_user", user)
    monkeypatch.setattr(account_deletion_gate, "alookup_open_request", open_request)
    monkeypatch.setattr(activation_gate, "alookup_is_active", not_active)
    _grant(db)
    app = FastAPI()
    app.include_router(teacher_resources.router, dependencies=[Depends(activation_gate.require_active_learner)])

    @app.get("/api/other", dependencies=[Depends(activation_gate.require_active_learner)])
    async def other():
        return {}

    gated = TestClient(app, headers={"Authorization": "Bearer teacher"})
    assert gated.request(method, path, json=body).status_code == (403 if deleting else 200)
    assert gated.get("/api/other").status_code == 403


def test_admin_opens_without_a_grant(client):
    assert client.post(OPEN, json={"mode": "view"}, headers=AS_ADMIN).status_code == 200


# ── Opening files ────────────────────────────────────────────────────────────


def test_download_is_logged_once_and_returns_a_60_second_url(client, db):
    _grant(db)
    response = client.post(f"/api/teacher-resources/{KIT}/files/slides_pptx/open", json={"mode": "download"})
    assert response.status_code == 200 and response.json()["expires_in"] == 60
    assert db.signed == [(f"{KIT}/slides_pptx/old", 60, {"download": "Bài slides_pptx.pptx"})]
    [row] = db.tables["teacher_resource_opens"]
    assert (row["user_id"], row["resource_id"], row["kind"], row["mode"], row["sha256"]) == (
        TEACHER, KIT, "slides_pptx", "download", "0" * 64)


def test_a_failed_signature_leaves_no_log_row(client, db, monkeypatch):
    _grant(db)
    monkeypatch.setattr(_Bucket, "create_signed_url", lambda *_args: {})
    assert client.post(OPEN, json={"mode": "view"}).status_code == 503
    assert db.tables["teacher_resource_opens"] == []


def test_no_url_when_the_log_cannot_be_written(client, db):
    _grant(db)
    db.fail.add(("teacher_resource_opens", "insert"))
    response = client.post(OPEN, json={"mode": "view"})
    assert response.status_code == 503 and "storage.invalid" not in response.text


def test_powerpoint_cannot_be_viewed_and_unpublished_files_do_not_open(client, db):
    _grant(db)
    assert client.post(f"/api/teacher-resources/{KIT}/files/slides_pptx/open", json={"mode": "view"}).status_code == 422
    db.tables["teacher_resources"][0]["published"] = False
    assert client.post(OPEN, json={"mode": "view"}).status_code == 404
    assert db.signed == [] and db.tables["teacher_resource_opens"] == []


# ── Uploading ────────────────────────────────────────────────────────────────


@pytest.mark.parametrize("kind,data,reason", [
    ("slides_pdf", b"", "rỗng"),
    ("slides_pdf", pptx(), "không phải PDF"),
    ("slides_pptx", PDF, "không phải PowerPoint"),
    ("slides_pptx", pptx()[:60], "không phải PowerPoint"),
    ("slides_pptx", pptx("ppt/vbaProject.bin"), "macro"),
    ("slides_pptx", pptx(*(f"x{i}" for i in range(kits.MAX_PPTX_ENTRIES))), "quá nhiều"),
])
def test_bytes_decide_the_file_type_and_a_refusal_changes_nothing(client, db, kind, data, reason):
    before = copy.deepcopy(db.objects)
    response = put(client, kind, data, "slide.pptx")
    assert response.status_code == 422 and reason in response.json()["detail"]
    assert db.objects == before and db.tables["governance_audit"] == []


def test_a_zip_that_is_not_powerpoint_is_refused(client):
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        archive.writestr("word/document.xml", b"x")
    assert put(client, "slides_pptx", out.getvalue(), "a.pptx").status_code == 422


def test_pdf_and_powerpoint_have_their_own_size_caps(client, db, monkeypatch):
    monkeypatch.setitem(storage_limits.TYPE_LIMITS, kits.BUCKET, {kits.PDF_MIME: len(PDF)})
    assert put(client, "slides_pdf", PDF).status_code == 200
    assert put(client, "slides_pdf", PDF + b"x").status_code == 413
    assert put(client, "slides_pptx", pptx(), "a.pptx").status_code == 200


def test_replacing_a_file_switches_then_removes_the_old_object(client, db):
    response = put(client, "slides_pdf", PDF, "C:\\Bài\\Slide buổi 1.PDF")
    assert response.status_code == 200 and response.json()["audit_logged"] is True
    [row] = [f for f in db.tables["teacher_resource_files"] if f["kind"] == "slides_pdf"]
    assert row["uploaded_by"] == ADMIN
    assert row["filename"] == "Slide buổi 1.pdf" and db.objects[row["object_path"]] == PDF
    assert f"{KIT}/slides_pdf/old" not in db.objects


@pytest.mark.parametrize("failure", ["upload", "refused"])
def test_a_failed_replace_keeps_the_old_file_open(client, db, failure):
    _grant(db)
    db.fail.add(failure)
    assert put(client, "slides_pdf", PDF).status_code == 500
    assert len(db.objects) == 4  # the new object is not left behind
    assert client.post(OPEN, json={"mode": "view"}).status_code == 200
    assert db.signed[-1][0] == f"{KIT}/slides_pdf/old"


def test_a_failed_cleanup_does_not_fail_the_replace(client, db):
    db.fail.add("remove")
    assert put(client, "slides_pdf", PDF).status_code == 200


def test_a_lost_reply_keeps_whichever_object_is_in_use(client, db):
    _grant(db)
    db.fail.add("lost before")  # the outcome is unknown: nothing is deleted
    assert put(client, "slides_pdf", PDF).status_code == 500
    assert client.post(OPEN, json={"mode": "view"}).status_code == 200 and len(db.objects) == 5
    db.fail = {"lost after"}  # the row already points at the new object: the replace stands
    assert put(client, "slides_pdf", PDF).status_code == 200
    [row] = [f for f in db.tables["teacher_resource_files"] if f["kind"] == "slides_pdf"]
    assert db.objects[row["object_path"]] == PDF


def test_only_the_object_this_replace_returned_is_deleted(client, db):
    """Another admin's upload that is not switched in yet must survive."""
    pending = f"{KIT}/slides_pdf/pending"
    db.objects[pending] = b"pending"
    assert put(client, "slides_pdf", PDF).status_code == 200
    assert pending in db.objects and f"{KIT}/slides_pdf/old" not in db.objects


# ── Package template ─────────────────────────────────────────────────────────


def test_a_new_package_lists_what_is_missing_then_publishes(client, db):
    created = client.post("/admin/teacher-resources", json={"title": " Gói mới "}, headers=AS_ADMIN).json()["item"]
    assert db.tables["teacher_resources"][-1]["created_by"] == ADMIN
    assert created["title"] == "Gói mới" and created["published"] is False
    assert {m["code"] for m in created["missing"]} == {
        "skill", "target_band", "minutes", "summary", "source_kind", *kits.KINDS}


def test_publishing_without_the_teacher_sheet_is_refused_by_name(client, db):
    db.tables["teacher_resources"][0]["published"] = False
    db.tables["teacher_resource_files"] = [f for f in db.tables["teacher_resource_files"] if f["kind"] != "teacher_pdf"]
    url = f"/admin/teacher-resources/{KIT}/publish"
    response = client.post(url, json={"published": True}, headers=AS_ADMIN)
    assert response.status_code == 409 and "tờ giáo viên" in response.json()["detail"]["message"]
    assert db.tables["teacher_resources"][0]["published"] is False
    assert put(client, "teacher_pdf", PDF).status_code == 200
    assert client.post(url, json={"published": True}, headers=AS_ADMIN).json()["item"]["published"] is True


@pytest.mark.parametrize("edit,code", [
    ({"summary": "  "}, "summary"), ({"minutes": None}, "minutes"), ({"source_kind": "permitted"}, "source_note"),
])
def test_a_published_package_cannot_be_edited_into_an_incomplete_one(client, db, edit, code):
    url = f"/admin/teacher-resources/{KIT}"
    response = client.patch(url, json=edit, headers=AS_ADMIN)
    assert response.status_code == 409
    assert [m["code"] for m in response.json()["detail"]["missing"]] == [code]
    assert db.tables["teacher_resources"][0]["summary"] == "Mô tả giả"
    db.tables["teacher_resources"][0]["published"] = False
    assert client.patch(url, json=edit, headers=AS_ADMIN).status_code == 200


def test_unpublish_hides_the_package_and_audit_failure_is_reported(client, db):
    _grant(db)
    db.fail.add(("governance_audit", "insert"))
    body = client.post(f"/admin/teacher-resources/{KIT}/publish", json={"published": False}, headers=AS_ADMIN).json()
    assert body["audit_logged"] is False and body["item"]["published"] is False
    assert client.get("/api/teacher-resources").json() == {"items": []}


def test_admin_routes_refuse_a_teacher_with_a_grant(client, db):
    _grant(db)
    for route in admin_teacher_resources.router.routes:
        for method in route.methods:
            path = route.path.format(resource_id=KIT, kind="slides_pdf")
            kwargs = {"files": {"file": ("a.pdf", PDF)}} if "/files/" in path else {"json": (
                {"email": "a"} if path.endswith("/access") else {"title": "abc", "user_id": TEACHER, "published": True})}
            assert client.request(method, path, **kwargs).status_code == 403, (method, path)


# ── Grants and log ───────────────────────────────────────────────────────────


def test_grant_revoke_and_grant_again_reuse_one_row(client, db):
    url = "/admin/teacher-resources/access"
    later = (kits.now() + timedelta(days=30)).isoformat()
    assert client.post(url, json={"email": " teacher@EXAMPLE.test ", "expires_at": later}, headers=AS_ADMIN).status_code == 200
    assert client.get("/api/teacher-resources").status_code == 200
    revoke = {"json": {"user_id": TEACHER}, "headers": AS_ADMIN}
    assert client.post(url + "/revoke", **revoke).status_code == 200
    assert client.get("/api/teacher-resources").status_code == 403
    assert db.tables["teacher_resource_access"][0]["revoked_by"] == ADMIN
    assert client.post(url + "/revoke", **revoke).status_code == 404
    assert client.post(url, json={"email": "teacher@example.test"}, headers=AS_ADMIN).status_code == 200
    [row] = client.get(url, headers=AS_ADMIN).json()["items"]
    assert (row["state"], row["expires_at"], row["email"]) == ("active", None, "Teacher@example.test")
    assert [a["action"] for a in db.tables["governance_audit"]] == [
        "teacher_resource.access_grant", "teacher_resource.access_revoke", "teacher_resource.access_grant"]


def test_grant_refuses_an_unknown_email_and_a_past_date(client, db):
    url = "/admin/teacher-resources/access"
    assert client.post(url, json={"email": "nobody@example.test"}, headers=AS_ADMIN).status_code == 404
    past = (kits.now() - timedelta(days=1)).isoformat()
    assert client.post(url, json={"email": "teacher@example.test", "expires_at": past}, headers=AS_ADMIN).status_code == 422
    response = client.post(url, json={"email": "teacher@example.test", "source": "rental"}, headers=AS_ADMIN)
    assert response.status_code == 422
    assert db.tables["teacher_resource_access"] == [] and len(db.tables["users"]) == 2


def test_revoking_never_touches_a_rental_grant(client, db):
    _grant(db, "rental")
    response = client.post("/admin/teacher-resources/access/revoke", json={"user_id": TEACHER}, headers=AS_ADMIN)
    assert response.status_code == 404 and db.tables["teacher_resource_access"][0]["revoked_at"] is None


def test_open_log_pages_newest_first_with_who_and_what(client, db, monkeypatch):
    monkeypatch.setattr(admin_teacher_resources, "OPENS_PAGE", 2)
    _grant(db)
    for _ in range(3):
        client.post(OPEN, json={"mode": "view"})
    first = client.get("/admin/teacher-resources/opens", headers=AS_ADMIN).json()
    assert [r["id"] for r in first["items"]] == [3, 2] and first["next_before"] == 2
    assert (first["items"][0]["email"], first["items"][0]["resource_title"]) == ("Teacher@example.test", "Gói giả")
    rest = client.get("/admin/teacher-resources/opens?before=2", headers=AS_ADMIN).json()
    assert [r["id"] for r in rest["items"]] == [1] and rest["next_before"] is None


@pytest.mark.parametrize("code", ["PGRST003", 504, "08006", None])
def test_an_error_that_postgres_did_not_settle_keeps_the_new_object(client, db, monkeypatch, code):
    """A gateway, PostgREST or connection error may arrive before the replace
    commits, so the object it will point at must survive (FR-009)."""
    def unsettled(_params):
        raise APIError({"message": "no answer from the database", "code": code})

    monkeypatch.setattr(db, "_replace", unsettled)
    before = set(db.objects)
    assert put(client, "slides_pdf", PDF).status_code == 500
    assert len(set(db.objects) - before) == 1 and before <= set(db.objects)


# ── Refused requests are not kept in memory ──────────────────────────────────


def _live_frames(function_names):
    gc.collect()
    return sum(isinstance(o, types.FrameType) and o.f_code.co_name in function_names
               and "teacher_resources" in o.f_code.co_filename and "tests" not in o.f_code.co_filename
               for o in gc.get_objects())


def test_a_refused_request_does_not_keep_its_token_or_file_in_memory(client, db):
    """A module-level HTTPException raised again and again collects the frames of
    every request: the Authorization header, and here the uploaded bytes."""
    db.fail.add(("teacher_resource_access", "select"))
    db.tables["teacher_resources"].clear()
    for _ in range(3):
        assert client.get("/api/teacher-resources").status_code == 503
        assert put(client, "slides_pdf", PDF).status_code == 404
    assert _live_frames({"_require_view", "run"}) == 0
