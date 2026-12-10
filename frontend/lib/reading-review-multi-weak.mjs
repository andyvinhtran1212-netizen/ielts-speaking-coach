import { readingSkillPracticeHref } from './reading-review-model.mjs';

export const READING_MULTI_WEAK_TITLE = 'Điểm yếu qua nhiều lượt';
export const READING_MULTI_WEAK_ERROR_MESSAGE = 'Chưa tải được phân tích nhiều lượt';
export const READING_MULTI_WEAK_STALE_MESSAGE = 'Phân tích nhiều lượt tính theo lượt mới nhất';

export const READING_MULTI_WEAK_ERROR_MODEL = Object.freeze({
  mode: 'error',
  title: READING_MULTI_WEAK_TITLE,
  attemptsConsidered: 0,
  latestAttemptId: null,
  latestHref: null,
  latestLabel: '',
  message: READING_MULTI_WEAK_ERROR_MESSAGE,
  items: [],
});

/**
 * @typedef {Object} MultiWeakItem
 * @property {string} skillTag
 * @property {string} label
 * @property {'weak' | 'watch'} diagnosticLevel
 * @property {string} currentText
 * @property {string} aggregateText
 * @property {string} trendText
 * @property {string} practiceHref
 * @property {string} practiceLabel
 */

/**
 * @typedef {Object} MultiWeakModel
 * @property {'hidden' | 'ready' | 'empty' | 'stale_attempt' | 'error'} mode
 * @property {string} title
 * @property {number} attemptsConsidered
 * @property {string | null} latestAttemptId
 * @property {string | null} latestHref
 * @property {string} latestLabel
 * @property {string} message
 * @property {MultiWeakItem[]} items
 */

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Build an internal Reading review href for opening the latest attempt while
 * preserving allowlisted origin parameters (`from` and `sitting`).
 *
 * @param {string | null | undefined} attemptId
 * @param {{ from?: string | null, sittingId?: string | null } | null | undefined} [params]
 * @returns {string | null}
 */
export function readingReviewAttemptHref(attemptId, params = null) {
  const id = cleanText(attemptId);
  if (!id) return null;
  const search = new URLSearchParams();
  search.set('attempt_id', id);
  const from = cleanText(params?.from);
  const sitting = cleanText(params?.sittingId);
  if (from) search.set('from', from);
  if (sitting) search.set('sitting', sitting);
  return `/reading/review?${search.toString()}`;
}

/**
 * Format a localized trend sentence strictly using "lượt" terminology.
 *
 * @param {unknown} trend
 * @returns {string}
 */
export function formatReadingMultiWeakTrend(trend) {
  const record = trend && typeof trend === 'object' ? /** @type {Record<string, unknown>} */ (trend) : null;
  const direction = cleanText(record?.direction);
  const deltaPct = finiteNumber(record?.delta_pct);
  const attemptsSeen = finiteNumber(record?.attempts_seen);

  if (direction === 'improving') {
    if (deltaPct !== null && deltaPct !== 0) {
      return `Xu hướng: Cải thiện (+${Math.abs(Math.round(deltaPct))}% so với các lượt trước)`;
    }
    return 'Xu hướng: Cải thiện qua các lượt gần đây';
  }
  if (direction === 'declining') {
    if (deltaPct !== null && deltaPct !== 0) {
      return `Xu hướng: Giảm (-${Math.abs(Math.round(deltaPct))}% so với các lượt trước)`;
    }
    return 'Xu hướng: Giảm so với các lượt trước';
  }
  if (direction === 'stable') {
    if (attemptsSeen !== null && attemptsSeen >= 2) {
      return `Xu hướng: Ổn định qua ${Math.trunc(attemptsSeen)} lượt`;
    }
    return 'Xu hướng: Ổn định qua các lượt gần đây';
  }
  return 'Xu hướng: Mới xuất hiện ở lượt này';
}

function hiddenModel(attemptsConsidered = 0) {
  return {
    mode: 'hidden',
    title: READING_MULTI_WEAK_TITLE,
    attemptsConsidered,
    latestAttemptId: null,
    latestHref: null,
    latestLabel: '',
    message: '',
    items: [],
  };
}

/**
 * Resolve the UI view model for "Điểm yếu qua nhiều lượt" from `GET /api/reading/diagnostic`.
 * Strictly filters from `skills` (never `focus_skills`) so up to 3 valid rows
 * with `diagnostic_level !== 'strong'` and `current.total >= 3` are shown.
 *
 * @param {unknown} raw
 * @param {string | null | undefined} currentAttemptId
 * @param {Record<string, string> | null | undefined} [skillLabels]
 * @param {{ from?: string | null, sittingId?: string | null } | null | undefined} [reviewParams]
 * @returns {MultiWeakModel}
 */
