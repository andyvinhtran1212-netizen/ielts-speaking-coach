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
import { QuickSearchButton } from '@/components/staff-quick-search';
import { StaffShell } from '@/components/ui/shell/staff-shell';
import { runtimeStaffEnvironment, type StaffEnvironment, type StaffRole } from '@/components/ui/shell/staff-nav';
import {
  ADMIN_SWITCH_TO,
  HIDDEN_IMPORT_COPY,
  INSTRUCTOR_ATTENTION_UPDATED_EVENT,
  adminCurrentHref,
  adminStaffNav,
  attentionCounts,
  hiddenImportBack,
  hiddenImportEvent,
  hiddenImportKey,
  hiddenImportPattern,
  initialsOf,
  instructorAttentionEndpoint,
  instructorCurrentHref,
  instructorStaffNav,
  instructorSwitchTo,
  isEmbedSearch,
  parseAsInstructorScope,
} from '@/lib/admin-frame-model.mjs';
import { getAuthorizationIdentity } from '@/lib/auth-api';
import { useAuth } from '@/lib/auth/auth-provider';
import { getBrowserJson, getBrowserJsonAt, postBrowserJsonAt } from '@/lib/browser-api';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import styles from './admin-frame.module.css';
import { ThresholdsProvider } from './thresholds-provider';

type Counts = Record<string, number | null>;

/** Sidebar numbers from GET /admin/attention or GET /instructor/attention. On failure: no numbers, logged. */
function useAttentionCounts(
  enabled: boolean,
  role: StaffRole,
  endpoint: string | null,
  accountId: string | null,
): { counts: Counts; forbidden: boolean } {
  const activeKey = enabled && endpoint ? `${accountId ?? ''}\0${role}\0${endpoint}` : '';
  const [state, setState] = useState<{ key: string; counts: Counts; forbidden: boolean } | null>(null);
  const counts = state && state.key === activeKey ? state.counts : {};
  const forbidden = state && state.key === activeKey ? state.forbidden : false;
  useEffect(() => {
    if (!activeKey || !enabled || !endpoint) {
      return undefined;
    }
    let live = true;
    let workspaceUpdated = false;
    const onUpdated = (event: Event) => {
      if (role !== 'instructor' || !live) return;
      const detail = (event as CustomEvent<{ endpoint?: string; body?: unknown; failed?: boolean; status?: number | null }>).detail;
      if (detail?.endpoint === endpoint) {
        workspaceUpdated = true;
        if (detail.failed) {
          setState({ key: activeKey, counts: {}, forbidden: detail.status === 403 });
        } else {
          setState({ key: activeKey, counts: attentionCounts(detail.body), forbidden: false });
        }
      }
    };
    window.addEventListener(INSTRUCTOR_ATTENTION_UPDATED_EVENT, onUpdated);
    (async () => {
      try {
        if (!await whenGlobalReady(() => !!window.api?.getWith, 'Admin API')) return;
        const body = role === 'instructor'
          ? await getBrowserJsonAt('/instructor/attention', endpoint)
          : await getBrowserJson('/admin/attention');
        if (live && !workspaceUpdated) {
          setState({ key: activeKey, counts: attentionCounts(body), forbidden: false });
        }
      } catch (caught) {
        if (!live) return;
        console.warn('[admin-frame] attention counts unavailable', caught);
        if (!workspaceUpdated) {
          setState({
            key: activeKey,
            counts: {},
            forbidden: role === 'instructor' && (caught as { status?: number })?.status === 403,
          });
        }
      }
    })();
    return () => {
      live = false;
      window.removeEventListener(INSTRUCTOR_ATTENTION_UPDATED_EVENT, onUpdated);
    };
  }, [activeKey, enabled, role, endpoint]);
  return { counts, forbidden };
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

export function AdminFrame({
  role = 'admin',
  children,
}: {
  role?: StaffRole;
  children: ReactNode;
}) {
  const pathname = usePathname() ?? '';
  const search = useSearchParams()?.toString() || (typeof window !== 'undefined' ? window.location.search : '');
  const { status, user } = useAuth();
  const accountId = user?.id ?? null;
  const embed = isEmbedSearch(search);
  const instructorScope = role === 'instructor' ? parseAsInstructorScope(search) : { ok: true, target: null, reason: null };
  const attentionEndpoint = role === 'instructor' ? instructorAttentionEndpoint(search) : '/admin/attention';
  const { counts, forbidden: attentionForbidden } = useAttentionCounts(!embed && status === 'signed-in', role, attentionEndpoint, accountId);
  const [environment, setEnvironment] = useState<StaffEnvironment>('production');
  const profileKey = role === 'instructor' && !embed && status === 'signed-in' ? `${accountId ?? ''}\0${role}` : '';
  const [profileState, setProfileState] = useState<{ key: string; role: string | null } | null>(null);
  const profileRole = profileState && profileState.key === profileKey ? profileState.role : null;
  // The frame can mount before /js/runtime-config.js has run (it is outside
  // SupabaseRuntimeBoundary): read now and again when the config is ready, so
  // a staging tab never keeps the production fallback label.
  useEffect(() => {
    const read = () => setEnvironment(runtimeStaffEnvironment());
    read();
    window.addEventListener('aver:runtime-config-ready', read);
    return () => window.removeEventListener('aver:runtime-config-ready', read);
  }, []);

  useEffect(() => {
    if (!profileKey) {
      return undefined;
    }
    let live = true;
    (async () => {
      try {
        if (!await whenGlobalReady(() => !!window.api?.get, 'Staff profile')) return;
        const profile = await getAuthorizationIdentity();
        if (live) setProfileState({ key: profileKey, role: typeof profile?.role === 'string' ? profile.role : null });
      } catch {
        if (live) setProfileState({ key: profileKey, role: null });
      }
    })();
    return () => { live = false; };
  }, [profileKey]);

  const nav = useMemo(
    () => (role === 'instructor' ? instructorStaffNav(counts, search) : adminStaffNav(counts)),
    [role, counts, search],
  );
  const current = role === 'instructor'
    ? instructorCurrentHref(pathname, search)
    : adminCurrentHref(pathname, search);
  const hidden = role === 'admin' ? hiddenImportPattern(pathname) : null;
  const content = hidden ? <HiddenImportBanner pattern={hidden}>{children}</HiddenImportBanner> : children;

  if (embed) return <>{children}</>;

  const email = user?.email ?? '';
  const switchTo = role === 'instructor' ? instructorSwitchTo(profileRole) : ADMIN_SWITCH_TO;
  return (
    <StaffShell
      role={role}
      scope="shell"
      nav={nav}
      current={current}
      environment={environment}
      user={{ name: email, email, initials: initialsOf(email) }}
      switchTo={switchTo}
      searchSlot={role === 'instructor' && instructorScope.ok && !attentionForbidden ? <QuickSearchButton /> : undefined}
    >
      <ThresholdsProvider enabled={status === 'signed-in'}>
        <div className={styles.content}>{content}</div>
      </ThresholdsProvider>
    </StaffShell>
  );
}
