"""
routers/questions.py — Question generation + retrieval endpoints

The ``questions.subtopic`` column is added by migration 016_add_questions_subtopic.sql.
It stores the per-question subtopic label for Full Test Part 1
(3 subtopics × 3 questions = 9 per full-test session).
"""

import asyncio
import logging
from typing import Literal, Union

from fastapi import APIRouter, HTTPException, Header
from pydantic import BaseModel, Field

from config import settings
from database import supabase_admin
from services.active_player_lifecycle import (
    ACTIVE_PLAYER_EXPIRED_DETAIL,
    is_active_player_expired_error,
    require_resume_active,
)
from services.question_visibility import redact_questions, should_reveal
from services import speaking_followup

logger = logging.getLogger(__name__)
from routers.auth import get_supabase_user
from routers.sessions import require_speaking_entitlement
from services.gemini import (
    generate_part1_questions,
    generate_part2_cuecard,
    generate_part3_questions,
)

router = APIRouter(tags=["questions"])


def _is_unique_violation(exc: Exception) -> bool:
    """True when a Supabase/PostgREST insert failed on the unique index.

    Backs the L6 race fix: (session_id, part, order_num) is UNIQUE (migration
    124), so a concurrent generate that loses the race raises 23505 here.
    """
    s = str(getattr(exc, "message", "") or exc)
    return "23505" in s or "duplicate key" in s.lower() or "uq_questions_session_part_order" in s


def _load_existing_questions(session_id: str) -> list[dict]:
    """Return the questions already persisted for a session, order_num-sorted.

    Used as the fast-path check AND as the conflict resolver: when an insert
    hits the unique index because a concurrent caller already generated the
    set, we return that winning set instead of surfacing a 500.

    Lọc ngay tại đây, dù mọi nơi gọi cũng đã lọc: quy tắc "đường nào trả dòng
    câu hỏi cũng đi qua bộ lọc" phải đúng theo CẤU TẠO, không phải đúng nhờ suy
    luận qua từng chỗ gọi — chính lối suy luận ấy đã để lọt lần đầu. Lọc hai lần
    là luỹ đẳng.
    """
    existing = (
        supabase_admin.table("questions")
        .select("*")
        .eq("session_id", session_id)
        .order("order_num")
        .execute()
    )
    return redact_questions(existing.data)


# Question counts per part (practice / test_part modes)
_PART1_COUNT = 3
_PART3_COUNT = 3

# Full test mode uses a higher count to simulate a real exam
_FULL_TEST_PART1_COUNT = 9
_FULL_TEST_PART3_COUNT = 5

# ── Fallback questions ─────────────────────────────────────────────────────────
# Used when Gemini is unavailable or returns an incomplete exam set. Fallbacks
# are persisted so every stored Full Test session has the exact canonical
# question count; the response payload is tagged `_fallback` for the warning UI.

_FALLBACK_PART1 = [
    {"question_text": "Do you enjoy spending time outdoors?",               "question_type": "personal"},
    {"question_text": "How often do you use public transportation?",        "question_type": "time"},
    {"question_text": "What kind of music do you like listening to?",       "question_type": "personal"},
    {"question_text": "Do you think technology has improved daily life?",   "question_type": "opinion"},
    {"question_text": "Where did you grow up, and do you still live there?","question_type": "place"},
]

_FULL_TEST_FALLBACK_PART1 = [
    ("Daily Life", [
        {"question_text": "Do you enjoy spending time outdoors?",             "question_type": "personal"},
        {"question_text": "How often do you use public transport?",           "question_type": "time"},
        {"question_text": "What do you usually do in the evenings?",          "question_type": "personal"},
    ]),
    ("Technology", [
        {"question_text": "What do you use your phone for most often?",       "question_type": "personal"},
        {"question_text": "How often do you use a computer?",                 "question_type": "time"},
        {"question_text": "Do you think technology has improved daily life?", "question_type": "opinion"},
    ]),
    ("Society", [
        {"question_text": "Do you know your neighbours well?",                "question_type": "personal"},
        {"question_text": "Do people in your area often help each other?",    "question_type": "opinion"},
        {"question_text": "Have you ever done any volunteer work?",           "question_type": "personal"},
    ]),
]

_FALLBACK_PART2 = {
    "question_text":       "Describe an interesting place you have visited.",
    "cue_card_bullets":    [
        "Where the place is located",
        "When you visited and who you went with",
        "What you saw or did there",
    ],
    "cue_card_reflection": "and explain why this place was so memorable to you.",
}

_FALLBACK_PART3 = [
    {"question_text": "Do you think tourism has a positive impact on local communities?", "question_type": "opinion"},
    {"question_text": "How has the way people travel changed over the past few decades?", "question_type": "comparison"},
    {"question_text": "What could governments do to make tourism more sustainable?",      "question_type": "solution"},
    {"question_text": "Why do some destinations become more popular than others?",        "question_type": "analysis"},
    {"question_text": "How might tourism change in the future?",                           "question_type": "prediction"},
]


def _make_fallback_rows(session_id: str, part: int, is_full_test: bool = False) -> list[dict]:
    """
    Build fallback question rows for DB insert (no _fallback key — not a DB column).
    Caller is responsible for tagging returned DB rows with _fallback=True in-memory.
    """
    base = {"session_id": session_id, "part": part}

    if part == 1:
        if is_full_test:
            # Full test needs 9 distinct questions in 3 groups of 3 (Mục 950 · D-1227)
            rows = []
            order = 1
            for label, questions in _FULL_TEST_FALLBACK_PART1:
                for q in questions:
                    rows.append({
                        **base, "order_num": order,
                        "question_text": q["question_text"],
                        "question_type": q["question_type"],
                        "cue_card_bullets": None, "cue_card_reflection": None,
                        "subtopic": label,
                    })
                    order += 1
            return rows
        return [
            {**base, "order_num": i + 1,
             "question_text": q["question_text"], "question_type": q["question_type"],
             "cue_card_bullets": None, "cue_card_reflection": None}
            for i, q in enumerate(_FALLBACK_PART1[:_PART1_COUNT])
        ]

    if part == 2:
        c = _FALLBACK_PART2
        return [{
            **base, "order_num": 1, "question_type": "cuecard",
            "question_text":       c["question_text"],
            "cue_card_bullets":    c["cue_card_bullets"],
            "cue_card_reflection": c["cue_card_reflection"],
        }]

    # part == 3
    count = _FULL_TEST_PART3_COUNT if is_full_test else _PART3_COUNT
    return [
        {**base, "order_num": i + 1,
         "question_text": q["question_text"], "question_type": q["question_type"],
         "cue_card_bullets": None, "cue_card_reflection": None}
        for i, q in enumerate(_FALLBACK_PART3[:count])
    ]


