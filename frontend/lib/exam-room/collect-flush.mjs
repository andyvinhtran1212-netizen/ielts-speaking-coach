/** The mock room gives the paper 8 seconds to answer: leave time for a second send. */
export const COLLECT_RESEND_MS = 4_000;

/**
 * Flush a save coordinator for the mock room, once more after 4 seconds when
 * answers are still open: one request the network swallowed otherwise holds the
 * whole hand-in until its own deadline. The first request is not cancelled; the
 * one the server answers first settles the question.
 *
 * `done` resolves to true only when no answer is left unsaved. `cancel` drops
 * the second send (the paper closed, or a newer flush took over).
 *
 * @param {{ flush: (options?: { keepalive?: boolean }) => Promise<boolean>,
 *   snapshot: () => Map<number, string>,
 *   subscribe: (listener: (snapshot: Map<number, string>) => void) => () => void }} coordinator
 * @param {{ resendMs?: number, setTimer?: (fn: () => void, ms: number) => any, clearTimer?: (id: any) => void }} [options]
 * @returns {{ done: Promise<boolean>, cancel: () => void }}
 */
export function collectFlush(coordinator, { resendMs = COLLECT_RESEND_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let unsubscribe = () => {};
  // A keepalive flush returns before its writes do, so "clean" is read from the
  // list of open answers, never from that return value.
  const clean = new Promise((resolve) => {
    unsubscribe = coordinator.subscribe((snapshot) => { if (snapshot.size === 0) resolve(true); });
  });
  const timer = setTimer(() => {
    if (coordinator.snapshot().size > 0) void coordinator.flush({ keepalive: true });
  }, resendMs);
  const cancel = () => clearTimer(timer);
  const done = Promise.race([coordinator.flush(), clean])
    .then((settled) => Boolean(settled) && coordinator.snapshot().size === 0)
    .finally(() => { cancel(); unsubscribe(); });
  return { done, cancel };
}
