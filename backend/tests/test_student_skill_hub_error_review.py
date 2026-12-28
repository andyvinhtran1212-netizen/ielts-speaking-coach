"""SPEAKING-HUB-ERROR-REVIEW-1 (0063 FR-113): the Speaking hub suggests the learner's top repeated error."""
from datetime import timedelta

import pytest

from services import student_skill_hub as hub
from services import student_today as st
from services import grammar_content
from tests.test_student_skill_hub import _DB, NOW, UID, _base_tables, _run, wire  # noqa: F401

ERROR = {"label": "Mạo từ", "count": 2, "of": 5, "review_href": "/grammar/nouns/articles", "total_errors": 1}


def _reviews(out):
    return [s for s in out["suggestions"] if s["kind"] == "error_review"]


def test_same_article_and_numbers_as_today(wire, monkeypatch):
    slug = "articles"
    monkeypatch.setattr(grammar_content.grammar_service, "get_article_by_slug",
                        lambda s: {"title": "Mạo từ", "category": "nouns"} if s == slug else None)
    tables = _base_tables()
    tables["grammar_recommendations"] = [
        {"id": f"g{i}", "user_id": UID, "recommended_slug": slug, "session_id": f"s{i % 2}",
         "response_id": f"r{i}", "created_at": (NOW - timedelta(days=3, hours=i)).isoformat()} for i in range(4)]
    db = _DB(tables)
    today = st._run_with_today_context(db, NOW, lambda: st._safe_repeat_error(UID))
    assert today and today["count"] == 2
    assert _reviews(_run(db, "speaking")) == [{
        "kind": "error_review", "title": "Ôn lại: Mạo từ",
        "why": f"Gặp ở 2 trên {today['of']} bài gần đây", "href": today["review_href"]}]


@pytest.mark.parametrize("skill", ["writing", "listening", "reading"])
def test_other_skills_never_read_the_source(wire, monkeypatch, skill):
    monkeypatch.setattr(st, "_repeat_error_for", lambda _u: pytest.fail("read"))
    assert _reviews(_run(_DB(_base_tables()), skill)) == []


@pytest.mark.parametrize("value", [None, {**ERROR, "review_href": None}, RuntimeError("db")])
def test_nothing_to_review_or_a_failed_read_hides_only_this_item(wire, monkeypatch, value):
    def source(_user):
        if isinstance(value, Exception):
            raise value
        return value
    monkeypatch.setattr(st, "_repeat_error_for", source)
    out = _run(_DB(_base_tables()), "speaking")
    assert _reviews(out) == [] and out["degraded"] == []


def test_class_work_comes_first_and_the_cap_holds():
    work = [{"kind": "assigned", "title": str(i), "why": "", "href": "/my-class"} for i in range(3)]
    item, least = hub._error_review(ERROR), {"kind": "least_practised"}
    kinds = lambda n: [s["kind"] for s in hub.build_suggestions(  # noqa: E731
        course_lesson=None, assigned=work[:n], error_review=item, least_practised=least)]
    assert kinds(3) == ["assigned"] * 3
    assert kinds(1) == ["assigned", "error_review", "least_practised"]
