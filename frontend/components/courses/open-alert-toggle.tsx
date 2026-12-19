'use client';

// ENROLL-0060 FR-060 / PUBLICSITE-0059 FR-022 (G05-T22) — "Báo cho tôi khi mở".
// Guest: an email field opens right under the row (no popup). Signed in: the
// button alone, then "Bỏ nhận" through the session. A guest never receives or
// stores an unsubscribe token; it only travels in the mail.
//
// State belongs to one viewer: everything resets when the account changes
// (sign-in, sign-out, A → B), and an answer that arrives for an earlier viewer
// or after unmount is dropped (abort signal, also safe under StrictMode).
// Signed in, "đã đăng ký" is only ever what GET /api/me/open-alerts said; when
// that read fails the UI says so and offers a retry instead of guessing.
//
// OPEN-ALERTS-ONE-READ-1: on /courses many cards share one viewer, so
// OpenAlertListProvider reads GET /api/me/open-alerts once per viewer for the
// whole catalog. The list lives in React state under the provider, never in a
// module-level promise or cache that could outlive the viewer. A toggle with
// no provider (the course page) keeps reading the list itself.

import {
  createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type FormEvent, type ReactNode,
} from 'react';

import { Button, Notice, TextField } from '@/components/ui';
import { useAuth } from '@/lib/auth/auth-provider';
import { deleteBrowserJsonAt, getBrowserJson, postBrowserJsonAtWith } from '@/lib/browser-api';
import { OPEN_ALERT_COPY, isOpenAlertsUnavailable, normalizeEmail, openAlertErrorMessage, openAlertPath, openAlertViewerKey } from '@/lib/open-alert-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

const CONTRACT = '/api/courses/{slug}/open-alerts' as const;

type View = 'idle' | 'form' | 'subscribed';
/** Signed in only: has the server list been read for this viewer? */
type ListState = 'loading' | 'ready' | 'error' | 'unavailable';
type Variant = 'card' | 'page';

function listStateFromError(error: unknown): ListState {
  return isOpenAlertsUnavailable(error) ? 'unavailable' : 'error';
}

async function transportReady(): Promise<void> {
  if (!await whenGlobalReady(() => !!window.api?.deleteWith, 'window.api')) {
    throw new Error('window.api unavailable');
  }
}

/** The catalog-wide list, as the provider last read it for `viewerKey`. */
type SharedList = {
  viewerKey: string;
  list: ListState;
  slugs: readonly string[];
  retryingFromUnavailable: boolean;
  /** Bumped on every change, so each toggle re-syncs exactly once per change. */
  version: number;
  /** Tick (from `stamp`) when the read behind this snapshot was sent. */
  startedAt: number;
};

type SharedListContext = SharedList & {
  /** A toggle is mounted: the list is worth reading. */
  register: () => void;
  /** One shared re-read, whichever card asked. */
  retry: () => void;
  /**
   * Next tick of one counter shared by reads and confirmed changes. A card
   * stamps the moment its subscribe/unsubscribe is confirmed, and ignores any
   * shared snapshot whose read was sent before that: it may predate the change.
   */
  stamp: () => number;
};

const OpenAlertListContext = createContext<SharedListContext | null>(null);

async function readSlugs(signal: AbortSignal): Promise<string[] | null> {
  await transportReady();
  if (signal.aborted) return null;
  const data = await getBrowserJson('/api/me/open-alerts', undefined, signal, { noRedirect: true });
  if (signal.aborted) return null;
  const slugs = Array.isArray(data?.slugs) ? data.slugs : null;
  if (!slugs) throw new Error('open-alerts list malformed');
  return slugs;
}

/**
 * Reads GET /api/me/open-alerts once per viewer for every OpenAlertToggle
 * below it, and only once a toggle is mounted (no "Sắp mở" card, no read).
 */
