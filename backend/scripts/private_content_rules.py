"""Rules the real lesson content must meet, one function per group of files.

Public CI only sees invented lessons, so these rules replace the tests that
used to read the real ones. ``publish_private_content --check`` runs them on
the private content folder before anything is uploaded. A rule takes
``{path: bytes}`` and returns messages that name a path and a rule, never the
content. A group that is absent is reported by the manifest comparison.
"""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Iterator

FRONTEND_PUBLIC = Path(__file__).resolve().parents[2] / "frontend" / "public"

_ADVANCED = "advanced_vocab"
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
    if activities["speaking_practice"]["graded_by_default"] is not False:
        yield "speaking_practice: must not be graded by default"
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


def _asset_errors(lesson: dict) -> Iterator[str]:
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
    yield from _asset_errors(lesson)


def check_advanced_vocab(files: dict[str, bytes]) -> list[str]:
    """Every current lesson is complete, and its frozen version is the same file."""
    manifest_path = f"{_ADVANCED}/core30-manifest.json"
    if manifest_path not in files:
        return []
    manifest = json.loads(files[manifest_path])
    errors = []
    listed = {f"{_ADVANCED}/{row['lesson_id']}.json": row for row in manifest["lessons"]}
    present = {path for path in files if re.fullmatch(rf"{_ADVANCED}/ADV-T\d\d\.json", path)}
    expected = {f"{_ADVANCED}/ADV-T{number:02d}.json" for number in range(1, 31)}
    if set(listed) != expected or manifest["lesson_count"] != len(expected):
        errors.append(f"{manifest_path}: must list lessons ADV-T01 to ADV-T30")
    errors += [f"{path}: listed in one place only" for path in sorted(present ^ set(listed))]
    for path in sorted(present & set(listed)):
        lesson, row = json.loads(files[path]), listed[path]
        try:
            errors += [f"{path}: {message}" for message in _lesson_errors(lesson)]
            activities = {a["activity_type"]: a for a in lesson["activities"]}
            counts = {
                "vocabulary_count": len(lesson["vocabulary"]),
                "reading_question_count": len(activities["reading_lab"]["content"]["questions"]),
                "listening_question_count": len(activities["listening_lab"]["content"]["questions"]),
            }
        except (KeyError, TypeError, AttributeError) as exc:
            errors.append(f"{path}: a field is missing or has the wrong shape ({type(exc).__name__})")
            continue
        checksum = lesson["provenance"]["content_checksum"]
        if row["content_checksum"] != checksum or any(row[key] != count for key, count in counts.items()):
            errors.append(f"{path}: differs from its row in core30-manifest.json")
        frozen = files.get(f"{_ADVANCED}/versions/{lesson['lesson_id']}/{checksum}.json")
        if frozen is None or json.loads(frozen) != lesson:
            errors.append(f"{path}: its frozen version is missing or differs")
    return errors


_MASTER30 = "master30-assigned-practice"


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
            read_version(version, read)
        except (ValueError, KeyError, TypeError, AttributeError, OSError) as exc:
            errors.append(f"{_MASTER30}/{version}.json: the server would refuse this package ({type(exc).__name__})")
    return errors
