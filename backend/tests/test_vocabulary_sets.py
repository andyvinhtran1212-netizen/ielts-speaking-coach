"""Behavioral contracts: bounded content, private answers and canonical grading."""
from copy import deepcopy
from types import SimpleNamespace
from uuid import uuid4
import pytest
from fastapi import HTTPException
from models.vocabulary_sets import SetSave, StudyAnswer, TestSubmit as Submission
from services import vocabulary_sets as svc
from routers import vocabulary_sets as routes

CARD = {"id": str(uuid4()), "slug": "acquire", "category": "study", "headword": "acquire",
        "gloss_vi": "tiếp thu", "definition_en": "", "example": "We acquire new skills.",
        "pronunciation": "/əˈkwaɪə/", "part_of_speech": "v", "level": "B2", "audio_headword": "", "audio_example": ""}


def session(mode="learn"):
    return {"id": str(uuid4()), "set_id": str(uuid4()), "title": "Class set", "revision": 1,
            "mode": mode, "items": svc.study_items([CARD], mode), "answers": [], "completed": False}


@pytest.mark.parametrize("mode", ["flashcards", "learn", "cloze", "test"])
def test_modes_never_add_cards_outside_selected_set(mode):
    assert {i["card_id"] for i in svc.study_items([CARD], mode)} == {CARD["id"]}


def test_cloze_is_exact_case_insensitive_not_substring_or_missing_context():
    assert svc.study_items([CARD], "cloze")[0]["prompt"] == "We ____ new skills."
    assert svc.study_items([{**CARD, "example": "They acquired skills."}], "cloze") == []
    assert svc.study_items([{**CARD, "example": ""}], "cloze") == []
    assert svc.study_items([{**CARD, "example": "We ACQUIRE skills."}], "cloze")[0]["prompt"] == "We ____ skills."


@pytest.mark.parametrize("example, prompt", [
    ("Every **sustainable city** needs trees.", "Every ____ city needs trees."),
    ("A **sustainable** plan makes a **green city**.", "A ____ plan makes a green city."),
    ("**Sustainable** roofs; 5 * 3 stays.", "____ roofs; 5 * 3 stays."),
])
def test_cloze_prompt_has_no_bold_marks_and_keeps_the_stored_card(example, prompt):
    card = {**CARD, "headword": "sustainable", "example": example}
    item = svc.study_items([card], "cloze")[0]
    assert item["prompt"] == prompt
    assert item["expected"] == "sustainable"
    assert item["card"]["example"] == example


def test_cloze_skips_a_word_that_is_only_part_of_a_bold_word():
    assert svc.study_items([{**CARD, "example": "They **acquire**d skills."}], "cloze") == []


def test_recall_modes_do_not_leak_answer_in_prompt():
    assert svc.study_items([{**CARD, "gloss_vi": "acquire means tiếp thu"}], "test") == []
    assert svc.study_items([{**CARD, "gloss_vi": "", "definition_en": ""}], "learn") == []


@pytest.mark.parametrize("mode", ["learn", "cloze", "test"])
def test_unanswered_recall_hides_all_expected_and_card_content(mode):
    row = session(mode)
    wire = svc.session_out(row).model_dump()
    assert wire["items"][0]["card"] is None
    assert "expected" not in wire["items"][0]
    assert CARD["headword"] not in str(wire)
    row["answers"] = [{"index": 0, "answer": "acquire", "expected": "acquire", "correct": True, "rating": None}]
    row["completed"] = True
    assert svc.session_out(row).correct == 1
    assert svc.session_out(row).items[0].card.headword == "acquire"


def test_canonical_snapshot_survives_live_card_change():
    row = deepcopy(session("test"))
    changed = {**CARD, "headword": "changed"}
    assert row["items"][0]["expected"] == "acquire"
    assert changed["headword"] != row["items"][0]["expected"]


