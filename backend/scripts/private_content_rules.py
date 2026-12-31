"""Rules the real lesson content must meet, one function per group of files.

Public CI only sees invented lessons, so these rules replace the tests that
used to read the real ones. ``publish_private_content --check`` runs them on
the private content folder before anything is uploaded. A rule takes
``{path: bytes}`` and returns messages that name a path and a rule, never the
content. A group that is absent is reported by the manifest comparison.
"""
from __future__ import annotations

import hashlib
import json
import re
from collections import Counter
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Iterator

FRONTEND_PUBLIC = Path(__file__).resolve().parents[2] / "frontend" / "public"
FRONTEND_LEGACY_TABLE = FRONTEND_PUBLIC.parent / "tooling" / "advanced-vocab-legacy-table.mjs"

_ADVANCED = "advanced_vocab"
# What the reviewed 30 lessons hold. A change here is a content decision.
ADVANCED_PACKAGE = "v6-t11-map-locked"
ADVANCED_TOTALS = {"quiz_items": 8090, "reading_questions": 407, "listening_questions": 180, "assets": 1524}
# The line the lesson page turns into an upgrade ladder (buildSpeakingLadders).
_BAND_LINE = re.compile(r"(?:[→↗-]\s*)?Band\s+[678]\s*:\s*\S", flags=re.IGNORECASE)
_EDITORIAL = re.compile(
    r"master\s+answer\s+key|answer\s+key|vocabulary\s+profile|quality\s+checks?|supplement\b|\b\d+[YNT]\s*\(",
    flags=re.IGNORECASE,
)


def _section_errors(lesson: dict) -> Iterator[str]:
    activities = {row["activity_type"]: row for row in lesson["activities"]}
    words = lesson["vocabulary"]
    if len(words) != 24:
        yield "needs 24 words"
    if not all(word["common_error"] for word in words):
        yield "a word has no common error"
    if any((word.get("audio_provenance") or {}).get("engine") != "kokoro" for word in words):
        yield "a word has no Kokoro audio"
    for kind, counts in (("reading_lab", (13, 14)), ("listening_lab", (6,))):
        content = activities[kind]["content"]
        numbers = [str(row["question_number"]) for row in content["questions"]]
        if len(numbers) not in counts:
            yield f"{kind}: unexpected number of questions"
        if len(numbers) != len(set(numbers)) or set(content["solutions"]) != set(numbers):
            yield f"{kind}: questions and keys do not match"
        if any(row.get("answer") in (None, "") for row in content["solutions"].values()):
            yield f"{kind}: a question has an empty key"
    if activities["listening_lab"]["reveal_policy"] != "after_guided_retry":
        yield "listening_lab: the key must wait for the guided retry"
    writing = activities["writing_reference"]
    if writing["submittable"] is not False or writing["grading_policy"] != "none":
        yield "writing_reference: must stay reference only"
    speaking = activities["speaking_practice"]
    if speaking["graded_by_default"] is not False:
        yield "speaking_practice: must not be graded by default"
    if not any(_BAND_LINE.match(str(block.get("text") or "").strip()) for block in speaking["content"]["blocks"]
               if block.get("type") != "heading"):
        yield "speaking_practice: has no Band 6, 7 or 8 line to upgrade"
    tasks = writing["content"]["tasks"]
    if (set(tasks) != {"task_1", "task_2"} or len(tasks["task_1"]["illustrations"]) != 2
            or any(len(task["model_answers"]) != 2 for task in tasks.values())):
        yield "writing_reference: tasks, illustrations or model answers are incomplete"
    for key, heads in (("prompt_analysis", ["(g)", "(h)", "(9)"]), ("outline", ["(c)", "(4)"])):
        found = [head for row in writing["content"][key] for head in heads if row["heading"].startswith(head)]
        if sorted(found) != sorted(heads):
            yield f"writing_reference: {key} does not split into its two tasks"


