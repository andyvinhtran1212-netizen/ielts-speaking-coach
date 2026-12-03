"""Bound untrusted request bodies before form/JSON parsing.

POST /api/error-logs and POST /api/analytics/events stay anonymous on purpose:
the landing page, web-vitals beacon and the exam "nothing saved" alarm post
without a session (F10). They are bounded instead by body size, a per-client
budget and a per-worker ceiling. Budgets are per worker (not a distributed
WAF replacement); only the client address is retained, never user identifiers.

Client key (client_address(); the same rule keys RequestSafetyMiddleware, the
/tts burst throttle and the Reading anon_src hash):

1. a valid X-Real-IP that is not in settings.TRUSTED_PROXY_CIDRS;
2. else the first UNTRUSTED X-Forwarded-For hop scanning from the right. Only
   hops in settings.TRUSTED_PROXY_CIDRS may be skipped (default: no trusted
   ranges). Private and other non-global addresses are valid keys, never
   implicit proxies. An invalid hop stops the scan; caller hops to its left
   cannot key;
3. else the socket peer.

X-Real-IP comes first because of what Railway's edge sends (PC-J177, staging
02/11, WARP and GitHub-runner egress, 91 requests): it drops the caller's
X-Forwarded-For and rebuilds it as "<srcIp>, <edge PoP>", and overwrites
X-Real-IP with srcIp. The rightmost hop is a CDN77 PoP address shared by every
client on that PoP and rotating per request, so keying on it (PR #1933) put
different learners in one bucket (PC-J520). Caller-supplied X-Real-IP,
X-Forwarded-For and CF-Connecting-IP never changed the key on either path;
the older SA-1029-XFF1 finding (X-Real-IP copied from the caller's leftmost
hop) did not reproduce. No CDN77/edge range is trusted here: the ranges are
unpublished and can change. Ports/brackets are stripped from valid IPs; IPv6 is
keyed per /64.
If the key is ever forged or collapses to one proxy address, the per-worker
ceiling still holds.
"""
from collections import deque
from functools import lru_cache
import hashlib
import hmac
import ipaddress
import logging
import re
import time

from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse

from config import TrustedProxyCidrError, settings, validate_trusted_proxy_cidr_list


# Enough for the edge hop plus a few internal proxies; hops further left are
# caller-supplied anyway, and a huge header must not cost a huge parse.
_MAX_INSPECTED_HOPS = 8
_MAX_HOP_LENGTH = 64

logger = logging.getLogger(__name__)


def _parse_ip(value):
    """One header entry as an IP address, or None. Accepts "a.b.c.d:port",
    "[v6]" and "[v6]:port"; unwraps IPv4-mapped IPv6."""
    value = (value or '').strip()
    if not value or len(value) > _MAX_HOP_LENGTH:
        return None
    if value.startswith('['):
        host, sep, rest = value[1:].partition(']')
        if not sep or (rest and not (rest[:1] == ':' and rest[1:].isdigit())):
            return None
        value = host
    elif value.count(':') == 1:
        value, _, port = value.partition(':')
        if not port.isdigit():
            return None
    try:
        ip = ipaddress.ip_address(value)
    except ValueError:
        return None
    if ip.version == 6 and ip.ipv4_mapped:
        return ip.ipv4_mapped
    return ip


def _key(ip):
    if ip.version == 6:
        return str(ipaddress.IPv6Network((int(ip) >> 64 << 64, 64)))
    return str(ip)


@lru_cache(maxsize=1)
def _trusted_proxy_networks(cidrs):
    """The startup rules again at use (PC-J377 / SA-4): object.__setattr__,
    model_copy(update=) and model_construct skip the Settings validator. Any
    bad entry trusts no proxy at all; the log names a reason, never a CIDR."""
    try:
        return validate_trusted_proxy_cidr_list(cidrs)
    except ValueError as exc:
        reason = exc.reason if isinstance(exc, TrustedProxyCidrError) else 'unparseable'
        logger.warning('[client-ip] TRUSTED_PROXY_CIDRS rejected at use: reason=%s entries=%d; '
                       'trusting no proxy', reason, len(cidrs.split(',')))
        return ()


def client_address(real_ip, forwarded_for, peer):
    """Untrusted X-Real-IP, else rightmost untrusted XFF hop, else peer
    (module doc). The XFF scan stops at invalid hops, including empty
    entries. The 8-hop bound limits work; exhausting it on trusted proxies
    falls back to the peer without scanning left."""
    trusted = _trusted_proxy_networks(settings.TRUSTED_PROXY_CIDRS)
    ip = _parse_ip(real_ip)
    if ip is not None and not any(ip in network for network in trusted):
        return _key(ip)
    entries = (forwarded_for or '').rsplit(',', _MAX_INSPECTED_HOPS)[-_MAX_INSPECTED_HOPS:]
    for entry in reversed(entries):
        ip = _parse_ip(entry)
        if ip is None:
            break
        if not any(ip in network for network in trusted):
            return _key(ip)
    ip = _parse_ip(peer)
    return _key(ip) if ip is not None else peer


