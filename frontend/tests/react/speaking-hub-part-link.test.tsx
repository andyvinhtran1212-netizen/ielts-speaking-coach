import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { SpeakingBehavior } from '@/app/(authed-speaking)/speaking/speaking-behavior';
import { SpeakingShell } from '@/app/(authed-speaking)/speaking/page-shell';
import { LEARNER_DRAFT_KEY } from '@/lib/learner-tab-drafts.mjs';

const support = vi.hoisted(() => ({ ok: true }));
vi.mock('@/lib/learner-tab-draft-support.mjs', () => ({
  isLearnerTabPersistenceSupported: () => support.ok,
}));

const auth = vi.hoisted(() => ({
  status: 'signed-in' as 'initial-loading' | 'signed-in' | 'signed-out',
  user: { id: 'A' } as { id: string } | null,
}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));

const runtime = vi.hoisted(() => ({ ready: vi.fn(async () => true) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: runtime.ready }));

const el = (id: string) => document.getElementById(id)!;
const input = (id: string) => el(id) as HTMLInputElement;
const click = (id: string) => fireEvent.click(el(id));
const edit = (id: string, value: string) => fireEvent.input(input(id), { target: { value } });
const mode = (name: string) => fireEvent.click(document.querySelector(`[data-mode="${name}"]`)!);
const mount = () => render(<><SpeakingShell /><SpeakingBehavior /></>);

let get: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;

beforeEach(() => {
  window.sessionStorage.clear();
  window.name = '';
  support.ok = true;
  auth.status = 'signed-in';
  auth.user = { id: 'A' };
  runtime.ready.mockReset().mockResolvedValue(true);
  get = vi.fn(async (path: string) => {
    if (path === '/auth/me') {
      return { id: auth.user?.id, email: 'a@example.com', permissions: ['all'] };
    }
    if (path.startsWith('/topics?')) {
      return [{ title: `Topic ${path}`, category: 'Public' }];
    }
    return [];
  });
  post = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post, postWith: post } });
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    value: () => ({ auth: { getSession: async () => ({ data: { session: { user: auth.user } } }) } }),
  });
  window.history.replaceState(null, '', '/speaking');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  window.name = '';
  window.history.replaceState(null, '', '/speaking');
});

const ready = () => waitFor(() => expect(get).toHaveBeenCalledWith('/auth/me'));

it('opens partbpart at Part 3 from ?view=all&tab=partbpart&part=3 and strips part while preserving history.state', async () => {
  const originalState = { hubOrigin: 'speaking', scrollY: 120 };
  window.history.replaceState(originalState, '', '/speaking?view=all&tab=partbpart&part=3');

  mount();
  await ready();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=3'));

  expect(el('tab-partbpart').classList.contains('active')).toBe(true);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(true);
  expect(el('pbp-card-1').classList.contains('selected')).toBe(false);
  expect(el('pbp-card-2').classList.contains('selected')).toBe(false);
  expect(window.location.pathname + window.location.search).toBe('/speaking?view=all&tab=partbpart');
  expect(window.history.state).toEqual(originalState);
});

it('falls back to Part 1 when ?view=all&tab=partbpart&part=7 is invalid', async () => {
  window.history.replaceState(null, '', '/speaking?view=all&tab=partbpart&part=7');

  mount();
  await ready();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=1'));

  expect(el('tab-partbpart').classList.contains('active')).toBe(true);
  expect(el('pbp-card-1').classList.contains('selected')).toBe(true);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(false);
});

it('prioritizes requestedPart=3 over a saved Part 1 partbpart draft without deleting the draft', async () => {
  // Seed a Part 1 partbpart draft first
  window.history.replaceState(null, '', '/speaking');
  let view = mount();
  await ready();
  mode('partbpart');
  edit('pbp-topic-custom', 'Part 1 draft custom');
  view.unmount();

  const savedSessionBefore = window.sessionStorage.getItem(LEARNER_DRAFT_KEY);
  expect(savedSessionBefore).toContain('Part 1 draft custom');

  // Reopen directly at ?view=all&tab=partbpart&part=3: URL wins over Part 1 draft
  window.history.replaceState(null, '', '/speaking?view=all&tab=partbpart&part=3');
  view = mount();
  await ready();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=3'));

  expect(el('tab-partbpart').classList.contains('active')).toBe(true);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(true);
  expect(input('pbp-topic-custom').value).toBe('');
  expect(el('speaking-draft-notice').textContent).toBe('');
  // Draft remains intact in storage
  expect(window.sessionStorage.getItem(LEARNER_DRAFT_KEY)).toContain('Part 1 draft custom');
  view.unmount();
});