def _normalize_full_test_rows(
    session_id: str,
    part: int,
    rows: list[dict],
) -> tuple[list[dict], bool]:
    """Return an exact-size Full Test set and whether fallback replaced it."""
    expected = {1: _FULL_TEST_PART1_COUNT, 2: 1, 3: _FULL_TEST_PART3_COUNT}[part]
    if len(rows) < expected:
        logger.warning(
            "[warn] Gemini returned incomplete Full Test part=%s: %d/%d — using fallback",
            part, len(rows), expected,
        )
        return _make_fallback_rows(session_id, part, is_full_test=True), True
    return rows[:expected], False


# ── Library helper ────────────────────────────────────────────────────────────

def _escape_ilike(value: str) -> str:
    """Escape SQL LIKE wildcards so topic titles match literally."""
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _load_single_mock_topic_questions(
    topic_spec: dict,
    part: int,
    required_count: int,
) -> list[dict]:
    """Deterministically load active library questions for one mock topic spec.

    Raises RuntimeError on database lookup failure so the caller returns 503
    instead of falling back to AI. Returns [] only when the library genuinely
    lacks enough active questions.
    """
    topic_id = topic_spec.get("topic_id")
    title = str(topic_spec.get("title") or "").strip()
    if not topic_id:
        if not title:
            return []
        t_res = (
            supabase_admin.table("topics")
            .select("id")
            .eq("part", part)
            .ilike("title", _escape_ilike(title))
            .eq("is_active", True)
            .order("id")
            .limit(1)
            .execute()
        )
        if not t_res.data:
            return []
        topic_id = t_res.data[0]["id"]

    q_res = (
        supabase_admin.table("topic_questions")
        .select("*")
        .eq("topic_id", topic_id)
        .eq("part", part)
        .eq("is_active", True)
        .order("order_num")
        .order("id")
        .execute()
    )
    lib_qs = q_res.data or []
    if len(lib_qs) < required_count:
        return []
    return lib_qs[:required_count]


def _load_mock_from_library(
    exam: dict | None,
    fallback_topic: str,
    part: int,
    session_id: str,
) -> list[dict]:
    """Deterministic library lookup for legacy mock exams without snapshots.

    - Raises HTTP 503 if any library DB read fails (never falls back to AI).
    - Returns [] only when the library genuinely lacks the required questions.
    """
    from services import mock_exam_service

    specs = mock_exam_service.resolve_mock_speaking_topic_specs(exam, part)
    if not specs and fallback_topic:
        if part == 1:
            parts = [t.strip() for t in fallback_topic.split("|||") if t.strip()]
            if parts:
                if len(parts) < 3:
                    parts = (parts + [parts[0]] * 3)[:3]
                specs = [{"topic_id": None, "title": t} for t in parts[:3]]
        else:
            specs = [{"topic_id": None, "title": fallback_topic.strip()}]
    if not specs:
        return []

    try:
        if part == 1:
            rows: list[dict] = []
            order = 1
            for spec in specs[:3]:
                picked = _load_single_mock_topic_questions(spec, 1, 3)
                if len(picked) < 3:
                    return []
                for q in picked:
                    rows.append({
                        "session_id": session_id,
                        "part": 1,
                        "order_num": order,
                        "question_text": q["question_text"],
                        "question_type": q.get("question_type") or "personal",
                        "cue_card_bullets": None,
                        "cue_card_reflection": None,
                        "subtopic": spec["title"],
                    })
                    order += 1
            return rows
        if part == 2:
            picked = _load_single_mock_topic_questions(specs[0], 2, 1)
            if not picked:
                return []
            q = picked[0]
            return [{
                "session_id": session_id,
                "part": 2,
                "order_num": 1,
                "question_text": q["question_text"],
                "question_type": q.get("question_type") or "cuecard",
                "cue_card_bullets": q.get("cue_card_bullets"),
                "cue_card_reflection": q.get("cue_card_reflection"),
            }]
        if part == 3:
            picked = _load_single_mock_topic_questions(specs[0], 3, _FULL_TEST_PART3_COUNT)
            if len(picked) < _FULL_TEST_PART3_COUNT:
                return []
            return [
                {
                    "session_id": session_id,
                    "part": 3,
                    "order_num": i + 1,
                    "question_text": q["question_text"],
                    "question_type": q.get("question_type") or "discussion",
                    "cue_card_bullets": None,
                    "cue_card_reflection": None,
                }
                for i, q in enumerate(picked)
            ]
        return []
    except Exception as exc:
        logger.error(
            "[mock-exam] library lookup failed session=%s part=%s: %s",
            session_id,
            part,
            exc,
            exc_info=True,
        )
        raise HTTPException(
            status_code=503,
            detail="Không đọc được kho câu hỏi lúc này. Vui lòng thử lại.",
        ) from None


def _resolve_and_insert_mock_questions_sync(
    sitting_id: str,
    topic: str,
    part: int,
    session_id: str,
) -> list[dict] | None:
    """Resolve snapshot or deterministic library questions for a mock sitting off-loop.

    Returns inserted question rows, or ``None`` when a legacy exam genuinely lacks
    enough library questions (caller logs and falls back to AI).
    """
    from services import mock_exam_service

    try:
        sitting = mock_exam_service.get_sitting(sitting_id)
        mock_exam = (
            mock_exam_service.get_published_exam_by_id(sitting["mock_exam_id"])
            if sitting and sitting.get("mock_exam_id")
            else None
        )
    except Exception as exc:
        logger.error(
            "[mock-exam] failed loading exam for questions session=%s sitting=%s: %s",
            session_id, sitting_id, exc, exc_info=True,
        )
        raise HTTPException(
            status_code=503,
            detail="Không tải được đề thi thử lúc này. Vui lòng thử lại.",
        ) from None

    snapshot_rows = mock_exam_service.extract_mock_snapshot_questions(
        mock_exam, part, session_id
    )
    if not snapshot_rows:
        logger.warning(
            "[mock-exam] speaking snapshot missing or incomplete; falling back to library exam_id=%s part=%s session=%s",
            (mock_exam or {}).get("id") or (sitting or {}).get("mock_exam_id"),
            part,
            session_id,
        )
    mock_rows = snapshot_rows or _load_mock_from_library(mock_exam, topic, part, session_id)
    if not mock_rows:
        return None
    try:
        result = supabase_admin.table("questions").insert(mock_rows).execute()
        return redact_questions(sorted(result.data, key=lambda q: q["order_num"]))
    except Exception as e:
        if is_active_player_expired_error(e):
            raise HTTPException(410, ACTIVE_PLAYER_EXPIRED_DETAIL) from e
        if _is_unique_violation(e):
            winner = _load_existing_questions(session_id)
            if winner:
                return redact_questions(sorted(winner, key=lambda q: q["order_num"]))
        logger.error("[mock-exam] question insert failed session=%s: %s", session_id, e, exc_info=True)
        raise HTTPException(500, "Không dựng được bộ câu hỏi thi thử. Vui lòng thử lại.") from None


