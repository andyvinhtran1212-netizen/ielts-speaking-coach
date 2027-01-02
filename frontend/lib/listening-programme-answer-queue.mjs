import { localCopyExpiry, readLocalCopy, removeAckedFromCopy, writeLocalCopy } from './exam-room/local-copy.mjs';

/**
 * EXAMLISTENP-0069 FR-015: the one place that names the exam-room surface of
 * Listening practice. EXAMROOM-0066 amendment 1 (b) adds `'listening-practice'`
 * to `EXAM_ROOM_SURFACES` (#2507, which this lands after). Flag, events and the
 * local-copy key all read it; if it ever has to fall back to `'listening'`,
 * only this line changes.
 */
export const LISTENING_PRACTICE_SURFACE = 'listening-practice';

/**
 * Keep writes for one question strictly ordered while allowing independent
 * questions to save in parallel. A rejected autosave does not poison the
 * queue: the final submit flush can still retry the latest visible value.
 *
 * @param {(qNum: number, value: string) => Promise<unknown>} write
 */
export function createProgrammeAnswerWriteQueue(write) {
  /** @type {Map<number, Promise<void>>} */
  const tails = new Map();
  /** @type {Map<number, string>} */
  const sending = new Map();

  function enqueue(qNum, value) {
    const previous = tails.get(qNum) || Promise.resolve();
    const operation = previous
      .catch(() => undefined)
      .then(() => write(qNum, value))
      .then(() => undefined);
    const tail = operation.catch(() => undefined);
    tails.set(qNum, tail);
    sending.set(qNum, value);
    void tail.finally(() => {
      if (tails.get(qNum) !== tail) return;
      tails.delete(qNum);
      sending.delete(qNum);
    });
    return operation;
  }

  async function flush(entries) {
    await Promise.all(entries.map(({ qNum, value }) => enqueue(qNum, value)));
    // Enqueues are blocked by the submit lock in the UI, but drain to empty as
    // a defensive contract for any caller that races a final write.
    while (tails.size) await Promise.all([...tails.values()]);
  }

  /** The newest value queued or on its way for a question; undefined once it settled. @param {number} qNum */
  function latest(qNum) { return sending.get(qNum); }

  return { enqueue, flush, latest };
}

/**
 * Submit only questions the learner actually touched. A present empty value
 * must still be sent so clearing an earlier answer stays cleared on the same
 * attempt; untouched questions need no redundant PATCH.
 *
 * @param {Array<{q_num: number}>} questions
 * @param {Record<number, string>} answers
 */
export function programmeAnswerFlushEntries(questions, answers) {
  return questions
    .filter(({ q_num }) => Object.prototype.hasOwnProperty.call(answers, q_num))
    .map(({ q_num }) => ({ qNum: q_num, value: answers[q_num] }));
}

/**
 * PROGRAMME-STALE-TAB-SUBMIT-1: of the answers on the page, only those the
 * server is not known to hold. An answer merely loaded on open is left alone,
 * so a tab opened earlier never writes it over a newer edit from another tab.
 *
 * `confirmed` holds, per question, the value the server last returned or
 * acknowledged; the caller removes a question right before each write, so one
 * in flight, refused or left without a reply counts as unconfirmed. A question
 * in `everFailed` always goes again: a write whose reply was lost may still
 * land on the server after a newer one.
 *
 * @param {Array<{q_num: number}>} questions
 * @param {Record<number, string>} answers
 * @param {ReadonlyMap<number, string>} confirmed
 * @param {ReadonlySet<number>} everFailed
 */
export function programmeUnconfirmedEntries(questions, answers, confirmed, everFailed) {
  return programmeAnswerFlushEntries(questions, answers)
    .filter(({ qNum, value }) => everFailed.has(qNum) || confirmed.get(qNum) !== value);
}

