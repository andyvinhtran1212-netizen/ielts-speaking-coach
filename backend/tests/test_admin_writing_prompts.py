"""Tests for /admin/writing/prompts/* — Phase 2.3a-1 prompts library.

Mirrors the test pattern from test_admin_writing.py:
  • TestClient on the real app (not Depends overrides).
  • Auth gate: a missing Authorization header returns 401 BEFORE
    Pydantic body validation runs.
  • Pydantic body validation: invalid task_type / difficulty /
    short prompt_text → 422.
  • Happy path: patch routers.admin_writing_prompts.require_admin
    with AsyncMock and routers.admin_writing_prompts.supabase_admin
    with a MagicMock chain so we don't touch the real DB.
"""

from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock, patch

from fastapi.testclient import TestClient

from services import writing_prompt_analysis


def _client() -> TestClient:
    from main import app
    return TestClient(app)


_ADMIN_AUTH = {"Authorization": "Bearer fake.admin.jwt"}
_ADMIN_USER = {"id": "00000000-0000-0000-0000-00000000aaaa", "email": "admin@x"}
_PROMPT_ID  = "00000000-0000-0000-0000-00000000bbbb"


def _valid_create_body() -> dict:
    return {
        "task_type":   "task2",
        "prompt_text": "Some people believe that climate change is the most pressing issue of our time. Discuss both views and give your opinion.",
        "title":       "Climate change priority",
        "difficulty":  "intermediate",
        "tags":        ["environment", "opinion"],
    }


# ── Auth gate ────────────────────────────────────────────────────────


def test_list_prompts_requires_auth_header():
    """Missing Authorization → 401 before any DB call."""
    r = _client().get("/admin/writing/prompts")
    assert r.status_code == 401


def test_create_prompt_requires_auth_header():
    r = _client().post("/admin/writing/prompts", json=_valid_create_body())
    assert r.status_code == 401


# ── Pydantic body validation ─────────────────────────────────────────


def test_create_prompt_rejects_invalid_task_type():
    body = _valid_create_body()
    body["task_type"] = "task3"
    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)):
        r = _client().post("/admin/writing/prompts", json=body, headers=_ADMIN_AUTH)
    assert r.status_code == 422


def test_create_prompt_rejects_short_prompt_text():
    """min_length=10 keeps placeholder strings out of the library."""
    body = _valid_create_body()
    body["prompt_text"] = "too short"
    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)):
        r = _client().post("/admin/writing/prompts", json=body, headers=_ADMIN_AUTH)
    assert r.status_code == 422


def test_create_prompt_rejects_invalid_difficulty():
    body = _valid_create_body()
    body["difficulty"] = "expert"  # not in {beginner, intermediate, advanced}
    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)):
        r = _client().post("/admin/writing/prompts", json=body, headers=_ADMIN_AUTH)
    assert r.status_code == 422


# ── Happy paths (DB stubbed) ─────────────────────────────────────────


def test_list_prompts_admin_returns_array():
    """Filter chain returns an array under {"prompts": [...]} key."""
    mock_db = MagicMock()
    chain = (mock_db.table.return_value
             .select.return_value
             .order.return_value
             .limit.return_value
             .eq.return_value
             .eq.return_value
             .eq.return_value)
    chain.execute.return_value = MagicMock(data=[
        {"id": _PROMPT_ID, "task_type": "task2",
         "title": "Sample", "is_active": True},
    ])

    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db):
        r = _client().get(
            "/admin/writing/prompts?task_type=task2&difficulty=intermediate",
            headers=_ADMIN_AUTH,
        )

    assert r.status_code == 200
    body = r.json()
    assert "prompts" in body
    assert isinstance(body["prompts"], list)
    assert body["prompts"][0]["title"] == "Sample"


def test_create_prompt_stamps_created_by_and_returns_201():
    """POST returns 201 + the inserted row, and `created_by` is
    auto-stamped to the calling admin's user id."""
    mock_db = MagicMock()
    insert_chain = mock_db.table.return_value.insert.return_value
    # Echo whatever payload was passed in so we can assert created_by
    # made it into the insert call.
    insert_chain.execute.return_value = MagicMock(data=[
        {"id": _PROMPT_ID, **_valid_create_body(),
         "created_by": _ADMIN_USER["id"], "is_active": True},
    ])

    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db):
        r = _client().post(
            "/admin/writing/prompts",
            json=_valid_create_body(),
            headers=_ADMIN_AUTH,
        )

    assert r.status_code == 201
    assert r.json()["title"] == "Climate change priority"
    assert r.json()["created_by"] == _ADMIN_USER["id"]

    # The handler must include `created_by` in the insert payload.
    insert_call_payload = mock_db.table.return_value.insert.call_args[0][0]
    assert insert_call_payload["created_by"] == _ADMIN_USER["id"]


