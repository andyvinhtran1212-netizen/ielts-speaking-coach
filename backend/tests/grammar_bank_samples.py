"""Invented grammar quiz banks that stand in for the reviewed ones.

The reviewed banks carry answer keys and live in the private content repo
(docs/PRIVATE_CONTENT.md). The publication service accepts a bank only when its
bytes match an approved hash, and migrations 314 and 339 embed the same hashes.
So for every approved binding this module writes an invented bank with the
approved metadata and question ids, hashes it, and gives tests:

  - ``raw_source(code)``: the Markdown an admin would send;
  - ``install(monkeypatch)``: the service's approved hashes, moved to the samples;
  - ``rebind(sql)``: a migration's embedded hashes, moved the same way.

Whether the real banks match the real hashes is checked by the service itself
on every publication, against the file the admin sends.
"""
from __future__ import annotations

import hashlib
import json
from copy import deepcopy
from functools import lru_cache
from pathlib import Path

import yaml

from services import grammar_quiz_revision_source as source

_REAL = deepcopy(source.REVIEWED_BINDINGS)
_REAL_FOLLOWUP = dict(source.FOLLOWUP_CODES)
_CONTENT = Path(__file__).resolve().parents[1] / "content"
_SKILL = {"text": "production", "choice": "form", "boolean": "recognition"}


def _inputs(entry: dict) -> dict[str, str]:
    """Input type of each question id the approvals of one bank name."""
    fields: dict[str, set[str]] = {}
    for binding in entry["bindings"].values():
        for qid in binding["metadata"]["meta"].get("text_match_by_qid", {}):
            fields.setdefault(qid, set()).add("accept")
        for qid, names in binding["allowed_fields"].items():
            fields.setdefault(qid, set()).update(names)
    return {
        qid: "text" if "accept" in names else "boolean" if "answer" in names and "options" not in names else "choice"
        for qid, names in fields.items()
    }


def _article(code: str) -> str:
    """``G-<category>-<slug>`` → slug, using the live article directories."""
    for category in _CONTENT.iterdir():
        slug = code.removeprefix(f"G-{category.name}-")
        if slug != code and (category / f"{slug}.md").is_file():
            return slug
    raise LookupError(code)


def _question(qid: str, item: int, kind: str, edited: set[str], article: str) -> dict:
    def text(field: str) -> str:
        return f"Invented {field} for {qid}" + (", second review" if field in edited else "")

    row = {
        "id": qid,
        "item_key": f"sample-item-{item}",
        "type": {"text": "gap_text", "choice": "mcq", "boolean": "boolean"}[kind],
        "subtype": "basic",
        "input": kind,
        "skill": _SKILL[kind],
        "prompt": text("prompt"),
        "explain": text("explain"),
        "grammar_article_slug": article,
    }
    if "hint" in edited:
        row["hint"] = text("hint")
    if kind == "text":
        row["accept"] = [f"sample {qid}"] + (["second form"] if "accept" in edited else [])
    elif kind == "choice":
        row["options"] = ["First choice", "Second choice", "Third choice" + (" again" if "options" in edited else "")]
        row["answer"] = int("answer" in edited)
    else:
        row["answer"] = "answer" not in edited
    return row


def _bank(code: str, binding: dict, named: dict[str, str]) -> tuple[str, str]:
    """(Markdown, manifest hash) of the invented bank for one approval."""
    metadata, edited = binding["metadata"], binding.get("followup_fields", {})
    items, article = metadata["words_count"], _article(code)
    slots = {kind: [qid for qid, value in named.items() if value == kind] for kind in _SKILL}
    questions = []
    for index in range(max(items, *(len(qids) for qids in slots.values()))):
        for kind, qids in slots.items():
            qid = qids[index] if index < len(qids) else f"sample_{kind}_{index}"
            questions.append(_question(qid, index % items, kind, set(edited.get(qid, ())), article))
    head = {"kind": "quiz", **{k: metadata[k] for k in ("code", "title", "skill_area", "source", "words_count")},
            **metadata["meta"]}
    raw = "".join(f"---\n{yaml.safe_dump(block, sort_keys=False, allow_unicode=True)}---\n\n"
                  for block in (head, *questions))
    rows = []
    for order, question in enumerate(questions):
        row = {**question, "qid": question["id"], "counts_toward_mastery": True, "points": 1, "order": order}
        if isinstance(row.get("answer"), bool):
            row["answer"] = int(row["answer"])
        rows.append({field: row.get(field) for field in source.QUESTION_FIELDS})
    return raw, source._hash({"metadata": metadata, "questions": rows})


@lru_cache(maxsize=1)
def _samples() -> dict[str, dict[str, tuple[str, dict]]]:
    """code → approved hash → (sample Markdown, the approval moved to that sample)."""
    samples: dict[str, dict[str, tuple[str, dict]]] = {}
    for code, entry in _REAL.items():
        named = _inputs(entry)
        for approved, binding in entry["bindings"].items():
            raw, manifest = _bank(code, binding, named)
            samples.setdefault(code, {})[approved] = (raw, {
                **binding, "source_sha256": hashlib.sha256(raw.encode()).hexdigest(), "manifest_sha256": manifest})
    return samples


def raw_source(code: str, *, first_review: bool = False) -> str:
    """The invented bank for the active approval, or for the one before it."""
    approved = _REAL_FOLLOWUP[code][0] if first_review else _REAL[code]["active_source_sha256"]
    return _samples()[code][approved][0]


def install(monkeypatch) -> None:
    """Make the service accept the invented banks instead of the real ones."""
    def moved(code: str, approved: str) -> str:
        return _samples()[code][approved][1]["source_sha256"]

    for code, entry in _REAL.items():
        active = moved(code, entry["active_source_sha256"])
        bindings = {binding["source_sha256"]: binding for _, binding in _samples()[code].values()}
        monkeypatch.setitem(source.REVIEWED_BINDINGS, code, {
            **entry, "active_source_sha256": active, "bindings": bindings})
        monkeypatch.setitem(source.REVIEWED_SOURCES, code, (active, source.REVIEWED_SOURCES[code][1]))
    for code, pair in _REAL_FOLLOWUP.items():
        monkeypatch.setitem(source.FOLLOWUP_CODES, code, tuple(moved(code, approved) for approved in pair))


def rebind(sql: str) -> str:
    """Move every approved hash in a migration to its invented bank."""
    for code, bindings in _samples().items():
        for approved, (_, binding) in bindings.items():
            sql = sql.replace(approved, binding["source_sha256"])
            # Published codes end in the first 16 characters of the hash.
            sql = sql.replace(approved[:16], binding["source_sha256"][:16])
            sql = sql.replace(_REAL[code]["bindings"][approved]["manifest_sha256"], binding["manifest_sha256"])
    return sql
