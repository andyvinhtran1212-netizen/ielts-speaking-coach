import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SpeakingShell } from '@/app/(authed-speaking)/speaking/page-shell';
import { SpeakingStats } from '@/app/(authed-speaking)/speaking/speaking-stats';
import { SkillHub } from '@/components/learner/skill-hub/skill-hub';

const USER_ID = '550e8400-e29b-41d4-a716-446655440000';
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: '550e8400-e29b-41d4-a716-446655440000' } }));
const runtime = vi.hoisted(() => ({
  sessions: [] as any[],
  skillHub: null as any,
  get: null as any,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/app/(authed-speaking)/speaking/speaking-charts', () => ({
  destroyCharts: () => undefined,
  observeThemeFlip: () => () => undefined,
  renderCharts: () => undefined,
}));
vi.mock('@/lib/session-api', () => ({
  getSessionHistory: async () => ({
    sessions: runtime.sessions,
    total: runtime.sessions.length,
    total_pages: 1,
    page: 1,
  }),
}));

beforeEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/speaking');
  runtime.sessions = [];
  runtime.skillHub = {
    skill: 'speaking',
    blocked: false,
    credits: null,
    resume: [],
    suggestions: [],
    catalog: [],
    history: [{ submitted_at: '2026-12-01T00:00:00Z', title: 'Hometown', kind: 'practice', source: 'ai', result: { band: 6.5, pending: false }, href: '/result?id=s1' }],
    history_href: '/speaking?view=all#history',
    catalog_href: '/speaking?view=all',
    degraded: [],
  };
  runtime.get = vi.fn(async (path: string) => {
    if (path.startsWith('/api/student/skill-hub')) return runtime.skillHub;
    return {};
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: runtime.get,
      getWith: runtime.get,
    },
  });
});

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});

describe('K-P1 Speaking history #history anchor & analysis_failed row recovery', () => {
  it('anchors SpeakingShell history section with id="history" and scrolls into view on ?view=all#history', async () => {
    const scrollMock = vi.fn();
    Element.prototype.scrollIntoView = scrollMock;
    window.history.replaceState(null, '', '/speaking?view=all#history');

    render(<><SpeakingShell /><SpeakingStats /></>);

    const historySection = document.getElementById('history');
    expect(historySection).not.toBeNull();
    expect(within(historySection!).getByRole('heading', { name: 'Lịch sử buổi luyện' })).toBeTruthy();
    await waitFor(() => expect(scrollMock).toHaveBeenCalled());
    const calledOnHistory = scrollMock.mock.contexts.some((ctx) => ctx === historySection);
    expect(calledOnHistory).toBe(true);
  });

  it('replaces dead "Xem lại" span on analysis_failed rows with "Chấm lỗi" and clickable /help link while keeping submitted & completed rows intact (S-003)', async () => {
    runtime.sessions = [
      { id: 's-fail', started_at: '2026-12-03T10:00:00Z', part: 2, mode: 'test_part', topic: 'A journey', overall_band: null, status: 'analysis_failed' },
      { id: 's-pend', started_at: '2026-12-02T10:00:00Z', part: 1, mode: 'test_full', topic: 'Work', overall_band: null, status: 'submitted' },
      { id: 's-ok', started_at: '2026-12-01T10:00:00Z', part: 1, mode: 'practice', topic: 'Hometown', overall_band: 6.5, status: 'completed' },
    ];

    render(<><SpeakingShell /><SpeakingStats /></>);

    await waitFor(() => expect(document.querySelectorAll('#history-tbody tr')).toHaveLength(3));
    const rows = Array.from(document.querySelectorAll('#history-tbody tr'));

    const failRow = rows[0];
    expect(within(failRow as HTMLElement).getByText('Lỗi phân tích')).toBeTruthy();
    expect(within(failRow as HTMLElement).getByText('Chấm lỗi')).toBeTruthy();
    expect(within(failRow as HTMLElement).queryByText('Xem lại')).toBeNull();
    const helpLink = within(failRow as HTMLElement).getByRole('link', { name: /Chấm lỗi|Trợ giúp/ });
    expect(helpLink.getAttribute('href')).toBe('/help#cham-loi-mat-luot');
    expect(failRow.querySelector('a[href*="/result?id=s-fail"]')).toBeNull();

    const pendingRow = rows[1];
    expect(within(pendingRow as HTMLElement).getByText('Đang phân tích')).toBeTruthy();
    expect(within(pendingRow as HTMLElement).getByText('Chờ kết quả')).toBeTruthy();

    const okRow = rows[2];
    const okLink = within(okRow as HTMLElement).getByRole('link', { name: 'Xem lại' });
    expect(okLink.getAttribute('href')).toBe('/result?id=s-ok');
  });

  it('anchors SkillHub history section with id="history" and scrolls into view once loaded on /speaking#history (S-002)', async () => {
    const scrollMock = vi.fn();
    Element.prototype.scrollIntoView = scrollMock;
    window.history.replaceState(null, '', '/speaking#history');

    render(<SkillHub skill="speaking" accountId={USER_ID} />);

    await screen.findByText('Hometown');
    const historySection = document.getElementById('history');
    expect(historySection).not.toBeNull();
    await waitFor(() => expect(scrollMock).toHaveBeenCalled());
    expect(scrollMock.mock.contexts.some((ctx) => ctx === historySection)).toBe(true);
  });
});
