// ENROLL-0060 T09 / FR-058 (mục 1424 · D-1902): pure helpers for /activate.
// Zero React, zero network, zero logging of the access code itself.
import { normalizeAccessCode } from './login-model.mjs';
import { sanitizeLearnerNext } from './safe-next.mjs';

export const PENDING_ACTIVATE_CODE_KEY = 'aver-pending-activate-code';
export const PENDING_ACTIVATE_TTL_MS = 30 * 60 * 1000;
export const ACTIVATE_PATH = '/activate';

const CODE_CHARS_RE = /^[A-Z0-9-]+$/;
const SIX_DIGITS_RE = /^\d{6}$/;
const TWELVE_ALNUM_RE = /^[A-Z0-9]{12}$/;
const PROBE_ORIGIN = 'https://activate-next.invalid';

export const ACTIVATE_MESSAGES = Object.freeze({
  empty: 'Bạn nhập mã kích hoạt trước nhé.',
  sixDigits: 'Đây có vẻ là mã đăng nhập 6 số.',
  invalidChars: 'Mã kích hoạt chỉ gồm chữ cái, số và dấu gạch ngang (tối đa 32 ký tự).',
  rateLimited: 'Bạn thử hơi nhiều lần. Đợi một lúc rồi thử lại',
  previewUnavailable: 'Chưa kiểm tra được mã. Vui lòng thử lại sau ít phút.',
  unavailable: 'Chưa kiểm tra được lượt kích hoạt. Mã CHƯA được sử dụng — vui lòng thử lại sau ít phút.',
  uncertain: 'Mã có thể đã mở. Xem ở trang Tài khoản trước khi thử lại',
  promoteIncomplete: 'Mã đã được kích hoạt cho tài khoản này nhưng chưa cấp được quyền giảng viên — vui lòng liên hệ admin kèm mã tham chiếu.',
  alreadyHasCourse: 'Bạn đã có khoá này',
  alreadyUsedByYou: 'Bạn đã kích hoạt mã này rồi.',
  codeUnusable: 'Mã kích hoạt không dùng được. Bạn kiểm tra lại hoặc liên hệ admin.',
  emptyGrants: 'Mã dùng được. Bấm xác nhận để mở quyền đi kèm mã.',
  noAiCredits: 'mã này không kèm lượt',
});

const record = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : null);

/**
 * Format an access-code input on blur/submit: uppercase, drop spaces/unicode
 * dashes, and insert hyphens (`XXXX-XXXX-XXXX`) ONLY when the value is exactly
 * 12 alphanumeric characters with no existing hyphen.
 */
export function formatAccessCodeInput(value) {
  const normalized = normalizeAccessCode(value);
  if (!normalized) return '';
  if (!normalized.includes('-') && TWELVE_ALNUM_RE.test(normalized)) {
    return `${normalized.slice(0, 4)}-${normalized.slice(4, 8)}-${normalized.slice(8, 12)}`;
  }
  return normalized;
}

/** Normalize while typing without inserting hyphens (preserves legacy >12-char and pre-hyphenated codes). */
export function normalizeTypingAccessCode(value) {
  return normalizeAccessCode(value);
}

/**
 * Validate the input locally before spending a rate-limited server call.
 */
export function validateActivateCode(value) {
  const normalized = normalizeAccessCode(value);
  if (!normalized) return { ok: false, reason: 'empty', message: ACTIVATE_MESSAGES.empty };
  const stripped = normalized.replace(/-/g, '');
  if (!stripped) return { ok: false, reason: 'empty', message: ACTIVATE_MESSAGES.empty };
  if (SIX_DIGITS_RE.test(stripped)) {
    return { ok: false, reason: 'six_digits', message: ACTIVATE_MESSAGES.sixDigits };
  }
  if (!CODE_CHARS_RE.test(normalized) || stripped.length > 32 || normalized.length > 32) {
    return { ok: false, reason: 'invalid_chars', message: ACTIVATE_MESSAGES.invalidChars };
  }
  return { ok: true, code: formatAccessCodeInput(normalized) };
}

