'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';

import {
  formatFullTestCreditNotice,
  FULL_TEST_CREDITS_REFRESH_EVENT,
  parseFullTestCredits,
  type FullTestCreditsState,
} from '@/lib/full-test-credits';

const NOTICE_ID = 'ft-credit-notice';
// The notice can mount before api.js has loaded; the runtime boundary sends
// this once `window.api` can be called.
const RUNTIME_READY_EVENT = 'aver:supabase-runtime-ready';

function syncStartButton(root: HTMLElement | null, blocked: boolean, describedBy: boolean) {
  const btn = root?.closest('.fulltest-start-panel')?.querySelector('#ft-start') as HTMLButtonElement | null;
  if (!btn) return;
  if (describedBy) {
    const tokens = new Set((btn.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean));
    tokens.add(NOTICE_ID);
    btn.setAttribute('aria-describedby', Array.from(tokens).join(' '));
  } else {
    const tokens = (btn.getAttribute('aria-describedby') || '')
      .split(/\s+/)
      .filter((t) => t && t !== NOTICE_ID);
    if (tokens.length) btn.setAttribute('aria-describedby', tokens.join(' '));
    else btn.removeAttribute('aria-describedby');
  }
  if (blocked) {
    btn.dataset.creditBlocked = 'true';
    btn.disabled = true;
  } else if (btn.dataset.creditBlocked === 'true') {
    delete btn.dataset.creditBlocked;
    if (!btn.closest('[data-fulltest-blocked="true"]')) {
      btn.disabled = false;
    }
  }
}

export function FullTestCreditNotice() {
  const [state, setState] = useState<FullTestCreditsState | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const seqRef = useRef(0);

  const load = useCallback(async () => {
    const api = typeof window !== 'undefined' ? (window as { api?: { get?: (path: string) => Promise<unknown> } }).api : undefined;
    if (!api || typeof api.get !== 'function') return;
    const seq = ++seqRef.current;
    try {
      const payload = await api.get('/sessions/full-test-credits');
      if (seq !== seqRef.current) return;
      setState(parseFullTestCredits(payload));
    } catch {
      if (seq !== seqRef.current) return;
      // Fail open on read error: hide notice and keep start button usable.
      setState(null);
    }
  }, []);

  useEffect(() => {
    void load();
    const onRefresh = () => void load();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load();
    };
    window.addEventListener(RUNTIME_READY_EVENT, onRefresh);
    window.addEventListener(FULL_TEST_CREDITS_REFRESH_EVENT, onRefresh);
    window.addEventListener('focus', onRefresh);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      seqRef.current += 1;
      window.removeEventListener(RUNTIME_READY_EVENT, onRefresh);
      window.removeEventListener(FULL_TEST_CREDITS_REFRESH_EVENT, onRefresh);
      window.removeEventListener('focus', onRefresh);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);

  const notice = state ? formatFullTestCreditNotice(state) : null;

  useEffect(() => {
    syncStartButton(rootRef.current, Boolean(notice && !notice.enough), Boolean(notice));
  }, [notice]);

  return (
    <div ref={rootRef}>
      {notice && (
        <div
          id={NOTICE_ID}
          role="status"
          className={`text-xs mb-3 leading-relaxed ${notice.enough ? 'text-secondary' : 'is-warning'}`}
          style={{
            padding: '10px 12px',
            borderRadius: '10px',
            border: `1px solid ${notice.enough ? 'var(--av-border-default)' : 'var(--av-warning)'}`,
            background: notice.enough ? 'var(--av-surface-sunken)' : 'var(--av-warning-soft)',
            color: notice.enough ? 'var(--av-text-secondary)' : 'var(--av-text-primary)',
          }}
        >
          <span>{notice.text}</span>
          {notice.sourceNote && <> <span>{notice.sourceNote}</span></>}
          {notice.linkHref && notice.linkLabel && (
            <>
              {' '}
              <Link
                href={notice.linkHref}
                style={{ color: 'var(--av-primary)', textDecoration: 'underline', fontWeight: 600 }}
              >
                {notice.linkLabel}
              </Link>
              <span>.</span>
            </>
          )}
          {notice.partHint && <> <span>{notice.partHint}</span></>}
        </div>
      )}
    </div>
  );
}
