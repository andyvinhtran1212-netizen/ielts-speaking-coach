import { invalidateLearnerTabDraftOwner } from '@/lib/learner-tab-drafts.mjs';

import { createFakeLocks } from '../fixtures/fake-web-locks.mjs';

/** jsdom has no Web Locks, and its one window outlives a test: start each test as a new, empty tab. */
export function freshDraftDocument() {
  const locks = createFakeLocks();
  Object.defineProperty(window.navigator, 'locks', { configurable: true, value: locks });
  invalidateLearnerTabDraftOwner();
  window.sessionStorage.clear();
  window.name = '';
  return locks;
}

/** Another tab holds every lock until the returned function is called. */
export function holdDraftLocks() {
  const locks = window.navigator.locks as unknown as ReturnType<typeof createFakeLocks>;
  const request = locks.request;
  let open = () => {};
  const opened = new Promise<void>((resolve) => { open = resolve; });
  locks.request = (name, options, callback) => opened.then(() => request.call(locks, name, options, callback)) as Promise<unknown>;
  return open;
}
