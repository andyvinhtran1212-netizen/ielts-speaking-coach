"""Submitted review context from the private admission revision, never live keys.

Callers retain ownership, seal/release and confidence gates before loading.
Legacy attempts are explicitly current fallback; no historical capture/backfill.
"""
from copy import deepcopy
import hashlib
import json
import re

from fastapi import HTTPException


def load_review_snapshot(db, skill: str, attempt: dict) -> dict | None:
    if attempt.get("paper_revision") is None or attempt.get("_admin_preview"):
        return None
    try:
        rows = (db.table("mock_paper_attempt_snapshots").select("*")
                .eq("skill", skill).eq("attempt_id", str(attempt["id"]))
                .limit(1).execute().data)
        if not isinstance(rows, list) or len(rows) != 1:
            raise ValueError("missing frozen context")
        row = rows[0]
        if (row.get("skill") != skill or str(row.get("attempt_id")) != str(attempt["id"])
                or str(row.get("paper_id")) != str(attempt.get("test_id"))
                or row.get("paper_revision") != attempt["paper_revision"]
                or not isinstance(row.get("paper_row"), dict)
                or not isinstance(row.get("source_rows"), list)
                or not isinstance(row.get("marking_rows"), list)
                or any(not isinstance(value, dict) for value in row["source_rows"] + row["marking_rows"])):
            raise ValueError("invalid frozen context")
        return deepcopy(row)
    except Exception as exc:
        raise HTTPException(503, "Chưa đọc được nội dung gốc của lượt làm. Hãy thử lại.") from exc


def provenance(value, snapshot: dict | None, *, persisted=False, present=True) -> str:
    # Present-but-empty frozen fields remain empty and never fall through.
    if not present:
        return "unavailable"
    if persisted or snapshot is not None:
        return "submission_snapshot"
    return "unavailable" if value is None else "current_content_fallback"


def context_reference(snapshot: dict | None) -> dict:
    if snapshot is None:
        return {"provenance": "current_content_fallback", "possibly_changed": True,
                "paper_revision": None, "policy_revision": None}
    return {"provenance": "submission_snapshot", "possibly_changed": False,
            "paper_revision": snapshot["paper_revision"],
            "policy_revision": snapshot.get("policy_revision"),
            "context_sha256": hashlib.sha256(json.dumps({key: snapshot[key] for key in
                ("paper_row", "source_rows", "marking_rows")}, ensure_ascii=False,
                sort_keys=True, separators=(",", ":")).encode()).hexdigest()}


# A labelled paragraph opens with its letter: "A In my view", "A. Around",
# "**A**  In 1973" or "### A". The next character must not be lowercase, so a
# sentence opening with the article "A psychologist" or "I think" is no label.
_PARAGRAPH_LABEL_RE = re.compile(
    r"^(?:#{1,6}\s*)?(?:\*\*)?([A-Z])(?:\*\*)?[.:)]?(?:\*\*)?\s+(?![a-z])(\S.*)$", re.S)
_PARAGRAPH_PREVIEW_CHARS = 90


def _paragraph_preview(text: str) -> str:
    """A short plain-text opening; the review card never renders a full paragraph."""
    text = re.sub(r"[*_`#>]+", "", text)
    text = " ".join(text.split())
    if len(text) <= _PARAGRAPH_PREVIEW_CHARS:
        return text
    cut = text[:_PARAGRAPH_PREVIEW_CHARS].rsplit(" ", 1)[0]
    return cut.rstrip(",;:") + "…"


def passage_paragraph_previews(body_markdown: str | None) -> list[dict] | None:
    """Paragraph letters of a passage parsed from its ``body_markdown``.

    The letters must be a consecutive run (A, B, C … or B, C, D …) with no
    repeat; anything else is an ambiguous passage and yields nothing rather
    than a list that might not match what the student saw.
    """
    if not isinstance(body_markdown, str):
        return None
    previews = []
    for block in re.split(r"\n\s*\n", body_markdown):
        match = _PARAGRAPH_LABEL_RE.match(block.strip())
        if match:
            previews.append({"label": match.group(1), "text": _paragraph_preview(match.group(2))})
    letters = [ord(row["label"]) for row in previews]
    if len(letters) < 2 or letters != list(range(letters[0], letters[0] + len(letters))):
        return None
    return previews


def snapshot_paragraph_previews(question: dict, snapshot: dict | None) -> list[dict] | None:
    """Paragraph letters of the question's passage as frozen in the snapshot.

    Only the submission snapshot is read (FR-014/015), never current content.
    """
    if snapshot is None or question.get("passage_id") is None:
        return None
    passage = next((row for row in snapshot.get("source_rows") or []
                    if str(row.get("id")) == str(question["passage_id"])), None)
    return passage_paragraph_previews((passage or {}).get("body_markdown"))


def _has_non_empty_list(value: object) -> bool:
    return isinstance(value, list) and len(value) > 0


