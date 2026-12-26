// @ts-check
// MOCK-PENDING-SITTINGS-1 (D-129): pure filter, sort and display normalization
// for unpublished mock-exam sittings returned by GET /api/mock-exams/my-sittings.

const PENDING_STATUSES = new Set([
  'lrw_submitted',
  'speaking_pending',
  'all_submitted',
  'under_review',
  'reviewed',
]);

/**
 * @typedef {{
 *   sittingId: string;
 *   title: string;
 *   status: string;
 *   needsSpeaking: boolean;
 *   canStartSpeaking: boolean;
 *   statusLabel: string;
 *   actionLabel: string;
 *   href: string;
 * }} PendingMockSitting
 */

/**
 * Filter `/api/mock-exams/my-sittings` rows to pending sittings (excluding
 * `registered`, `lrw_in_progress`, `released`, `void`), placing
 * `speaking_pending` entries first while preserving API order within each group.
 *
 * @param {unknown} sittings
 * @returns {PendingMockSitting[]}
 */
export function pendingMockSittings(sittings) {
  if (!Array.isArray(sittings)) return [];

  /** @type {PendingMockSitting[]} */
  const speakingFirst = [];
  /** @type {PendingMockSitting[]} */
  const awaitingReview = [];

  for (const raw of sittings) {
    if (!raw || typeof raw !== 'object') continue;
    const status = typeof raw.status === 'string' ? raw.status : '';
    if (!PENDING_STATUSES.has(status)) continue;

    const sittingId = typeof raw.sitting_id === 'string' ? raw.sitting_id.trim() : '';
    if (!sittingId) continue;

    const rawTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
    const rawCode = typeof raw.code === 'string' ? raw.code.trim() : '';
    const title = rawTitle || rawCode || 'Bài thi thử';
    const needsSpeaking = status === 'speaking_pending';
    const canStartSpeaking = needsSpeaking
      && (raw.can_start_speaking === true || raw.speaking_can_start === true);
    const statusLabel = needsSpeaking
      ? 'Còn phần Speaking'
      : status === 'reviewed'
        ? 'Chờ công bố kết quả'
        : 'Đang chờ chấm';
    const actionLabel = needsSpeaking
      ? (canStartSpeaking ? 'Làm phần Speaking →' : 'Xem trạng thái Speaking')
      : 'Xem trạng thái';

    const item = {
      sittingId,
      title,
      status,
      needsSpeaking,
      canStartSpeaking,
      statusLabel,
      actionLabel,
      href: `/mock-exam?sitting=${encodeURIComponent(sittingId)}`,
    };

    if (needsSpeaking) speakingFirst.push(item);
    else awaitingReview.push(item);
  }

  return [...speakingFirst, ...awaitingReview];
}
