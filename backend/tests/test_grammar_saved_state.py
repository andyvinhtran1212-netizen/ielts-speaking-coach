"""GET /api/grammar/articles/{slug}/save: the caller's own saved state, and nothing else."""

from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from routers import grammar

A, B = "user-a", "user-b"
SAVED = [
    {"user_id": A, "article_slug": "present-simple"},
    {"user_id": A, "article_slug": "no-longer-in-the-wiki"},
    {"user_id": B, "article_slug": "articles"},
]


class Query:
    def __init__(self, rows, error):
        self.rows, self.error = rows, error

    def select(self, _columns):
        return self

    def eq(self, column, value):
        self.rows = [row for row in self.rows if row[column] == value]
        return self

    def limit(self, count):
        self.rows = self.rows[:count]
        return self

    def execute(self):
        if self.error:
            raise self.error
        return SimpleNamespace(data=self.rows)


@pytest.fixture
def read(monkeypatch):
    """read(user, slug): one GET as that user; read.error makes the database fail."""
    state = SimpleNamespace(error=None)

    def table(name):
        assert name == "saved_articles"
        return Query(list(SAVED), state.error)

    async def user(authorization):
        if not authorization:
            raise HTTPException(status_code=401, detail="Thiếu token")
        return {"id": authorization.removeprefix("Bearer ")}

    monkeypatch.setattr(grammar, "supabase_admin", SimpleNamespace(table=table))
    monkeypatch.setattr(grammar, "get_supabase_user", user)
    app = FastAPI()
    app.include_router(grammar.router)
    client = TestClient(app)

    def call(who, slug):
        headers = {"Authorization": f"Bearer {who}"} if who else {}
        return client.get(f"/api/grammar/articles/{slug}/save", headers=headers)

    call.state = state
    return call


def test_saved_and_not_saved(read):
    response = read(A, "present-simple")
    assert (response.status_code, response.json()) == (200, {"saved": True})
    assert response.headers["cache-control"] == "private, no-store"
    assert read(A, "past-simple").json() == {"saved": False}


def test_one_learner_never_sees_the_state_of_another(read):
    assert read(A, "articles").json() == {"saved": False}
    assert read(B, "articles").json() == {"saved": True}
    assert read(B, "present-simple").json() == {"saved": False}


def test_an_article_gone_from_the_wiki_still_reads_as_saved(read):
    assert read(A, "no-longer-in-the-wiki").json() == {"saved": True}


def test_signed_out_is_401(read):
    assert read(None, "present-simple").status_code == 401


def test_a_failed_read_is_500_not_unsaved(read):
    read.state.error = RuntimeError("private-db-value")
    response = read(A, "present-simple")
    assert response.status_code == 500
    assert "saved" not in response.json()
    assert "private-db-value" not in response.text