def request_client_ip(request):
    """client_address() for a Starlette request; shared by routers that key
    per-IP state on the caller (TTS throttle, Reading anon_src hash)."""
    if request is None:
        return None
    headers = request.headers
    getlist = getattr(headers, 'getlist', None)

    def values(name):
        return getlist(name) if getlist else [v for v in (headers.get(name),) if v]

    real_ip = values('x-real-ip')
    return client_address(real_ip[-1] if real_ip else None,
                          ', '.join(values('x-forwarded-for')),
                          request.client.host if request.client else None)


# Free-trial write routes (0047 FR-035, SA N11/N18). Bound by (method, path)
# whatever the Content-Type: FastAPI would otherwise parse an unbounded body
# before the handler can refuse it. Chunked bodies without Content-Length are
# cut by the byte counter in bounded_receive.
_SERVER_TOKEN_HEADER = b'x-aver-server-token'
_SERVER_TOKEN_MIN_LENGTH = 32


def _is_trusted_server_call(raw_headers):
    """H92: True only when the configured server-to-server secret is set (at
    least 32 characters) and one X-Aver-Server-Token header matches it. The
    compare is constant-time on bytes; nothing about the token is logged. A
    missing, short or empty secret never opens this path."""
    secret = (settings.AVER_SERVER_TO_SERVER_TOKEN or '').encode('utf-8')
    if len(secret) < _SERVER_TOKEN_MIN_LENGTH:
        return False
    matched = False
    for name, value in raw_headers:
        if name == _SERVER_TOKEN_HEADER and hmac.compare_digest(value, secret):
            matched = True
    return matched


_PREVIEW_PATH = re.compile(r'/api/courses/[^/]+/preview/[^/]+')

TRIAL_BODY_LIMITS = {
    ('POST', '/api/trial/speaking/answers'): 3 * 1024 * 1024,
    ('POST', '/api/trial/writing/submissions'): 64 * 1024,
    ('POST', '/api/trial/activate'): 4 * 1024,
}


