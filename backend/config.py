import logging
from functools import lru_cache
from typing import Optional
import ipaddress

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings

# Shortest TRUSTED_PROXY_CIDRS prefix length accepted per IP version (PC-J227).
_MIN_TRUSTED_PREFIX = {4: 8, 6: 32}
# PC-J368 (P3-SA-1): every TRUSTED_PROXY_CIDRS entry must sit inside one of
# these internal ranges. Explicit list, not is_global: Python 3.11 reports
# Teredo 2001::/32 as non-global.
_INTERNAL_PROXY_RANGES = tuple(ipaddress.ip_network(cidr) for cidr in (
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",  # RFC 1918
    "100.64.0.0/10",  # CGNAT (RFC 6598)
    "127.0.0.0/8", "169.254.0.0/16",  # loopback, link-local
    "fc00::/7", "fe80::/10", "::1/128",  # ULA, link-local, loopback
))
# Hops are unwrapped to IPv4 before matching, so a mapped CIDR never matches.
_IPV4_MAPPED = ipaddress.ip_network("::ffff:0:0/96")

logger = logging.getLogger(__name__)


class TrustedProxyCidrError(ValueError):
    """A TRUSTED_PROXY_CIDRS entry that breaks a trust rule. ``reason`` is a
    code safe to log (no CIDR value); the message is the startup error."""

    def __init__(self, reason: str, message: str):
        super().__init__(message)
        self.reason = reason


def validate_trusted_proxy_cidr_list(value: str) -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
    """TRUSTED_PROXY_CIDRS rules, shared by the Settings validator (startup,
    assignment) and services.request_safety (each use; PC-J377 / SA-4).
    Raises TrustedProxyCidrError, or ipaddress's ValueError if unparseable."""
    value = value.strip()
    if not value:
        return ()
    networks = []
    for cidr in value.split(","):
        cidr = cidr.strip()
        network = ipaddress.ip_network(cidr)
        if network.version == 6 and network.subnet_of(_IPV4_MAPPED):
            raise TrustedProxyCidrError(
                "ipv4_mapped",
                f"TRUSTED_PROXY_CIDRS: {cidr[:64]} là CIDR IPv4-mapped "
                "(::ffff:0:0/96), không bao giờ khớp vì hop đã unwrap về IPv4; "
                "ghi dải IPv4 tương ứng, xem docs/CLIENT_IP_TRUST.md",
            )
        if network.prefixlen < _MIN_TRUSTED_PREFIX[network.version]:
            raise TrustedProxyCidrError(
                "too_broad",
                f"TRUSTED_PROXY_CIDRS: {cidr[:64]} quá rộng (IPv4 tối thiểu /8, "
                "IPv6 tối thiểu /32); chỉ ghi dải proxy nội bộ đã đo, "
                "xem docs/CLIENT_IP_TRUST.md",
            )
        if not any(network.version == internal.version
                   and network.subnet_of(internal)
                   for internal in _INTERNAL_PROXY_RANGES):
            raise TrustedProxyCidrError(
                "not_internal",
                f"TRUSTED_PROXY_CIDRS: {cidr[:64]} không nằm trong dải nội bộ "
                "(10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, "
                "127.0.0.0/8, 169.254.0.0/16, fc00::/7, fe80::/10, ::1); "
                "dải công khai không được tin, xem docs/CLIENT_IP_TRUST.md",
            )
        networks.append(network)
    return tuple(networks)


# ACCOUNTDATA-0100: bounds from plan section 3. The export cap stays under
# the account-exports bucket limit (210 MiB, services/storage_limits.py).
_ACCOUNT_BOUNDS: dict[str, tuple[int, int, int]] = {
    "ACCOUNT_DELETE_GRACE_DAYS": (7, 90, 30),
    "ACCOUNT_ERASURE_MAX_ATTEMPTS": (1, 20, 5),
    "ACCOUNT_ERASURE_LEASE_SECONDS": (60, 3600, 300),
    "ACCOUNT_EXPORT_READY_HOURS": (1, 168, 24),
    "ACCOUNT_EXPORT_COOLDOWN_HOURS": (0, 720, 24),
    "ACCOUNT_EXPORT_MAX_BYTES": (1024 * 1024, 200 * 1024 * 1024, 200 * 1024 * 1024),
    "ACCOUNT_EXPORT_LINK_DAYS": (1, 30, 7),
    "ACCOUNT_EXPORT_SIGNED_URL_SECONDS": (10, 600, 60),
}


def _bounded_int_or_default(name: str, value, low: int, high: int, default: int) -> int:
    """ADMINAAL2-0032 Amendment 1: a whole number in [low, high]; anything
    else (text, a fraction, a bool, out of range) is the safe default plus
    one error log at startup. Unset or blank is the default without a log."""
    if value is None or (isinstance(value, str) and not value.strip()):
        return default
    parsed = None
    if isinstance(value, int) and not isinstance(value, bool):
        parsed = value
    elif isinstance(value, str) and value.strip().isascii() and value.strip().isdigit():
        parsed = int(value.strip())
    if parsed is None or not low <= parsed <= high:
        logger.error("[config] %s=%r is not a whole number in %d–%d; using %d", name, value, low, high, default)
        return default
    return parsed


def parse_outbox_retention_days(value, *, log: bool = True) -> Optional[int]:
    """COMMERCE-RETENTION-GAPS-1 (#309): whole number in [1, 3650] enables
    learner_email_outbox payload/address scrubbing. 0, empty, None, bool,
    unparseable, or out-of-range disables the step (returns None) — never
    interprets 0 as 'older than 0 days' and never falls back to 90."""
    parsed = None
    if isinstance(value, int) and not isinstance(value, bool):
        parsed = value
    elif isinstance(value, str):
        stripped = value.strip()
        if stripped.isascii() and stripped.isdigit():
            try:
                parsed = int(stripped)
            except ValueError:
                parsed = None
    if parsed is None or not 1 <= parsed <= 3650:
        if log:
            logger.warning(
                "[config] LEARNER_OUTBOX_RETENTION_DAYS=%r disables outbox retention purge (allowed 1-3650)",
                value,
            )
        return None
    return parsed