def test_get_prompt_not_found_returns_404():
    """Empty rows from Supabase → 404 (not a silent empty body)."""
    mock_db = MagicMock()
    chain = (mock_db.table.return_value
             .select.return_value
             .eq.return_value
             .limit.return_value)
    chain.execute.return_value = MagicMock(data=[])

    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db):
        r = _client().get(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            headers=_ADMIN_AUTH,
        )

    assert r.status_code == 404


def test_patch_prompt_partial_update_only_writes_provided_fields():
    """PATCH with `{title: ...}` must only push `title` into the
    update payload, not the full Pydantic model with None defaults
    for the other columns (which would clobber existing data)."""
    mock_db = MagicMock()
    update_chain = mock_db.table.return_value.update.return_value.eq.return_value
    update_chain.execute.return_value = MagicMock(data=[
        {"id": _PROMPT_ID, "title": "New title", "is_active": True},
    ])

    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db):
        r = _client().patch(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            json={"title": "New title"},
            headers=_ADMIN_AUTH,
        )

    assert r.status_code == 200
    assert r.json()["title"] == "New title"

    # The handler must call .update({"title": "New title"}) — NOT
    # {"title": ..., "task_type": None, "prompt_text": None, ...}.
    update_payload = mock_db.table.return_value.update.call_args[0][0]
    assert update_payload == {"title": "New title"}


def test_patch_prompt_clears_nullable_difficulty():
    """An explicit JSON null clears a nullable column; omission still means no-op."""
    mock_db = MagicMock()
    mock_db.table.return_value.update.return_value.eq.return_value.execute.return_value = MagicMock(
        data=[{"id": _PROMPT_ID, "difficulty": None, "is_active": True}],
    )

    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db):
        r = _client().patch(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            json={"difficulty": None},
            headers=_ADMIN_AUTH,
        )

    assert r.status_code == 200
    assert mock_db.table.return_value.update.call_args[0][0] == {"difficulty": None}


def test_patch_prompt_rejects_null_for_required_field():
    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", MagicMock()):
        r = _client().patch(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            json={"title": None},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 422


def test_delete_soft_deletes_via_is_active_false():
    """DELETE flips only is_active=false; image columns and analysis stay intact (#123).

    No pre-read SELECT runs before UPDATE; empty UPDATE result returns 404.
    """
    mock_db = MagicMock()
    update_chain = mock_db.table.return_value.update.return_value.eq.return_value
    update_chain.execute.return_value = MagicMock(data=[
        {"id": _PROMPT_ID, "is_active": False},
    ])

    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db):
        r = _client().delete(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            headers=_ADMIN_AUTH,
        )

    assert r.status_code == 200
    assert "deactivated" in r.json()["message"].lower()

    mock_db.table.return_value.select.assert_not_called()
    assert mock_db.table.return_value.update.call_args[0][0] == {"is_active": False}
    mock_db.table.return_value.delete.assert_not_called()


def test_delete_returns_404_when_prompt_missing():
    mock_db = MagicMock()
    mock_db.table.return_value.update.return_value.eq.return_value.execute.return_value = (
        MagicMock(data=[])
    )
    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db):
        r = _client().delete(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 404
    assert r.json()["detail"] == "Prompt not found"
    mock_db.table.return_value.select.assert_not_called()


def test_delete_retains_published_storage_object_when_image_exists():
    """Archiving keeps both prompt image columns and the Storage object untouched."""
    mock_db = MagicMock()
    update_chain = mock_db.table.return_value.update.return_value.eq.return_value
    update_chain.execute.return_value = MagicMock(data=[
        {"id": _PROMPT_ID, "is_active": False},
    ])

    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db), \
         patch("routers.admin_writing_prompts.delete_prompt_image") as remove:
        r = _client().delete(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            headers=_ADMIN_AUTH,
        )

    assert r.status_code == 200
    assert mock_db.table.return_value.update.call_args[0][0] == {"is_active": False}
    mock_db.table.return_value.select.assert_not_called()
    remove.assert_not_called()


