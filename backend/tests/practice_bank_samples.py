"""Invented practice banks with the shape of the private ones.

The real Speaking bank, Writing batches and Vocab pilot live in the private
content repo (docs/PRIVATE_CONTENT.md). These builders give the importers the
same structure with made-up text.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

CURRENT = {"source_window": "September 2026 to April 2027", "window_start": "2026-09-01",
           "window_end": "2027-04-30", "window_kind": "dated"}
EXPIRED = {"source_window": "January to August 2026", "window_start": "2026-01-01",
           "window_end": "2026-08-31", "window_kind": "dated"}
EVERGREEN = {"source_window": "Always in use", "window_start": None, "window_end": None,
             "window_kind": "evergreen"}


# ── Speaking ──────────────────────────────────────────────────────────

def _list_topic(source_id: str, title: str, window: dict, count: int) -> dict:
    part = int(source_id[1])
    return {"source_id": source_id, "part": part, "title": title, **window, "questions": [
        {"part": part, "question_text": f"Sample question {n} about {title.lower()}?",
         "question_type": "", "order_num": n} for n in range(1, count + 1)]}


def _cue_card(source_id: str, title: str, window: dict) -> dict:
    return {"source_id": source_id, "part": 2, "title": title, **window, "questions": [
        {"part": 2, "question_text": f"Describe {title.lower()}", "question_type": "cuecard", "order_num": 1,
         "cue_card_bullets": ["what it is", "when you saw it", "who was with you"],
         "cue_card_reflection": "and explain how you felt about it."},
        {"part": 3, "question_text": f"Would you talk about {title.lower()} again?",
         "question_type": "rounding_off", "order_num": 2},
        {"part": 3, "question_text": "Do your friends agree with you?",
         "question_type": "rounding_off", "order_num": 3},
    ]}


def speaking_source() -> dict:
    return {
        "schema_version": 1,
        "source_document": "invented-speaking-bank.docx",
        "source_sha256": hashlib.sha256(b"invented speaking bank").hexdigest(),
        "source_window_policy": "Invented dates for tests.",
        "topics": [
            _list_topic("p1-001", "Paper boats", EVERGREEN, 5),
            _list_topic("p1-004", "Garden gates", CURRENT, 7),
            _list_topic("p1-009", "Tin whistles", EXPIRED, 5),
            _cue_card("p2-001", "A lantern shop near a canal", CURRENT),
            _cue_card("p2-055", "A windmill you drew", EXPIRED),
            _list_topic("p3-001", "Village lanterns", CURRENT, 6),
            _list_topic("p3-055", "Old windmills", EXPIRED, 6),
        ],
    }


def speaking_topic(*source_ids: str) -> dict:
    """The source bank reduced to the given topics, in that order."""
    bank = speaking_source()
    rows = {row["source_id"]: row for row in bank["topics"]}
    return {**bank, "topics": [rows[source_id] for source_id in source_ids]}


def editorial_text(part: int) -> str:
    """Reviewed prompts for one part, in the editor's file format."""
    lines = []
    for topic in speaking_source()["topics"]:
        if topic["part"] == part:
            lines += [f"## {topic['source_id']}"]
            lines += [f"- Edited question {n} about {topic['title'].lower()}?" for n in range(1, 5)]
            lines += [""]
    return "\n".join(lines)


# ── Writing ───────────────────────────────────────────────────────────

def _writing_item(key: str, task_type: str, title: str, **extra) -> dict:
    minimum = 250 if task_type == "task2" else 150
    return {"key": key, "task_type": task_type, "title": title, "difficulty": "intermediate",
            "tags": ["sample", key.lower()],
            "prompt_text": f"Invented prompt {key} about {title.lower()}.\n\nWrite at least {minimum} words.",
            "review": {"status": "approved"}, **extra}


def writing_batch(root: Path) -> dict:
    """An invented batch; its two chart files are written under ``root``."""
    (root / "images").mkdir(parents=True, exist_ok=True)

    def chart(name: str) -> dict:
        data = b"\x89PNG\r\n\x1a\n" + name.encode() * 4
        (root / "images" / name).write_bytes(data)
        return {"image": f"images/{name}", "image_sha256": hashlib.sha256(data).hexdigest(),
                "source_data": {"columns": ["Year", "Kites"], "rows": [["2001", 4], ["2002", 9]]},
                "answer_key_draft": "Kites more than doubled."}

    def seed(position: int) -> dict:
        return {"position": position, "prompt_text": f"Invented old seed {position}. Write at least 250 words."}

    return {"schema_version": 1, "batch": "invented-batch", "items": [
        _writing_item("T2-01", "task2", "Kites in public parks", replaces_seed=seed(1)),
        _writing_item("T2-02", "task2", "Paying for village clocks", replaces_seed=seed(2)),
        _writing_item("T2-03", "task2", "Teaching children to whistle", replaces_seed=seed(3)),
        _writing_item("A01", "task1_academic", "Line graph – Kites sold in Sampleford", **chart("A01-kites.png")),
        _writing_item("A11", "task1_academic", "Maps – Sampleford harbour in 2001 and today",
                      legacy_titles=["Maps – Oldname harbour in 2001 and today"], **chart("A11-harbour.png")),
        _writing_item("G01", "task1_general", "GT Letter – Complaint about a kite"),
        _writing_item("G06", "task1_general", "GT Letter – Apologising to a neighbour"),
    ]}


