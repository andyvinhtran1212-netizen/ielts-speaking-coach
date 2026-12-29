// @ts-check
// EXAMROOM-0066 FR-017: one writing tab per attempt in a browser.
//
// Web Locks (preferred): the exclusive lock `exam-room:{surface}:{attemptKey}`
// is the write right. A tab that cannot take it is read-only. "Use this tab"
// asks the writer over BroadcastChannel `aver-exam-room`; the writer flushes its
// save queue, turns read-only, then releases. The new tab writes only after it
// holds the lock AND has reloaded the attempt from the server. No lock within
// 5 s → the new tab stays read-only ("stuck") and cancels its request, so a
// late release never makes it write by itself.
//
// Fallback without Web Locks: a writer token in localStorage
// (`exam-room:writer:{surface}:{attemptKey}`) refreshed by a heartbeat and
// checked before every save. This only warns; it is not exclusive.
// Without BroadcastChannel either: the guard is off and every tab may write.
//
// The browser itself can take the lock away: Safari puts a left page into the
// Back/Forward cache and cancels the locks it held (the held request rejects
// with AbortError, some milliseconds after the page is shown again). That is not
// another tab: the tab locks its inputs, asks once for a free lock, and writes
// only after it holds the lock and has reloaded (LISTENING-DRILL-BACK-FORWARD-1).
//
// Every browser API is injected so the module runs under node --test.

export const CHANNEL_NAME = 'aver-exam-room';
export const TAKEOVER_TIMEOUT_MS = 5000;
/**
 * A room that closes and one that opens in the same tick (next section of a mock
 * test, a fast reload) cross: the browser has not yet freed the lock. So the
 * first check asks again after these pauses before it says "another tab".
 */
export const FIRST_CHECK_RETRY_MS = Object.freeze([50, 250]);
export const HEARTBEAT_MS = 2000;
export const HEARTBEAT_STALE_MS = 6000;

/**
 * Locks this page is giving back, by lock name: a room left and entered again
 * in the same page waits for its own lock instead of reporting another tab.
 * Page memory only, so it never speaks for another tab.
 * @type {Map<string, Promise<unknown>>}
 */
const leavingLocks = new Map();

/** @param {string} surface @param {string} attemptKey */
export const lockName = (surface, attemptKey) => `exam-room:${surface}:${attemptKey}`;
/** @param {string} surface @param {string} attemptKey */
export const writerTokenKey = (surface, attemptKey) => `exam-room:writer:${surface}:${attemptKey}`;

/**
 * @typedef {'pending' | 'writer' | 'read-only' | 'releasing' | 'acquiring' | 'stuck' | 'load-failed' | 'unsupported'} TabGuardState
 *   pending: checking; writer: may save/submit; read-only: another tab writes;
 *   releasing: handing over (flushing; saves of the flush still allowed, inputs
 *   locked; back to writer if the answers could not be secured); acquiring: holds the right, reloading
 *   from the server; stuck: takeover timed out or the browser refused the lock
 *   (read-only, shows the notice with Reload); load-failed: had the right but could
 *   not read the attempt, and gave the right back (read-only, Reload);
 *   unsupported: no guard, may write.
 */

