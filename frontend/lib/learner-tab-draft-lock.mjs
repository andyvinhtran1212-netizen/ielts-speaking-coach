// LEARNER-DRAFT-TAB-LOCK-1 (item 519): one Web Lock held for a document's life.
export const DRAFT_LOCK_WAIT_MS = 500;

/**
 * Resolves to a release function, or null when the lock did not come in time,
 * the wait was aborted or the browser refused it. A lost request is cancelled
 * for good: a grant that arrives later is given back at once.
 */
export function acquireDraftLock(browser, name, { signal, timeoutMs = DRAFT_LOCK_WAIT_MS } = {}) {
  return new Promise((resolve) => {
    const wait = new AbortController();
    let settled = false;
    let timer = null;
    const settle = (release) => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', giveUp);
      resolve(release);
      return true;
    };
    const giveUp = () => { if (settle(null)) wait.abort(); };
    if (signal?.aborted) { giveUp(); return; }
    signal?.addEventListener('abort', giveUp);
    timer = setTimeout(giveUp, timeoutMs);
    try {
      Promise.resolve(browser.navigator.locks.request(name, { mode: 'exclusive', signal: wait.signal }, () => (
        new Promise((release) => { if (!settle(() => release())) release(); })
      ))).catch(giveUp);
    } catch { giveUp(); }
  });
}