it('restores a saved Part 3 draft when ?view=all&tab=partbpart&part=3 matches v.part', async () => {
  window.history.replaceState(null, '', '/speaking');
  let view = mount();
  await ready();
  mode('partbpart');
  click('pbp-card-3');
  edit('pbp-topic-custom', 'Part 3 draft custom');
  view.unmount();

  window.history.replaceState(null, '', '/speaking?view=all&tab=partbpart&part=3');
  mount();
  await ready();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=3'));

  expect(el('tab-partbpart').classList.contains('active')).toBe(true);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(true);
  await waitFor(() => expect(input('pbp-topic-custom').value).toBe('Part 3 draft custom'));
  expect(el('speaking-draft-notice').textContent).toBe('Đã khôi phục nháp trong tab này.');
  expect(el('speaking-draft-controls').hidden).toBe(false);
});

it('clears requestedPart on account switch so a new account does not inherit Part 3', async () => {
  let releaseRuntime!: (ok: boolean) => void;
  runtime.ready.mockReturnValue(new Promise<boolean>((resolve) => {
    releaseRuntime = resolve;
  }));

  window.history.replaceState(null, '', '/speaking?view=all&tab=partbpart&part=3');
  const view = mount();
  expect(el('tab-partbpart').classList.contains('active')).toBe(true);

  // Switch account from A to B while ?part=3 is still in URL (before runtimeApi/profile finishes)
  auth.user = { id: 'B' };
  view.rerender(<><SpeakingShell /><SpeakingBehavior /></>);
  expect(window.location.search).toBe('?view=all&tab=partbpart');
  await act(async () => {
    releaseRuntime(true);
  });
  await ready();

  expect(el('tab-dashboard').classList.contains('active')).toBe(true);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(false);
  expect(window.location.search).toBe('?view=all&tab=partbpart');
  expect(get).not.toHaveBeenCalledWith('/topics?part=3');
  view.unmount();

  // Simulated reload after account switch makes fresh /auth/me and does not re-open Part 3
  get.mockClear();
  const reloadView = mount();
  await ready();
  expect(get).toHaveBeenCalledWith('/auth/me');
  expect(el('tab-partbpart').classList.contains('active')).toBe(true);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(false);
  expect(el('pbp-card-1').classList.contains('selected')).toBe(true);
  expect(get).not.toHaveBeenCalledWith('/topics?part=3');
  reloadView.unmount();
});

it('ignores part=3 when requested tab is practice (?view=all&tab=practice&part=3)', async () => {
  window.history.replaceState(null, '', '/speaking?view=all&tab=practice&part=3');

  mount();
  await ready();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=1'));

  expect(el('tab-practice').classList.contains('active')).toBe(true);
  expect(el('prac-part-1').classList.contains('selected')).toBe(true);
  expect(el('prac-part-3').classList.contains('selected')).toBe(false);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(false);
  expect(get).not.toHaveBeenCalledWith('/topics?part=3');
});

it('strips ?part=3 when typing before /auth/me resolves (edited path) so reload restores typed draft once without re-applying ?part=3', async () => {
  let resolveAuthMe!: (value: unknown) => void;
  get.mockImplementation(async (path: string) => {
    if (path === '/auth/me') {
      return new Promise((resolve) => {
        resolveAuthMe = resolve;
      });
    }
    return [{ title: `Topic ${path}`, category: 'Public' }];
  });

  window.history.replaceState({ s: 1 }, '', '/speaking?view=all&tab=partbpart&part=3');
  const view = mount();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/auth/me'));

  edit('pbp-topic-custom', 'Typed before auth');
  await act(async () => {
    resolveAuthMe({ id: 'A', email: 'a@example.com', permissions: ['all'] });
  });

  expect(el('pbp-card-3').classList.contains('selected')).toBe(true);
  expect(window.location.search).toBe('?view=all&tab=partbpart');
  expect(window.history.state).toEqual({ s: 1 });
  view.unmount();

  // Fresh reload reads ?view=all&tab=partbpart (no ?part=3) and executes fresh /auth/me
  get.mockImplementation(async (path: string) => (path === '/auth/me' ? { id: 'A', permissions: ['all'] } : []));
  const reloadView = mount();
  await ready();
  expect(get).toHaveBeenCalledWith('/auth/me');
  expect(input('pbp-topic-custom').value).toBe('Typed before auth');
  expect(el('pbp-card-3').classList.contains('selected')).toBe(true);
  reloadView.unmount();
});

