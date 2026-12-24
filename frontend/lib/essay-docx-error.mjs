// Item 127 (ERR-VI-COPY-1-B2): one Vietnamese sentence for a failed Writing
// .docx download, shared by the result page and the Writing dashboard. The
// export route answers 403 with a Vietnamese string, 404 with a half-English
// string (not shown), 410 with an object `{error_code, message}`, so a raw
// "HTTP 403: …" prefix or "[object Object]" must never reach the learner.

export const DOCX_NOT_FOUND_COPY = 'Không tìm thấy bài viết này.';
export const DOCX_EXPIRED_COPY = 'Bài làm này đã quá thời hạn xem.';
export const DOCX_SIGNED_OUT_COPY = 'Phiên đăng nhập đã hết. Đăng nhập lại rồi tải lại nhé.';
export const DOCX_FORBIDDEN_COPY = 'Bạn chưa tải được bài này.';
export const DOCX_NETWORK_COPY = 'Không kết nối được máy chủ nên chưa tải được file. Kiểm tra mạng rồi thử lại.';

function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

/**
 * @param {number | null | undefined} status HTTP status, or null for a network failure.
 * @param {unknown} [detail] The response's `detail` field, string or object.
 * @returns {string}
 */
export function essayDocxErrorCopy(status, detail = undefined) {
  if (!status) return DOCX_NETWORK_COPY;
  if (status === 401) return DOCX_SIGNED_OUT_COPY;
  if (status === 403) return `${text(detail) || DOCX_FORBIDDEN_COPY} (mã 403)`;
  if (status === 404) return DOCX_NOT_FOUND_COPY;
  if (status === 410) {
    const message = detail && typeof detail === 'object' ? text(/** @type {{message?: unknown}} */ (detail).message) : '';
    return message || DOCX_EXPIRED_COPY;
  }
  return `Chưa tải được file .docx (mã ${status}). Thử lại sau ít phút.`;
}

/**
 * Read the `detail` of a failed export response without throwing.
 * @param {{ json(): Promise<unknown> }} response
 * @returns {Promise<unknown>}
 */
export async function essayDocxErrorDetail(response) {
  try {
    const body = await response.json();
    return body && typeof body === 'object' ? /** @type {{detail?: unknown}} */ (body).detail : undefined;
  } catch {
    return undefined;
  }
}
