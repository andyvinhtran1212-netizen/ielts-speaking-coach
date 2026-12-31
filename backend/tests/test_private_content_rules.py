"""The rules that guard real lessons, run on invented ones: green as built, and
each break is named by path without quoting the lesson."""
from __future__ import annotations

import json

import pytest

from scripts import private_content_rules as rules
from services import advanced_vocab_service as service
from services import private_content
from tests import listening_80_days_samples as listening
from tests import master30_samples as master30
from tests.advanced_vocab_samples import SOURCE_PACKAGE, sample_files, sample_lesson

PATH = "advanced_vocab/ADV-T01.json"


def encode(files: dict) -> dict[str, bytes]:
    return {path: json.dumps(value).encode() for path, value in files.items()}


@pytest.fixture(scope="module")
def package() -> dict[str, bytes]:
    return encode(sample_files())


@pytest.fixture(autouse=True)
def frontend(tmp_path, monkeypatch, package):
    """A frontend folder with the samples' own checksum table and no asset check."""
    table = tmp_path / "legacy-table.mjs"
    rows = json.loads(package["advanced_vocab/core30-manifest.json"])["lessons"]
    table.write_text("".join(f"  '{row['lesson_id']}': '{row['content_checksum']}',\n" for row in rows))
    monkeypatch.setattr(rules, "FRONTEND_LEGACY_TABLE", table)
    monkeypatch.setattr(rules, "FRONTEND_PUBLIC", tmp_path)
    monkeypatch.setattr(rules, "_asset_errors", lambda lesson, asset_count: iter(()))
    monkeypatch.setattr(rules, "ADVANCED_PACKAGE", SOURCE_PACKAGE)
    monkeypatch.setattr(rules, "ADVANCED_TOTALS", {"reading_questions": 390, "listening_questions": 180, "assets": 1560})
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


def _no_speaking_ladder(lesson):
    _activity(lesson, "speaking_practice")["content"]["blocks"][1:] = []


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
    (_no_speaking_ladder, "speaking_practice: has no Band 6, 7 or 8 line"),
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
    assert "advanced_vocab/core30-manifest.json: must list lessons ADV-T01 to ADV-T30 once each, in order" in errors
    assert f"{PATH}: listed in one place only" in errors


@pytest.mark.parametrize("break_it, message", [
    (lambda m: m["lessons"].append(m["lessons"][-1]), "once each, in order"),
    (lambda m: m["lessons"].reverse(), "once each, in order"),
    (lambda m: m.update(source_package_version="other"), "is not from the reviewed source package"),
    (lambda m: m["lessons"][0].update(common_error_count=23), f"{PATH}: differs from its row"),
    (lambda m: m["lessons"][0].update(asset_count=51), "assets is 1559, expected 1560"),
])
def test_a_broken_manifest_is_named(package, break_it, message):
    path = "advanced_vocab/core30-manifest.json"
    manifest = json.loads(package[path])
    break_it(manifest)
    errors = rules.check_advanced_vocab({**package, path: json.dumps(manifest).encode()})
    assert len(errors) == 1 and message in errors[0], errors


def test_a_collection_with_another_number_of_questions_is_named(monkeypatch, package):
    monkeypatch.setattr(rules, "ADVANCED_TOTALS", {"reading_questions": 391})
    assert rules.check_advanced_vocab(package) == ["advanced_vocab: reading_questions is 390, expected 391"]


def test_a_stale_frontend_checksum_table_is_named(package):
    table = rules.FRONTEND_LEGACY_TABLE
    table.write_text(table.read_text().replace("ADV-T30", "ADV-T29"))
    assert rules.check_advanced_vocab(package) == [
        "advanced_vocab/core30-manifest.json: differs from frontend/tooling/legacy-table.mjs"]


def test_every_audio_and_image_file_must_exist(frontend, monkeypatch):
    monkeypatch.undo()
    monkeypatch.setattr(rules, "FRONTEND_PUBLIC", frontend)
    lesson = sample_lesson("ADV-T01")
    assert list(rules._asset_errors(lesson, 52)) == [
        "52 audio or image file(s) missing under frontend/public",
        "its media folder holds 0 files, core30-manifest.json says 52"]
    root = frontend / "assets/advanced-vocab/versions/ADV-T01" / lesson["provenance"]["content_checksum"]
    names = [f"vocab/{word['headword'].lower()}{suffix}.mp3" for word in lesson["vocabulary"]
             for suffix in ("", "_example")]
    for name in [*names, "listening/full_test.mp3", "listening/plan.svg", "writing/sample.svg", "writing/sample.png"]:
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_bytes(b"x")
    assert list(rules._asset_errors(lesson, 52)) == []
    assert list(rules._asset_errors(lesson, 51)) == ["its media folder holds 52 files, core30-manifest.json says 51"]