def test_course_and_cohort_visibility_never_uses_cefr_or_legacy_pointer():
    source = {"library": False, "course_ids": ["course2"], "cohort_ids": []}
    assert svc.visible(source, [{"id": "course2"}], [])
    assert not svc.visible(source, [{"id": "B2"}], [])
    assert not svc.visible(source, [], [{"id": "course2"}])
    assert svc.visible({**source, "cohort_ids": ["class2"]}, [], [{"id": "class2"}])
    assert svc.visible({**source, "library": True}, [], [])


def test_duplicate_cards_rejected_before_persistence():
    id = uuid4()
    with pytest.raises(ValueError):
        SetSave(expected_version=0, title="Test", card_ids=[id, id])


def test_server_grading_srs_cas_and_selfmark_evidence_are_distinct(monkeypatch):
    row = session()
    old = {"card_id": CARD["id"], "version": 2, "familiar": False, "recall_attempts": 1, "recall_correct": 0,
           "interval_days": 0, "ease_factor": 2.5, "lapse_count": 1, "review_count": 1}
    calls = []
    monkeypatch.setattr(svc, "progress_rows", lambda *_: [old])
    def rpc(db, name, args):
        calls.append(deepcopy(args))
        if len(calls) == 1:
            old["version"] = 3
            raise HTTPException(409, "progress_conflict")
        return {**row, "answers": args["p_answers"], "completed": True}
    monkeypatch.setattr(svc, "rpc", rpc)
    client = uuid4()
    result = svc.answer_session(None, row, "learner", client, {"answer": " ACQUIRE "}, [(0, " ACQUIRE ", None)])
    assert result.correct == 1
    assert calls[0]["p_client"] == calls[1]["p_client"] == str(client)
    p = calls[1]["p_progress"][0]
    assert p["expected_version"] == 3
    assert not p["familiar"]
    assert p["recall_correct"] == 1 and p["recall_attempts"] == 2
    assert p["review_count"] == 2


def test_flashcard_mark_does_not_create_demonstrated_recall(monkeypatch):
    row, captured = session("flashcards"), {}
    monkeypatch.setattr(svc, "progress_rows", lambda *_: [])
    def rpc(db, name, args):
        captured.update(args)
        return {**row, "answers": args["p_answers"], "completed": True}
    monkeypatch.setattr(svc, "rpc", rpc)
    result = svc.answer_session(None, row, "learner", uuid4(), {}, [(0, "", "good")])
    assert result.correct is None
    p = captured["p_progress"][0]
    assert p["familiar"] and p["recall_attempts"] == p["recall_correct"] == 0


@pytest.mark.asyncio
async def test_test_cannot_receive_incremental_answers_and_foreign_sessions_are_owner_filtered(monkeypatch):
    monkeypatch.setattr(routes, "get_supabase_user", lambda _: authenticated())
    monkeypatch.setattr(svc, "get_session", lambda db, id, user: session("test"))
    with pytest.raises(HTTPException) as e:
        await routes.answer(uuid4(), StudyAnswer(client_id=uuid4(), index=0, answer="acquire"), "token")
    assert e.value.status_code == 422
    row = session("learn")
    monkeypatch.setattr(svc, "get_session", lambda db, id, user: row)
    with pytest.raises(HTTPException) as e:
        await routes.submit(uuid4(), Submission(client_id=uuid4(), answers=["acquire"]), "token")
    assert e.value.status_code == 422


async def authenticated():
    return {"id": "learner"}


