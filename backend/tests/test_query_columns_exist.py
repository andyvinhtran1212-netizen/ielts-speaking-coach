"""Mọi cột được `.select()` phải TỒN TẠI trong lược đồ.

VÌ SAO CẦN. `_load_pinned_class_questions` từng chọn `class_assignments.part` —
một cột KHÔNG TỒN TẠI (Part nằm trong `content_config`, mig 177). PostgREST từ
chối cả câu lệnh, và fail-closed biến nó thành 503: **mọi bài Speaking lớp đều
chặn học viên**. Toàn bộ test vẫn xanh, vì bộ giả `_Table.select()` bỏ qua danh
sách cột — nó không mô hình hoá thứ duy nhất đang hỏng.

Bộ kiểm này đọc mã thật, rút các cột được chọn, và so với lược đồ ghi ở đây.
Lược đồ được kiểm tay một lần với prod; thêm cột mới thì cập nhật cả hai chỗ —
đúng chỗ nên tốn công.

CỐ Ý không gọi DB: test phải chạy được khi không có mạng (bộ test này vốn đã
treo vì gọi Supabase thật — xem bộ nhớ dự án).
"""

from __future__ import annotations

import pathlib
import re

import pytest

_ROOT = pathlib.Path(__file__).resolve().parents[1]

# Cột THẬT, đã đối chiếu với prod 2026-08-04.
_SCHEMA = {
    "class_assignments": {
        "id", "cohort_id", "lesson_id", "skill", "content_id", "content_config",
        "title", "instructions", "due_at", "publish_at", "status", "assigned_by",
        "created_at", "updated_at",
        "kind",                       # mig 183
        "recipient_scope",            # mig 193
        # mig 473 (COURSETESTRELEASE-0082); must be on prod before this code
        "result_release_mode", "release_default_level", "release_scheduled_at",
        "release_schedule_level", "release_expected_at", "release_mode_locked_at",
        "opens_at", "late_until", "retake_of", "retake_kind",
    },
    "speaking_lesson_sets": {         # mig 183
        "id", "course_id", "lesson_no", "part", "title", "description",
        "is_active", "created_by", "created_at", "updated_at",
    },
    "speaking_lesson_set_questions": {  # mig 183
        "id", "set_id", "order_num", "question_text", "question_type",
        "topic_label", "level", "cue_card_bullets", "cue_card_reflection",
        "audio_url", "audio_path", "is_active", "created_at", "updated_at",
    },
    "responses": {
        "id", "session_id", "question_id", "audio_url", "transcript",
        "duration_seconds", "feedback_json", "improved_response", "recorded_at",
        "feedback", "overall_band", "audio_storage_path", "grading_status",
        "stt_status", "pronunciation_score", "pronunciation_fluency",
        "pronunciation_accuracy", "pronunciation_completeness",
        "pronunciation_status", "pronunciation_payload", "pronunciation_provider",
        "pronunciation_locale", "raw_transcript_text", "transcript_model",
        "transcript_reliability", "transcript_reliability_score",
        "transcript_logprobs", "assessment_confidence", "score_confidence",
        "final_band_p", "final_overall_band", "last_regraded_at",
        "last_regraded_by", "regrade_count",
        "persisted_at",               # mig 202 (NOT NULL DEFAULT now())
    },
    "class_assignment_items": {
        "id", "assignment_id", "student_id", "state", "submitted_at", "score",
        "artifact_kind", "artifact_id", "created_at", "updated_at",
        # Có từ mig 177 cùng cả bảng, và prod xác nhận 07/08/2026 (13 cột).
        # Bản ghim bỏ sót nó vì tới nay chưa mã nào `.select()` nó — tức là cái
        # sót này lặng cho tới đúng lúc có người cần cột, và khi ấy nó chặn một
        # thay đổi ĐÚNG. Ghi lại đây để lần sau khỏi đi tra prod.
        "opened_at",
        "passed_at", "mastery",       # mig 189 — cổng thuộc bài
        "timed_limit_minutes", "timed_expires_at",  # mig 280 — cutoff bất biến
    },
    "topic_questions": {
        "id", "topic_id", "part", "order_num", "question_text", "question_type",
        "cue_card_bullets", "cue_card_reflection", "is_active", "created_at",
        "audio_url", "audio_path", "level",
    },
    "topics": {"id", "title", "part", "category", "is_active", "last_rotated_at",
               "created_at", "updated_at"},
    "quiz_sessions": {          # mig 188 thêm class_assignment_item_id
        "id", "user_id", "bank_id", "code", "started_at", "ended_at",
        "duration_sec", "total_questions", "total_correct", "total_wrong",
        "accuracy", "words_mastered", "words_carried_over", "ended_by",
        "created_at", "class_assignment_item_id",
        "kind",                       # mig 189 — 'run' | 'retake'
        # mig 306 — additive managed Grammar admission/completion identity.
        "grammar_revision", "grammar_admission_kind",
        "grammar_predecessor_session_id", "grammar_mastery_completed_at", "grammar_reset_at",
    },
    "quiz_banks": {              # mig 186 thêm course_id + lesson_no
        "id", "topic_id", "code", "title", "skill_area", "meta", "words_count",
        "source", "version", "is_published", "import_batch_id",
        "created_at", "updated_at", "course_id", "lesson_no",
        # mig 306 — immutable original/current Grammar bank revision mapping.
        "grammar_canonical_code", "grammar_revision", "grammar_is_current",
        "grammar_predecessor_bank_id", "grammar_retired_at", "grammar_new_starts_enabled",
    },
    "quiz_questions": {          # mig 186 thêm why_wrong
        "id", "bank_id", "qid", "item_key", "type", "subtype", "input", "skill",
        "pair", "counts_toward_mastery", "prompt", "options", "answer", "accept",
        "segments", "mask", "pairs", "explain", "points", "audio_url",
        "grammar_article_slug", "order", "created_at", "hint", "why_wrong",
    },
    "writing_feedback": {        # mig 033 + mig 109 (version, source, parent_version, provenance)
        "id", "essay_id", "overall_band_score", "band_main_criterion",
        "band_coherence_cohesion", "band_lexical_resource",
        "band_grammatical_range", "feedback_json", "prompt_version",
        "model_used", "tokens_input", "tokens_output", "cost_usd",
        "grading_duration_ms", "created_at",
        "version", "source", "parent_version", "provenance",
    },
    "student_cohort_memberships": {  # mig 227
        "id", "student_id", "cohort_id", "is_active", "joined_at", "left_at",
        "added_by", "created_at", "updated_at",
    },
}

