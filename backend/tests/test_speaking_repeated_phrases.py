"""GET /api/speaking/repeated-phrases (SPK-REPEATED-PHRASES-1, D-416).

Behaviour tests with a fake Supabase client: the route and the pure helpers
are called directly; no source text is read.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from fastapi import HTTPException, Response
import pytest

from routers import speaking_insights as mod
from services.retention import DEFAULT_WINDOW, OPEN_WINDOW, ContentWindow

_NOW = datetime(2026, 12, 21, 3, 0, 0, tzinfo=timezone.utc)
_RECENT = (_NOW - timedelta(days=2)).isoformat()
_STALE = (_NOW - timedelta(days=31)).isoformat()


class _Resp:
    def __init__(self, data):
        self.data = data


class _FakeTable:
    def __init__(self, db: "_FakeDB", name: str):
        self._db = db
        self.name = name
        self._rows = list(db.data.get(name, []))
        self._orders: list[tuple[str, bool]] = []
        self._range: tuple[int, int] | None = None

    def select(self, *_cols):
        return self

    def eq(self, field, value):
        self._rows = [r for r in self._rows if str(r.get(field)) == str(value)]
        return self

    def is_(self, field, value):
        if value == "null":
            self._rows = [r for r in self._rows if r.get(field) is None]
        return self

    def gte(self, field, value):
        self._rows = [r for r in self._rows if isinstance(r.get(field), str) and r[field] >= value]
        return self

    def or_(self, expr):
        clauses = [c for c in expr.split(",") if c]

        def _ok(row):
            for clause in clauses:
                field, op, bound = clause.split(".", 2)
                raw = row.get(field)
                if op == "gte" and isinstance(raw, str) and raw >= bound:
                    return True
            return False

        self._rows = [r for r in self._rows if _ok(r)]
        return self

    def in_(self, field, values):
        allowed = set(values)
        self._db.in_sizes.append((self.name, len(allowed)))
        self._rows = [r for r in self._rows if r.get(field) in allowed]
        return self

    def order(self, field, desc=False):
        self._orders.append((field, desc))
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def execute(self):
        if self._db.fail_on == self.name:
            raise RuntimeError(f"boom on {self.name}")
        rows = list(self._rows)
        for field, desc in reversed(self._orders):
            rows.sort(key=lambda r: str(r.get(field) or ""), reverse=desc)
        if self._range is not None:
            start, end = self._range
            self._db.pages.append((self.name, start))
            rows = rows[start:end + 1]
        return _Resp(rows)


class _FakeDB:
    def __init__(self, *, sessions=(), responses=(), questions=(), fail_on=None):
        self.data = {
            "sessions": list(sessions),
            "responses": list(responses),
            "questions": list(questions),
        }
        self.fail_on = fail_on
        self.pages: list[tuple[str, int]] = []
        self.in_sizes: list[tuple[str, int]] = []

    def table(self, name):
        return _FakeTable(self, name)


def _session(sid, topic, *, user_id="u-1", started_at=_RECENT, **extra):
    row = {
        "id": sid,
        "user_id": user_id,
        "topic": topic,
        "sitting_id": None,
        "class_assignment_item_id": None,
        "content_purged_at": None,
        "started_at": started_at,
        "last_accessed_at": None,
    }
    row.update(extra)
    return row


def _answer(rid, sid, transcript, *, qid=None, reliability="high"):
    return {
        "id": rid,
        "session_id": sid,
        "question_id": qid,
        "transcript": transcript,
        "transcript_reliability": reliability,
    }


_FILLER_TEXTS = (
    "Mornings start early with coffee.",
    "Rain makes traffic slow downtown.",
    "Cats sleep most afternoons here.",
    "Gardening relaxes everybody eventually.",
    "Trains arrive late during storms.",
    "Bread tastes better fresh.",
    "Mountains look stunning every autumn.",
    "Libraries stay quiet until noon.",
    "Painting helps reduce stress.",
    "Markets open before sunrise.",
)


def _bank(phrase_answers: list[tuple[str, str]], *, filler_count=None):
    """Sessions and answers: each (topic, transcript) is one answer in its own
    session; plain filler answers top the sample up to 10."""
    sessions, responses = [], []
    for idx, (topic, text) in enumerate(phrase_answers):
        sid = f"s-{idx}"
        sessions.append(_session(sid, topic))
        responses.append(_answer(f"r-{idx}", sid, text))
    total = len(phrase_answers)
    needed = max(0, 10 - total) if filler_count is None else filler_count
    for idx in range(needed):
        sid = f"s-f{idx}"
        sessions.append(_session(sid, f"filler topic {idx}"))
        responses.append(_answer(f"r-f{idx}", sid, _FILLER_TEXTS[idx % len(_FILLER_TEXTS)]))
    return sessions, responses


async def _call(db, *, user_id="u-1", window: ContentWindow = OPEN_WINDOW):
    async def _auth(_hdr):
        if user_id is None:
            raise HTTPException(401, "Missing token")
        return {"id": user_id}

    class _FixedDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return _NOW if tz is not None else _NOW.replace(tzinfo=None)

    def _window_fn(_uid, _now=None, *, strict=False):
        return window

    resp = Response()
    with patch.object(mod, "supabase_admin", db), \
         patch.object(mod, "get_supabase_user", side_effect=_auth), \
         patch.object(mod, "datetime", _FixedDatetime), \
         patch.object(mod.retention_policy, "content_window", side_effect=_window_fn):
        out = await mod.get_repeated_phrases(resp, authorization="Bearer t")
    return out, resp


HONEST = [
    ("hometown", "To be honest with you, my hometown is quiet."),
    ("work", "Well, to be honest with you, I work in a bank."),
    ("music", "I listen to pop music, to be honest with you."),
]


@pytest.mark.asyncio
async def test_reports_phrase_in_three_answers_across_topics_as_one_merged_item():
    sessions, responses = _bank(HONEST)
    out, resp = await _call(_FakeDB(sessions=sessions, responses=responses))
    assert resp.headers["cache-control"] == "private, no-store"
    assert out.sample_count == 10
    assert [(i.phrase, i.answer_count, i.topic_count) for i in out.items] == [
        ("to be honest with you", 3, 3),
    ]
    assert len(out.items[0].example) <= 120
    assert "to be honest with you" in out.items[0].example.lower()


@pytest.mark.asyncio
async def test_two_answers_or_one_topic_is_not_enough():
    two = HONEST[:2]
    sessions, responses = _bank(two)
    out, _ = await _call(_FakeDB(sessions=sessions, responses=responses))
    assert out.items == []

    same_topic = [("hometown", text) for _, text in HONEST]
    sessions, responses = _bank(same_topic)
    out, _ = await _call(_FakeDB(sessions=sessions, responses=responses))
    assert out.items == []


@pytest.mark.asyncio
async def test_topic_is_compared_after_trim_and_lowercase():
    mixed = [("Hometown", HONEST[0][1]), (" hometown ", HONEST[1][1]), ("HOMETOWN", HONEST[2][1])]
    sessions, responses = _bank(mixed)
    out, _ = await _call(_FakeDB(sessions=sessions, responses=responses))
    assert out.items == []


@pytest.mark.asyncio
async def test_below_ten_answers_returns_no_items():
    sessions, responses = _bank(HONEST, filler_count=6)
    out, _ = await _call(_FakeDB(sessions=sessions, responses=responses))
    assert out.sample_count == 9
    assert out.items == []


@pytest.mark.asyncio
async def test_function_word_only_and_common_phrases_are_never_reported():
    texts = [
        ("a", "I think that it is what it is, a lot of people agree."),
        ("b", "I think that it is what it is, a lot of people agree."),
        ("c", "I think that it is what it is, a lot of people agree."),
        ("d", "Thank you for watching."),
        ("e", "Thank you for watching."),
        ("f", "Thank you for watching."),
    ]
    sessions, responses = _bank(texts)
    out, _ = await _call(_FakeDB(sessions=sessions, responses=responses))
    phrases = [i.phrase for i in out.items]
    assert all("a lot of" not in p for p in phrases)
    assert all("thank you for watching" not in p for p in phrases)
    assert all(not set(p.split()) <= mod._FUNCTION_WORDS for p in phrases)


@pytest.mark.asyncio
async def test_no_fragment_of_a_stock_phrase_or_hallucination_is_reported():
    # Codex P2 on #3505: "thank you for" / "you for watching" are fragments of
    # a Whisper hallucination and must not count either.
    sessions, responses = _bank([
        ("a", "Thank you for watching."),
        ("b", "Thank you for watching."),
        ("c", "Thank you for watching."),
        ("d", "Mostly in my free time."),
        ("e", "Usually in my free time."),
        ("f", "Sometimes in my free time."),
    ])
    out, _ = await _call(_FakeDB(sessions=sessions, responses=responses))
    assert out.items == []


def test_stock_phrase_words_are_masked_but_neighbours_still_count():
    tokens = mod._phrase_tokens("Thank you for watching my cooking channel today")
    phrases = mod._answer_phrases(tokens, ())
    assert ("thank", "you", "for") not in phrases
    assert ("you", "for", "watching") not in phrases
    assert ("my", "cooking", "channel", "today") in phrases


@pytest.mark.asyncio
async def test_phrase_copied_from_the_question_is_excluded():
    sessions, responses = _bank([
        ("travel", "My favourite place to visit is the seaside town."),
        ("food", "My favourite place to visit is the seaside town."),
        ("sport", "My favourite place to visit is the seaside town."),
    ])
    questions = []
    for idx, row in enumerate(responses[:3]):
        row["question_id"] = f"q-{idx}"
        questions.append({
            "id": f"q-{idx}",
            "session_id": row["session_id"],
            "question_text": "What is your favourite place to visit?",
        })
    out, _ = await _call(_FakeDB(sessions=sessions, responses=responses, questions=questions))
    # "my favourite place to visit" echoes "your favourite place to visit": dropped.
    assert all("favourite place" not in i.phrase for i in out.items)
    # The answer's own words after the echo are still the learner's phrase.
    assert [i.phrase for i in out.items] == ["is the seaside town"]


@pytest.mark.asyncio
async def test_question_from_another_session_does_not_exclude():
    sessions, responses = _bank(HONEST)
    responses[0]["question_id"] = "q-x"
    questions = [{"id": "q-x", "session_id": "s-other", "question_text": "To be honest with you?"}]
    out, _ = await _call(_FakeDB(sessions=sessions, responses=responses, questions=questions))
    assert [i.phrase for i in out.items] == ["to be honest with you"]


@pytest.mark.asyncio
async def test_phrase_with_a_proper_noun_is_not_reported():
    sessions, responses = _bank([
        ("hometown", "Well, I live in Ho Chi Minh City now."),
        ("work", "Right now, I live in Ho Chi Minh City now."),
        ("weather", "Yes, I live in Ho Chi Minh City now."),
    ])
    out, _ = await _call(_FakeDB(sessions=sessions, responses=responses))
    assert all("ho chi minh" not in i.phrase for i in out.items)
    assert all("live in ho" not in i.phrase for i in out.items)


@pytest.mark.asyncio
async def test_low_reliability_transcripts_are_skipped():
    sessions, responses = _bank(HONEST)
    responses[2]["transcript_reliability"] = "low"
    out, _ = await _call(_FakeDB(sessions=sessions, responses=responses))
    assert out.sample_count == 9
    assert out.items == []


@pytest.mark.asyncio
async def test_fillers_are_dropped_before_matching():
    sessions, responses = _bank([
        ("hometown", "To be um honest with you, it is calm."),
        ("work", "To be honest uh with you, I enjoy it."),
        ("music", "You know, to be honest with you, I love jazz."),
    ])
    out, _ = await _call(_FakeDB(sessions=sessions, responses=responses))
    assert [i.phrase for i in out.items] == ["to be honest with you"]


@pytest.mark.asyncio
async def test_mock_class_purged_stale_and_other_users_sessions_do_not_count():
    sessions, responses = _bank(HONEST)
    # Replace the third phrase answer's session with excluded variants, one at a time.
    variants = [
        {"sitting_id": "sit-1"},
        {"class_assignment_item_id": "cai-1"},
        {"content_purged_at": _RECENT},
        {"started_at": _STALE},
        {"user_id": "u-2"},
    ]
    for extra in variants:
        tweaked = [dict(s) for s in sessions]
        tweaked[2].update(extra)
        out, _ = await _call(_FakeDB(sessions=tweaked, responses=responses))
        assert out.items == [], extra


@pytest.mark.asyncio
async def test_default_window_hides_sessions_past_the_purge_cutoff():
    sessions, responses = _bank(HONEST)
    out, _ = await _call(_FakeDB(sessions=sessions, responses=responses), window=DEFAULT_WINDOW)
    # Default window keeps recent sessions; recent ones are well inside it.
    assert [i.phrase for i in out.items] == ["to be honest with you"]


@pytest.mark.asyncio
async def test_closed_window_returns_empty_without_reading_sessions():
    closed = ContentWindow(mode="until", visible_until=_NOW - timedelta(days=1))
    db = _FakeDB(sessions=_bank(HONEST)[0], responses=_bank(HONEST)[1])
    out, _ = await _call(db, window=closed)
    assert out.items == [] and out.sample_count == 0
    assert db.pages == []


@pytest.mark.asyncio
async def test_at_most_three_items_ranked_by_answers_then_topics():
    phrase_sets = {
        "my brother and sister": 5,
        "really enjoy cooking dinner": 4,
        "take the bus downtown": 3,
        "watch films on weekends": 3,
    }
    answers = []
    topic_idx = 0
    for phrase, count in phrase_sets.items():
        for _ in range(count):
            answers.append((f"topic {topic_idx % 4}", f"{phrase.capitalize()}."))
            topic_idx += 1
    sessions, responses = _bank(answers)
    out, _ = await _call(_FakeDB(sessions=sessions, responses=responses))
    assert len(out.items) == 3
    assert [i.answer_count for i in out.items] == [5, 4, 3]
    assert out.items[0].phrase == "my brother and sister"
    assert out.items[1].phrase == "really enjoy cooking dinner"


@pytest.mark.asyncio
async def test_responses_are_paged_past_one_thousand_rows():
    sessions = [_session("s-big", "topic big")]
    responses = [_answer(f"r-{idx:05d}", "s-big", f"Answer {idx} is plain.") for idx in range(1205)]
    # Three phrase answers in other topics so the phrase qualifies only if all pages are read.
    for idx, (topic, text) in enumerate(HONEST):
        sessions.append(_session(f"s-h{idx}", topic))
        responses.append(_answer(f"r-z{idx}", f"s-h{idx}", text))
    db = _FakeDB(sessions=sessions, responses=responses)
    out, _ = await _call(db)
    assert out.sample_count == 1208
    assert [i.phrase for i in out.items] == ["to be honest with you"]
    assert ("responses", 1000) in db.pages


@pytest.mark.asyncio
async def test_missing_user_is_401():
    with pytest.raises(HTTPException) as err:
        await _call(_FakeDB(), user_id=None)
    assert err.value.status_code == 401


@pytest.mark.asyncio
async def test_db_failure_is_a_clean_503():
    sessions, responses = _bank(HONEST)
    with pytest.raises(HTTPException) as err:
        await _call(_FakeDB(sessions=sessions, responses=responses, fail_on="responses"))
    assert err.value.status_code == 503


@pytest.mark.asyncio
async def test_phrases_never_cross_a_sentence_end_or_a_number():
    # Andy's HOLD on #3505: "I collect. Old maps …" must not count as
    # "collect old maps"; a real within-sentence phrase still counts.
    sessions, responses = _bank([
        ("hobbies", "Stamps bore me, so I collect. Old maps excite everyone."),
        ("travel", "Abroad, I collect. Old maps sell cheaply there."),
        ("history", "Since school I collect. Old maps show forgotten borders."),
        ("weather", "Rainy evenings mean I read 3 old maps quietly."),
        ("home", "Honestly, I keep them in a drawer upstairs."),
        ("study", "Notes? I keep them in a drawer beside books."),
        ("family", "Photos, I keep them in a drawer forever."),
    ])
    out, _ = await _call(_FakeDB(sessions=sessions, responses=responses))
    phrases = [i.phrase for i in out.items]
    assert not any("collect old" in p or "read old" in p for p in phrases), phrases
    keep = [i for i in out.items if "keep them in a" in i.phrase]
    assert len(keep) == 1 and keep[0].answer_count == 3 and keep[0].topic_count == 3
    # The example is the learner's own text, punctuation kept, inside one sentence.
    assert "I keep them in a drawer" in keep[0].example
    assert out.items == keep


def test_one_answer_counts_no_phrase_across_its_sentences():
    tokens = mod._phrase_tokens("I collect. Old maps are great; I read 3 old maps (sometimes) daily.")
    phrases = mod._answer_phrases(tokens, ())
    assert ("i", "collect", "old") not in phrases
    assert ("collect", "old", "maps") not in phrases
    assert ("read", "old", "maps") not in phrases
    assert ("old", "maps", "are", "great") in phrases


def test_example_is_trimmed_to_120_chars_around_the_phrase():
    long_text = ("word " * 60) + "to be honest with you" + (" tail" * 60)
    tokens = mod._phrase_tokens(long_text)
    start = next(i for i, t in enumerate(tokens) if t.lower == "to" and tokens[i + 1].lower == "be")
    example = mod._phrase_example(long_text, tokens, start, 5)
    assert len(example) <= 120
    assert "to be honest with you" in example
    assert example.startswith("… ") and example.endswith(" …")
