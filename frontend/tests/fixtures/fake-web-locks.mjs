// A small Web Locks manager for tests: exclusive locks, first come first served,
// with AbortSignal. Share one manager between fake windows to model two tabs.
export function createFakeLocks() {
  const held = new Map();
  const queues = new Map();
  const next = (name) => {
    if (held.has(name)) return;
    const entry = queues.get(name)?.shift();
    if (!entry) return;
    held.set(name, entry);
    entry.signal?.removeEventListener('abort', entry.abort);
    Promise.resolve().then(() => entry.callback({ name, mode: 'exclusive' })).then(entry.resolve, entry.reject)
      .finally(() => { held.delete(name); next(name); });
  };
  return {
    request(name, options, callback) {
      return new Promise((resolve, reject) => {
        const { signal } = options;
        const queue = queues.get(name) ?? queues.set(name, []).get(name);
        const entry = { callback, resolve, reject, signal };
        entry.abort = () => {
          const at = queue.indexOf(entry);
          if (at < 0) return;
          queue.splice(at, 1);
          reject(new DOMException('aborted', 'AbortError'));
        };
        if (signal?.aborted) { reject(new DOMException('aborted', 'AbortError')); return; }
        signal?.addEventListener('abort', entry.abort);
        queue.push(entry);
        next(name);
      });
    },
    heldNames: () => [...held.keys()],
    waiting: () => [...queues.values()].reduce((sum, queue) => sum + queue.length, 0),
  };
}
