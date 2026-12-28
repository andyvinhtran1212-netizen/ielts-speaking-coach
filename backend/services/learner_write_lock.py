"""Shared per-learner in-process write lock (moved from routers/exercises.py, Mục 1144 · D-1480).

Used by:
- ``routers/exercises.py`` (D1 attempt submission, key ``str(user_id)``)
- ``routers/flashcards.py`` (SRS review submission, key ``str(user_id)`` — shared with D1)
- ``routers/grammar.py`` (article view counter, key ``f"article_view:{user_id}"``)

Callers must acquire and release inside the worker thread and must not nest
this lock across helper functions.
"""

from contextlib import contextmanager
import threading

# In-process lock only guarantees serialization when the server runs a single process.
_learner_write_locks: dict[str, list] = {}
_learner_write_locks_guard = threading.Lock()


@contextmanager
def learner_write_lock(key: str):
    with _learner_write_locks_guard:
        entry = _learner_write_locks.setdefault(key, [threading.Lock(), 0])
        entry[1] += 1
    try:
        with entry[0]:
            yield
    finally:
        with _learner_write_locks_guard:
            entry[1] -= 1
            if not entry[1]:
                del _learner_write_locks[key]
