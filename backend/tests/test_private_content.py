"""Lesson content kept out of the public repo: reader, disk copy and publisher.

Every sample here is invented. A failing test prints the values it compares, and
the CI log of a public repo is public.
"""
from __future__ import annotations

import json
import threading
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from storage3.exceptions import StorageApiError

import main
from scripts import publish_private_content as publisher
from services import private_content as pc

LESSON = b'{"title": "Invented lesson"}'
VERSION = b'{"title": "Invented lesson, frozen version"}'


def write_manifest(tmp_path, files, roots=("lessons",)):
    path = tmp_path / "manifest.json"
    path.write_text(json.dumps({"version": 1, "roots": list(roots), "files": {
        name: {"sha256": pc.sha256_hex(data), "size": len(data)} for name, data in files.items()
    }}))
    return path


@pytest.fixture
def make_store(tmp_path):
    stores = []

    def make(files, *, objects=None, download=None, **kwargs):
        remote = {pc.object_path(pc.sha256_hex(data)): pc.pack(data)
                  for data in (files.values() if objects is None else objects)}
        store = pc.PrivateContentStore(
            manifest_path=write_manifest(tmp_path, files),
            repo_root=tmp_path / "repo",
            cache_dir=tmp_path / "cache",
            download=download or remote.__getitem__,
            **kwargs,
        )
        stores.append(store)
        return store

    yield make
    for store in stores:
        store.stop()


def put(root, name, data):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


# Reading


def test_reads_the_override_before_the_repo_and_the_repo_before_the_cache(make_store, tmp_path):
    store = make_store({"lessons/a.json": LESSON}, override_root=tmp_path / "private")
    with pytest.raises(pc.PrivateContentUnavailable):
        store.read_bytes("lessons/a.json")
    store.sync_once()
    assert store.read_json("lessons/a.json") == {"title": "Invented lesson"}

    (tmp_path / "cache" / pc.sha256_hex(LESSON)).unlink()
    put(tmp_path / "repo", "lessons/a.json", LESSON)
    assert store.read_bytes("lessons/a.json") == LESSON

    (tmp_path / "repo/lessons/a.json").unlink()
    put(tmp_path / "private", "lessons/a.json", LESSON)
    assert store.read_bytes("lessons/a.json") == LESSON


@pytest.mark.parametrize("source", ["private", "repo", "cache"])
def test_bytes_that_differ_from_the_manifest_are_never_served(make_store, tmp_path, source):
    store = make_store({"lessons/a.json": LESSON}, override_root=tmp_path / "private")
    name = pc.sha256_hex(LESSON) if source == "cache" else "lessons/a.json"
    put(tmp_path / source, name, LESSON.replace(b"Invented", b"Modified"))
    with pytest.raises(pc.PrivateContentUnavailable):
        store.read_bytes("lessons/a.json")


def test_a_stale_file_falls_through_to_the_matching_copy(make_store, tmp_path):
    store = make_store({"lessons/a.json": LESSON})
    put(tmp_path / "repo", "lessons/a.json", b"old text")
    store.sync_once()
    assert store.read_bytes("lessons/a.json") == LESSON


def test_a_missing_assigned_version_is_a_503_and_not_the_base_lesson(make_store, tmp_path):
    version = f"lessons/versions/a/{'c' * 64}.json"
    store = make_store({"lessons/a.json": LESSON, version: VERSION})
    put(tmp_path / "repo", "lessons/a.json", LESSON)
    app = FastAPI()

    @app.get("/lesson")
    async def lesson():
        return store.read_json(version)

    response = TestClient(app).get("/lesson")
    assert response.status_code == 503
    assert response.json()["detail"]["error_code"] == "content_unavailable"
    assert response.headers["retry-after"] == "30"
    # The failure does not stick: once the copy is there, the same call works.
    store.sync_once()
    assert TestClient(app).get("/lesson").json() == json.loads(VERSION)


def test_a_path_outside_the_manifest_is_not_found(make_store, tmp_path):
    store = make_store({"lessons/a.json": LESSON})
    put(tmp_path / "repo", "lessons/b.json", b"{}")
    for path in ("lessons/b.json", "../secret", "/etc/hostname"):
        assert not store.is_listed(path)
        with pytest.raises(FileNotFoundError):
            store.read_bytes(path)
    assert store.list_paths("lessons/") == ["lessons/a.json"]