def test_pending_assignment_keeps_chart_url_for_archived_prompt():
    """WR-PROMPT-ARCHIVE-KEEP-IMAGE-1 (#123): learner readback preserves chart URL."""
    from routers import writing_student

    chart_url = "https://cdn.example.test/charts/task1.png"
    mock_db = MagicMock()
    (
        mock_db.table.return_value.select.return_value
        .eq.return_value.eq.return_value.limit.return_value.execute.return_value
    ) = MagicMock(data=[{
        "id": "a-1",
        "status": "pending",
        "prompt_id": _PROMPT_ID,
        "writing_prompts": {
            "id": _PROMPT_ID,
            "title": "Archived Task 1",
            "prompt_text": "Describe the chart.",
            "task_type": "task1_academic",
            "difficulty": "intermediate",
            "prompt_image_url": chart_url,
            "is_active": False,
        },
    }])

    with patch.object(writing_student, "supabase_admin", mock_db):
        assignment = writing_student._resolve_active_assignment("student-1", "a-1")

    assert assignment["writing_prompts"]["prompt_image_url"] == chart_url


def test_mock_exam_content_keeps_chart_url_for_archived_prompt():
    """WR-PROMPT-ARCHIVE-KEEP-IMAGE-1 (#123): mock exam sitting keeps Task 1 chart URL."""
    from services import mock_exam_service

    chart_url = "https://cdn.example.test/charts/mock-task1.png"
    mock_db = MagicMock()
    (
        mock_db.table.return_value.select.return_value
        .eq.return_value.limit.return_value.execute.return_value
    ) = MagicMock(data=[{
        "id": _PROMPT_ID,
        "task_type": "task1_academic",
        "prompt_text": "Summarize the diagram.",
        "title": "Archived Mock Task 1",
        "prompt_image_url": chart_url,
    }])

    with patch.object(mock_exam_service, "supabase_admin", mock_db), \
         patch.object(mock_exam_service, "get_published_exam_by_id", return_value={
             "id": "exam-1",
             "writing_task1_prompt_id": _PROMPT_ID,
             "writing_task2_prompt_id": None,
         }):
        content = mock_exam_service.get_exam_content_for_sitting({
            "mock_exam_id": "exam-1",
            "assigned_skills": ["writing"],
        })

    assert content["writing_task1"]["prompt_image_url"] == chart_url


# ── Phase 2.3c-1 — image upload + image-on-create ───────────────────


def test_upload_image_happy_path_returns_url_and_public_id():
    """Admin uploads a PNG, gets back the public Storage URL +
    public_id. The admin UI then passes both through the next
    create/PATCH so the row stores them."""
    fake_response = {
        "url":       "https://res.cloudinary.com/x/image/upload/test.png",
        "public_id": "aver/writing/prompt_images/abc",
        "width":     1024,
        "height":    768,
    }

    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.upload_prompt_image",
                return_value=fake_response) as mock_upload:
        # PNG signature so the SDK call shape is realistic, even
        # though we mock at the service boundary.
        files = {"file": ("chart.png", b"\x89PNG\r\n\x1a\n" + b"\x00" * 64,
                          "image/png")}
        r = _client().post(
            "/admin/writing/prompts/upload-image",
            files=files,
            headers=_ADMIN_AUTH,
        )

    assert r.status_code == 201
    body = r.json()
    assert body["url"]       == fake_response["url"]
    assert body["public_id"] == fake_response["public_id"]
    assert body["width"]     == 1024
    # filename_hint forwarded so the service can log it.
    assert mock_upload.call_args.kwargs["filename_hint"] == "chart.png"


def test_upload_image_rejects_non_image_content_type():
    """FR-003: text/plain → structured 415 before the upload service is touched."""
    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.upload_prompt_image") as mock_upload:
        files = {"file": ("notes.txt", b"hello", "text/plain")}
        r = _client().post(
            "/admin/writing/prompts/upload-image",
            files=files,
            headers=_ADMIN_AUTH,
        )

    assert r.status_code == 415
    assert r.json()["detail"]["error_code"] == "unsupported_media_type"
    assert r.json()["detail"]["allowed"] == ["image/png", "image/jpeg", "image/webp"]
    mock_upload.assert_not_called()


def test_upload_image_requires_auth_header():
    """Missing Authorization → 401 before any upload-service call."""
    with patch("routers.admin_writing_prompts.upload_prompt_image") as mock_upload:
        files = {"file": ("chart.png", b"\x89PNG\r\n\x1a\n", "image/png")}
        r = _client().post("/admin/writing/prompts/upload-image", files=files)

    assert r.status_code == 401
    mock_upload.assert_not_called()