it('handles manual Part 2 click before runtimeApi is ready, strips ?part=3, and does not merge into Part 1 draft', async () => {
  // Seed a Part 1 draft first
  window.history.replaceState(null, '', '/speaking');
  let view = mount();
  await ready();
  mode('partbpart');
  edit('pbp-topic-custom', 'Part 1 saved');
  view.unmount();

  // Hold both runtimeApi readiness and /auth/me pending when reopening ?view=all&tab=partbpart&part=3
  let releaseRuntime!: (ok: boolean) => void;
  runtime.ready.mockReturnValue(new Promise<boolean>((resolve) => {
    releaseRuntime = resolve;
  }));

  const navState = { keep: 'manual' };
  window.history.replaceState(navState, '', '/speaking?view=all&tab=partbpart&part=3#tab-partbpart');
  view = mount();

  // Type while runtimeApi is pending -> saves Part 3 draft cleanly, never merging part: 1
  edit('pbp-topic-custom', 'Part 3 typed early');
  const storedAfterType = JSON.parse(window.sessionStorage.getItem(LEARNER_DRAFT_KEY) || '{}');
  const partbpartRecord = (storedAfterType.drafts || []).find(
    (row: { account: string; scope: string; value: Record<string, unknown> }) =>
      row.account === 'A' && row.scope === 'speaking:partbpart',
  );
  expect(partbpartRecord?.value).toMatchObject({ part: 3, customTopic: 'Part 3 typed early' });

  // Click Part 2 BEFORE runtimeApi is ready
  click('pbp-card-2');
  expect(el('pbp-card-2').classList.contains('selected')).toBe(true);
  expect(window.location.pathname + window.location.search + window.location.hash).toBe('/speaking?view=all&tab=partbpart#tab-partbpart');
  expect(window.history.state).toEqual(navState);

  await act(async () => {
    releaseRuntime(true);
  });
  await ready();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=2'));
  expect(el('pbp-card-2').classList.contains('selected')).toBe(true);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(false);
  view.unmount();

  // Simulated reload from stripped URL gets fresh /auth/me and stays at Part 2 (not Part 3)
  get.mockClear();
  const reloadView = mount();
  await ready();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=2'));
  expect(el('pbp-card-2').classList.contains('selected')).toBe(true);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(false);
  reloadView.unmount();
});

it('keeps Part 3 precedence across same-account BFCache pagehide/pageshow (even after edit) and clears on BFCache account change', async () => {
  window.history.replaceState(null, '', '/speaking');
  let view = mount();
  await ready();
  mode('partbpart');
  edit('pbp-topic-custom', 'Part 1 bfcache draft');
  view.unmount();

  window.history.replaceState(null, '', '/speaking?view=all&tab=partbpart&part=3');
  mount();
  await ready();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=3'));
  expect(window.location.search).toBe('?view=all&tab=partbpart');
  expect(el('pbp-card-3').classList.contains('selected')).toBe(true);

  get.mockClear();
  await act(async () => {
    window.dispatchEvent(new Event('pagehide'));
    const show = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(show, 'persisted', { value: true });
    window.dispatchEvent(show);
  });
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=3'));
  expect(el('pbp-card-3').classList.contains('selected')).toBe(true);
  expect(input('pbp-topic-custom').value).toBe('');

  // BFCache return after session changed to another account clears linked Part 3
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    value: () => ({ auth: { getSession: async () => ({ data: { session: { user: { id: 'B' } } } }) } }),
  });
  await act(async () => {
    window.dispatchEvent(new Event('pagehide'));
    const show = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(show, 'persisted', { value: true });
    window.dispatchEvent(show);
  });
  expect(el('pbp-card-3').classList.contains('selected')).toBe(false);
});