def test_reading_never_calls_storage(make_store):
    def download(path):
        raise AssertionError("a request must not reach Storage")

    store = make_store({"lessons/a.json": LESSON}, download=download)
    with pytest.raises(pc.PrivateContentUnavailable):
        store.read_bytes("lessons/a.json")


# Copying from Storage


def test_sync_downloads_each_object_once_even_when_the_repo_has_the_file(make_store, tmp_path):
    calls = []
    blob = pc.pack(LESSON)

    def download(path):
        calls.append(path)
        return blob

    store = make_store({"lessons/a.json": LESSON, "lessons/copy.json": LESSON}, download=download)
    put(tmp_path / "repo", "lessons/a.json", LESSON)
    assert store.status()["storage_verified"] == 0
    assert store.sync_once() is True
    assert store.sync_once() is True
    assert calls == [pc.object_path(pc.sha256_hex(LESSON))]
    assert store.status() == {"files": 2, "objects": 1, "storage_verified": 1,
                              "storage_complete": True, "last_error": None}
    assert [path.name for path in (tmp_path / "cache").iterdir()] == [pc.sha256_hex(LESSON)]


@pytest.mark.parametrize("blob", [
    b"not gzip", pc.pack(VERSION), pc.pack(LESSON)[:-12], pc.pack(LESSON + b" " * 10_000),
])
def test_a_wrong_object_is_not_kept(make_store, tmp_path, blob):
    store = make_store({"lessons/a.json": LESSON}, download=lambda path: blob)
    assert store.sync_once() is False
    assert store.status()["storage_verified"] == 0
    assert store.status()["last_error"]
    assert not (tmp_path / "cache").exists() or not list((tmp_path / "cache").iterdir())


def test_a_damaged_cache_file_is_downloaded_again(make_store, tmp_path):
    store = make_store({"lessons/a.json": LESSON})
    put(tmp_path / "cache", pc.sha256_hex(LESSON), b"cut short")
    assert store.sync_once() is True
    assert store.read_bytes("lessons/a.json") == LESSON


def test_one_missing_object_does_not_block_the_others(make_store):
    files = {f"lessons/{n}.json": f'{{"n": {n}}}'.encode() for n in range(6)}
    store = make_store(files, objects=list(files.values())[1:])
    assert store.sync_once() is False
    assert store.status()["storage_verified"] == 5


def test_missing_objects_at_the_front_do_not_starve_the_later_ones(make_store):
    files = {f"lessons/{n}.json": f'{{"n": {n}}}'.encode() for n in range(8)}
    store = make_store(files, objects=list(files.values())[6:])
    verified = []
    for _ in range(3):
        assert store.sync_once() is False
        verified.append(store.status()["storage_verified"])
    assert verified == [0, 0, 2]


def test_a_pass_stops_early_when_storage_is_down(make_store):
    calls = []

    def download(path):
        calls.append(path)
        raise ConnectionError("down")

    store = make_store({f"lessons/{n}.json": b"%d" % n for n in range(10)}, download=download)
    assert store.sync_once() is False
    assert len(calls) == 3


def test_the_thread_retries_until_the_copy_is_complete(make_store, monkeypatch):
    monkeypatch.setattr(pc, "_FIRST_RETRY_SECONDS", 0.001)
    done = threading.Event()
    attempts = []

    def download(path):
        attempts.append(path)
        if len(attempts) < 3:
            raise ConnectionError("down")
        done.set()
        return pc.pack(LESSON)

    store = make_store({"lessons/a.json": LESSON}, download=download)
    store.start()
    store.start()
    assert done.wait(5)
    store.stop()
    store._thread.join(5)
    assert not store._thread.is_alive()
    assert store.read_bytes("lessons/a.json") == LESSON
    assert len(attempts) == 3


def test_a_failed_read_wakes_the_thread_after_the_disk_copy_is_lost(make_store, tmp_path, monkeypatch):
    monkeypatch.setattr(pc, "_FIRST_RETRY_SECONDS", 0.001)
    downloads = threading.Semaphore(0)

    def download(path):
        downloads.release()
        return pc.pack(LESSON)

    store = make_store({"lessons/a.json": LESSON}, download=download)
    store.start()
    assert downloads.acquire(timeout=5)
    cached = tmp_path / "cache" / pc.sha256_hex(LESSON)
    for _ in range(500):
        if store.status()["storage_complete"]:
            break
        threading.Event().wait(0.01)
    cached.unlink()
    with pytest.raises(pc.PrivateContentUnavailable):
        store.read_bytes("lessons/a.json")
    assert downloads.acquire(timeout=5)


