"""Blocking asyncpg cursor for tests that need a sync client in a child process.

CI installs asyncpg but no psycopg driver. Every statement runs on its own
connection and commits at once, so callers must be outside a running event loop.
"""

from __future__ import annotations

import asyncio
from itertools import count

import asyncpg


class _Cursor:
    def __init__(self, url: str):
        self._url, self._rows = url, []

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False

    def execute(self, sql: str, params: tuple = ()) -> None:
        number = count(1)
        for _ in params:
            sql = sql.replace("%s", f"${next(number)}", 1)

        async def _run():
            conn = await asyncpg.connect(self._url)
            try:
                return await conn.fetch(sql, *params)
            finally:
                await conn.close()

        self._rows = [tuple(row) for row in asyncio.run(_run())]

    def fetchone(self):
        return self._rows[0] if self._rows else None

    def fetchall(self):
        return list(self._rows)


class Connection:
    def __init__(self, url: str):
        self._url = url

    def cursor(self) -> _Cursor:
        return _Cursor(self._url)


def connect(url: str) -> Connection:
    return Connection(url)
