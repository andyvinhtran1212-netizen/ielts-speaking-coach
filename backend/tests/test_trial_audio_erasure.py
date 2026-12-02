"""FREETRIAL-0047 T001 (SA M3): erasing an account removes its trial-audio objects."""
from __future__ import annotations

import asyncio

from services import account_erasure as er


class FakeStorage:
    def __init__(self, objects):
        self.objects = {bucket: set(paths) for bucket, paths in objects.items()}

    def list_prefix(self, bucket, prefix):
        return sorted(p for p in self.objects.get(bucket, set()) if p.startswith(prefix))

    def remove(self, bucket, paths):
        self.objects[bucket] -= set(paths)


def test_remove_storage_deletes_only_the_users_trial_audio():
    uid, other = "11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222"
    storage = FakeStorage({"trial-audio": {f"{uid}/a.webm", f"{uid}/b.webm", f"{other}/c.webm"}})
    removed = asyncio.run(er.remove_storage(storage, uid, []))
    assert removed == 2
    assert storage.objects["trial-audio"] == {f"{other}/c.webm"}
