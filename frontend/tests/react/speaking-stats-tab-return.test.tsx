// Item 585 (D-693): the /speaking statistics must keep working when the learner
// comes back to the tab, and when Next hides the page and shows it again.
import { Activity, StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/navigation', () => ({ usePathname: () => '/speaking' }));

const charts = vi.hoisted(() => ({
  destroyCharts: vi.fn(), renderCharts: vi.fn(), observeThemeFlip: () => () => undefined,
}));
vi.mock('@/app/(authed-speaking)/speaking/speaking-charts', () => charts);
const getSessionHistory = vi.hoisted(() => vi.fn());
vi.mock('@/lib/session-api', () => ({ getSessionHistory }));

import { SpeakingShell } from '@/app/(authed-speaking)/speaking/page-shell';
import { SpeakingStats } from '@/app/(authed-speaking)/speaking/speaking-stats';
import { AuthProvider } from '@/lib/auth/auth-provider';

const session = (id: string) => ({ user: { id, email: null } });
const A = 'learner-a';
const B = 'learner-b';
const realLocation = window.location;

let signal: (event: string, next: unknown) => void;
let initCalls: number;
let grammar: () => Promise<unknown>;
let initImpl: () => Promise<unknown>;
const reload = vi.fn();
const scrollIntoView = vi.fn();

const historyPage = (params: URLSearchParams) => {
  const page = Number(params.get('page'));
  const topic = `${params.get('search') || 'all'} page ${page}`;
  return {
    sessions: [{ id: `s${page}`, status: 'completed', mode: 'practice', part: 1, topic, overall_band: 6, started_at: '2026-12-20T03:00:00Z' }],
    total: 60, total_pages: 3, page,
  };
};
const deferred = () => {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise((ok, no) => { resolve = ok; reject = no; });
  return { promise, resolve, reject };
};
const flush = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const byId = (id: string) => document.getElementById(id)!;
const isHidden = (id: string) => byId(id).classList.contains('hidden');
const table = () => byId('history-tbody').textContent;
const historyShown = (text: string) => waitFor(() => expect(table()).toContain(text));

function Page({ mode = 'visible' }: { mode?: 'visible' | 'hidden' }) {
  return <AuthProvider><Activity mode={mode}><SpeakingShell /><SpeakingStats /></Activity></AuthProvider>;
}

async function hideAndShow(view: ReturnType<typeof render>) {
  view.rerender(<Page mode="hidden" />);
  await flush();
  view.rerender(<Page />);
  await flush();
}

beforeEach(() => {
  sessionStorage.clear();
  initCalls = 0;
  grammar = async () => ({ saved_articles: [{ slug: 'articles', category: 'basics', title: 'Mạo từ' }] });
  initImpl = async () => ({ summary: { total_sessions: 14, avg_band_30d: 6.5 }, sessions: [{ id: 's1' }] });
  getSessionHistory.mockReset().mockImplementation(async (params) => historyPage(params));
  Object.defineProperty(window, 'location', {
    configurable: true, value: { ...realLocation, pathname: '/speaking', hash: '', reload, replace: vi.fn() },
  });
  Element.prototype.scrollIntoView = scrollIntoView;
  Object.assign(window, {
    api: {
      get: async (path: string) => {
        if (path === '/api/dashboard/init') { initCalls += 1; return initImpl(); }
        if (path === '/api/grammar/dashboard-data') return grammar();
        return {};
      },
    },
    getSupabase: () => ({
      auth: {
        getSession: async () => ({ data: { session: session(A) } }),
        onAuthStateChange: (listener: typeof signal) => {
          signal = listener;
          return { data: { subscription: { unsubscribe() {} } } };
        },
      },
    }),
  });
});

afterEach(() => {
  cleanup();
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
  delete (Element.prototype as any).scrollIntoView;
  delete (window as any).api;
  delete (window as any).getSupabase;
  sessionStorage.clear();
  vi.clearAllMocks();
});

async function clickNextOnce(expected: string) {
  getSessionHistory.mockClear();
  fireEvent.click(screen.getByText('Sau →'));
  await historyShown(expected);
  expect(getSessionHistory).toHaveBeenCalledTimes(1);
}

it('the same learner signalled again keeps the charts and the history buttons', async () => {
  render(<Page />);
  await historyShown('all page 1');
  await act(async () => { signal('SIGNED_IN', session(A)); });
  await act(async () => { signal('TOKEN_REFRESHED', session(A)); });
  await flush();

  expect(charts.destroyCharts).not.toHaveBeenCalled();
  expect(initCalls).toBe(1);
  await clickNextOnce('all page 2');
  getSessionHistory.mockClear();
  fireEvent.change(byId('hf-search'), { target: { value: 'music' } });
  fireEvent.click(byId('hf-apply'));
  await historyShown('music page 1');
  fireEvent.click(byId('hf-clear'));
  await historyShown('all page 1');
  expect(getSessionHistory).toHaveBeenCalledTimes(2);
  expect(reload).not.toHaveBeenCalled();
});

it('a signal while the page is loading does not leave the skeleton up', async () => {
  const slow = deferred();
  getSessionHistory.mockImplementationOnce(() => slow.promise);
  render(<Page />);
  await waitFor(() => expect(getSessionHistory).toHaveBeenCalledTimes(1));
  await act(async () => { signal('SIGNED_IN', session(A)); });
  slow.resolve(historyPage(new URLSearchParams('page=1')));
  await historyShown('all page 1');

  expect(isHidden('history-skeleton')).toBe(true);
  expect(initCalls).toBe(1);
  await clickNextOnce('all page 2');
});

it('shown again after being hidden: charts redrawn, grammar not doubled, filter and page kept', async () => {
  const view = render(<Page />);
  await historyShown('all page 1');
  fireEvent.change(byId('hf-search'), { target: { value: 'music' } });
  fireEvent.click(byId('hf-apply'));
  await historyShown('music page 1');
  await clickNextOnce('music page 2');
  charts.renderCharts.mockClear();
  getSessionHistory.mockClear();

  await hideAndShow(view);
  expect(charts.destroyCharts).toHaveBeenCalled();
  await waitFor(() => expect(charts.renderCharts).toHaveBeenCalled());
  expect((byId('hf-search') as HTMLInputElement).value).toBe('music');
  expect(getSessionHistory.mock.calls.map(([params]) => [params.get('search'), params.get('page')])).toEqual([['music', '2']]);
  expect(table()).toContain('music page 2');
  expect(byId('grammar-saved-list').children).toHaveLength(1);
  await clickNextOnce('music page 3');
});

it('the grammar section follows the newest answer when the page is shown again', async () => {
  const view = render(<Page />);
  await waitFor(() => expect(byId('grammar-saved-list').children).toHaveLength(1));
  expect(isHidden('grammar-weak-wrap')).toBe(true);

  grammar = async () => ({});
  await hideAndShow(view);
  expect([isHidden('grammar-content'), isHidden('grammar-empty')]).toEqual([true, false]);

  grammar = async () => { throw new Error('offline'); };
  await hideAndShow(view);
  expect(isHidden('grammar-dashboard-section')).toBe(true);

  grammar = async () => ({ weak_areas: [{ tag: 'articles', category: 'basics', occurrence_count: 2 }] });
  await hideAndShow(view);
  expect(['grammar-dashboard-section', 'grammar-content', 'grammar-weak-wrap'].map(isHidden)).toEqual([false, false, false]);
  expect(['grammar-empty', 'grammar-saved-wrap'].map(isHidden)).toEqual([true, true]);
  expect(byId('grammar-weak-list').children).toHaveLength(1);
  expect(byId('grammar-saved-list').children).toHaveLength(0);
});

it('hidden while the history was loading: one click still asks once', async () => {
  const old = deferred();
  getSessionHistory.mockImplementationOnce(() => old.promise);
  const view = render(<Page />);
  await waitFor(() => expect(getSessionHistory).toHaveBeenCalledTimes(1));
  await hideAndShow(view);
  await historyShown('all page 1');
  old.resolve(historyPage(new URLSearchParams('page=1')));
  await flush();
  await clickNextOnce('all page 2');
});

it('a load from before the page was hidden cannot fail over the newer one', async () => {
  const oldHistory = deferred();
  const oldGrammar = deferred();
  const freshGrammar = grammar;
  getSessionHistory.mockImplementationOnce(() => oldHistory.promise);
  grammar = () => oldGrammar.promise;
  const view = render(<Page />);
  await waitFor(() => expect(getSessionHistory).toHaveBeenCalledTimes(1));
  grammar = freshGrammar;
  await hideAndShow(view);
  await historyShown('all page 1');
  oldHistory.reject(new Error('late'));
  oldGrammar.reject(new Error('late'));
  await flush();

  expect(['history-error', 'history-table-wrap', 'grammar-dashboard-section'].map(isHidden)).toEqual([true, false, false]);
  await clickNextOnce('all page 2');
});

it('StrictMode does not attach the buttons twice', async () => {
  render(<StrictMode><Page /></StrictMode>);
  await historyShown('all page 1');
  await flush();
  await clickNextOnce('all page 2');
  expect(byId('grammar-saved-list').children).toHaveLength(1);
});

it('another learner signing in reloads the page once and loads nothing of theirs into it', async () => {
  render(<Page />);
  await historyShown('all page 1');
  getSessionHistory.mockClear();
  await act(async () => { signal('SIGNED_OUT', null); });
  await flush();
  expect(reload).not.toHaveBeenCalled();
  await act(async () => { signal('SIGNED_IN', session(B)); });
  await act(async () => { signal('TOKEN_REFRESHED', session(B)); });
  await flush();

  expect(reload).toHaveBeenCalledTimes(1);
  expect(initCalls).toBe(1);
  expect(getSessionHistory).not.toHaveBeenCalled();
});

it('the same learner signing in again after a sign-out gets a working page without a reload', async () => {
  render(<Page />);
  await historyShown('all page 1');
  await act(async () => { signal('SIGNED_OUT', null); });
  await act(async () => { signal('SIGNED_IN', session(A)); });
  await flush();
  expect(reload).not.toHaveBeenCalled();
  await clickNextOnce('all page 2');
});

it('scrolls to #history on the first load only', async () => {
  window.location.hash = '#history';
  const view = render(<Page />);
  await historyShown('all page 1');
  await flush();
  expect(scrollIntoView).toHaveBeenCalled();
  scrollIntoView.mockClear();
  await hideAndShow(view);
  await flush();
  expect(scrollIntoView).not.toHaveBeenCalled();
});
