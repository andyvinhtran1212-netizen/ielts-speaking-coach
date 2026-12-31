"""The rules that guard real lessons, run on invented ones: green as built, and
each break is named by path without quoting the lesson."""
from __future__ import annotations

import json

import pytest

from scripts import private_content_rules as rules
from services import advanced_vocab_service as service
from tests import master30_samples as master30
from tests.advanced_vocab_samples import sample_files, sample_lesson

PATH = "advanced_vocab/ADV-T01.json"


def encode(files: dict) -> dict[str, bytes]:
    return {path: json.dumps(value).encode() for path, value in files.items()}


@pytest.fixture(scope="module")
def package() -> dict[str, bytes]:
    return encode(sample_files())


@pytest.fixture(autouse=True)
def frontend(tmp_path, monkeypatch):
    """Asset files for the first lesson only; other lessons skip that check."""
    monkeypatch.setattr(rules, "FRONTEND_PUBLIC", tmp_path)
    monkeypatch.setattr(rules, "_asset_errors", lambda lesson: iter(()))
    return tmp_path


def _activity(lesson: dict, kind: str) -> dict:
    return next(row for row in lesson["activities"] if row["activity_type"] == kind)


def test_a_complete_package_passes_and_an_absent_group_is_not_a_content_error(package):
    assert rules.check_advanced_vocab(package) == []
    assert rules.check_advanced_vocab({}) == []


def _empty_key(lesson):
    _activity(lesson, "reading_lab")["content"]["solutions"]["3"]["answer"] = ""


def _missing_key(lesson):
    del _activity(lesson, "listening_lab")["content"]["solutions"]["2"]


def _early_key(lesson):
    _activity(lesson, "listening_lab")["reveal_policy"] = "after_submit"


def _editorial(lesson):
    _activity(lesson, "reading_lab")["content"]["question_material"].insert(1, "See the answer key.")


def _answer_in_prompt(lesson):
    for item in lesson["adaptive_quiz"]["items"]:
        if item["input"] == "text":
            item["prompt"] = f"Type {item['accept'][0]}"


def _no_production(lesson):
    word = lesson["vocabulary"][0]["lexeme_id"]
    lesson["adaptive_quiz"]["items"] = [
        row for row in lesson["adaptive_quiz"]["items"] if row.get("lexeme_id") != word or row["input"] != "text"]


def _short_rewrite(lesson):
    _activity(lesson, "controlled_rewrite")["content"]["prompts"].pop()


def _graded_writing(lesson):
    _activity(lesson, "writing_reference")["submittable"] = True


def _no_common_error(lesson):
    lesson["vocabulary"][3]["common_error"] = ""


def _wrong_shape(lesson):
    del _activity(lesson, "writing_reference")["content"]["tasks"]


@pytest.mark.parametrize("break_it, message", [
    (_empty_key, "reading_lab: a question has an empty key"),
    (_missing_key, "listening_lab: questions and keys do not match"),
    (_early_key, "listening_lab: the key must wait for the guided retry"),
    (_editorial, "reading_lab: editorial notes reach the learner"),
    (_answer_in_prompt, "shows its answer in the prompt"),
    (_no_production, "practice: needs one recognition and one production item per word"),
    (_short_rewrite, "controlled_rewrite: needs 20 prompts"),
    (_graded_writing, "writing_reference: must stay reference only"),
    (_no_common_error, "a word has no common error"),
    (_wrong_shape, "a field is missing or has the wrong shape"),
])
def test_each_broken_lesson_is_named(package, break_it, message):
    lesson = json.loads(package[PATH])
    break_it(lesson)

    errors = rules.check_advanced_vocab({**package, PATH: json.dumps(lesson).encode()})

    assert any(error.startswith(f"{PATH}: ") and message in error for error in errors)
    assert all(error.startswith(PATH) for error in errors)
    assert "Invented" not in "".join(errors)


def test_an_edit_without_a_new_checksum_version_and_manifest_row_is_named(package):
    lesson = json.loads(package[PATH])
    lesson["title"] = "Edited"
    edited = {**package, PATH: json.dumps(lesson).encode()}
    assert f"{PATH}: content_checksum does not match the lesson" in rules.check_advanced_vocab(edited)

    lesson["provenance"]["content_checksum"] = service.lesson_content_checksum(lesson)
    assert rules.check_advanced_vocab({**package, PATH: json.dumps(lesson).encode()}) == [
        f"{PATH}: differs from its row in core30-manifest.json",
        f"{PATH}: its frozen version is missing or differs",
    ]


def test_a_lesson_missing_from_the_manifest_is_named(package):
    manifest = json.loads(package["advanced_vocab/core30-manifest.json"])
    manifest["lessons"].pop(0)
    errors = rules.check_advanced_vocab(
        {**package, "advanced_vocab/core30-manifest.json": json.dumps(manifest).encode()})
    assert "advanced_vocab/core30-manifest.json: must list lessons ADV-T01 to ADV-T30" in errors
    assert f"{PATH}: listed in one place only" in errors


def test_every_audio_and_image_file_must_exist(frontend, monkeypatch):
    monkeypatch.undo()
    monkeypatch.setattr(rules, "FRONTEND_PUBLIC", frontend)
    lesson = sample_lesson("ADV-T01")
    assert list(rules._asset_errors(lesson)) == ["52 audio or image file(s) missing under frontend/public"]
    root = frontend / "assets/advanced-vocab/versions/ADV-T01" / lesson["provenance"]["content_checksum"]
    names = [f"vocab/{word['headword'].lower()}{suffix}.mp3" for word in lesson["vocabulary"]
             for suffix in ("", "_example")]
    for name in [*names, "listening/full_test.mp3", "listening/plan.svg", "writing/sample.svg", "writing/sample.png"]:
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_bytes(b"x")
    assert list(rules._asset_errors(lesson)) == []


# MASTER30 packages


@pytest.fixture(scope="module")
def banks() -> dict[str, bytes]:
    return {f"{master30.ROOT}/{name}": data for name, data in master30.package_files().items()}


def test_complete_master30_packages_pass(banks):
    assert rules.check_master30(banks) == []
    assert rules.check_master30({}) == []


@pytest.mark.parametrize("name, refused", [
    ("v1.json", ["v1.json"]), ("v2-review.json", ["v2.json", "v3.json"]), ("v3-exposure.json", ["v3.json"]),
])
def test_a_missing_master30_file_names_the_package_the_server_would_refuse(banks, name, refused):
    kept = {path: data for path, data in banks.items() if path != f"{master30.ROOT}/{name}"}
    errors = rules.check_master30(kept)
    assert [error.split(":")[0] for error in errors] == [f"{master30.ROOT}/{path}" for path in refused]


def test_an_unreviewed_bank_edit_is_refused_without_quoting_it(banks):
    path = f"{master30.ROOT}/v3-banks/M30-B07.jsonl"
    errors = rules.check_master30({**banks, path: banks[path].replace(b"Reference answer.", b"Unreviewed text.")})
    assert errors == [f"{master30.ROOT}/v3.json: the server would refuse this package (ValueError)"]
