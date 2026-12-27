"""Mục 987: a word that reaches the ease floor can still be saved, on LOCAL PostgreSQL.

`flashcard_reviews.ease_factor` is REAL with CHECK (ease_factor >= 1.3): REAL stores
1.3 as 1.29999995, so the old floor of 1.3 made every later save of that word fail.
Each case walks the real `update_srs` through the real table (migration 027) and the
real function of each write path: flashcards (212) and fill-in-the-blank (320), feeding
back what the database returned. Rows are read with extra_float_digits = 0, as on staging:
REAL then comes back rounded to 6 significant digits. The migration SQL is only moved
from `public`/`auth` into one random schema. TEST_PG_URL is a local disposable cluster; REQUIRE_PG=1 forbids skips.
"""

import json
import os
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest

from routers.exercises import _D1_SRS_FLOOR_DAYS
from services import srs
from test_migration_240_core_attempt_evidence import psql

MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"
WALKS = {
    "again": ["again"] * 8,
    "hard": ["hard"] * 10,
    "again then good": ["again", "good"] * 8,
    "every button at the floor": ["again"] * 8 + ["good"] * 4 + ["hard", "again", "easy", "again", "hard", "good"],
}


def _migration(name: str) -> str:
    return (MIGRATIONS / name).read_text(encoding="utf-8")


def _function_320() -> str:
    """Only fn_finalize_d1_attempt_for_user: the rest of 320 changes the whole database's ACLs."""
    name = "CREATE OR REPLACE FUNCTION public.fn_finalize_d1_attempt_for_user("
    return re.search(re.escape(name) + r".*?\n\$\$;", _migration("320_client_write_privilege_lockdown.sql"), re.S)[0]


@pytest.fixture
def db():
    try:
        available = psql("SELECT 1") == "1"
    except (RuntimeError, OSError):
        available = False
    if not available:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("Local PostgreSQL required for the ease floor test")
        pytest.skip("Local PostgreSQL unavailable")
    psql("""DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    END $$;""")
    schema, user = "srs_floor_" + uuid4().hex, str(uuid4())

    def here(sql: str) -> str:
        return (sql.replace("auth.users", f"{schema}.users").replace("auth.uid()", f"{schema}.uid()")
                .replace("public, pg_temp", f"{schema}, pg_temp").replace("public.", f"{schema}."))

    psql(f"CREATE SCHEMA {schema}")
    try:
        psql(f"SET search_path = {schema};" + here(f"""
            CREATE TABLE users (id uuid PRIMARY KEY);
            INSERT INTO users VALUES ('{user}');
            CREATE FUNCTION {schema}.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '{user}'::uuid $$;
            CREATE TABLE user_vocabulary (id uuid PRIMARY KEY, user_id uuid NOT NULL,
                is_archived boolean NOT NULL DEFAULT false, is_pending boolean NOT NULL DEFAULT false);
            CREATE TABLE vocabulary_exercise_attempts (id uuid PRIMARY KEY, user_id uuid NOT NULL,
                feedback jsonb, post_processed_at timestamptz);
            {_migration("027_flashcard_reviews.sql")}
            {_migration("212_flashcard_review_idempotency.sql")}
            {_function_320()}"""))
        yield schema, user
    finally:
        psql(f"DROP SCHEMA {schema} CASCADE")


def _read(schema: str, vocab: str) -> dict:
    return json.loads(psql("SET extra_float_digits = 0; "
                           f"SELECT row_to_json(r) FROM {schema}.flashcard_reviews r WHERE vocabulary_id = '{vocab}'"))