# MASTER30 packages


@pytest.fixture(scope="module")
def banks() -> dict[str, bytes]:
    return {f"{master30.ROOT}/{name}": data for name, data in master30.package_files().items()}


@pytest.fixture(autouse=True)
def bank_totals(monkeypatch):
    """The samples name an option by letter in nine questions of each bank."""
    monkeypatch.setattr(rules, "MASTER30_TOTALS",
                        {"questions": 3100, "choice": 2700, "writing": 400, "authored_order": 270,
                         "trap_reasons": 8100})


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


def test_a_reviewed_bank_whose_shown_keys_follow_one_letter_is_named():
    def bank(number):
        rows = master30.bank_rows(number)
        for row in rows[:90] if number == 5 else ():
            row.update(dap_an=0, bay=["", "why 1", "why 2", "why 3"], giai_thich="Câu A đúng.")
        return rows

    files = {f"{master30.ROOT}/{name}": data for name, data in master30.package_files(bank).items()}
    assert rules.check_master30(files) == [
        f"{master30.ROOT}/v3.json: M30-B05: one repeating pattern of letters answers 60% or more of the questions",
        f"{master30.ROOT}/v3.json: authored_order is 351, expected 270"]


def test_a_reviewed_reason_with_two_trap_codes_is_named():
    def bank(number):
        rows = master30.bank_rows(number)
        if number == 5:
            rows[1]["bay"][0] = "why 0 (N1) (N2)."
        return rows

    files = {f"{master30.ROOT}/{name}": data for name, data in master30.package_files(bank).items()}
    assert rules.check_master30(files) == [
        f"{master30.ROOT}/v3.json: B05-A1-001: a learner would see an internal trap code"]


@pytest.fixture
def listening_rules(monkeypatch):
    """Size and ear-checked times belong to the real collection; use the samples' own."""
    monkeypatch.setattr(rules, "LISTENING_TOTALS", {})
    monkeypatch.setattr(rules, "CLIP_LANDMARKS", ((CLIP, 10.0, 10.0, 20.0, 20.1),))
    monkeypatch.setattr(rules, "CLIP_ORDER", ((CLIP, NEXT_CLIP),))
    monkeypatch.setattr(rules, "CLIPS_APART", ((CLIP, NEXT_CLIP, 9.0),))
    monkeypatch.setattr(rules, "UNCUT_CLIPS", (CLIP,))
    monkeypatch.setattr(rules, "SHORT_PHRASE_CLIP", (CLIP, "Đoạn nghe bịa"))
    monkeypatch.setattr(rules, "SOURCE_FIXES", {
        (row["block_id"], row.get("item_id"), row["field"]): rules._fix_digest(row)
        for row in listening.catalogue_files()[FIXES]["overrides"]})


def test_the_listening_catalogues_pass_together_and_leave_the_live_store_alone(listening_rules):
    live = private_content.store
    assert rules.check_listening_80_days(encode(listening.catalogue_files())) == []
    assert rules.check_listening_80_days({}) == []
    assert private_content.store is live


NATIVE, CLIPS = "listening/80-days-native-v1.json", "listening/80-days-original-clips-v1.json"
EXTRA, SOUND = "listening/80-days-supplements-v1.json", "listening/80-days-audio-variants-v1.json"
NOTES, FIXES = "listening/80-days-explanations-v2.json", "listening/80-days-text-overrides-v1.json"
DRAWINGS = "listening/80-days-generated-figures-v1.json"
CLIP, NEXT_CLIP = "80-days:day-01:main:q-06", "80-days:day-01:main:q-07"


def _shown(files, block_id):
    return files[NATIVE]["blocks"][block_id]["presentation"]


def _clip(files, item_id=CLIP):
    return next(row for row in files[CLIPS]["clips"] if row["item_id"] == item_id)


def _move(files, item_id, start, end):
    _clip(files, item_id).update(start=start, end=end, kept_intervals=[[start, end]])