def test_discard_unattached_prompt_image_is_admin_only_and_path_scoped():
    mock_db = MagicMock()
    (mock_db.table.return_value.select.return_value.eq.return_value
     .limit.return_value.execute.return_value) = MagicMock(data=[])
    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db), \
         patch("routers.admin_writing_prompts.delete_prompt_image",
               return_value=True) as remove:
        r = _client().post(
            "/admin/writing/prompts/discard-image",
            json={"public_id": "prompts/orphan.png"},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 200
    assert r.json() == {"discarded": True, "public_id": "prompts/orphan.png"}
    remove.assert_called_once_with("prompts/orphan.png")

    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.delete_prompt_image") as remove:
        rejected = _client().post(
            "/admin/writing/prompts/discard-image",
            json={"public_id": "other-bucket/file.png"},
            headers=_ADMIN_AUTH,
        )
    assert rejected.status_code == 400
    remove.assert_not_called()


def test_discard_image_refuses_path_still_referenced_by_prompt():
    mock_db = MagicMock()
    (mock_db.table.return_value.select.return_value.eq.return_value
     .limit.return_value.execute.return_value) = MagicMock(data=[{"id": _PROMPT_ID}])
    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db), \
         patch("routers.admin_writing_prompts.delete_prompt_image") as remove:
        r = _client().post(
            "/admin/writing/prompts/discard-image",
            json={"public_id": "prompts/live.png"},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 409
    remove.assert_not_called()


def test_create_prompt_persists_image_fields_when_provided():
    """POST /prompts with image_url + public_id sends both into the
    Supabase insert payload. Pinning this protects the data path
    from a future regression that drops the new fields from the
    Pydantic model_dump()."""
    mock_db = MagicMock()
    insert_chain = mock_db.table.return_value.insert.return_value
    insert_chain.execute.return_value = MagicMock(data=[{
        "id":        _PROMPT_ID,
        "task_type": "task1_academic",
        "title":     "Bar chart prompt",
        "prompt_image_url":       "https://cdn/x.png",
        "prompt_image_public_id": "aver/writing/prompt_images/x",
        "is_active": True,
    }])

    payload = {
        "task_type":              "task1_academic",
        "prompt_text":             "The chart shows the proportion of energy produced from various sources.",
        "title":                   "Bar chart prompt",
        "prompt_image_url":        "https://res.cloudinary.com/x/image/upload/x.png",
        "prompt_image_public_id":  "aver/writing/prompt_images/x",
    }

    # This is a task1_academic prompt with a new image → the create handler now
    # schedules answer-key extraction. Stub the BG task so it never hits network.
    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db), \
         patch("services.writing_prompt_analysis.mark_analysis_pending"), \
         patch("services.writing_prompt_analysis.run_and_store_analysis"):
        r = _client().post(
            "/admin/writing/prompts",
            json=payload,
            headers=_ADMIN_AUTH,
        )

    assert r.status_code == 201

    sent = mock_db.table.return_value.insert.call_args[0][0]
    assert sent["prompt_image_url"]       == payload["prompt_image_url"]
    assert sent["prompt_image_public_id"] == payload["prompt_image_public_id"]
    # Audit field still stamped from the auth context.
    assert sent["created_by"] == _ADMIN_USER["id"]


def test_create_prompt_rejects_unpaired_image_fields():
    body = _t1_create_body()
    body["prompt_image_public_id"] = None
    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", MagicMock()):
        r = _client().post("/admin/writing/prompts", json=body, headers=_ADMIN_AUTH)
    assert r.status_code == 422


# ── Task 1 answer-key: extraction trigger + review endpoints ──────────

def _t1_create_body() -> dict:
    return {
        "task_type":              "task1_academic",
        "prompt_text":            "The chart below shows energy consumption from 2000 to 2020 in detail.",
        "title":                  "Energy consumption",
        "prompt_image_url":       "https://cur/writing-images/prompts/new.png",
        "prompt_image_public_id": "prompts/new.png",
    }


def _valid_analysis() -> dict:
    return {
        "chart_type": "bar",
        "overview": "Tiêu thụ năng lượng tăng 2000–2020.",
        "key_features": ["Điện tăng mạnh", "Than giảm"],
        "notable_data": [{"label": "Điện 2020", "value": "45", "unit": "%"}],
    }


def test_create_task1_prompt_triggers_analysis():
    mock_db = MagicMock()
    row = {"id": _PROMPT_ID, **_t1_create_body(),
           "prompt_image_analysis_public_id": None, "is_active": True}
    mock_db.table.return_value.insert.return_value.execute.return_value = MagicMock(data=[row])

    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db), \
         patch("services.writing_prompt_analysis.mark_analysis_pending") as mark, \
         patch("services.writing_prompt_analysis.run_and_store_analysis") as run:
        mark.return_value = "pending-token"
        r = _client().post("/admin/writing/prompts", json=_t1_create_body(), headers=_ADMIN_AUTH)

    assert r.status_code == 201
    mark.assert_called_once_with(_PROMPT_ID, "prompts/new.png")
    # The requesting admin is carried into the ai_usage_logs context.
    run.assert_called_once_with(_PROMPT_ID, "pending-token",
                                requested_by=_ADMIN_USER["id"], trigger="create")


