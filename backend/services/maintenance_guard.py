"""Planned-maintenance guard (PUBLICSITE-0059 FR-016, G05-T15).

While the runtime flag ``maintenance_mode`` is ON, learner **write** requests
(POST/PUT/PATCH/DELETE) answer ``503`` with ``code: "maintenance"`` so the
frontend shows the maintenance screen (TrangLoi màn 6). Reads and public pages
stay open ("trang công khai đọc vẫn mở"), and so does everything that is not
listed in ``main.py`` under ``_LEARNER_WRITE``: staff routers, probes, the
public catalogue, analytics, error logs.

* Default OFF: a missing row is "not in maintenance". Turning it on is an
  operations decision (a ``runtime_flags`` row), never made by code.
* ``on_error=False``: if the flag cannot be read the guard lets the request
  through. The switch must never become its own outage.
* ``/auth/login-code/*`` stays reachable (sign-in must work to see the screen).
* The body carries BOTH ``error_code`` and ``code``: the central 5xx sanitizer
  (services/errors.py ``safe_detail``) only passes a dict detail that has
  ``error_code``; the frontend reads ``code``.
"""

from __future__ import annotations

from fastapi import HTTPException, Request

from services import runtime_flags

MAINTENANCE_FLAG = "maintenance_mode"

_WRITE_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})
# Sign-in with a code must keep working during maintenance.
# Staff operations stay available (Codex P2 on #2798): some guarded learner
# routers also carry staff endpoints (vocab_units: publish, rollback, cohorts),
# and the guard only exists to pause LEARNER writes.
_EXEMPT_PREFIXES = ("/auth/login-code", "/admin", "/api/admin", "/instructor", "/api/instructor")

MAINTENANCE_DETAIL = {
    "error_code": "maintenance",
    "code": "maintenance",
    "message": "Aver Learning đang bảo trì. Vui lòng quay lại sau.",
}


def in_maintenance() -> bool:
    """True while ``maintenance_mode`` is on (unreadable flag = off, as above).

    For READ routes that would also write as a side effect (the mock sitting
    poll stamps the next section's start): while this is true they must answer
    from state without writing, so a learner is never moved into a section
    whose submit the guard then refuses.
    """
    return bool(runtime_flags.is_enabled(MAINTENANCE_FLAG, default=False, on_error=False))


def require_not_in_maintenance(request: Request) -> None:
    """Router-level dependency for learner write routers."""
    if request.method not in _WRITE_METHODS:
        return
    path = request.url.path
    if any(path == p or path.startswith(p + "/") for p in _EXEMPT_PREFIXES):
        return
    if in_maintenance():
        raise HTTPException(status_code=503, detail=dict(MAINTENANCE_DETAIL), headers={"Retry-After": "300"})
