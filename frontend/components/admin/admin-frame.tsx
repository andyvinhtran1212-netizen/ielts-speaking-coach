'use client';

// New admin frame (ADMINIA-0074 FR-001…FR-014; plan 5.1, 5.2; G09-T08).
// AuthedShell wraps every chrome="admin" route in it when the server env
// ADMIN_FRAME_V2=1 and adds `av-admin-frame-v2` to <body>; <aver-admin-chrome>
// then renders only its slot, so the 75 admin page.tsx stay as they are.
// Flag off → none of this renders and the old frame is unchanged.
//
// The frame is the G03 StaffShell. Only its chrome (top bar, sidebar, drawer)
// is in the v2 tree (`scope="shell"`); the page content stays in the legacy
// v1 cascade, because `.av2-root` element rules would beat the old pages'
// single-class rules.

import { usePathname, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';

import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';
import { StaffShell } from '@/components/ui/shell/staff-shell';
import { runtimeStaffEnvironment, type StaffEnvironment } from '@/components/ui/shell/staff-nav';
import {
  ADMIN_SWITCH_TO,
  HIDDEN_IMPORT_COPY,
  adminCurrentHref,
  adminStaffNav,
  attentionAtLeast,
  attentionCounts,
  hiddenImportBack,
  hiddenImportEvent,
  hiddenImportKey,
  hiddenImportPattern,
  initialsOf,
  isEmbedSearch,
} from '@/lib/admin-frame-model.mjs';
import { noteAttentionAccount, readAttention } from '@/lib/admin-attention-cache.mjs';
import { useAuth } from '@/lib/auth/auth-provider';
import { getBrowserJson, postBrowserJsonAt } from '@/lib/browser-api';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { av2FontClass } from '@/styles/av2/fonts';

import styles from './admin-frame.module.css';
import { ThresholdsProvider } from './thresholds-provider';

type Counts = Record<string, number | null>;
type AtLeastMap = Record<string, boolean>;

/**
 * Sidebar numbers from GET /admin/attention (plan 5.4). On failure: no numbers, logged.
 * Item 161: shares the request (and a 30 s answer) with the Việc cần làm page.
 */
function useAttentionCounts(enabled: boolean, userId: string | null): { counts: Counts; atLeast: AtLeastMap } {
  const [state, setState] = useState<{ counts: Counts; atLeast: AtLeastMap }>({ counts: {}, atLeast: {} });
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    (async () => {
      try {
        if (!await whenGlobalReady(() => !!window.api?.getWith, 'Admin API')) return;
        const body = await readAttention({
          load: (_signal, assertSessionOwner) => getBrowserJson('/admin/attention', undefined, undefined, { assertSessionOwner }),
          userId,
        });
        if (live) setState({ counts: attentionCounts(body), atLeast: attentionAtLeast(body) });
      } catch (caught) {
        console.warn('[admin-frame] attention counts unavailable', caught);
        if (live) setState({ counts: {}, atLeast: {} });
      }
    })();
    return () => { live = false; };
  }, [enabled, userId]);
  return state;
}

function readOpened(key: string) {
  try { return window.sessionStorage.getItem(key) === '1'; } catch { return false; }
}

/**
 * FR-013: on the four manual import pages the content is hidden behind a
 * strip until "Vẫn mở" (remembered for this tab, logged). The import APIs are
 * not blocked.
 */
export function HiddenImportBanner({ pattern, children }: { pattern: string; children: ReactNode }) {
  const key = hiddenImportKey(pattern);
  const [opened, setOpened] = useState(false);
  useEffect(() => { setOpened(readOpened(key)); }, [key]);

  const open = useCallback(() => {
    try { window.sessionStorage.setItem(key, '1'); } catch { /* lasts until reload */ }
    setOpened(true);
    try {
      void postBrowserJsonAt('/api/analytics/events', '/api/analytics/events', hiddenImportEvent(pattern)).catch(() => undefined);
    } catch { /* telemetry never blocks the page */ }
  }, [key, pattern]);

  return (
    <>
      <div className={styles.hiddenImport} role="status" data-hidden-import={pattern}>
        <p><strong>{HIDDEN_IMPORT_COPY.title}</strong> {HIDDEN_IMPORT_COPY.body}</p>
        {opened ? null : (
          <div className={styles.hiddenImportActions}>
            <a href={hiddenImportBack(pattern)}>{HIDDEN_IMPORT_COPY.back}</a>
            <button type="button" onClick={open}>{HIDDEN_IMPORT_COPY.open}</button>
          </div>
        )}
      </div>
      {opened ? children : null}
    </>
  );
}

export function AdminFrame({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? '';
  const search = useSearchParams()?.toString() ?? '';
  const { status, user } = useAuth();
  const embed = isEmbedSearch(search);
  const accountId = status === 'signed-in' ? user?.id ?? null : null;
  // Item 161: a session change drops the shared /admin/attention answer and any read still waiting.
  useEffect(() => { noteAttentionAccount(accountId); }, [accountId]);
  const { counts, atLeast } = useAttentionCounts(!embed && status === 'signed-in', accountId);
  const [environment, setEnvironment] = useState<StaffEnvironment>('production');
  // The frame can mount before /js/runtime-config.js has run (it is outside
  // SupabaseRuntimeBoundary): read now and again when the config is ready, so
  // a staging tab never keeps the production fallback label.
  useEffect(() => {
    const read = () => setEnvironment(runtimeStaffEnvironment());
    read();
    window.addEventListener('aver:runtime-config-ready', read);
    return () => window.removeEventListener('aver:runtime-config-ready', read);
  }, []);

  const nav = useMemo(() => adminStaffNav(counts, undefined, atLeast), [counts, atLeast]);
  const current = adminCurrentHref(pathname, search);
  const hidden = hiddenImportPattern(pathname);
  const content = hidden ? <HiddenImportBanner pattern={hidden}>{children}</HiddenImportBanner> : children;

  if (embed) return <>{children}</>;

  const email = user?.email ?? '';
  return (
    // Only the font variables: the pages inside must stay out of `.av2-root`.
    <div className={`${styles.fonts} ${av2FontClass}`}>
      <StaffShell
        role="admin"
        scope="shell"
        nav={nav}
        current={current}
        environment={environment}
        user={{ name: email, email, initials: initialsOf(email) }}
        switchTo={ADMIN_SWITCH_TO}
      >
        <ThresholdsProvider enabled={status === 'signed-in'}>
          <div className={styles.content}>{content}</div>
        </ThresholdsProvider>
      </StaffShell>
    </div>
  );
}
