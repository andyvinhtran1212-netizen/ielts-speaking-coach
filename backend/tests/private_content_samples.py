"""A private content store over invented files, for tests of its readers."""
from __future__ import annotations

import json
from pathlib import Path

from services import private_content as pc


def sample_store(root: Path, files: dict[str, object], *, on_disk: bool = True) -> pc.PrivateContentStore:
    """List ``files`` (path -> JSON value). With ``on_disk=False`` they are only
    in the fake Storage until ``sync_once()`` runs."""
    return sample_store_bytes(root, {path: json.dumps(value).encode() for path, value in files.items()},
                              on_disk=on_disk)


def sample_store_bytes(root: Path, data: dict[str, bytes], *, on_disk: bool = True) -> pc.PrivateContentStore:
    """The same store for files that are not JSON or must keep exact bytes."""
    objects = {pc.object_path(pc.sha256_hex(blob)): pc.pack(blob) for blob in data.values()}
    root.mkdir(parents=True, exist_ok=True)
    manifest = root / "manifest.json"
    manifest.write_text(json.dumps({
        "version": pc.MANIFEST_VERSION,
        "roots": sorted({path.split("/")[0] for path in data}),
        "files": {path: {"sha256": pc.sha256_hex(blob), "size": len(blob)} for path, blob in data.items()},
    }))
    store = pc.PrivateContentStore(manifest_path=manifest, repo_root=root / "repo",
                                   cache_dir=root / "cache", download=objects.__getitem__)
    if on_disk:
        assert store.sync_once()
    return store