def _load_from_library(
    topic: str,
    part: int,
    session_id: str,
    is_full_test: bool,
    mode: str,
) -> list[dict]:
    """
    Try to load pre-generated questions from the admin topic library.
    Returns a list of question rows ready to insert into the questions table,
    or [] if the topic is not in the library / not enough questions.
    """
    try:
        # Look up the topic by title (case-insensitive)
        t_res = (
            supabase_admin.table("topics")
            .select("id")
            .eq("part", part)
            .ilike("title", topic.strip())
            .eq("is_active", True)
            .limit(1)
            .execute()
        )
        if not t_res.data:
            return []

        topic_id = t_res.data[0]["id"]

        # Load library questions for this topic/part
        q_res = (
            supabase_admin.table("topic_questions")
            .select("*")
            .eq("topic_id", topic_id)
            .eq("part", part)
            .eq("is_active", True)
            .order("order_num")
            .execute()
        )
        lib_qs = q_res.data or []

        required = {1: _PART1_COUNT, 2: 1, 3: _PART3_COUNT}.get(part, _PART1_COUNT)
        if len(lib_qs) < required:
            return []

        rows: list[dict] = []
        for i, q in enumerate(lib_qs[:required]):
            row: dict = {
                "session_id":          session_id,
                "part":                part,
                "order_num":           i + 1,
                "question_text":       q["question_text"],
                "question_type":       q.get("question_type") or "personal",
                "cue_card_bullets":    q.get("cue_card_bullets"),
                "cue_card_reflection": q.get("cue_card_reflection"),
            }
            rows.append(row)

        logger.info("[library] Loaded %d questions from library for part=%d topic=%r", len(rows), part, topic)
        return rows

    except Exception as exc:
        logger.warning("[library] Library lookup failed: %s", exc)
        return []


# ── POST /sessions/{session_id}/questions/generate ────────────────────────────