class Settings(BaseSettings):
    # Black Eye imports require this opt-in AND the future M-A readiness RPC.
    RESTRICTED_NAMESPACE_READY: bool = False

    # App
    APP_NAME: str = "IELTS Speaking Coach"
    ENVIRONMENT: str = "development"
    # Serve /openapi.json, /docs, /docs/oauth2-redirect and /redoc only when
    # truthy (1/true/yes/on). Default closed: staging and production need no
    # env change. Local development only — see services/api_docs.py.
    ENABLE_API_DOCS: str = ""
    # Add the localhost dev origins to the CORS allowlist on a non-development
    # deployment (1/true/yes/on). Ignored in production, always — see
    # services/cors_policy.py. Development allows localhost without it.
    CORS_ALLOW_LOCALHOST: str = ""
    # Sentry error reporting (PC-J597). Empty → the SDK is never initialised.
    # Scrubbing and sample rates live in services/sentry_setup.py.
    SENTRY_DSN: str = ""
    # PC-J601 P3-4: HMAC key for the UUID pseudonyms in Sentry events. Empty →
    # UUIDs are sent as "[uuid]" (no stable id). Never logged.
    SENTRY_PSEUDONYM_KEY: str = ""
    # PC-J202/J183, SA decision 2026-10-29: only these explicitly trusted
    # proxy CIDRs may be skipped (as X-Real-IP or an XFF hop). No inferred
    # private/Cloudflare/CDN77 trust (PC-J520).
    # Comma-separated CIDRs; default empty. See docs/CLIENT_IP_TRUST.md.
    TRUSTED_PROXY_CIDRS: str = ""
    # COURSELESSON-0064 FR-049 (H92): shared secret the Next server sends as
    # `X-Aver-Server-Token` on its own preview reads (proxy check + SSR), so
    # those calls do not spend the per-IP preview budget that every visitor
    # shares through Vercel's egress address. ASCII only (e.g. `openssl rand -hex 32`). Empty or under 32 characters →
    # feature off (the 60/minute per-IP limit applies to everyone). Never logged.
    AVER_SERVER_TO_SERVER_TOKEN: str = ""

    @field_validator("TRUSTED_PROXY_CIDRS")
    @classmethod
    def validate_trusted_proxy_cidrs(cls, value: str) -> str:
        # PC-J227 (SA-J202-1): a too-short prefix trusts caller-controlled
        # hops, so the key becomes caller-chosen. Fail startup.
        value = value.strip()
        validate_trusted_proxy_cidr_list(value)
        return value

    def __setattr__(self, name, value):
        # PC-J368 (P3-SA-3): a runtime assignment runs the same validator as
        # startup. Scoped to this field; other settings keep plain assignment.
        if name == "TRUSTED_PROXY_CIDRS":
            self.__pydantic_validator__.validate_assignment(self, name, value)
            return
        super().__setattr__(name, value)

    # Signed backend → Next cache invalidation. The admin vocabulary routes
    # mutate runtime DB content while Next caches public reads. Configure both
    # values per environment; absent values make the notifier a safe no-op.
    NEXT_CACHE_REVALIDATION_URL: str = ""
    AVER_CACHE_REVALIDATION_SECRET: str = ""
    # Vercel "Protection Bypass for Automation" secret. Set only where the
    # frontend sits behind Vercel Authentication (staging); when non-empty it
    # is sent as ``x-vercel-protection-bypass`` on the invalidation call so the
    # signed request reaches the route instead of the SSO wall.
    VERCEL_AUTOMATION_BYPASS_SECRET: str = ""

    # PUBLICSITE-0059 FR-026 (G05-T23): public contact block and enrolment
    # texts served by GET /api/public/site-info. Empty → null (the line is
    # hidden). Never put bank account details here (they belong to an order).
    SITE_CONTACT_EMAIL: str = ""
    SITE_CONTACT_PHONE: str = ""
    SITE_CONTACT_ZALO: str = ""
    SITE_CONTACT_REPLY_HOURS: str = ""
    # SITE-OPERATOR-INFO-1 (D-321): public operator/seller block served by
    # GET /api/public/site-info. Empty -> null (hidden in footer /contact /enroll).
    # Phone and email reuse SITE_CONTACT_PHONE / SITE_CONTACT_EMAIL.
    # SITE_OPERATOR_REG_LABEL accepts only: "MST", "Số ĐKKD", "Số GCN ĐKKD hộ kinh doanh".
    SITE_OPERATOR_NAME: str = ""
    SITE_OPERATOR_ADDRESS: str = ""
    SITE_OPERATOR_REG_NO: str = ""
    SITE_OPERATOR_REG_LABEL: str = ""
    ENROLL_OFFICE_HOURS_TEXT: str = ""
    ENROLL_CONFIRM_SLA_TEXT: str = ""
    ENROLL_ESCALATE_AFTER_TEXT: str = ""

    # Supabase
    SUPABASE_URL: str = ""
    SUPABASE_ANON_KEY: str = ""
    SUPABASE_SERVICE_KEY: str = ""
    DATABASE_URL: str = ""

    # reading-access-tracking B — salt for hashing anonymous share-link takers'
    # IPs (reading_test_attempts.anon_src). MUST be set on Railway and kept
    # STABLE (changing it orphans existing hashes). Empty → fail-loud in
    # production (reading_student._hash_anon_src); a dev-only fallback keeps
    # local dev working.
    READING_ANON_SALT: str = ""
    # Keyed-hash salt for the /api/contact IP limit; falls back to READING_ANON_SALT.
    # Required (503 otherwise) when ENVIRONMENT is production or staging.
    CONTACT_IP_SALT: str = ""

    # Feature flags
    # TASK B2 — hide E2E/QA test data from normal list views. Honoured only when
    # ENVIRONMENT=staging (services/test_data_visibility.py); never set it in
    # production. Admins can still opt in per browser with X-Show-Test-Data.
    HIDE_TEST_DATA: bool = False
    # ADMINAAL2-0032 — admin powers require a verified second factor (AAL2,
    # services/staff_guard.py). False = report-only: behaviour unchanged plus one
    # `admin_aal2_would_block` warning per blocked request. Enable per
    # environment only after every active admin holds a verified TOTP factor
    # (spec FR-017, rollout.md). Standard boolean parsing: an unparseable
    # value fails startup instead of choosing a mode. Runbook value: `false`.
    ADMIN_AAL2_ENFORCE: bool = False
    # ADMINAAL2-0032 Amendment 1. AAL2 counts for admin rights only while the
    # token's amr totp entry is at most this many hours old (FR-012); refresh
    # does not renew it. Whole hours 1–12; anything else → 12 plus one startup
    # error log.
    ADMIN_AAL2_MAX_AGE_HOURS: int = 12
    # Step-up (FR-020): role change, suspend/reactivate and session revocation
    # need a TOTP entered within this many minutes. Whole minutes 1–15;
    # anything else → 15 plus one startup error log.
    ADMIN_STEP_UP_MINUTES: int = 15
    # False = report-only: behaviour unchanged plus one
    # `admin_step_up_would_block` warning per request. True = 403
    # `step_up_required`. Only true/false (any case); any other value → false
    # plus one startup error log. Enabling it is a separate, approved switch.
    ADMIN_STEP_UP_ENFORCE: bool = False
    # Private outcome-evidence foundation. Requires migration 240 and explicit
    # rollout/coverage verification; never enabled implicitly by a code deploy.
    CORE_ATTEMPT_EVIDENCE_ENABLED: bool = False
    # Separate write-path rollout; verify migration 241/schema cache before use.
    SPEAKING_CREATION_RECEIPT_ENABLED: bool = False
    # SPK-FOLLOWUP-1 (D-085 / D-475): optional single follow-up question after
    # the last Part 3 question of a self-selected practice session. Default OFF.
    # Never affects session band scores or deducts credits; still counts toward
    # MAX_GRADINGS_PER_USER_PER_DAY.
    SPEAKING_FOLLOWUP_ENABLED: bool = False
    SPEAKING_FOLLOWUP_MODEL: str = "claude-haiku-5-5"
    # Separate durable admission protocol, local foundation only (migration 247).
    # Does not enroll old routes or enable itself with diagnostic evidence.
    CORE_ADMISSION_LEDGER_ENABLED: bool = False
    # Separately retain owned reads/execution/fencing of existing admissions
    # while new preparation is disabled. No new command or baseline clock.
    CORE_ADMISSION_RECOVERY_ENABLED: bool = False
    # New compatible Dictation starts only. Turning this off must still allow
    # every already-frozen lexical-v2 attempt to read, grade and complete.
    DICTATION_LEXICAL_V2_ENABLED: bool = False

    # Writing prompt-bank (R1): public-read library browse on the student
    # dashboard. Default off until the prompts are launch-ready; flip to true
    # via env to expose the "Kho đề" tab + the /api/writing/prompt-bank data.
    WRITING_PROMPT_BANK_ENABLED: bool = False
    # Writing self-practice (WRITINGSELF-0106 / D-020): learner writes from
    # Kho đề without a class assignment, metered by credits + daily limit.
    # Requires WRITING_PROMPT_BANK_ENABLED=True as well before exposing UI/routes.
    WRITING_SELF_PRACTICE_ENABLED: bool = False
    WRITING_SELF_PRACTICE_DAILY_LIMIT: int = 3

    # AI APIs
    ANTHROPIC_API_KEY: str = ""
    GEMINI_API_KEY: str = ""
    OPENAI_API_KEY: str = ""

    # Anthropic-primary routing (services/ai_router.py). Text/JSON LLM tasks try
    # Claude first and fall back automatically — on error, timeout, rate limit,
    # malformed/invalid output, or a missing ANTHROPIC_API_KEY — to the
    # feature's existing provider with its existing model and behaviour.
    # Comma list of "anthropic", "openai", "gemini"; the feature's existing
    # provider is always kept as the final fallback even if omitted.
    AI_PROVIDER_ORDER: str = "anthropic,openai,gemini"
    # Per-feature overrides ("" → AI_PROVIDER_ORDER). AI-0004 FR-005 (revised
    # 2026-10-26): Speaking grading inherits the global order, so Claude
    # Sonnet 5.5 grades first and SPEAKING_GRADING_MODEL (Gemini 3.8) →
    # Haiku 4.5 → Sonnet 5 follow unchanged. Set "gemini" to restore the
    # Gemini-primary chain.
    AI_PROVIDER_ORDER_SPEAKING_GRADING: str = ""
    AI_PROVIDER_ORDER_WRITING_GRADING: str = ""
    AI_PROVIDER_ORDER_COURSE_WRITING: str = ""
    AI_PROVIDER_ORDER_ADVANCED_VOCAB_REWRITE: str = ""
    AI_PROVIDER_ORDER_QUESTION_GENERATION: str = ""
    AI_PROVIDER_ORDER_LISTENING_AUDIT: str = ""
    # Model per tier: GRADING for band grading, FAST for short structured
    # tasks. A per-feature ANTHROPIC_MODEL_<FEATURE> wins when non-empty.
    ANTHROPIC_MODEL_GRADING: str = "claude-sonnet-5-5"
    ANTHROPIC_MODEL_FAST: str = "claude-haiku-5-5"
    ANTHROPIC_MODEL_SPEAKING_GRADING: str = ""
    ANTHROPIC_MODEL_WRITING_GRADING: str = ""
    ANTHROPIC_MODEL_COURSE_WRITING: str = ""
    ANTHROPIC_MODEL_ADVANCED_VOCAB_REWRITE: str = ""
    ANTHROPIC_MODEL_QUESTION_GENERATION: str = ""
    ANTHROPIC_MODEL_LISTENING_AUDIT: str = ""
    ANTHROPIC_MODEL_SPEAKING_FOLLOWUP: str = ""
    # Bounds one Claude attempt so a slow call still leaves the fallback time.
    ANTHROPIC_TIMEOUT_SECONDS: float = 60.0
    # AIOPS-0024: how often each backend process re-reads the admin overrides
    # in ai_model_overrides (DB override > env > code default). Clamped to
    # 30–60 s; a failed read falls back to the env/code defaults above.
    AI_MODEL_OVERRIDE_TTL_SECONDS: float = 30.0

    # Speaking grader Gemini rung (audit 2026-07-02). Since the AI-0004 FR-005
    # revision it is the first fallback behind the Claude primary
    # (AI_PROVIDER_ORDER_SPEAKING_GRADING), and the primary again when that is
    # set to "gemini".
    # The Speaking grader used to be hardcoded to Claude Haiku 4.5 — the weakest
    # tier — while the Writing grader already uses Gemini Pro. This knob lets ops
    # point the *grader* at any model without a code change; the fallback chain
    # (Haiku → Sonnet) and the off-topic judge + grammar-check stay on Haiku.
    #   * "gemini-*"                  → routed to the Gemini provider
    #   * "claude-*" / "anthropic-*"  → routed to the Claude provider
    # Default: Gemini 3.8 Flash (GA). The rollout is intentionally reversible:
    # set SPEAKING_GRADING_MODEL=gemini-3.5-flash to flip the primary grader
    # back without a code deploy. Gemini 3.8 rejects legacy sampling controls;
    # GeminiProvider applies the shared request-shape compatibility guard.
    # Empty string → fall back to the legacy Haiku-first chain. Needs GEMINI_API_KEY.
    SPEAKING_GRADING_MODEL: str = "gemini-3.8-flash"

    # LISTENING_AUDIT_MODEL — the LLM used by the listening content-audit pass
    # (answer-in-script / solution-consistency / prompt-clarity). Routes by the
    # same "gemini-*"/"claude-*" prefix convention as SPEAKING_GRADING_MODEL. A
    # cheap flash model is plenty for a per-question sanity check.
    # Low-risk structured content audit. Gemini 3.8 Flash is the current stable
    # Flash line; unlike learner scoring, this path can roll back by env var.
    LISTENING_AUDIT_MODEL: str = "gemini-3.8-flash"

    # COURSE_WRITING_MODEL — soát ngữ pháp + chính tả cho phần tự luận của bài
    # tập theo buổi. Việc hẹp (sửa lỗi, KHÔNG nâng cấp câu) nên chọn hạng rẻ
    # nhất còn đủ: không cần suy luận sâu, cần nhất quán — bộ chấm chạy ở
    # nhiệt độ 0.
    # gemini-2.5-flash-lite BỊ NGỪNG CẤP 06/08: gọi nó trả 404 "no longer
    # available to new users", trong khi `list_models()` VẪN liệt kê nó — nhìn
    # danh sách không thấy gì bất thường. Học viên nhận "Bộ chấm tạm thời không
    # dùng được" và mất lượt nộp DUY NHẤT (em Lê Chinh).
    COURSE_WRITING_MODEL: str = "gemini-3.5-flash-lite"

    # SENTENCE_LAB_MODEL — Course 5 "Kho luyện viết câu 45 buổi": chấm ngữ
    # nghĩa + ngữ pháp + yêu cầu bài theo khóa chấm riêng (services/
    # sentence_lab_grader.py). OpenAI Chat Completions + Structured Outputs; 12
    # câu đi thành 2 lượt gọi (6+6), lượt sửa là 1 lượt. Đổi model bằng env,
    # không cần deploy code. Reasoning effort chỉ áp cho model gpt-5*/gpt-6*/o*.
    # gpt-5-mini bị OpenAI tắt 11/12/2026 → gpt-6.1-terra (hiệu chỉnh 22/11:
    # 22/23 ca ở effort medium, high cũng 22/23).
    SENTENCE_LAB_MODEL: str = "gpt-6.1-terra"
    SENTENCE_LAB_REASONING_EFFORT: str = "medium"  # 20/20 ca hiệu chỉnh (low: 15–17/20), 18/11
    # Trần lượt gọi model của kho viết câu cho MỘT học viên mỗi ngày UTC
    # (SENTLAB-0101 FR-007). Một buổi dùng 3–5 lượt; 40 ≈ tám buổi kể cả gọi lại.
    SENTENCE_LAB_MAX_CALLS_PER_USER_PER_DAY: int = 40
    # Công tắc tắt khẩn (rollback không gỡ code): False → nộp/viết lại bank lab
    # trả 503, không gọi model, bài vẫn còn nguyên.
    SENTENCE_LAB_ENABLED: bool = True
    # Prompt chấm của gói (private/ai_grader_prompt.md). Bí mật nội dung: chỉ đặt
    # trên server (Railway), không commit. Trống → chấm lab tạm dừng (503).
    SENTENCE_LAB_PROMPT: str = ""

    # Controlled Rewrite in Advanced Vocabulary: all 20 answers are reviewed
    # in one low-cost structured request, once per learner/unit.
    ADVANCED_VOCAB_REWRITE_MODEL: str = "gemini-3.5-flash-lite"

    # Speech-to-text model (audit 2026-07-02, finding #5). Default whisper-1 —
    # the only production-verified option here for per-segment avg_logprob and
    # timestamp behavior, which the transcript-reliability classifier and
    # duration guards depend on. Configurable so ops can trial a newer model (e.g.
    # gpt-transcribe) for accented-English accuracy; whisper.py chooses the
    # richest response format supported by each model and probes duration with
    # ffprobe when metadata is unavailable. Keep whisper-1 until A/B verification.
    WHISPER_STT_MODEL: str = "whisper-1"

    # Optional single-shot fallback STT model (AUDIODEPR-0051 T006 / Mục 998).
    # Empty by default (preserves existing single-model SDK retry behavior).
    # When set, both primary and fallback use max_retries=0 within a 120 s total budget.
    STT_FALLBACK_MODEL: str = ""

    # audit #8 — request Whisper WORD-level timestamps and feed measured pause/
    # articulation-rate into the FC prompt (services.fluency_signals) instead of
    # the coarse total-words/total-duration heuristic. Default OFF: turning it on
    # changes Speaking grading, so it must be A/B'd against the gold set first
    # (docs/TECH_DEBT_gold_set_A1.md). Effective only when the selected model
    # supports verbose_json word timestamps.
    SPEAKING_WORD_TIMESTAMPS_ENABLED: bool = False

    # D-054 (K-P10): optional ISO-8601 end cutoff for the 2-week mock Writing
    # blind-grading trial (default None = off unless runtime_flags
    # 'mock_writing_blind_grading' is enabled; once past cutoff, blind trial
    # stops automatically).
    MOCK_WRITING_BLIND_TRIAL_UNTIL: Optional[str] = None

    # FE migration plan Phase 0 (B2) — deterministic provider fixture mode.
    # "real" (default) calls Whisper/Claude/Azure exactly as today. "fixture"
    # replaces the SPEAKING pipeline's provider calls (STT, grader,
    # pronunciation) with deterministic production-shaped payloads so staging
    # E2E is fast, free and repeatable — the persistence path still runs for
    # real. Server-side only: clients can NEVER choose the mode. Startup
    # ABORTS (services/provider_fixtures.assert_fixture_mode_safe) if fixture
    # mode is combined with the production environment or production Supabase
    # project — fail-closed by design.
    GRADING_PROVIDER_MODE: str = "real"
    # Optional fault injection, honored ONLY in fixture mode (applies to the
    # speaking-grader seam): "" | "timeout" | "429" | "5xx" | "malformed".
    GRADING_FIXTURE_FAULT: str = ""

    # Unused since google-cloud-texttospeech was removed (H36). Kept only so a
    # developer's older backend/.env that still sets it does not fail startup
    # (pydantic-settings forbids unknown keys in a .env file).
    GOOGLE_APPLICATION_CREDENTIALS: str = ""

    # Azure Cognitive Services — Pronunciation Assessment
    AZURE_SPEECH_KEY: str = ""
    AZURE_SPEECH_REGION: str = ""   # e.g. "eastus", "southeastasia"

    # audit #2 — Azure→P band mapping. Empty (default) → the historical linear
    # `1 + score/100·8`. Point at a JSON file of isotonic breakpoints
    # ([[azure_score, band], …], fit from the gold set once A1 lands — see
    # docs/TECH_DEBT_gold_set_A1.md) to swap in the empirical mapping with no
    # code change. Loaded once, cached (services.pron_calibration).
    PRON_CALIBRATION_PATH: str = ""

    # COURSEACCESS-0055 FR-035 (G04-T13): used only while the runtime flag
    # `pron_sample_window` is on (migration 502 must be applied first).
    # Azure hears one PRON_SAMPLE_SECONDS window from the middle of a longer
    # answer; in the Parts listed in PRON_ONE_PER_SESSION_PARTS (comma list)
    # a session sends only one answer, the first one of at least
    # PRON_ONE_PER_SESSION_MIN_SECONDS (Q6 defaults, Andy 2026-11-20).
    PRON_SAMPLE_SECONDS: int = Field(default=30, ge=10, le=60)
    PRON_ONE_PER_SESSION_PARTS: str = "1"
    PRON_ONE_PER_SESSION_MIN_SECONDS: int = Field(default=12, ge=0, le=120)

    # Supabase Storage bucket holding Task 1 Academic writing-prompt
    # images (chart/graph). Mirrors READING_IMAGES_BUCKET /
    # LISTENING_IMAGES_BUCKET — created out-of-band BEFORE the first
    # admin upload works (Supabase dashboard → Storage → New bucket →
    # name `writing-images`, Public OFF). PRIVATE: rows persist object
    # paths and readers mint short-lived signed URLs after authorizing
    # the viewer (services/writing_image_access.py).
    WRITING_IMAGES_BUCKET: str = "writing-images"

    # Task 1 verified "answer key" (docs/WRITING_TASK1_ANALYSIS_SPEC.md).
    # WRITING_ANALYSIS_MODEL — the vision model that extracts the chart into
    # static facts once at prompt create/update. Pro for accuracy; the cost is a
    # one-off per prompt, amortized over every grade against it.
    WRITING_ANALYSIS_MODEL: str = "gemini-2.5-pro"
    # WRITING_TASK1_FACTS_ENABLED — master switch for FEEDING the reviewed facts
    # to the grader. OFF → extraction/review UI still work, but grading is
    # unchanged (image-only). Turn ON only after enough prompts are reviewed.
    WRITING_TASK1_FACTS_ENABLED: bool = False

    # App config
    # Per-account daily speaking-session cap. 0 (default) or less = no cap: the
    # owner removed the former 24/day limit on 2026-12-23. A positive value set
    # in the environment (e.g. on Railway) turns a cap back on without a deploy;
    # it counts per Vietnam day, admins bypass it (routers/sessions.py).
    MAX_SESSIONS_PER_USER_PER_DAY: int = 0
    # COURSEACCESS-0055 FR-049 (Q18 default): days a learner_login_events row is kept.
    LOGIN_EVENTS_KEEP_DAYS: int = 90
    # G02-T04 (FR-02-003) — the Home Reading/Listening card shows a band only
    # once the learner has at least this many submitted full (40-question)
    # tests with a band_estimate; below it the card shows no band number.
    HOME_SKILL_BAND_MIN_FULL_TESTS: int = 1
    # G02-T05 (FR-02-004) — the student mock result and the Home mock tile draw
    # an Overall only once this many of the four skills carry a final band.
    # Display-only: the stored final_bands.overall is never changed.
    MOCK_OVERALL_MIN_SKILLS: int = 4
    # MOCKORG-0086 Q31 (b): seconds between two self-paced sections. 0 = the
    # next section starts the moment the previous one ends.
    MOCK_SELF_PACED_GAP_SECONDS: int = 0
    MAX_AUDIO_DURATION_SECONDS: int = 300
    # B5 / Mục 5 — daily cap on the expensive grading pipeline (Whisper + Claude)
    # per user. Generous: a real student rarely exceeds a few dozen gradings/day;
    # this stops abuse (spamming one question 100×). <= 0 disables the cap.
    MAX_GRADINGS_PER_USER_PER_DAY: int = 200
    # F05 — POST /tts (OpenAI TTS) caps. Daily per-user count of
    # ai_usage_logs feature="question_tts" rows since UTC midnight, plus a
    # per-worker, per-IP sliding minute window. <= 0 disables either cap.
    TTS_DAILY_LIMIT_PER_USER: int = 200
    TTS_IP_MAX_PER_MINUTE: int = 60
    # K-G1-6b (AUDIODEPR-0051 / D-064 A4): OpenAI retires tts-1 on 2027-01-06 UTC.
    # Valid engines: "gpt-realtime-2.1-mini" (default, Realtime API),
    # "openai_tts1" (legacy REST rollback before 2027-01-06), or "off".
    QUESTION_TTS_ENGINE: str = "gpt-realtime-2.1-mini"
    # Realtime API has no "nova" voice; replacement default is "marin"
    # (client "nova"/unknown requests map server-side without changing frontend).
    QUESTION_TTS_VOICE: str = "marin"
    # Optional pre-retirement fallback: when True and before 2027-01-06 UTC,
    # transient Realtime errors fall back once to legacy tts-1.
    QUESTION_TTS_FALLBACK_TTS1: bool = False
    # W-03 — Listening gist grading (POST /api/listening/attempts mode=gist,
    # one Claude Haiku call per attempt). Daily per-user count of
    # ai_usage_logs feature="listening_gist" rows since UTC midnight, plus a
    # per-worker, per-user sliding minute window. <= 0 disables either cap.
    LISTENING_GIST_DAILY_LIMIT_PER_USER: int = 60
    LISTENING_GIST_MAX_PER_MINUTE: int = 6
    # LISTENLEASE-0105 — Listening answer write lease. ADMISSION only: when
    # off, take-lease on an attempt that is not yet guarded returns 404 and the
    # attempt stays legacy last-write-wins. It never removes protection from an
    # attempt already in guarded mode (rollout.md). Off until migration 512 is
    # applied on the environment. LEASE_SECONDS is the idle lifetime (Q2: 60).
    LISTENING_WRITE_GUARD_ENABLED: bool = False
    LISTENING_WRITE_LEASE_SECONDS: int = 60
    # LIS-ANSWER-NUMBER-FORMS-1 (D-368) — Listening typed answers also match
    # across number words and digits ("fifteen" = "15"); LIS-ANSWER-FORMS-RULES-1
    # (D-376) rides the same flag (times, am/pm, titles, months, dates, money,
    # units, hyphens; marked "answer_forms"; LIS-ANSWER-FORMS-RULES-2 adds phone digits,
    # percent, unit names, full dates, marked "answer_forms_2"). Applies to attempts
    # checked or submitted while on; each graded row then records
    # "rules": ["number_forms"]. Old attempts are never re-marked. Default off;
    # turning it on per environment needs Andy's own approval line.
    LISTENING_ANSWER_NUMBER_FORMS_ENABLED: bool = False

    # AIBUDGET-0033 FR-003 — monthly USD base caps per budget scope. Kept as raw
    # strings: services/ai_budget_config.py applies the spec defaults (total
    # 200 and anthropic 100 soft; google, azure, openai, elevenlabs 20 hard)
    # to an unset or empty value, and marks a set value that is unparseable,
    # zero or negative as that scope's config_invalid. A bad value must never
    # fail startup or mean "unlimited". The daily cap is monthly ÷ 30 × 2.
    AI_BUDGET_MONTHLY_USD_TOTAL: str = ""
    AI_BUDGET_MONTHLY_USD_ANTHROPIC: str = ""
    AI_BUDGET_MONTHLY_USD_GOOGLE: str = ""
    AI_BUDGET_MONTHLY_USD_AZURE: str = ""
    AI_BUDGET_MONTHLY_USD_OPENAI: str = ""
    AI_BUDGET_MONTHLY_USD_ELEVENLABS: str = ""
    # "enforce" (default, and for any unrecognised value) or "shadow" (reserve
    # and log would_refuse without refusing; staging calibration only, Q6).
    AI_BUDGET_MODE: str = "enforce"
    # AI_KILL_SWITCH (FR-007) is deliberately not a Settings field: it is read
    # from the process environment at call time (ai_budget_config.
    # kill_switch_on), so it never depends on this cached object.

    # Vocab Bank feature flags
    VOCAB_ANALYSIS_ENABLED: bool = False
    # Short structured tasks: Haiku 5.5, with independent rollback controls.
    # Speaking scoring/judge fallbacks deliberately retain their calibrated models.
    VOCAB_ANALYSIS_MODEL: str = "claude-haiku-5-5"
    D1_QUESTION_MODEL: str = "claude-haiku-5-5"
    LISTENING_GIST_MODEL: str = "claude-haiku-5-5"
    VOCAB_MIN_TRANSCRIPT_WORDS: int = 30
    VOCAB_MAX_PER_CATEGORY: int = 3
    VOCAB_BANK_FEATURE_FLAG_ENABLED: bool = False

    # Phase D — vocabulary exercises feature flags (default OFF in production)
    D1_ENABLED: bool = False
    D3_ENABLED: bool = False
    D1_DAILY_LIMIT: int = 100        # generous; D1 cost is ~zero
    D3_DAILY_LIMIT_FREE: int = 3
    D1_GENERATION_MODEL: str = "gemini-2.5-flash"

    # Phase D Wave 2 — Flashcards feature flag (default OFF in production)
    FLASHCARD_ENABLED: bool = False
    FLASHCARD_DAILY_REVIEW_LIMIT: int = 500

    # Sprint 2.6 — Writing grader prompt version selector. Default flipped
    # to v2 (2026-07-10, audit finding #1): v1's L1 prompt tells the model to
    # "aim to find 8-15 mistakes / re-read if you find 0 — students always
    # have basic errors" with no anti-fabrication floor, which drove the
    # zero-mistake-Band-5 fabrication incident (essay 0caf5e59). v2 adds the
    # ANTI-FABRICATION RULE + per-band descriptors + few-shot calibration.
    # Override per-env with WRITING_PROMPT_VERSION (hot-read per grade_essay()
    # call — no redeploy needed); per-essay logging through
    # writing_feedback.prompt_version lets Andy diff quality metrics by version.
    WRITING_PROMPT_VERSION: str = "v2"

    # Sprint 2.7a — Writing grading model selectors. Standard tier uses
    # GEMINI_PRO_MODEL by default (Pro, full 12-section analysis);
    # admins can still override per-essay to Flash via the existing
    # `selected_model` field on CreateEssayRequest. Sprint 2.7a.1 removed
    # the Quick tier (orthogonality conflict with Levels L3-L5), so
    # GEMINI_FLASH_MODEL no longer has an automatic call site today —
    # it stays as named config for the per-essay Flash override and so
    # ops can swap the underlying Gemini model name without a code
    # change if Google renames or releases new versions.
    GEMINI_PRO_MODEL: str = "gemini-2.5-pro"
    GEMINI_FLASH_MODEL: str = "gemini-2.5-flash"

    # Multi-model plan P1-A — level-aware default grading model. When ON,
    # student-submitted essays at L1–L3 use WRITING_FLASH_MODEL; L4–L5 stay
    # on gemini-2.5-pro. The owner approved 3.8 on staging on 2026-10-12
    # and will review grading quality. Roll back to 3.5 via WRITING_FLASH_MODEL.
    # KILL-SWITCH: set env WRITING_LEVEL_AWARE_MODEL=false
    # to revert all levels to Pro — no code change; settings load at process
    # start, so the Railway variable change restarts the service to pick it up.
    # Admin-picked models are NOT overridden — student-path default only.
    # NOTE: default True ⇒ ON the moment this deploys; set the env var false
    # at/before deploy if you want to roll out dark first.
    WRITING_LEVEL_AWARE_MODEL: bool = True
    WRITING_FLASH_MODEL: str = "gemini-3.8-flash"
    WRITING_FLASH_MAX_LEVEL: int = 3   # highest level that uses the Flash default

    # Sprint W-MM reaper — grading reliability (stuck-job recovery + model
    # fallback). A grading BG task runs IN-PROCESS (FastAPI BackgroundTask); a
    # Railway restart / OOM / hard timeout mid-grade kills the process with NO
    # exception, so `_mark_failed` never runs and the essay is orphaned in
    # 'grading' forever (observed: essay ac21294e, 2026-06-27). The reaper is a
    # startup async loop that sweeps writing_jobs stuck past a timeout and either
    # requeues (attempts remain) or marks terminal-failed (exhausted) so the
    # admin UI surfaces it instead of a perpetual "đang chấm".
    #
    # RETRY/FALLBACK policy (the grader's in-call MAX_RETRIES=3 are transient API
    # re-rolls INSIDE one attempt; these are JOB-LEVEL attempts that survive a
    # process death). attempt 1..N-1 keep the primary model (most failures are
    # infra, not model-specific); the FINAL attempt switches to
    # WRITING_FALLBACK_MODEL so a model/region-specific failure can still deliver
    # *a* result — continuity over marginal quality. With MAX_ATTEMPTS=3 the
    # fallback fires on the 3rd attempt (primary failed twice at job level).
    # All knobs env-overridable; settings load at process start, so a Railway
    # change restarts the service to apply. Set WRITING_REAPER_ENABLED=false to
    # disable the sweep; WRITING_GRADING_FALLBACK_ENABLED=false to always keep
    # the primary model.
    WRITING_REAPER_ENABLED: bool = True
    WRITING_REAPER_INTERVAL_SECONDS: int = 120

    # Full Test finalizer backstop: finishes parts left 'submitted' when the
    # server restarts mid-finalize. Must stay above the finalizer's ~220 s window.
    FULL_TEST_REAPER_ENABLED: bool = True
    FULL_TEST_REAPER_INTERVAL_SECONDS: int = Field(default=300, ge=300)

    # Retake self-timing backstop (mode='retake'): an in-process loop collects a
    # retaker's section when its per-sitting clock expires even if their browser
    # is gone, and finalises a sitting past its window. GRACE lets a live client
    # auto-submit first. Disable via RETAKE_REAPER_ENABLED=false.
    RETAKE_REAPER_ENABLED: bool = True
    RETAKE_REAPER_INTERVAL_SECONDS: int = 60
    RETAKE_REAPER_GRACE_SECONDS: int = 30
    # Timed Course quiz backstop: closes and grades an expired assessment even
    # when the learner's browser disappears before its countdown callback runs.
    COURSE_TIMER_REAPER_ENABLED: bool = True
    COURSE_TIMER_REAPER_INTERVAL_SECONDS: int = 60
    # Migration 274/275 accepts browser final batches for exactly 15 seconds.
    # Never let the background reaper take ownership before that DB window.
    COURSE_TIMER_REAPER_GRACE_SECONDS: int = Field(default=15, ge=15)
    # INACTIVEWRITE-0035 follow-up: daily row-growth alert. Flags a user who
    # created more than ROW_GROWTH_ALERT_THRESHOLD rows in one Vocabulary/
    # flashcard table in 24h as an error_logs warning (/admin/error-logs).
    # Runs once shortly after startup, then every INTERVAL; one alert per
    # user/table/UTC day. Disable via ROW_GROWTH_ALERT_ENABLED=false.
    ROW_GROWTH_ALERT_ENABLED: bool = True
    ROW_GROWTH_ALERT_INTERVAL_SECONDS: int = Field(default=86400, ge=3600)
    ROW_GROWTH_ALERT_STARTUP_DELAY_SECONDS: int = Field(default=600, ge=0)
    ROW_GROWTH_ALERT_THRESHOLD: int = Field(default=500, ge=1)
    # Answer-bearing lesson content kept out of the public repo
    # (services/private_content.py). The sync thread copies it from the private
    # Storage bucket to local disk. AVER_CONTENT_DIR is for local work only: the
    # root of a private content repo checkout, as in the import scripts.
    PRIVATE_CONTENT_SYNC_ENABLED: bool = True
    AVER_CONTENT_DIR: str = ""
    WRITING_STUCK_JOB_TIMEOUT_SECONDS: int = 360        # standard tier
    WRITING_STUCK_JOB_TIMEOUT_DEEP_SECONDS: int = 600   # deep tier (3 passes)
    WRITING_GRADING_MAX_ATTEMPTS: int = 3
    WRITING_GRADING_FALLBACK_ENABLED: bool = True
    WRITING_FALLBACK_MODEL: str = "gemini-2.5-flash"

    # ELEVENLABS_API_KEY: used by the test-audio assembly narrator
    # (services/listening_audio.py) and vocab TTS (services/tts_audio.py).
    # The admin AI-render UI was decommissioned 2026-07-17 (usage audit).
    ELEVENLABS_API_KEY: str = ""
    # V-eleven — vocab audio generate. ElevenLabs en-GB voice + model used when
    # the admin picks engine="elevenlabs" (OpenAI stays the default engine).
    VOCAB_TTS_ELEVENLABS_VOICE_ID: str = "aHCytOTnUOgfGPn5n89j"
    VOCAB_TTS_ELEVENLABS_MODEL: str = "eleven_multilingual_v2"
    LISTENING_AUDIO_BUCKET: str = "listening-audio"

    # P0-1 (C-1.1) — async-DB migration kill switch. OFF = every path runs the
    # sync supabase_admin singleton exactly as today (the scaffold is a no-op).
    # ON = routers migrated to the db_async facade await the async client. Stays
    # OFF until a phase is wired + load-validated; flip per-deploy in .env.
    # Wired today: grading.py (P0-1 Phase 2) and the per-request auth layer
    # (PC-J05 D1a) — learner activation gate, require_admin/require_instructor,
    # /auth/me, /auth/check-active, /api/student/permissions.
    USE_ASYNC_DB: bool = False

    # C-* audit — Server-Timing observability gate. The W3C Server-Timing
    # middleware (main.py) runs on every non-/health request and exposes an
    # internal total/auth/db/app breakdown to all clients. Default OFF: in
    # prod it adds a per-request header (minor overhead + internal-timing
    # exposure) that is only useful while actively debugging. Flip to true in
    # .env (ENABLE_SERVER_TIMING=true) to turn it on for a debugging session.
    ENABLE_SERVER_TIMING: bool = False

    # LISTENING_IMAGES_BUCKET — Supabase Storage bucket holding map
    # images for plan-label exercises (Private; admin write +
    # authenticated read). Images are uploaded manually via the admin
    # exercise UI; the AI-generation path was decommissioned 2026-07-17.
    LISTENING_IMAGES_BUCKET: str = "listening-images"

    # Sprint 20.14f-α — Supabase Storage bucket holding reading
    # diagram / flow-chart images. Same private + signed-URL pattern
    # as LISTENING_IMAGES_BUCKET. Created out-of-band BEFORE the first
    # admin upload works (Supabase dashboard → Storage → New bucket →
    # `reading-images` → Private). The student fetch mints 2h signed
    # URLs per request; nothing is persisted as a public URL.
    READING_IMAGES_BUCKET: str = "reading-images"

    # ── COURSEACCESS-0055 (plan 5.10): course access and AI credits ─────
    ENROLL_RENEW_WINDOW_DAYS: int = 30
    # COURSELESSON-0064 FR-046: a youtube lesson is done at this share of its video.
    COURSE_LESSON_DONE_RATIO: float = 0.9
    CREDIT_COST_SPEAKING_UNIT: int = 1
    CREDIT_COST_WRITING_ESSAY: int = 1
    CREDIT_COST_SHORT_WRITING: int = 1
    CREDIT_SPEAKING_CLUSTER_PARTS: str = "1,3"
    CREDIT_SPEAKING_CLUSTER_SIZE: int = 3
    CREDIT_CARRY_PERCENT: int = 100
    CREDIT_CARRY_VALID_DAYS: int = 60
    # Plan 5.18 / Q4: credits pre-filled in the convert-class box; empty = the
    # admin types the number (default). Only a suggestion, never applied alone.
    LEGACY_CLASS_INITIAL_CREDITS: Optional[int] = None
    CREDIT_HOLD_TTL_SPEAKING_SECONDS: int = 600
    CREDIT_HOLD_TTL_WRITING_SECONDS: int = 86400
    # Enrollment orders (plan 5.10, G04-T04). No pay hours or bank account →
    # orders_paused; Andy fills them in (Q11). Read through
    # services.enrollment_orders.enrollment_config(), never directly.
    ENROLLMENT_PAY_HOURS: int = 0
    ENROLL_BANK_BIN: str = ""
    ENROLL_BANK_NAME: str = ""
    ENROLL_BANK_ACCOUNT_NO: str = ""
    ENROLL_BANK_ACCOUNT_NAME: str = ""
    ENROLL_VIETQR_IMAGE_TEMPLATE: str = ""
    ENROLL_PAY_REMINDER_HOURS_BEFORE: int = 24
    ENROLL_PAY_REMINDER_MIN_AGE_HOURS: int = 6
    ENROLL_SUPPLEMENT_HOURS: int = 72
    # Learner e-mail (plan 5.11). RESEND_API_KEY stays a process variable.
    LEARNER_EMAIL_FROM: str = ""
    LEARNER_EMAIL_REPLY_TO: str = ""
    PUBLIC_SITE_URL: str = ""
    # Retention (plan 5.14, G04-T10). services/retention.py clamps the audio
    # value to its 60-day ceiling (FR-029); the code default keeps today's 15.
    # The content window after the last course expiry applies only while the
    # runtime flag retention_by_entitlement is on (FR-048).
    RETENTION_AUDIO_DAYS: int = 15
    RETENTION_CONTENT_DAYS_AFTER_EXPIRY: int = 45
    # COMMERCE-RETENTION-GAPS-1 (#309, D-1353): opt-in UPDATE-only scrub of
    # sent/skipped/failed learner_email_outbox rows older than N days (1-3650).
    # Unset (None), 0, blank, or out-of-range disables the sweep step with one
    # warning/info log — never defaults to 90.
    LEARNER_OUTBOX_RETENTION_DAYS: Optional[int] = None

    # ── ACCOUNTDATA-0100 (plan section 3): data export and account deletion ──
    # Out-of-range or unparseable values fall back to the default with one
    # error log at startup. ACCOUNT_ERASURE_ENABLED off → the sweep only
    # reports what it would erase (dry-run).
    ACCOUNT_DELETE_GRACE_DAYS: int = 30
    ACCOUNT_ERASURE_ENABLED: bool = False
    ACCOUNT_ERASURE_MAX_ATTEMPTS: int = 5
    ACCOUNT_ERASURE_LEASE_SECONDS: int = 300
    ACCOUNT_EXPORT_READY_HOURS: int = 24
    ACCOUNT_EXPORT_COOLDOWN_HOURS: int = 24
    ACCOUNT_EXPORT_MAX_BYTES: int = 200 * 1024 * 1024
    ACCOUNT_EXPORT_LINK_DAYS: int = 7
    ACCOUNT_EXPORT_SIGNED_URL_SECONDS: int = 60

    # ── TEACHERKIT-0110: private lesson packages for teachers ──
    # Off → every /api/teacher-resources and /admin/teacher-resources route is
    # 404 and no new table is read. Turn on only after migration 546.
    TEACHER_RESOURCES_ENABLED: bool = False

    class Config:
        env_file = ".env"

    @field_validator("ADMIN_AAL2_MAX_AGE_HOURS", mode="before")
    @classmethod
    def _strict_aal2_max_age_hours(cls, value):
        return _bounded_int_or_default("ADMIN_AAL2_MAX_AGE_HOURS", value, 1, 12, 12)

    @field_validator("ADMIN_STEP_UP_MINUTES", mode="before")
    @classmethod
    def _strict_step_up_minutes(cls, value):
        return _bounded_int_or_default("ADMIN_STEP_UP_MINUTES", value, 1, 15, 15)

    @field_validator("COURSE_LESSON_DONE_RATIO", mode="before")
    @classmethod
    def _bounded_done_ratio(cls, value):
        try:
            ratio = float(value)
        except (TypeError, ValueError):
            return 0.9
        return ratio if 0.5 <= ratio <= 1.0 else 0.9

    @field_validator("ENROLL_RENEW_WINDOW_DAYS", mode="before")
    @classmethod
    def _strict_renew_window_days(cls, value):
        return _bounded_int_or_default("ENROLL_RENEW_WINDOW_DAYS", value, 0, 3650, 30)

    @field_validator("LEARNER_OUTBOX_RETENTION_DAYS", mode="before")
    @classmethod
    def _strict_outbox_retention_days(cls, value):
        return parse_outbox_retention_days(value)

    @field_validator("CREDIT_COST_SPEAKING_UNIT", "CREDIT_COST_WRITING_ESSAY", "CREDIT_COST_SHORT_WRITING",
                     mode="before")
    @classmethod
    def _strict_credit_cost(cls, value, info):
        return _bounded_int_or_default(info.field_name, value, 1, 20, 1)

    @field_validator("CREDIT_SPEAKING_CLUSTER_SIZE", mode="before")
    @classmethod
    def _strict_cluster_size(cls, value):
        return _bounded_int_or_default("CREDIT_SPEAKING_CLUSTER_SIZE", value, 2, 3, 3)

    @field_validator("CREDIT_CARRY_PERCENT", mode="before")
    @classmethod
    def _strict_carry_percent(cls, value):
        return _bounded_int_or_default("CREDIT_CARRY_PERCENT", value, 0, 100, 100)

    @field_validator("LEGACY_CLASS_INITIAL_CREDITS", mode="before")
    @classmethod
    def _legacy_class_initial_credits(cls, value):
        if value is None or (isinstance(value, str) and not value.strip()):
            return None
        return _bounded_int_or_default("LEGACY_CLASS_INITIAL_CREDITS", value, 0, 100_000, None)

    @field_validator("CREDIT_CARRY_VALID_DAYS", mode="before")
    @classmethod
    def _strict_carry_valid_days(cls, value):
        return _bounded_int_or_default("CREDIT_CARRY_VALID_DAYS", value, 0, 3650, 60)

    @field_validator("ENROLLMENT_PAY_HOURS", mode="before")
    @classmethod
    def _strict_pay_hours(cls, value):
        return _bounded_int_or_default("ENROLLMENT_PAY_HOURS", value, 0, 720, 0)

    @field_validator("ENROLL_PAY_REMINDER_HOURS_BEFORE", mode="before")
    @classmethod
    def _strict_reminder_hours_before(cls, value):
        return _bounded_int_or_default("ENROLL_PAY_REMINDER_HOURS_BEFORE", value, 1, 720, 24)

    @field_validator("ENROLL_PAY_REMINDER_MIN_AGE_HOURS", mode="before")
    @classmethod
    def _strict_reminder_min_age(cls, value):
        return _bounded_int_or_default("ENROLL_PAY_REMINDER_MIN_AGE_HOURS", value, 0, 720, 6)

    @field_validator("RETENTION_AUDIO_DAYS", mode="before")
    @classmethod
    def _strict_retention_audio_days(cls, value):
        # Above 60 is accepted here and clamped (with a warning) by services.retention.
        return _bounded_int_or_default("RETENTION_AUDIO_DAYS", value, 1, 3650, 15)

    @field_validator("RETENTION_CONTENT_DAYS_AFTER_EXPIRY", mode="before")
    @classmethod
    def _strict_retention_content_after_expiry(cls, value):
        return _bounded_int_or_default("RETENTION_CONTENT_DAYS_AFTER_EXPIRY", value, 1, 3650, 45)

    @field_validator("ENROLL_SUPPLEMENT_HOURS", mode="before")
    @classmethod
    def _strict_supplement_hours(cls, value):
        return _bounded_int_or_default("ENROLL_SUPPLEMENT_HOURS", value, 1, 720, 72)

    @field_validator("CREDIT_HOLD_TTL_SPEAKING_SECONDS", mode="before")
    @classmethod
    def _strict_hold_ttl_speaking(cls, value):
        return _bounded_int_or_default("CREDIT_HOLD_TTL_SPEAKING_SECONDS", value, 60, 86400, 600)

    @field_validator("CREDIT_HOLD_TTL_WRITING_SECONDS", mode="before")
    @classmethod
    def _strict_hold_ttl_writing(cls, value):
        return _bounded_int_or_default("CREDIT_HOLD_TTL_WRITING_SECONDS", value, 60, 86400, 86400)

    @field_validator("ADMIN_STEP_UP_ENFORCE", mode="before")
    @classmethod
    def _strict_step_up_enforce(cls, value):
        if isinstance(value, bool):
            return value
        text = value.strip().lower() if isinstance(value, str) else None
        if text == "true":
            return True
        if text in ("false", ""):
            return False
        logger.error("[config] ADMIN_STEP_UP_ENFORCE=%r is not true/false; using false", value)
        return False

    @field_validator(*_ACCOUNT_BOUNDS, mode="before")
    @classmethod
    def _strict_account_ints(cls, value, info):
        low, high, default = _ACCOUNT_BOUNDS[info.field_name]
        return _bounded_int_or_default(info.field_name, value, low, high, default)

    @field_validator("ACCOUNT_ERASURE_ENABLED", mode="before")
    @classmethod
    def _strict_erasure_enabled(cls, value):
        if isinstance(value, bool):
            return value
        text = value.strip().lower() if isinstance(value, str) else None
        if text == "true":
            return True
        if text in ("false", ""):
            return False
        logger.error("[config] ACCOUNT_ERASURE_ENABLED=%r is not true/false; using false", value)
        return False

    @property
    def ASYNC_DATABASE_URL(self) -> str:
        url = (self.DATABASE_URL or "").strip()
        if not url:
            return ""
        if url.startswith("postgresql+asyncpg://"):
            return url
        if url.startswith("postgres://"):
            return "postgresql+asyncpg://" + url[len("postgres://"):]
        if url.startswith("postgresql://"):
            return "postgresql+asyncpg://" + url[len("postgresql://"):]
        return url


@lru_cache()
def get_settings() -> Settings:
    return Settings()


settings = get_settings()