def test_create_task2_prompt_does_not_trigger_analysis():
    mock_db = MagicMock()
    mock_db.table.return_value.insert.return_value.execute.return_value = MagicMock(
        data=[{"id": _PROMPT_ID, **_valid_create_body(), "is_active": True}])

    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db), \
         patch("services.writing_prompt_analysis.mark_analysis_pending") as mark, \
         patch("services.writing_prompt_analysis.run_and_store_analysis") as run:
        r = _client().post("/admin/writing/prompts", json=_valid_create_body(), headers=_ADMIN_AUTH)

    assert r.status_code == 201
    mark.assert_not_called()
    run.assert_not_called()


def test_patch_title_only_does_not_retrigger_analysis():
    """A title edit while image analysis is pending must not duplicate the AI call."""
    mock_db = MagicMock()
    mock_db.table.return_value.update.return_value.eq.return_value.execute.return_value = MagicMock(
        data=[{"id": _PROMPT_ID, "task_type": "task1_academic",
               "prompt_image_url": "https://cur/x.png",
               "prompt_image_public_id": "prompts/x.png",
               "prompt_image_analysis_public_id": None,
               "prompt_image_analysis_status": "pending",
               "title": "New title", "is_active": True}])

    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db), \
         patch("services.writing_prompt_analysis.mark_analysis_pending") as mark, \
         patch("services.writing_prompt_analysis.run_and_store_analysis") as run:
        r = _client().patch(f"/admin/writing/prompts/{_PROMPT_ID}",
                            json={"title": "New title"}, headers=_ADMIN_AUTH)

    assert r.status_code == 200
    mark.assert_not_called()
    run.assert_not_called()


def test_patch_remove_image_clears_analysis_and_retains_old_storage_object():
    mock_db = MagicMock()
    select_chain = (mock_db.table.return_value.select.return_value
                    .eq.return_value.limit.return_value)
    select_chain.execute.return_value = MagicMock(data=[{
        "id": _PROMPT_ID,
        "task_type": "task1_academic",
        "prompt_image_url": "https://cur/old.png",
        "prompt_image_public_id": "prompts/old.png",
        "prompt_image_analysis_public_id": "prompts/old.png",
    }])
    update_chain = mock_db.table.return_value.update.return_value.eq.return_value
    update_chain.execute.return_value = MagicMock(data=[{
        "id": _PROMPT_ID,
        "task_type": "task1_academic",
        "prompt_image_url": None,
        "prompt_image_public_id": None,
        "prompt_image_analysis_public_id": None,
    }])

    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db), \
         patch("routers.admin_writing_prompts.delete_prompt_image") as remove, \
         patch("services.writing_prompt_analysis.mark_analysis_pending") as mark:
        r = _client().patch(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            json={"prompt_image_url": None, "prompt_image_public_id": None},
            headers=_ADMIN_AUTH,
        )

    assert r.status_code == 200
    payload = mock_db.table.return_value.update.call_args[0][0]
    assert payload["prompt_image_analysis"] is None
    assert payload["prompt_image_analysis_reviewed"] is False
    assert payload["prompt_image_analysis_public_id"] is None
    remove.assert_not_called()
    mark.assert_not_called()


def test_patch_replace_image_retains_old_object_and_triggers_new_analysis():
    mock_db = MagicMock()
    (mock_db.table.return_value.select.return_value.eq.return_value
     .limit.return_value.execute.return_value) = MagicMock(data=[{
        "id": _PROMPT_ID,
        "task_type": "task1_academic",
        "prompt_image_url": "https://cur/old.png",
        "prompt_image_public_id": "prompts/old.png",
        "prompt_image_analysis_public_id": "prompts/old.png",
    }])
    (mock_db.table.return_value.update.return_value.eq.return_value
     .eq.return_value.eq.return_value.execute.return_value) = MagicMock(data=[{
        "id": _PROMPT_ID,
        "task_type": "task1_academic",
        "prompt_image_url": "https://cur/new.png",
        "prompt_image_public_id": "prompts/new.png",
        "prompt_image_analysis_public_id": None,
    }])

    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db), \
         patch("routers.admin_writing_prompts.delete_prompt_image") as remove, \
         patch("services.writing_prompt_analysis.mark_analysis_pending") as mark, \
         patch("services.writing_prompt_analysis.run_and_store_analysis") as run:
        mark.return_value = "pending-token"
        r = _client().patch(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            json={
                "prompt_image_url": "https://cur/new.png",
                "prompt_image_public_id": "prompts/new.png",
            },
            headers=_ADMIN_AUTH,
        )

    assert r.status_code == 200
    remove.assert_not_called()
    mark.assert_called_once_with(_PROMPT_ID, "prompts/new.png")
    run.assert_called_once_with(_PROMPT_ID, "pending-token",
                                requested_by=_ADMIN_USER["id"], trigger="update")