@router.post("/sessions/{session_id}/questions/generate")
async def generate_questions(
    session_id: str,
    authorization: str | None = Header(default=None),
):
    """
    Gọi Gemini để tạo câu hỏi phù hợp với part/topic của session, lưu vào DB.
    Nếu session đã có câu hỏi → trả ngay câu hỏi đó (không sinh lại).
    """
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]

    # Fetch + ownership check
    try:
        s_result = await asyncio.to_thread(
            supabase_admin.table("sessions")
            .select(
                "id, part, topic, mode, status, class_assignment_item_id, "
                "sitting_id, resume_expires_at"
            )
            .eq("id", session_id)
            .eq("user_id", user_id)
            .limit(1)
            .execute
        )
    except Exception as e:
        logger.error("[questions] generate session lookup failed session=%s: %s", session_id, e, exc_info=True)
        raise HTTPException(status_code=500, detail="Lỗi khi tải session. Vui lòng thử lại.") from None

    if not s_result.data:
        raise HTTPException(status_code=404, detail="Session không tồn tại")

    session = s_result.data[0]
    # POST /generate may return an existing set, but it is still a player
    # mutation/admission endpoint. Result/history views use the read-only GET
    # route below; an expired Legacy client must not use this POST to keep an
    # old player alive or create rows after the canonical hard deadline.
    require_resume_active(session)
    await asyncio.to_thread(require_speaking_entitlement, user_id, session)
    part: int  = session["part"]
    topic: str = session["topic"]
    mode: str  = session.get("mode", "practice")
    is_full_test = (mode == "test_full")

    # Return existing questions if already generated
    try:
        existing = await asyncio.to_thread(
            supabase_admin.table("questions")
            .select("*")
            .eq("session_id", session_id)
            .order("order_num")
            .execute
        )
    except Exception as e:
        logger.error("[questions] existing questions lookup failed session=%s: %s", session_id, e, exc_info=True)
        raise HTTPException(status_code=500, detail="Lỗi khi kiểm tra câu hỏi. Vui lòng thử lại.") from None

    if existing.data:
        # Đường trả nhanh cũng phải lọc. Gọi lại /generate trên một phiên đã có
        # câu là chuyện bình thường (tải lại trang), và trước đây đường này trả
        # nguyên văn — bộ lọc trông như đang chạy trong khi chữ vẫn lọt.
        #
        # Với bài tập lớp, còn phải XÁC NHẬN đây đúng là bộ đề đã chốt: "phiên đã
        # có câu" không đồng nghĩa "câu ấy do chúng ta đặt vào". Chèn câu bằng
        # đường khác rồi gọi /generate là cách biến đường này thành cửa sau.
        await asyncio.to_thread(_assert_pinned_set_intact, session, existing.data)
        return redact_questions(existing.data)

    # ── Bài tập lớp: dùng ĐÚNG những câu đã chốt lúc giao ──────────────────────
    #
    # Ưu tiên tuyệt đối, trước cả kho đề và Gemini. Bài giao đã ghi sẵn id từng
    # câu (`content_config.question_ids`), nên hai học viên cùng một bài giao
    # nhận đúng một bộ câu, và giáo viên biết chính xác mình đã giao cái gì —
    # điều mà phép sinh-lúc-mở không bao giờ trả lời được.
    pinned = await asyncio.to_thread(_load_pinned_class_questions, session_id, session)
    if pinned:
        try:
            result = await asyncio.to_thread(supabase_admin.table("questions").insert(pinned).execute)
            return redact_questions(sorted(result.data, key=lambda q: q["order_num"]))
        except Exception as e:
            if is_active_player_expired_error(e):
                raise HTTPException(410, ACTIVE_PLAYER_EXPIRED_DETAIL) from e
            if _is_unique_violation(e):
                winner = await asyncio.to_thread(_load_existing_questions, session_id)
                if winner:
                    return redact_questions(sorted(winner, key=lambda q: q["order_num"]))
            # KHÔNG rơi sang Gemini: bài tập lớp phải là ĐÚNG đề được giao. Sinh
            # một bộ câu khác sẽ ghi nhận em ấy "đã làm bài" trong khi em trả lời
            # một đề không ai giao.
            logger.error("[questions] pinned insert failed session=%s: %s", session_id, e, exc_info=True)
            raise HTTPException(500, "Không dựng được đề đã giao. Vui lòng thử lại.") from None

    # ── Mock exam Speaking (Mục 847): snapshot first, then deterministic library ──
    if is_full_test and session.get("sitting_id") and part in (1, 2, 3):
        inserted_mock = await asyncio.to_thread(
            _resolve_and_insert_mock_questions_sync,
            str(session["sitting_id"]),
            topic,
            part,
            session_id,
        )
        if inserted_mock:
            return inserted_mock
        logger.warning(
            "[mock-exam] legacy library shortfall session=%s sitting=%s part=%s topic=%r — falling back to AI",
            session_id, session.get("sitting_id"), part, topic,
        )

    # ── Check topic library first ──────────────────────────────────────────────
    # If the topic exists in the admin-managed library and has pre-generated
    # questions, use those instead of calling Gemini.
    if not is_full_test and part in (1, 2, 3):
        library_rows = await asyncio.to_thread(_load_from_library, topic, part, session_id, is_full_test, mode)
        if library_rows:
            try:
                result = await asyncio.to_thread(supabase_admin.table("questions").insert(library_rows).execute)
                return redact_questions(sorted(result.data, key=lambda q: q["order_num"]))
            except Exception as e:
                if is_active_player_expired_error(e):
                    raise HTTPException(410, ACTIVE_PLAYER_EXPIRED_DETAIL) from e
                # L6: a concurrent generate already inserted this session's set —
                # return the winner's rows instead of double-inserting via Gemini.
                if _is_unique_violation(e):
                    winner = await asyncio.to_thread(_load_existing_questions, session_id)
                    if winner:
                        logger.info("[questions] library insert lost race session=%s — returning existing set", session_id)
                        return redact_questions(sorted(winner, key=lambda q: q["order_num"]))
                # Library insert failed for another reason — fall through to Gemini
                logger.warning("[warn] Library insert failed: %s — falling back to Gemini", e)

    # ── Call Gemini ────────────────────────────────────────────────────────────
    is_fallback = False
    rows: list[dict] = []

    try:
        if part == 1:
            if is_full_test:
                # 3 topics × 3 questions = 9 total; each row tagged with subtopic.
                # Mục 944 · D-1218: group duplicate topics (case/whitespace-insensitive)
                # and request 3 * occurrences in one call, sharing used_texts across groups
                # so neither AI output nor fallbacks repeat across topics.
                subtopics = [t.strip() for t in topic.split("|||") if t.strip()]
                if len(subtopics) < 3:
                    fallback = subtopics[0] if subtopics else topic
                    subtopics = (subtopics + [fallback] * 3)[:3]
                groups: dict[str, list[tuple[int, str]]] = {}
                for idx, st in enumerate(subtopics):
                    key = " ".join(st.split()).lower()
                    groups.setdefault(key, []).append((idx, st))
                by_slot: dict[int, list[dict]] = {}
                used_texts: set[str] = set()
                for slots in groups.values():
                    lead_topic = slots[0][1]
                    needed = 3 * len(slots)
                    qs = await generate_part1_questions(
                        lead_topic,
                        count=needed,
                        user_id=user_id,
                        exclude_texts=used_texts,
                    )
                    for q in qs:
                        used_texts.add(q["question_text"])
                    for chunk_idx, (slot_idx, st_label) in enumerate(slots):
                        chunk = qs[chunk_idx * 3 : (chunk_idx + 1) * 3]
                        by_slot[slot_idx] = [
                            {
                                "question_text": q["question_text"],
                                "question_type": q.get("question_type", "personal"),
                                "subtopic": st_label,
                            }
                            for q in chunk
                        ]
                rows = []
                order = 1
                for slot_idx in range(len(subtopics)):
                    for item in by_slot.get(slot_idx, []):
                        rows.append({
                            "session_id": session_id,
                            "part": 1,
                            "order_num": order,
                            "question_text": item["question_text"],
                            "question_type": item["question_type"],
                            "cue_card_bullets": None,
                            "cue_card_reflection": None,
                            "subtopic": item["subtopic"],
                        })
                        order += 1
            else:
                raw = await generate_part1_questions(topic, count=_PART1_COUNT, user_id=user_id)
                rows = [
                    {
                        "session_id": session_id,
                        "part": 1,
                        "order_num": i + 1,
                        "question_text": q["question_text"],
                        "question_type": q.get("question_type", "personal"),
                        "cue_card_bullets": None,
                        "cue_card_reflection": None,
                    }
                    for i, q in enumerate(raw)
                ]

        elif part == 2:
            cuecard = await generate_part2_cuecard(topic, user_id=user_id)
            rows = [
                {
                    "session_id": session_id,
                    "part": 2,
                    "order_num": 1,
                    "question_text": cuecard["question_text"],
                    "question_type": "cuecard",
                    # stored as jsonb — pass as Python list, Supabase serialises it
                    "cue_card_bullets": cuecard.get("cue_card_bullets"),
                    "cue_card_reflection": cuecard.get("cue_card_reflection"),
                }
            ]

        elif part == 3:
            count3 = _FULL_TEST_PART3_COUNT if is_full_test else _PART3_COUNT
            raw = await generate_part3_questions(topic, count=count3, user_id=user_id)
            rows = [
                {
                    "session_id": session_id,
                    "part": 3,
                    "order_num": i + 1,
                    "question_text": q["question_text"],
                    "question_type": q.get("question_type", "opinion"),
                    "cue_card_bullets": None,
                    "cue_card_reflection": None,
                }
                for i, q in enumerate(raw)
            ]

        else:
            raise HTTPException(status_code=422, detail=f"Part không hợp lệ: {part}")

    except HTTPException:
        raise
    except Exception as e:
        logger.warning("[warn] Gemini failed (part=%s, topic=%r): %s — using fallback", part, topic, e)
        rows = _make_fallback_rows(session_id, part, is_full_test=is_full_test)
        is_fallback = True

    if not rows:
        logger.warning("[warn] Gemini returned empty list (part=%s, topic=%r) — using fallback", part, topic)
        rows = _make_fallback_rows(session_id, part, is_full_test=is_full_test)
        is_fallback = True

    # A partial Gemini response must never become the persisted Full Test set.
    # Once any rows exist, /generate returns them forever; persisting 7/9 or 3/5
    # therefore strands the learner and makes finalization aggregate a shorter
    # exam. Keep an over-complete answer by trimming it, but replace an
    # incomplete set atomically with the known-complete fallback.
    if is_full_test:
        rows, normalized_with_fallback = _normalize_full_test_rows(session_id, part, rows)
        is_fallback = is_fallback or normalized_with_fallback

    # ── Persist to DB (always — fallbacks also need real IDs for grading) ──────
    try:
        result = await asyncio.to_thread(supabase_admin.table("questions").insert(rows).execute)
    except Exception as e:
        if is_active_player_expired_error(e):
            raise HTTPException(410, ACTIVE_PLAYER_EXPIRED_DETAIL) from e
        # L6: lost a concurrent generate race — return the winner's set rather
        # than a 500 (the unique index on session_id,part,order_num rejected us).
        if _is_unique_violation(e):
            winner = await asyncio.to_thread(_load_existing_questions, session_id)
            if winner:
                logger.info("[questions] generate insert lost race session=%s — returning existing set", session_id)
                return redact_questions(sorted(winner, key=lambda q: q["order_num"]))
        logger.error("[questions] generate insert failed session=%s: %s", session_id, e, exc_info=True)
        raise HTTPException(status_code=500, detail="Không thể lưu câu hỏi. Vui lòng thử lại.") from None

    saved = sorted(result.data, key=lambda q: q["order_num"])

    # Tag fallback rows in-memory so the frontend banner still works.
    # _fallback is not a DB column — it's a transient signal for this response only.
    if is_fallback:
        for q in saved:
            q["_fallback"] = True

    return redact_questions(saved)


