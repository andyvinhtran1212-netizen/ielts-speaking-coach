"""Editorial build of the Part 1/3 Speaking bank, on an invented bank.

The real bank and its topic counts are in the private content repo.
"""
from __future__ import annotations

import json
import sys
from datetime import date
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from scripts import build_reviewed_speaking_bank as builder  # noqa: E402
from scripts.import_speaking_bank_admin import import_bank  # noqa: E402
from practice_bank_samples import editorial_text, speaking_source, write_json  # noqa: E402
from test_import_speaking_bank_admin import _Session  # noqa: E402


@pytest.fixture
def bank_dir(tmp_path, monkeypatch):
    prompts = {part: tmp_path / f"part{part}.txt" for part in (1, 3)}
    for part, path in prompts.items():
        path.write_text(editorial_text(part), encoding="utf-8")
    monkeypatch.setattr(builder, "PROMPTS", prompts)
    monkeypatch.setattr(builder, "SOURCE", write_json(tmp_path / "source.json", speaking_source()))
    monkeypatch.setattr(builder, "REVIEWED", tmp_path / "reviewed.json")
    return tmp_path


def test_build_keeps_source_identity_and_replaces_only_part_one_and_three_prompts(bank_dir):
    builder.main()
    source = speaking_source()
    saved = json.loads((bank_dir / "reviewed.json").read_text(encoding="utf-8"))

    assert [topic["source_id"] for topic in saved["topics"]] == [
        topic["source_id"] for topic in source["topics"] if topic["part"] in (1, 3)
    ]
    assert saved["source_sha256"] == source["source_sha256"]
    assert set(saved["editorial_files_sha256"]) == {"part1.txt", "part3.txt"}
    assert all([q["order_num"] for q in topic["questions"]] == [1, 2, 3, 4] for topic in saved["topics"])
    assert all(q["question_text"].startswith("Edited question")
               for topic in saved["topics"] for q in topic["questions"])


def test_build_rejects_a_topic_without_edited_prompts(bank_dir):
    text = editorial_text(1)
    builder.PROMPTS[1].write_text(text[:text.index("## p1-009")], encoding="utf-8")
    with pytest.raises(ValueError, match="missing=\\['p1-009'\\]"):
        builder.main()
    assert not builder.REVIEWED.exists()


def test_all_reviewed_topics_can_be_imported_with_historical_rows_held(bank_dir):
    builder.main()
    bank = json.loads(builder.REVIEWED.read_text(encoding="utf-8"))
    approved = {
        topic["source_id"] for topic in bank["topics"]
        if topic["window_end"] is None or
        topic["window_start"] <= "2026-09-29" <= topic["window_end"]
    }
    session = _Session()

    result = import_bank(session, "https://example.test", bank, parts={1, 3},
                         commit=True, today=date(2026, 9, 29), render_audio=True,
                         approved_source_ids=approved, progress=lambda _: None)

    assert result == {"planned": 5, "created": 5, "questions_added": 20,
                      "activated": 3, "deactivated": 0, "unchanged": 2}
    assert sum(topic["is_active"] for topic in session.topics) == 3
    assert sum(path.endswith("render-audio") for _, path, _ in session.actions) == 12