_SELECT = re.compile(
    r'table\(\s*"(?P<table>\w+)"\s*\)\s*(?:\n\s*)?\.select\(\s*(?P<cols>(?:"[^"]*"\s*(?:\n\s*)?)+)',
    re.M,
)

# Đường thứ HAI vào cùng một truy vấn: `_paged(db, "bảng", "cột, cột", …)` và
# `_all_rows("bảng", "cột, cột", …)` gói `.select()` lại bên trong.
#
# Bản đầu của bộ quét này chỉ biết dạng `table(...).select(...)`, nên MỌI truy
# vấn đi qua hai hàm bọc kia đều lọt — mà chúng chiếm phần lớn
# admin_class_assignments.py. Một bộ quét có lỗ đúng bằng nửa số truy vấn thì tệ
# hơn không có: nó khiến người ta tin là đã quét.
_WRAPPED = re.compile(
    r'\b(?:_paged|_all_rows)\(\s*(?:[\w.]+\s*,\s*)?'
    r'"(?P<table>\w+)"\s*,\s*(?:\n\s*)?(?P<cols>(?:"[^"]*"\s*(?:\n\s*)?)+)',
    re.M,
)


def _sources():
    for d in ("routers", "services"):
        for f in sorted((_ROOT / d).rglob("*.py")):
            yield f


def _base_column(col: str) -> str | None:
    col = col.strip()
    # bỏ phần embed của PostgREST: "tên_bảng!inner(...)"
    if not col or "(" in col or "!" in col:
        return None
    # bỏ alias trước ":" (vd: "skill_drill:content_config->skill_drill")
    if ":" in col:
        col = col.split(":", 1)[1].strip()
    # bỏ đường dẫn JSON từ "->" trở đi (gồm cả "->>")
    if "->" in col:
        col = col.split("->", 1)[0].strip()
    return col or None


def _selected_columns_from_src(where: str, src: str):
    for m in list(_SELECT.finditer(src)) + list(_WRAPPED.finditer(src)):
        table = m.group("table")
        if table not in _SCHEMA:
            continue
        raw = "".join(re.findall(r'"([^"]*)"', m.group("cols")))
        if "*" in raw:
            continue          # select("*") không kiểm được, và cũng không sai
        for col in raw.split(","):
            base = _base_column(col)
            if not base:
                continue
            yield where, table, base


def _selected_columns():
    """(file, bảng, cột) cho mọi .select() trên các bảng có trong _SCHEMA."""
    for f in _sources():
        src = f.read_text(encoding="utf-8")
        yield from _selected_columns_from_src(f"{f.parent.name}/{f.name}", src)


def test_the_scan_actually_finds_queries():
    """Regex không khớp gì thì test này 'xanh' mà chẳng kiểm gì — đúng cái bẫy
    đã ghi trong bộ nhớ dự án."""
    found = list(_selected_columns())
    assert len(found) >= 10, f"chỉ rút được {len(found)} cột — regex hỏng?"


def test_the_scan_covers_the_WRAPPED_query_form_too():
    """Chốt riêng cho lỗ đã từng có: bộ quét chỉ biết `table().select()` sẽ bỏ
    lọt mọi truy vấn đi qua `_paged`/`_all_rows`, mà đó là phần lớn truy vấn của
    admin_class_assignments.py. Xanh-mà-không-quét-gì là hỏng nguy hiểm hơn đỏ."""
    hits = 0
    for f in _sources():
        hits += len(_WRAPPED.findall(f.read_text(encoding="utf-8")))
    assert hits >= 5, f"chỉ khớp {hits} lời gọi bọc — regex _WRAPPED hỏng?"


@pytest.mark.parametrize("where,table,col", list(_selected_columns()),
                         ids=lambda v: str(v))
def test_every_selected_column_exists(where, table, col):
    assert col in _SCHEMA[table], (
        f"{where} chọn {table}.{col} — cột này KHÔNG có trong lược đồ. "
        f"PostgREST sẽ từ chối CẢ câu lệnh, không chỉ bỏ qua cột thừa."
    )


def test_json_alias_and_path_still_validate_base_column():
    good = list(_selected_columns_from_src(
        "fake.py",
        'db.table("class_assignments").select("id, skill_drill:content_config->skill_drill")',
    ))
    assert good == [
        ("fake.py", "class_assignments", "id"),
        ("fake.py", "class_assignments", "content_config"),
    ]
    assert all(col in _SCHEMA[table] for _w, table, col in good)

    bad = list(_selected_columns_from_src(
        "fake.py",
        'db.table("class_assignments").select("skill_drill:missing_col->skill_drill, other->>key")',
    ))
    assert bad == [
        ("fake.py", "class_assignments", "missing_col"),
        ("fake.py", "class_assignments", "other"),
    ]
    for where, table, col in bad:
        with pytest.raises(AssertionError, match=col):
            test_every_selected_column_exists(where, table, col)