# ── POST /sessions/{session_id}/questions/custom ──────────────────────────────


# Sprint 14.4 — accept both legacy `list[str]` payloads (pre-14.4
# clients) and the new structured `list[str | CueCardQuestion]` shape
# (Sprint 14.4+ clients sending a detected cue card). The cue-card
# branch lights up the existing `cue_card_bullets` jsonb column so
# practice.js Part 2 state machine renders the cue card UI properly.
class CueCardQuestion(BaseModel):
    type:    Literal["cue_card"]
    prompt:  str = Field(..., min_length=1)
    topic:   str = ""
    bullets: list[str] = Field(default_factory=list)


# Per-item union: plain string (legacy) or structured cue card dict.
# A future single-question struct (e.g. with explicit part_num) plugs
# in here without breaking either older or 14.4 callers.
CustomQuestionItem = Union[str, CueCardQuestion]


class _CustomQBody(BaseModel):
    questions: list[CustomQuestionItem]


@router.post("/sessions/{session_id}/questions/custom")
async def save_custom_questions(
    session_id: str,
    body: _CustomQBody,
    authorization: str | None = Header(default=None),
):
    """
    Lưu câu hỏi do người dùng tự nhập vào DB (bỏ qua Gemini).

    Body shapes accepted (Sprint 14.4 L8 backward compat):
      - Legacy:  {"questions": ["Q1?", "Q2?", ...]}
      - 14.4:    {"questions": [{"type": "cue_card",
                                  "prompt": "Describe …",
                                  "topic":  "Describe …",
                                  "bullets": ["who", "how", …]}]}
      - Mixed list[str | dict] is also accepted.
    """
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]

    try:
        s_result = await asyncio.to_thread(
            supabase_admin.table("sessions")
            .select(
                "id, part, mode, status, class_assignment_item_id, sitting_id, resume_expires_at"
            )
            .eq("id", session_id)
            .eq("user_id", user_id)
            .limit(1)
            .execute
        )
    except Exception as e:
        logger.error("[questions] custom session lookup failed session=%s: %s", session_id, e, exc_info=True)
        raise HTTPException(status_code=500, detail="Lỗi khi tải session. Vui lòng thử lại.") from None

    if not s_result.data:
        raise HTTPException(status_code=404, detail="Session không tồn tại")

    require_resume_active(s_result.data[0])
    await asyncio.to_thread(require_speaking_entitlement, user_id, s_result.data[0])

    # BÀI TẬP LỚP KHÔNG ĐƯỢC TỰ NHẬP CÂU. Endpoint này cho phép chủ phiên chèn
    # câu hỏi bất kỳ; với một phiên đã gắn bài tập lớp, học viên có thể thay đề
    # được giao bằng một câu dễ CÓ CHỮ rồi vẫn được ghi nhận đã làm bài. Chứng
    # minh "em ấy làm ĐÚNG bài được giao" là toàn bộ giá trị của sổ cái này.
    if s_result.data[0].get("class_assignment_item_id"):
        raise HTTPException(
            403,
            "Bài tập lớp dùng đề được giao — không tự nhập câu hỏi được.",
        )

    # Mục 847: a mock-exam session speaks the exam's own paper, like class work.
    if s_result.data[0].get("sitting_id"):
        raise HTTPException(
            403,
            "Bài thi thử dùng đề của kỳ thi — không tự nhập câu hỏi được.",
        )

    part = s_result.data[0]["part"]

    rows = []
    order = 0
    for q in body.questions:
        if isinstance(q, CueCardQuestion):
            text = (q.prompt or "").strip()
            if not text:
                continue
            order += 1
            # Sprint 14.4 — cue cards belong to Part 2. If the session
            # was created for a different part the frontend should have
            # forced part=2 on /sessions POST; surface the mismatch
            # here as a 422 so a stale client can't strand the user in
            # a wrong-part session.
            if part != 2:
                raise HTTPException(
                    status_code=422,
                    detail=(
                        "Cue card chỉ dùng cho Part 2. "
                        f"Session hiện đang là Part {part}."
                    ),
                )
            rows.append({
                "session_id":          session_id,
                "part":                2,
                "order_num":           order,
                "question_text":       text,
                "question_type":       "cue_card",
                "cue_card_bullets":    list(q.bullets) or None,
                "cue_card_reflection": None,
            })
        else:
            text = (q or "").strip()
            if not text:
                continue
            order += 1
            rows.append({
                "session_id":          session_id,
                "part":                part,
                "order_num":           order,
                "question_text":       text,
                "question_type":       "custom",
                "cue_card_bullets":    None,
                "cue_card_reflection": None,
            })

    if not rows:
        raise HTTPException(status_code=422, detail="Cần ít nhất 1 câu hỏi hợp lệ")

    try:
        result = await asyncio.to_thread(supabase_admin.table("questions").insert(rows).execute)
    except Exception as e:
        if is_active_player_expired_error(e):
            raise HTTPException(410, ACTIVE_PLAYER_EXPIRED_DETAIL) from e
        # L6: concurrent insert already populated this session — return that set.
        if _is_unique_violation(e):
            winner = await asyncio.to_thread(_load_existing_questions, session_id)
            if winner:
                logger.info("[questions] custom insert lost race session=%s — returning existing set", session_id)
                return redact_questions(sorted(winner, key=lambda q: q["order_num"]))
        logger.error("[questions] custom insert failed session=%s: %s", session_id, e, exc_info=True)
        raise HTTPException(status_code=500, detail="Không thể lưu câu hỏi. Vui lòng thử lại.") from None

    return redact_questions(sorted(result.data, key=lambda q: q["order_num"]))


