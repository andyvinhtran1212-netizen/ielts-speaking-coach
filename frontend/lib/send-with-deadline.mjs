import { withDeadline } from './request-with-timeout.mjs';

/** One save attempt never waits longer than this (VOCAB-SAVE-HANG-1). */
export const SAVE_TIMEOUT_MS = 15000;
/** Follows a "Chưa lưu được …: " prefix. */
export const SAVE_TIMEOUT_MESSAGE = 'bạn kiểm tra kết nối mạng rồi thử lại nhé.';

/**
 * Sends one save with a deadline and an abort signal of its own.
 *
 * `fetch` has no timeout, so a save that hangs would leave the screen on
 * "Đang lưu" for good. At the deadline the promise rejects with
 * `error.timeout === true` and only this request is aborted: a reply that
 * comes back late can then neither overwrite newer data nor act on the page.
 * `parent` is the run's signal; it aborts the request too, and is never aborted here.
 *
 * @template T
 * @param {(signal: AbortSignal) => Promise<T>} send
 * @param {{ parent?: AbortSignal | null, timeoutMs?: number }} [options]
 * @returns {Promise<T>}
 */
export async function sendWithDeadline(send, { parent = null, timeoutMs = SAVE_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const follow = () => controller.abort(parent?.reason);
  if (parent?.aborted) follow();
  else parent?.addEventListener('abort', follow, { once: true });
  try {
    return await withDeadline(send(controller.signal), {
      timeoutMs,
      message: SAVE_TIMEOUT_MESSAGE,
      onTimeout: () => controller.abort(),
    });
  } finally {
    parent?.removeEventListener('abort', follow);
  }
}

/** @param {unknown} error */
export function isSaveTimeout(error) {
  return /** @type {{ timeout?: boolean } | null | undefined} */ (error)?.timeout === true;
}
