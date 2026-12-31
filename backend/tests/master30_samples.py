"""Invented MASTER30 packages v1, v2 and v3, for tests of their readers.

Every lesson, question and key is fake. Counts follow the real shape: v1 has
fifteen lessons, v2 thirty lessons of twelve questions, and each v3 bank has 90
multiple-choice questions, ten writing tasks and that lesson's extra tasks.
"""
from __future__ import annotations

import hashlib
import json
from typing import Callable

import pytest

from services import grammar_lesson_content as content
from services import private_content
from services.grammar_lesson_full_content import _sha
from tests.private_content_samples import sample_store_bytes

ROOT = "master30-assigned-practice"
LESSON_IDS = tuple(f"M30-B{number:02d}" for number in range(1, 31))
V1_LESSONS = tuple(f"M30-B{number:02d}" for number in (1, 3, 4, 6, 8, 11, 12, 14, 16, 17, 21, 22, 23, 24, 30))
EXTRAS = {14: 1, 15: 4, 16: 5, 17: 5, 19: 2, 20: 3, 21: 10, 22: 1, 23: 9, 24: 10, 25: 10, 26: 20, 27: 10, 29: 10}


def v1_package() -> dict:
    return {"version": "v1", "lessons": {lesson_id: {
        "focus": "An invented focus", "source_bank_code": "G-SAMPLE",
        "article": {"category": "foundations", "slug": "articles", "title": "Articles"},
        "questions": [{
            "id": f"{lesson_id}-q{number}", "source_qid": f"sample-{number}", "prompt": f"Invented prompt {number}?",
            "options": ["one", "two", "three"], "correct_index": number % 3, "explanation": "Invented note.",
        } for number in range(1, 9)],
    } for lesson_id in V1_LESSONS}}


def v2_package() -> tuple[dict, dict]:
    lessons = {lesson_id: {
        "title": f"Lesson {lesson_id[-2:]}", "focus": "Subject and finite verb",
        "lesson_notes": "Teaching material. " * 100,
        "learning_objectives": ["Identify a finite verb"],
        "coverage_review": "A small formative practice sample.",
        "source_kind": "master30-authored-practice", "article": None,
        "questions": [{
            "id": f"M30P2-{lesson_id[-3:]}-{q:02d}", "prompt": "Choose the finite verb.",
            "options": ["travels", "travelling", "to travel", "a traveller"],
            "correct_index": 0, "explanation": "Travels is a finite verb.",
            "target": "finite verb", "error_tags": ["finite_verb"],
            "distractor_mechanisms": [None, "N1", "N2", "N3"],
            "provenance": {"kind": "newly_authored", "basis": "test fixture"},
        } for q in range(1, 13)],
    } for lesson_id in LESSON_IDS}
    review = {"version": "v2", "decision": "approved", "reviewer_role": "senior_content_gate", "lessons": {
        lesson_id: {"decision": "approved", "content_sha256": content.reviewed_content_sha256(lesson)}
        for lesson_id, lesson in lessons.items()}}
    return {"version": "v2", "lessons": lessons}, review


def bank_rows(number: int) -> list[dict]:
    """One invented v3 bank; every tenth explanation names an option by letter.
    Each trap ends with an internal code, which the learner must not see."""
    prefix, rows = f"B{number:02d}", []
    for i in range(90):
        answer = i % 4
        rows.append({
            "id": f"{prefix}-A1-{i:03d}", "dang": "A1", "de": "Choose the correct form.",
            "pa": ["form a", "form b", "form c", "form d"], "dap_an": answer,
            "bay": ["" if option == answer else f"why {option} (N{option + 1})." for option in range(4)],
            "giai_thich": "Câu A sai." if i % 10 == 0 else "Rule."})
    for i in range(10 + EXTRAS.get(number, 0)):
        row = {"id": f"{prefix}-E1-{i:03d}", "dang": "E1", "de": "Write and explain.", "giai_thich": "Explanation.",
               "yeu_cau_dau_ra": "Two sentences.", "dap_an_mau": "Reference answer.",
               "bien_the_chap_nhan": ["Valid variant."], "tieu_chi": "Meaning and grammar.",
               "tieu_chi_chi_tiet": "Detailed criterion.", "nang_luc_viet": "Accuracy"}
        if i >= 10:
            row["backport_from_tm20"] = True
        rows.append(row)
    return rows


def _json(value) -> bytes:
    return json.dumps(value, ensure_ascii=False).encode("utf-8")


def package_files(bank: Callable[[int], list[dict]] = bank_rows) -> dict[str, bytes]:
    """``{file name: bytes}`` of the whole package folder, reviewed as ``bank`` builds it."""
    v2, v2_review = v2_package()
    files = {"v1.json": _json(v1_package()), "v2.json": _json(v2), "v2-review.json": _json(v2_review)}
    manifest = {"version": "v3", "lessons": {}}
    review = {"version": "v3", "decision": "approved", "reviewer_role": "senior_content_gate", "lessons": {}}
    exposure = {"schema": "master30-source-exposure-v1", "qmatrix_sha256": "f" * 64, "items": {}}
    for number, lesson_id in enumerate(LESSON_IDS, 1):
        rows, name = bank(number), f"v3-banks/{lesson_id}.jsonl"
        files[name] = "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows).encode("utf-8")
        sha, written = hashlib.sha256(files[name]).hexdigest(), len(rows) - 90
        manifest["lessons"][lesson_id] = {
            "source_file": name, "corrected_sha256": sha, "original_sha256": "a" * 64,
            "original_ids_sha256": _sha([row["id"] for row in rows])}
        review["lessons"][lesson_id] = {
            "decision": "approved", "corrected_file_sha256": sha, "canonical_records_sha256": _sha(rows),
            "original_file_sha256": "a" * 64, "ids_and_order_preserved": True, "unresolved_findings": [],
            "item_count": len(rows), "mcq_count": 90, "core_count": 100,
            "written_count": written, "extra_count": len(rows) - 100,
            "read_coverage": {"prompt": len(rows), "mcq_all_four_options_key_and_why_wrong": 90,
                              "written_model_variants_rubric_output": written}}
        for row in rows:
            exposure["items"][row["id"]] = {
                "item_ids": [row["id"]], "stimulus_families": [f"family-{number}"], "parallel_set_ids": []}
    files["v3-exposure.json"] = _json(exposure)
    manifest["exposure_map"] = {"file": "v3-exposure.json",
                                "sha256": hashlib.sha256(files["v3-exposure.json"]).hexdigest()}
    files["v3.json"], files["v3-review.json"] = _json(manifest), _json(review)
    return files


@pytest.fixture(scope="module")
def _sample_banks(tmp_path_factory) -> private_content.PrivateContentStore:
    return sample_store_bytes(tmp_path_factory.mktemp("master30-samples"),
                              {f"{ROOT}/{name}": data for name, data in package_files().items()})


@pytest.fixture
def sample_banks(_sample_banks, monkeypatch):
    """Serve the invented packages instead of the real ones."""
    content.load_version.cache_clear()
    monkeypatch.setattr(private_content, "store", _sample_banks)
    yield _sample_banks
    content.load_version.cache_clear()
