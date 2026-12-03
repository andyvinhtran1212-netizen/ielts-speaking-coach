import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionResultBehavior } from '@/app/(authed-session-result)/result/session-result-behavior';
import { SpeakingShell } from '@/app/(authed-speaking)/speaking/page-shell';
import { SpeakingBehavior } from '@/app/(authed-speaking)/speaking/speaking-behavior';

const USER_ID = '550e8400-e29b-41d4-a716-446655440000';
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: '550e8400-e29b-41d4-a716-446655440000' } }));
const runtime = vi.hoisted(() => ({
  session: null as any,
  today: null as any,
  get: null as any,
  post: null as any,
}));

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('id=s1'),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/lib/session-api', () => ({
  getSessionDetail: async () => runtime.session,
  getSessionAudioUrls: async () => [],
}));

const practiceSession = (extra = {}) => ({
  id: 's1',
  status: 'completed',
  part: 1,
  topic: 'Hometown',
  mode: 'practice',
  overall_band: 6.5,
  questions: [{ id: 'q1', question_text: 'Where are you from?' }],
  responses: [{ id: 'r1', question_id: 'q1', grading_status: 'completed', feedback: { grammar_issues: [] } }],
  ...extra,
});

beforeEach(() => {
  window.sessionStorage.clear();
  runtime.session = practiceSession();
  runtime.today = null;
  runtime.get = vi.fn(async (path: string) => {
    if (path === '/auth/me') return { id: USER_ID, email: 'learner@example.test', permissions: ['all'] };
    if (path.startsWith('/topics?')) return [{ title: 'Hometown', category: 'Public' }];
    return [];
  });
  runtime.post = vi.fn();
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      base: '',
      get: runtime.get,
      getWith: vi.fn(async (path: string) => {
        if (path === '/api/student/today') return runtime.today;
        return [];
      }),
      post: runtime.post,
      postWith: runtime.post,
    },
  });
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    value: () => ({ auth: { getSession: async () => ({ data: { session: { user: auth.user, access_token: 'tok' } } }) } }),
  });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (String(url).includes('/api/student/today') && runtime.today) {
      return new Response(JSON.stringify(runtime.today), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 404 });
  }));
});

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('D-023 Speaking result next steps & 429 handling', () => {
  it('shows ResultNextSteps with retry button, next course lesson, and preserves PDF on self-practice Speaking', async () => {
    runtime.today = {
      state: 'learning',
      next_lesson: { href: '/course/lesson?id=les-9', title: 'Fluency Linking' },
    };
    render(<SessionResultBehavior />);

    expect(await screen.findByRole('button', { name: /Tải báo cáo PDF/ })).toBeTruthy();
    const nextSection = await screen.findByRole('region', { name: 'Làm gì tiếp' });
    const items = within(nextSection).getAllByRole('listitem');
    expect(items.map((li) => li.getAttribute('data-exit'))).toEqual(['retry', 'next']);
    expect(within(nextSection).getByRole('button', { name: 'Luyện lại chủ đề này' })).toBeTruthy();

    await waitFor(() => {
      const nextLink = within(nextSection).getByRole('link', { name: 'Bài tiếp' });
      expect(nextLink.getAttribute('href')).toBe('/course/lesson?id=les-9');
    });
    expect(within(nextSection).getByText('Fluency Linking')).toBeTruthy();
  });

  it('falls back to /speaking for "Bài tiếp" when /api/student/today has no next lesson', async () => {
    render(<SessionResultBehavior />);

    const nextSection = await screen.findByRole('region', { name: 'Làm gì tiếp' });
    expect(within(nextSection).getByRole('link', { name: 'Bài tiếp' }).getAttribute('href')).toBe('/speaking');
  });

  it('keeps "Làm gì tiếp" off for class-assigned Speaking results while preserving PDF and class return', async () => {
    runtime.session = practiceSession({ class_assignment_item_id: 'item-123' });
    render(<SessionResultBehavior />);

    expect(await screen.findByRole('button', { name: /Tải báo cáo PDF/ })).toBeTruthy();
    const classLinks = screen.getAllByRole('link', { name: /Về lớp học/ });
    expect(classLinks.length).toBeGreaterThanOrEqual(1);
    expect(classLinks.every((link) => link.getAttribute('href') === '/course/assigned')).toBe(true);
    expect(screen.queryByRole('region', { name: 'Làm gì tiếp' })).toBeNull();
  });

  it('renders server message + /account and /help links and keeps pending client_session_id across lost response -> 429 -> retry', async () => {
    const quotaMessage = 'Bạn đã dùng hết 5 lượt của mã kích hoạt. Liên hệ quản trị viên để được cấp thêm lượt.';
    const clientIds: string[] = [];
    let attempt = 0;
    runtime.post.mockImplementation(async (_path: string, body: { client_session_id?: string }) => {
      clientIds.push(String(body.client_session_id || ''));
      attempt += 1;
      if (attempt === 1) throw new Error('Network timeout');
      if (attempt === 2) throw Object.assign(new Error(quotaMessage), { status: 429, detail: quotaMessage });
      return { session_id: 's-recovered' };
    });
    render(<SessionResultBehavior />);

    const retryBtn = await screen.findByRole('button', { name: 'Luyện lại chủ đề này' });
    fireEvent.click(retryBtn);
    await waitFor(() => expect(clientIds).toHaveLength(1));
    expect(window.sessionStorage.getItem(`aver:result-retry:${USER_ID}:s1`)).toBe(clientIds[0]);

    fireEvent.click(retryBtn);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(quotaMessage);
    expect(within(alert).getByRole('link', { name: 'Khoá học và lượt AI' }).getAttribute('href')).toBe('/account');
    expect(within(alert).getByRole('link', { name: 'Trợ giúp' }).getAttribute('href')).toBe('/help');
    expect(window.sessionStorage.getItem(`aver:result-retry:${USER_ID}:s1`)).toBe(clientIds[0]);

    fireEvent.click(retryBtn);
    await waitFor(() => expect(clientIds).toHaveLength(3));
    expect(clientIds[0]).toBeTruthy();
    expect(clientIds[1]).toBe(clientIds[0]);
    expect(clientIds[2]).toBe(clientIds[0]);
    await waitFor(() => expect(window.sessionStorage.getItem(`aver:result-retry:${USER_ID}:s1`)).toBeNull());
  });

  it('keeps indeterminate network retry toast and idempotency key for non-429 errors', async () => {
    runtime.post.mockRejectedValueOnce(new Error('Network down'));
    render(<SessionResultBehavior />);

    fireEvent.click(await screen.findByRole('button', { name: 'Luyện lại chủ đề này' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Chưa xác nhận được phiên mới');
    expect(window.sessionStorage.getItem(`aver:result-retry:${USER_ID}:s1`)).toBeTruthy();
  });
});

describe('D-023 Speaking dashboard 429 & permission-locked links', () => {
  it('shows server message + /account and /help links on form HTTP 429 and keeps network errors untouched', async () => {
    const dailyMessage = 'Bạn đã đạt giới hạn 10 sessions hôm nay. Hãy thử lại vào ngày mai.';
    runtime.post
      .mockRejectedValueOnce(Object.assign(new Error(dailyMessage), { status: 429, detail: dailyMessage }))
      .mockRejectedValueOnce(new Error('ECONNRESET'));

    render(<><SpeakingShell /><SpeakingBehavior /></>);
    await waitFor(() => expect(runtime.get).toHaveBeenCalledWith('/auth/me'));

    fireEvent.click(document.querySelector('[data-mode="practice"]')!);
    fireEvent.input(document.getElementById('prac-topic-custom')!, { target: { value: 'Daily routine' } });
    fireEvent.click(document.getElementById('prac-topic-start')!);

    const errEl = document.getElementById('prac-topic-error')!;
    await waitFor(() => expect(errEl.textContent).toContain(dailyMessage));
    expect(within(errEl).getByRole('link', { name: 'Khoá học và lượt AI' }).getAttribute('href')).toBe('/account');
    expect(within(errEl).getByRole('link', { name: 'Trợ giúp' }).getAttribute('href')).toBe('/help');

    fireEvent.click(document.getElementById('prac-topic-start')!);
    await waitFor(() => expect(errEl.textContent).toContain('Lỗi: ECONNRESET'));
  });

  it('adds /account and /help links inside permission-locked banners while preserving legacy copy', async () => {
    runtime.get.mockImplementation(async (path: string) => {
      if (path === '/auth/me') return { id: USER_ID, email: 'learner@example.test', permissions: [], speaking_course_access: false };
      return [];
    });

    render(<><SpeakingShell /><SpeakingBehavior /></>);
    await waitFor(() => expect(document.querySelectorAll('.perm-locked-banner').length).toBeGreaterThan(0));

    const firstBanner = document.querySelector('.perm-locked-banner') as HTMLElement;
    expect(firstBanner.textContent).toContain('Gói truy cập của bạn không bao gồm tính năng này. Liên hệ admin để nâng cấp.');
    expect(within(firstBanner).getByRole('link', { name: 'Khoá học và lượt AI' }).getAttribute('href')).toBe('/account');
    expect(within(firstBanner).getByRole('link', { name: 'Trợ giúp' }).getAttribute('href')).toBe('/help');
  });
});