def _practice_errors(lesson: dict) -> Iterator[str]:
    from services import advanced_vocab_service as service

    try:
        selection = service.practice_selection(lesson)
    except ValueError:
        yield "practice: needs one recognition and one production item per word"
        return
    if (len(selection["practice_1"]), len(selection["practice_2"])) != (28, 20):
        yield "practice: the two stages must hold 28 and 20 items"
    for stage, rows in selection.items():
        ids = [row["item_id"] for row in rows]
        service._public_practice_qids(lesson["lesson_id"], stage, rows, ids)
        for index, row in enumerate(rows):
            public = service._safe_question(row, public_id=service._practice_public_id(stage, index))
            if row.get("input") == "text" and str(row["accept"][0]).casefold() in public["prompt"].casefold():
                yield f"practice: {row['item_id']} shows its answer in the prompt"
    for row in service.build_quiz_rows(lesson):
        if row["answer"] is None and not row["accept"]:
            yield f"practice: {row['qid']} has no key"


def _asset_errors(lesson: dict, asset_count: int) -> Iterator[str]:
    from services import advanced_vocab_service as service

    lesson_id, checksum = lesson["lesson_id"], lesson["provenance"]["content_checksum"]
    listening = next(row for row in lesson["activities"] if row["activity_type"] == "listening_lab")["content"]
    urls = [service._asset_url(lesson_id, word[key], checksum)
            for word in lesson["vocabulary"] for key in ("audio_headword", "audio_example")]
    urls.append(service._asset_url(lesson_id, "full_test.mp3", checksum))
    urls += [service._listening_figure_url(lesson_id, section["figure"], checksum)
             for section in listening.get("sections") or [] if section.get("figure")]
    urls += [service._asset_url(lesson_id, ref, checksum) for ref in lesson["media"]["wt1_illustrations"]]
    missing = sum(1 for url in urls if not url or not (FRONTEND_PUBLIC / url.lstrip("/")).is_file())
    if missing:
        yield f"{missing} audio or image file(s) missing under frontend/public"
    folder = FRONTEND_PUBLIC / "assets" / "advanced-vocab" / "versions" / lesson_id / checksum
    found = sum(1 for path in folder.rglob("*") if path.is_file())
    if found != asset_count or not 49 <= found <= 52:
        yield f"its media folder holds {found} files, core30-manifest.json says {asset_count}"


def _lesson_errors(lesson: dict) -> Iterator[str]:
    from fastapi import HTTPException
    from services import advanced_vocab_service as service

    if service.lesson_content_checksum(lesson) != lesson["provenance"]["content_checksum"]:
        yield "content_checksum does not match the lesson"
    yield from _section_errors(lesson)
    yield from _practice_errors(lesson)
    try:
        parts = service.controlled_rewrite_parts(lesson)
    except HTTPException:
        yield "controlled_rewrite: needs 20 prompts"
    else:
        if not parts["solutions"] or parts["activity"]["completion_policy"] != "required":
            yield "controlled_rewrite: needs a key and must be required"
    reading = service._activity(lesson, "reading_lab")["content"]
    if _EDITORIAL.search("\n".join(service._safe_reading_material(reading.get("question_material")))):
        yield "reading_lab: editorial notes reach the learner"


def _legacy_table() -> dict[str, str]:
    """lesson id -> checksum, as the web server's rewrite table lists them."""
    text = FRONTEND_LEGACY_TABLE.read_text(encoding="utf-8")
    return dict(re.findall(r"'(ADV-T\d\d)': '([0-9a-f]{64})'", text))


