import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { SpeakingBehavior } from '@/app/(authed-speaking)/speaking/speaking-behavior';
import { SpeakingShell } from '@/app/(authed-speaking)/speaking/page-shell';
import { AuthProvider } from '@/lib/auth/auth-provider';
import { LEARNER_DRAFT_KEY } from '@/lib/learner-tab-drafts.mjs';
import { freshDraftDocument } from '../helpers/fresh-draft-document';

const support = vi.hoisted(() => ({ ok: true }));
vi.mock('@/lib/learner-tab-draft-support.mjs', () => ({
  isLearnerTabPersistenceSupported: () => support.ok,
}));

const runtime = vi.hoisted(() => ({ ready: vi.fn(async () => true) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: runtime.ready }));

const el = (id: string) => document.getElementById(id)!;
const input = (id: string) => el(id) as HTMLInputElement;
const click = (id: string) => fireEvent.click(el(id));
const mode = (name: string) => fireEvent.click(document.querySelector(`[data-mode="${name}"]`)!);
const edit = (id: string, value: string) => fireEvent.input(input(id), { target: { value } });
const mount = () => render(<AuthProvider><SpeakingShell /><SpeakingBehavior /></AuthProvider>);

const sessionFor = (id: string | null) => (id ? { user: { id, email: `${id.toLowerCase()}@example.com` } } : null);

let get: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;
let getSession: ReturnType<typeof vi.fn>;
let notifyAuth: (event: string, session: unknown) => void;
let activeAccountId: string | null;

beforeEach(() => {
  freshDraftDocument();
  support.ok = true;
  activeAccountId = 'A';
  runtime.ready.mockReset().mockResolvedValue(true);
  get = vi.fn(async (path: string) => {
    if (path === '/auth/me') {
      return { id: activeAccountId, email: `${(activeAccountId || 'anon').toLowerCase()}@example.com`, permissions: ['all'] };
    }
    if (path.startsWith('/topics?')) {
      return [{ title: `Topic ${path}`, category: 'Public' }];
    }
    return [];
  });
  post = vi.fn();
  getSession = vi.fn(async () => ({ data: { session: sessionFor(activeAccountId) } }));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post, postWith: post } });
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    value: () => ({
      auth: {
        getSession,
        onAuthStateChange: (fn: (event: string, session: unknown) => void) => {
          notifyAuth = fn;
          return { data: { subscription: { unsubscribe: vi.fn() } } };
        },
      },
    }),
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
  window.history.replaceState(null, '', '/speaking');
  let view = mount();
  await ready();
  mode('partbpart');
  edit('pbp-topic-custom', 'Part 1 draft custom');
  view.unmount();

  const savedSessionBefore = window.sessionStorage.getItem(LEARNER_DRAFT_KEY);
  expect(savedSessionBefore).toContain('Part 1 draft custom');

  window.history.replaceState(null, '', '/speaking?view=all&tab=partbpart&part=3');
  view = mount();
  await ready();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=3'));

  expect(el('tab-partbpart').classList.contains('active')).toBe(true);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(true);
  expect(input('pbp-topic-custom').value).toBe('');
  expect(el('speaking-draft-notice').textContent).toBe('');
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
  let resolveInitialSession!: (value: unknown) => void;
  getSession.mockImplementationOnce(
    () => new Promise((resolve) => { resolveInitialSession = resolve; }),
  );
  let releaseRuntime!: (ok: boolean) => void;
  runtime.ready.mockReturnValue(new Promise<boolean>((resolve) => {
    releaseRuntime = resolve;
  }));

  window.history.replaceState(null, '', '/speaking?view=all&tab=partbpart&part=3');
  const view = mount();
  expect(el('tab-partbpart').classList.contains('active')).toBe(true);

  await waitFor(() => expect(resolveInitialSession).toBeTypeOf('function'));
  await act(async () => {
    resolveInitialSession({ data: { session: sessionFor('A') } });
  });
  await waitFor(() => expect(notifyAuth).toBeTypeOf('function'));

  // Switch account from A to B while ?part=3 is still in URL (before runtimeApi/profile finishes)
  activeAccountId = 'B';
  await act(async () => {
    notifyAuth('SIGNED_IN', sessionFor('B'));
  });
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

  get.mockClear();
  get.mockImplementation(async (path: string) => (path === '/auth/me' ? { id: 'A', permissions: ['all'] } : []));
  const reloadView = mount();
  await ready();
  await waitFor(() => expect(input('pbp-topic-custom').value).toBe('Typed before auth'));
  expect(get).toHaveBeenCalledWith('/auth/me');
  expect(el('pbp-card-3').classList.contains('selected')).toBe(true);
  reloadView.unmount();
});

