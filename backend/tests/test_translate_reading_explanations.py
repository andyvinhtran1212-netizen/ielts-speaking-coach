"""READING-EXPLANATION-LANGUAGE-1 part B (preparation): the draft translation
script reads an exported file, calls Claude Sonnet through ai_router (so every
attempt reaches the usage ledger), checks each draft and writes a file. No
database read or write; the model client is faked here."""

from __future__ import annotations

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


@pytest.fixture
def ledger(monkeypatch):
    """Usage-ledger rows the script's calls produce (captured, not inserted)."""
    rows: list[dict] = []

    def capture(coro):
        rows.append(coro.cr_frame.f_locals.get("kwargs", {}))
        coro.close()

    monkeypatch.setattr(ai_usage_logger, "schedule_usage_log", capture)
    monkeypatch.setattr(ai_failure_log, "schedule_usage_log", lambda coro: coro.close())
    monkeypatch.setattr(settings, "ANTHROPIC_API_KEY", "test-anthropic-key")
    ai_model_overrides.reset()
    yield rows
    ai_model_overrides.reset()


def _rows():
    return [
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


def _write_input(tmp_path, rows):
    path = tmp_path / "export.jsonl"
    path.write_text("\n".join(json.dumps(row, ensure_ascii=False) for row in rows), encoding="utf-8")
    return path


def test_selection_skips_mock_protected_empty_and_already_vietnamese_rows():
    chosen, skipped = script.select_rows(_rows())
    assert [row["id"] for row in chosen] == ["q-1", "q-5"]
    assert skipped == {"already_vietnamese": 1, "mock_protected": 1, "no_explanation": 1}
    chosen, _ = script.select_rows(_rows() + [{"id": "q-9", "library": "l3_test", "explanation": "Plain."}])
    assert "q-9" not in [row["id"] for row in chosen]


def test_limit_and_per_type_sampling():
    rows = [{"id": f"t{i}", "question_type": "mcq_single" if i % 2 else "short_answer", "explanation": f"Text {i}."}
            for i in range(6)]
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


def test_dry_run_makes_no_call_and_writes_nothing(tmp_path, ledger, capsys):
    out = tmp_path / "out.jsonl"
    client = _FakeClaude([])
    code = script.main(["--input", str(_write_input(tmp_path, _rows())), "--out", str(out), "--dry-run"],
                       client=client, settings_obj=script._ModelSettings(settings))
    assert code == 0
    assert client.requests == [] and ledger == []
    assert not out.exists()
    assert "selected 2 rows" in capsys.readouterr().out


def test_run_writes_drafts_with_checks_and_logs_every_call_on_sonnet(tmp_path, ledger, capsys):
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
    assert [(row["feature"], row["operation"], row["model"]) for row in ledger] == [
        (script.FEATURE, script.OPERATION, "claude-sonnet-5-5")] * 2
    assert ledger[0]["input_tokens"] == 120 and ledger[0]["output_tokens"] == 60
    summary = capsys.readouterr().out
    assert "1 ok, 1 need review" in summary


def test_an_unparseable_answer_is_recorded_not_dropped(tmp_path, ledger):
    out = tmp_path / "out.jsonl"
    client = _FakeClaude(["not json"])
    script.main(["--input", str(_write_input(tmp_path, _rows()[:1])), "--out", str(out)],
                client=client, settings_obj=script._ModelSettings(settings))
    [row] = [json.loads(line) for line in out.read_text(encoding="utf-8").splitlines()]
    assert row["ok"] is False and row["failures"] == ["model_error:invalid_json"]
    assert row["explanation_vi"] is None


def test_refuses_a_haiku_model(tmp_path, ledger, monkeypatch):
    monkeypatch.setattr(ai_router, "anthropic_model", lambda *_a, **_k: "claude-haiku-5-5")
    client = _FakeClaude(["{}"])
    with pytest.raises(SystemExit, match="refusing model"):
        script.main(["--input", str(_write_input(tmp_path, _rows()[:1])), "--out", str(tmp_path / "o.jsonl")],
                    client=client, settings_obj=script._ModelSettings(settings))
    assert client.requests == []


def test_the_script_never_touches_the_database(monkeypatch, tmp_path, ledger):
    import database

    class _NoDb:
        def __getattr__(self, name):
            raise AssertionError(f"database access: {name}")

    monkeypatch.setattr(database, "supabase_admin", _NoDb())
    client = _FakeClaude([json.dumps({"explanation_vi": 'Đoạn 2 viết "the bread rises overnight", nên đáp án là TRUE.'}, ensure_ascii=False)])
    assert script.main(["--input", str(_write_input(tmp_path, _rows()[:1])), "--out", str(tmp_path / "o.jsonl")],
                       client=client, settings_obj=script._ModelSettings(settings)) == 0