def check_advanced_vocab(files: dict[str, bytes]) -> list[str]:
    """Every current lesson is complete, and its frozen version is the same file."""
    manifest_path = f"{_ADVANCED}/core30-manifest.json"
    if manifest_path not in files:
        return []
    manifest = json.loads(files[manifest_path])
    errors, totals = [], Counter()
    listed = {f"{_ADVANCED}/{row['lesson_id']}.json": row for row in manifest["lessons"]}
    present = {path for path in files if re.fullmatch(rf"{_ADVANCED}/ADV-T\d\d\.json", path)}
    expected = {f"{_ADVANCED}/ADV-T{number:02d}.json" for number in range(1, 31)}
    order = [f"{_ADVANCED}/{row['lesson_id']}.json" for row in manifest["lessons"]]
    if order != sorted(expected) or manifest["lesson_count"] != len(expected):
        errors.append(f"{manifest_path}: must list lessons ADV-T01 to ADV-T30 once each, in order")
    if manifest["source_package_version"] != ADVANCED_PACKAGE:
        errors.append(f"{manifest_path}: is not from the reviewed source package")
    if _legacy_table() != {row["lesson_id"]: row["content_checksum"] for row in manifest["lessons"]}:
        errors.append(f"{manifest_path}: differs from frontend/tooling/{FRONTEND_LEGACY_TABLE.name}")
    errors += [f"{path}: listed in one place only" for path in sorted(present ^ set(listed))]
    for path in sorted(present & set(listed)):
        lesson, row = json.loads(files[path]), listed[path]
        try:
            errors += [f"{path}: {message}" for message in _lesson_errors(lesson)]
            activities = {a["activity_type"]: a for a in lesson["activities"]}
            counts = {
                "vocabulary_count": len(lesson["vocabulary"]),
                "common_error_count": sum(1 for word in lesson["vocabulary"] if word["common_error"]),
                "reading_question_count": len(activities["reading_lab"]["content"]["questions"]),
                "listening_question_count": len(activities["listening_lab"]["content"]["questions"]),
            }
            errors += [f"{path}: {message}" for message in _asset_errors(lesson, row["asset_count"])]
            totals.update(quiz_items=len(lesson["adaptive_quiz"]["items"]), assets=row["asset_count"],
                          reading_questions=counts["reading_question_count"],
                          listening_questions=counts["listening_question_count"])
        except (KeyError, TypeError, AttributeError) as exc:
            errors.append(f"{path}: a field is missing or has the wrong shape ({type(exc).__name__})")
            continue
        checksum = lesson["provenance"]["content_checksum"]
        if row["content_checksum"] != checksum or any(row[key] != count for key, count in counts.items()):
            errors.append(f"{path}: differs from its row in core30-manifest.json")
        frozen = files.get(f"{_ADVANCED}/versions/{lesson['lesson_id']}/{checksum}.json")
        if frozen is None or json.loads(frozen) != lesson:
            errors.append(f"{path}: its frozen version is missing or differs")
    if errors:
        return errors  # a lesson that was refused would only throw the totals off
    return [f"{_ADVANCED}: {name} is {totals[name]}, expected {expected}"
            for name, expected in ADVANCED_TOTALS.items() if totals[name] != expected]


_MASTER30 = "master30-assigned-practice"
# "authored_order" counts the choice questions whose text names an option by letter.
MASTER30_TOTALS = {"questions": 3100, "choice": 2700, "writing": 400, "authored_order": 382, "trap_reasons": 8100}
_TRAP_CODE = re.compile(r"\(N[1-6]\)")


def _bank_errors(package: dict) -> Iterator[str]:
    """What the learner sees of the v3 banks: sizes, and no key pattern to tap along."""
    from services.course_option_order import course_option_order, course_question_as_shown
    from services.learner_text_clean import strip_trap_code

    totals: Counter = Counter()
    for lesson_id, lesson in sorted(package["lessons"].items()):
        keys = []
        for record in (question["source_record"] for question in lesson["questions"]):
            totals["questions"] += 1
            if not isinstance(record.get("dap_an"), int):
                totals["writing"] += 1
                continue
            row = {"qid": record["id"], "type": "mcq", "prompt": record["de"], "options": record["pa"],
                   "answer": record["dap_an"], "explain": record["giai_thich"],
                   "why_wrong": {str(i): text for i, text in enumerate(record.get("bay") or []) if text}}
            totals["choice"] += 1
            totals["authored_order"] += course_option_order(row) is None
            totals["trap_reasons"] += len(row["why_wrong"])
            if any(_TRAP_CODE.search(strip_trap_code(text)) for text in row["why_wrong"].values()):
                yield f"{record['id']}: a learner would see an internal trap code"
            keys.append(course_question_as_shown(row)["answer"])
        # The best repeating four-letter pattern takes the commonest key at each place in it.
        best = sum(max(Counter(keys[place::4]).values(), default=0) for place in range(4))
        if best * 5 >= len(keys) * 3:
            yield f"{lesson_id}: one repeating pattern of letters answers 60% or more of the questions"
    for name, expected in MASTER30_TOTALS.items():
        if totals[name] != expected:
            yield f"{name} is {totals[name]}, expected {expected}"


