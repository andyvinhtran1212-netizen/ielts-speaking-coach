"""Shared fixture for submit tests whose paper has no explanation objects.

A submit now reads ``web_explanation_objects`` first and answers 503 when that
read fails (1191), so a test that fakes only the attempt tables must say what
the read returns. Import the fixture into the module to apply it to every test:
``from explanation_rows_fake import paper_without_explanations  # noqa: F401``.
"""
import pytest


@pytest.fixture(autouse=True)
def paper_without_explanations(monkeypatch):
    from services import mock_correction_service

    monkeypatch.setattr(mock_correction_service, "_current_explanation_rows", lambda *_a, **_k: [])