@pytest.mark.parametrize("path", ["../a.json", "/lessons/a.json", "lessons/../a.json",
                                  "lessons//a.json", "other/a.json"])
def test_the_manifest_rejects_paths_outside_its_roots(tmp_path, path):
    with pytest.raises(ValueError):
        pc.parse_manifest(json.loads(write_manifest(tmp_path, {path: LESSON}).read_text()))


# The app


@pytest.mark.parametrize("enabled", [True, False])
def test_startup_starts_the_copy_only_when_enabled(monkeypatch, enabled):
    started = []
    for flag in ("WRITING_REAPER_ENABLED", "RETAKE_REAPER_ENABLED", "COURSE_TIMER_REAPER_ENABLED",
                 "ROW_GROWTH_ALERT_ENABLED"):
        monkeypatch.setattr(main.settings, flag, False)
    monkeypatch.setattr(main.settings, "PRIVATE_CONTENT_SYNC_ENABLED", enabled)
    monkeypatch.setattr(pc.store, "start", lambda: started.append(True))
    with TestClient(main.app):
        pass
    assert started == ([True] if enabled else [])


def test_only_admins_see_the_copy_counts_on_health_runtime(monkeypatch):
    from routers import health

    assert "private_content" not in TestClient(main.app).get("/health/runtime").json()

    async def admin(_authorization):
        return True

    monkeypatch.setattr(health, "_is_admin", admin)
    body = TestClient(main.app).get("/health/runtime").json()
    assert body["private_content"] == pc.store.status()
    assert body["private_content"]["files"] > 0


def test_files_still_in_the_repo_match_the_manifest():
    """Editing a listed file needs a new manifest, or the server answers 503.

    Fix: python -m scripts.publish_private_content --source content --write-manifest
    """
    present = publisher.source_files(pc.REPO_CONTENT_ROOT, pc.store.roots)
    unlisted = sorted(present.keys() - pc.store.files.keys())
    changed = sorted(path for path, data in present.items()
                     if path in pc.store.files and pc.sha256_hex(data) != pc.store.files[path].sha256)
    assert (unlisted, changed) == ([], [])


def test_the_real_files_still_in_the_repo_pass_every_content_rule():
    """A change to a lesson reader must not make the server refuse the real files."""
    if not publisher.source_files(pc.REPO_CONTENT_ROOT, pc.store.roots):
        pytest.skip("the lesson files have left this repo; run publish_private_content --check on the private copy")
    errors, _files = publisher.check(pc.REPO_CONTENT_ROOT, pc.MANIFEST_PATH)
    assert errors == []


# Publishing


class FakeStorage:
    def __init__(self, *, exists=True, public=False):
        self.exists, self.public = exists, public
        self.objects: dict[str, bytes] = {}
        self.writes: list[tuple] = []
        self.error: Exception | None = None

    def get_bucket(self, name):
        if not self.exists:
            raise StorageApiError("Bucket not found", "Bucket not found", 404)
        return SimpleNamespace(id=name, public=self.public)

    def create_bucket(self, name, options):
        self.writes.append(("bucket", name, options))
        self.exists, self.public = True, options["public"]

    def from_(self, name):
        assert name == pc.BUCKET
        return self

    def download(self, path):
        if self.error is not None:
            raise self.error
        if path not in self.objects:
            raise StorageApiError("Object not found", "not_found", "404")
        return self.objects[path]

    def upload(self, path, data, options):
        assert options == {"content-type": "application/gzip", "x-upsert": "false"}
        self.writes.append(("object", path))
        self.objects[path] = data