it('(a) initial-loading defers /topics?part=3 until real AuthProvider confirms the signed-in account', async () => {
  let resolveInitialSession!: (value: unknown) => void;
  getSession.mockImplementationOnce(
    () => new Promise((resolve) => { resolveInitialSession = resolve; }),
  );

  window.history.replaceState(null, '', '/speaking?view=all&tab=partbpart&part=3');
  mount();

  // runtime.ready resolved immediately, yet AuthProvider is still in initial-loading:
  // panel shows Part 3 synchronously, but ZERO /topics?part=3 or /auth/me requests fire early.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(el('tab-partbpart').classList.contains('active')).toBe(true);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(true);
  expect(get).not.toHaveBeenCalledWith('/topics?part=3');
  expect(get).not.toHaveBeenCalledWith('/auth/me');

  await act(async () => {
    resolveInitialSession({ data: { session: sessionFor('A') } });
  });
  await ready();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=3'));
  expect(el('pbp-card-3').classList.contains('selected')).toBe(true);
  expect(window.location.search).toBe('?view=all&tab=partbpart');
});

it('(b) real AuthProvider BFCache pagehide/pageshow avoids competing getSession(), blocks /topics?part=3 until confirmed, and restores Part 3 for deferred and immediate resolution', async () => {
  // Seed a Part 1 draft for account A
  window.history.replaceState(null, '', '/speaking');
  let view = mount();
  await ready();
  mode('partbpart');
  edit('pbp-topic-custom', 'Part 1 stale draft');
  view.unmount();

  window.history.replaceState(null, '', '/speaking?view=all&tab=partbpart&part=3');
  mount();
  await ready();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=3'));
  expect(el('pbp-card-3').classList.contains('selected')).toBe(true);
  expect(window.location.search).toBe('?view=all&tab=partbpart');

  // Deferred BFCache revalidation: AuthProvider calls getSession ONCE, SpeakingBehavior makes ZERO competing calls.
  get.mockClear();
  getSession.mockClear();
  let resolvePageShowSession!: (value: unknown) => void;
  getSession.mockImplementationOnce(
    () => new Promise((resolve) => { resolvePageShowSession = resolve; }),
  );

  await act(async () => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
  });

  expect(getSession).toHaveBeenCalledTimes(1);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(false);
  expect(get).not.toHaveBeenCalledWith('/topics?part=3');

  await act(async () => {
    resolvePageShowSession({ data: { session: sessionFor('A') } });
  });
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=3'));
  expect(el('tab-partbpart').classList.contains('active')).toBe(true);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(true);
  expect(input('pbp-topic-custom').value).toBe('');

  // Immediate / batched Promise.resolve(sessionA) revalidation also triggers useLayoutEffect([account, status, user])
  get.mockClear();
  getSession.mockClear();
  getSession.mockResolvedValueOnce({ data: { session: sessionFor('A') } });
  await act(async () => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=3'));
  // 1 call from AuthProvider::onPageShow + 1 call from post-confirm loadProfile(readAuthMeShared);
  // 0 competing calls from SpeakingBehavior::resume.
  expect(getSession).toHaveBeenCalledTimes(2);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(true);
  expect(input('pbp-topic-custom').value).toBe('');
});