/** Extract `#code=...` value from a URL hash string without touching globals. */
export function extractHashCode(hash) {
  if (typeof hash !== 'string' || !hash) return null;
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  const code = params.get('code');
  return code && code.trim() ? code.trim() : null;
}

/** Remove `code` from a URL hash string while keeping any other parameters. */
export function stripCodeFromHash(hash) {
  if (typeof hash !== 'string' || !hash) return '';
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!raw) return '';
  const params = new URLSearchParams(raw);
  if (!params.has('code')) return hash;
  params.delete('code');
  const next = params.toString();
  return next ? `#${next}` : '';
}

const tabStorage = (storage) => (storage === undefined ? window.sessionStorage : storage);

/** Save a typed code with timestamp for up to 30 minutes across /login. Never throws. */
export function savePendingActivateCode(code, storage, now = Date.now()) {
  const cleaned = formatAccessCodeInput(code);
  if (!cleaned) return false;
  try {
    const store = tabStorage(storage);
    if (!store) return false;
    store.setItem(PENDING_ACTIVATE_CODE_KEY, JSON.stringify({ code: cleaned, at: now }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Read and delete the stored code once. Rejects expired (> 30 min),
 * future-dated (`at > now`), or malformed entries silently. Never throws.
 */
export function takePendingActivateCode(storage, now = Date.now()) {
  let raw = null;
  try {
    const store = tabStorage(storage);
    if (!store) return null;
    raw = store.getItem(PENDING_ACTIVATE_CODE_KEY);
    store.removeItem(PENDING_ACTIVATE_CODE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (typeof parsed.code !== 'string' || typeof parsed.at !== 'number' || !Number.isFinite(parsed.at)) {
      return null;
    }
    if (parsed.at > now || now - parsed.at > PENDING_ACTIVATE_TTL_MS) return null;
    const valid = validateActivateCode(parsed.code);
    return valid.ok ? valid.code : null;
  } catch {
    return null;
  }
}

/** Remove any stored pending activation code on sign-out. Never throws. */
export function clearPendingActivateCode(storage) {
  try {
    const store = tabStorage(storage);
    store?.removeItem(PENDING_ACTIVATE_CODE_KEY);
  } catch {
    /* storage blocked: sign-out must proceed */
  }
}

/**
 * Same pattern as `inactiveBuyerDestination`: an account that is NOT activated
 * yet whose `next` is strictly `/activate` returns to `/activate` instead of
 * opening the inline login dialog. Every other `next` keeps the old dialog.
 */
export function activateNextDestination(profile, next = null) {
  if (profile?.isActive !== false) return null;
  const safe = sanitizeLearnerNext(next);
  return safe === ACTIVATE_PATH ? ACTIVATE_PATH : null;
}

/**
 * Classify a refused `/auth/activate/preview` or `/auth/activate` reply by
 * HTTP status and structured `error_code` only (never matches Vietnamese prose).
 */
export function parseActivateError(status, payload) {
  const detail = record(payload)?.detail;
  const structured = record(detail);
  const code = typeof structured?.error_code === 'string' ? structured.error_code : null;
  const serverMessage = typeof structured?.message === 'string' && structured.message.trim()
    ? structured.message.trim()
    : typeof detail === 'string' && detail.trim()
      ? detail.trim()
      : null;

  if (status === 401) return { kind: 'unauthorized', code: 'unauthorized', message: '' };
  if (status === 429 || code === 'activate_rate_limited') {
    return { kind: 'rate_limited', code: code || 'activate_rate_limited', message: ACTIVATE_MESSAGES.rateLimited };
  }
  if (code === 'promote_incomplete') {
    const ref = typeof structured?.ref === 'string' && structured.ref.trim()
      ? structured.ref.trim()
      : typeof structured?.support_id === 'string' && structured.support_id.trim()
        ? structured.support_id.trim()
        : null;
    const baseMsg = serverMessage || ACTIVATE_MESSAGES.promoteIncomplete;
    const message = ref && !baseMsg.includes(ref) ? `${baseMsg} (Mã hỗ trợ: ${ref})` : baseMsg;
    return { kind: 'promote_incomplete', code, message };
  }
  if (code === 'activation_unavailable' || code === 'activation_conflict') {
    return { kind: 'unavailable', code, message: ACTIVATE_MESSAGES.unavailable };
  }
  if (code === 'already_has_course') {
    return { kind: 'already_has_course', code, message: ACTIVATE_MESSAGES.alreadyHasCourse };
  }
  if (code === 'already_used_by_you') {
    return { kind: 'already_used_by_you', code, message: ACTIVATE_MESSAGES.alreadyUsedByYou };
  }
  if (code === 'code_unusable') {
    return { kind: 'code_unusable', code, message: serverMessage || ACTIVATE_MESSAGES.codeUnusable };
  }
  if (status >= 500 || status === 0) {
    return { kind: 'uncertain', code, message: ACTIVATE_MESSAGES.uncertain };
  }
  return {
    kind: 'other',
    code,
    message: serverMessage || ACTIVATE_MESSAGES.codeUnusable,
  };
}

function formatDateVi(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const m = raw.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return raw.trim();
  return `${m[3]}/${m[2]}/${m[1]}`;
}

/**
 * Format preview grants into display rows following the 00:15 31/12 design note:
 * - all fields empty -> no table, single neutral sentence (no mention of teacher code)
 * - `kind` set & `ai_credits` null -> "Lượt chấm AI: mã này không kèm lượt"
 * - legacy class code (`kind` null) & `ai_credits` null -> hide the row
 */
export function describeGrantRows(grants) {
  const g = record(grants) || {};
  const kind = typeof g.kind === 'string' && g.kind.trim() ? g.kind.trim() : null;
  const courseLabel = typeof g.course_label === 'string' && g.course_label.trim() ? g.course_label.trim() : null;
  const cohortLabel = typeof g.cohort_label === 'string' && g.cohort_label.trim() ? g.cohort_label.trim() : null;
  const days = typeof g.days === 'number' && Number.isFinite(g.days) && g.days > 0 ? g.days : null;
  const expiresOn = formatDateVi(g.expires_on);
  const aiCredits = typeof g.ai_credits === 'number' && Number.isFinite(g.ai_credits) ? g.ai_credits : null;
  const codeExpiresOn = formatDateVi(g.code_expires_on);

  if (!kind && !courseLabel && !cohortLabel && days === null && !expiresOn && aiCredits === null && !codeExpiresOn) {
    return { emptyAll: true, message: ACTIVATE_MESSAGES.emptyGrants, rows: [] };
  }

  const rows = [];
  if (courseLabel) rows.push({ key: 'course', label: 'Khoá học', value: courseLabel });
  if (cohortLabel) rows.push({ key: 'cohort', label: 'Lớp', value: cohortLabel });
  if (days !== null || expiresOn) {
    const parts = [];
    if (days !== null) parts.push(`${days} ngày`);
    if (expiresOn) parts.push(`đến ${expiresOn}`);
    rows.push({ key: 'duration', label: 'Thời hạn', value: parts.join(' · ') });
  }
  if (aiCredits !== null) {
    rows.push({ key: 'ai_credits', label: 'Lượt chấm AI', value: `${aiCredits} lượt` });
  } else if (kind) {
    rows.push({ key: 'ai_credits', label: 'Lượt chấm AI', value: ACTIVATE_MESSAGES.noAiCredits });
  }
  if (codeExpiresOn) rows.push({ key: 'code_expires', label: 'Hạn nhập mã', value: codeExpiresOn });

  return { emptyAll: false, message: null, rows };
}

/** Where to send a freshly activated learner after `/auth/me` has refreshed. */
export function postActivationDestination(profile) {
  if (!profile || profile.onboardingCompleted) return '/course';
  return profile.learnerV2 === true ? '/start' : '/onboarding';
}