export function resolveReadingMultiWeakModel(
  raw,
  currentAttemptId,
  skillLabels = {},
  reviewParams = null,
) {
  if (!raw || typeof raw !== 'object') {
    return { ...READING_MULTI_WEAK_ERROR_MODEL, items: [] };
  }
  const payload = /** @type {Record<string, unknown>} */ (raw);
  const rawCount = payload.attempts_considered;
  if (typeof rawCount !== 'number' || !Number.isFinite(rawCount)) {
    // Non-diagnostic payloads (e.g., review fixtures in isolated tests) stay hidden.
    return hiddenModel(0);
  }
  const attemptsConsidered = Math.trunc(rawCount);
  if (attemptsConsidered < 2) {
    return hiddenModel(attemptsConsidered);
  }

  const currentId = cleanText(currentAttemptId);
  const latestAttemptId = cleanText(payload.selected_attempt_id) || null;
  if (!currentId || !latestAttemptId || latestAttemptId !== currentId) {
    return {
      mode: 'stale_attempt',
      title: READING_MULTI_WEAK_TITLE,
      attemptsConsidered,
      latestAttemptId,
      latestHref: readingReviewAttemptHref(latestAttemptId, reviewParams),
      latestLabel: 'Mở lượt mới nhất',
      message: READING_MULTI_WEAK_STALE_MESSAGE,
      items: [],
    };
  }

  const rawSkills = Array.isArray(payload.skills) ? payload.skills : [];
  /** @type {MultiWeakItem[]} */
  const items = [];
  for (const entry of rawSkills) {
    if (!entry || typeof entry !== 'object') continue;
    const row = /** @type {Record<string, unknown>} */ (entry);
    const skillTag = cleanText(row.skill_tag);
    if (!skillTag) continue;
    const level = cleanText(row.diagnostic_level);
    if (level === 'strong') continue;

    const current = row.current && typeof row.current === 'object'
      ? /** @type {Record<string, unknown>} */ (row.current)
      : null;
    const aggregate = row.aggregate && typeof row.aggregate === 'object'
      ? /** @type {Record<string, unknown>} */ (row.aggregate)
      : null;
    const currentCorrect = finiteNumber(current?.correct);
    const currentTotal = finiteNumber(current?.total);
    const aggCorrect = finiteNumber(aggregate?.correct);
    const aggTotal = finiteNumber(aggregate?.total);
    const aggPct = finiteNumber(aggregate?.accuracy_pct);

    if (
      currentCorrect === null || currentTotal === null || currentTotal < 3
      || aggCorrect === null || aggTotal === null || aggTotal <= 0 || aggPct === null
    ) {
      continue;
    }

    const mappedLabel = skillLabels && typeof skillLabels[skillTag] === 'string'
      ? cleanText(skillLabels[skillTag])
      : '';
    const label = mappedLabel || cleanText(row.label) || skillTag;

    items.push({
      skillTag,
      label,
      diagnosticLevel: level === 'watch' ? 'watch' : 'weak',
      currentText: `Lượt này ${Math.trunc(currentCorrect)}/${Math.trunc(currentTotal)}`,
      aggregateText: `Gộp ${attemptsConsidered} lượt gần nhất ${Math.trunc(aggCorrect)}/${Math.trunc(aggTotal)} · ${Math.round(aggPct)}%`,
      trendText: formatReadingMultiWeakTrend(row.trend),
      practiceHref: readingSkillPracticeHref(skillTag),
      practiceLabel: 'Luyện kỹ năng',
    });
    if (items.length >= 3) break;
  }

  if (!items.length) {
    return {
      mode: 'empty',
      title: READING_MULTI_WEAK_TITLE,
      attemptsConsidered,
      latestAttemptId,
      latestHref: null,
      latestLabel: '',
      message: `Chưa có kỹ năng nào dưới 75% (đủ ≥ 3 câu) qua ${attemptsConsidered} lượt gần nhất`,
      items: [],
    };
  }

  return {
    mode: 'ready',
    title: READING_MULTI_WEAK_TITLE,
    attemptsConsidered,
    latestAttemptId,
    latestHref: null,
    latestLabel: '',
    message: '',
    items,
  };
}