def check_master30(files: dict[str, bytes]) -> list[str]:
    """The live readers accept packages v1, v2 and v3."""
    from services.grammar_lesson_content import read_version

    if not any(path.startswith(f"{_MASTER30}/") for path in files):
        return []

    def read(name: str) -> bytes:
        try:
            return files[f"{_MASTER30}/{name}"]
        except KeyError:
            raise FileNotFoundError(name) from None

    errors = []
    for version in ("v1", "v2", "v3"):
        try:
            package = read_version(version, read)
            if version == "v3":
                errors += [f"{_MASTER30}/v3.json: {message}" for message in _bank_errors(package)]
        except (ValueError, KeyError, TypeError, AttributeError, OSError) as exc:
            errors.append(f"{_MASTER30}/{version}.json: the server would refuse this package ({type(exc).__name__})")
    return errors


_LISTENING = "listening"
# What the reviewed collection holds. A change here is a content decision.
LISTENING_TOTALS = {
    "blocks": 453, "questions": 1676, "multi_field_questions": 12, "fields": 25, "figure_uses": 32,
    "figures": 31, "practice_questions": 1572, "supplements": 104, "clips": 1615, "originals": 69,
    "rewritten_instructions": 3, "next_actions": 43,
}
# Checked by ear against the raw recording: (item, starts no earlier than, starts
# no later than, ends no earlier than, ends before). Seconds; None is unbounded.
CLIP_LANDMARKS = (
    ("80-days:day-01:main:q-15", None, None, 90.94, 98.0),
    ("80-days:day-03:main:q-19", None, 143.4, 186.4, None),
    ("80-days:day-03:main:q-20", None, 155.1, 190.8, None),
    ("80-days:day-11:main:q-01", 8.6, None, None, None),
    ("80-days:day-15:main:q-01", 9.2, None, None, None),
    ("80-days:day-18:main:q-18", None, 130.0, 137.14, None),
    ("80-days:day-20:main:q-02", None, 14.04, 18.3, None),
    ("80-days:day-33:main:q-01", None, None, 42.26, None),
    ("80-days:day-78:main:q-21", None, 572.4, 580.02, None),
)
# Questions spoken one after the other: each clip starts after the previous one starts.
CLIP_ORDER = (tuple(f"80-days:day-02:main:q-{number:02d}" for number in range(1, 7)),)
# (item, next item, seconds): the clip is longer than that and ends before the next one starts.
CLIPS_APART = (("80-days:day-20:main:q-02", "80-days:day-20:main:q-03", 4.5),)
UNCUT_CLIPS = ("80-days:day-01:main:q-15",)  # one span, nothing removed inside
# The original phrase is short on the recording itself, and the learner is told so.
SHORT_PHRASE_CLIP = ("80-days:day-01:main:q-11", "chưa có trọn câu")
_SHORT_NOTE_BANNED = ("English", "Kokoro")
# The only corrected texts, as (block, question, field) -> sha256 of "find\0replace".
SOURCE_FIXES = {
    ("80-days:day-01:part-1:block-2", None, "instruction.source_en"):
        "5bba75f5fc0e35e7727d11a9eb4a88dfa5e9d7d51994fbe2931a3bab1f59fba7",
    ("80-days:day-37:part-1:block-1", "80-days:day-37:main:q-07", "options.D"):
        "231e46bf0541fc1a7ecec18e25c49a8b1c60419da34bc750dc6dc7d23791be2f",
    ("80-days:day-48:resource:part-time-story", None, "description"):
        "713470f3bc65fcba96148d02d197a1b7023088d7bb92c7d7194e79006dc23a6f",
    ("80-days:day-63:story-1", None, "instruction.source_en"):
        "15aa3d60e81c4c61fb18331f09c5f94b5feb5f51518ed1b38db1e4036392473a",
    ("80-days:day-64:story-1", None, "instruction.source_en"):
        "15aa3d60e81c4c61fb18331f09c5f94b5feb5f51518ed1b38db1e4036392473a",
    ("80-days:day-66:story-1", None, "instruction.source_en"):
        "15aa3d60e81c4c61fb18331f09c5f94b5feb5f51518ed1b38db1e4036392473a",
    ("80-days:day-68:story-1", None, "instruction.source_en"):
        "15aa3d60e81c4c61fb18331f09c5f94b5feb5f51518ed1b38db1e4036392473a",
}
_PROTECTED_KEYS = {"answer", "printed_key", "evidence", "explanation", "transcript", "reference_answer", "storage_path"}


