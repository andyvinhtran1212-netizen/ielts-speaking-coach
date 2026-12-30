export const NETWORK_ERROR_COPY = 'Không kết nối được máy chủ. Bạn kiểm tra mạng rồi thử lại nhé.';
export const SERVER_ERROR_COPY = 'Máy chủ đang gặp sự cố, bạn thử lại sau ít phút.';
export const CLIENT_ERROR_COPY = 'Chưa thực hiện được yêu cầu. Hãy tải lại trang rồi thử lại.';
export const DEFAULT_ERROR_COPY = 'Đã có lỗi xảy ra. Bạn thử lại sau nhé.';

const NETWORK_TYPE_ERROR_RE = /failed to fetch|networkerror|load failed|network request failed/i;
const HTTP_STATUS_LINE_RE = /^HTTP \d{3}$/i;
const GENERIC_ENGLISH_SERVER_RE = /^(?:internal server error|bad gateway|service unavailable|gateway timeout|too many requests|bad request|unauthorized|forbidden|not found|method not allowed|unprocessable entity|unknown error|error)$/i;
const VIETNAMESE_TEXT_RE = /[\u00C0-\u024F\u1E00-\u1EFF]/;

function appendErrorRef(message, err) {
  if (!err || typeof err !== 'object') return message;
  const ref = typeof err.ref === 'string' ? err.ref.trim() : '';
  return ref ? `${message} Mã lỗi: ${ref}` : message;
}

/**
 * Normalize network and HTTP failures into learner-friendly Vietnamese copy
 * while preserving server-authored messages, caller error codes, and ADR-012 refs.
 *
 * @param {unknown} err
 * @param {string} [fallback]
 * @param {{ fallbackUntranslatedWithoutStatus?: boolean }} [options]
 * @returns {string | null}
 */
export function learnerErrorMessage(err, fallback = DEFAULT_ERROR_COPY, options = undefined) {
  if (err && typeof err === 'object' && err.name === 'AbortError') {
    return null;
  }

  const rawMessage = err instanceof Error
    ? String(err.message ?? '').trim()
    : err && typeof err === 'object' && typeof err.message === 'string'
      ? err.message.trim()
      : typeof err === 'string'
        ? err.trim()
        : '';

  const isTypeError = err instanceof TypeError || (err && typeof err === 'object' && err.name === 'TypeError');
  if (isTypeError && NETWORK_TYPE_ERROR_RE.test(rawMessage)) {
    return appendErrorRef(NETWORK_ERROR_COPY, err);
  }

  // Keep coded errors untranslated so callers/dedicated notices (e.g. maintenance) handle them.
  if (err && typeof err === 'object' && typeof err.code === 'string' && err.code.trim()) {
    return appendErrorRef(rawMessage || fallback, err);
  }

  const status = err && typeof err === 'object' && err.status != null && err.status !== ''
    ? Number(err.status)
    : NaN;

  const isBlankOrGeneric = !rawMessage
    || HTTP_STATUS_LINE_RE.test(rawMessage)
    || GENERIC_ENGLISH_SERVER_RE.test(rawMessage);

  if (isBlankOrGeneric) {
    if (Number.isFinite(status) && status >= 500) {
      return appendErrorRef(SERVER_ERROR_COPY, err);
    }
    if (Number.isFinite(status) && status >= 400 && status < 500) {
      return appendErrorRef(CLIENT_ERROR_COPY, err);
    }
    return appendErrorRef(fallback, err);
  }

  if (options?.fallbackUntranslatedWithoutStatus && !Number.isFinite(status) && !VIETNAMESE_TEXT_RE.test(rawMessage)) {
    return appendErrorRef(fallback, err);
  }

  return appendErrorRef(rawMessage, err);
}

/**
 * learnerErrorMessage for copy that goes on a page as it is. It never returns a bare
 * "HTTP 409" (a coded refusal without words) nor untranslated text that did not come
 * from the server.
 *
 * @param {unknown} err
 * @param {string} fallback
 * @returns {string | null} null when the request was cancelled
 */
export function pageErrorMessage(err, fallback) {
  const message = learnerErrorMessage(err, fallback, { fallbackUntranslatedWithoutStatus: true });
  if (message && /^HTTP \d{3}\b/i.test(message)) return appendErrorRef(fallback, err);
  return message;
}

/**
 * pageErrorMessage for a refused save. A refusal without words must not say "reload the
 * page": what the learner typed may live only on that page.
 *
 * @param {unknown} err
 * @param {string} fallback
 * @param {string} [refused] what to say instead of "reload the page"
 * @returns {string | null} null when the request was cancelled
 */
export function saveErrorMessage(err, fallback, refused = fallback) {
  const message = pageErrorMessage(err, fallback);
  return message?.startsWith(CLIENT_ERROR_COPY) ? refused + message.slice(CLIENT_ERROR_COPY.length) : message;
}

/** For the two Writing editors: the text is still in the box and nowhere else. */
export const UNSAVED_WRITING_COPY = 'Chữ vẫn còn trong ô viết. Bạn chép lại một bản rồi bấm lưu lần nữa nhé.';
