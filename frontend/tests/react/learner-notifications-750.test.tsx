// NOTIFY-0079 / G11-T11 (Mục 750 PR 4): bell, overdue chip, drawer, polling, and /notifications page.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ push: vi.fn(), search: '' }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push }),
  useSearchParams: () => new URLSearchParams(nav.search),
  usePathname: () => '/notifications',
}));

import { NotificationBell } from '@/components/notifications/notification-bell';
import { OverdueBadge } from '@/components/notifications/overdue-badge';
import { LearnerPanelProvider } from '@/components/ui/shell/learner-panel';
import { NotificationsPage } from '@/app/(authed-v2-notifications)/notifications/notifications-page';
import { AuthProvider } from '@/lib/auth/auth-provider';
import { useNotificationsSummary, type NotificationItem, type NotificationSummaryResponse } from '@/lib/notifications-client';
import { formatBadgeCount, notificationTargetHref } from '@/lib/notification-target-model.mjs';

const item = (over: Partial<NotificationItem> = {}): NotificationItem => ({
  id: 'n-1',
  kind: 'assignment_new',
  severity: 'normal',
  title: 'Bài tập mới: Unit 1 Reading',
  body: 'Lớp Tue–Thu vừa giao bài mới cho bạn.',
  action_label: 'Làm bài',
  target: { type: 'class_item', id: 'item-1' },
  event_count: 1,
  last_event_at: new Date().toISOString(),
  read_at: null,
  ...over,
});

const summary = (over: Partial<NotificationSummaryResponse> = {}): NotificationSummaryResponse => ({
  enabled: true,
  unread: 2,
  overdue: 3,
  latest: [item()],
  ...over,
});

const api = {
  getWith: vi.fn(),
  post: vi.fn(),
};

const origInnerWidth = window.innerWidth;
const origVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');

function setVisibility(value: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  nav.push.mockReset();
  nav.search = '';
  api.getWith.mockReset();
  api.post.mockReset();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  Object.assign(window, {
    api,
    getSupabase: () => ({
      auth: {
        getSession: async () => ({ data: { session: { user: { id: 'u-1', email: 'hv@example.test' } } } }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      },
    }),
  });
  setVisibility('visible');
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: origInnerWidth });
  if (origVisibility) Object.defineProperty(document, 'visibilityState', origVisibility);
});

describe('notification-target-model', () => {
  it('maps target types to safe same-origin routes and formats badge counts', () => {
    expect(notificationTargetHref({ type: 'class_item', id: 'i1' })).toBe('/course/assigned');
    expect(notificationTargetHref({ type: 'writing_give', id: 'w1' })).toBe('/course/assigned');
    expect(notificationTargetHref({ type: 'essay', id: 'e-1' })).toBe('/writing/result?essay_id=e-1');
    expect(notificationTargetHref({ type: 'order', id: 'OD-1' })).toBe('/enroll/OD-1');
    expect(notificationTargetHref({ type: 'course', id: 'ielts-reading' })).toBe('/courses/ielts-reading');
    expect(notificationTargetHref({ type: 'mock_exam', id: 'ex-1' })).toBe('/tests');
    expect(notificationTargetHref({ type: 'mock_sitting', id: 'sit-1' })).toBe('/tests/mock/result?sitting=sit-1');
    expect(notificationTargetHref({ type: 'credits', id: 'c-1' })).toBe('/account');
    expect(notificationTargetHref({ type: 'broadcast', id: 'b-1' })).toBe('/notifications?open=b-1');
    expect(formatBadgeCount(0)).toBeNull();
    expect(formatBadgeCount(4)).toBe('4');
    expect(formatBadgeCount(12)).toBe('9+');
  });
});