def widen_matching_info_paragraph_labels_for_delivery(
    passages: list[dict],
    questions: list[dict],
) -> None:
    """Widen missing ``matching_information`` choice lists past ``H`` at delivery (Mục 1297).

    Never shortens below the exam room's default A–H, never overrides authored
    ``paragraph_labels``, ``template.paragraph_labels``, or ``options``, never
    touches ``matching_headings``, and copies each modified ``payload`` dict so
    stored snapshot/DB row objects stay immutable.
    """
    if not isinstance(passages, list) or not isinstance(questions, list):
        return
    labels_by_passage: dict[str, list[str] | None] = {}
    for p in passages:
        if not isinstance(p, dict) or p.get("id") is None:
            continue
        previews = passage_paragraph_previews(p.get("body_markdown"))
        if previews and previews[0]["label"] == "A" and previews[-1]["label"] > "H":
            labels_by_passage[str(p["id"])] = [row["label"] for row in previews]
        else:
            labels_by_passage[str(p["id"])] = None

    for q in questions:
        if not isinstance(q, dict) or q.get("question_type") != "matching_information":
            continue
        if q.get("passage_id") is None:
            continue
        labels = labels_by_passage.get(str(q["passage_id"]))
        if not labels:
            continue
        payload = q.get("payload")
        if payload is None:
            payload = {}
        elif not isinstance(payload, dict):
            continue
        tpl = payload.get("template")
        if (
            _has_non_empty_list(payload.get("paragraph_labels"))
            or (isinstance(tpl, dict) and _has_non_empty_list(tpl.get("paragraph_labels")))
            or _has_non_empty_list(payload.get("options"))
        ):
            continue
        new_payload = dict(payload)
        new_payload["paragraph_labels"] = list(labels)
        q["payload"] = new_payload


def question_context(question: dict | None, snapshot: dict | None) -> dict:
    """Display-only authored context: no accepted answer policy or hidden keys.

    Full private marking rows stay protected. Explicitly select display fields
    instead of returning a full payload, even in a post-submit response.
    """
    question = question or {}
    payload = question.get("payload") or {}
    metadata = payload.get("metadata") or {}
    fields = {"question_id": question.get("id") or question.get("question_id")}
    present = {"question_id": "id" in question or "question_id" in question}
    for name in ("instructions", "instruction", "options", "template", "max_words",
                 "paragraph_labels", "labels", "image_url", "image_alt", "template_kind",
                 "variant", "word_limit", "word_limit_text", "response_type", "map_svg", "map_image_url"):
        present[name] = name in question or name in payload
        fields[name] = question[name] if name in question else payload.get(name)
    for bank in ("match_options", "letter_options"):
        if not present["options"] and bank in metadata:
            fields["options"] = metadata[bank]
            present["options"] = True
    template = fields.get("template") or {}
    if isinstance(template, dict):
        for name in ("image_url", "image_alt", "paragraph_labels"):
            if not present[name] and name in template:
                fields[name] = template[name]
                present[name] = True
    if question.get("question_type") == "matching_information":
        # The "options" of matching information are the passage's own lettered
        # paragraphs. Without an authored list, derive it from the snapshot.
        previews = snapshot_paragraph_previews(question, snapshot)
        if previews:
            fields["paragraph_previews"] = previews
            present["paragraph_previews"] = True
            if not fields.get("options") and not present["paragraph_labels"]:
                fields["paragraph_labels"] = [row["label"] for row in previews]
                present["paragraph_labels"] = True
    # Only authored display metadata; response policies and key metadata never
    # enter this projection. Explicit empty values keep their provenance.
    fields["metadata"] = {name: deepcopy(metadata[name]) for name in ("flow_direction",)
                          if name in metadata}
    result = {**deepcopy(fields), "context_provenance": {
        name: provenance(value, snapshot, present=present.get(name, bool(value)))
        for name, value in fields.items()}}
    result["context_provenance"]["metadata.flow_direction"] = provenance(
        metadata.get("flow_direction"), snapshot, present="flow_direction" in metadata)
    return result


def attach_review_web_explanations(skill, attempt, review, snapshot):
    """Keep the existing live permission gate, but serve only the frozen object.

    Publication can withdraw access; it cannot replace the question's original
    rationale with a subsequently authored version inside submitted review.
    """
    from services import mock_correction_service
    access = mock_correction_service.attach_web_explanations(
        skill, attempt, review, admin_preview=bool(attempt.get("_admin_preview")))
    original = {row.get("question_number"): row for row in
                (snapshot or {}).get("scoring_override_rows", [])}
    for item in review:
        if snapshot is not None and "web_explanation_object" in item:
            del item["web_explanation_object"]
            row = original.get(item.get("q_num"))
            if row is not None and "payload" in row:
                item["web_explanation_object"] = deepcopy(row["payload"])
        item.setdefault("context_provenance", {})["web_explanation_object"] = provenance(
            item.get("web_explanation_object"), snapshot,
            present="web_explanation_object" in item)
    return access
