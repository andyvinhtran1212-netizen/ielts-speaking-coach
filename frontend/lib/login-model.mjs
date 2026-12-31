import { learnerV2Enabled } from './auth-wire-model.mjs';
import { sanitizeLearnerNext } from './safe-next.mjs';

const record = (value) => value && typeof value === 'object' && !Array.isArray(value)
  ? value
  : null;

/**
 * Keep login routing fail-closed. The page must not infer activation or
 * onboarding truth from a mutation ACK, a Supabase user, or truthy strings.
 * `/auth/me` is the only canonical profile snapshot.
 */
export function normalizeLoginProfile(value) {
  const row = record(value);
  if (!row
    || typeof row.id !== 'string'
    || !row.id.trim()
    || typeof row.is_active !== 'boolean'
    || typeof row.onboarding_completed !== 'boolean') return null;

  return {
    id: row.id.trim(),
    isActive: row.is_active,
    onboardingCompleted: row.onboarding_completed,
    // LEARNERCORE-0063 FR-090: soft flag; missing or not `true` → old flow.
    learnerV2: learnerV2Enabled(row),
  };
}

/**
 * @param {{ isActive?: boolean, onboardingCompleted?: boolean, learnerV2?: boolean } | null} profile
 * @param {string | null} [next] the page the visitor meant to open; it is
 *   sanitized again here, and activation always comes first.
 *
 * First sign-in (onboarding not done): with the `learner_v2` flag the
 * destination is `/start` (LEARNERCORE-0063 FR-090), unless a valid `next`
 * says where the visitor was going (FR-065, ENROLL-0060 FR-031); without the
 * flag it stays `/onboarding`, before any `next`, exactly as before.
 */
export function loginDestination(profile, next = null) {
  if (!profile?.isActive) return 'activate';
  if (!profile.onboardingCompleted) {
    if (profile.learnerV2 === true) return sanitizeLearnerNext(next) || '/start';
    return '/onboarding';
  }
  return sanitizeLearnerNext(next) || '/home';
}

// LOGIN-NEXT-INACTIVE-BUYER-1 (D-317): purchase-path pages an account that is
// not activated yet may open straight from /login, and the teacher library, whose
// own grant does not need activation (TEACHERKIT-0111 FR-002). Matched by pathname SEGMENT:
// `/coursesX`, `/account/orders-x`, bare `/enroll` and `/account` never match.
const INACTIVE_BUYER_PATH = /^\/(?:courses(?:\/.*)?|enroll\/[^/]+|account\/orders(?:\/.*)?|teacher-resources)$/;
const BUYER_NEXT_PROBE_ORIGIN = 'https://learner-next.invalid';

/**
 * Where an account that is NOT activated may go instead of the activation
 * dialog: the remembered `next`, when it is a purchase-path page. Pure and
 * separate from `loginDestination` (its 'activate' result is the failure
 * signal of the activation dialog).
 * @param {{ isActive?: boolean } | null | undefined} profile
 * @param {string | null} [next]
 * @returns {string | null} `pathname + search + hash` of `next`, or null.
 */
export function inactiveBuyerDestination(profile, next = null) {
  if (profile?.isActive !== false) return null;
  const safe = sanitizeLearnerNext(next);
  if (!safe) return null;
  const path = new URL(safe, BUYER_NEXT_PROBE_ORIGIN).pathname.replace(/\/+$/, '');
  return INACTIVE_BUYER_PATH.test(path) ? safe : null;
}

export function normalizeAccessCode(value) {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFKC')
    .replace(/[\u200b-\u200d\u2060\ufeff\s\x1c-\x1f\x85]+/g, '')
    .replace(/[\u2010-\u2015\u2212\ufe58\ufe63]/g, '-')
    .toUpperCase();
}

const ACTIVATION_ERROR_MESSAGES = Object.freeze({
  activate_rate_limited: 'Quá nhiều lần thử kích hoạt. Vui lòng đợi vài phút rồi thử lại.',
  activation_unavailable: 'Chưa kiểm tra được lượt kích hoạt. Mã CHƯA được sử dụng — vui lòng thử lại sau ít phút.',
});

/**
 * Learner-facing text for a refused POST /auth/activate. Known `error_code`s
 * (F09 rate limit 429, fail-closed 503) map to fixed copy; other structured
 * details fall back to their `message`, plain-string details pass through.
 * @param {number} status
 * @param {unknown} payload
 * @returns {string}
 */
export function activationErrorMessage(status, payload) {
  const detail = record(payload)?.detail;
  if (typeof detail === 'string' && detail.trim()) return detail;
  const structured = record(detail);
  const known = structured && ACTIVATION_ERROR_MESSAGES[structured.error_code];
  if (typeof known === 'string') return known;
  if (typeof structured?.message === 'string' && structured.message.trim()) return structured.message;
  return `Kích hoạt thất bại (HTTP ${status}).`;
}
