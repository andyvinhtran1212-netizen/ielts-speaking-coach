// Shared HTTP 429 rate-limit / quota notice mapping for Speaking start & retry flows.

export const SPEAKING_ERROR_LINKS = Object.freeze([
  Object.freeze({ href: '/account', label: 'Khoá học và lượt AI' }),
  Object.freeze({ href: '/help', label: 'Trợ giúp' }),
]);

/**
 * Extracts a structured rate-limit / quota notice from a failed Speaking `/sessions` call.
 * Returns `null` for non-429 errors so network/recovery handlers remain untouched.
 */
export function speakingRateLimitNotice(caught) {
  const status = Number(caught?.status);
  if (status !== 429) return null;
  const rawDetail = caught?.detail;
  const detailText = typeof rawDetail === 'string'
    ? rawDetail.trim()
    : (typeof rawDetail?.message === 'string' ? rawDetail.message.trim() : '');
  const messageText = typeof caught?.message === 'string' ? caught.message.trim() : '';
  const candidate = detailText || messageText;
  const message = candidate && candidate !== 'HTTP 429'
    ? candidate
    : 'Bạn đã hết lượt hoặc đạt giới hạn tạo buổi luyện hôm nay.';
  return {
    status: 429,
    message,
    links: SPEAKING_ERROR_LINKS,
  };
}
