"""Process-level outbound network blocker for rehearsal runs (0 real provider calls)."""

from __future__ import annotations

import os
import socket
from pathlib import Path

_LOOPBACK_HOSTS = {"127.0.0.1", "::1", "localhost"}
_INSTALLED = False
_ORIGINAL_CONNECT = socket.socket.connect
_ORIGINAL_CONNECT_EX = socket.socket.connect_ex
_BLOCKED_ATTEMPTS: list[str] = []


def is_allowed_address(sock: socket.socket, address: object) -> bool:
    if sock.family == socket.AF_UNIX:
        return True
    if isinstance(address, tuple) and address:
        host = str(address[0])
        return host in _LOOPBACK_HOSTS
    return False


def _record_block(log_path: Path | None, address: object) -> None:
    msg = repr(address)
    _BLOCKED_ATTEMPTS.append(msg)
    if log_path is not None:
        log_path.parent.mkdir(parents=True, exist_ok=True)
        with log_path.open("a", encoding="utf-8") as fh:
            fh.write(f"BLOCKED {msg}\n")


def install_outbound_network_block(log_path: str | os.PathLike[str] | None = None) -> None:
    """Block non-loopback connect and connect_ex calls made through Python sockets
    (asyncio and httpx included). A native client that opens its own socket is not covered."""
    global _INSTALLED
    if _INSTALLED:
        return
    resolved_log = Path(log_path) if log_path else None

    def _guard(original):
        def _guarded(self: socket.socket, address: object) -> object:
            if not is_allowed_address(self, address):
                _record_block(resolved_log, address)
                raise RuntimeError(f"Outbound network call blocked by rehearsal net_guard: {address!r}")
            return original(self, address)
        return _guarded

    socket.socket.connect = _guard(_ORIGINAL_CONNECT)  # type: ignore[method-assign]
    socket.socket.connect_ex = _guard(_ORIGINAL_CONNECT_EX)  # type: ignore[method-assign]
    _INSTALLED = True


def blocked_attempts() -> list[str]:
    return list(_BLOCKED_ATTEMPTS)
