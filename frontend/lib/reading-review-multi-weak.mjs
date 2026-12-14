import { readingSkillPracticeHref } from './reading-review-model.mjs';

export const READING_MULTI_WEAK_TITLE = 'Điểm yếu qua nhiều lượt';
export const READING_MULTI_WEAK_ERROR_MESSAGE = 'Chưa tải được phân tích nhiều lượt';
export const READING_MULTI_WEAK_STALE_MESSAGE = 'Phân tích nhiều lượt tính theo lượt mới nhất';
export const READING_MULTI_WEAK_TIMEOUT_MS = 5000;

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
 * Build an internal Reading review href for opening the latest attempt without
 * carrying incompatible origin params (`from` / `sitting`) from an older review.
 *
 * @param {string | null | undefined} attemptId
 * @returns {string | null}
 */
export function readingReviewAttemptHref(attemptId) {
  const id = cleanText(attemptId);
  if (!id) return null;
  const search = new URLSearchParams();
  search.set('attempt_id', id);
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

  if (direction === 'improving') {
    if (deltaPct !== null && deltaPct !== 0) {
      return `Xu hướng: Cải thiện (+${Math.abs(Math.round(deltaPct))}% so với lượt trước)`;
    }
    return 'Xu hướng: Cải thiện so với lượt trước';
  }
  if (direction === 'declining') {
    if (deltaPct !== null && deltaPct !== 0) {
      return `Xu hướng: Giảm (-${Math.abs(Math.round(deltaPct))}% so với lượt trước)`;
    }
    return 'Xu hướng: Giảm so với lượt trước';
  }
  if (direction === 'stable') {
    return 'Xu hướng: Ổn định so với lượt trước';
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
 * Strictly filters from `skills` (never `focus_skills`), classifies each row from
 * `aggregate.accuracy_pct` (`< 60` weak, `60–74` watch, `>= 75` excluded) with
 * `aggregate.total >= 5`, sorts by `aggregate.accuracy_pct` ascending (tie-broken
 * by `label`), and returns up to 3 rows.
 *
 * @param {unknown} raw
 * @param {string | null | undefined} currentAttemptId
 * @param {Record<string, string> | null | undefined} [skillLabels]
 * @returns {MultiWeakModel}
 */
export function resolveReadingMultiWeakModel(
  raw,
  currentAttemptId,
  skillLabels = {},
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
      latestHref: readingReviewAttemptHref(latestAttemptId),
      latestLabel: 'Mở lượt mới nhất',
      message: READING_MULTI_WEAK_STALE_MESSAGE,
      items: [],
    };
  }

  const rawSkills = Array.isArray(payload.skills) ? payload.skills : [];
  /** @type {(MultiWeakItem & { aggPct: number })[]} */
  const candidates = [];
  for (const entry of rawSkills) {
    if (!entry || typeof entry !== 'object') continue;
    const row = /** @type {Record<string, unknown>} */ (entry);
    const skillTag = cleanText(row.skill_tag);
    if (!skillTag) continue;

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
      currentCorrect === null || currentTotal === null || currentTotal <= 0
      || aggCorrect === null || aggTotal === null || aggTotal < 5 || aggPct === null
    ) {
      continue;
    }
    if (aggPct >= 75) continue;

    const diagnosticLevel = aggPct < 60 ? 'weak' : 'watch';
    const mappedLabel = skillLabels && typeof skillLabels[skillTag] === 'string'
      ? cleanText(skillLabels[skillTag])
      : '';
    const label = mappedLabel || cleanText(row.label) || skillTag;

    candidates.push({
      skillTag,
      label,
      diagnosticLevel,
      currentText: `Lượt này ${Math.trunc(currentCorrect)}/${Math.trunc(currentTotal)}`,
      aggregateText: `Gộp ${attemptsConsidered} lượt gần nhất ${Math.trunc(aggCorrect)}/${Math.trunc(aggTotal)} · ${Math.round(aggPct)}%`,
      trendText: formatReadingMultiWeakTrend(row.trend),
      practiceHref: readingSkillPracticeHref(skillTag),
      practiceLabel: 'Luyện kỹ năng',
      aggPct,
    });
  }

  candidates.sort((a, b) => a.aggPct - b.aggPct || a.label.localeCompare(b.label, 'vi'));
  const items = candidates.slice(0, 3).map(({ aggPct: _aggPct, ...item }) => item);

  if (!items.length) {
    return {
      mode: 'empty',
      title: READING_MULTI_WEAK_TITLE,
      attemptsConsidered,
      latestAttemptId,
      latestHref: null,
      latestLabel: '',
      message: `Chưa có kỹ năng nào dưới 75% khi gộp ${attemptsConsidered} lượt gần nhất, trong các kỹ năng có ở lượt này (tính kỹ năng có từ 5 câu trở lên).`,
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