@contextmanager
def _served(files: dict[str, bytes]) -> Iterator[None]:
    """Let the live readers read ``files``, so their own validation runs too."""
    from services import private_content

    live = private_content.store
    private_content.store = SimpleNamespace(read_json=lambda path: json.loads(files[path]))
    try:
        yield
    finally:
        private_content.store = live


def _fix_digest(row: dict) -> str:
    return hashlib.sha256(f"{row['find']}\0{row['replace']}".encode()).hexdigest()


def _keys(value) -> Iterator[str]:
    if isinstance(value, dict):
        yield from value
        value = list(value.values())
    if isinstance(value, list):
        for child in value:
            yield from _keys(child)


def _native_errors(content: dict, supplements: dict, drawings: dict) -> Iterator[str]:
    from services.listening_source_text_overrides import CJK

    if content["days"] != list(range(1, 81)):
        yield "must cover days 1 to 80"
    if _PROTECTED_KEYS & set(_keys(content)):
        yield "holds a protected field"
    text = json.dumps(content, ensure_ascii=False)
    if CJK.search(text) or "topsage" in text.lower():
        yield "holds a stray CJK fragment or a watermark"
    extra = {row["item_id"] for row in supplements["questions"]}
    counts, fields, headers, scored, ids, drawn = Counter(), Counter(), {}, [], [], set()
    for block_id, row in content["blocks"].items():
        shown, day = row["presentation"], int(block_id.split(":")[1].removeprefix("day-"))
        if shown["columns"] and any(len(cells) != len(shown["columns"]) for cells in shown["rows"]):
            yield f"{block_id}: a table row does not match its columns"
        if "NUMBER OF QUESTIONS" in shown["text"]:
            headers.setdefault(day, []).append(shown["text"])
        for figure in shown["figures"]:
            drawn.add(figure["figure_id"])
            drawing = drawings["figures"].get(figure["figure_id"])
            if not drawing or hashlib.sha256(figure["svg"].encode()).hexdigest() != drawing["source_svg_sha256"]:
                yield f"{block_id}: its generated figure is missing or was drawn from another version"
        own = {question["item_id"] for question in shown["questions"]}
        ids += [question["item_id"] for question in shown["questions"]]
        practised = set(row.get("practice_question_sha256") or {})
        scored += practised
        if practised != own - extra:
            yield f"{block_id}: practice bindings do not match its questions"
        counts[day] += len(own)
        fields[day] += sum(len(question["fields"]) or 1 for question in shown["questions"])
    if len(ids) != len(set(ids)) or len(scored) != len(set(scored)):
        yield "a question is listed twice"
    if drawn != set(drawings["figures"]):
        yield "the figures shown differ from the generated ones"
    for row in supplements["days"]:
        if (row["source_position_count"], row["response_field_count"]) != (counts[row["day"]], fields[row["day"]]):
            yield f"day {row['day']}: question or field count differs from the supplements file"
    for day in range(71, 81):
        found = headers.get(day, [])
        if (len(found) != 1 or found[0].count("Instructions") != 1 or "different recordings" not in found[0]
                or f"NUMBER OF QUESTIONS: {counts[day]}\n" not in found[0]):
            yield f"day {day}: needs one mock header with the right number of questions"