export function OpenAlertListProvider({
  viewerKey,
  signedIn,
  children,
}: {
  viewerKey: string;
  signedIn: boolean;
  children: ReactNode;
}) {
  const [wanted, setWanted] = useState(false);
  const [shared, setShared] = useState<SharedList>(() => ({
    viewerKey, list: signedIn ? 'loading' : 'ready', slugs: [], retryingFromUnavailable: false, version: 0, startedAt: 0,
  }));
  const requests = useRef<AbortController | null>(null);
  const ticks = useRef(0);
  const stamp = useCallback(() => { ticks.current += 1; return ticks.current; }, []);
  const listRef = useRef(shared.list);
  listRef.current = shared.list;

  const load = useCallback((key: string, signal: AbortSignal, keepUnavailable = false) => {
    const startedAt = stamp();
    const put = (next: Omit<SharedList, 'version' | 'viewerKey' | 'startedAt'>) => {
      setShared((prev) => ({ ...next, viewerKey: key, version: prev.version + 1, startedAt }));
    };
    put({ list: 'loading', slugs: [], retryingFromUnavailable: keepUnavailable });
    readSlugs(signal).then(
      (slugs) => { if (slugs && !signal.aborted) put({ list: 'ready', slugs, retryingFromUnavailable: false }); },
      (caught) => { if (!signal.aborted) put({ list: listStateFromError(caught), slugs: [], retryingFromUnavailable: false }); },
    );
  }, [stamp]);

  // Cancel the previous viewer's read before the browser can paint its state.
  useLayoutEffect(() => {
    const controller = new AbortController();
    requests.current = controller;
    if (signedIn && wanted) {
      load(viewerKey, controller.signal);
    } else {
      setShared((prev) => ({
        viewerKey, list: signedIn ? 'loading' : 'ready', slugs: [], retryingFromUnavailable: false,
        version: prev.version + 1, startedAt: prev.startedAt,
      }));
    }
    return () => { controller.abort(); };
  }, [viewerKey, signedIn, wanted, load]);

  const register = useCallback(() => { setWanted(true); }, []);
  const retry = useCallback(() => {
    const signal = requests.current?.signal;
    if (!signedIn || !signal || signal.aborted) return;
    load(viewerKey, signal, listRef.current === 'unavailable');
  }, [signedIn, viewerKey, load]);

  const value = useMemo(() => ({ ...shared, register, retry, stamp }), [shared, register, retry, stamp]);
  return <OpenAlertListContext.Provider value={value}>{children}</OpenAlertListContext.Provider>;
}