# ── Vocabulary pilot ──────────────────────────────────────────────────

def _vocab_unit(slug: str, noun: str, signal_status: str) -> dict:
    phrase = f"hang a {noun} on"
    sentence = f"Sampleford residents often hang a {noun} on the old harbour gate."

    def task(task_type: str, dimension: str, prompt: str, key: dict, options=()) -> dict:
        return {"task_type": task_type, "dimension": dimension, "prompt": prompt,
                "options": list(options), "explanation_vi": "Giải thích bịa cho test.",
                "answer_key": {"success_vi": "Đúng.", "retry_vi": "Thử lại.", **key}}

    return {
        "unit_slug": slug, "display_headword": phrase, "unit_type": "learning_unit",
        "sense_key": f"attach-{noun}", "construction_key": f"hang-{noun}-on",
        "communicative_function": "describe-a-custom", "context_key": f"sampleford-{noun}",
        "target_level": "B1", "problem_tags": ["missing-preposition"], "learner_tags": ["sample"],
        "speaking_signals": [{
            "signal_code": f"{slug}.wrong-preposition", "status": signal_status,
            "trigger_description": "The learner uses another preposition in this invented phrase.",
            "exclusion_description": "Do not trigger when the preposition is already correct.",
            "reason_vi": "Lý do bịa đủ dài để qua bước kiểm tra độ dài.",
            "match_spec": {"issue_type": "preposition",
                           "original_pattern": rf"\bhang\s+a\s+{noun}\s+(?:to|for)\b",
                           "corrected_pattern": rf"\bhang\s+a\s+{noun}\s+on\b"},
        }],
        "reference_cards": [],
        "content": {
            **{field: f"Nội dung bịa: {field}." for field in (
                "title_vi", "learning_goal_vi", "sense", "construction", "communicative_function",
                "why_vietnamese_learners_struggle", "meaning_vi", "usage_vi", "contrast_vi",
                "production_prompt_vi", "memory_hook_vi")},
            "examples": [{"en": f"Example {n}: {sentence}", "vi": f"Ví dụ bịa {n}."} for n in (1, 2, 3)],
        },
        "sources": [{"title": "Invented dictionary", "url": "https://example.org/dictionary"}],
        "tasks": [
            task("meaning_recall", "meaning_recall", "Chọn câu đúng.",
                 {"accepted": [sentence], "model_answer": sentence},
                 [sentence, f"They hang a {noun} to the gate."]),
            task("error_repair", "usage_control", f"Sửa: They hang a {noun} to the gate.",
                 {"accepted": [sentence], "model_answer": sentence}),
            task("controlled_gap", "usage_control", "They ___ the gate.",
                 {"accepted": [phrase], "model_answer": phrase}),
            task("productive_transfer", "productive_transfer", "Viết một câu về cổng cảng.",
                 {"required_groups": [[f"{noun} on"], ["gate", "harbour"]],
                  "required_frames": [[["hang", "hangs"], [noun], ["on"]]],
                  "maximum_gap_words": 3, "minimum_words": 9, "forbidden": [f"{noun} to"],
                  "model_answer": sentence}),
        ],
    }


def vocab_pilot() -> dict:
    units = [_vocab_unit("hang-a-lantern-on", "lantern", "active"),
             _vocab_unit("hang-a-ribbon-on", "ribbon", "inactive")]
    slugs = [unit["unit_slug"] for unit in units]
    return {
        "schema_version": 1, "pilot": "invented-pilot", "units": units,
        "context_lookup_source_key": "invented_pilot",
        "context_lookups": [
            {"surface_scope": "reading_glossary", "term": unit["display_headword"],
             "unit_slug": unit["unit_slug"], "status": "active",
             "rationale_vi": "Lý do bịa đủ dài để qua bước kiểm tra."} for unit in units],
        "pathways": [{"pathway_slug": "invented-path", "title_vi": "Lộ trình bịa",
                      "description_vi": "Hai đơn vị bịa cho test.", "target_level": "B1",
                      "learner_tags": ["sample"], "units": slugs}],
    }


def write_json(path: Path, payload: dict) -> Path:
    path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    return path