def test_reanalyze_endpoint_schedules_for_task1():
    mock_db = MagicMock()
    (mock_db.table.return_value.select.return_value.eq.return_value
     .limit.return_value.execute.return_value) = MagicMock(
        data=[{"id": _PROMPT_ID, "task_type": "task1_academic",
               "prompt_image_url": "https://cur/x.png",
               "prompt_image_public_id": "prompts/x.png"}])

    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db), \
         patch("services.writing_prompt_analysis.mark_analysis_pending") as mark, \
         patch("services.writing_prompt_analysis.run_and_store_analysis") as run:
        mark.return_value = "pending-token"
        r = _client().post(f"/admin/writing/prompts/{_PROMPT_ID}/reanalyze", headers=_ADMIN_AUTH)

    assert r.status_code == 202
    assert r.json()["status"] == "pending"
    mark.assert_called_once_with(str(_PROMPT_ID), "prompts/x.png")
    run.assert_called_once_with(str(_PROMPT_ID), "pending-token",
                                requested_by=_ADMIN_USER["id"], trigger="reanalyze")


def test_reanalyze_rejects_non_task1():
    mock_db = MagicMock()
    (mock_db.table.return_value.select.return_value.eq.return_value
     .limit.return_value.execute.return_value) = MagicMock(
        data=[{"id": _PROMPT_ID, "task_type": "task2", "prompt_image_url": None}])

    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db):
        r = _client().post(f"/admin/writing/prompts/{_PROMPT_ID}/reanalyze", headers=_ADMIN_AUTH)

    assert r.status_code == 400


def test_review_analysis_approves_and_sets_ready():
    mock_db = MagicMock()
    select_chain = (mock_db.table.return_value.select.return_value
                    .eq.return_value.limit.return_value)
    select_chain.execute.return_value = MagicMock(data=[{
        "id": _PROMPT_ID, "task_type": "task1_academic",
        "prompt_image_url": "https://cur/x.png",
        "prompt_image_public_id": "prompts/x.png",
        "prompt_image_analysis_status": "ready",
    }])
    update_chain = (mock_db.table.return_value.update.return_value
                    .eq.return_value.eq.return_value.eq.return_value)
    update_chain.execute.return_value = MagicMock(data=[
        {"id": _PROMPT_ID, "prompt_image_analysis_reviewed": True,
         "prompt_image_analysis_status": "ready"}])

    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db):
        r = _client().patch(f"/admin/writing/prompts/{_PROMPT_ID}/analysis",
                            json={"analysis": _valid_analysis(), "reviewed": True,
                                  "expected_image_public_id": "prompts/x.png"},
                            headers=_ADMIN_AUTH)

    assert r.status_code == 200
    payload = mock_db.table.return_value.update.call_args[0][0]
    assert payload["prompt_image_analysis_reviewed"] is True
    assert payload["prompt_image_analysis_status"] == "ready"
    assert payload["prompt_image_analysis"]["overview"].startswith("Tiêu thụ")