# ── POST /sessions/cuecard/generate ──────────────────────────────────────────


class _GenerateCueCardBody(BaseModel):
    """Sprint 14.6.2 — input shape for AI cue-card generation.

    The frontend captures whatever the user typed into the textarea
    (single line, often "Describe a ..."); the backend hands it to
    services.gemini.generate_part2_cuecard which already caches by
    topic + returns the canonical question_text + bullets + closing.
    """
    trigger: str = Field(..., min_length=1, max_length=400)


@router.post("/sessions/cuecard/generate")
async def generate_cuecard_endpoint(
    body: _GenerateCueCardBody,
    authorization: str | None = Header(default=None),
):
    """Generate an IELTS Part 2 cue card from a single-line trigger.

    Returns the structured shape the Sprint 14.4 frontend already
    submits via /sessions/{id}/questions/custom — so the client can
    POST what we return back to the questions endpoint verbatim, with
    no schema translation. Cache is reused from
    services.gemini._cache_get / _cache_set (Supabase question_cache
    table) which already exists in production.

    On Gemini failure or quota exhaustion this returns HTTP 503 —
    the frontend then falls back to "paste cue card manually" UX,
    never blocking the user from proceeding.
    """
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]

    await asyncio.to_thread(require_speaking_entitlement, user_id, None)

    trigger = body.trigger.strip()
    if not trigger:
        raise HTTPException(status_code=422, detail="Trigger trống")

    # Sprint 14.6.2 — reuse production cue-card generator. It already:
    #   - caches by `(part=2, topic)` via Supabase question_cache
    #   - logs token usage via ai_usage_logger.log_gemini
    #   - retries once on JSON-parse failure (see services.gemini)
    # No new infra; the only new code is the shape translator below.
    from services.gemini import generate_part2_cuecard

    try:
        gen = await generate_part2_cuecard(trigger, user_id=user_id)
    except Exception as exc:
        # services.gemini raises ValueError after exhausting its own
        # one retry, or bubbles up Gemini API errors. Surface as 503
        # so the frontend can route the user to the manual-paste
        # workaround instead of stranding them on an error screen.
        raise HTTPException(
            status_code=503,
            detail={
                "code":    "cue_card_generation_unavailable",
                "message": "Dịch vụ tạo cue card tạm thời không khả dụng. "
                           "Vui lòng paste cue card trọn vẹn hoặc thử lại sau.",
                "trigger": trigger,
            },
        ) from exc

    question_text = (gen.get("question_text") or trigger).strip()
    bullets       = [str(b).strip() for b in (gen.get("cue_card_bullets") or []) if str(b).strip()]
    closing       = (gen.get("cue_card_reflection") or "").strip()

    # Assemble the canonical cue-card prompt the frontend will display
    # + ship to /sessions/{id}/questions/custom. Format matches the
    # Cambridge convention so the existing practice.js Part 2 state
    # machine (which already reads cue_card_bullets) sees no surprises.
    bullet_lines = "\n".join("- " + b for b in bullets)
    prompt_parts = [question_text, "You should say:", bullet_lines]
    if closing:
        prompt_parts.append(closing)
    full_prompt = "\n".join(part for part in prompt_parts if part)

    return {
        "type":    "cue_card",
        "topic":   question_text,
        "bullets": bullets,
        "prompt":  full_prompt,
        "trigger": trigger,           # audit trail — what the user typed
        "source":  "ai_generated",    # provenance — distinguishes from user_pasted
    }


# ── GET /sessions/{session_id}/questions ──────────────────────────────────────

@router.get("/sessions/{session_id}/questions")
async def list_questions(
    session_id: str,
    authorization: str | None = Header(default=None),
):
    """Trả danh sách câu hỏi của session, sắp xếp theo order_num."""
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]

    # Verify ownership
    try:
        s_result = await asyncio.to_thread(
            supabase_admin.table("sessions")
            .select("id, status")
            .eq("id", session_id)
            .eq("user_id", user_id)
            .limit(1)
            .execute
        )
    except Exception as e:
        logger.error("[questions] list session lookup failed session=%s: %s", session_id, e, exc_info=True)
        raise HTTPException(status_code=500, detail="Lỗi khi tải session. Vui lòng thử lại.") from None

    if not s_result.data:
        raise HTTPException(status_code=404, detail="Session không tồn tại")

    try:
        result = await asyncio.to_thread(
            supabase_admin.table("questions")
            .select("*")
            .eq("session_id", session_id)
            .order("order_num")
            .execute
        )
    except Exception as e:
        logger.error("[questions] list questions lookup failed session=%s: %s", session_id, e, exc_info=True)
        raise HTTPException(status_code=500, detail="Không thể tải câu hỏi. Vui lòng thử lại.") from None

    # Trang kết quả gọi đúng endpoint này. Giấu chữ sau khi phiên đã xong sẽ
    # hiện câu hỏi TRỐNG ở đó — người học không xem lại được mình trả lời câu nào.
    return redact_questions(result.data, reveal=should_reveal(s_result.data[0]))