describe('NotificationBell & OverdueBadge', () => {
  it('hides bell completely when enabled=false while overdue badge still shows independently', () => {
    const onRefresh = vi.fn();
    render(
      <LearnerPanelProvider>
        <OverdueBadge count={2} />
        <NotificationBell summary={summary({ enabled: false, unread: 0, overdue: 2, latest: [] })} onRefresh={onRefresh} />
      </LearnerPanelProvider>,
    );
    expect(screen.queryByRole('button', { name: /Thông báo/ })).toBeNull();
    expect(screen.getByRole('link', { name: '2 bài tập đã quá hạn' }).textContent).toContain('2 quá hạn');
  });

  it('hides OverdueBadge when count is 0 and shows 9+ badge above 9', () => {
    render(
      <LearnerPanelProvider>
        <OverdueBadge count={0} />
        <NotificationBell summary={summary({ unread: 12 })} onRefresh={vi.fn()} />
      </LearnerPanelProvider>,
    );
    expect(screen.queryByText(/quá hạn/)).toBeNull();
    const bell = screen.getByRole('button', { name: 'Thông báo, 12 chưa đọc' });
    expect(bell.textContent).toContain('9+');
  });

  it('opens drawer on desktop, closes on Esc returning focus, marks read and navigates on select', async () => {
    api.post.mockResolvedValue({ id: 'n-1', read_at: '2026-12-23T12:00:00Z' });
    const onRefresh = vi.fn();
    const onNavigate = vi.fn();
    render(
      <LearnerPanelProvider>
        <NotificationBell summary={summary({ unread: 1 })} onRefresh={onRefresh} onNavigate={onNavigate} />
      </LearnerPanelProvider>,
    );

    const bell = screen.getByRole('button', { name: 'Thông báo, 1 chưa đọc' });
    fireEvent.click(bell);
    const dialog = screen.getByRole('dialog', { name: 'Thông báo' });
    expect(within(dialog).getByText('Bài tập mới: Unit 1 Reading')).toBeTruthy();

    // Esc closes drawer and returns focus to bell.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(bell);

    // Re-open and click item -> calls /read, refreshes, navigates.
    fireEvent.click(bell);
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Bài tập mới/ }));
    });
    expect(api.post).toHaveBeenCalledWith('/api/notifications/n-1/read', {});
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith('/course/assigned');
  });

  it('navigates directly to /notifications on narrow mobile screens', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const onNavigate = vi.fn();
    render(
      <LearnerPanelProvider>
        <NotificationBell summary={summary({ unread: 2 })} onRefresh={vi.fn()} onNavigate={onNavigate} />
      </LearnerPanelProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Thông báo, 2 chưa đọc' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onNavigate).toHaveBeenCalledWith('/notifications');
  });

  it('stops polling while tab is hidden and refreshes when visible again', async () => {
    vi.useFakeTimers();
    api.getWith.mockResolvedValue(summary({ unread: 1 }));
    function Probe() {
      const { state } = useNotificationsSummary('u-1');
      return <span>{state.status}</span>;
    }
    render(<Probe />);
    await act(async () => { await Promise.resolve(); });
    expect(api.getWith).toHaveBeenCalledTimes(1);

    // Hidden: interval ticks must not call API.
    act(() => { setVisibility('hidden'); });
    await act(async () => { vi.advanceTimersByTime(180_000); });
    expect(api.getWith).toHaveBeenCalledTimes(1);

    // Visible again: immediately refreshes.
    act(() => { setVisibility('visible'); });
    await act(async () => { await Promise.resolve(); });
    expect(api.getWith).toHaveBeenCalledTimes(2);
  });
});

