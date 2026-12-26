// @ts-check
// EXAMWRITE-0068 T002 (FR-004, FR-007, FR-008, FR-015): pure helpers for the
// Writing exam-room branch. No DOM, no network, no timers of their own beyond
// the ones the caller injects, so each rule is covered by `node --test`.

import { createSlowRetryTimer, isTransientSaveError } from './exam-slow-retry.mjs';
import { localCopyKey, UNTIMED_TTL_MS } from './exam-room/local-copy.mjs';
import { isUsableCopy } from './writing-draft-recovery.mjs';
import { clearLocalDraft, keepLocalDraft, readLocalDraft } from './writing-local-draft.mjs';
import { countWords } from './writing-word-count.mjs';

/** FR-004: the word minimum of the Task open in the editor (never the assignment type). @param {unknown} taskType */
export function wordTargetFor(taskType) {
  return taskType === 'task2' ? 250 : 150;
}

/** FR-015: `words_bucket` of the short-essay event. @param {number} words */
export function wordsBucket(words) {
  if (words < 100) return '0-99';
  if (words < 150) return '100-149';
  return '150-249';
}

/**
 * FR-004: counter text and whether it warns. A "warning" is words, not only a
 * colour (ui-states.md "Bộ đếm từ").
 * @param {{ words: number, target: number }} args
 */
export function wordCounterModel({ words, target }) {
  const warn = words < target;
  return { text: `${words} từ · cần ít nhất ${target}`, warn, label: warn ? 'Cảnh báo' : null };
}

/** FR-006: the room reads the status, never the Vietnamese message. @param {unknown} err */
export function isExpiredError(err) {
  return Number(/** @type {any} */ (err)?.status) === 410;
}

/** @param {unknown} err */
export function errorStatus(err) {
  const value = Number(/** @type {any} */ (err)?.status);
  return Number.isFinite(value) ? value : null;
}

/** "HH:MM" in the learner's clock, or null. @param {number | string | Date | null | undefined} at */
export function clockLabel(at) {
  if (at == null) return null;
  const d = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(d.getTime())) return null;
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * FR-007: at most one `PATCH /draft` in flight. A request that arrives while
 * one is running is queued (only one waiter is kept) and, when the running one
 * finishes, sends the newest text of the box. Today the ack compares only the
 * assignment id, so two overlapping saves could resolve out of order and leave
 * `baseText` older than what the server holds; one at a time rules that out.
 *
 * `ackedText` is the exact `draft_text` the server last acked (or the text read
 * when the assignment opened); it is the `baseText` of the local copy.
 *
 * @typedef {'idle' | 'saving' | 'retrying' | 'failed'} SavePhase
 * @typedef {{ phase: SavePhase, ackedText: string | null, ackedAt: number | null, attempts: number }} SaveQueueState
 * @param {{
 *   send: (text: string) => Promise<unknown>,
 *   getText: () => string,
 *   onChange?: (state: SaveQueueState) => void,
 *   onAck?: (text: string, at: number) => void,
 *   onFatal?: (err: unknown) => void,
 *   isFatal?: (err: unknown) => boolean,
 *   now?: () => number,
 *   setTimer?: (fn: () => void, ms: number) => unknown,
 *   clearTimer?: (id: unknown) => void,
 *   delays?: number[],
 *   initialAcked?: string | null,
 *   slowRetryMs?: number,
 *   canSlowRetry?: () => boolean,
 *   random?: () => number,
 * }} options `slowRetryMs`: after `delays` run out on a passing failure, keep trying at this beat (off by default).
 */
