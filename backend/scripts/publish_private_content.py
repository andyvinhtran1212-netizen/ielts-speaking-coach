#!/usr/bin/env python3
"""Check answer-bearing lesson content and copy it to the private bucket.

    # offline: every manifest file is present, unchanged and well formed
    python -m scripts.publish_private_content --source <content folder> --check

    # after editing content: rewrite backend/content_private_manifest.json
    python -m scripts.publish_private_content --source <content folder> --write-manifest

    # upload what the bucket lacks, then read everything back
    python -m scripts.publish_private_content --source <content folder> \\
        --execute --project-ref <supabase project ref> [--create-bucket]

``--source`` is the ``backend/content`` folder of the private content repo (or
of this repo while the files are still here). ``--execute`` always runs the
check first and stops when it is red: CI of the public repo only sees invented
samples, so this check is what guards the real content. Uploading writes to
Storage and needs the owner's approval for that environment.

Output is limited to paths and counts, so a log never shows lesson content.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, Callable, Iterable
from urllib.parse import urlparse

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts._script_env import load_env  # noqa: E402
from scripts.private_content_rules import (  # noqa: E402
    check_advanced_vocab, check_listening_80_days, check_master30,
)

_NOT_CONTENT = {".DS_Store", "README.md"}
BUCKET_OPTIONS = {
    "public": False,
    "file_size_limit": 20 * 1024 * 1024,
    "allowed_mime_types": ["application/gzip"],
}


def source_files(source: Path, roots: Iterable[str]) -> dict[str, bytes]:
    files: dict[str, bytes] = {}
    for root in roots:
        for path in sorted((source / root).rglob("*")):
            if path.is_file() and path.name not in _NOT_CONTENT:
                files[path.relative_to(source).as_posix()] = path.read_bytes()
    return files


def check_json(files: dict[str, bytes]) -> list[str]:
    errors = []
    for path, data in files.items():
        if path.endswith(".json"):
            try:
                json.loads(data)
            except ValueError:
                errors.append(f"{path}: not valid JSON")
    return errors


# Content rules that used to run in public CI. Each step that moves a group of
# files adds its rules here; a rule takes {path: bytes} and returns messages
# that name a path and a rule, never the content.
CONTENT_CHECKS: list[Callable[[dict[str, bytes]], list[str]]] = [
    check_json, check_advanced_vocab, check_master30, check_listening_80_days]


def check(source: Path, manifest_path: Path) -> tuple[list[str], dict[str, bytes]]:
    from services.private_content import parse_manifest, sha256_hex

    roots, listed = parse_manifest(json.loads(manifest_path.read_bytes()))
    files = source_files(source, roots)
    errors = [f"{path}: missing from the source" for path in sorted(listed.keys() - files.keys())]
    errors += [f"{path}: not in the manifest" for path in sorted(files.keys() - listed.keys())]
    errors += [
        f"{path}: differs from the manifest" for path in sorted(files.keys() & listed.keys())
        if sha256_hex(files[path]) != listed[path].sha256
    ]
    for rule in CONTENT_CHECKS:
        found = rule(files)
        errors += found
        if found and rule is check_json:
            break  # the rules after it read JSON
    return errors, files


def write_manifest(source: Path, manifest_path: Path) -> int:
    from services.private_content import MANIFEST_VERSION, sha256_hex

    roots = json.loads(manifest_path.read_bytes())["roots"]
    empty = [root for root in roots if not source_files(source, [root])]
    if empty:
        raise SystemExit(f"Refusing to write: no files under {', '.join(empty)} in the source")
    files = source_files(source, roots)
    payload = {
        "version": MANIFEST_VERSION,
        "roots": roots,
        "files": {path: {"sha256": sha256_hex(data), "size": len(data)}
                  for path, data in sorted(files.items())},
    }
    manifest_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return len(files)


def assert_project(url: str, project_ref: str) -> None:
    host = urlparse(url or "").netloc
    if not project_ref or host != f"{project_ref}.supabase.co":
        raise SystemExit("Refusing to run: SUPABASE_URL is not the project given in --project-ref")


def _bucket_is_private(info: Any) -> bool:
    public = info.get("public") if isinstance(info, dict) else getattr(info, "public", None)
    return public is False


def _is_missing(exc: Exception) -> bool:
    """True only for Storage's own 404; any other failure must stop the run."""
    return str(getattr(exc, "status", "")) == "404"


def publish(storage: Any, files: dict[str, bytes], *, create_bucket: bool) -> dict[str, int]:
    """Upload missing objects, never overwrite, then verify every object."""
    from services.private_content import BUCKET, Entry, object_path, pack, sha256_hex, unpack

    try:
        info = storage.get_bucket(BUCKET)
    except Exception as exc:
        if not _is_missing(exc):
            raise
        if not create_bucket:
            raise SystemExit(f"Bucket {BUCKET} does not exist; pass --create-bucket to create it")
        storage.create_bucket(BUCKET, options=dict(BUCKET_OPTIONS))
        info = storage.get_bucket(BUCKET)
    if not _bucket_is_private(info):
        raise SystemExit(f"Refusing to run: bucket {BUCKET} is not private")

    bucket = storage.from_(BUCKET)
    objects = {sha256_hex(data): data for data in files.values()}
    counts = {"files": len(files), "objects": len(objects), "created": 0, "reused": 0}
    for sha, data in objects.items():
        entry, path = Entry(sha, len(data)), object_path(sha)
        try:
            stored = bytes(bucket.download(path))
        except Exception as exc:
            if not _is_missing(exc):
                raise
            bucket.upload(path, pack(data), {"content-type": "application/gzip", "x-upsert": "false"})
            stored = bytes(bucket.download(path))
            counts["created"] += 1
        else:
            counts["reused"] += 1
        unpack(stored, entry)  # raises when the stored bytes are not ours
    return counts


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--manifest", type=Path, help="default: backend/content_private_manifest.json")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--write-manifest", action="store_true")
    mode.add_argument("--execute", action="store_true")
    parser.add_argument("--project-ref", default="", help="required with --execute")
    parser.add_argument("--create-bucket", action="store_true")
    args = parser.parse_args(argv)

    load_env()
    from services.private_content import MANIFEST_PATH
    manifest = args.manifest or MANIFEST_PATH
    if args.write_manifest:
        print(json.dumps({"files": write_manifest(args.source, manifest)}))
        return 0

    errors, files = check(args.source, manifest)
    for error in errors:
        print(f"RED {error}", file=sys.stderr)
    if errors:
        print(f"{len(errors)} problem(s), nothing written", file=sys.stderr)
        return 1
    if not args.execute:
        print(json.dumps({"files": len(files), "writes": 0}))
        return 0

    from config import settings
    assert_project(settings.SUPABASE_URL, args.project_ref)
    from database import supabase_admin
    print(json.dumps(publish(supabase_admin.storage, files, create_bucket=args.create_bucket)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
