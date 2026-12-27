"""ASGI entry of the class-week rehearsal: the real app behind loopback providers.

Nothing of the product is replaced. OpenAI and Anthropic follow their own base-URL
variables; the two providers without such a variable are handled where they leave
the process: Azure Speech requests are sent to the loopback provider, and the
Gemini SDK call is refused and logged (it speaks gRPC, which the socket guard
cannot see).
"""

from __future__ import annotations

import json
import os

import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import httpx

from net_guard import install_outbound_network_block

_PROVIDERS = httpx.URL(os.environ["REHEARSAL_PROVIDER_BASE"])
_NETLOG = os.environ['REHEARSAL_NETLOG']
install_outbound_network_block(_NETLOG)

_send = httpx.AsyncHTTPTransport.handle_async_request


async def _redirect_azure(self, request: httpx.Request) -> httpx.Response:
    if request.url.host.endswith(".stt.speech.microsoft.com"):
        request.url = request.url.copy_with(scheme=_PROVIDERS.scheme, host=_PROVIDERS.host, port=_PROVIDERS.port)
    return await _send(self, request)


httpx.AsyncHTTPTransport.handle_async_request = _redirect_azure  # type: ignore[method-assign]

import google.generativeai as genai  # noqa: E402


class GeminiUnavailable(RuntimeError):
    code = 503


def _refuse_gemini(*_args, **_kwargs):
    with open(os.environ["REHEARSAL_PROVIDER_LOG"], "a", encoding="utf-8") as fh:
        fh.write(json.dumps({"kind": "gemini", "learner": "?", "fault": "refused", "status": 503}) + "\n")
    raise GeminiUnavailable("503 fake provider outage")


async def _arefuse_gemini(*_args, **_kwargs):
    _refuse_gemini()


genai.GenerativeModel.generate_content = _refuse_gemini
genai.GenerativeModel.generate_content_async = _arefuse_gemini

from main import app  # noqa: E402

__all__ = ["app"]
