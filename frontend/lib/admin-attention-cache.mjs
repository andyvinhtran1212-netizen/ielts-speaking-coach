// Item 161 (ADMIN-ATTENTION-DEDUP-1, D-471): one GET /admin/attention per
// tab for the admin frame's sidebar numbers and the Việc cần làm page.
//
// - Callers that ask at the same time share ONE request (in flight), and an
//   answer is reused for TTL_MS (30 s) by the same account only.
// - Every request is bound to the session it is sent with: `load` gets an
//   `assertSessionOwner` that the transport runs on the session snapshot it
//   signs the request with, and that throws unless that session belongs to
//   the account the read is for. A payload is kept only for that account, and
//   only while it is still the tab's account: when the account changes
//   (`noteAttentionAccount`, or a read for another account) the cache and any
//   request still waiting are dropped, and a late answer is never kept.
// - Only a body that `normalizeAttention` accepts is kept; a wrong-shaped 200
//   or a failure is never reused.
// - The shared request carries no caller's signal: a caller that is aborted
//   only stops waiting (AbortError); the request and the other callers go on.
// - `fresh: true` (Làm mới, Tải lại, Tải lại dòng này) never joins an older
//   request: it always starts a new one of its own (it gets the caller's
//   signal, so aborting it aborts the request), and its answer refreshes the
//   cache.
// - Every request has a sequence number; an older answer that lands after a
//   newer one never overwrites it.
// - No account id: nothing is shared or kept; every call goes out.
// The transport (`load`) is passed in so this module stays plain JS.
import { normalizeAttention } from './admin-todo-model.mjs';

export const TTL_MS = 30_000;

let seq = 0;
let account = null;  // the tab's current account (null: none yet / signed out)
let epoch = 0;       // bumped whenever the account changes
let cached = null;   // { userId, value, at, seq }
let inflight = null; // { userId, promise, seq }

function abortError() {
  return typeof DOMException === 'function'
    ? new DOMException('The caller stopped waiting.', 'AbortError')
    : Object.assign(new Error('The caller stopped waiting.'), { name: 'AbortError' });
}

function ownerMismatch() {
  return Object.assign(new Error('The session changed before /admin/attention was sent.'), {
    name: 'SessionOwnerMismatchError',
  });
}

// Starts the read now (like a direct call would), turning a throw into a rejection.
function start(load, signal, assertSessionOwner) {
  try { return Promise.resolve(load(signal, assertSessionOwner)); } catch (error) { return Promise.reject(error); }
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
 * The tab's account changed (or signed out: null). Drops the kept answer and
 * forgets any request still waiting, so its answer is never kept.
 * @param {string | null | undefined} userId
 */
export function noteAttentionAccount(userId) {
  const next = userId || null;
  if (next === account) return;
  account = next;
  epoch += 1;
  cached = null;
  inflight = null;
}

/**
 * `load(signal, assertSessionOwner)` reads the body; it gets a signal only on a
 * `fresh` read, and must hand `assertSessionOwner` to the transport.
 * @param {{ load: (signal?: AbortSignal, assertSessionOwner?: (owner: string | null) => void) => Promise<unknown>,
 *           userId?: string | null, fresh?: boolean, signal?: AbortSignal, now?: () => number }} options
 * @returns {Promise<unknown>} the raw /admin/attention body
 */
export function readAttention({ load, userId = null, fresh = false, signal, now = Date.now }) {
  if (typeof load !== 'function') return Promise.reject(new TypeError('readAttention needs load()'));
  if (!userId) return start(load, signal);
  noteAttentionAccount(userId);
  const assertSessionOwner = (sessionOwner) => {
    if (!sessionOwner || sessionOwner !== userId || account !== userId) throw ownerMismatch();
  };
  if (!fresh) {
    if (cached && cached.userId === userId && now() - cached.at < TTL_MS) {
      return waitFor(Promise.resolve(cached.value), signal);
    }
    if (inflight && inflight.userId === userId) return waitFor(inflight.promise, signal);
  }
  const mine = ++seq;
  const myEpoch = epoch;
  const keep = (value) => {
    if (myEpoch === epoch && account === userId && normalizeAttention(value)
        && (!cached || mine > cached.seq)) {
      cached = { userId, value, at: now(), seq: mine };
    }
    return value;
  };
  if (fresh) return start(load, signal, assertSessionOwner).then(keep);
  const promise = start(load, undefined, assertSessionOwner).then(keep);
  inflight = { userId, promise, seq: mine };
  const clear = () => { if (inflight && inflight.seq === mine) inflight = null; };
  promise.then(clear, clear);
  return waitFor(promise, signal);
}

/** Tests only: forget every answer, request and account. */
export function resetAttentionCache() {
  account = null;
  epoch += 1;
  cached = null;
  inflight = null;
}