/**
 * Keep the latest visible answer in synchronous browser storage until the
 * server confirms that exact value. This is the page-exit safety net for the
 * programme runner: a debounce timer or an in-flight PATCH may be interrupted
 * by navigation, but the next load can still restore and retry the answer.
 *
 * `clearIfCurrent` deliberately compares values before deleting. An older
 * PATCH finishing after a newer edit must never erase the newer local draft.
 * Storage failures are fail-soft because private browsing or a full quota
 * must not make the exercise unusable.
 *
 * @param {{getItem(key: string): string | null, setItem(key: string, value: string): void, removeItem(key: string): void}} storage
 * @param {string} attemptId
 */
export function createProgrammeAnswerDraftStore(storage, attemptId) {
  const key = `listening-programme-draft:${attemptId}`;

  function load() {
    try {
      const raw = storage.getItem(key);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return Object.fromEntries(Object.entries(parsed)
        .filter(([qNum, value]) => Number(qNum) > 0 && typeof value === 'string')
        .map(([qNum, value]) => [Number(qNum), value]));
    } catch {
      return {};
    }
  }

  function write(values) {
    try {
      if (Object.keys(values).length) storage.setItem(key, JSON.stringify(values));
      else storage.removeItem(key);
    } catch {
      // Fail-soft: the network autosave remains available.
    }
  }

  function remember(qNum, value) {
    write({ ...load(), [qNum]: value });
  }

  function clearIfCurrent(qNum, value) {
    const values = load();
    if (values[qNum] !== value) return;
    delete values[qNum];
    write(values);
  }

  function clear() {
    try { storage.removeItem(key); } catch { /* fail-soft */ }
  }

  return { key, load, remember, clearIfCurrent, clear };
}

/**
 * Track every in-flight answer write instead of treating the newest write
 * anywhere in the form as authoritative. This keeps a failed write for one
 * question visible even when another question finishes successfully.
 */
export function createProgrammeSaveStatusTracker() {
  let nextToken = 0;
  /** @type {Map<number, number | 'flush'>} */
  const pending = new Map();
  /** @type {Set<number | 'flush'>} */
  const failures = new Set();

  /** @returns {'error' | 'saving' | 'saved'} */
  function status() {
    if (failures.size) return 'error';
    if (pending.size) return 'saving';
    return 'saved';
  }

  function begin(qNum) {
    const token = ++nextToken;
    failures.delete(qNum);
    pending.set(token, qNum);
    return { token, status: status() };
  }

  function beginFlush() {
    const token = ++nextToken;
    failures.clear();
    pending.set(token, 'flush');
    return { token, status: status() };
  }

  function succeed(token) {
    const key = pending.get(token);
    if (key === undefined) return status();
    pending.delete(token);
    failures.delete(key);
    return status();
  }

  function fail(token) {
    const key = pending.get(token);
    if (key === undefined) return status();
    pending.delete(token);
    failures.add(key);
    return status();
  }

  function finishFlush(token) {
    pending.delete(token);
    failures.clear();
    return status();
  }

  function reset() {
    pending.clear();
    failures.clear();
  }

  /**
   * A failed final flush does not say which answer was refused. Before a
   * re-save, blame the given questions one by one so each success clears its own.
   * @param {number[]} qNums
   */
  function splitFlushFailure(qNums) {
    if (failures.delete('flush')) for (const qNum of qNums) failures.add(qNum);
  }

  /** Failed questions with no newer write in flight. @returns {number[]} */
  function retryable() {
    const busy = new Set(pending.values());
    return busy.has('flush') ? [] : /** @type {number[]} */ ([...failures].filter((key) => key !== 'flush' && !busy.has(key)));
  }

  return { begin, beginFlush, succeed, fail, finishFlush, reset, status, splitFlushFailure, retryable };
}

/** PROGRAMME-FORM-ONLINE-RESAVE-1: waits between automatic re-saves; the length is the cap. */
export const PROGRAMME_RESAVE_DELAYS_MS = Object.freeze([2000, 5000, 15000, 30000, 60000]);

/**
 * A refusal the server will repeat (bad value, closed attempt, signed out) is
 * not worth an automatic re-save; a lost connection or a busy server is.
 * @param {unknown} error
 */