export function createSaveQueue(options) {
  const {
    send, getText, onChange = () => {}, onAck = () => {}, onFatal = () => {},
    isFatal = () => false, now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(/** @type {any} */ (id)),
    delays = [2000, 4000, 8000], slowRetryMs = 0, canSlowRetry = () => true, random = Math.random,
  } = options;
  /** @type {SaveQueueState} */
  let state = { phase: 'idle', ackedText: options.initialAcked ?? null, ackedAt: null, attempts: 0 };
  let inFlight = false;
  let waiting = false;
  let stopped = false;
  /** @type {unknown} */
  let retryTimer = null;
  // The last save failed for a passing reason, so sending the box again can help.
  let passing = false;
  /** @type {Array<() => void>} */
  let idleWaiters = [];

  const publish = (/** @type {Partial<SaveQueueState>} */ patch) => {
    state = { ...state, ...patch };
    onChange(state);
  };
  const settleIdle = () => {
    if (inFlight || waiting || retryTimer != null) return;
    const list = idleWaiters;
    idleWaiters = [];
    list.forEach((fn) => fn());
  };

  // Does not hold `whenIdle()` between beats. The phase stays `failed` while it
  // tries, so the save line does not flicker and "Thử lưu lại" still works.
  const slow = createSlowRetryTimer({
    intervalMs: slowRetryMs, canRun: canSlowRetry, setTimer, clearTimer, now, random,
    hasWork: () => state.phase === 'failed' && passing && !inFlight && getText() !== state.ackedText,
    run: () => run(true),
  });

  async function run(quiet = false) {
    if (stopped) return;
    inFlight = true;
    waiting = false;
    const text = getText();
    if (!quiet) publish({ phase: state.attempts > 0 ? 'retrying' : 'saving' });
    try {
      await send(text);
      const at = now();
      inFlight = false;
      publish({ phase: 'idle', ackedText: text, ackedAt: at, attempts: 0 });
      onAck(text, at);
      if (waiting) { void run(); return; }
    } catch (err) {
      inFlight = false;
      if (stopped) return;
      passing = isTransientSaveError(err);
      if (isFatal(err)) {
        waiting = false;
        publish({ phase: 'failed' });
        onFatal(err);
      } else if (state.attempts < delays.length) {
        const delay = delays[state.attempts];
        publish({ phase: 'retrying', attempts: state.attempts + 1 });
        retryTimer = setTimer(() => { retryTimer = null; void run(); }, delay);
      } else {
        waiting = false;
        publish({ phase: 'failed' });
        slow.arm();
      }
    }
    settleIdle();
  }

  return {
    get state() { return state; },
    /** The server text known right now (read when the assignment opens, or after a reload). */
    /** @param {string} text */
    setAcked(text) { state = { ...state, ackedText: text }; },
    /** True when the box holds text the server has not acked. */
    isDirty() { return getText() !== state.ackedText; },
    /** Ask for a save: runs now, or queues one behind the running request. */
    request() {
      if (stopped) return;
      if (inFlight) { waiting = true; return; }
      if (retryTimer != null) { clearTimer(retryTimer); retryTimer = null; }
      void run();
    },
    /** "Thử lưu lại": a fresh round of automatic retries. */
    retryNow() {
      if (retryTimer != null) { clearTimer(retryTimer); retryTimer = null; }
      publish({ attempts: 0 });
      this.request();
    },
    /** Resolves once nothing is running, queued or waiting to retry. */
    whenIdle() {
      if (!inFlight && !waiting && retryTimer == null) return Promise.resolve();
      return new Promise((resolve) => { idleWaiters.push(() => resolve(undefined)); });
    },
    /** The page is looked at again: a waiting slow try runs now. */
    retrySlowNow: slow.beatNow,
    stop() {
      stopped = true;
      slow.stop();
      if (retryTimer != null) { clearTimer(retryTimer); retryTimer = null; }
      const list = idleWaiters;
      idleWaiters = [];
      list.forEach((fn) => fn());
    },
  };
}

/**
 * FR-008: the Writing copy kept on this device. One record per account and
 * assignment under the shared exam-room key (so the frame's clean-up by key
 * covers it). It is written and read here, never through the multi-answer
 * helpers of local-copy.mjs, because it holds one text, not answers.
 * @typedef {{ ownerKey: string, assignmentId: string }} WritingCopyScope
 */

/** @param {WritingCopyScope} scope */
export function writingCopyKey({ ownerKey, assignmentId }) {
  return localCopyKey({ surface: 'writing', ownerKey, attemptKey: assignmentId });
}

/**
 * Writes the copy and reads it back. True only when the stored record holds
 * exactly `text` (the "kept" test of FR-008; a failed write or a different
 * text is "not kept").
 * @param {Storage | null | undefined} storage
 * @param {WritingCopyScope & { text: string, baseText: string | null, baseSavedAt?: string | null, now?: number }} input
 */
export function writeWritingCopy(storage, { ownerKey, assignmentId, text, baseText, baseSavedAt = null, now = Date.now() }) {
  if (!storage || !ownerKey || !assignmentId || typeof text !== 'string') return false;
  try {
    const record = {
      v: 1, surface: 'writing', ownerKey, attemptKey: assignmentId,
      text, wordCount: countWords(text),
      savedAt: now, expiresAt: now + UNTIMED_TTL_MS, baseText, baseSavedAt,
    };
    const key = writingCopyKey({ ownerKey, assignmentId });
    storage.setItem(key, JSON.stringify(record));
    const back = JSON.parse(storage.getItem(key) || 'null');
    return Boolean(back) && back.text === text;
  } catch {
    return false;
  }
}