def _walk(db, path: str, ratings: list[str], same_day: bool = False) -> list[dict]:
    """Rate one word again and again, on time or all on one day. Returns the row as read after every save."""
    schema, user = db
    vocab = str(uuid4())
    psql(f"INSERT INTO {schema}.user_vocabulary (id, user_id) VALUES ('{vocab}', '{user}')")
    row = {"ease_factor": 2.5, "interval_days": 1, "review_count": 0, "lapse_count": 0}
    now = datetime(2026, 12, 1, 5, tzinfo=timezone.utc)
    stored = []
    for rating in ratings:
        new = srs.update_srs(
            SimpleNamespace(**row), rating, now=now, floor=_D1_SRS_FLOOR_DAYS if path == "fill" else 0,
            last_reviewed_at=row.get("last_reviewed_at"), next_review_at=row.get("next_review_at"))
        state = (f"{new['interval_days']}, ({new['ease_factor']!r})::real, {new['lapse_count'] - row['lapse_count']}, "
                 f"'{new['last_reviewed_at']}', '{new['next_review_at']}'")
        if path == "cards":
            psql(f"SELECT {schema}.fn_apply_srs_review_idempotent('{uuid4()}', '{vocab}', '{rating}', {state})")
        else:
            attempt = uuid4()
            psql(f"INSERT INTO {schema}.vocabulary_exercise_attempts (id, user_id) VALUES ('{attempt}', '{user}')")
            psql(f"SELECT {schema}.fn_finalize_d1_attempt_for_user('{user}', '{attempt}', '{vocab}', {state}, '{{}}')")
        row = _read(schema, vocab)
        stored.append(row)
        now += timedelta(minutes=1) if same_day else timedelta(days=max(1, new["interval_days"]))
    return stored


@pytest.mark.parametrize("path", ["cards", "fill"])
@pytest.mark.parametrize("same_day", [False, True], ids=["on time", "same day"])
@pytest.mark.parametrize("ratings", WALKS.values(), ids=WALKS.keys())
def test_every_rating_is_saved_at_the_floor(db, path, ratings, same_day):
    stored = _walk(db, path, ratings, same_day)
    assert [row["review_count"] for row in stored] == list(range(1, len(ratings) + 1))
    assert stored[-1]["lapse_count"] == ratings.count("again")
    assert 1.3 <= stored[-1]["ease_factor"] < 1.301


@pytest.mark.parametrize("rating", srs.VALID_RATINGS)
@pytest.mark.parametrize("same_day", [False, True], ids=["on time", "same day"])
def test_a_word_left_at_the_first_floor_can_be_saved(db, rating, same_day, monkeypatch):
    """1.3000001 was the floor for a few hours on staging, and it is read back as 1.3."""
    with monkeypatch.context() as earlier:
        earlier.setattr(srs, "_EASE_FLOOR", 1.3000001)
        _walk(db, "cards", ["again"] * 8)
    schema, _ = db
    vocab = psql(f"SELECT vocabulary_id FROM {schema}.flashcard_reviews")
    assert _read(schema, vocab)["ease_factor"] == 1.3
    psql(f"UPDATE {schema}.flashcard_reviews SET interval_days = 1")
    row = _read(schema, vocab)
    now = datetime.fromisoformat(row["last_reviewed_at"]) + timedelta(days=0 if same_day else 1)
    new = srs.update_srs(SimpleNamespace(**row), rating, now=now,
                         last_reviewed_at=row["last_reviewed_at"], next_review_at=row["next_review_at"])
    psql(f"UPDATE {schema}.flashcard_reviews SET ease_factor = ({new['ease_factor']!r})::real")


def test_the_floor_can_be_read_and_written_back_unchanged(db):
    """Un-marking a mastered word (vocabulary_bank.py) saves the ease it has just read."""
    schema, _ = db
    row = _walk(db, "cards", ["again"] * 8)[-1]
    psql(f"UPDATE {schema}.flashcard_reviews SET ease_factor = ({row['ease_factor']!r})::real")


@pytest.mark.parametrize("path", ["cards", "fill"])
def test_a_floor_of_exactly_1_3_is_refused_by_the_column(db, path, monkeypatch):
    """Negative control: the walk above does meet the constraint."""
    monkeypatch.setattr(srs, "_EASE_FLOOR", 1.3)
    with pytest.raises(RuntimeError, match="ease_factor_check"):
        _walk(db, path, WALKS["again"])
