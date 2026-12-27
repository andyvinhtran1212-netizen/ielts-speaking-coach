"""READING-EXPLANATION-LANGUAGE-1 part B (preparation): the draft translation
script reads an exported file, calls Claude Sonnet through ai_router (so every
attempt reaches the usage ledger), checks each draft and writes a file. By
default the ledger rows go to a local file and nothing is written to any
database; ``--ledger db`` writes only to the approved host. The model client
and the database clients are faked here."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest

from config import settings
from scripts import translate_reading_explanations as script
from services import ai_failure_log, ai_model_overrides, ai_router, ai_usage_logger


class _FakeClaude:
    def __init__(self, texts):
        self.texts = list(texts)
        self.requests: list[dict] = []
        self.messages = self

    async def create(self, **request):
        self.requests.append(request)
        text = self.texts.pop(0)
        return SimpleNamespace(
            content=[SimpleNamespace(type="text", text=text)], stop_reason="end_turn",
            usage=SimpleNamespace(input_tokens=120, output_tokens=60,
                                  cache_read_input_tokens=0, cache_creation_input_tokens=0),
        )


class _RecordingDb:
    """Stands in for every database client the ledger writers use."""

    def __init__(self):
        self.writes: list[tuple[str, str]] = []

    def table(self, name):
        db = self

        class _Query:
            def _record(self, op):
                db.writes.append((name, op))
                return self

            def insert(self, _row, **_kw):
                return self._record("insert")

            def upsert(self, _row, **_kw):
                return self._record("upsert")

            def execute(self):
                return SimpleNamespace(data=[])

        return _Query()


class _AsyncRecordingDb(_RecordingDb):
    def table(self, name):
        query = super().table(name)

        class _AsyncQuery:
            def insert(self, row, **kw):
                query.insert(row, **kw)
                return self

            def upsert(self, row, **kw):
                query.upsert(row, **kw)
                return self

            async def execute(self):
                return SimpleNamespace(data=[])

        return _AsyncQuery()


@pytest.fixture
def db(monkeypatch):
    """Every DB write the ledger could make, recorded (sync, async and failure log)."""
    sync_db, async_db = _RecordingDb(), _AsyncRecordingDb()
    async_db.writes = sync_db.writes

    async def get_async():
        return async_db

    monkeypatch.setattr(ai_usage_logger, "supabase_admin", sync_db)
    monkeypatch.setattr(ai_usage_logger, "get_supabase_async", get_async)
    monkeypatch.setattr(ai_failure_log, "supabase_admin", sync_db)
    monkeypatch.setattr(settings, "ANTHROPIC_API_KEY", "test-anthropic-key")
    monkeypatch.setattr(settings, "SUPABASE_URL", "https://staging-ref.supabase.co")
    ai_model_overrides.reset()
    yield sync_db.writes
    ai_model_overrides.reset()


def _ledger_rows(out):
    path = out.with_name(out.name + ".ledger.jsonl")
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


def _rows():
    rows = [
        {"id": "q-1", "q_num": 1, "question_type": "true_false_not_given", "answer": {"answer": "TRUE"},
         "explanation": 'Paragraph 2 says "the bread rises overnight", so the answer is TRUE.'},
        {"id": "q-2", "q_num": 2, "question_type": "mcq_single", "answer": {"answer": "B"},
         "explanation": "Đáp án B đúng vì đoạn 3 nói rõ."},
        {"id": "q-3", "q_num": 3, "question_type": "short_answer", "answer": "flour",
         "explanation": "Line 4 mentions flour.", "mock_protected": True},
        {"id": "q-4", "q_num": 4, "question_type": "mcq_single", "answer": {"answer": "C"},
         "explanation": "   "},
        {"id": "q-5", "q_num": 5, "question_type": "mcq_single", "answer": {"answer": "D"},
         "explanation": "Option D matches the 1850s date in paragraph 1."},
    ]
    for row in rows:
        row.setdefault("mock_protected", False)
    return rows


def _write_input(tmp_path, rows):
    path = tmp_path / "export.jsonl"
    path.write_text("\n".join(json.dumps(row, ensure_ascii=False) for row in rows), encoding="utf-8")
    return path


def test_selection_skips_mock_protected_empty_and_already_vietnamese_rows():
    chosen, skipped = script.select_rows(_rows())
    assert [row["id"] for row in chosen] == ["q-1", "q-5"]
    assert skipped == {"already_vietnamese": 1, "mock_protected": 1, "no_explanation": 1}
    chosen, _ = script.select_rows(_rows() + [
        {"id": "q-9", "library": "l3_test", "mock_protected": False, "explanation": "Plain."}])
    assert "q-9" not in [row["id"] for row in chosen]


def test_rows_not_verified_as_outside_mock_exams_are_skipped():
    rows = [
        {"id": "m-1", "explanation": "No metadata at all."},
        {"id": "m-2", "explanation": "Null flag.", "mock_protected": None},
        {"id": "m-3", "explanation": "String flag.", "mock_protected": "false"},
        {"id": "m-4", "explanation": "Verified.", "mock_protected": False},
    ]
    chosen, skipped = script.select_rows(rows)
    assert [row["id"] for row in chosen] == ["m-4"]
    assert skipped == {"mock_unverified": 3}


def test_limit_and_per_type_sampling():
    rows = [{"id": f"t{i}", "question_type": "mcq_single" if i % 2 else "short_answer", "explanation": f"Text {i}.",
             "mock_protected": False} for i in range(6)]
    assert [r["id"] for r in script.select_rows(rows, limit=2)[0]] == ["t0", "t1"]
    assert [r["id"] for r in script.select_rows(rows, per_type=1)[0]] == ["t0", "t1"]


def test_checks_catch_changed_quotes_numbers_answers_and_internal_labels():
    source = 'Paragraph 2 says "the bread rises overnight" in 1850, so the answer is TRUE.'
    good = 'Đoạn 2 viết "the bread rises overnight" vào năm 1850, nên đáp án là TRUE.'
    assert script.check_translation(source, good, {"answer": "TRUE"}) == []
    bad = "Đoạn 2 nói bánh mì nở qua đêm (out-of-scope), nên đáp án là ĐÚNG."
    failures = script.check_translation(source, bad, {"answer": "TRUE"})
    assert "quote_changed:the bread rises overnight" in failures
    assert "number_missing:1850" in failures
    assert "answer_missing:TRUE" in failures
    assert "internal_markup:(out-of-scope)" in failures
    assert script.check_translation("The answer is B.", "The answer is B.", "B") == ["not_vietnamese"]
    assert script.check_translation(source, "Đúng.", "TRUE")[-1].startswith("length_ratio:")
    assert "internal_markup:''" in script.check_translation("Plain text here.", "Câu ''trả lời'' ở đây nhé.", None)


def test_one_letter_answer_is_required_only_when_named_as_an_option():
    # The article "A" is not the answer label A.
    assert script.check_translation("A storm closed the port.", "Một cơn bão đã đóng cửa cảng.", "A") == []
    assert script.check_translation(
        "Option D matches the date.", "Phương án nói đúng ngày tháng.", "D",
    ) == ["answer_missing:D"]


@pytest.mark.parametrize("answer", ["the Red Hills", {"answer": "red hills"}, ["Red Hills"]])
def test_a_word_answer_must_stay_in_english(answer):
    source = "The passage says the invented fox lives in the Red Hills."
    lost = "Bài đọc nói rằng con cáo tưởng tượng sống ở vùng Đồi Đỏ."
    kept = 'Bài đọc nói rằng con cáo tưởng tượng sống ở "Red Hills" (vùng Đồi Đỏ).'
    assert [f.lower() for f in script.check_translation(source, lost, answer)] == ["answer_missing:red hills"]
    assert script.check_translation(source, kept, answer) == []


def test_a_word_answer_absent_from_the_explanation_is_not_required():
    source = "The passage says the invented fox lives in the hills."
    assert script.check_translation(source, "Bài đọc nói rằng con cáo tưởng tượng sống trên đồi.", "hill") == []


@pytest.mark.parametrize("closing", [
    "Vậy đáp án là den.", "Vậy từ cần điền là den.", "Do đó con cáo ở trong hang.", "Câu trả lời là den.",
])
def test_a_closing_line_the_source_does_not_have_is_flagged(closing):
    source = "The passage says the invented fox sleeps in a den."
    draft = 'Bài đọc nói rằng con cáo tưởng tượng ngủ trong "den" (hang).'
    assert script.check_translation(source, draft, "den") == []
    assert script.check_translation(source, f"{draft} {closing}", "den") == ["added_conclusion"]


@pytest.mark.parametrize("ending", ["so the answer is TRUE.", "so TRUE.", "which matches the statement.", "therefore TRUE."])
def test_a_closing_line_the_source_has_is_accepted(ending):
    source = f"The passage says the invented fox sleeps in a den, {ending}"
    draft = "Bài đọc nói rằng con cáo tưởng tượng ngủ trong hang, nên đáp án là TRUE."
    assert script.check_translation(source, draft, "TRUE") == []


def test_gap_means_the_blank_to_fill():
    source = "The gap needs a noun for the place where the invented fox sleeps."
    good = "Chỗ trống cần một danh từ chỉ nơi con cáo tưởng tượng ngủ."
    bad = "Khe hở cần một danh từ chỉ nơi con cáo tưởng tượng ngủ."
    assert script.check_translation(source, good, "den") == []
    assert script.check_translation(source, bad, "den") == ["gap_wording"]


def test_dry_run_makes_no_call_and_writes_nothing(tmp_path, db, capsys):
    out = tmp_path / "out.jsonl"
    client = _FakeClaude([])
    code = script.main(["--input", str(_write_input(tmp_path, _rows())), "--out", str(out), "--dry-run"],
                       client=client, settings_obj=script._ModelSettings(settings))
    assert code == 0
    assert client.requests == [] and db == []
    assert not out.exists() and not out.with_name(out.name + ".ledger.jsonl").exists()
    assert "selected 2 rows" in capsys.readouterr().out


def test_run_writes_drafts_with_checks_and_logs_every_call_on_sonnet(tmp_path, db, capsys):
    out = tmp_path / "out.jsonl"
    client = _FakeClaude([
        json.dumps({"explanation_vi": 'Đoạn 2 viết "the bread rises overnight", nên đáp án là TRUE.'}, ensure_ascii=False),
        json.dumps({"explanation_vi": "Phương án khớp với mốc thời gian ở đoạn 1."}, ensure_ascii=False),
    ])
    code = script.main(["--input", str(_write_input(tmp_path, _rows())), "--out", str(out), "--limit", "5"],
                       client=client, settings_obj=script._ModelSettings(settings))
    assert code == 0
    assert [request["model"] for request in client.requests] == ["claude-sonnet-5-5", "claude-sonnet-5-5"]
    lines = [json.loads(line) for line in out.read_text(encoding="utf-8").splitlines()]
    assert [(row["id"], row["ok"]) for row in lines] == [("q-1", True), ("q-5", False)]
    assert lines[0]["explanation_en"].startswith("Paragraph 2")
    assert set(lines[1]["failures"]) == {"answer_missing:D", "number_missing:1850"}
    assert lines[0]["usage"]["input_tokens"] == 120
    # Default: every ledger row lands in the local file, none in a database.
    ledger = _ledger_rows(out)
    assert [(row["table"], row["feature"], row["model"]) for row in ledger] == [
        ("ai_usage_logs", script.FEATURE, "claude-sonnet-5-5")] * 2
    assert ledger[0]["input_tokens"] == 120 and ledger[0]["output_tokens"] == 60
    assert db == []
    summary = capsys.readouterr().out
    assert "1 ok, 1 need review" in summary
    assert "no database write" in summary


def test_an_unparseable_answer_is_recorded_not_dropped(tmp_path, db):
    out = tmp_path / "out.jsonl"
    client = _FakeClaude(["not json"])
    script.main(["--input", str(_write_input(tmp_path, _rows()[:1])), "--out", str(out), "--limit", "1"],
                client=client, settings_obj=script._ModelSettings(settings))
    [row] = [json.loads(line) for line in out.read_text(encoding="utf-8").splitlines()]
    assert row["ok"] is False and row["failures"] == ["model_error:invalid_json"]
    assert row["explanation_vi"] is None
    # The failed attempt's rows go to the local file too, not the database.
    assert {entry["table"] for entry in _ledger_rows(out)} == {"ai_usage_logs", "ai_provider_failures"}
    assert db == []


def test_refuses_a_haiku_model(tmp_path, db, monkeypatch):
    monkeypatch.setattr(ai_router, "anthropic_model", lambda *_a, **_k: "claude-haiku-5-5")
    client = _FakeClaude(["{}"])
    with pytest.raises(SystemExit, match="refusing model"):
        script.main(["--input", str(_write_input(tmp_path, _rows()[:1])), "--out", str(tmp_path / "o.jsonl"), "--limit", "1"],
                    client=client, settings_obj=script._ModelSettings(settings))
    assert client.requests == []


def test_default_run_never_touches_the_database(monkeypatch, tmp_path, db):
    import database

    class _NoDb:
        def __getattr__(self, name):
            raise AssertionError(f"database access: {name}")

    monkeypatch.setattr(database, "supabase_admin", _NoDb())
    client = _FakeClaude([json.dumps({"explanation_vi": 'Đoạn 2 viết "the bread rises overnight", nên đáp án là TRUE.'}, ensure_ascii=False)])
    out = tmp_path / "o.jsonl"
    assert script.main(["--input", str(_write_input(tmp_path, _rows()[:1])), "--out", str(out), "--limit", "1"],
                       client=client, settings_obj=script._ModelSettings(settings)) == 0
    assert db == []
    assert len(_ledger_rows(out)) == 1
    # The real writers are back after the run.
    assert ai_usage_logger._write.__module__ == "services.ai_usage_logger"
    assert ai_failure_log._insert.__module__ == "services.ai_failure_log"


def test_db_ledger_writes_only_to_the_approved_host(tmp_path, db):
    out = tmp_path / "o.jsonl"
    client = _FakeClaude([json.dumps({"explanation_vi": 'Đoạn 2 viết "the bread rises overnight", nên đáp án là TRUE.'}, ensure_ascii=False)])
    assert script.main(["--input", str(_write_input(tmp_path, _rows()[:1])), "--out", str(out), "--limit", "1",
                        "--ledger", "db", "--allow-ledger-host", "staging-ref.supabase.co"],
                       client=client, settings_obj=script._ModelSettings(settings)) == 0
    assert db == [("ai_usage_logs", "upsert")]
    assert not out.with_name(out.name + ".ledger.jsonl").exists()


@pytest.mark.parametrize("extra", [
    ["--ledger", "db"],
    ["--ledger", "db", "--allow-ledger-host", "prod-ref.supabase.co"],
])
def test_db_ledger_on_an_unapproved_host_stops_before_any_call(tmp_path, db, extra):
    client = _FakeClaude(["{}"])
    with pytest.raises(SystemExit):
        script.main(["--input", str(_write_input(tmp_path, _rows()[:1])), "--out", str(tmp_path / "o.jsonl"), "--limit", "1", *extra],
                    client=client, settings_obj=script._ModelSettings(settings))
    assert client.requests == [] and db == []


def test_a_paid_run_needs_a_spending_bound(tmp_path, db):
    client = _FakeClaude(["{}"])
    with pytest.raises(SystemExit):
        script.main(["--input", str(_write_input(tmp_path, _rows())), "--out", str(tmp_path / "o.jsonl")],
                    client=client, settings_obj=script._ModelSettings(settings))
    assert client.requests == []


def test_max_usd_reserves_each_calls_worst_case_before_sending(tmp_path, db, capsys, monkeypatch):
    # Each call reserves 0.01; the first fake call really costs ~0.001.
    monkeypatch.setattr(script, "worst_case_usd", lambda *_a: 0.01)
    draft = json.dumps({"explanation_vi": 'Đoạn 2 viết "the bread rises overnight", nên đáp án là TRUE.'}, ensure_ascii=False)
    client = _FakeClaude([draft, draft])
    out = tmp_path / "o.jsonl"
    assert script.main(["--input", str(_write_input(tmp_path, _rows())), "--out", str(out), "--max-usd", "0.0105"],
                       client=client, settings_obj=script._ModelSettings(settings)) == 0
    assert len(client.requests) == 1
    assert "would exceed it" in capsys.readouterr().out


def test_a_cap_below_the_first_calls_worst_case_sends_nothing(tmp_path, db, capsys):
    client = _FakeClaude([])
    out = tmp_path / "o.jsonl"
    assert script.main(["--input", str(_write_input(tmp_path, _rows())), "--out", str(out), "--max-usd", "0.0001"],
                       client=client, settings_obj=script._ModelSettings(settings)) == 0
    assert client.requests == [] and db == []
    assert "2 selected rows not sent" in capsys.readouterr().out


def test_worst_case_covers_the_prompt_bytes_and_full_output():
    row = _rows()[0]
    worst = script.worst_case_usd(script.MODEL, row)
    prompt_bytes = len((script.SYSTEM_PROMPT + script.user_prompt(row)).encode("utf-8"))
    assert worst >= script.estimated_usd(script.MODEL, {
        "input_tokens": prompt_bytes, "output_tokens": script.MAX_TOKENS,
        "cache_read_tokens": 0, "cache_write_tokens": 0})


def test_unknown_price_sends_nothing(tmp_path, db, capsys, monkeypatch):
    monkeypatch.setattr(script, "estimated_usd", lambda *_a, **_k: None)
    client = _FakeClaude([])
    script.main(["--input", str(_write_input(tmp_path, _rows())), "--out", str(tmp_path / "o.jsonl"), "--limit", "2"],
                client=client, settings_obj=script._ModelSettings(settings))
    assert client.requests == []
    assert "cost_unknown" in capsys.readouterr().out


@pytest.mark.parametrize("cap", ["nan", "inf", "-1", "0"])
def test_max_usd_must_be_finite_and_positive(tmp_path, cap):
    with pytest.raises(SystemExit):
        script.parse_args(["--input", "x", "--out", str(tmp_path / "o"), "--max-usd", cap])


def test_billed_invalid_answers_count_against_the_cap(tmp_path, db, capsys, monkeypatch):
    # Two invalid-JSON answers, each billed 120 in + 60 out: both must be counted.
    monkeypatch.setattr(script, "worst_case_usd", lambda *_a: 0.0)
    client = _FakeClaude(["not json", "not json"])
    out = tmp_path / "o.jsonl"
    script.main(["--input", str(_write_input(tmp_path, _rows())), "--out", str(out), "--limit", "2"],
                client=client, settings_obj=script._ModelSettings(settings))
    rows = [json.loads(line) for line in out.read_text(encoding="utf-8").splitlines()]
    assert [row["failures"] for row in rows] == [["model_error:invalid_json"]] * 2
    assert rows[0]["usage"]["input_tokens"] == 120
    printed = capsys.readouterr().out
    assert '"input_tokens": 240' in printed and '"output_tokens": 120' in printed
    one_call = script.estimated_usd(script.MODEL, {"input_tokens": 120, "output_tokens": 60,
                                                   "cache_read_tokens": 0, "cache_write_tokens": 0})
    assert f"spend counted against the cap: {2 * one_call:.4f} USD" in printed


def test_decomposed_vietnamese_counts_as_vietnamese():
    import unicodedata
    text = unicodedata.normalize("NFD", "Câu trả lời là B vì bài nói rõ.")
    assert script.has_vietnamese(text)


def test_difficulty_and_max_passages_select_whole_foundation_passages():
    rows = [
        {"id": "a1", "passage_id": "p1", "difficulty_level": "foundation", "explanation": "A1.", "mock_protected": False},
        {"id": "b1", "passage_id": "p2", "difficulty_level": "advanced", "explanation": "B1.", "mock_protected": False},
        {"id": "a2", "passage_id": "p1", "difficulty_level": "foundation", "explanation": "A2.", "mock_protected": False},
        {"id": "c1", "passage_id": "p3", "difficulty_level": "foundation", "explanation": "C1.", "mock_protected": False},
        {"id": "d1", "passage_id": "p4", "difficulty_level": "foundation", "explanation": "D1.", "mock_protected": False},
        {"id": "c2", "passage_id": "p3", "difficulty_level": "foundation", "explanation": "C2.", "mock_protected": False},
        {"id": "e1", "difficulty_level": "foundation", "explanation": "E1.", "mock_protected": False},
        {"id": "f1", "passage_id": "p5", "explanation": "F1.", "mock_protected": False},
    ]
    chosen, skipped = script.select_rows(rows, difficulty="foundation", max_passages=2)
    assert [row["id"] for row in chosen] == ["a1", "a2", "c1", "c2"]
    assert skipped == {"other_difficulty": 2, "beyond_max_passages": 1, "missing_passage_id": 1}


def test_max_passages_must_be_positive(tmp_path):
    with pytest.raises(SystemExit):
        script.parse_args(["--input", "x", "--out", str(tmp_path / "o"), "--dry-run", "--max-passages", "0"])


@pytest.mark.parametrize("english", [
    "Paragraph D says the invented architect Gaudí worked by hand, so the statement does not match.",
    "The passage names Nguyễn as the inventor of the sample machine, which contradicts the statement.",
])
def test_an_accented_name_does_not_make_english_vietnamese(english):
    row = {"id": "r1", "mock_protected": False, "explanation": english}
    assert script.skip_reason(row) is None
    assert "not_vietnamese" in script.check_translation(english, english)


def test_vietnamese_quoting_an_english_sentence_is_still_vietnamese():
    text = 'Đoạn B viết "the sample engine was built in the old harbour before the bridge opened", nên câu này đúng.'
    assert script.skip_reason({"id": "r1", "mock_protected": False, "explanation": text}) == "already_vietnamese"


@pytest.mark.parametrize("ending", ["The answer is B.", "The match is B.", "The answer: B.", "The correct choice must be B."])
def test_a_one_letter_answer_after_a_linking_word_is_required(ending):
    source = f"Paragraph C describes the sample engine. {ending}"
    assert "answer_missing:B" in script.check_translation(source, "Đoạn C tả động cơ mẫu. Đáp án là D.", "B")
    assert "answer_missing:B" not in script.check_translation(source, "Đoạn C tả động cơ mẫu. Đáp án là B.", "B")


def test_the_article_a_after_a_linking_word_is_not_an_answer():
    assert "answer_missing:A" not in script.check_translation(
        "The answer is a sample engine in the harbour.", "Đáp án là một động cơ mẫu ở bến cảng.", "A")


def test_a_usage_task_left_by_another_event_loop_does_not_stop_the_run(tmp_path, db):
    other = asyncio.new_event_loop()
    left = other.create_task(asyncio.sleep(0))
    ai_usage_logger._PENDING_USAGE_TASKS.add(left)
    try:
        out = tmp_path / "out.jsonl"
        client = _FakeClaude([json.dumps({"explanation_vi": "Đoạn 2 nêu ý này, nên đáp án là TRUE."}, ensure_ascii=False)])
        code = script.main(["--input", str(_write_input(tmp_path, _rows())), "--out", str(out), "--limit", "1"],
                           client=client, settings_obj=script._ModelSettings(settings))
        assert code == 0
        assert len(_ledger_rows(out)) == 1
    finally:
        ai_usage_logger._PENDING_USAGE_TASKS.discard(left)
        other.run_until_complete(left)
        other.close()