def _supplement_errors(content: dict, blocks: dict) -> Iterator[str]:
    if len({row["item_id"] for row in content["questions"]}) != len(content["questions"]):
        yield "a question is listed twice"
    for row in content["questions"]:
        shown = blocks.get(row["block_id"], {}).get("presentation", {})
        question = next((q for q in shown.get("questions", ()) if q["item_id"] == row["item_id"]), None)
        if not question or not question["prompt"]:
            yield f"{row['item_id']}: has no native question"
        elif (row["response_type"] in {"single_choice", "multiple_choice", "map_label"}
                and not question["options"] and not shown["word_bank"]):
            yield f"{row['item_id']}: has no choices"


def _clip_errors(content: dict, audio: dict, supplements: dict, ids: set[str]) -> Iterator[str]:
    originals = {row["day"]: row["original"] for row in audio["days"]}
    silent = {row["item_id"] for row in supplements["questions"] if not originals[row["day"]]
              or (originals[row["day"]]["partial"] and not row["part_id"].endswith((":part-1", ":part-2")))}
    clips = {row["item_id"]: row for row in content["clips"]}
    if set(clips) != ids - silent:
        yield "clips do not cover exactly the questions that have an original recording"
    root = f"source-collections/{content['package_id']}/{content['manifest_sha256']}/clips/original-v1"
    spans = {}
    for item_id, row in clips.items():
        spans[item_id] = kept = row.get("kept_intervals") or [[row["start"], row["end"]]]
        original, prefix = originals[row["day"]], f"80-days:day-{row['day']:02d}:"
        if (not original or row["source_sha256"] != original["sha256"]
                or row["storage_path"] != f"{root}/{row['sha256']}.mp3"
                or not 0 <= row["start"] < row["end"] <= original["duration_seconds"] + .05
                or not item_id.startswith(prefix) or not row["part_id"].startswith(prefix)):
            yield f"{item_id}: is not bound to its original recording"
        elif any(not any(first <= start < end <= last for first, last in original["practice"]["kept_intervals"])
                 for start, end in kept):
            yield f"{item_id}: was cut from the full-day playback"
    for item_id, after, by, reaches, before in CLIP_LANDMARKS:
        if not (kept := spans.get(item_id)):
            yield f"{item_id}: a clip checked by ear is missing"
            continue
        start, end = kept[0][0], kept[-1][1]
        if ((after is not None and start < after) or (by is not None and start > by)
                or (reaches is not None and end < reaches) or (before is not None and end >= before)):
            yield f"{item_id}: no longer matches what was checked by ear"
    for order in CLIP_ORDER:
        starts = [spans[item_id][0][0] for item_id in order if item_id in spans]
        if len(starts) != len(order) or any(left >= right for left, right in zip(starts, starts[1:])):
            yield f"{order[0]}: the clips that follow it are out of order"
    for item_id, following, seconds in CLIPS_APART:
        first, second = spans.get(item_id), spans.get(following)
        if (not first or not second or first[-1][1] >= second[0][0]
                or clips[item_id]["duration_seconds"] <= seconds):
            yield f"{item_id}: is cut short or runs into the next question"
    for item_id in UNCUT_CLIPS:
        if len(spans.get(item_id, ())) != 1:
            yield f"{item_id}: must stay one uncut span"
    item_id, words = SHORT_PHRASE_CLIP
    note = clips.get(item_id, {}).get("note_vi", "")
    if words not in note or any(word in note for word in _SHORT_NOTE_BANNED):
        yield f"{item_id}: does not say that the phrase is short"


