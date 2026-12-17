// PC-J147 — one /auth/me per page load, shared by <aver-chrome> and the page.
//
// The chrome (role lookup) and a page that needs the profile used to send their
// own /auth/me. Since PC-J06 the chrome connects before the runtime, so its
// request now overlaps the page's opening reads; staging serves requests one
// at a time (PC-J05), so the duplicate sat in front of the reads that paint
// /vocabulary/fill-in and /vocabulary/hub.
//
// Callers with the SAME access token share one request:
//   • in flight → every caller awaits the same request;
//   • settled OK → reused for AUTH_ME_REUSE_MS (the rest of the page boot),
//     never longer, so a later read is canonical again;
//   • non-OK status, empty body, network error or timeout → every waiting
//     caller gets the same outcome and the entry is dropped, so the next call
//     sends again;
//   • another token (refresh, sign-out, account switch in another tab) never
//     matches → a new request.
// Nothing is persisted: the entry lives on `window` for this document only.
//
// The entry is kept on `window`, not in module scope: the chrome loads this file
// by its deployed URL (/js/auth-me-single-flight.js) while Next bundles its own
// copy through lib/auth/auth-me-single-flight.mjs, so the two module instances
// must meet on a shared global.

export const AUTH_ME_REUSE_MS = 10000;
export const AUTH_ME_TIMEOUT_MS = 15000;
export const AUTH_ME_TIMEOUT_MESSAGE = 'Hết thời gian chờ /auth/me.';
const REGISTRY_KEY = '__averAuthMeSingleFlight';
const REQUEST_SEQ_KEY = '__averRequestIdSeq';

function registryOf(scope) {
  if (!scope[REGISTRY_KEY]) {
    Object.defineProperty(scope, REGISTRY_KEY, {
      value: { entry: null, accountId: undefined, profile: null, listeners: new Set() },
      configurable: true,
    });
  }
  return scope[REGISTRY_KEY];
}

function clonePayload(value) {
  const clone = typeof globalThis.structuredClone === 'function'
    ? globalThis.structuredClone : (payload) => JSON.parse(JSON.stringify(payload));
  return clone(value);
}

function publishProfile(registry, profile) {
  registry.profile = profile;
  registry.listeners.forEach((listener) => listener());
}

/**
 * Observe the last successful shell/page profile without sending or retrying.
 * Unlike request reuse, this document-only snapshot has no timer: auth ownership
 * clears it. A copy prevents a reader from changing another reader's flags.
 * @param {string | null} accountId
 * @param {{ scope?: object }} [options]
 * @returns {any | null}
 */
export function getAuthMeProfile(accountId, { scope = globalThis } = {}) {
  const profile = registryOf(scope).profile;
  return accountId && profile?.id === accountId ? clonePayload(profile) : null;
}

/** @param {() => void} listener
 * @param {{ scope?: object }} [options]
 */
export function subscribeAuthMeProfile(listener, { scope = globalThis } = {}) {
  const registry = registryOf(scope);
  registry.listeners.add(listener);
  return () => { registry.listeners.delete(listener); };
}

/**
 * AuthProvider owns account lifecycle. Preserve an initial shell flight that
 * started before auth mounted, but discard old flights on account change/logout.
 * @param {string | null} accountId
 * @param {{ scope?: object }} [options]
 */
export function setAuthMeAccount(accountId, { scope = globalThis } = {}) {
  const registry = registryOf(scope);
  if (registry.accountId === accountId) return;
  if (registry.accountId !== undefined || !accountId) {
    registry.entry?.abort?.();
    registry.entry = null;
  }
  registry.accountId = accountId;
  if (registry.profile && registry.profile.id !== accountId) publishProfile(registry, null);
}

/**
 * X-Request-ID value: a UUID, or `${prefix}-${ms}-${seq}` without crypto.randomUUID.
 * The sequence keeps two IDs minted in the same millisecond apart; like the
 * registry it lives on the global so both module copies draw from one counter.
 * @param {string} prefix
 * @returns {string}
 */
export function newRequestId(prefix) {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  const seq = globalThis[REQUEST_SEQ_KEY] ?? 0;
  Object.defineProperty(globalThis, REQUEST_SEQ_KEY, { value: seq + 1, configurable: true, writable: true });
  return `${prefix}-${Date.now()}-${seq}`;
}

/** Read a /auth/me Response once; each caller receives its own payload copy. */
async function recordOf(response, requestId) {
  const text = await response.text();
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch { /* null payload */ }
  return Object.freeze({ ok: response.ok, status: response.status, payload, requestId });
}