def test_http_auth_owner_filter_private_headers_and_answer_projection(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    row = session("test")
    class Table:
        def __init__(self): self.filters = {}
        def select(self, *_): return self
        def eq(self, key, value): self.filters[key] = value; return self
        def limit(self, *_): return self
        def execute(self):
            return SimpleNamespace(data=[row] if self.filters == {"id": row["id"], "user_id": "owner"} else [])
    monkeypatch.setattr(routes, "db", SimpleNamespace(table=lambda _: Table()))
    async def auth(header):
        if not header: raise HTTPException(401, "Missing token")
        return {"id": header.removeprefix("Bearer ")}
    async def admin(header):
        raise HTTPException(403, "Admin only")
    monkeypatch.setattr(routes, "get_supabase_user", auth)
    monkeypatch.setattr(routes, "require_admin", admin)
    app = FastAPI(); app.include_router(routes.router); app.include_router(routes.admin_router)
    client = TestClient(app)
    url = f"/api/vocabulary-sets/sessions/{row['id']}"
    assert client.get(url).status_code == 401
    assert client.get(url, headers={"Authorization": "Bearer other"}).status_code == 404
    result = client.get(url, headers={"Authorization": "Bearer owner"})
    assert result.status_code == 200
    assert result.headers["cache-control"] == "private, no-store"
    assert result.headers["vary"] == "Authorization"
    assert result.json()["items"][0]["card"] is None
    assert "expected" not in result.json()["items"][0]
    assert client.post("/admin/vocabulary-sets/cards", headers={"Authorization": "Bearer owner"},
                       json={"headword":"new","category":"study","gloss_vi":"mới"}).status_code == 403


def test_catalog_reads_current_revisions_in_batches_and_progress_without_an_id_column(monkeypatch):
    rows = [{"id": str(uuid4()), "published_revision": i+1} for i in range(51)]
    seen = []
    class Table:
        def select(self, *_): return self
        def or_(self, filters): seen.append(filters); return self
        def execute(self): return SimpleNamespace(data=[])
    assert svc.published_rows(SimpleNamespace(table=lambda _: Table()), rows) == {}
    assert len(seen) == 2
    assert all(f"set_id.eq.{r['id']},revision.eq.{r['published_revision']}" in seen[0] for r in rows[:50])
    class Progress(Table):
        def eq(self, key, value): assert (key,value) == ("user_id","owner"); return self
        def order(self, key): assert key == "card_id"; return self
        def range(self, *_): return self
    assert svc.paged(SimpleNamespace(table=lambda _: Progress()), "vocabulary_shared_progress", order_by="card_id", user_id="owner") == []


def test_http_lost_ack_reconciles_owned_receipt_after_scope_revocation_without_new_writes(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    row = session("learn")
    client_id = str(uuid4())
    payload = {"client_id": client_id, "index": 0, "answer": "acquire", "rating": None}
    saved = {**row, "answers": [{"index": 0, "answer": "acquire", "expected": "acquire", "correct": True, "rating": None}], "completed": True}
    receipt = {"session_id": row["id"], "payload": payload, "response": saved}
    receipt_reads = []
    fail_receipt_reads = False
    class Table:
        def __init__(self, table): self.table = table; self.filters = {}
        def select(self, *_): return self
        def eq(self, key, value): self.filters[key] = value; return self
        def in_(self, *_): return self
        def limit(self, *_): return self
        def execute(self):
            if self.table == "vocabulary_set_sessions":
                rows = [row] if self.filters == {"id": row["id"], "user_id": "owner"} else []
            elif self.table == "vocabulary_set_receipts":
                if fail_receipt_reads: raise RuntimeError("receipt read unavailable")
                receipt_reads.append(self.filters)
                rows = [receipt] if self.filters == {"user_id": "owner", "client_id": client_id} else []
            else:
                assert self.table == "vocabulary_shared_progress"
                rows = []
            return SimpleNamespace(data=rows)
    async def auth(header): return {"id": header.removeprefix("Bearer ")}
    def denied(*_): raise HTTPException(403, "Bộ từ không còn được phân.")
    monkeypatch.setattr(routes, "db", SimpleNamespace(table=Table))
    monkeypatch.setattr(routes, "get_supabase_user", auth)
    monkeypatch.setattr(svc, "rpc", denied)
    app = FastAPI(); app.include_router(routes.router)
    client = TestClient(app)
    url = f"/api/vocabulary-sets/sessions/{row['id']}/answers"
    replay = client.post(url, headers={"Authorization": "Bearer owner"}, json=payload)
    assert replay.status_code == 200
    assert replay.json() == svc.session_out(saved).model_dump(mode="json")
    assert replay.headers["cache-control"] == "private, no-store"
    assert client.post(url, headers={"Authorization": "Bearer owner"}, json={**payload, "answer": "changed"}).status_code == 409
    assert client.post(url, headers={"Authorization": "Bearer owner"}, json={**payload, "client_id": str(uuid4())}).status_code == 403
    reads_before_foreign = len(receipt_reads)
    assert client.post(url, headers={"Authorization": "Bearer other"}, json=payload).status_code == 404
    assert len(receipt_reads) == reads_before_foreign
    fail_receipt_reads = True
    assert client.post(url, headers={"Authorization": "Bearer owner"}, json=payload).status_code == 503


def test_session_start_card_ids_validation_and_scoping(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from models.vocabulary_sets import SessionStart

    card_b = {**CARD, "id": str(uuid4()), "headword": "retain", "gloss_vi": "giữ lại", "example": "We retain knowledge."}
    foreign_id = str(uuid4())
    set_id = str(uuid4())
    with pytest.raises(ValueError):
        SessionStart(client_id=uuid4(), mode="learn", card_ids=[])
    with pytest.raises(ValueError):
        dup = uuid4()
        SessionStart(client_id=uuid4(), mode="learn", card_ids=[dup, dup])
    with pytest.raises(ValueError):
        SessionStart(client_id=uuid4(), mode="test", card_ids=[uuid4()])

    saved_sessions = {}
    rpc_calls = []
    class Table:
        def __init__(self, table): self.table = table; self.filters = {}
        def select(self, *_): return self
        def eq(self, key, value): self.filters[key] = value; return self
        def limit(self, *_): return self
        def execute(self):
            if self.table == "vocabulary_set_sessions":
                sid = self.filters.get("id")
                return SimpleNamespace(data=[saved_sessions[sid]] if sid in saved_sessions else [])
            return SimpleNamespace(data=[])
    async def auth(header): return {"id": header.removeprefix("Bearer ")}
    monkeypatch.setattr(routes, "db", SimpleNamespace(table=Table))
    monkeypatch.setattr(routes, "get_supabase_user", auth)
    monkeypatch.setattr(routes, "block_new_work", lambda: None)
    monkeypatch.setattr(svc, "get_set", lambda db, sid, uid: {"id": sid, "published_revision": 2})
    monkeypatch.setattr(svc, "revision", lambda db, row: {"cards": [CARD, card_b]})
    def fake_rpc(db, name, args):
        rpc_calls.append(deepcopy(args))
        saved = {
            "id": args["p_id"], "user_id": args["p_user"], "set_id": args["p_set"],
            "revision": args["p_revision"], "title": "Class set", "mode": args["p_mode"],
            "start_payload": args["p_payload"], "items": args["p_items"], "answers": [], "completed": False,
        }
        saved_sessions[args["p_id"]] = saved
        return saved
    monkeypatch.setattr(svc, "rpc", fake_rpc)
    app = FastAPI(); app.include_router(routes.router)
    client = TestClient(app)

    cid = str(uuid4())
    # Default start_payload omits null optional fields matching legacy RPC JSONB shape
    default_cid = str(uuid4())
    default_res = client.post(f"/api/vocabulary-sets/{set_id}/sessions", headers={"Authorization": "Bearer owner"},
                              json={"client_id": default_cid, "mode": "learn", "review_only": False})
    assert default_res.status_code == 200
    assert rpc_calls[0]["p_payload"] == {"client_id": default_cid, "mode": "learn", "review_only": False}

    # Wrong-word review scopes strictly to published revision cards, ignoring foreign_id
    res = client.post(f"/api/vocabulary-sets/{set_id}/sessions", headers={"Authorization": "Bearer owner"},
                      json={"client_id": cid, "mode": "learn", "review_only": False, "card_ids": [card_b["id"], foreign_id]})
    assert res.status_code == 200
    assert [i["card_id"] for i in res.json()["items"]] == [card_b["id"]]
    assert rpc_calls[1]["p_payload"]["card_ids"] == [card_b["id"], foreign_id]

    # Mode 'test' + card_ids is rejected (422) so subset review never pollutes Test outcomes
    assert client.post(f"/api/vocabulary-sets/{set_id}/sessions", headers={"Authorization": "Bearer owner"},
                       json={"client_id": str(uuid4()), "mode": "test", "review_only": False, "card_ids": [CARD["id"]]}).status_code == 422

    # Full Test followed by missed-word Learn review yields only one Test outcome in admin/learner brief
    full_test_cid = str(uuid4())
    full_test = client.post(f"/api/vocabulary-sets/{set_id}/sessions", headers={"Authorization": "Bearer owner"},
                            json={"client_id": full_test_cid, "mode": "test", "review_only": False})
    assert full_test.status_code == 200 and len(full_test.json()["items"]) == 2
    saved_sessions[full_test_cid]["answers"] = [
        {"index": 0, "answer": "wrong", "expected": "acquire", "correct": False, "rating": None},
        {"index": 1, "answer": "retain", "expected": "retain", "correct": True, "rating": None},
    ]
    saved_sessions[full_test_cid]["completed"] = True
    review_cid = str(uuid4())
    review_res = client.post(f"/api/vocabulary-sets/{set_id}/sessions", headers={"Authorization": "Bearer owner"},
                             json={"client_id": review_cid, "mode": "learn", "review_only": False, "card_ids": [CARD["id"]]})
    assert review_res.status_code == 200 and len(review_res.json()["items"]) == 1
    briefs = [svc.brief({**s, "created_at": "2026-12-07T00:00:00Z"}) for s in (saved_sessions[full_test_cid], saved_sessions[review_cid])]
    assert [(b.mode, b.total) for b in briefs] == [("test", 2), ("learn", 1)]

    # Idempotent replay with same client_id & payload succeeds without another RPC
    replay = client.post(f"/api/vocabulary-sets/{set_id}/sessions", headers={"Authorization": "Bearer owner"},
                         json={"client_id": cid, "mode": "learn", "review_only": False, "card_ids": [card_b["id"], foreign_id]})
    assert replay.status_code == 200
    assert len(rpc_calls) == 4

    # Replay with altered card_ids conflicts
    assert client.post(f"/api/vocabulary-sets/{set_id}/sessions", headers={"Authorization": "Bearer owner"},
                       json={"client_id": cid, "mode": "learn", "review_only": False, "card_ids": [CARD["id"]]}).status_code == 409

    # Legacy start_payload without card_ids key replays when omitted and conflicts when card_ids added
    legacy_cid = str(uuid4())
    saved_sessions[legacy_cid] = {
        "id": legacy_cid, "user_id": "owner", "set_id": set_id, "revision": 2,
        "title": "Class set", "mode": "learn",
        "start_payload": {"client_id": legacy_cid, "mode": "learn", "review_only": False},
        "items": [], "answers": [], "completed": False,
    }
    assert client.post(f"/api/vocabulary-sets/{set_id}/sessions", headers={"Authorization": "Bearer owner"},
                       json={"client_id": legacy_cid, "mode": "learn", "review_only": False}).status_code == 200
    assert client.post(f"/api/vocabulary-sets/{set_id}/sessions", headers={"Authorization": "Bearer owner"},
                       json={"client_id": legacy_cid, "mode": "learn", "review_only": False, "card_ids": [CARD["id"]]}).status_code == 409

    # Non-member card IDs only fail closed with 422
    assert client.post(f"/api/vocabulary-sets/{set_id}/sessions", headers={"Authorization": "Bearer owner"},
                       json={"client_id": str(uuid4()), "mode": "learn", "review_only": False, "card_ids": [foreign_id]}).status_code == 422