it('preserves Part 3 across AuthProvider pageshow initial-loading null race for same account and clears on account switch', async () => {
  // Seed a Part 1 partbpart draft for account A
  window.history.replaceState(null, '', '/speaking');
  let view = mount();
  await ready();
  mode('partbpart');
  edit('pbp-topic-custom', 'Part 1 stale draft');
  view.unmount();

  window.history.replaceState(null, '', '/speaking?view=all&tab=partbpart&part=3');
  view = mount();
  await ready();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=3'));
  expect(el('tab-partbpart').classList.contains('active')).toBe(true);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(true);
  expect(window.location.search).toBe('?view=all&tab=partbpart');

  // Simulate AuthProvider::onPageShow synchronously resetting user=null/initial-loading
  // while SpeakingBehavior::resume resolves getSession('A') BEFORE AuthProvider confirms.
  get.mockClear();
  let resolveSession!: (v: unknown) => void;
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    value: () => ({
      auth: {
        getSession: () =>
          new Promise((resolve) => {
            resolveSession = resolve;
          }),
      },
    }),
  });

  await act(async () => {
    window.dispatchEvent(new Event('pagehide'));
    auth.status = 'initial-loading';
    auth.user = null;
    view.rerender(<><SpeakingShell /><SpeakingBehavior /></>);
    const show = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(show, 'persisted', { value: true });
    window.dispatchEvent(show);
  });

  await act(async () => {
    resolveSession({ data: { session: { user: { id: 'A' } } } });
  });
  // Now AuthProvider finishes confirming same account A
  await act(async () => {
    auth.status = 'signed-in';
    auth.user = { id: 'A' };
    view.rerender(<><SpeakingShell /><SpeakingBehavior /></>);
  });

  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=3'));
  expect(el('tab-partbpart').classList.contains('active')).toBe(true);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(true);
  expect(input('pbp-topic-custom').value).toBe('');

  // Now repeat BFCache pageshow race where session + AuthProvider confirm account B
  get.mockClear();
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    value: () => ({
      auth: {
        getSession: async () => ({ data: { session: { user: { id: 'B' } } } }),
      },
    }),
  });
  await act(async () => {
    window.dispatchEvent(new Event('pagehide'));
    auth.status = 'initial-loading';
    auth.user = null;
    view.rerender(<><SpeakingShell /><SpeakingBehavior /></>);
    const show = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(show, 'persisted', { value: true });
    window.dispatchEvent(show);
  });
  await act(async () => {
    auth.status = 'signed-in';
    auth.user = { id: 'B' };
    view.rerender(<><SpeakingShell /><SpeakingBehavior /></>);
  });

  expect(el('pbp-card-3').classList.contains('selected')).toBe(false);
  expect(el('tab-dashboard').classList.contains('active')).toBe(true);
  expect(get).not.toHaveBeenCalledWith('/topics?part=3');
});

it('keeps early Part 2 click after pre-auth edit across BFCache pagehide/pageshow with pending AuthProvider revalidation', async () => {
  let releaseRuntime!: (ok: boolean) => void;
  runtime.ready.mockReturnValue(new Promise<boolean>((resolve) => {
    releaseRuntime = resolve;
  }));

  window.history.replaceState(null, '', '/speaking?view=all&tab=partbpart&part=3');
  const view = mount();
  edit('pbp-topic-custom', 'Pre-auth note');
  click('pbp-card-2');

  await act(async () => {
    releaseRuntime(true);
  });
  await ready();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=2'));
  expect(el('pbp-card-2').classList.contains('selected')).toBe(true);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(false);
  expect(window.location.search).toBe('?view=all&tab=partbpart');

  get.mockClear();
  await act(async () => {
    window.dispatchEvent(new Event('pagehide'));
    auth.status = 'initial-loading';
    auth.user = null;
    view.rerender(<><SpeakingShell /><SpeakingBehavior /></>);
    const show = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(show, 'persisted', { value: true });
    window.dispatchEvent(show);
  });
  await act(async () => {
    auth.status = 'signed-in';
    auth.user = { id: 'A' };
    view.rerender(<><SpeakingShell /><SpeakingBehavior /></>);
  });

  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=2'));
  expect(el('pbp-card-2').classList.contains('selected')).toBe(true);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(false);
  expect(input('pbp-topic-custom').value).toBe('Pre-auth note');
  expect(window.location.search).toBe('?view=all&tab=partbpart');
});
