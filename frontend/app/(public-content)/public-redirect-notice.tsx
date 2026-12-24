'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';

import { Button, Notice } from '@/components/ui';
import { redirectNoticeMessage, takeRedirectNotice } from '@/lib/redirect-notice-model.mjs';

import styles from './public-redirect-notice.module.css';

// Keep the notice across Strict Mode replays and LibraryFrame content remounts
// (sign-out, account switch, settled guest -> signed-in) after `?notice=` has
// already been stripped from window.location.
let pending: { path: string; text: string } | null = null;

export function PublicRedirectNotice() {
  return (
    <Suspense fallback={null}>
      <PublicRedirectNoticeLine />
    </Suspense>
  );
}

function PublicRedirectNoticeLine() {
  const pathname = usePathname();
  const search = useSearchParams()?.toString() ?? '';
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    const path = window.location.pathname;
    const taken = takeRedirectNotice(window.location.search);
    if (taken.key !== null) {
      try {
        window.history.replaceState(window.history.state, '', `${path}${taken.search}${window.location.hash}`);
      } catch { /* notice still renders even if replaceState fails */ }
      const text = redirectNoticeMessage(taken.key, path);
      pending = text ? { path, text } : null;
    }
    if (!pending || pending.path !== path) {
      pending = null;
      setMessage(null);
      return;
    }
    setMessage(pending.text);
  }, [pathname, search]);

  const close = () => {
    pending = null;
    setMessage(null);
  };

  if (!message) return null;
  return (
    <div style={{ marginBottom: 'var(--av2-space-5)' }}>
      <Notice
        className="av-redirect-notice"
        kind="info"
        action={<Button className={styles.close} type="button" variant="text" size="sm" onClick={close}>Đóng</Button>}
      >
        {message}
      </Notice>
    </div>
  );
}