def test_review_analysis_rejects_while_reanalysis_is_pending():
    mock_db = MagicMock()
    (mock_db.table.return_value.select.return_value.eq.return_value
     .limit.return_value.execute.return_value) = MagicMock(data=[{
        "id": _PROMPT_ID, "task_type": "task1_academic",
        "prompt_image_url": "https://cur/x.png",
        "prompt_image_public_id": "prompts/x.png",
        "prompt_image_analysis_status": "pending",
    }])
    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db):
        r = _client().patch(
            f"/admin/writing/prompts/{_PROMPT_ID}/analysis",
            json={"analysis": _valid_analysis(), "reviewed": True,
                  "expected_image_public_id": "prompts/x.png"},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 409
    mock_db.table.return_value.update.assert_not_called()


def test_review_analysis_rejects_stale_image_fingerprint():
    mock_db = MagicMock()
    (mock_db.table.return_value.select.return_value.eq.return_value
     .limit.return_value.execute.return_value) = MagicMock(data=[{
        "id": _PROMPT_ID, "task_type": "task1_academic",
        "prompt_image_url": "https://cur/new.png",
        "prompt_image_public_id": "prompts/new.png",
    }])
    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", mock_db):
        r = _client().patch(
            f"/admin/writing/prompts/{_PROMPT_ID}/analysis",
            json={"analysis": _valid_analysis(), "reviewed": True,
                  "expected_image_public_id": "prompts/old.png"},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 409
    mock_db.table.return_value.update.assert_not_called()


def test_review_analysis_rejects_invalid_schema():
    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", MagicMock()):
        r = _client().patch(f"/admin/writing/prompts/{_PROMPT_ID}/analysis",
                            json={"analysis": {"chart_type": "not_a_type"}, "reviewed": True},
                            headers=_ADMIN_AUTH)
    assert r.status_code == 422


# ── PC-J458: review guard must match the "!= pending" check ──────────
#
# The handler rejects a `pending` analysis up front, so `failed` and NULL
# (never analysed) are reviewable. The UPDATE guard has to admit exactly
# the same states, or a failed/unanalysed answer key can never be approved.
# `_ReviewPromptStore` evaluates the UPDATE's own PostgREST predicates
# against the row as it is at write time, with SQL NULL semantics.


class _ReviewPromptStore:
    def __init__(self, row: dict, before_update=None):
        self.row = dict(row)
        self.before_update = before_update
        self.writes = 0

    def table(self, name: str):
        assert name == "writing_prompts"
        return _ReviewPromptQuery(self)


def _review_term_matches(row: dict, column: str, op: str, value) -> bool:
    current = row.get(column)
    if op == "eq":
        return current is not None and current == value
    if op == "neq":
        return current is not None and current != value
    if op == "is":
        assert value == "null"
        return current is None
    if op == "in":
        return current is not None and current in value
    raise AssertionError(f"unsupported filter op {op!r}")


def _review_or_terms(expr: str) -> list[tuple[str, str, object]]:
    terms, depth, start = [], 0, 0
    for i, ch in enumerate(expr + ","):
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        elif ch == "," and depth == 0:
            terms.append(expr[start:i])
            start = i + 1
    parsed = []
    for term in terms:
        column, op, value = term.split(".", 2)
        if op == "in":
            assert value.startswith("(") and value.endswith(")")
            value = tuple(value[1:-1].split(","))
        parsed.append((column, op, value))
    return parsed


class _ReviewPromptQuery:
    def __init__(self, store: _ReviewPromptStore):
        self.store = store
        self.payload = None
        self.filters: list = []

    def select(self, _cols):
        return self

    def update(self, payload):
        self.payload = dict(payload)
        return self

    def limit(self, _n):
        return self

    def eq(self, column, value):
        self.filters.append([(column, "eq", value)])
        return self

    def neq(self, column, value):
        self.filters.append([(column, "neq", value)])
        return self

    def is_(self, column, value):
        self.filters.append([(column, "is", value)])
        return self

    def in_(self, column, values):
        self.filters.append([(column, "in", tuple(values))])
        return self

    def or_(self, expr):
        self.filters.append(_review_or_terms(expr))
        return self

    def _matches(self) -> bool:
        row = self.store.row
        return all(
            any(_review_term_matches(row, *term) for term in group)
            for group in self.filters
        )

    def execute(self):
        if self.payload is None:
            return MagicMock(data=[dict(self.store.row)] if self._matches() else [])
        if self.store.before_update is not None:
            hook, self.store.before_update = self.store.before_update, None
            hook(self.store.row)
        if not self._matches():
            return MagicMock(data=[])
        self.store.row.update(self.payload)
        self.store.writes += 1
        return MagicMock(data=[dict(self.store.row)])


def _review_store_row(status, public_id: str = "prompts/x.png",
                      analysis_public_id: str | None = None) -> dict:
    return {
        "id": _PROMPT_ID, "task_type": "task1_academic",
        "prompt_image_url": "https://cur/x.png",
        "prompt_image_public_id": public_id,
        "prompt_image_analysis_public_id": analysis_public_id,
        "prompt_image_analysis_status": status,
        "prompt_image_analysis_error": "model timeout" if status == "failed" else None,
        "prompt_image_analysis_reviewed": False,
    }


def _patch_review(store: _ReviewPromptStore, expected_public_id: str = "prompts/x.png"):
    with patch("routers.admin_writing_prompts.require_admin",
               new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_prompts.supabase_admin", store), \
         patch("routers.admin_writing_prompts.attach_signed_image_urls"):
        return _client().patch(
            f"/admin/writing/prompts/{_PROMPT_ID}/analysis",
            json={"analysis": _valid_analysis(), "reviewed": True,
                  "expected_image_public_id": expected_public_id},
            headers=_ADMIN_AUTH,
        )


def test_review_analysis_saves_after_failed_analysis():
    store = _ReviewPromptStore(_review_store_row("failed"))
    r = _patch_review(store)
    assert r.status_code == 200, r.text
    assert store.writes == 1
    assert store.row["prompt_image_analysis_status"] == "ready"
    assert store.row["prompt_image_analysis_error"] is None
    assert store.row["prompt_image_analysis_reviewed"] is True
    assert r.json()["prompt_image_analysis_status"] == "ready"
    # PC-J470: the approved key is stamped with the image it was reviewed
    # against, so it no longer reads as "needs analysis" (backfill target).
    assert store.row["prompt_image_analysis_public_id"] == "prompts/x.png"
    assert r.json()["prompt_image_analysis_public_id"] == "prompts/x.png"
    assert writing_prompt_analysis.image_needs_analysis(store.row) is False


def test_review_analysis_saves_when_never_analysed():
    store = _ReviewPromptStore(_review_store_row(None))
    r = _patch_review(store)
    assert r.status_code == 200, r.text
    assert store.writes == 1
    assert store.row["prompt_image_analysis_status"] == "ready"
    assert store.row["prompt_image_analysis_reviewed"] is True
    assert store.row["prompt_image_analysis_public_id"] == "prompts/x.png"
    assert r.json()["prompt_image_analysis_public_id"] == "prompts/x.png"
    assert writing_prompt_analysis.image_needs_analysis(store.row) is False


def test_review_analysis_ready_keeps_current_fingerprint():
    store = _ReviewPromptStore(
        _review_store_row("ready", analysis_public_id="prompts/x.png"))
    r = _patch_review(store)
    assert r.status_code == 200, r.text
    assert store.writes == 1
    assert store.row["prompt_image_analysis_status"] == "ready"
    assert store.row["prompt_image_analysis_reviewed"] is True
    assert store.row["prompt_image_analysis_public_id"] == "prompts/x.png"
    assert writing_prompt_analysis.image_needs_analysis(store.row) is False


def test_backfill_skips_answer_key_reviewed_after_failed_analysis():
    """`backfill_prompt_analysis --execute` re-extracts every row its target
    query returns; a key approved after a failed analysis must not be one."""
    from scripts.backfill_prompt_analysis import _enumerate_targets

    store = _ReviewPromptStore(_review_store_row("failed"))
    assert _patch_review(store).status_code == 200

    db = MagicMock()
    (db.table.return_value.select.return_value.eq.return_value
     .not_.is_.return_value.eq.return_value.execute.return_value) = MagicMock(
        data=[dict(store.row)])
    assert _enumerate_targets(db) == []


def test_review_analysis_store_still_rejects_pending():
    store = _ReviewPromptStore(_review_store_row("pending"))
    r = _patch_review(store)
    assert r.status_code == 409
    assert r.json()["detail"] == "Image analysis is still pending; wait before reviewing"
    assert store.writes == 0
    assert store.row["prompt_image_analysis_status"] == "pending"
    assert store.row["prompt_image_analysis_public_id"] is None


def test_review_analysis_store_still_rejects_stale_image():
    store = _ReviewPromptStore(_review_store_row("failed", public_id="prompts/new.png"))
    r = _patch_review(store, expected_public_id="prompts/old.png")
    assert r.status_code == 409
    assert r.json()["detail"] == "Prompt image changed; reload the answer key before saving"
    assert store.writes == 0
    assert store.row["prompt_image_analysis_status"] == "failed"
    assert store.row["prompt_image_analysis_public_id"] is None


def test_review_analysis_rejects_reanalysis_started_after_read():
    """Read sees `failed`; a reanalyze marks the row `pending` before the
    UPDATE runs. The guarded UPDATE must match 0 rows → 409, no write."""
    def reanalysis_starts(row: dict) -> None:
        row["prompt_image_analysis_status"] = "pending"
        row["prompt_image_analysis_error"] = None

    store = _ReviewPromptStore(_review_store_row("failed"), before_update=reanalysis_starts)
    r = _patch_review(store)
    assert r.status_code == 409
    assert store.writes == 0
    assert store.row["prompt_image_analysis_status"] == "pending"
    assert store.row["prompt_image_analysis_reviewed"] is False
    assert store.row["prompt_image_analysis_public_id"] is None