it('(c) real AuthProvider BFCache pagehide/pageshow switching to B clears ?part=3 and keeps reload clean without /topics?part=3', async () => {
  window.history.replaceState(null, '', '/speaking?view=all&tab=partbpart&part=3');
  const view = mount();
  await ready();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=3'));
  expect(el('pbp-card-3').classList.contains('selected')).toBe(true);

  get.mockClear();
  activeAccountId = 'B';
  getSession.mockResolvedValueOnce({ data: { session: sessionFor('B') } });

  await act(async () => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });

  await ready();
  expect(el('pbp-card-3').classList.contains('selected')).toBe(false);
  expect(el('tab-dashboard').classList.contains('active')).toBe(true);
  expect(window.location.search).toBe('?view=all&tab=partbpart');
  expect(get).not.toHaveBeenCalledWith('/topics?part=3');
  view.unmount();

  get.mockClear();
  const reloadView = mount();
  await ready();
  expect(el('tab-partbpart').classList.contains('active')).toBe(true);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(false);
  expect(el('pbp-card-1').classList.contains('selected')).toBe(true);
  expect(get).not.toHaveBeenCalledWith('/topics?part=3');
  reloadView.unmount();
});

it('(d) real AuthProvider BFCache pagehide/pageshow resolving to null or rejecting clears ?part=3 and drafts without /topics?part=3', async () => {
  for (const outcome of ['null', 'reject'] as const) {
    window.sessionStorage.clear();
    window.name = '';
    activeAccountId = 'A';
    window.history.replaceState(null, '', '/speaking?view=all&tab=partbpart&part=3');
    const view = mount();
    await ready();
    await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=3'));
    edit('pbp-topic-custom', 'Sensitive linked draft');
    expect(window.sessionStorage.getItem(LEARNER_DRAFT_KEY) || '').toContain('Sensitive linked draft');

    get.mockClear();
    if (outcome === 'null') {
      getSession.mockResolvedValueOnce({ data: { session: null } });
    } else {
      getSession.mockRejectedValueOnce(new Error('network down'));
    }

    await act(async () => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });

    await waitFor(() => expect(el('tab-dashboard').classList.contains('active')).toBe(true));
    expect(el('pbp-card-3').classList.contains('selected')).toBe(false);
    expect(input('pbp-topic-custom').value).toBe('');
    expect(window.sessionStorage.getItem(LEARNER_DRAFT_KEY) || '').not.toContain('Sensitive linked draft');
    expect(window.location.search).toBe('?view=all&tab=partbpart');
    expect(get).not.toHaveBeenCalledWith('/topics?part=3');
    view.unmount();
  }
});

