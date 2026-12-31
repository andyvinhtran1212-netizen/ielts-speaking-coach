"""A Task 1 key approved after the exam must reach mock essays not graded yet."""
from types import SimpleNamespace

import pytest

from services import essay_service


class _DB:
    def __init__(self, tables):
        self.tables = tables
        self.reads = 0

    def table(self, name):
        self.reads += 1
        return _Q(self.tables.get(name, []))


class _Q:
    def __init__(self, rows):
        self.rows = rows

    def select(self, *_):
        return self

    def limit(self, *_):
        return self

    def eq(self, col, value):
        return _Q([r for r in self.rows if r.get(col) == value])

    def execute(self):
        return SimpleNamespace(data=self.rows)


def _tables(prompt_image="prompts/a.png", essay_image="prompts/a.png", reviewed=True):
    return {
        "writing_assignments": [],
        "writing_essays": [{"id": "e1", "prompt_image_url": "prompts/x.png"},
                           {"id": "e2", "prompt_image_url": essay_image}],
        "mock_exam_sittings": [{"mock_exam_id": "m", "essay_task1_id": "e1", "essay_task2_id": "e2"}],
        "mock_exams": [{"id": "m", "writing_task1_prompt_id": "p1", "writing_task2_prompt_id": "p2"}],
        "writing_prompts": [
            {"id": "p1", "prompt_image_url": "prompts/x.png",
             "prompt_image_analysis": {"overview": "one"}, "prompt_image_analysis_reviewed": True},
            {"id": "p2", "prompt_image_url": prompt_image,
             "prompt_image_analysis": {"overview": "two"}, "prompt_image_analysis_reviewed": reviewed}],
    }


@pytest.mark.parametrize("kwargs, expected", [
    ({}, {"overview": "two"}),
    ({"reviewed": False}, None),
    ({"prompt_image": "prompts/replaced.png"}, None),
    ({"prompt_image": "", "essay_image": ""}, None),
    ({"prompt_image": None, "essay_image": None}, None),
    ({"prompt_image": "prompts/a.png", "essay_image": ""}, None),
    ({"prompt_image": "", "essay_image": "prompts/a.png"}, None),
])
def test_mock_essay_reads_the_key_of_its_own_slot(monkeypatch, caplog, kwargs, expected):
    db = _DB(_tables(**kwargs))
    monkeypatch.setattr(essay_service, "supabase_admin", db)
    monkeypatch.setattr(essay_service.settings, "WRITING_TASK1_FACTS_ENABLED", True)
    essay = {"task_type": "task1_academic", "prompt_image_analysis": None}
    with caplog.at_level("INFO", logger="services.essay_service"):
        got = essay_service.resolve_prompt_facts_for_grading("e2", essay)
    assert got == expected
    fallback_logs = [r for r in caplog.records if "[writing-facts] mock essay fallback" in r.message]
    if expected is not None:
        assert len(fallback_logs) == 1
        assert "essay_id=e2" in fallback_logs[0].message
        assert "prompt_id=p2" in fallback_logs[0].message
        assert "two" not in fallback_logs[0].message
        assert "overview" not in fallback_logs[0].message
    else:
        assert fallback_logs == []


def test_mock_essay_uses_own_task_slot_not_other_slot(monkeypatch):
    monkeypatch.setattr(essay_service, "supabase_admin", _DB(_tables()))
    monkeypatch.setattr(essay_service.settings, "WRITING_TASK1_FACTS_ENABLED", True)
    essay = {"task_type": "task1_academic", "prompt_image_analysis": None}
    assert essay_service.resolve_prompt_facts_for_grading("e1", essay) == {"overview": "one"}
    assert essay_service.resolve_prompt_facts_for_grading("e2", essay) == {"overview": "two"}


def test_mock_essay_matches_canonical_and_raw_storage_url(monkeypatch, caplog):
    from services import writing_image_access as wia

    base = "https://example.supabase.co"
    monkeypatch.setattr(wia.settings, "SUPABASE_URL", base)
    bucket = wia._bucket()
    signed = f"{base}/storage/v1/object/sign/{bucket}/prompts/a.png?token=xyz"
    raw = "prompts/a.png"

    for essay_img, prompt_img in ((signed, raw), (raw, signed)):
        db = _DB(_tables(prompt_image=prompt_img, essay_image=essay_img))
        monkeypatch.setattr(essay_service, "supabase_admin", db)
        monkeypatch.setattr(essay_service.settings, "WRITING_TASK1_FACTS_ENABLED", True)
        caplog.clear()
        with caplog.at_level("INFO", logger="services.essay_service"):
            got = essay_service.resolve_prompt_facts_for_grading(
                "e2", {"task_type": "task1_academic", "prompt_image_analysis": None},
            )
        assert got == {"overview": "two"}
        logs = [r for r in caplog.records if "[writing-facts] mock essay fallback" in r.message]
        assert len(logs) == 1


def test_mock_essay_preserves_existing_snapshot_without_fallback_or_log(monkeypatch, caplog):
    db = _DB(_tables(prompt_image="prompts/replaced.png"))
    monkeypatch.setattr(essay_service, "supabase_admin", db)
    monkeypatch.setattr(essay_service.settings, "WRITING_TASK1_FACTS_ENABLED", True)
    snap = {"overview": "from snapshot"}
    with caplog.at_level("INFO", logger="services.essay_service"):
        got = essay_service.resolve_prompt_facts_for_grading(
            "e2", {"task_type": "task1_academic", "prompt_image_analysis": snap},
        )
    assert got == snap
    assert db.reads == 0
    assert [r for r in caplog.records if "[writing-facts]" in r.message] == []


def test_flag_off_does_zero_reads_and_zero_logs(monkeypatch, caplog):
    db = _DB(_tables())
    monkeypatch.setattr(essay_service, "supabase_admin", db)
    monkeypatch.setattr(essay_service.settings, "WRITING_TASK1_FACTS_ENABLED", False)
    with caplog.at_level("INFO", logger="services.essay_service"):
        got = essay_service.resolve_prompt_facts_for_grading(
            "e2", {"task_type": "task1_academic", "prompt_image_analysis": None},
        )
    assert got is None
    assert db.reads == 0
    assert [r for r in caplog.records if "[writing-facts]" in r.message] == []
