"""ENROLL-0060 T07 (G05-T07, FR-043): POST /api/contact.

Anyone, signed in or not, can leave a question on /contact. The route is open
to strangers, so it never mails anyone and accepts no attachment; it only
stores one row in ``contact_messages`` (migration 390).

* ``website`` is a honeypot: a person never sees it, a form-filling bot does.
  A filled one is answered 202 exactly like a real send and writes nothing.
* The limit (3 per hour per keyed hash of the client IP, 5 per day per
  address) lives in ``fn_contact_submit`` so it holds across every worker and
  a refused call writes nothing. A counter or database failure refuses with
  503 (fail closed): a contact form that silently drops a message is worse
  than one that says "try again".
* A valid session token only attributes the row to the account. A token that
  does not verify is ignored, not refused: a stale session must not cost a
  visitor the message they just typed.

Names, addresses, message text and IPs are never logged. The route is
activation-exempt (see services/activation_gate).
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import logging
import re
from typing import Literal, Optional

from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from config import settings
from database import supabase_admin
from routers.auth import get_supabase_user
from services.errors import safe_error
from services.request_safety import request_client_ip

logger = logging.getLogger(__name__)

router = APIRouter(tags=["contact"])

_EMAIL_RE = re.compile(r"^[^@\s]{1,64}@[^@\s]+\.[^@\s]+$")
_UNAVAILABLE_MESSAGE = "Chưa gửi được lúc này. Nội dung bạn nhập vẫn còn, bạn thử lại sau ít phút nhé."
_RATE_LIMITED_MESSAGE = "Bạn đã gửi nhiều lần quá. Bạn thử lại sau nhé."


class ContactIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(max_length=500)
    email: str = Field(max_length=500)
    topic: Literal["enrollment", "account", "content", "other"]
    body: str = Field(max_length=20000)
    website: Optional[str] = Field(default=None, max_length=500)


class ContactOkOut(BaseModel):
    ok: bool


def _ip_hash(request: Request) -> str:
    """Keyed hash of the client IP (never the raw IP). Unknown IPs share one key."""
    ip = request_client_ip(request) or "unknown"
    salt = settings.CONTACT_IP_SALT or settings.READING_ANON_SALT
    if not salt:
        if (settings.ENVIRONMENT or "").lower() in ("production", "staging"):
            # Never hash with a guessable or borrowed key (SA L1): refuse instead.
            raise safe_error(None, status_code=503, error_code="contact_unavailable",
                             message=_UNAVAILABLE_MESSAGE, context="contact: CONTACT_IP_SALT not configured")
        salt = "dev-only-contact-key"
    key = salt.encode()
    return hmac.new(key, b"contact|" + ip.encode("utf-8", "replace"), hashlib.sha256).hexdigest()[:32]


def _invalid(field: str, message: str) -> HTTPException:
    return HTTPException(422, {"error_code": "contact_invalid", "field": field, "message": message})


def _validated(body: ContactIn) -> tuple[str, str, str]:
    name, email, text = body.name.strip(), body.email.strip(), body.body.strip()
    if not 1 <= len(name) <= 120:
        raise _invalid("name", "Bạn nhập họ tên (tối đa 120 ký tự).")
    if len(email) > 254 or not _EMAIL_RE.match(email):
        raise _invalid("email", "Email chưa đúng.")
    if not 10 <= len(text) <= 4000:
        raise _invalid("body", "Nội dung cần từ 10 đến 4000 ký tự.")
    return name, email, text


async def _optional_user_id(authorization: str | None) -> Optional[str]:
    if not authorization:
        return None
    try:
        user = await get_supabase_user(authorization)
    except Exception:
        # A token that cannot be verified (bad, expired, auth service down) never
        # loses the message: the sender is treated as anonymous (SA L2).
        return None
    return str(user["id"]) if user and user.get("id") else None


def _submit(params: dict):
    try:
        return supabase_admin.rpc("fn_contact_submit", params).execute().data
    except Exception as exc:  # missing migration, DB down: refuse, never pretend it was saved
        # Keep the class and SQLSTATE only: a CHECK failure's DETAIL carries the row
        # (SA L5). The refusal is raised outside this block so the original error is
        # not attached to the log record as context.
        failure = RuntimeError(f"contact rpc failed: {type(exc).__name__} {getattr(exc, 'code', None)}")
    raise safe_error(failure, status_code=503, error_code="contact_unavailable",
                     message=_UNAVAILABLE_MESSAGE, context="contact submit")


@router.post("/api/contact", status_code=202, response_model=ContactOkOut)
async def send_contact_message(
    request: Request,
    body: ContactIn,
    authorization: str | None = Header(default=None),
):
    if (body.website or "").strip():
        logger.info("contact honeypot triggered")  # a count only, never the value
        return {"ok": True}  # honeypot: look like a success, store nothing
    name, email, text = _validated(body)
    user_id = await _optional_user_id(authorization)
    verdict = await asyncio.to_thread(_submit, {
        "p_name": name, "p_email": email, "p_topic": body.topic, "p_body": text,
        "p_user_id": user_id, "p_ip_hash": _ip_hash(request)})
    allowed = verdict.get("allowed") if isinstance(verdict, dict) else None
    retry_after_s = verdict.get("retry_after_s") if isinstance(verdict, dict) else None
    if not isinstance(allowed, bool) or type(retry_after_s) is not int or retry_after_s < 0:
        raise safe_error(None, status_code=503, error_code="contact_unavailable",
                         message=_UNAVAILABLE_MESSAGE, context="contact submit: malformed result")
    if not allowed:
        retry_after_s = max(1, retry_after_s)
        raise HTTPException(
            status_code=429,
            detail={"error_code": "contact_rate_limited", "retry_after_s": retry_after_s,
                    "message": _RATE_LIMITED_MESSAGE},
            headers={"Retry-After": str(retry_after_s)},
        )
    return {"ok": True}