def test_publish_creates_a_private_bucket_uploads_once_and_reads_back(tmp_path):
    files = {"lessons/a.json": LESSON, "lessons/copy.json": LESSON, "lessons/v.json": VERSION}
    storage = FakeStorage(exists=False)
    assert publisher.publish(storage, files, create_bucket=True) == {
        "files": 3, "objects": 2, "created": 2, "reused": 0}
    kind, name, options = storage.writes[0]
    assert (kind, name, options["public"]) == ("bucket", pc.BUCKET, False)
    writes = len(storage.writes)
    assert publisher.publish(storage, files, create_bucket=False)["reused"] == 2
    assert len(storage.writes) == writes

    # What was published is what the server can read.
    store = pc.PrivateContentStore(manifest_path=write_manifest(tmp_path, files), repo_root=tmp_path / "none",
                                   cache_dir=tmp_path / "cache", download=storage.download)
    assert store.sync_once() is True
    assert store.read_bytes("lessons/v.json") == VERSION


@pytest.mark.parametrize("storage", [FakeStorage(exists=False), FakeStorage(public=True)])
def test_publish_refuses_a_missing_or_public_bucket(storage):
    with pytest.raises(SystemExit):
        publisher.publish(storage, {"lessons/a.json": LESSON}, create_bucket=False)
    assert storage.writes == []


def test_publish_stops_on_a_conflicting_object_or_a_storage_error():
    files = {"lessons/a.json": LESSON}
    storage = FakeStorage()
    storage.objects[pc.object_path(pc.sha256_hex(LESSON))] = pc.pack(VERSION)
    with pytest.raises(ValueError):
        publisher.publish(storage, files, create_bucket=False)
    storage = FakeStorage()
    storage.error = StorageApiError("Unavailable", "InternalError", 503)
    with pytest.raises(StorageApiError):
        publisher.publish(storage, files, create_bucket=False)
    assert storage.writes == []


@pytest.fixture
def source(tmp_path):
    root = tmp_path / "content"
    put(root, "lessons/a.json", LESSON)
    put(root, "lessons/README.md", b"notes")
    return root


def run(source, manifest, *args):
    return publisher.main(["--source", str(source), "--manifest", str(manifest), *args])


def test_check_passes_after_write_manifest_and_names_each_problem(tmp_path, source, capsys):
    manifest = write_manifest(tmp_path, {})
    assert run(source, manifest, "--write-manifest") == 0
    assert run(source, manifest, "--check") == 0
    assert pc.parse_manifest(json.loads(manifest.read_text()))[1].keys() == {"lessons/a.json"}

    put(source, "lessons/a.json", b"{broken")
    put(source, "lessons/new.json", b"{}")
    capsys.readouterr()
    assert run(source, manifest, "--check") == 1
    errors = capsys.readouterr().err
    assert "lessons/a.json: differs from the manifest" in errors
    assert "lessons/a.json: not valid JSON" in errors
    assert "lessons/new.json: not in the manifest" in errors
    assert "broken" not in errors

    (source / "lessons/a.json").unlink()
    assert run(source, manifest, "--check") == 1
    assert "lessons/a.json: missing from the source" in capsys.readouterr().err


def test_write_manifest_refuses_a_source_without_the_content(tmp_path):
    manifest = write_manifest(tmp_path, {"lessons/a.json": LESSON})
    before = manifest.read_bytes()
    with pytest.raises(SystemExit):
        run(tmp_path / "wrong-folder", manifest, "--write-manifest")
    assert manifest.read_bytes() == before


def test_execute_stops_before_storage_when_the_check_is_red_or_the_project_differs(tmp_path, source, monkeypatch):
    published = []
    monkeypatch.setattr(publisher, "publish", lambda *a, **k: published.append(a) or {})
    monkeypatch.setattr(main.settings, "SUPABASE_URL", "https://samplestaging.supabase.co")
    red = write_manifest(tmp_path, {"lessons/a.json": VERSION})
    assert run(source, red, "--execute", "--project-ref", "samplestaging") == 1
    green = write_manifest(tmp_path, {"lessons/a.json": LESSON})
    for ref in ("sampleprod", ""):
        with pytest.raises(SystemExit):
            run(source, green, "--execute", "--project-ref", ref)
    assert published == []
    assert run(source, green, "--execute", "--project-ref", "samplestaging") == 0
    assert len(published) == 1


def test_the_setting_names_the_checkout_root_like_the_import_scripts(make_store, tmp_path):
    put(tmp_path / "checkout", "backend/content/lessons/a.json", LESSON)
    root = pc.content_override_root(str(tmp_path / "checkout"))
    assert make_store({"lessons/a.json": LESSON}, override_root=root).read_bytes("lessons/a.json") == LESSON
    assert pc.content_override_root("") is None
