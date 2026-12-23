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
import { NotificationsPage } from '@/app/(authed-notifications)/notifications/notifications-page';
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
});
