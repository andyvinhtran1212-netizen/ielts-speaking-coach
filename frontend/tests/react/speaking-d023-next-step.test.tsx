import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionResultBehavior } from '@/app/(authed-session-result)/result/session-result-behavior';
import { SpeakingShell } from '@/app/(authed-speaking)/speaking/page-shell';
import { SpeakingBehavior } from '@/app/(authed-speaking)/speaking/speaking-behavior';

const USER_ID = '550e8400-e29b-41d4-a716-446655440000';
const REAL_LOCATION = window.location;
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: '550e8400-e29b-41d4-a716-446655440000' } }));
const runtime = vi.hoisted(() => ({
  session: null as any,
  today: null as any,
  classMe: null as any,
  learnerV2: true,
  get: null as any,
  getWith: null as any,
  post: null as any,
}));

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/auth/auth-me-single-flight.mjs', () => ({
  subscribeAuthMeProfile: () => () => undefined,
  getAuthMeProfile: (id: string | null) => (id ? { id, vocab_bank_enabled: false, learner_v2_enabled: runtime.learnerV2 } : null),
}));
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
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  runtime.session = practiceSession();
  runtime.today = null;
  runtime.classMe = null;
  runtime.learnerV2 = true;
  runtime.get = vi.fn(async (path: string) => {
    if (path === '/auth/me') return { id: USER_ID, email: 'learner@example.test', permissions: ['all'] };
    if (path.startsWith('/topics?')) return [{ title: 'Hometown', category: 'Public' }];
    return [];
  });
  runtime.getWith = vi.fn(async (path: string) => {
    if (path === '/api/student/today') return runtime.today;
    if (path === '/api/class/me') return runtime.classMe ?? { has_class: false };
    return [];
  });
  runtime.post = vi.fn();
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      base: '',
      get: runtime.get,
      getWith: runtime.getWith,
      post: runtime.post,
      // D-358: result-page analytics also go through postWith; keep them off
      // runtime.post so its queued responses stay with the product calls.
      postWith: (path: string, ...rest: unknown[]) => (
        path === '/api/analytics/events' ? Promise.resolve({}) : runtime.post(path, ...rest)
      ),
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
  window.localStorage.clear();
  Object.defineProperty(window, 'location', { configurable: true, value: REAL_LOCATION });
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('D-023 Speaking result next steps & 429 handling', () => {
  it('shows ResultNextSteps with retry button, next course lesson, and preserves PDF on self-practice Speaking', async () => {
    runtime.today = {
      state: 'learning',
      next_lesson: { href: '/course/learn/ielts-speaking/fluency-linking', title: 'Fluency Linking' },
    };
    render(<SessionResultBehavior />);

    expect(await screen.findByRole('button', { name: /Tải báo cáo PDF/ })).toBeTruthy();
    const nextSection = await screen.findByRole('region', { name: 'Làm gì tiếp' });
    expect(within(nextSection).getByRole('button', { name: 'Luyện lại chủ đề này' })).toBeTruthy();

    await waitFor(() => {
      const items = within(nextSection).getAllByRole('listitem');
      expect(items.map((li) => li.getAttribute('data-exit'))).toEqual(['retry', 'next']);
      const nextLink = within(nextSection).getByRole('link', { name: 'Bài tiếp' });
      expect(nextLink.getAttribute('href')).toBe('/course/learn/ielts-speaking/fluency-linking');
    });
    expect(within(nextSection).getByText('Fluency Linking')).toBeTruthy();
    expect(runtime.getWith).toHaveBeenCalledWith('/api/student/today', undefined, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('does not fetch /api/student/today when learner_v2 is off and hides duplicate /speaking "Bài tiếp"', async () => {
    runtime.learnerV2 = false;
    runtime.today = {
      state: 'learning',
      next_lesson: { href: '/course/learn/ielts-speaking/fluency-linking', title: 'Fluency Linking' },
    };
    render(<SessionResultBehavior />);

    const nextSection = await screen.findByRole('region', { name: 'Làm gì tiếp' });
    expect(within(nextSection).getAllByRole('listitem').map((li) => li.getAttribute('data-exit'))).toEqual(['retry']);
    expect(within(nextSection).queryByRole('link', { name: 'Bài tiếp' })).toBeNull();
    expect(runtime.getWith.mock.calls.filter(([path]: [string]) => path === '/api/student/today')).toHaveLength(0);
  });

  it('hides duplicate /speaking "Bài tiếp" when /api/student/today has no next lesson (S-005)', async () => {
    render(<SessionResultBehavior />);

    const nextSection = await screen.findByRole('region', { name: 'Làm gì tiếp' });
    expect(within(nextSection).getAllByRole('listitem').map((li) => li.getAttribute('data-exit'))).toEqual(['retry']);
    expect(within(nextSection).queryByRole('link', { name: 'Bài tiếp' })).toBeNull();
  });

  it('points "↻ Làm lại Thi thử Speaking 3 Part (AI chấm)" to /speaking?tab=fulltest and omits duplicate /speaking exit when test_full has no next lesson (S-004, S-005, S-065)', async () => {
    runtime.session = practiceSession({ mode: 'test_full' });
    render(<SessionResultBehavior />);

    const retryFull = await screen.findByRole('link', { name: /Làm lại Thi thử Speaking 3 Part \(AI chấm\)/ });
    expect(retryFull.getAttribute('href')).toBe('/speaking?tab=fulltest');
    expect(screen.queryByRole('region', { name: 'Làm gì tiếp' })).toBeNull();
  });

  it('hides "Làm lại Thi thử Speaking 3 Part (AI chấm)" when test_full belongs to a 4-skill mock sitting (S-065)', async () => {
    runtime.session = practiceSession({ mode: 'test_full', sitting_id: 'sit-4skill-1' });
    render(<SessionResultBehavior />);

    await screen.findByRole('button', { name: /Tải báo cáo PDF/ });
    expect(screen.queryByRole('link', { name: /Làm lại Thi thử Speaking 3 Part/ })).toBeNull();
  });

  it('renders "Làm gì tiếp" for class-assigned Speaking with open class assignment next step and opens it directly (S-005)', async () => {
    const assign = vi.fn();
    Object.defineProperty(window, 'location', { configurable: true, value: { ...REAL_LOCATION, assign } });
    runtime.session = practiceSession({ class_assignment_item_id: 'item-123' });
    runtime.classMe = {
      has_class: true,
      class: { id: 'c1', name: 'IELTS 6.5' },
      classes: [{ id: 'c1', name: 'IELTS 6.5' }],
      assignments: [
        {
          item_id: 'item-123',
          state: 'opened',
          submitted_at: null,
          passed_at: null,
          score: null,
          writing_expected: false,
          is_late: false,
          is_missing: false,
          assignment: { id: 'a-123', skill: 'speaking', title: 'Current Task', due_at: '2026-12-10T00:00:00Z' },
        },
        {
          item_id: 'item-next',
          state: 'assigned',
          submitted_at: null,
          passed_at: null,
          score: null,
          writing_expected: false,
          is_late: false,
          is_missing: false,
          assignment: { id: 'a-next', skill: 'speaking', title: 'Next Class Speaking', due_at: '2026-12-12T00:00:00Z' },
        },
      ],
      lessons: [],
      progress: { total: 2, submitted: 0, todo: 2, missing: 0, late: 0, on_time_pct: 0 },
    };
    runtime.post.mockResolvedValueOnce({
      item_id: 'item-next',
      assignment_id: 'a-next',
      skill: 'speaking',
      session_id: 's-next',
      renderer_affinity: 'next',
    });
    render(<SessionResultBehavior />);

    expect(await screen.findByRole('button', { name: /Tải báo cáo PDF/ })).toBeTruthy();
    const classLinks = screen.getAllByRole('link', { name: /Về lớp học/ });
    expect(classLinks.length).toBeGreaterThanOrEqual(1);
    expect(classLinks.every((link) => link.getAttribute('href') === '/course/assigned')).toBe(true);
    expect(screen.getAllByRole('button', { name: 'Luyện lại chủ đề này' })).toHaveLength(1);

    const nextSection = await screen.findByRole('region', { name: 'Làm gì tiếp' });
    const nextBtn = await within(nextSection).findByRole('button', { name: 'Bài tiếp' });
    expect(within(nextSection).getByText('Next Class Speaking')).toBeTruthy();
    expect(runtime.getWith.mock.calls.filter(([path]: [string]) => path === '/api/student/today')).toHaveLength(0);

    fireEvent.click(nextBtn);
    await waitFor(() => expect(runtime.post).toHaveBeenCalledWith('/api/class/assignments/item-next/start'));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/practice/session?session_id=s-next'));
  });

  it('omits fallback /speaking "Bài tiếp" on class-assigned Speaking when no other open assignment exists (S-005)', async () => {
    runtime.session = practiceSession({ class_assignment_item_id: 'item-123' });
    runtime.classMe = {
      has_class: true,
      class: { id: 'c1', name: 'IELTS 6.5' },
      classes: [{ id: 'c1', name: 'IELTS 6.5' }],
      assignments: [],
      lessons: [],
      progress: { total: 0, submitted: 0, todo: 0, missing: 0, late: 0, on_time_pct: null },
    };
    render(<SessionResultBehavior />);

    const nextSection = await screen.findByRole('region', { name: 'Làm gì tiếp' });
    expect(within(nextSection).getAllByRole('listitem').map((li) => li.getAttribute('data-exit'))).toEqual(['retry']);
    expect(within(nextSection).queryByRole('button', { name: 'Bài tiếp' })).toBeNull();
    expect(within(nextSection).queryByRole('link', { name: 'Bài tiếp' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows a visible warning and retry button when /api/class/me fails on class-assigned Speaking, and recovers on retry (S-005)', async () => {
    runtime.session = practiceSession({ class_assignment_item_id: 'item-123' });
    let failFirst = true;
    runtime.getWith.mockImplementation(async (path: string) => {
      if (path === '/api/class/me') {
        if (failFirst) throw new Error('Class service unavailable');
        return {
          has_class: true,
          class: { id: 'c1', name: 'IELTS 6.5' },
          classes: [{ id: 'c1', name: 'IELTS 6.5' }],
          assignments: [
            {
              item_id: 'item-next',
              state: 'assigned',
              submitted_at: null,
              passed_at: null,
              score: null,
              writing_expected: false,
              is_late: false,
              is_missing: false,
              assignment: { id: 'a-next', skill: 'speaking', title: 'Recovered Class Task', due_at: '2026-12-12T00:00:00Z' },
            },
          ],
          lessons: [],
          progress: { total: 1, submitted: 0, todo: 1, missing: 0, late: 0, on_time_pct: null },
        };
      }
      return [];
    });
    render(<SessionResultBehavior />);

    expect(await screen.findByRole('button', { name: /Tải báo cáo PDF/ })).toBeTruthy();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Không tải được danh sách bài tập tiếp theo của lớp.');

    failFirst = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Thử lại' }));

    const nextSection = await screen.findByRole('region', { name: 'Làm gì tiếp' });
    await waitFor(() => expect(within(nextSection).getByText('Recovered Class Task')).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows a visible warning when /api/class/me returns degraded assignments on class-assigned Speaking (S-005)', async () => {
    runtime.session = practiceSession({ class_assignment_item_id: 'item-123' });
    runtime.classMe = {
      has_class: true,
      degraded: ['assignments'],
      class: { id: 'c1', name: 'IELTS 6.5' },
      classes: [{ id: 'c1', name: 'IELTS 6.5' }],
      assignments: null,
      lessons: [],
      progress: null,
    };
    render(<SessionResultBehavior />);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Không tải được danh sách bài tập tiếp theo của lớp.');
    expect(within(alert).getByRole('button', { name: 'Thử lại' })).toBeTruthy();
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
    expect(errEl.getAttribute('role')).toBe('alert');
    expect(within(errEl).getByRole('link', { name: 'Khoá học và lượt AI' }).getAttribute('href')).toBe('/account');
    expect(within(errEl).getByRole('link', { name: 'Trợ giúp' }).getAttribute('href')).toBe('/help');

    fireEvent.click(document.getElementById('prac-topic-start')!);
    await waitFor(() => expect(errEl.textContent).toContain('Lỗi: ECONNRESET'));
  });

  it('surfaces visible /account and /help links on the Speaking dashboard when permissions are locked (outside hidden panels)', async () => {
    runtime.get.mockImplementation(async (path: string) => {
      if (path === '/auth/me') return { id: USER_ID, email: 'learner@example.test', permissions: [], speaking_course_access: false };
      return [];
    });

    render(<><SpeakingShell /><SpeakingBehavior /></>);
    await waitFor(() => expect(document.querySelector('.perm-locked-dashboard-banner')).toBeTruthy());

    const dashBanner = document.querySelector('.perm-locked-dashboard-banner') as HTMLElement;
    expect(dashBanner.closest('#tab-dashboard.active')).toBeTruthy();
    expect(dashBanner.closest('.main-tab-panel:not(.active)')).toBeNull();
    expect(within(dashBanner).getByRole('link', { name: 'Khoá học và lượt AI' }).getAttribute('href')).toBe('/account');
    expect(within(dashBanner).getByRole('link', { name: 'Trợ giúp' }).getAttribute('href')).toBe('/help');

    const firstPanelBanner = document.querySelector('.perm-locked-banner') as HTMLElement;
    expect(firstPanelBanner.textContent).toContain('Gói truy cập của bạn không bao gồm tính năng này. Liên hệ admin để nâng cấp.');
    expect(within(firstPanelBanner).getByRole('link', { name: 'Khoá học và lượt AI' }).getAttribute('href')).toBe('/account');
    expect(within(firstPanelBanner).getByRole('link', { name: 'Trợ giúp' }).getAttribute('href')).toBe('/help');
  });

  it('activates the Full Test tab directly on /speaking?tab=fulltest and allows returning to dashboard (S-004)', async () => {
    window.history.replaceState(null, '', '/speaking?tab=fulltest');
    window.sessionStorage.setItem(
      `aver:learner-draft:${USER_ID}:speaking:panel`,
      JSON.stringify({ v: 'preparation-v1', value: { panel: 'practice', modalOpen: false, part: 1, mode: 'practice' } }),
    );

    render(<><SpeakingShell /><SpeakingBehavior /></>);
    await waitFor(() => expect(runtime.get).toHaveBeenCalledWith('/auth/me'));

    expect(document.getElementById('tab-fulltest')?.classList.contains('active')).toBe(true);
    expect(document.getElementById('tab-dashboard')?.classList.contains('active')).toBe(false);

    fireEvent.click(document.querySelector('#tab-fulltest [data-action="back-to-dashboard"]')!);
    expect(document.getElementById('tab-dashboard')?.classList.contains('active')).toBe(true);
    expect(document.getElementById('tab-fulltest')?.classList.contains('active')).toBe(false);
  });
});