/**
 * The stored record as it is, or null. Validity (owner, assignment, expiry)
 * is decided by `isUsableCopy` in writing-draft-recovery.mjs, the last guard.
 * @param {Storage | null | undefined} storage
 * @param {WritingCopyScope} scope
 */
export function readWritingCopy(storage, scope) {
  if (!storage || !scope.ownerKey || !scope.assignmentId) return null;
  try {
    const raw = storage.getItem(writingCopyKey(scope));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/** @param {Storage | null | undefined} storage @param {WritingCopyScope} scope */
export function removeWritingCopy(storage, scope) {
  if (!storage || !scope.ownerKey || !scope.assignmentId) return;
  try { storage.removeItem(writingCopyKey(scope)); } catch { /* storage denied: nothing to remove */ }
}

/**
 * The copy to recover from when an assignment opens, including the one the old
 * editor kept in this tab (writing-local-draft.mjs). The tab copy becomes the
 * room's own copy: typed on the server version read now → same base, so it is
 * used without asking; otherwise its base is unknown, so the learner chooses
 * (FR-009). When both exist the newer one is used and the other text stays in
 * the tab slot. The tab copy is cleared only after the new one was read back.
 * `peek` answers the same without moving or clearing either copy: the learner may
 * still be asked which text goes on (FR-009 step 1).
 * @param {{ storage: Storage | null | undefined, tabStorage: Storage | null | undefined, scope: WritingCopyScope, serverText: string, serverUpdatedAt: unknown, now?: number, peek?: boolean }} args
 */
export function recoverableWritingCopy({ storage, tabStorage, scope, serverText, serverUpdatedAt, now = Date.now(), peek = false }) {
  const { ownerKey, assignmentId } = scope;
  const own = readWritingCopy(storage, scope);
  const tab = readLocalDraft(tabStorage, ownerKey, assignmentId, now);
  if (!tab) return own;
  const ownUsable = isUsableCopy(own, { ownerKey, assignmentId, now });
  if (ownUsable && Number(own.savedAt) >= tab.savedAt) return own;
  if (!ownUsable && tab.text === serverText) {
    if (peek) return null;
    clearLocalDraft(tabStorage, ownerKey, assignmentId);
    return null;
  }
  const baseText = tab.base !== null && tab.base === serverUpdatedAt ? serverText : null;
  if (peek || !writeWritingCopy(storage, { ownerKey, assignmentId, text: tab.text, baseText, now: tab.savedAt })) {
    // Not kept in the new place: the tab copy stays and is still offered now.
    return { ownerKey, attemptKey: assignmentId, text: tab.text, baseText, savedAt: tab.savedAt, expiresAt: now + UNTIMED_TTL_MS };
  }
  if (ownUsable) keepLocalDraft(tabStorage, { accountId: ownerKey, assignmentId, text: own.text, base: null, now: Number(own.savedAt) });
  else clearLocalDraft(tabStorage, ownerKey, assignmentId);
  return readWritingCopy(storage, scope);
}

/**
 * FR-006: how a submit attempt ended, and what the learner sees next.
 * `confirmed` only on a matching ack or a reconciled request. Everything else
 * is `unconfirmed` until the third failed retry, then `unconfirmed_manual`.
 * @param {{ acknowledged: boolean, retries: number, maxRetries?: number }} args
 * @returns {'confirmed' | 'unconfirmed' | 'unconfirmed_manual'}
 */
export function submitOutcomeAfter({ acknowledged, retries, maxRetries = 3 }) {
  if (acknowledged) return 'confirmed';
  return retries >= maxRetries ? 'unconfirmed_manual' : 'unconfirmed';
}

/**
 * Where the learner goes after leaving the room in the new UI: back to the
 * class screens when the page was opened from there, else the Writing page.
 * @param {string} referrer
 * @param {string} origin
 */
export function writingRoomReturnHref(referrer, origin) {
  try {
    const from = new URL(referrer);
    if (from.origin === origin && /^\/course(\/|$)/.test(from.pathname)) return '/course/assigned';
  } catch { /* no referrer */ }
  return '/writing/dashboard';
}