def check_listening_80_days(files: dict[str, bytes]) -> list[str]:
    """The seven catalogues of the 80-day collection fit each other."""
    from services import (
        listening_source_audio as audio, listening_source_editorial as editorial,
        listening_source_figures as figures, listening_source_native as native,
        listening_source_question_audio as question_audio, listening_source_supplements as supplements,
        listening_source_text_overrides as text_overrides,
    )

    readers = {audio.CATALOG_PATH: audio.audio_catalog, editorial.CONTENT: editorial._revision,
               figures.CONTENT: figures.figure_catalog, native.CONTENT: native.revision,
               question_audio.CONTENT: question_audio.clip_catalog, supplements.CONTENT: supplements.catalog,
               text_overrides.CONTENT: text_overrides.revision}
    if not any(path.startswith(f"{_LISTENING}/80-days-") for path in files):
        return []
    errors = [f"{path}: is missing" for path in readers if path not in files]
    if errors:
        return errors
    with _served(files):
        for path, reader in readers.items():
            try:
                reader.__wrapped__()  # past the cache, which may hold the live files
            except (ValueError, KeyError, TypeError, AttributeError, IndexError, SyntaxError) as exc:
                errors.append(f"{path}: the server would refuse this file ({type(exc).__name__})")
    if errors:
        return errors

    data = {path: json.loads(files[path]) for path in readers}
    sound, notes, drawings, shown, clips, extra, fixes = data.values()
    if len({row.get("source_manifest_sha256", row.get("manifest_sha256")) for row in data.values()}) != 1:
        errors.append(f"{_LISTENING}/80-days: the files belong to different source manifests")
    try:
        questions = [q for row in shown["blocks"].values() for q in row["presentation"]["questions"]]
        ids = {question["item_id"] for question in questions}
        errors += [f"{native.CONTENT}: {message}" for message in _native_errors(shown, extra, drawings)]
        errors += [f"{supplements.CONTENT}: {message}" for message in _supplement_errors(extra, shown["blocks"])]
        errors += [f"{question_audio.CONTENT}: {message}" for message in _clip_errors(clips, sound, extra, ids)]
        for row in sound["days"]:
            original = row["original"]
            if original and not original.get("practice", {}).get("duration_seconds", 1e9) < original["duration_seconds"]:
                errors.append(f"{audio.CATALOG_PATH}: day {row['day']}: has no trimmed playback")
        if set(notes["items"]) - ids:
            errors.append(f"{editorial.CONTENT}: an item is not a question of the collection")
        for row in fixes["overrides"]:
            if row["block_id"] not in shown["blocks"]:
                errors.append(f"{text_overrides.CONTENT}: {row['block_id']}: is not a block of the collection")
            if row["block_id"].startswith("80-days:day-55:"):
                errors.append(f"{text_overrides.CONTENT}: day 55 keeps the printed punctuation")
        found = {(row["block_id"], row.get("item_id"), row["field"]): _fix_digest(row) for row in fixes["overrides"]}
        if found != SOURCE_FIXES:
            errors.append(f"{text_overrides.CONTENT}: the corrected texts are not the reviewed ones")
        totals = {
            "blocks": len(shown["blocks"]), "questions": len(questions),
            "multi_field_questions": sum(1 for q in questions if q["fields"]),
            "fields": sum(len(q["fields"]) for q in questions),
            "figure_uses": sum(len(row["presentation"]["figures"]) for row in shown["blocks"].values()),
            "figures": len(drawings["figures"]),
            "practice_questions": sum(len(row.get("practice_question_sha256") or {}) for row in shown["blocks"].values()),
            "supplements": len(extra["questions"]), "clips": len(clips["clips"]),
            "originals": sum(1 for row in sound["days"] if row["original"]),
            "rewritten_instructions": sum(1 for row in shown["blocks"].values() if row.get("instruction_vi")),
            "next_actions": sum(1 for row in notes["items"].values()
                                if (row["changes"].get("next_action_vi") or "").strip()),
        }
    except (KeyError, TypeError, AttributeError, ValueError, IndexError) as exc:
        return [*errors, f"{_LISTENING}/80-days: a field is missing or has the wrong shape ({type(exc).__name__})"]
    errors += [f"{_LISTENING}/80-days: {name} is {totals[name]}, expected {expected}"
               for name, expected in LISTENING_TOTALS.items() if totals[name] != expected]
    return errors