# Part 1/Part 3 giao bằng audio; Part 2 là cue card đọc bằng mắt.
_LISTEN_ONLY_PARTS = (1, 3)



def _assert_pinned_set_intact(session: dict, rows: list[dict]) -> None:
    """Phiên là bài tập lớp thì câu trong phiên phải ĐÚNG bộ đã chốt.

    "Phiên đã có câu" không đồng nghĩa "câu ấy do chúng ta đặt vào". Không kiểm
    thì mọi đường ghi khác vào bảng `questions` đều thành cửa sau cho đường trả
    nhanh này.

    Bài giao cũ (chưa chốt câu nào) không có gì để so — bỏ qua.
    """
    item_id = session.get("class_assignment_item_id")
    if not item_id:
        return
    try:
        items = (
            supabase_admin.table("class_assignment_items")
            .select("assignment_id").eq("id", item_id).limit(1).execute().data
        ) or []
        if not items:
            return
        asg = (
            supabase_admin.table("class_assignments")
            .select("content_config, skill")
            .eq("id", items[0]["assignment_id"]).limit(1).execute().data
        ) or []
    except Exception as exc:
        # Không kiểm được thì KHÔNG kết luận là hỏng: một trục trặc tra cứu
        # không được biến thành "phiên của em bị chặn".
        logger.warning("[questions] pinned-intact check skipped session=%s: %s",
                       session.get("id"), exc)
        return
    if not asg or asg[0].get("skill") != "speaking":
        return
    qids = (asg[0].get("content_config") or {}).get("question_ids") or []
    if not qids:
        return

    # So theo NỘI DUNG chứ không theo id: hàng trong `questions` là bản CHÉP,
    # id của nó là id riêng chứ không phải id trong kho đề.
    got = [r.get("question_text") for r in rows]
    snapshot = (asg[0].get("content_config") or {}).get("questions") or []
    if snapshot:
        want = [(q or {}).get("question_text") for q in snapshot]
        if got != want:
            logger.error("[questions] pinned set tampered session=%s", session.get("id"))
            raise HTTPException(
                409,
                "Đề của bài tập này đã bị thay đổi. Báo giáo viên kiểm tra giúp nhé.",
            )
    elif len(rows) != len(qids):
        logger.error("[questions] pinned count mismatch session=%s (%d/%d)",
                     session.get("id"), len(rows), len(qids))
        raise HTTPException(
            409, "Đề của bài tập này không khớp. Báo giáo viên kiểm tra giúp nhé.")


def _load_pinned_class_questions(session_id: str, session: dict) -> list[dict]:
    """Những câu đã chốt lúc giao bài, dựng sẵn để chèn vào bảng `questions`.

    Trả [] khi phiên này không phải bài tập lớp, hoặc bài giao không ghi câu nào
    (bài giao cũ trước khi đổi cách làm) — khi đó luồng cũ chạy tiếp như thường.

    CHÉP nội dung câu hỏi vào phiên chứ không tham chiếu: phiên là một bản CHỤP,
    nên sửa kho đề sau đó không được làm đổi bài học viên đang làm dở.
    """
    item_id = session.get("class_assignment_item_id")
    if not item_id:
        return []
    try:
        items = (
            supabase_admin.table("class_assignment_items")
            .select("assignment_id").eq("id", item_id).limit(1).execute().data
        ) or []
        if not items:
            return []
        asg = (
            supabase_admin.table("class_assignments")
            # KHÔNG chọn `part`: class_assignments không có cột đó — Part nằm
            # trong content_config (mig 177). PostgREST từ chối cả câu lệnh, và
            # fail-closed bên dưới biến nó thành 503, tức là CHẶN MỌI bài
            # Speaking lớp. Part thật lấy từ chính dòng câu hỏi bên dưới.
            .select("content_config, skill")
            .eq("id", items[0]["assignment_id"]).limit(1).execute().data
        ) or []
        if not asg or asg[0].get("skill") != "speaking":
            return []
        cfg = asg[0].get("content_config") or {}
        qids = cfg.get("question_ids") or []
        if not qids:
            # Bài giao cũ, trước khi đổi cách làm: không có gì được chốt, luồng
            # cũ chạy tiếp. Đây là trường hợp DUY NHẤT được rơi về [].
            return []

        # BẢN CHỤP TRƯỚC, kho đề sau. Bản chụp được ghi lúc giao (mig 182 + admin
        # router) chính là thứ khiến bài giao tái lập được: sửa kho đề sau đó
        # không làm đổi bài đã phát. Chỉ những bài giao ghi trước khi có bản chụp
        # mới phải đọc lại kho — và khi đó nội dung CÓ THỂ đã đổi, nên ghi log.
        snapshot = cfg.get("questions") or []
        if snapshot and len(snapshot) == len(qids):
            rows = snapshot
        else:
            if snapshot:
                logger.warning("[questions] snapshot incomplete session=%s (%d/%d)",
                               session_id, len(snapshot), len(qids))
            rows = (
                supabase_admin.table("topic_questions")
                .select("id, part, question_text, question_type, audio_url, "
                        "cue_card_bullets, cue_card_reflection")
                .in_("id", qids).execute().data
            ) or []
    except Exception as exc:
        # FAIL CLOSED. Rơi về [] ở đây sẽ đẩy tiếp xuống kho đề/Gemini và chèn
        # VĨNH VIỄN một bộ câu khác, trong khi phiên vẫn đủ điều kiện tính là bài
        # tập lớp — em ấy trả lời một đề không ai giao mà sổ vẫn ghi "đã làm".
        logger.error("[questions] pinned lookup failed session=%s: %s", session_id, exc)
        raise HTTPException(
            503, "Chưa dựng được đề đã giao. Thử lại sau ít phút giúp nhé.")

    # Giữ ĐÚNG thứ tự admin đã chốt, không phải thứ tự DB trả về.
    by_id = {r["id"]: r for r in rows}
    ordered = [by_id[q] for q in qids if q in by_id]
    if len(ordered) != len(qids):
        logger.error("[questions] pinned set incomplete session=%s (%d/%d)",
                     session_id, len(ordered), len(qids))
        raise HTTPException(
            503, "Đề đã giao thiếu câu. Báo giáo viên kiểm tra lại giúp nhé.")

    out = []
    for i, q in enumerate(ordered, 1):
        listen_only = q["part"] in _LISTEN_ONLY_PARTS
        out.append({
            "session_id":          session_id,
            "part":                q["part"],
            "order_num":           i,
            "question_text":       q["question_text"],
            "question_type":       q.get("question_type") or "personal",
            "cue_card_bullets":    q.get("cue_card_bullets"),
            "cue_card_reflection": q.get("cue_card_reflection"),
            "audio_url":           q.get("audio_url"),
            "listen_only":         listen_only,
        })
    return out


