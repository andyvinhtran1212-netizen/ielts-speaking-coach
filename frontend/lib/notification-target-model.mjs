// Pure target/badge/time helpers for learner notifications (NOTIFY-0079 / G11-T11).

/**
 * Resolve safe same-origin href for a notification target object.
 * Never returns an external URL or javascript: URI.
 * @param {{ type?: string | null, id?: string | null } | null | undefined} target
 * @returns {string}
 */
export function notificationTargetHref(target) {
  const type = typeof target?.type === 'string' ? target.type.trim() : '';
  const rawId = typeof target?.id === 'string' ? target.id.trim() : '';
  const enc = encodeURIComponent(rawId);

  switch (type) {
    case 'class_item':
    case 'writing_give':
    case 'course_test':
      return '/course/assigned';
    case 'essay':
      return rawId ? `/writing/result?essay_id=${enc}` : '/writing/dashboard';
    case 'order':
      return rawId ? `/enroll/${enc}` : '/account/orders';
    case 'course':
      return rawId ? `/courses/${enc}` : '/courses';
    case 'credits':
      return '/account';
    case 'broadcast':
    case 'survey':
      return rawId ? `/notifications?open=${enc}` : '/notifications';
    case 'mock_exam':
      return '/tests';
    case 'mock_sitting':
      return rawId ? `/tests/mock/result?sitting=${enc}` : '/tests';
    default:
      return '/notifications';
  }
}

/**
 * Badge text for the bell icon: hidden (null) at 0, exact number for 1..9, "9+" above 9.
 * @param {number | null | undefined} unread
 * @returns {string | null}
 */
export function formatBadgeCount(unread) {
  if (typeof unread !== 'number' || !Number.isFinite(unread) || unread <= 0) return null;
  if (unread > 9) return '9+';
  return String(Math.floor(unread));
}

/**
 * Short Vietnamese relative timestamp (falls back to dd/mm/yyyy in Asia/Ho_Chi_Minh).
 * @param {string | null | undefined} iso
 * @param {Date} [now]
 * @returns {string}
 */
export function formatNotificationTime(iso, now = new Date()) {
  if (!iso || typeof iso !== 'string') return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const diffSec = Math.floor((now.getTime() - ms) / 1000);
  if (diffSec < 60) return 'Vừa xong';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} phút trước`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} giờ trước`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay} ngày trước`;
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    }).format(new Date(ms));
  } catch {
    return iso.slice(0, 10);
  }
}

/**
 * Filter chips shown on /notifications.
 */
export const NOTIFICATION_FILTERS = Object.freeze([
  Object.freeze({ kind: '', label: 'Tất cả' }),
  Object.freeze({ kind: 'assignment_new', label: 'Bài tập mới' }),
  Object.freeze({ kind: 'reminder', label: 'Nhắc nhở' }),
  Object.freeze({ kind: 'due_soon', label: 'Sắp đến hạn' }),
  Object.freeze({ kind: 'overdue', label: 'Quá hạn' }),
  Object.freeze({ kind: 'result_ready', label: 'Kết quả' }),
  Object.freeze({ kind: 'enrollment_order', label: 'Đơn đăng ký' }),
  Object.freeze({ kind: 'course_expiring', label: 'Khoá học' }),
  Object.freeze({ kind: 'center_notice', label: 'Thông báo chung' }),
]);