@pytest.mark.parametrize("break_it, message", [
    (lambda f: f.pop(CLIPS), f"{CLIPS}: is missing"),
    (lambda f: f[EXTRA].update(schema="other"), f"{EXTRA}: the server would refuse this file"),
    (lambda f: _shown(f, listening.MAP)["figures"][0].update(svg="<svg/>"), f"{NATIVE}: the server would refuse"),
    (lambda f: f[SOUND].update(days=[{"day": day} for day in range(1, 81)]), "wrong shape"),
    (lambda f: f[NOTES].update(source_manifest_sha256="0" * 64), "different source manifests"),
    (lambda f: f[NATIVE]["days"].pop(), "must cover days 1 to 80"),
    (lambda f: f[NATIVE]["blocks"][listening.TABLE].update(answer="KEEP_OUT"), "holds a protected field"),
    (lambda f: _shown(f, listening.TABLE).update(title="船"), "stray CJK"),
    (lambda f: _shown(f, listening.TABLE)["rows"][0].pop(), f"{listening.TABLE}: a table row"),
    (lambda f: _shown(f, listening.MAP)["figures"][0].update(
        svg=_shown(f, listening.RESOURCE)["figures"][0]["svg"]), f"{listening.MAP}: its generated figure"),
    (lambda f: _shown(f, listening.MAP)["figures"].clear(), "differ from the generated ones"),
    (lambda f: f[NATIVE]["blocks"][listening.TABLE]["practice_question_sha256"].popitem(), "practice bindings"),
    (lambda f: _shown(f, listening.TABLE)["questions"].append(_shown(f, listening.TABLE)["questions"][0]),
     "a question is listed twice"),
    (lambda f: f[EXTRA]["days"][1].update(response_field_count=9), "day 2: question or field count"),
    (lambda f: _shown(f, "80-days:day-73:part-1:block-0").update(text=""), "day 73: needs one mock header"),
    (lambda f: _shown(f, listening.DAY1).update(word_bank=[]), "q-09: has no choices"),
    (lambda f: f[EXTRA]["questions"][0].update(block_id=listening.TABLE), "has no native question"),
    (lambda f: f[CLIPS]["clips"].pop(), "clips do not cover exactly"),
    (lambda f: _clip(f).update(source_sha256="0" * 64), f"{CLIP}: is not bound"),
    (lambda f: _move(f, CLIP, 1.0, 20.0), f"{CLIP}: was cut from the full-day playback"),
    (lambda f: _move(f, CLIP, 10.0, 15.0), f"{CLIP}: no longer matches what was checked by ear"),
    (lambda f: _move(f, NEXT_CLIP, 9.0, 12.0), f"{CLIP}: the clips that follow it are out of order"),
    (lambda f: _move(f, CLIP, 10.0, 23.0), f"{CLIP}: is cut short or runs into the next question"),
    (lambda f: _clip(f).update(duration_seconds=4.0), f"{CLIP}: is cut short or runs into the next question"),
    (lambda f: _clip(f).update(kept_intervals=[[10.0, 12.0], [13.0, 20.0]]), f"{CLIP}: must stay one uncut span"),
    (lambda f: _clip(f).update(note_vi=""), f"{CLIP}: does not say that the phrase is short"),
    (lambda f: _clip(f).update(note_vi="Đoạn nghe bịa, English"), f"{CLIP}: does not say that the phrase is short"),
    (lambda f: f[FIXES]["overrides"][0].update(replace=" other"), "the corrected texts are not the reviewed ones"),
    (lambda f: f[FIXES]["overrides"][0].update(field="description"), "the corrected texts are not the reviewed ones"),
    (lambda f: f[SOUND]["days"][0]["original"].pop("practice"), "wrong shape"),
    (lambda f: f[NOTES]["items"].update({"80-days:day-01:main:q-99": {
        "source_explanation_sha256": "0" * 64, "changes": {}}}), "is not a question of the collection"),
    (lambda f: f[FIXES]["overrides"][0].update(block_id="80-days:day-55:other"), "day 55 keeps"),
    (lambda f: f[FIXES]["overrides"][0].update(block_id="80-days:day-02:other"), "is not a block"),
])
def test_each_listening_break_is_reported_without_quoting_the_content(listening_rules, break_it, message):
    files = listening.catalogue_files()
    break_it(files)
    errors = rules.check_listening_80_days(encode(files))
    assert any(message in error for error in errors), errors
    assert not any(quoted in error for error in errors for quoted in ("KEEP_OUT", "Invented", "船"))


def test_a_collection_of_another_size_is_reported(monkeypatch, listening_rules):
    monkeypatch.setattr(rules, "LISTENING_TOTALS", {"blocks": 1})
    errors = rules.check_listening_80_days(encode(listening.catalogue_files()))
    assert len(errors) == 1 and "blocks is" in errors[0] and "expected 1" in errors[0]