describe('NotificationsPage (/notifications)', () => {
  it('renders overdue banner, list items, filters, and mark-all-read', async () => {
    api.getWith.mockImplementation((path: string) => {
      if (path.startsWith('/api/notifications/summary')) {
        return Promise.resolve(summary({ unread: 1, overdue: 2 }));
      }
      return Promise.resolve({
        items: [item({ severity: 'warning', title: 'Đã quá hạn: Unit 2' })],
        next_cursor: 'cur-2',
      });
    });
    api.post.mockResolvedValue({ updated: 1 });

    render(
      <AuthProvider>
        <NotificationsPage />
      </AuthProvider>,
    );

    await waitFor(() => expect(screen.getByText('Đã quá hạn: Unit 2')).toBeTruthy());
    expect(screen.getByRole('status').textContent).toContain('2 bài tập đã quá hạn');
    expect(screen.getByText('Cảnh báo')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Quá hạn' }));
    expect(nav.push).toHaveBeenCalledWith('/notifications?kind=overdue');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Đánh dấu đã đọc tất cả' }));
    });
    expect(api.post).toHaveBeenCalledWith('/api/notifications/read-all', {});
  });

  it('shows empty state when learner has zero notifications and disables mark-all-read', async () => {
    api.getWith.mockImplementation((path: string) => {
      if (path.startsWith('/api/notifications/summary')) {
        return Promise.resolve(summary({ unread: 0, overdue: 0, latest: [] }));
      }
      return Promise.resolve({ items: [], next_cursor: null });
    });

    render(
      <AuthProvider>
        <NotificationsPage />
      </AuthProvider>,
    );

    await waitFor(() => expect(screen.getByText('Bạn chưa có thông báo nào.')).toBeTruthy());
    expect((screen.getByRole('button', { name: 'Đánh dấu đã đọc tất cả' }) as HTMLButtonElement).disabled).toBe(true);
  });

  // Mục 750 PR 4 (B.5): keep previous summary on subsequent refresh error, drop badge, show drawer error.
  it('keeps bell & summary mounted with error=true when a later summary poll fails (503)', async () => {
    vi.useFakeTimers();
    api.getWith
      .mockResolvedValueOnce(summary({ unread: 2, overdue: 3 }))
      .mockRejectedValueOnce(new Error('503'));

    function Probe() {
      const { state, refresh } = useNotificationsSummary('u-1');
      if (state.status !== 'ready') return <span data-testid="state">{state.status}</span>;
      return (
        <div>
          <span data-testid="state">{state.status}:{String(state.error)}</span>
          {!state.error && typeof state.summary.overdue === 'number' && state.summary.overdue > 0 ? (
            <OverdueBadge count={state.summary.overdue} />
          ) : null}
          <LearnerPanelProvider>
            <NotificationBell summary={state.summary} hasError={state.error} onRefresh={refresh} />
          </LearnerPanelProvider>
        </div>
      );
    }

    render(<Probe />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('state').textContent).toBe('ready:false');
    expect(screen.getByRole('link', { name: '3 bài tập đã quá hạn' })).toBeTruthy();

    const bell = screen.getByRole('button', { name: 'Thông báo, 2 chưa đọc' });
    fireEvent.click(bell);
    expect(screen.getByRole('dialog', { name: 'Thông báo' })).toBeTruthy();

    // Next poll returns 503 -> bell & open drawer stay mounted, overdue chip & badge hide, error text shows.
    await act(async () => { vi.advanceTimersByTime(60_000); });
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('state').textContent).toBe('ready:true');
    expect(screen.queryByRole('link', { name: /bài tập đã quá hạn/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Thông báo' }).textContent).not.toContain('2');
    expect(within(screen.getByRole('dialog', { name: 'Thông báo' })).getByRole('alert').textContent)
      .toContain('Chưa tải được thông báo');
  });

  // Mục 750 PR 4 (B.6): switching filter while "Xem thêm" is in flight must drop the stale page.
  it('ignores a stale Xem thêm response after switching notification filter', async () => {
    let resolveLoadMore!: (val: { items: NotificationItem[]; next_cursor: string | null }) => void;
    api.getWith.mockImplementation((path: string) => {
      if (path.startsWith('/api/notifications/summary')) {
        return Promise.resolve(summary({ unread: 2, overdue: 1 }));
      }
      if (path.includes('cursor=cur-all')) {
        return new Promise((resolve) => { resolveLoadMore = resolve; });
      }
      if (path.includes('kind=overdue')) {
        return Promise.resolve({
          items: [item({ id: 'ov-1', kind: 'assignment_overdue', title: 'Quá hạn riêng' })],
          next_cursor: null,
        });
      }
      return Promise.resolve({
        items: [item({ id: 'all-1', title: 'Bài ở Tất cả' })],
        next_cursor: 'cur-all',
      });
    });

    const view = render(
      <AuthProvider>
        <NotificationsPage />
      </AuthProvider>,
    );

    await waitFor(() => expect(screen.getByText('Bài ở Tất cả')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Xem thêm' }));
    expect(resolveLoadMore).toBeDefined();

    // Switch filter to overdue while the old "Xem thêm" request is still pending.
    nav.search = 'kind=overdue';
    view.rerender(
      <AuthProvider>
        <NotificationsPage />
      </AuthProvider>,
    );

    await waitFor(() => expect(screen.getByText('Quá hạn riêng')).toBeTruthy());

    // Resolve stale "Xem thêm" from "Tất cả" — must not pollute the "Quá hạn" list or cursor.
    await act(async () => {
      resolveLoadMore({
        items: [item({ id: 'all-2', title: 'Bài cũ trộn nhầm' })],
        next_cursor: 'stale-cursor',
      });
      await Promise.resolve();
    });

    expect(screen.queryByText('Bài cũ trộn nhầm')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Xem thêm' })).toBeNull();
    expect(screen.getByText('Quá hạn riêng')).toBeTruthy();
  });

  // Mục 750 PR 4 (B.7): load-more & mark-all errors must keep existing items and retry the failed action.
  it('keeps loaded items on Xem thêm and mark-all failures and retries the exact failed action', async () => {
    let loadMoreAttempts = 0;
    api.getWith.mockImplementation((path: string) => {
      if (path.startsWith('/api/notifications/summary')) {
        return Promise.resolve(summary({ unread: 1, overdue: 0 }));
      }
      if (path.includes('cursor=cur-1')) {
        loadMoreAttempts += 1;
        if (loadMoreAttempts === 1) return Promise.reject(new Error('503 load more'));
        return Promise.resolve({
          items: [item({ id: 'n-2', title: 'Bài trang 2' })],
          next_cursor: null,
        });
      }
      return Promise.resolve({
        items: [item({ id: 'n-1', title: 'Bài trang 1' })],
        next_cursor: 'cur-1',
      });
    });

    api.post
      .mockRejectedValueOnce(new Error('503 read-all'))
      .mockResolvedValueOnce({ updated: 1 });

    render(
      <AuthProvider>
        <NotificationsPage />
      </AuthProvider>,
    );

    await waitFor(() => expect(screen.getByText('Bài trang 1')).toBeTruthy());

    // 1. Xem thêm fails -> item 1 remains, inline alert appears, retry loads page 2.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Xem thêm' }));
    });
    expect(screen.getByText('Bài trang 1')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Chưa tải thêm được thông báo');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    });
    await waitFor(() => expect(screen.getByText('Bài trang 2')).toBeTruthy());
    expect(screen.getByText('Bài trang 1')).toBeTruthy();

    // 2. Mark-all fails -> both items remain, inline alert appears, retry calls read-all again.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Đánh dấu đã đọc tất cả' }));
    });
    expect(screen.getByText('Bài trang 1')).toBeTruthy();
    expect(screen.getByText('Bài trang 2')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Chưa đánh dấu đã đọc tất cả được');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    });
    expect(api.post).toHaveBeenCalledTimes(2);
  });

  it('keeps drawer items visible and retries mark-all when read-all fails inside NotificationBell', async () => {
    api.post
      .mockRejectedValueOnce(new Error('503 read-all'))
      .mockResolvedValueOnce({ updated: 1 });
    const onRefresh = vi.fn();
    render(
      <LearnerPanelProvider>
        <NotificationBell summary={summary({ unread: 1 })} onRefresh={onRefresh} />
      </LearnerPanelProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Thông báo, 1 chưa đọc' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Đánh dấu đã đọc tất cả' }));
    });
    const dialog = screen.getByRole('dialog', { name: 'Thông báo' });
    expect(within(dialog).getByText('Bài tập mới: Unit 1 Reading')).toBeTruthy();
    expect(within(dialog).getByRole('alert').textContent).toContain('Chưa đánh dấu đã đọc tất cả được');

    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Thử lại' }));
    });
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  // Mục 750 PR 4 (B.8): /read failure or timeout must never block navigation to the target.
  it('still navigates to target when markNotificationRead fails (503) or times out', async () => {
    api.post.mockRejectedValueOnce(new Error('503'));
    const onRefresh = vi.fn();
    const onNavigate = vi.fn();
    render(
      <LearnerPanelProvider>
        <NotificationBell summary={summary({ unread: 1 })} onRefresh={onRefresh} onNavigate={onNavigate} />
      </LearnerPanelProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Thông báo, 1 chưa đọc' }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Bài tập mới/ }));
    });
    expect(onNavigate).toHaveBeenCalledWith('/course/assigned');
    expect(onRefresh).not.toHaveBeenCalled();

    cleanup();
    vi.useFakeTimers();
    api.post.mockImplementationOnce(() => new Promise(() => {}));
    const onNavigate2 = vi.fn();
    render(
      <LearnerPanelProvider>
        <NotificationBell summary={summary({ unread: 1 })} onRefresh={vi.fn()} onNavigate={onNavigate2} />
      </LearnerPanelProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Thông báo, 1 chưa đọc' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Bài tập mới/ }));
    expect(onNavigate2).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(1500);
      await Promise.resolve();
    });
    expect(onNavigate2).toHaveBeenCalledWith('/course/assigned');
  });

  // Mục 750 PR 4 (B.9): overdue=null from PR 2 must keep the bell and hide overdue UI.
  it('accepts overdue: null from summary API without entering error state', async () => {
    api.getWith.mockResolvedValue(summary({ unread: 2, overdue: null }));
    function Probe() {
      const { state, refresh } = useNotificationsSummary('u-1');
      if (state.status !== 'ready') return <span data-testid="state">{state.status}</span>;
      return (
        <div>
          <span data-testid="state">{state.status}:{String(state.error)}:{String(state.summary.overdue)}</span>
          {typeof state.summary.overdue === 'number' && state.summary.overdue > 0 ? (
            <OverdueBadge count={state.summary.overdue} />
          ) : null}
          <LearnerPanelProvider>
            <NotificationBell summary={state.summary} hasError={state.error} onRefresh={refresh} />
          </LearnerPanelProvider>
        </div>
      );
    }

    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('ready:false:null'));
    expect(screen.getByRole('button', { name: 'Thông báo, 2 chưa đọc' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /bài tập đã quá hạn/ })).toBeNull();
  });
});