it('(e) keeps early Part 2 click after pre-auth edit from initial-loading across real AuthProvider BFCache without reverting to Part 3', async () => {
  let resolveInitialSession!: (value: unknown) => void;
  getSession.mockImplementationOnce(
    () => new Promise((resolve) => { resolveInitialSession = resolve; }),
  );
  let releaseRuntime!: (ok: boolean) => void;
  runtime.ready.mockReturnValue(new Promise<boolean>((resolve) => {
    releaseRuntime = resolve;
  }));

  const navState = { keep: 'manual' };
  window.history.replaceState(navState, '', '/speaking?view=all&tab=partbpart&part=3#tab-partbpart');
  const view = mount();

  // While still in initial-loading and before runtimeApi is ready, edit + manually click Part 2
  edit('pbp-topic-custom', 'Pre-auth note');
  click('pbp-card-2');
  expect(el('pbp-card-2').classList.contains('selected')).toBe(true);
  expect(window.location.pathname + window.location.search + window.location.hash).toBe(
    '/speaking?view=all&tab=partbpart#tab-partbpart',
  );
  expect(window.history.state).toEqual(navState);
  expect(get).not.toHaveBeenCalledWith('/topics?part=3');

  await act(async () => {
    releaseRuntime(true);
  });
  expect(get).not.toHaveBeenCalledWith('/topics?part=3');
  expect(get).not.toHaveBeenCalledWith('/topics?part=2');

  await act(async () => {
    resolveInitialSession({ data: { session: sessionFor('A') } });
  });
  await ready();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=2'));
  expect(el('pbp-card-2').classList.contains('selected')).toBe(true);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(false);
  expect(input('pbp-topic-custom').value).toBe('Pre-auth note');

  // Now BFCache pagehide/pageshow with pending AuthProvider revalidation -> stays Part 2, never reverts to Part 3
  get.mockClear();
  let resolvePageShowSession!: (value: unknown) => void;
  getSession.mockImplementationOnce(
    () => new Promise((resolve) => { resolvePageShowSession = resolve; }),
  );

  await act(async () => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  expect(el('pbp-card-2').classList.contains('selected')).toBe(false);
  expect(get).not.toHaveBeenCalledWith('/topics?part=3');

  await act(async () => {
    resolvePageShowSession({ data: { session: sessionFor('A') } });
  });
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=2'));
  expect(el('pbp-card-2').classList.contains('selected')).toBe(true);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(false);
  expect(input('pbp-topic-custom').value).toBe('Pre-auth note');
  expect(get).not.toHaveBeenCalledWith('/topics?part=3');
  view.unmount();

  // Simulated reload stays on Part 2
  get.mockClear();
  const reloadView = mount();
  await ready();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=2'));
  expect(el('pbp-card-2').classList.contains('selected')).toBe(true);
  expect(el('pbp-card-3').classList.contains('selected')).toBe(false);
  reloadView.unmount();
});

it('(f) clicking #pbp-card-3 after runtime.ready while AuthProvider getSession() is pending defers /topics?part=3 until confirmed', async () => {
  let resolveInitialSession!: (value: unknown) => void;
  getSession.mockImplementationOnce(
    () => new Promise((resolve) => { resolveInitialSession = resolve; }),
  );

  window.history.replaceState(null, '', '/speaking?view=all&tab=partbpart');
  mount();

  // runtime.ready settles immediately while AuthProvider is still in initial-loading.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  click('pbp-card-3');
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  expect(el('pbp-card-3').classList.contains('selected')).toBe(true);
  expect(get).not.toHaveBeenCalledWith('/topics?part=3');
  expect(get).not.toHaveBeenCalledWith('/auth/me');

  await act(async () => {
    resolveInitialSession({ data: { session: sessionFor('A') } });
  });
  await ready();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=3'));
  expect(el('pbp-card-3').classList.contains('selected')).toBe(true);
});

it('(g) switching Part 1 -> Part 2 before auth confirms does not leak a seeded Part 1 custom topic into Part 2', async () => {
  // Seed a saved Part 1 custom-topic draft for account A.
  window.history.replaceState(null, '', '/speaking');
  const seedView = mount();
  await ready();
  mode('partbpart');
  edit('pbp-topic-custom', 'Part 1 secret topic');
  seedView.unmount();
  expect(window.sessionStorage.getItem(LEARNER_DRAFT_KEY) || '').toContain('Part 1 secret topic');

  // Reopen with ?tab=partbpart&part=3 while AuthProvider getSession() is pending.
  get.mockClear();
  let resolveInitialSession!: (value: unknown) => void;
  getSession.mockImplementationOnce(
    () => new Promise((resolve) => { resolveInitialSession = resolve; }),
  );
  window.history.replaceState(null, '', '/speaking?view=all&tab=partbpart&part=3');
  const view = mount();

  // Click Part 1 (pending.base.part = 1), then Part 2 (pending.patch.part = 2) before auth confirms.
  click('pbp-card-1');
  click('pbp-card-2');
  expect(el('pbp-card-2').classList.contains('selected')).toBe(true);

  await waitFor(() => expect(resolveInitialSession).toBeTypeOf('function'));
  await act(async () => {
    resolveInitialSession({ data: { session: sessionFor('A') } });
  });
  await ready();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/topics?part=2'));

  expect(el('pbp-card-2').classList.contains('selected')).toBe(true);
  expect(input('pbp-topic-custom').value).toBe('');
  expect(window.sessionStorage.getItem(LEARNER_DRAFT_KEY) || '').not.toContain('Part 1 secret topic');
  view.unmount();
});