function abortError() {
  const error = new Error('Aborted');
  error.name = 'AbortError';
  return error;
}

/**
 * Stops only this caller on abort while another active caller remains; aborts the
 * underlying flight once all active callers withdraw or the account changes.
 */
function forCaller(promise, signal, entry = null) {
  if (signal?.aborted) return Promise.reject(abortError());
  if (entry && !entry.settled) entry.callers += 1;
  const mapped = promise.then(({ ok, status, payload, requestId }) => {
    return Object.freeze({ ok, status, payload: clonePayload(payload), requestId });
  });
  if (!signal) {
    // Untracked callers cannot withdraw early, so swallow rejection on mapped only via caller await.
    return mapped;
  }
  return new Promise((resolve, reject) => {
    let active = true;
    const onAbort = () => {
      if (!active) return;
      active = false;
      if (entry && !entry.settled) {
        entry.callers = Math.max(0, entry.callers - 1);
        if (entry.callers === 0) entry.abort?.();
      }
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    mapped.then(
      (value) => {
        active = false;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        active = false;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * @param {string} token  Supabase access token the request is sent with.
 * @param {(signal: AbortSignal, requestId: string) => Promise<Response>} send  Sends GET /auth/me
 *        with `token` and X-Request-ID `requestId`; only the first caller's `send` runs.
 * @param {{ signal?: AbortSignal, timeoutMs?: number, now?: () => number, scope?: object }} [options]
 * @returns {Promise<Readonly<{ ok: boolean, status: number, payload: any, requestId: string }>>}
 */
export function sharedAuthMe(token, send, options = {}) {
  const {
    signal,
    timeoutMs = AUTH_ME_TIMEOUT_MS,
    now = () => Date.now(),
    scope = globalThis,
  } = options;
  if (!token) {
    const requestId = newRequestId('auth-me-request');
    const localController = new AbortController();
    const onLocalAbort = () => localController.abort();
    if (signal?.aborted) return Promise.reject(abortError());
    signal?.addEventListener('abort', onLocalAbort, { once: true });
    return forCaller(
      Promise.resolve()
        .then(() => send(localController.signal, requestId))
        .then((response) => recordOf(response, requestId))
        .finally(() => signal?.removeEventListener('abort', onLocalAbort)),
      signal,
    );
  }
  const registry = registryOf(scope);
  const current = registry.entry;
  if (current && current.token === token
    && (current.settledAt === null || now() - current.settledAt < AUTH_ME_REUSE_MS)) {
    return forCaller(current.promise, signal, current);
  }
  const controller = new AbortController();
  let timer;
  let rejectFlight;
  const drop = () => {
    if (registry.entry !== entry) return;
    registry.entry = null;
    if (registry.profile) publishProfile(registry, null);
  };
  const entry = {
    token,
    requestId: newRequestId('auth-me-request'),
    settledAt: null,
    settled: false,
    callers: 0,
    promise: null,
    abort: () => {
      if (entry.settled) return;
      entry.settled = true;
      clearTimeout(timer);
      controller.abort();
      drop();
      rejectFlight?.(abortError());
    },
  };
  const deadline = new Promise((_, reject) => {
    rejectFlight = reject;
    timer = setTimeout(() => { entry.settled = true; reject(new Error(AUTH_ME_TIMEOUT_MESSAGE)); controller.abort(); }, timeoutMs);
  });
  entry.promise = Promise.race([
    Promise.resolve().then(() => send(controller.signal, entry.requestId))
      .then((response) => recordOf(response, entry.requestId)),
    deadline,
  ]).then(
    (record) => {
      entry.settled = true;
      clearTimeout(timer);
      // Only a real profile is reused; an empty or non-OK reply is re-read.
      if (record.ok && record.payload && typeof record.payload === 'object') {
        entry.settledAt = now();
        // An old request still resolves to its original callers, but cannot
        // repopulate the observer after logout, an account switch or a new flight.
        if (registry.entry === entry) {
          const profile = record.payload;
          const matches = typeof profile.id === 'string' && profile.id
            && (registry.accountId === undefined || registry.accountId === profile.id);
          publishProfile(registry, matches ? profile : null);
        }
      } else drop();
      return record;
    },
    (error) => { entry.settled = true; clearTimeout(timer); drop(); throw error; },
  );
  registry.entry = entry;
  return forCaller(entry.promise, signal, entry);
}
