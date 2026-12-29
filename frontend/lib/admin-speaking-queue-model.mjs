// Hàng chờ Speaking thi thử /admin/speaking/grading (item 432, ADMINIA-0074
// G09-T38 lát 1). Pure helpers over GET /admin/speaking/mock-queue
// (models/admin_speaking_mock_queue.py). Lát 1 only lists the queue and links
// each sitting to the mock review desk; the Speaking grading screen is lát 2.
import { formatVnDateTime } from './profile-v2-model.mjs';

const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
const ref = (value) => (value && typeof value === 'object' && text(value.id) ? { id: text(value.id), name: text(value.name) ?? '' } : null);

/**
 * The queue body, or null when it is not the documented shape. Rows missing
 * a sitting or exam id are dropped and counted, never shown half-empty.
 */
export function normalizeMockQueue(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.items)) return null;
  const overdueHours = Number.isInteger(payload.overdue_hours) ? payload.overdue_hours : null;
  const items = [];
  let dropped = 0;
  for (const raw of payload.items) {
    const sittingId = text(raw?.sitting_id);
    const exam = ref(raw?.exam);
    if (!sittingId || !exam) { dropped += 1; continue; }
    items.push({
      sittingId,
      exam: { id: exam.id, title: exam.name || text(raw.exam.title) || '' },
      name: text(raw.name) ?? 'Học viên',
      cohort: ref(raw.cohort),
      submittedAt: text(raw.submitted_at),
      waitedHours: Number.isFinite(raw.waited_hours) && raw.waited_hours >= 0 ? Math.floor(raw.waited_hours) : null,
      overdue: typeof raw.overdue === 'boolean' ? raw.overdue : null,
      claimedBy: ref(raw.claimed_by),
    });
  }
  return { items, overdueHours, dropped };
}

/** "5 giờ", "1 ngày 3 giờ", "Dưới 1 giờ"; null when unknown. */
export function waitedText(hours) {
  if (!Number.isInteger(hours) || hours < 0) return null;
  if (hours < 1) return 'Dưới 1 giờ';
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  if (!days) return `${hours} giờ`;
  return rest ? `${days} ngày ${rest} giờ` : `${days} ngày`;
}

/** The review desk opened on one sitting (mock-reviews reads sitting_id). */
export function mockReviewDeskHref(examId, sittingId) {
  const query = new URLSearchParams({ mock_exam_id: examId, sitting_id: sittingId });
  return `/admin/mock-reviews?${query.toString()}`;
}

/**
 * Display rows in API order. `canOpen` is false for a teacher: the review desk
 * is admin-only, so a teacher sees the row with "Chờ admin chấm" instead.
 */
export function queueRows(items, { canOpen }) {
  return (Array.isArray(items) ? items : []).map((item) => ({
    key: item.sittingId,
    name: item.name,
    exam: item.exam.title || 'Kỳ thi',
    cohort: item.cohort?.name || '—',
    submitted: formatVnDateTime(item.submittedAt) ?? '—',
    waited: waitedText(item.waitedHours) ?? '—',
    overdue: item.overdue === true,
    claimedBy: item.claimedBy ? (item.claimedBy.name || 'Đã có người nhận') : 'Chưa ai nhận',
    href: canOpen ? mockReviewDeskHref(item.exam.id, item.sittingId) : null,
  }));
}

/** Exam filter choices: the exams present in the queue, first-seen order. */
export function examOptions(items) {
  const seen = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (!seen.has(item.exam.id)) seen.set(item.exam.id, item.exam.title || 'Kỳ thi');
  }
  return [...seen].map(([id, title]) => ({ id, title }));
}
