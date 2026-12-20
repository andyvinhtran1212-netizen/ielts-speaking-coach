// LISTENING-LIST-RETRY-1 (D-331, backlog 302): the Listening Full test and Mini
// test lists offer "Thử lại" when loading fails, reload once per click, and
// use status copy that matches the page title.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningMiniTestBehavior } from '@/app/(authed-listening)/listening/mini-test/listening-mini-test-behavior';
import { ListeningTestsBehavior } from '@/app/(authed-listening)/listening/tests/listening-tests-behavior';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-302' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

beforeEach(() => {
  Object.assign(window, { api: { getWith: vi.fn(), postWith: vi.fn(), patchWith: vi.fn() } });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

describe.each([
  {
    page: 'Full test',
    Component: ListeningTestsBehavior,
    item: { id: 'full-1', test_id: 'FT-1', title: 'Cambridge 18 Test 1', max_score: 40 },
    loading: 'Đang tải danh sách Full test…',
    error: 'Không tải được danh sách Full test. Vui lòng thử lại.',
  },
  {
    page: 'Mini test',
    Component: ListeningMiniTestBehavior,
    item: { id: 'mini-1', test_id: 'MN-1', title: 'Mini Section 1' },
    loading: 'Đang tải danh sách Mini test…',
    error: 'Không tải được danh sách Mini test. Vui lòng thử lại.',
  },
])('LISTENING-LIST-RETRY-1 — $page list', ({ Component, item, loading, error }) => {
  it('shows the loading copy while the first load runs', async () => {
    window.api.getWith = vi.fn(() => new Promise(() => {}));
    render(<Component />);
    expect((await screen.findByRole('status')).textContent).toBe(loading);
  });

  it('(a)–(d) offers "Thử lại" on failure, reloads once per click, then shows the list', async () => {
    let releaseSecond: (value: unknown) => void = () => {};
    window.api.getWith = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('Danh sách vượt 2000 mục — cần phân trang'), { status: 503 }))
      .mockImplementationOnce(() => new Promise((resolve) => { releaseSecond = resolve; }));
    render(<Component />);

    // (a) failure: one fixed sentence and a retry button, no technical detail.
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(error);
    expect(alert.textContent).not.toMatch(/phân trang|503/);
    const retry = within(alert).getByRole('button', { name: 'Thử lại' });
    expect(window.api.getWith).toHaveBeenCalledTimes(1);

    // (b) one click, exactly one more request; (d) loading status meanwhile.
    fireEvent.click(retry);
    await waitFor(() => expect(window.api.getWith).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe(loading);

    // (c) the second load succeeds: the alert is gone and the list renders.
    await act(async () => { releaseSecond({ items: [item] }); });
    expect(await screen.findByText(item.title)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(window.api.getWith).toHaveBeenCalledTimes(2);
  });
});
