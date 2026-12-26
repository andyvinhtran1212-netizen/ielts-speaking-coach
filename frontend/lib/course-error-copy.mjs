// COURSE-EXERCISE-ERROR-COPY-1 (D-366): the sentences the course exercise page
// (`course-behavior.tsx`) shows when loading or submitting a section fails.
// Network and server failures become learner copy through learnerErrorMessage;
// a raw "Failed to fetch" or "HTTP 502" never reaches the page. Returns plain
// text: callers escape it before writing it into HTML.
import { DEFAULT_ERROR_COPY, learnerErrorMessage } from './learner-error-message.mjs';

/** Learner copy for one failure; an abort, which has no copy, gets the default. */
export function courseErrorReason(err) {
  return learnerErrorMessage(err, DEFAULT_ERROR_COPY) ?? DEFAULT_ERROR_COPY;
}

/**
 * A refused submit: the server's own `detail.message` (a 422 says what to fix)
 * wins, otherwise the learner copy. A reason that already carries the caller's
 * prefix loses it, so the prefix is never said twice.
 */
function submitReason(err, prefix) {
  const detail = err && typeof err === 'object' ? err.detail : null;
  const own = detail && typeof detail === 'object' && typeof detail.message === 'string'
    ? detail.message.trim() : '';
  const reason = own || courseErrorReason(err);
  return reason.startsWith(prefix) ? reason.slice(prefix.length).trimStart() : reason;
}

export function readingReviewError(err) {
  return `Chưa tải được bài đọc đã nộp. ${courseErrorReason(err)}`;
}

export function readingRevealError(err) {
  return `Chưa mở được lời giải: ${courseErrorReason(err)}`;
}

export function listeningOpenError(err) {
  return `Chưa mở được audio bài nghe. ${courseErrorReason(err)}`;
}

export function listeningRevealError(err) {
  return `Chưa mở được đáp án: ${courseErrorReason(err)}`;
}

export function writingSubmitError(err) {
  const prefix = 'Chưa nộp được:';
  return `${prefix} ${submitReason(err, prefix)} Bài viết của bạn vẫn còn ở đây.`;
}

export function revisionSubmitError(err) {
  const prefix = 'Chưa gửi được:';
  return `${prefix} ${submitReason(err, prefix)} Các câu bạn viết lại vẫn còn ở đây.`;
}
