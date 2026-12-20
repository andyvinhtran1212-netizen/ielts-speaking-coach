"""COURSE-LABEL-NO-DOUBLE-1 (D-362): no "Khoá Khoá …" in learner letters."""

import json
from pathlib import Path

import pytest

from services import learner_email
from services.course_label import course_label

_CASES = json.loads(
    (Path(__file__).resolve().parents[2] / "frontend" / "tests" / "fixtures" / "course-label-cases.json")
    .read_text(encoding="utf-8")
)["cases"]


@pytest.mark.parametrize("case", _CASES, ids=lambda c: f"{c['title']!r}-{c['capital']}")
def test_shared_cases_match_frontend(case):
    assert course_label(case["title"], capital=case["capital"]) == case["out"]


def _open_alert(title: str) -> learner_email.Email:
    payload = {"product_title": title, "product_slug": "ielts-nen-tang"}
    return learner_email.render("course_open_alert", payload, {"display_name": "An", "email": "a@example.com"})


@pytest.mark.parametrize("title", ["Khoá IELTS Nền tảng", "Khóa IELTS Nền tảng"])
def test_open_alert_never_doubles_the_word(title):
    mail = _open_alert(title)
    text = f"{mail.subject}\n{mail.text}".lower()
    assert "khoá khoá" not in text and "khoá khóa" not in text
    assert mail.subject.startswith(title)
    assert f"khi {title} mở" in mail.text
    assert f"cho {title}." in mail.text


def test_open_alert_adds_the_word_to_a_plain_title():
    mail = _open_alert("IELTS Nền tảng")
    assert mail.subject.startswith("Khoá IELTS Nền tảng đã mở đăng ký")
    assert "khi khoá IELTS Nền tảng mở" in mail.text
    assert "cho khoá IELTS Nền tảng." in mail.text
