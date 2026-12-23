// WRITING-DRAFT-SERIAL-1 (item 703): one draft save at a time per account and
// assignment. Two overlapping PATCHes can reach the server out of order, and
// the older text would then stand over the newer one.
//
// - While a save runs, only the newest text waits; it is sent once, after the
//   running save ends, whether that one succeeded or failed.
// - The queue belongs to the account and the assignment, not to one opening of
//   the editor: closing it still sends the last text, and opening the same
//   assignment again joins the same queue.
// - A submission holds the queue: what waits is dropped, and nothing is saved
//   until the submission is over.
//
// `save` never rejects. Its outcome is one of:
//   { status: 'saved', reply, more } / { status: 'failed', error, more }
//     (`more`: newer text is waiting, so this is not the last word)
//   { status: 'replaced' }  a newer text took this one's place
//   { status: 'dropped' }   submission, session change, or a save that `stops`

export function createDraftQueue() {
  const lanes = new Map();

  function laneOf(accountId, assignmentId) {
    const key = JSON.stringify([accountId, assignmentId]);
    let lane = lanes.get(key);
    if (!lane) {
      lane = { key, accountId, running: false, waiting: null, held: 0, dropped: false, idle: [] };
      lanes.set(key, lane);
    }
    return lane;
  }

  function dropWaiting(lane) {
    if (!lane.waiting) return;
    lane.waiting.resolve({ status: 'dropped' });
    lane.waiting = null;
    lane.dropped = true;
  }

  function settle(lane) {
    if (lane.running) return;
    lane.idle.splice(0).forEach((resolve) => resolve());
    if (!lane.held) lanes.delete(lane.key);
  }

  async function run(lane, job, previous = null) {
    lane.running = true;
    let outcome;
    try {
      outcome = { status: 'saved', reply: await job.send(job.text, previous) };
    } catch (error) {
      outcome = { status: 'failed', error };
      if (job.stops?.(error)) dropWaiting(lane);
    }
    lane.running = false;
    const next = lane.waiting;
    lane.waiting = null;
    job.resolve({ ...outcome, more: Boolean(next) });
    if (next && outcome.status === 'saved' && next.text === job.text) {
      next.resolve({ ...outcome, more: false }); // the server already has this text
    } else if (next) {
      void run(lane, next, outcome.reply ?? previous);
      return;
    }
    settle(lane);
  }

  return {
    /**
     * `send(text, previous)` starts at once when nothing runs. `previous`: the last
     * reply of this run of saves, null for the first.
     * `stops(error)`: this failure ends the queue too.
     */
    save({ accountId, assignmentId, text, send, stops }) {
      const lane = laneOf(accountId, assignmentId);
      return new Promise((resolve) => {
        const job = { text, send, stops, resolve };
        if (lane.held) {
          lane.dropped = true;
          resolve({ status: 'dropped' });
        } else if (lane.running) {
          lane.waiting?.resolve({ status: 'replaced' });
          lane.waiting = job;
        } else {
          void run(lane, job);
        }
      });
    },

    /** A submission starts. Returns its end, which tells whether a save was dropped meanwhile. */
    hold(accountId, assignmentId) {
      const lane = laneOf(accountId, assignmentId);
      lane.held += 1;
      lane.dropped = false;
      dropWaiting(lane);
      let over = false;
      return () => {
        if (over) return false;
        over = true;
        lane.held -= 1;
        settle(lane);
        return lane.dropped;
      };
    },

    /** The session changed: only `accountId` (null: nobody) keeps its waiting text. */
    keepOnly(accountId) {
      for (const lane of lanes.values()) if (lane.accountId !== accountId) dropWaiting(lane);
    },

    /** Resolves when nothing runs or waits for this assignment, or after `timeoutMs`. */
    idle(accountId, assignmentId, timeoutMs) {
      const lane = lanes.get(JSON.stringify([accountId, assignmentId]));
      if (!lane?.running) return Promise.resolve();
      return new Promise((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        lane.idle.push(() => { clearTimeout(timer); resolve(); });
      });
    },
  };
}

/** A draft save that never answers must not hold back every later one: it is given up on after this long. */
export const DRAFT_SAVE_TIMEOUT_MS = 30_000;

const DRAFT_CHANGED_TRIES = 4;

/**
 * Save `text` over the draft revision `base` (its `updated_at` exactly as the
 * server wrote it, null when there was no draft). The server refuses any other
 * revision, so a request given up on here cannot land over a later save.
 *
 * `draft_changed` alone is tried again, over the revision the server names: a
 * paste log also moves the revision, and a save from another tab gives way to
 * this one, as it did before. `patch(body)` sends one request.
 */
export async function saveDraftRevision({ text, base, patch }) {
  let revision = base ?? null;
  for (let tries = 1; ; tries += 1) {
    try {
      return await patch({ draft_text: text, base_updated_at: revision });
    } catch (error) {
      if (error?.code !== 'draft_changed' || tries >= DRAFT_CHANGED_TRIES) throw error;
      revision = error.detail?.updated_at ?? null;
    }
  }
}

/** One for the tab: it outlives the editor and the page that opened it. */
export const writingDraftQueue = createDraftQueue();
