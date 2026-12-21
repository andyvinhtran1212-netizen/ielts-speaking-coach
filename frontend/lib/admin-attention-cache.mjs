// Item 161 (ADMIN-ATTENTION-DEDUP-1, D-471): one GET /admin/attention per
// tab for the admin frame's sidebar numbers and the Việc cần làm page.
//
// - Callers that ask at the same time share ONE request (in flight), and an
//   answer is reused for TTL_MS (30 s) by the same account only.
// - The shared request carries no caller's signal: a caller that is aborted
//   only stops waiting (AbortError); the request and the other callers go on.
// - `fresh: true` (Làm mới, Tải lại dòng này) never joins an older request:
//   it always starts a new one of its own (it gets the caller's signal, so
//   aborting it aborts the request), and its answer refreshes the cache.
// - Every request has a sequence number; an older answer that lands after a
//   newer one never overwrites it. A failure is never cached.
// - No account id: nothing is shared or kept; every call goes out.
// The transport (`load`) is passed in so this module stays plain JS.

export const TTL_MS = 30_000;

let seq = 0;
let cached = null;   // { userId, value, at, seq }
let inflight = null; // { userId, promise, seq }

function abortError() {
  return typeof DOMException === 'function'
    ? new DOMException('The caller stopped waiting.', 'AbortError')
    : Object.assign(new Error('The caller stopped waiting.'), { name: 'AbortError' });
}

// Starts the read now (like a direct call would), turning a throw into a rejection.
function start(load, signal) {
  try { return Promise.resolve(load(signal)); } catch (error) { return Promise.reject(error); }
}

function waitFor(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/**
 * `load(signal)` reads the body; it gets a signal only on a `fresh` read.
 * @param {{ load: (signal?: AbortSignal) => Promise<unknown>, userId?: string | null, fresh?: boolean,
 *           signal?: AbortSignal, now?: () => number }} options
 * @returns {Promise<unknown>} the raw /admin/attention body
 */
export function readAttention({ load, userId = null, fresh = false, signal, now = Date.now }) {
  if (typeof load !== 'function') return Promise.reject(new TypeError('readAttention needs load()'));
  if (!userId) return start(load, signal);
  if (!fresh) {
    if (cached && cached.userId === userId && now() - cached.at < TTL_MS) {
      return waitFor(Promise.resolve(cached.value), signal);
    }
    if (inflight && inflight.userId === userId) return waitFor(inflight.promise, signal);
  }
  const mine = ++seq;
  const keep = (value) => {
    if (!cached || cached.userId !== userId || mine > cached.seq) {
      cached = { userId, value, at: now(), seq: mine };
    }
    return value;
  };
  if (fresh) return start(load, signal).then(keep);
  const promise = start(load).then(keep);
  inflight = { userId, promise, seq: mine };
  const clear = () => { if (inflight && inflight.seq === mine) inflight = null; };
  promise.then(clear, clear);
  return waitFor(promise, signal);
}

/** Tests only: forget every answer and request. */
export function resetAttentionCache() {
  cached = null;
  inflight = null;
}