@router.post("/sessions/{session_id}/questions/followup")
async def create_followup_question(
    session_id: str,
    authorization: str | None = Header(default=None),
):
    """SPK-FOLLOWUP-1 (D-085 / D-475): generate one follow-up question after
    the last graded Part 3 question of a self-selected practice session.

    Flag ``SPEAKING_FOLLOWUP_ENABLED`` defaults to False (404 when off).
    Idempotent: at most one ``question_type='followup'`` row per session.
    """
    if not settings.SPEAKING_FOLLOWUP_ENABLED:
        raise HTTPException(
            status_code=404,
            detail="Tính năng câu hỏi nối tiếp chưa được bật.",
        )

    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]

    def _load_session():
        return (
            supabase_admin.table("sessions")
            .select("id, user_id, part, mode, status, sitting_id, class_assignment_item_id, last_activity_at, created_at, expires_at")
            .eq("id", session_id)
            .eq("user_id", user_id)
            .limit(1)
            .execute()
        )

    try:
        s_res = await asyncio.to_thread(_load_session)
    except Exception as exc:
        logger.error("[followup] session lookup failed session=%s: %s", session_id, exc)
        raise HTTPException(status_code=500, detail="Lỗi khi tải session. Vui lòng thử lại.") from None

    if not s_res.data:
        raise HTTPException(status_code=404, detail="Session không tồn tại")

    session = s_res.data[0]
    if session.get("status") == "completed":
        raise HTTPException(status_code=409, detail="Phiên luyện đã hoàn tất.")
    if not speaking_followup.is_followup_eligible_session(session):
        raise HTTPException(
            status_code=400,
            detail="Câu hỏi nối tiếp chỉ áp dụng cho phiên luyện Part 3 tự chọn.",
        )
    require_resume_active(session)

    def _load_questions():
        return (
            supabase_admin.table("questions")
            .select("*")
            .eq("session_id", session_id)
            .order("order_num")
            .execute()
        )

    try:
        q_res = await asyncio.to_thread(_load_questions)
    except Exception as exc:
        logger.error("[followup] questions lookup failed session=%s: %s", session_id, exc)
        raise HTTPException(status_code=500, detail="Lỗi khi tải danh sách câu hỏi.") from None

    all_questions = q_res.data or []
    existing_followups = [
        q for q in all_questions
        if q.get("question_type") == speaking_followup.FOLLOWUP_QUESTION_TYPE
    ]
    if existing_followups:
        return {"question": redact_questions([existing_followups[0]])[0], "created": False}

    regular_questions = [
        q for q in all_questions
        if q.get("question_type") != speaking_followup.FOLLOWUP_QUESTION_TYPE
    ]
    if not regular_questions:
        raise HTTPException(status_code=409, detail="Phiên luyện chưa có câu hỏi Part 3.")

    last_q = regular_questions[-1]

    def _load_last_response():
        return (
            supabase_admin.table("responses")
            .select("id, transcript, grading_status, overall_band")
            .eq("session_id", session_id)
            .eq("question_id", last_q["id"])
            .limit(1)
            .execute()
        )

    try:
        r_res = await asyncio.to_thread(_load_last_response)
    except Exception as exc:
        logger.error("[followup] last response lookup failed session=%s: %s", session_id, exc)
        raise HTTPException(status_code=500, detail="Lỗi khi kiểm tra câu trả lời cuối.") from None

    if not r_res.data:
        raise HTTPException(
            status_code=409,
            detail="Hãy trả lời câu Part 3 cuối trước khi tạo câu hỏi nối tiếp.",
        )

    last_resp = r_res.data[0]
    if last_resp.get("grading_status") != "completed" or last_resp.get("overall_band") is None:
        raise HTTPException(
            status_code=409,
            detail="Câu Part 3 cuối chưa được chấm xong.",
        )

    try:
        followup_text = await speaking_followup.generate_followup_question(
            original_question=last_q.get("question_text") or "",
            transcript=last_resp.get("transcript") or "",
            user_id=user_id,
            session_id=session_id,
        )
    except Exception as exc:
        logger.warning(
            "[followup] generation failed session=%s error_type=%s",
            session_id, type(exc).__name__,
        )
        raise HTTPException(
            status_code=502,
            detail="Chưa tạo được câu hỏi nối tiếp lúc này. Bạn có thể hoàn thành phiên ngay.",
        ) from None

    next_order = max(int(q.get("order_num") or 0) for q in all_questions) + 1
    row_to_insert = {
        "session_id": session_id,
        "part": 3,
        "order_num": next_order,
        "question_text": followup_text,
        "question_type": speaking_followup.FOLLOWUP_QUESTION_TYPE,
    }

    def _insert_followup():
        return supabase_admin.table("questions").insert(row_to_insert).execute()

    try:
        ins_res = await asyncio.to_thread(_insert_followup)
    except Exception as exc:
        if _is_unique_violation(exc):
            logger.info("[followup] concurrent insert resolved session=%s", session_id)
            retry_res = await asyncio.to_thread(_load_questions)
            winners = [
                q for q in (retry_res.data or [])
                if q.get("question_type") == speaking_followup.FOLLOWUP_QUESTION_TYPE
            ]
            if winners:
                return {"question": redact_questions([winners[0]])[0], "created": False}
        logger.error("[followup] insert failed session=%s: %s", session_id, exc)
        raise HTTPException(status_code=500, detail="Không lưu được câu hỏi nối tiếp.") from None

    inserted = (ins_res.data or [row_to_insert])[0]
    return {"question": redact_questions([inserted])[0], "created": True}
