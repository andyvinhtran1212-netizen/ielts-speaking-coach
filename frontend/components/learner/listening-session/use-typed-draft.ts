import { useCallback, useEffect, useRef } from 'react';

function read(key: string): string {
  try { return sessionStorage.getItem(key) || ''; } catch { return ''; }
}
function write(key: string, value: string): void {
  try {
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
  } catch { /* the text on screen is still there */ }
}

/**
 * Keeps an answer that is typed but not graded yet, so a reload of this tab
 * does not lose it. `key` names the account, the attempt and the question; null
 * while they are unknown. A graded answer lives on the server, so its draft is
 * dropped. Returns the writer to call when the learner types.
 */
export function useTypedDraft({ key, done, value, restore }: {
  key: string | null;
  done: boolean;
  value: string;
  restore: (value: string) => void;
}): (value: string) => void {
  const seen = useRef<{ key: string | null; done: boolean } | null>(null);
  const latest = useRef({ value, restore });
  latest.current = { value, restore };
  useEffect(() => {
    const before = seen.current;
    seen.current = { key, done };
    if (!key) return;
    if (done) {
      if (before?.key === key && !before.done) write(key, '');
      return;
    }
    const saved = read(key);
    if (saved && saved !== latest.current.value) latest.current.restore(saved);
  }, [key, done]);
  return useCallback((typed: string) => { if (key) write(key, typed); }, [key]);
}
