// @ts-check
// EXAM-ROOM-SLOW-RESAVE-1 (item 1122): after the quick retries of a save are
// used up, the exam pages keep one slow, shared timer, so answers go up by
// themselves once the server is well again. While it is still down one learner
// costs it one request per beat, however many answers are waiting.

/** Beat between two slow tries, before the spread. */
export const SLOW_RETRY_MS = 15_000;
const SPREAD = 0.2;
const MIN_WAIT_MS = 1000;

/**
 * Lost connection, timeout, rate limit or a server fault: worth sending again
 * as is. Anything else is the server's answer about this save.
 * @param {any} error
 */
export function isTransientSaveError(error) {
  if (!error) return false;
  const status = Number(error.status);
  return error.status === undefined || error.status === null
    || [408, 425, 429].includes(status) || status >= 500;
}

/**
 * One timer. `run` is never started twice at a time, and a beat is counted from
 * the start of the last try: a request that hung until its deadline does not
 * add a full beat on top.
 * @param {{
 *   intervalMs?: number,
 *   hasWork: () => boolean,
 *   canRun?: () => boolean,
 *   run: () => Promise<unknown>,
 *   setTimer?: (fn: () => void, ms: number) => unknown,
 *   clearTimer?: (id: any) => void,
 *   now?: () => number,
 *   random?: () => number,
 * }} options `intervalMs` 0 (the default) turns the whole thing off.
 */
export function createSlowRetryTimer({
  intervalMs = 0, hasWork, canRun = () => true, run,
  setTimer = setTimeout, clearTimer = clearTimeout, now = () => Date.now(), random = Math.random,
}) {
  /** @type {unknown} */
  let handle = null;
  let running = false;
  let stopped = false;

  function cancel() {
    if (handle != null) clearTimer(handle);
    handle = null;
  }
  function arm(from = now()) {
    if (!intervalMs || stopped || running || handle != null || !hasWork()) return;
    const beat = intervalMs * (1 - SPREAD + 2 * SPREAD * random());
    handle = setTimer(() => { handle = null; void beatNow(); }, Math.max(MIN_WAIT_MS, beat - (now() - from)));
  }
  async function beatNow() {
    if (!intervalMs || stopped || running || !hasWork()) return;
    cancel();
    if (!canRun()) { arm(); return; }
    running = true;
    const from = now();
    try { await run(); } finally {
      running = false;
      arm(from);
    }
  }
  return {
    arm: () => arm(),
    cancel,
    /** The page is looked at again: do not wait for the beat. */
    beatNow: () => { void beatNow(); },
    stop() { stopped = true; cancel(); },
  };
}

/**
 * The questions whose save failed for a passing reason, sent again one probe
 * first and then in batches; the first passing failure ends the round.
 * @param {{
 *   slowRetryMs?: number,
 *   canSlowRetry?: () => boolean,
 *   batchSize?: number,
 *   isWaiting: (qNum: number) => boolean,
 *   send: (qNum: number, onError: (error: unknown) => void) => Promise<unknown>,
 *   setTimer?: (fn: () => void, ms: number) => unknown,
 *   clearTimer?: (id: any) => void,
 *   now?: () => number,
 *   random?: () => number,
 * }} options `isWaiting`: still failed, with nothing else about to send it.
 */
export function createSlowResend({ slowRetryMs = 0, canSlowRetry = () => true, batchSize = 1, isWaiting, send, ...clock }) {
  /** @type {Set<number>} */
  const questions = new Set();
  /** @type {number | null} */
  let last = null;
  const waiting = () => [...questions].filter(isWaiting).sort((a, b) => a - b);

  /** @returns {Promise<boolean>} true when the round may go on */
  async function sendOne(/** @type {number} */ qNum) {
    let passing = false;
    await send(qNum, (error) => { passing = isTransientSaveError(error); });
    return !passing;
  }
  async function round() {
    // Starts after the question that ended the last round, so one that always
    // fails cannot keep the others back.
    const all = waiting();
    const after = all.filter((qNum) => last !== null && qNum > last);
    const order = [...after, ...all.filter((qNum) => !after.includes(qNum))];
    for (let at = 0; at < order.length;) {
      if (at > 0 && !canSlowRetry()) return;
      const batch = order.slice(at, at + (at === 0 ? 1 : batchSize));
      at += batch.length;
      const due = batch.filter((qNum) => questions.has(qNum) && isWaiting(qNum));
      const results = await Promise.all(due.map(sendOne));
      const stop = results.indexOf(false);
      if (stop >= 0) { last = due[stop]; return; }
    }
    last = null;
  }
  const timer = createSlowRetryTimer({
    ...clock, intervalMs: slowRetryMs, canRun: canSlowRetry, hasWork: () => questions.size > 0, run: round,
  });

  return {
    /** The save of this question ended in `error`, with no quick retry left. */
    failed(/** @type {number} */ qNum, /** @type {unknown} */ error) {
      if (!isTransientSaveError(error)) { questions.delete(qNum); return; }
      questions.add(qNum);
      timer.arm();
    },
    /** Saved, typed again or dropped: no longer this timer's business. */
    forget(/** @type {number} */ qNum) { questions.delete(qNum); },
    beatNow: timer.beatNow,
    stop() { questions.clear(); timer.stop(); },
  };
}
