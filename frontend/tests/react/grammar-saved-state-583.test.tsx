// GRAMMAR-SAVED-STATE-1: "Lưu bài" shows what is stored, and "Đã lưu" lists every saved article.
// Real components, synthetic API.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('mode=learning') }));

import { SaveControl } from '@/app/(public-content)/grammar/[category]/[slug]/save-control';
import { GrammarLearningDashboard } from '@/app/(public-content)/grammar/grammar-home-mode';

const path = (slug: string) => `/api/grammar/articles/${slug}/save`;
const failure = (status: number) => Object.assign(new Error('synthetic'), { status });
/** A read answered by hand. */
function pending() {
  let settle!: { ok: (value: any) => void; fail: (error: any) => void };
  const promise = new Promise((ok, fail) => { settle = { ok, fail }; });
  return { promise, ...settle };
}

let signedIn: boolean;
let getWith: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;
let del: ReturnType<typeof vi.fn>;
beforeEach(() => {
  signedIn = true;
  getWith = vi.fn(async () => ({ saved: false }));
  post = vi.fn(async () => ({ ok: true }));
  del = vi.fn(async () => ({ ok: true }));
  Object.assign(window, {
    api: { getWith: (...args: any[]) => getWith(...args), post, delete: del },
    getSupabase: () => ({ auth: { getSession: async () => ({ data: { session: signedIn ? { access_token: 'synthetic' } : null } }) } }),
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); delete (window as any).api; delete (window as any).getSupabase; });
const button = () => screen.queryByRole('button') as HTMLButtonElement | null;
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });

describe('"Lưu bài" on an article', () => {
  it('a saved article opens as "Đã lưu"; one press removes it', async () => {
    getWith.mockResolvedValue({ saved: true });
    render(<SaveControl slug="articles" />);
    const saved = await screen.findByRole('button', { name: 'Đã lưu', pressed: true });
    expect(getWith).toHaveBeenCalledTimes(1);
    expect(getWith.mock.calls[0][0]).toBe(path('articles'));
    fireEvent.click(saved);
    await screen.findByRole('button', { name: 'Lưu bài', pressed: false });
    expect(del.mock.calls).toEqual([[path('articles')]]);
    expect(post).not.toHaveBeenCalled();
  });

  it('an article not saved opens as "Lưu bài"; one press saves it', async () => {
    render(<SaveControl slug="articles" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Lưu bài', pressed: false }));
    await screen.findByRole('button', { name: 'Đã lưu', pressed: true });
    expect(post).toHaveBeenCalledTimes(1);
    expect(del).not.toHaveBeenCalled();
  });

  it.each([500, 403])('the read answers %i: "Lưu bài" as before, and saving works', async (status) => {
    getWith.mockRejectedValue(failure(status));
    render(<SaveControl slug="articles" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Lưu bài' }));
    await screen.findByRole('button', { name: 'Đã lưu' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('401: the guest line, and api.js is told not to redirect', async () => {
    getWith.mockRejectedValue(failure(401));
    render(<SaveControl slug="articles" />);
    expect(await screen.findByRole('link', { name: 'Đăng nhập' })).toBeTruthy();
    expect(getWith.mock.calls[0][2]).toMatchObject({ noRedirect: true });
    expect(button()).toBeNull();
  });

  it('a guest makes no read', async () => {
    signedIn = false;
    render(<SaveControl slug="articles" />);
    await screen.findByRole('link', { name: 'Đăng nhập' });
    expect(getWith).not.toHaveBeenCalled();
  });

  it('no button before the answer; after 3 seconds "Lưu bài"; a late answer still counts', async () => {
    vi.useFakeTimers();
    const read = pending();
    getWith.mockReturnValue(read.promise);
    render(<SaveControl slug="articles" />);
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(2900); });
    expect(button()).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(button()?.textContent).toBe('Lưu bài');
    await act(async () => { read.ok({ saved: true }); });
    expect(button()?.textContent).toBe('Đã lưu');
  });

  it.each([
    ['an answer', (read: ReturnType<typeof pending>) => read.ok({ saved: false })],
    ['a 401', (read: ReturnType<typeof pending>) => read.fail(failure(401))],
  ])('%s that comes after the reader pressed is dropped', async (_name, answer) => {
    vi.useFakeTimers();
    const read = pending();
    getWith.mockReturnValue(read.promise);
    render(<SaveControl slug="articles" />);
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    await act(async () => { fireEvent.click(button()!); });
    expect(button()?.textContent).toBe('Đã lưu');
    await act(async () => { answer(read); });
    expect(button()?.textContent).toBe('Đã lưu');
  });

  it('another article: reads again and drops the answer of the first', async () => {
    const first = pending();
    getWith.mockImplementation((url: string) => (url === path('articles') ? first.promise : Promise.resolve({ saved: false })));
    const view = render(<SaveControl slug="articles" />);
    await waitFor(() => expect(getWith).toHaveBeenCalledTimes(1));
    view.rerender(<SaveControl slug="inversion" />);
    await screen.findByRole('button', { name: 'Lưu bài' });
    expect(getWith.mock.calls.map(([url]) => url)).toEqual([path('articles'), path('inversion')]);
    await act(async () => { first.ok({ saved: true }); });
    expect(button()?.textContent).toBe('Lưu bài');
  });
});

describe('"Đã lưu" on the Grammar home', () => {
  const rows = (count: number) => Array.from({ length: count }, (_, i) => ({ slug: `s${i + 1}`, title: `Bài ${i + 1}`, category: 'nouns' }));
  const open = async (saved: number, viewed = 0) => {
    getWith.mockImplementation(async (url: string) => (url.includes('dashboard-data') ? { saved_articles: rows(saved), recently_viewed: rows(viewed).map((row) => ({ ...row, title: `Xem ${row.title}` })) } : {}));
    render(<GrammarLearningDashboard />);
    await screen.findByRole('heading', { name: 'Đã lưu' });
  };
  const links = () => screen.queryAllByRole('link', { name: /^Bài/ }).length;

  it('seven saved: four, then all seven in place, then four again', async () => {
    await open(7);
    expect(links()).toBe(4);
    const more = screen.getByRole('button', { name: 'Xem cả 7 bài', expanded: false });
    fireEvent.click(more);
    expect(links()).toBe(7);
    fireEvent.click(screen.getByRole('button', { name: 'Thu gọn', expanded: true }));
    expect(links()).toBe(4);
  });

  it('four saved: nothing to open; "Vừa xem" stays at four', async () => {
    await open(4, 5);
    expect(links()).toBe(4);
    expect(screen.queryAllByRole('link', { name: /^Xem Bài/ })).toHaveLength(4);
    expect(screen.queryByRole('button', { name: /Xem cả/ })).toBeNull();
  });
});