export function OpenAlertToggle({
  slug,
  variant,
  onAvailabilityChange,
}: {
  slug: string;
  variant: Variant;
  onAvailabilityChange?: (unavailable: boolean) => void;
}) {
  const { status, user } = useAuth();
  const signedIn = status === 'signed-in';
  const viewerKey = openAlertViewerKey(status, user?.id);
  const shared = useContext(OpenAlertListContext);
  const sharedRegister = shared?.register;
  const sharedRetry = shared?.retry;
  const sharedStamp = shared?.stamp;
  /** Tick of this card's last confirmed change for the current viewer (0: none). */
  const changedAt = useRef(0);

  const [view, setView] = useState<View>('idle');
  const [list, setList] = useState<ListState>('loading');
  const [retryingFromUnavailable, setRetryingFromUnavailable] = useState(false);
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [fieldError, setFieldError] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);
  const viewerRequests = useRef<AbortController | null>(null);
  const onAvailabilityRef = useRef(onAvailabilityChange);
  onAvailabilityRef.current = onAvailabilityChange;

  const readList = useCallback(async (signal: AbortSignal) => {
    const slugs = await readSlugs(signal);
    if (!slugs || signal.aborted) return;
    setView(slugs.includes(slug) ? 'subscribed' : 'idle');
    setRetryingFromUnavailable(false);
    setList('ready');
  }, [slug]);

  const loadList = useCallback((signal: AbortSignal, keepUnavailable = false) => {
    setRetryingFromUnavailable(keepUnavailable);
    setList('loading');
    readList(signal).catch((caught) => {
      if (!signal.aborted) {
        setRetryingFromUnavailable(false);
        setList(listStateFromError(caught));
      }
    });
  }, [readList]);

  // Reset and cancel the previous viewer before the browser can paint their state.
  useLayoutEffect(() => {
    const requests = new AbortController();
    viewerRequests.current = requests;
    setView('idle');
    setRetryingFromUnavailable(false);
    setEmail('');
    setBusy(false);
    setFieldError(undefined);
    setError(null);
    changedAt.current = 0;
    if (!signedIn) setList('ready');
    else if (sharedRegister) setList('loading'); // the shared list fills it in
    else loadList(requests.signal);
    return () => { requests.abort(); };
  }, [viewerKey, signedIn, loadList, sharedRegister]);

  useLayoutEffect(() => { sharedRegister?.(); }, [sharedRegister]);

  // Shared mode: take each new shared answer for this viewer. Changes this card
  // makes afterwards (subscribe, unsubscribe and their re-read) stay its own.
  const sharedVersion = shared?.version;
  const sharedState = useRef(shared);
  sharedState.current = shared;
  useLayoutEffect(() => {
    const current = sharedState.current;
    if (!current || !signedIn) return;
    if (current.viewerKey !== viewerKey) { setList('loading'); return; }
    // Sent before this card's confirmed change: it may not include it.
    if (current.startedAt < changedAt.current) return;
    setRetryingFromUnavailable(current.retryingFromUnavailable);
    setList(current.list);
    if (current.list === 'ready') setView(current.slugs.includes(slug) ? 'subscribed' : 'idle');
  }, [sharedVersion, viewerKey, signedIn, slug]);

  useEffect(() => {
    onAvailabilityRef.current?.(signedIn && (list === 'unavailable' || retryingFromUnavailable));
  }, [signedIn, list, retryingFromUnavailable]);

  useEffect(() => () => { onAvailabilityRef.current?.(false); }, []);

  function retryList() {
    if (sharedRetry) { sharedRetry(); return; }
    const signal = viewerRequests.current?.signal;
    if (signal && !signal.aborted) loadList(signal, list === 'unavailable');
  }

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    const signal = viewerRequests.current?.signal;
    if (!signal || signal.aborted) return;
    setBusy(true);
    setError(null);
    setFieldError(undefined);
    try {
      await transportReady();
      if (!signal.aborted) await action(signal);
    } catch (caught) {
      if (signal.aborted) return;
      const { message, field } = openAlertErrorMessage(caught);
      if (field) setFieldError(message); else setError(message);
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  // After a signed-in change, re-read the list; a failed re-read shows the
  // "chưa đọc được" state rather than an assumed one.
  async function rereadAfterChange(signal: AbortSignal) {
    try {
      await readList(signal);
    } catch (caught) {
      if (!signal.aborted) setList(listStateFromError(caught));
    }
  }

  function subscribeSignedIn() {
    void run(async (signal) => {
      await postBrowserJsonAtWith(CONTRACT, openAlertPath(slug), {}, { noRedirect: true, signal });
      if (signal.aborted) return;
      if (sharedStamp) changedAt.current = sharedStamp();
      await rereadAfterChange(signal);
    });
  }

  function unsubscribeSignedIn() {
    void run(async (signal) => {
      await deleteBrowserJsonAt(CONTRACT, openAlertPath(slug), {}, { noRedirect: true, signal });
      if (signal.aborted) return;
      if (sharedStamp) changedAt.current = sharedStamp();
      await rereadAfterChange(signal);
    });
  }

  function submitGuest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const clean = normalizeEmail(email);
    if (!clean) {
      setFieldError(OPEN_ALERT_COPY.emailInvalid);
      return;
    }
    void run(async (signal) => {
      await postBrowserJsonAtWith(CONTRACT, openAlertPath(slug), { email: clean }, { noRedirect: true, signal });
      if (!signal.aborted) setView('subscribed');
    });
  }

  const errorNotice = error ? <Notice kind="error" live="alert">{error}</Notice> : null;
  if (signedIn && list === 'loading') {
    return (
      <div data-open-alert="loading">
        <Button variant="secondary" disabled>{OPEN_ALERT_COPY.subscribe}</Button>
        <p>{OPEN_ALERT_COPY.note}</p>
      </div>
    );
  }

  if (signedIn && list === 'unavailable') {
    if (variant === 'card') return null;
    return (
      <div data-open-alert="unavailable">
        <p>{OPEN_ALERT_COPY.listFeatureUnavailable}</p>
        <Button variant="text" onClick={retryList}>{OPEN_ALERT_COPY.retry}</Button>
      </div>
    );
  }

  if (signedIn && list === 'error') {
    return (
      <div data-open-alert="list-error">
        <Notice
          kind="warning"
          live="alert"
          action={<Button variant="secondary" onClick={retryList}>{OPEN_ALERT_COPY.retry}</Button>}
        >
          {OPEN_ALERT_COPY.listUnavailable}
        </Notice>
        <p>{OPEN_ALERT_COPY.note}</p>
      </div>
    );
  }

  if (view === 'subscribed') {
    return (
      <div data-open-alert="subscribed">
        <p role="status">{OPEN_ALERT_COPY.subscribed}</p>
        {signedIn ? (
          <Button variant="text" onClick={unsubscribeSignedIn} disabled={busy}>{OPEN_ALERT_COPY.unsubscribe}</Button>
        ) : (
          <p>{OPEN_ALERT_COPY.guestMailNote}</p>
        )}
        {errorNotice}
      </div>
    );
  }

  if (view === 'form' && !signedIn) {
    return (
      <form data-open-alert="form" onSubmit={submitGuest} noValidate>
        <TextField
          label={OPEN_ALERT_COPY.emailLabel}
          type="email"
          autoComplete="email"
          value={email}
          onChange={(value) => { setEmail(value); setFieldError(undefined); }}
          error={fieldError}
          hint={OPEN_ALERT_COPY.note}
          maxLength={254}
        />
        <Button type="submit" variant="secondary" loading={busy} loadingLabel={OPEN_ALERT_COPY.sending}>
          {OPEN_ALERT_COPY.subscribe}
        </Button>
        {errorNotice}
      </form>
    );
  }

  return (
    <div data-open-alert="idle">
      <Button
        variant="secondary"
        loading={busy}
        loadingLabel={OPEN_ALERT_COPY.sending}
        disabled={status === 'initial-loading'}
        onClick={signedIn ? subscribeSignedIn : () => setView('form')}
      >
        {OPEN_ALERT_COPY.subscribe}
      </Button>
      <p>{OPEN_ALERT_COPY.note}</p>
      {errorNotice}
    </div>
  );
}