class RequestSafetyMiddleware:
    def __init__(self, app, *, upload_limit=64 * 1024 * 1024,
                 log_limit=64 * 1024, log_per_minute=600,
                 analytics_limit=16 * 1024, analytics_per_minute=300,
                 log_per_client_per_minute=60, analytics_per_client_per_minute=120,
                 max_tracked_clients=10_000,
                 contact_limit=32 * 1024, contact_per_minute=300,
                 contact_per_client_per_minute=20,
                 preview_per_minute=3000, preview_per_client_per_minute=60,
                 fulltest_upload_limit=68 * 1024 * 1024):
        self.app = app
        self.upload_limit = upload_limit
        # Full-test commit accepts 60 MiB audio + three 2 MiB text files.
        # Reserve another 2 MiB for the multipart envelope without relaxing
        # every upload route's limit or its existing per-file validation.
        self.fulltest_upload_limit = fulltest_upload_limit
        self.log_limit = log_limit
        self.log_per_minute = log_per_minute
        self.analytics_limit = analytics_limit
        self.analytics_per_minute = analytics_per_minute
        self.log_per_client_per_minute = log_per_client_per_minute
        self.analytics_per_client_per_minute = analytics_per_client_per_minute
        self.contact_limit = contact_limit
        self.contact_per_minute = contact_per_minute
        self.contact_per_client_per_minute = contact_per_client_per_minute
        self.max_tracked_clients = max_tracked_clients
        self._log_times = deque()
        self._analytics_times = deque()
        self._log_clients = {}
        self._analytics_clients = {}
        self._contact_times = deque()
        self._contact_clients = {}
        self.preview_per_minute = preview_per_minute
        self.preview_per_client_per_minute = preview_per_client_per_minute
        self._preview_times = deque()
        self._preview_clients = {}

    @staticmethod
    def _client_key(scope):
        # Repeated header lines: XFF lines join in order (the edge's hop stays
        # rightmost); the last X-Real-IP line wins, as in request_client_ip().
        raw = scope.get('headers', [])
        real_ip = [v for k, v in raw if k == b'x-real-ip']
        client = scope.get('client')
        return client_address(real_ip[-1].decode('latin-1') if real_ip else None,
                              ', '.join(v.decode('latin-1') for k, v in raw
                                        if k == b'x-forwarded-for'),
                              client[0] if client else 'unknown')

    def _client_times(self, clients, key, now):
        if key not in clients and len(clients) >= self.max_tracked_clients:
            for stale in [k for k, times in clients.items() if not times or times[-1] <= now - 60]:
                del clients[stale]
            if len(clients) >= self.max_tracked_clients:
                # Spread across too many addresses: share one overflow bucket
                # rather than grow without bound (the worker ceiling still holds).
                key = '\0overflow'
        return clients.setdefault(key, deque())

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http':
            return await self.app(scope, receive, send)
        headers = dict(scope.get('headers', []))
        is_log = scope.get('method') == 'POST' and scope.get('path', '').rstrip('/') == '/api/error-logs'
        is_analytics = (scope.get('method') == 'POST'
                        and scope.get('path', '').rstrip('/') == '/api/analytics/events')
        is_contact = (scope.get('method') == 'POST'
                      and scope.get('path', '').rstrip('/') == '/api/contact')
        # COURSELESSON-0064 FR-049: the public preview lesson, 60 a minute per (hashed) client address.
        is_preview = (scope.get('method') == 'GET'
                      and _PREVIEW_PATH.fullmatch(scope.get('path', '').rstrip('/')) is not None)
        multipart = headers.get(b'content-type', b'').lower().startswith(b'multipart/form-data')
        trial_limit = TRIAL_BODY_LIMITS.get(
            (scope.get('method'), scope.get('path', '').rstrip('/')))
        if trial_limit is None and not is_log and not is_analytics and not is_contact and not is_preview and not multipart:
            return await self.app(scope, receive, send)

        now = time.monotonic()

        def rate_limited(times, budget):
            while times and times[0] <= now - 60:
                times.popleft()
            if len(times) >= budget:
                return True
            times.append(now)
            return False

        if is_preview:
            # The client address is hashed before it becomes a key, so the address itself is never kept.
            # H92: a call carrying the server-to-server secret skips the per-address budget only; the
            # ceiling shared by all callers still counts it.
            trusted = _is_trusted_server_call(scope.get('headers', []))
            key = hashlib.sha256(b'preview|' + self._client_key(scope).encode('utf-8', 'replace')).hexdigest()[:32]
            if ((not trusted
                 and rate_limited(self._client_times(self._preview_clients, key, now), self.preview_per_client_per_minute))
                    or rate_limited(self._preview_times, self.preview_per_minute)):
                return await JSONResponse(
                    {'detail': {'error_code': 'preview_rate_limited', 'retry_after_s': 60,
                                'message': 'Bạn xem bài thử nhanh quá, thử lại sau một phút nhé.'}}, 429,
                    headers={'Retry-After': '60'})(scope, receive, send)
        if is_log or is_analytics or is_contact:
            key = self._client_key(scope)
            if is_log:
                clients, client_budget = self._log_clients, self.log_per_client_per_minute
                worker, worker_budget = self._log_times, self.log_per_minute
                detail = 'Logging rate limit reached'
            elif is_contact:
                clients, client_budget = self._contact_clients, self.contact_per_client_per_minute
                worker, worker_budget = self._contact_times, self.contact_per_minute
                detail = 'Contact rate limit reached'
            else:
                clients, client_budget = self._analytics_clients, self.analytics_per_client_per_minute
                worker, worker_budget = self._analytics_times, self.analytics_per_minute
                detail = 'Analytics rate limit reached'
            # Per-client first, so one flooding address cannot spend the
            # shared worker budget that every other visitor relies on.
            if (rate_limited(self._client_times(clients, key, now), client_budget)
                    or rate_limited(worker, worker_budget)):
                return await JSONResponse({'detail': detail}, 429,
                                          headers={'Retry-After': '60'})(scope, receive, send)
        limit = (self.log_limit if is_log else self.analytics_limit if is_analytics
                 else self.contact_limit if is_contact else self.upload_limit)
        if trial_limit is not None:
            limit = trial_limit
        if (multipart and scope.get('method') == 'POST'
                and scope.get('path', '').rstrip('/') == '/admin/listening/import-fulltest/commit'):
            limit = self.fulltest_upload_limit
        try:
            length = int(headers.get(b'content-length', b'0'))
            if length < 0:
                raise ValueError
        except ValueError:
            return await JSONResponse({'detail': 'Invalid Content-Length'}, 400)(scope, receive, send)
        if length > limit:
            return await JSONResponse({'detail': 'Request body too large'}, 413)(scope, receive, send)
        size = 0

        async def bounded_receive():
            nonlocal size
            message = await receive()
            if message['type'] == 'http.request':
                size += len(message.get('body', b''))
                if size > limit:
                    # FastAPI preserves HTTPException raised while parsing the
                    # body; its normal handler also adds the CORS/error contract.
                    raise HTTPException(413, 'Request body too large')
            return message

        return await self.app(scope, bounded_receive, send)