export function isTransientSaveError(error) {
  const status = Number(/** @type {{ status?: unknown } | null} */ (error)?.status) || 0;
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

/**
 * When to re-save failed answers without a click: at once when the network
 * comes back, otherwise after growing waits, and never more than
 * `delays.length` times until something succeeds, the network returns or the
 * learner presses the button. One timer at most, so repeated failures and a
 * flapping network cannot stack re-saves. Offline, it waits for the network
 * instead of spending tries.
 *
 * @param {{ delays: readonly number[], run: () => void, isOnline: () => boolean, onWaiting: (waiting: boolean) => void }} options
 */
export function createProgrammeResaveSchedule({ delays, run, isOnline, onWaiting }) {
  let used = 0;
  /** A failure that could work later is still open. */
  let owed = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;

  function cancelTimer() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  /** Nothing waits any more once a run starts; `failed` says so again if it books the next one. */
  function start() {
    onWaiting(false);
    run();
  }

  /** A save failed and could work later. */
  function failed() {
    owed = true;
    if (timer !== null) return;
    if (!isOnline() || used >= delays.length) { onWaiting(false); return; }
    timer = setTimeout(() => { timer = null; start(); }, delays[used]);
    used += 1;
    onWaiting(true);
  }

  /** Another answer got through while failures remain: the server answers again. */
  function progress() {
    if (!owed) return;
    used = 0;
    failed();
  }

  /** The network is back, or the learner pressed the button: start over, now. */
  function runNow() {
    cancelTimer();
    used = 0;
    start();
  }

  /** Nothing is left to re-save, or the page is going away. */
  function stop() {
    cancelTimer();
    used = 0;
    owed = false;
    onWaiting(false);
  }

  return { failed, progress, runNow, stop };
}

/** @param {unknown} value */
function answerText(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * EXAMLISTENP-0069 FR-009: compare the legacy draft (`{q_num: value}`, no
 * timestamps) with what the server holds now. Equal answers are dropped:
 * there is nothing to restore. A different answer is never sent on its own:
 * it goes to `ask`, and the learner picks between the two. A missing or null
 * server answer counts as empty.
 *
 * @param {Record<number | string, string>} legacy
 * @param {Record<number | string, string | null | undefined>} serverAnswers
 * @returns {{ drop: number[], ask: { qNum: number, local: string, saved: string }[] }}
 */
export function planLegacyDraftMigration(legacy, serverAnswers) {
  /** @type {number[]} */
  const drop = [];
  /** @type {{ qNum: number, local: string, saved: string }[]} */
  const ask = [];
  const entries = Object.entries(legacy || {})
    .map(([q, value]) => /** @type {[number, unknown]} */ ([Number(q), value]))
    .filter(([qNum, value]) => Number.isInteger(qNum) && qNum > 0 && typeof value === 'string')
    .sort(([a], [b]) => a - b);
  for (const [qNum, value] of entries) {
    const local = /** @type {string} */ (value);
    const saved = answerText(serverAnswers?.[qNum]);
    if (local === saved) drop.push(qNum);
    else ask.push({ qNum, local, saved });
  }
  return { drop, ask };
}

/**
 * EXAMLISTENP-0069 FR-009: move the legacy `listening-programme-draft:{id}`
 * into the account-bound local copy of EXAMROOM-0066 FR-035, once the server
 * has returned the attempt.
 *
 * - `ownedByCurrentUser` false: the legacy key is neither read nor changed.
 * - The answers to ask about go into the new key with no `baseValue` (an
 *   unknown base, EXAMROOM-0066 FR-035 amendment 1 (c)). The current server
 *   value is never recorded as their base, so `planLocalCopyReplay` lists
 *   them under `ask` and never re-sends them without the learner's choice.
 * - A question the new copy already holds with the same value is skipped. With
 *   another value neither side is known to be newer (after a room rollback the
 *   legacy draft is), so it goes to `conflict`: replay still handles the copy,
 *   the legacy key keeps only these answers, and the learner is asked. That
 *   holds even when the legacy answer equals the server's: the copy may be
 *   about to replace it, and the legacy one may be what the learner went back to.
 * - Otherwise the legacy key is removed only once the new key reads back with every
 *   answer to ask about, or when nothing differs. If the new write fails,
 *   the legacy key stays exactly as it was.
 *
 * @param {Storage | null | undefined} storage
 * @param {{ attemptId: string, ownerKey: string, ownedByCurrentUser: boolean, serverAnswers: Record<number | string, string | null | undefined>, surface?: string, now?: number }} input
 * @returns {{ ask: { qNum: number, local: string, saved: string }[], conflict: { qNum: number, local: string, saved: string }[], legacyCleared: boolean }}
 */
export function migrateLegacyProgrammeDraft(storage, {
  attemptId, ownerKey, ownedByCurrentUser, serverAnswers, surface = LISTENING_PRACTICE_SURFACE, now = Date.now(),
}) {
  if (!storage || !ownedByCurrentUser || !attemptId || !ownerKey) return { ask: [], conflict: [], legacyCleared: false };
  const legacy = createProgrammeAnswerDraftStore(storage, attemptId);
  const values = legacy.load();
  if (!Object.keys(values).length) return { ask: [], conflict: [], legacyCleared: false };
  const scope = { surface, ownerKey, attemptKey: attemptId };
  const existing = readLocalCopy(storage, { ...scope, now });
  const held = (/** @type {number} */ qNum) => existing?.answers[String(qNum)];
  const differing = planLegacyDraftMigration(values, serverAnswers).ask;
  const ask = differing.filter(({ qNum }) => !held(qNum));
  const conflict = Object.entries(values)
    .map(([q, local]) => ({ qNum: Number(q), local, saved: answerText(serverAnswers?.[q]) }))
    .filter(({ qNum, local }) => held(qNum) && held(qNum)?.value !== local)
    .sort((a, b) => a.qNum - b.qNum);
  if (ask.length) {
    const written = writeLocalCopy(storage, {
      ...scope,
      answers: Object.fromEntries(ask.map(({ qNum, local }) => [qNum, { value: local }])),
      expiresAt: existing?.expiresAt ?? localCopyExpiry({ now }),
      now,
    });
    if (!written) return { ask, conflict, legacyCleared: false };
  }
  if (!conflict.length) {
    legacy.clear();
    return { ask, conflict, legacyCleared: true };
  }
  const kept = new Set(conflict.map(({ qNum }) => qNum));
  for (const [qNum, value] of Object.entries(values)) if (!kept.has(Number(qNum))) legacy.clearIfCurrent(Number(qNum), value);
  return { ask, conflict, legacyCleared: false };
}

/**
 * A newer explicit edit of this question is safe on this device (or on the
 * server), so the legacy answer kept for it by a conflict is out of date: left
 * behind, it would be sent over the newer one once the room is switched off.
 * Only the `value` that was there at the time of the edit goes: an old page still
 * open in another tab may have written a newer one since.
 *
 * @param {Storage | null | undefined} storage
 * @param {string} attemptId
 * @param {number} qNum
 * @param {string | undefined} value
 */
export function retireLegacyAnswer(storage, attemptId, qNum, value) {
  if (!storage || value === undefined) return;
  createProgrammeAnswerDraftStore(storage, attemptId).clearIfCurrent(qNum, value);
}

/**
 * The learner's answer to one question of `ask`. "Keep saved" removes the
 * on-device value from both keys now (only if it is still the value asked
 * about). "Use this device" changes nothing here: the surface sends the
 * value on the normal save path, and the copy is cleared when the server
 * acks it, as for any other answer. Returns the value to send, or null.
 *
 * @param {Storage | null | undefined} storage
 * @param {{ attemptId: string, ownerKey: string, qNum: number, local: string, choice: 'use-local' | 'keep-saved', surface?: string, now?: number }} input
 * @returns {string | null}
 */
export function resolveLegacyDraftChoice(storage, {
  attemptId, ownerKey, qNum, local, choice, surface = LISTENING_PRACTICE_SURFACE, now = Date.now(),
}) {
  if (choice === 'use-local') return local;
  if (storage && attemptId) createProgrammeAnswerDraftStore(storage, attemptId).clearIfCurrent(qNum, local);
  removeAckedFromCopy(storage, { surface, ownerKey, attemptKey: attemptId, entries: [{ q: qNum, value: local }], now });
  return null;
}
