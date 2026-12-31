// @ts-check
// LISTENING-TAB-GUARD-1 (D-282): single-writer tab guard for Listening test
// attempts when the shared exam-room shell is off (`!examRoom`).
//
// Uses the shared `createTabGuard` (`surface: 'listening'`, `attemptKey = attempt_id`),
// sharing the exact Web Lock `exam-room:listening:{attempt_id}` and BroadcastChannel
// `aver-exam-room` with `ExamRoomShell`. Every browser dependency is injectable so
// the controller and handover flush contract can run under `node --test`.

import { createTabGuard } from './exam-room/tab-guard.mjs';

/**
 * @typedef {'pending' | 'writer' | 'read-only' | 'releasing' | 'acquiring' | 'stuck' | 'load-failed' | 'unsupported'} ListeningTabState
 */

/**
 * Flush pending saves in `createListeningSaveCoordinator` (`listening-test-controller.mjs`)
 * during a tab handover. Outside the exam room there is no on-device `local-copy`, so
 * `secured` is true ONLY when `coordinator.flush()` resolves `true` and the coordinator
 * snapshot has `0` pending/retrying/failed entries (every answer acknowledged by the server).
 *
 * @param {{ flush?: (opts?: { keepalive?: boolean }) => Promise<boolean>, snapshot?: () => Map<number, string> } | null | undefined} coordinator
 * @returns {Promise<{ secured: boolean, unsaved: number }>}
 */
export async function flushListeningCoordinatorForHandover(coordinator) {
  if (!coordinator || typeof coordinator.flush !== 'function') {
    return { secured: true, unsaved: 0 };
  }
  try {
    const clean = await coordinator.flush();
    const unsaved = typeof coordinator.snapshot === 'function' ? coordinator.snapshot().size : 0;
    if (clean && unsaved === 0) {
      return { secured: true, unsaved: 0 };
    }
    return { secured: false, unsaved: Math.max(1, unsaved) };
  } catch {
    const unsaved = typeof coordinator.snapshot === 'function' ? coordinator.snapshot().size : 0;
    return { secured: false, unsaved: Math.max(1, unsaved) };
  }
}

/**
 * @param {{
 *   attemptKey: string,
 *   flush: () => Promise<{ secured: boolean, unsaved?: number }>,
 *   reloadFromServer: () => Promise<unknown>,
 *   onChange?: (snapshot: { state: ListeningTabState, refused: boolean }) => void,
 *   onFirstReadOnly?: () => void,
 *   onOtherTabUnsaved?: (unsaved: boolean) => void,
 *   locks?: { request: Function } | null,
 *   channelFactory?: ((name: string) => { postMessage(m: any): void, close(): void, onmessage: ((e: { data: any }) => void) | null }) | null,
 *   storage?: Storage | null,
 *   timers?: { setTimeout: Function, clearTimeout: Function, setInterval: Function, clearInterval: Function },
 *   now?: () => number,
 *   tabId?: string,
 * }} options
 */
export function createListeningTabGuardController(options) {
  const {
    attemptKey,
    flush,
    reloadFromServer,
    onChange = () => {},
    onFirstReadOnly = () => {},
    onOtherTabUnsaved = () => {},
    locks = null,
    channelFactory = null,
    storage = null,
    timers = globalThis,
    now = () => Date.now(),
    tabId,
  } = options;

  /** @type {ListeningTabState} */
  let currentState = attemptKey ? 'pending' : 'unsupported';
  let refused = false;
  let behind = false;
  let reportedReadOnly = false;

  const notify = () => {
    try { onChange({ state: currentState, refused }); } catch { /* listener errors never break guard */ }
  };

  /** @type {ReturnType<typeof createTabGuard>} */
  const guard = createTabGuard({
    surface: 'listening',
    attemptKey,
    flush,
    // The first tab that enters an attempt has just loaded canonical state from
    // `boot()` / `startFresh()`. Only a tab that waited as `read-only` or `stuck`
    // can be behind another tab's saves and must reload from the server before writing.
    reloadFromServer: () => {
      if (!behind) return Promise.resolve();
      return reloadFromServer();
    },
    onChange: (next) => {
      // `pending` after writing: the browser took the lock while the page was away, and another tab may have written since.
      if (next === 'read-only' || next === 'stuck' || next === 'load-failed'
        || (next === 'pending' && currentState !== 'pending') || guard.waitedForOwn) behind = true;
      // On initial entry (`!behind`), `becomeWriter` runs only after this tab already
      // holds the exclusive lock/token and `reloadFromServer` is a synchronous no-op.
      const resolved = next === 'acquiring' && !behind ? 'writer' : next;
      if (currentState === resolved) return;
      currentState = resolved;
      if (resolved !== 'writer') refused = false;
      if (resolved === 'read-only' && !reportedReadOnly) {
        reportedReadOnly = true;
        try { onFirstReadOnly(); } catch { /* ignore */ }
      }
      notify();
    },
    onHandoverRefused: () => {
      refused = true;
      notify();
    },
    // Not through `onChange`: its listener runs the "lost the right" step for `stuck`.
    onOtherTabUnsaved,
    locks,
    channelFactory,
    storage,
    timers,
    now,
    ...(tabId ? { tabId } : {}),
  });

  return {
    get state() { return currentState; },
    get mode() { return guard.mode; },
    get refused() { return refused; },
    start() {
      if (!attemptKey) {
        currentState = 'unsupported';
        notify();
        return;
      }
      guard.start();
      const afterStart = guard.state === 'acquiring' && !behind ? 'writer' : guard.state;
      if (currentState !== afterStart) {
        currentState = afterStart;
        notify();
      }
    },
    /** True when the learner may edit inputs or play audio on this tab. */
    canEdit() {
      return currentState === 'writer' || currentState === 'unsupported';
    },
    /**
     * True when `trackedSave` may send a `PATCH` to the server (includes `releasing`
     * so the handover flush itself can finish acknowledging pending answers, and
     * re-checks `localStorage` ownership in token fallback mode).
     */
    canPersist() {
      if (!attemptKey) return true;
      return guard.canWrite();
    },
    /** True only when this tab currently holds the active writer right and may submit. */
    canSubmit() {
      if (!attemptKey) return true;
      return (currentState === 'writer' || currentState === 'unsupported') && guard.canWrite();
    },
    requestTakeover() {
      guard.requestTakeover();
    },
    reload() {
      guard.reload();
    },
    /** The room is closing but still saving: the same page may enter again before `stop()`. */
    leaving() {
      guard.leaving();
    },
    stop() {
      guard.stop();
    },
  };
}