function defaultTabId() {
  return `t-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
}

/**
 * `flush` saves everything pending and resolves `secured: true` only when every
 * answer is acked by the server or kept in a local copy that was read back.
 * `onHandoverRefused` runs on the writing tab when a takeover was refused
 * because flush could not secure the answers; the tab keeps writing and should
 * say so.
 * `onOtherTabUnsaved` runs on the asking tab: `true` once the writer answered that
 * it still has answers it could not secure, `false` when that no longer applies.
 * It is a channel of its own: the answer may come after the 5 s, when the state is
 * already `stuck`, and `onChange` must not report the same state twice.
 * @param {{
 *   surface: string, attemptKey: string,
 *   flush: () => Promise<{ secured: boolean, unsaved?: number }>,
 *   onHandoverRefused?: () => void,
 *   onOtherTabUnsaved?: (unsaved: boolean) => void,
 *   reloadFromServer: () => Promise<unknown>,
 *   onChange?: (state: TabGuardState) => void,
 *   locks?: { request: Function } | null,
 *   channelFactory?: ((name: string) => { postMessage(m: any): void, close(): void, onmessage: ((e: { data: any }) => void) | null }) | null,
 *   storage?: Storage | null,
 *   timers?: { setTimeout: Function, clearTimeout: Function, setInterval: Function, clearInterval: Function },
 *   now?: () => number,
 *   tabId?: string,
 *   page?: { addEventListener: Function, removeEventListener: Function, document?: { visibilityState?: string } } | null,
 * }} options
 */
export function createTabGuard(options) {
  const {
    surface, attemptKey, flush, reloadFromServer, onChange = () => {}, onHandoverRefused = () => {},
    onOtherTabUnsaved = () => {},
    locks = null, channelFactory = null, storage = null,
    timers = globalThis, now = () => Date.now(), tabId = defaultTabId(),
    page = typeof window === 'undefined' ? null : window,
  } = options;
  const key = `${surface}:${attemptKey}`;
  const name = lockName(surface, attemptKey);
  const tokenKey = writerTokenKey(surface, attemptKey);

  /** @type {TabGuardState} */
  let state = 'pending';
  let stopped = false;
  /** @type {null | (() => void)} */
  let releaseHeld = null;
  /** Settles once the held right is really back with the browser. @type {null | Promise<unknown>} */
  let heldDone = null;
  /** @type {null | (() => void)} */
  let tokenDone = null;
  let waitedForOwn = false;
  // The browser cancelled the held lock and no new one was asked for yet.
  let lostByBrowser = false;
  // One request by itself for each time the page is shown.
  let askedSinceShown = false;
  /** @type {AbortController | null} */
  let pendingAbort = null;
  /** @type {any} */
  let pendingTimer = null;
  // Kept apart from `pendingTimer`, which means "waiting for a takeover".
  /** @type {any} */
  let retryTimer = null;
  /** @type {any} */
  let heartbeat = null;
  let attempt = 0;
  // The learner pressed "Use this tab" and no answer has made that moot yet. Not tied to one
  // request: a busy writer answers once, maybe after the learner reloaded and asked again.
  let asked = false;
  let otherTabUnsaved = false;
  /** @type {{ postMessage(m: any): void, close(): void, onmessage: ((e: { data: any }) => void) | null } | null} */
  let channel = null;
  try { channel = channelFactory ? channelFactory(CHANNEL_NAME) : null; } catch { channel = null; }
  const mode = locks && typeof locks.request === 'function' ? 'locks' : (channel && storage ? 'token' : 'off');

  /** @param {TabGuardState} next */
  function set(next) {
    if (stopped || state === next) return;
    state = next;
    if (next === 'acquiring') asked = false;
    if (next !== 'stuck') tellUnsaved(false);
    try { onChange(next); } catch { /* listener errors never break the guard */ }
  }

  /** @param {boolean} next */
  function tellUnsaved(next) {
    if (stopped || otherTabUnsaved === next) return;
    otherTabUnsaved = next;
    try { onOtherTabUnsaved(next); } catch { /* listener errors never break the guard */ }
  }

  /** Stuck because of this browser, not the other tab: an answer from there no longer explains it. */
  function stuckHere() {
    asked = false;
    set('stuck');
  }

  /** @param {Record<string, unknown>} message */
  function post(message) {
    try { channel?.postMessage({ ...message, key, from: tabId }); } catch { /* channel closed */ }
  }

  function clearPending() {
    if (pendingTimer != null) timers.clearTimeout(pendingTimer);
    if (retryTimer != null) timers.clearTimeout(retryTimer);
    pendingTimer = null;
    retryTimer = null;
    pendingAbort = null;
  }

  // ---- token fallback --------------------------------------------------
  function readToken() {
    try {
      const raw = storage?.getItem(tokenKey);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }
  function writeToken() {
    try { storage?.setItem(tokenKey, JSON.stringify({ tabId, at: now() })); return true; } catch { return false; }
  }
  function ownsToken() {
    const t = readToken();
    return Boolean(t && t.tabId === tabId);
  }
  function dropToken() {
    if (ownsToken()) { try { storage?.removeItem(tokenKey); } catch { /* ignore */ } }
    tokenDone?.();
    tokenDone = null;
    heldDone = null;
  }
  function holdToken() {
    if (!tokenDone) heldDone = new Promise((resolve) => { tokenDone = () => resolve(undefined); });
  }
  function startHeartbeat() {
    stopHeartbeat();
    heartbeat = timers.setInterval(() => { if ((state === 'writer' || state === 'releasing') && ownsToken()) writeToken(); }, HEARTBEAT_MS);
  }
  function stopHeartbeat() {
    if (heartbeat != null) timers.clearInterval(heartbeat);
    heartbeat = null;
  }

  // ---- after taking the right ------------------------------------------
  /** @param {number} myAttempt */
  async function becomeWriter(myAttempt) {
    set('acquiring');
    try {
      await reloadFromServer();
    } catch {
      if (myAttempt !== attempt) return;
      if (mode === 'locks') { releaseHeld?.(); releaseHeld = null; }
      if (mode === 'token') dropToken();
      set('load-failed');
      return;
    }
    if (myAttempt !== attempt || stopped) return;
    set('writer');
    if (mode === 'token') startHeartbeat();
  }

  // ---- Web Locks -------------------------------------------------------
  /**
   * @param {boolean} wait
   * @param {number} [refusals] earlier refusals of this same check
   * @param {number} [myAttempt] one number for the whole check, repeats included
   */
  function requestLock(wait, refusals = 0, myAttempt = ++attempt) {
    const abort = wait && typeof AbortController === 'function' ? new AbortController() : null;
    let cancelled = false;
    if (wait) {
      pendingAbort = abort;
      pendingTimer = timers.setTimeout(() => {
        if (myAttempt !== attempt) return;
        cancelled = true;
        try { abort?.abort(); } catch { /* ignore */ }
        clearPending();
        set('stuck');
      }, TAKEOVER_TIMEOUT_MS);
    }
    const opts = wait ? { mode: 'exclusive', ...(abort ? { signal: abort.signal } : {}) } : { mode: 'exclusive', ifAvailable: true };
    let request;
    try {
      request = /** @type {{ request: Function }} */ (locks).request(name, opts, (/** @type {unknown} */ lock) => {
        if (!lock) {
          if (myAttempt !== attempt) return undefined;
          const pause = FIRST_CHECK_RETRY_MS[refusals];
          if (pause === undefined) { set('read-only'); return undefined; }
          retryTimer = timers.setTimeout(() => {
            retryTimer = null;
            if (myAttempt === attempt) requestLock(false, refusals + 1, myAttempt);
          }, pause);
          return undefined;
        }
        if (cancelled || myAttempt !== attempt || stopped) return undefined; // late grant: release at once
        clearPending();
        return new Promise((resolve) => {
          releaseHeld = () => resolve(undefined);
          void becomeWriter(myAttempt);
        });
      });
    } catch {
      // The browser refused the Web Lock outright (e.g. SecurityError): read-only with the notice.
      clearPending();
      if (myAttempt === attempt) stuckHere();
      return;
    }
    heldDone = Promise.resolve(request).catch(() => {});
    Promise.resolve(request).catch(() => {
      // Our own 5 s timeout already reported 'stuck'. Any other rejection is the
      // browser refusing the lock: never stay in 'pending', never write.
      if (cancelled || myAttempt !== attempt) return;
      clearPending();
      if (!releaseHeld) { stuckHere(); return; }
      // It was ours and the browser took it back, usually just after the page was shown again.
      if (page?.document?.visibilityState === 'hidden') {
        letGo();
        lostByBrowser = true;
        set('pending');
      } else takeBack();
    });
  }

  // ---- the page comes back ---------------------------------------------
  /** Whatever this attempt was doing (reading, handing over) no longer counts. */
  function letGo() {
    attempt += 1;
    clearPending();
    stopHeartbeat();
    releaseHeld?.();
    releaseHeld = null;
  }
  /** Lock the inputs at once, then ask for a free right; another tab that has it keeps it. */
  function takeBack() {
    if (askedSinceShown) { letGo(); stuckHere(); return; }
    askedSinceShown = true;
    lostByBrowser = false;
    if (mode === 'locks') markLeaving();
    letGo();
    set('pending');
    enter();
  }
  /** @param {{ persisted?: boolean }} event */
  function onPageShow(event) {
    if (stopped || !event?.persisted) return;
    askedSinceShown = false;
    // Held when the page went to sleep: do not write on a right the browser may already have cancelled.
    if (lostByBrowser || state === 'writer' || state === 'releasing' || state === 'acquiring') takeBack();
  }
  function onVisible() {
    if (stopped || page?.document?.visibilityState !== 'visible') return;
    askedSinceShown = false;
    if (lostByBrowser) takeBack();
  }

  // ---- leaving and entering in the same page ---------------------------
  function markLeaving() {
    const done = heldDone;
    if (!done || !(releaseHeld || tokenDone)) return;
    leavingLocks.set(name, done);
    void done.then(() => { if (leavingLocks.get(name) === done) leavingLocks.delete(name); });
  }
  /** The first check. Waits for this page's own lock on its way out, five seconds at most. */
  function enter() {
    const check = () => { if (mode === 'locks') requestLock(false); else tryToken(false); };
    const own = leavingLocks.get(name);
    if (!own) { check(); return; }
    waitedForOwn = true;
    const myAttempt = ++attempt;
    let settled = false;
    const go = () => {
      if (settled || stopped || myAttempt !== attempt) return;
      settled = true;
      clearPending();
      check();
    };
    pendingTimer = timers.setTimeout(go, TAKEOVER_TIMEOUT_MS);
    void own.then(go);
  }

  async function handOver() {
    if (state !== 'writer') return;
    const myAttempt = attempt;
    set('releasing');
    // Hand over only when the newest answers are secured: acked by the server,
    // or written to the local copy and read back (FR-035). Otherwise keep the
    // right, tell the asking tab, and report it here (owner HOLD on #2507).
    let secured = false;
    try {
      const result = await flush();
      secured = Boolean(result && /** @type {{ secured?: unknown }} */ (result).secured === true);
    } catch {
      secured = false;
    }
    if (stopped || myAttempt !== attempt) return;
    if (!secured) {
      set('writer');
      post({ type: 'handover-refused' });
      try { onHandoverRefused(); } catch { /* listener errors never break the guard */ }
      return;
    }
    set('read-only');
    stopHeartbeat();
    if (mode === 'locks') { releaseHeld?.(); releaseHeld = null; }
    if (mode === 'token') dropToken();
    post({ type: 'released' });
  }

  if (channel) {
    channel.onmessage = (event) => {
      const msg = event?.data;
      if (!msg || msg.key !== key || msg.from === tabId || stopped) return;
      if (msg.type === 'takeover') void handOver();
      if (msg.type === 'handover-refused' && asked && (state === 'pending' || state === 'stuck')) {
        // The writer could not secure its answers: stop waiting, stay read-only, say why.
        if (state === 'pending') {
          attempt += 1;
          try { pendingAbort?.abort(); } catch { /* ignore */ }
          clearPending();
        }
        tellUnsaved(true);
        set('stuck');
      }
    };
  }

  // ---- token mode acquire ---------------------------------------------
  /** @param {boolean} wait */
  function tryToken(wait) {
    const myAttempt = ++attempt;
    const free = () => {
      const t = readToken();
      return !t || t.tabId === tabId || now() - (Number(t.at) || 0) > HEARTBEAT_STALE_MS;
    };
    if (free()) {
      if (!writeToken() || !ownsToken()) { set('unsupported'); return; }
      holdToken();
      void becomeWriter(myAttempt);
      return;
    }
    if (!wait) { set('read-only'); return; }
    const started = now();
    const poll = () => {
      if (myAttempt !== attempt || stopped) return;
      if (free()) {
        clearPending();
        if (!writeToken()) { stuckHere(); return; }
        holdToken();
        void becomeWriter(myAttempt);
        return;
      }
      if (now() - started >= TAKEOVER_TIMEOUT_MS) { clearPending(); set('stuck'); return; }
      pendingTimer = timers.setTimeout(poll, 100);
    };
    pendingTimer = timers.setTimeout(poll, 100);
  }

  return {
    /** Current state. */
    get state() { return state; },
    get mode() { return mode; },
    /** The page's own lock was still going back: the last save may be newer than what the page has read. */
    get waitedForOwn() { return waitedForOwn; },
    /** Check the first time the room opens. */
    start() {
      if (mode === 'off') { set('unsupported'); return; }
      page?.addEventListener('pageshow', /** @type {any} */ (onPageShow));
      page?.document && /** @type {any} */ (page.document).addEventListener?.('visibilitychange', onVisible);
      enter();
    },
    /**
     * This page is leaving the room but still saving before `stop()`: the same
     * page entering again waits for the lock instead of reporting another tab.
     */
    leaving() { markLeaving(); },
    /** True only when this tab may save or submit. Token mode re-checks storage each time. */
    canWrite() {
      if (stopped) return false;
      if (state === 'unsupported') return true;
      // While releasing, the flush itself still saves under the held right;
      // the UI locks inputs in that state.
      if (state !== 'writer' && state !== 'releasing') return false;
      if (mode === 'token' && !ownsToken()) { stopHeartbeat(); set('read-only'); return false; }
      return true;
    },
    /** "Use this tab". */
    requestTakeover() {
      if (state !== 'read-only' && state !== 'stuck') return;
      clearPending();
      set('pending');
      asked = true;
      post({ type: 'takeover' });
      if (mode === 'locks') requestLock(true); else tryToken(true);
    },
    /** "Reload" from the stuck or load-failed notice: start over without asking the other tab. */
    reload() {
      if (state !== 'stuck' && state !== 'read-only' && state !== 'load-failed') return;
      clearPending();
      asked = false;
      set('pending');
      enter();
    },
    /** Leave the room: release everything. */
    stop() {
      markLeaving();
      page?.removeEventListener('pageshow', /** @type {any} */ (onPageShow));
      page?.document && /** @type {any} */ (page.document).removeEventListener?.('visibilitychange', onVisible);
      attempt += 1;
      try { pendingAbort?.abort(); } catch { /* ignore */ }
      clearPending();
      stopHeartbeat();
      releaseHeld?.();
      releaseHeld = null;
      if (mode === 'token') dropToken();
      stopped = true;
      try { channel?.close(); } catch { /* ignore */ }
    },
  };
}
