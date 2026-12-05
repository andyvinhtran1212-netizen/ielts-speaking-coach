// ADMINIA-0074 FR-100, FR-101, FR-103, FR-104 (G09-T20 Đợt 1).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ pathname: '/instructor', search: '' }));
const auth = vi.hoisted(() => ({ userId: 'u-inst', role: 'instructor', email: 'teacher@example.test' }));
vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock('@/lib/auth/shell-sign-out', () => ({ signOutFromShell: vi.fn(() => Promise.resolve()) }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: auth.userId, email: auth.email }, signOut: vi.fn() }),
}));
vi.mock('@/lib/auth-api', () => ({
  getAuthorizationIdentity: async () => ({ id: auth.userId, role: auth.role, email: auth.email }),
}));

import { AdminFrame } from '@/components/admin/admin-frame';
import { MIX_CRITERIA } from '@/lib/instructor-compare-model.mjs';
import { InstructorDashboard } from '@/app/(authed-instructor)/instructor/instructor-dashboard';
import { InstructorCompare } from '@/app/(authed-instructor-compare)/instructor/compare/instructor-compare';
import { InstructorGrade } from '@/app/(authed-instructor-grade)/instructor/grade/instructor-grade';

const ok = (count: number | null, extra: Record<string, unknown> = {}) => ({
  count, oldest_at: null, overdue: false, error: false, unavailable: false, ...extra,
});

const attentionPayload = () => ({
  queues: {
    writing_review: ok(3, { ai_failed: 1 }),
    speaking_mock_pending: ok(2),
    course_tests_awaiting_release: ok(null, { unavailable: true }),
    assignments_overdue: ok(1),
    regrade_new: ok(0),
    care_due_today: ok(null, { unavailable: true }),
    entitlements_expiring: ok(null, { unavailable: true }),
  },
  classes_week: [{
    cohort_id: 'c1', name: 'IELTS 6.5 T2', has_assignment: false, pending_review: 1, last_assignment_id: null,
    next_lesson: { lesson_id: 'l1', lesson_no: 2, date: '2026-12-05', starts_at: '19:30:00' }, following_lesson: null,
  }],
  attention_learners: [
    { ref: 'u1', name: 'Trần Bình', cohort: { id: 'c1', name: 'IELTS 6.5 T2' }, reasons: [{ code: 'late', text: 'Quá hạn 1 bài' }] },
  ],
  sources_failed: [],
  generated_at: '2026-12-03T07:00:00Z',
});

const legacyReads: Record<string, unknown> = {
  '/instructor/cohorts': [{ id: 'c1', name: 'IELTS 6.5 T2', created_at: null }],
  '/instructor/students': [{ id: 's1', full_name: 'Trần Bình', student_code: 'HV01', cohort_id: 'c1', user_id: 'u1' }],
  '/instructor/prompts': [{ id: 'p1', title: 'Task 2', task_type: 'task2' }],
  '/instructor/codes': [],
  '/instructor/assignments': [],
  '/instructor/reviews/queue': [],
};

const api = {
  get: vi.fn(),
  getWith: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
};

beforeEach(() => {
  nav.pathname = '/instructor';
  nav.search = '';
  auth.userId = 'u-inst';
  auth.role = 'instructor';
  auth.email = 'teacher@example.test';
  api.get.mockReset().mockImplementation(async (path: string) => {
    const bare = path.split('?')[0];
    if (bare === '/instructor/essays/e1') {
      return {
        id: 'e1',
        status: 'graded',
        task_type: 'task2',
        essay_text: 'Sample essay',
        instructor_note: '',
        delivered_at: null,
        is_flagged: false,
        student: { id: 's1', full_name: 'Trần Bình', student_code: 'HV01', target_band: 7 },
        feedback: {
          version: 1,
          overall_band_score: 6.5,
          feedback_json: { mistakeAnalysis: [], criteriaFeedback: {} },
        },
      };
    }
    if (bare === '/instructor/reviews/queue') {
      return [{ essay_id: 'e1', review: { id: 'r1', status: 'claimed' }, student_email: 'binh@example.com', task_type: 'task2' }];
    }
    if (bare === '/instructor/essays/e1/versions') {
      const criteria = (version: number, band: number) => Object.fromEntries(
        MIX_CRITERIA.map((key: string) => [key, { bandScore: band, feedback: `${key}-v${version}`, explanation: '' }]),
      );
      return {
        versions: [2, 1].map((version) => ({
          version,
          source: 'ai_pro',
          overall_band_score: 5 + version,
          created_at: `2026-10-2${version}T00:00:00Z`,
          feedback_json: {
            overallBandScore: 5 + version,
            overallBandScoreSummary: `summary-v${version}`,
            keyTakeaways: { strengths: [], areasForImprovement: [] },
            criteriaFeedback: criteria(version, 5 + version),
            mistakeAnalysis: [],
            improvedEssay: `essay-v${version}`,
          },
        })),
        budget: { live_count: 2, max: 3, can_compose: true },
      };
    }
    return legacyReads[bare] ?? [];
  });
  api.getWith.mockReset().mockImplementation(async (path: string) => {
    if (path.startsWith('/instructor/attention')) return attentionPayload();
    if (path === '/admin/settings/thresholds') return { items: [] };
    return {};
  });
  api.post.mockReset().mockResolvedValue({ ok: true });
  api.patch.mockReset().mockResolvedValue({ ok: true });
  Object.assign(window, {
    api,
    __AVER_RUNTIME_CONFIG__: { environment: 'staging' },
    WritingRenderers: { SECTION_KEYS: {}, SECTION_RENDERERS: {} },
  });
  window.history.replaceState(null, '', '/instructor');
});

afterEach(() => { cleanup(); });

describe('G09-T20 Đợt 1 — Instructor Shell (FR-100..FR-104)', () => {
  it('AdminFrame role="instructor" renders 5 flat entries, role label "Giáo viên", Grading sum badge, and teacher-only switch links', async () => {
    nav.pathname = '/instructor';
    nav.search = 'tab=classes';
    render(<AdminFrame role="instructor"><p>Nội dung giáo viên</p></AdminFrame>);

    const sidebar = screen.getAllByRole('navigation', { name: 'Điều hướng giáo viên' })[0];
    expect(within(sidebar).queryByRole('group')).toBeNull();
    expect(screen.getByText('Giáo viên')).toBeTruthy();

    await waitFor(() => expect(api.getWith).toHaveBeenCalledWith('/instructor/attention', undefined, undefined));
    const gradingLink = within(sidebar).getAllByRole('link', { name: /Chấm và duyệt bài/ })[0];
    expect(gradingLink.textContent).toContain('5');
    expect(within(sidebar).getAllByRole('link', { name: /Lớp của tôi/ })[0].getAttribute('aria-current')).toBe('page');

    fireEvent.click(screen.getByRole('button', { name: /Tài khoản/ }));
    await waitFor(() => expect(screen.getByRole('link', { name: 'Sang khu học viên' }).getAttribute('href')).toBe('/home'));
    expect(screen.queryByRole('link', { name: 'Sang khu quản trị' })).toBeNull();
  });

  it('AdminFrame role="instructor" exposes Sang khu quản trị for admins and highlights Chấm và duyệt bài on /instructor/grade', async () => {
    auth.role = 'admin';
    nav.pathname = '/instructor/grade';
    nav.search = 'essay_id=e1&as_instructor=gv-2';
    render(<AdminFrame role="instructor"><p>Grade</p></AdminFrame>);

    await waitFor(() => expect(api.getWith).toHaveBeenCalledWith('/instructor/attention?as_instructor=gv-2', undefined, undefined));
    const sidebar = screen.getAllByRole('navigation', { name: 'Điều hướng giáo viên' })[0];
    const grading = within(sidebar).getAllByRole('link', { name: /Chấm và duyệt bài/ })[0];
    expect(grading.getAttribute('aria-current')).toBe('page');
    expect(grading.getAttribute('href')).toBe('/instructor?tab=grading&as_instructor=gv-2');

    fireEvent.click(screen.getByRole('button', { name: /Tài khoản/ }));
    await waitFor(() => expect(screen.getByRole('link', { name: 'Sang khu quản trị' }).getAttribute('href')).toBe('/admin'));
  });

  it('frameV2 /instructor defaults to Việc của tôi (/instructor/attention), omits ops_week/admin rows and Đăng xuất next to Làm mới', async () => {
    render(<InstructorDashboard frameV2 />);
    await screen.findByRole('heading', { name: 'Việc của tôi' });
    await screen.findByText(/3 loại việc đang chờ/);

    expect(api.getWith).toHaveBeenCalledWith('/instructor/attention', undefined, { signal: expect.any(AbortSignal) });
    expect(api.get).toHaveBeenCalledTimes(0);
    expect(screen.queryByText('Vận hành tuần này · 7 ngày qua')).toBeNull();
    expect(screen.queryByRole('rowheader', { name: 'Đơn đăng ký' })).toBeNull();
    expect(screen.queryByRole('rowheader', { name: 'Sự cố' })).toBeNull();
    expect(screen.queryByRole('rowheader', { name: 'Phản hồi' })).toBeNull();
    expect(screen.queryByRole('rowheader', { name: 'Kỳ thi hôm nay' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Mở hồ sơ' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Làm mới' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Đăng xuất' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Mở lớp' }).getAttribute('href')).toBe('/instructor?tab=classes');
  });

  it('frameV2 keeps ?tab=students and ?as_instructor= banner on reload without Đăng xuất', async () => {
    auth.role = 'admin';
    nav.search = 'tab=students&as_instructor=gv-9';
    window.history.replaceState(null, '', '/instructor?tab=students&as_instructor=gv-9');
    render(<InstructorDashboard frameV2 />);

    await screen.findByRole('heading', { name: 'Học viên của tôi' });
    expect(screen.getByText('Trần Bình')).toBeTruthy();
    expect(screen.getByText(/Đang xem như giảng viên/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Thoát impersonation' }).getAttribute('href')).toBe('/admin/instructors');
    expect(screen.getByRole('button', { name: 'Làm mới' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Đăng xuất' })).toBeNull();
  });

  it('frameV2 /instructor/grade & /instructor/compare hide duplicate QuickSearch/ThemeToggle and return to /instructor?tab=grading', async () => {
    auth.role = 'admin';
    nav.pathname = '/instructor/grade';
    nav.search = 'essay_id=e1&as_instructor=gv-3';
    window.history.replaceState(null, '', '/instructor/grade?essay_id=e1&as_instructor=gv-3');
    const viewGrade = render(<InstructorGrade frameV2 />);
    await waitFor(() => expect(screen.getByRole('link', { name: /Hàng chờ chấm/ }).getAttribute('href')).toBe('/instructor?tab=grading&as_instructor=gv-3'));
    expect(screen.queryByRole('button', { name: /Tìm nhanh/ })).toBeNull();
    viewGrade.unmount();

    nav.pathname = '/instructor/compare';
    nav.search = 'essay_id=e1&as_instructor=gv-3';
    window.history.replaceState(null, '', '/instructor/compare?essay_id=e1&as_instructor=gv-3');
    render(<InstructorCompare frameV2 />);
    await waitFor(() => expect(screen.getByRole('link', { name: /Quay lại bài chấm/ }).getAttribute('href')).toBe('/instructor/grade?essay_id=e1&as_instructor=gv-3'));
    expect(screen.queryByRole('button', { name: /Tìm nhanh/ })).toBeNull();
  });

  it('three instructor layouts wrap AdminFrameLoader role="instructor" and add av-admin-frame-v2 + admin-todo-next.css only under ADMIN_FRAME_V2=1', async () => {
    const prev = process.env.ADMIN_FRAME_V2;
    try {
      const { default: InstructorLayout } = await import('@/app/(authed-instructor)/layout');
      const { default: GradeLayout } = await import('@/app/(authed-instructor-grade)/layout');
      const { default: CompareLayout } = await import('@/app/(authed-instructor-compare)/layout');

      delete process.env.ADMIN_FRAME_V2;
      const offMain = await InstructorLayout({ children: <p>X</p> });
      expect(offMain.props.bodyClass).toBe('av-page');
      expect(offMain.props.chrome).toBe('none');
      expect(offMain.props.pageStylesheets).toEqual(['/css/instructor-next.css']);

      process.env.ADMIN_FRAME_V2 = '1';
      const onMain = await InstructorLayout({ children: <p>X</p> });
      expect(onMain.props.bodyClass).toBe('av-page av-admin-frame-v2');
      expect(onMain.props.chrome).toBe('none');
      expect(onMain.props.pageStylesheets).toEqual(['/css/instructor-next.css', '/css/admin-todo-next.css']);
      expect(onMain.props.children.props.role).toBe('instructor');

      const onGrade = await GradeLayout({ children: <p>G</p> });
      expect(onGrade.props.bodyClass).toBe('av-page av-admin-frame-v2');
      expect(onGrade.props.children.props.role).toBe('instructor');

      const onCompare = await CompareLayout({ children: <p>C</p> });
      expect(onCompare.props.bodyClass).toBe('av-page av-admin-frame-v2');
      expect(onCompare.props.children.props.role).toBe('instructor');
    } finally {
      if (prev === undefined) delete process.env.ADMIN_FRAME_V2;
      else process.env.ADMIN_FRAME_V2 = prev;
    }
  });

  it('frameV2 hides enrollment-code panel and /instructor/codes fetch on classes/students tabs while legacy preserves them (FR-104)', async () => {
    nav.search = 'tab=classes';
    const viewV2 = render(<InstructorDashboard frameV2 />);
    await screen.findByRole('heading', { name: 'Lớp của tôi', level: 1 });
    expect(screen.queryByRole('heading', { name: 'Mã ghi danh học viên' })).toBeNull();
    expect(api.get.mock.calls.some(([path]) => String(path).includes('/instructor/codes'))).toBe(false);
    viewV2.unmount();

    api.get.mockClear();
    nav.search = '';
    render(<InstructorDashboard frameV2={false} />);
    await screen.findByRole('heading', { name: 'Học viên của tôi', level: 1 });
    fireEvent.click(screen.getByRole('button', { name: 'Lớp & Mã' }));
    await screen.findByRole('heading', { name: 'Lớp & Mã ghi danh', level: 1 });
    expect(screen.getByRole('heading', { name: 'Mã ghi danh học viên' })).toBeTruthy();
    expect(api.get.mock.calls.some(([path]) => String(path).includes('/instructor/codes'))).toBe(true);
  });

  it('InstructorTodo Làm mới updates AdminFrame sidebar grading badge and hides partial badge when speaking queue is unavailable', async () => {
    let writingCount = 3;
    let speakingPending: number | null = 2;
    api.getWith.mockImplementation((path: string) => {
      if (String(path).startsWith('/instructor/attention')) {
        return Promise.resolve({
          queues: {
            writing_review: { count: writingCount, oldest_at: null, overdue: false, error: false, unavailable: false, ai_failed: 0 },
            speaking_mock_pending: speakingPending === null
              ? { count: null, oldest_at: null, overdue: false, error: false, unavailable: true }
              : { count: speakingPending, oldest_at: null, overdue: false, error: false, unavailable: false },
            course_tests_awaiting_release: { count: 0, oldest_at: null, overdue: false, error: false, unavailable: false },
            assignments_overdue: { count: 0, oldest_at: null, overdue: false, error: false, unavailable: false },
            regrade_new: { count: 0, oldest_at: null, overdue: false, error: false, unavailable: false },
            care_due_today: { count: 0, oldest_at: null, overdue: false, error: false, unavailable: false },
            entitlements_expiring: { count: 0, oldest_at: null, overdue: false, error: false, unavailable: false },
          },
          classes_week: [],
          attention_learners: [],
          sources_failed: [],
          generated_at: '2026-12-03T07:00:00Z',
        });
      }
      return Promise.resolve({ items: [] });
    });

    render(<AdminFrame role="instructor"><InstructorDashboard frameV2 /></AdminFrame>);
    const sidebar = screen.getAllByRole('navigation', { name: 'Điều hướng giáo viên' })[0];
    await waitFor(() => {
      expect(within(sidebar).getAllByRole('link', { name: /Chấm và duyệt bài/ })[0].textContent).toContain('5');
    });
    const refreshBtn = await screen.findByRole('button', { name: 'Làm mới' });

    writingCount = 4;
    speakingPending = 4;
    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(within(sidebar).getAllByRole('link', { name: /Chấm và duyệt bài/ })[0].textContent).toContain('8');
    });

    speakingPending = null;
    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(within(sidebar).getAllByRole('link', { name: /Chấm và duyệt bài/ })[0].textContent).not.toContain('4');
    });
  });

  it('reloads InstructorDashboard when same-document ?as_instructor= query changes', async () => {
    auth.role = 'admin';
    nav.search = 'tab=students&as_instructor=gv-1';
    const { rerender } = render(<InstructorDashboard frameV2 />);
    await screen.findByText('Trần Bình');
    expect(api.get.mock.calls.some(([path]) => String(path) === '/instructor/students?as_instructor=gv-1')).toBe(true);

    api.get.mockClear();
    nav.search = 'tab=students&as_instructor=gv-2';
    rerender(<InstructorDashboard frameV2 />);
    await waitFor(() => {
      expect(api.get.mock.calls.some(([path]) => String(path) === '/instructor/students?as_instructor=gv-2')).toBe(true);
    });
    expect(screen.getByText(/Đang xem như giảng viên/)).toBeTruthy();
  });

  it('rejects blank and duplicate ?as_instructor= with data-instructor-scope-rejected="1" on /instructor/grade & /instructor/compare', async () => {
    auth.role = 'admin';
    for (const bad of ['essay_id=e1&as_instructor=', 'essay_id=e1&as_instructor=a&as_instructor=b']) {
      nav.search = bad;
      const g = render(<InstructorGrade frameV2 />);
      await waitFor(() => expect(document.querySelector('[data-instructor-scope-rejected="1"]')).toBeTruthy());
      g.unmount();

      const c = render(<InstructorCompare frameV2 />);
      await waitFor(() => expect(document.querySelector('[data-instructor-scope-rejected="1"]')).toBeTruthy());
      c.unmount();
    }
  });

  it('clears stale InstructorTodo rows on A -> B switch and guards AdminFrame badge against slow initial reads and failed refreshes', async () => {
    auth.role = 'admin';
    const payloadWith = (writing: number, speaking: number) => ({
      queues: {
        writing_review: { count: writing, oldest_at: null, overdue: false, error: false, unavailable: false, ai_failed: 0 },
        speaking_mock_pending: { count: speaking, oldest_at: null, overdue: false, error: false, unavailable: false },
        course_tests_awaiting_release: { count: 0, oldest_at: null, overdue: false, error: false, unavailable: false },
        assignments_overdue: { count: 0, oldest_at: null, overdue: false, error: false, unavailable: false },
        regrade_new: { count: 0, oldest_at: null, overdue: false, error: false, unavailable: false },
        care_due_today: { count: 0, oldest_at: null, overdue: false, error: false, unavailable: false },
        entitlements_expiring: { count: 0, oldest_at: null, overdue: false, error: false, unavailable: false },
      },
      classes_week: [],
      attention_learners: [{ ref: 'u-a', name: `Học viên (${writing})`, cohort: 'A', reasons: [{ code: 'r1', text: 'Cần chú ý' }] }],
      sources_failed: [],
      generated_at: '2026-12-03T07:00:00Z',
    });

    let releaseFrameInitial!: (v: unknown) => void;
    let attentionCalls = 0;
    let failNext = false;
    api.getWith.mockImplementation((path: string) => {
      if (String(path).startsWith('/instructor/attention')) {
        attentionCalls += 1;
        if (failNext) return Promise.reject(new Error('network down'));
        if (attentionCalls === 1) return new Promise((resolve) => { releaseFrameInitial = resolve; });
        if (attentionCalls === 2) return Promise.resolve(payloadWith(6, 1));
        if (String(path).includes('as_instructor=gv-2')) return new Promise(() => {});
        return Promise.resolve(payloadWith(2, 1));
      }
      return Promise.resolve({ items: [] });
    });

    nav.search = 'tab=today&as_instructor=gv-1';
    const { rerender } = render(<AdminFrame role="instructor"><InstructorDashboard frameV2 /></AdminFrame>);
    await screen.findByText('Học viên (6)');
    const sidebar = screen.getAllByRole('navigation', { name: 'Điều hướng giáo viên' })[0];
    expect(within(sidebar).getAllByRole('link', { name: /Chấm và duyệt bài/ })[0].textContent).toContain('7');

    // Slow initial AdminFrame fetch returning stale (1 + 0 = 1) must NOT overwrite fresher workspace count (7)
    await act(async () => { releaseFrameInitial(payloadWith(1, 0)); });
    expect(within(sidebar).getAllByRole('link', { name: /Chấm và duyệt bài/ })[0].textContent).toContain('7');

    // Failed refresh must clear stale badge counts
    failNext = true;
    fireEvent.click(await screen.findByRole('button', { name: 'Làm mới' }));
    await waitFor(() => {
      expect(within(sidebar).getAllByRole('link', { name: /Chấm và duyệt bài/ })[0].textContent).not.toContain('7');
    });
    failNext = false;

    // Switching gv-1 -> gv-2 while gv-2 is pending clears old rows and badge immediately
    nav.search = 'tab=today&as_instructor=gv-2';
    rerender(<AdminFrame role="instructor"><InstructorDashboard frameV2 /></AdminFrame>);
    expect(screen.queryByText('Học viên (6)')).toBeNull();
  });

  it('isolates in-flight assign mutation locks and banners across scope switch A -> B -> A and preserves unverified request_id', async () => {
    auth.role = 'admin';
    nav.pathname = '/instructor';
    nav.search = 'tab=assign&as_instructor=gv-1';
    const sentGives: Array<{ path: string; requestId: string }> = [];
    let resolveGiveA!: (v: unknown) => void;
    let resolveGiveB!: (v: unknown) => void;
    let giveCall = 0;

    api.post.mockImplementation((path: string, body: Record<string, unknown>) => {
      if (path.includes('/duplicates-preview')) return Promise.resolve({ duplicates: 0 });
      if (path.includes('/assignments/fan-out')) {
        giveCall += 1;
        sentGives.push({ path, requestId: String(body.request_id || '') });
        if (giveCall === 1) return new Promise((resolve) => { resolveGiveA = resolve; });
        if (giveCall === 2) return new Promise((resolve) => { resolveGiveB = resolve; });
        return Promise.resolve({ created: 1, existing_count: 0, member_count: 1 });
      }
      return Promise.resolve({ ok: true });
    });

    const { rerender } = render(<InstructorDashboard frameV2 />);
    await screen.findByRole('heading', { name: 'Giao một đề bài' });
    const giveCard = () => screen.getByRole('heading', { name: 'Giao một đề bài' }).closest('article') as HTMLElement;

    // Start give in scope gv-1 (remains pending).
    fireEvent.change(within(giveCard()).getByLabelText('Đề bài'), { target: { value: 'p1' } });
    fireEvent.change(within(giveCard()).getByLabelText('Lớp'), { target: { value: 'c1' } });
    fireEvent.click(within(giveCard()).getByRole('button', { name: 'Giao bài' }));
    await waitFor(() => { expect(sentGives).toHaveLength(1); });
    const reqIdA = sentGives[0].requestId;
    expect(reqIdA.length).toBeGreaterThan(0);

    // Switch to scope gv-2 while gv-1 give is still in flight; gv-2 must be unlocked to start its own give.
    nav.search = 'tab=assign&as_instructor=gv-2';
    rerender(<InstructorDashboard frameV2 />);
    await waitFor(() => {
      expect((within(giveCard()).getByRole('button', { name: 'Giao bài' }) as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.change(within(giveCard()).getByLabelText('Đề bài'), { target: { value: 'p1' } });
    fireEvent.change(within(giveCard()).getByLabelText('Lớp'), { target: { value: 'c1' } });
    fireEvent.click(within(giveCard()).getByRole('button', { name: 'Giao bài' }));
    await waitFor(() => { expect(sentGives).toHaveLength(2); });
    const reqIdB = sentGives[1].requestId;
    expect(reqIdB).not.toBe(reqIdA);
    expect((within(giveCard()).getByRole('button', { name: 'Đang giao…' }) as HTMLButtonElement).disabled).toBe(true);

    // Stale A response settles while B is STILL pending: must NOT unlock B or show A's banner on B.
    await act(async () => {
      resolveGiveA({ created: 1, existing_count: 0, member_count: 1 });
      await Promise.resolve();
    });
    expect((within(giveCard()).getByRole('button', { name: 'Đang giao…' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('status')).toBeNull();

    // Now B settles cleanly: B unlocks and displays its banner.
    await act(async () => {
      resolveGiveB({ created: 1, existing_count: 0, member_count: 1 });
      await Promise.resolve();
    });
    await screen.findByRole('status');

    // Returning to gv-1 and re-submitting the unverified give MUST reuse reqIdA.
    nav.search = 'tab=assign&as_instructor=gv-1';
    rerender(<InstructorDashboard frameV2 />);
    await waitFor(() => {
      expect((within(giveCard()).getByRole('button', { name: 'Giao bài' }) as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.change(within(giveCard()).getByLabelText('Đề bài'), { target: { value: 'p1' } });
    fireEvent.change(within(giveCard()).getByLabelText('Lớp'), { target: { value: 'c1' } });
    fireEvent.click(within(giveCard()).getByRole('button', { name: 'Giao bài' }));
    await waitFor(() => { expect(sentGives).toHaveLength(3); });
    expect(sentGives[2].requestId).toBe(reqIdA);
  });

  it('recovers cleanly from invalid ?as_instructor= back to valid /instructor?tab=students without getting stuck on error', async () => {
    nav.search = 'tab=students';
    const { rerender } = render(<InstructorDashboard frameV2 />);
    await screen.findByText('Trần Bình');

    // Switch to invalid blank ?as_instructor= -> shows error.
    nav.search = 'tab=students&as_instructor=';
    rerender(<InstructorDashboard frameV2 />);
    expect((await screen.findByRole('alert')).textContent).toContain('URL có as_instructor trống');

    // Recover back to valid unscoped /instructor?tab=students -> reloads and clears error.
    nav.search = 'tab=students';
    rerender(<InstructorDashboard frameV2 />);
    await screen.findByText('Trần Bình');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('clears stale AdminFrame attention counts and profileRole immediately on accountId change while new reads stay pending', async () => {
    auth.userId = 'u-admin-1';
    auth.role = 'admin';
    let holdNewAccount = false;
    api.getWith.mockImplementation((path: string) => {
      if (String(path).startsWith('/instructor/attention')) {
        if (holdNewAccount) return new Promise(() => {});
        return Promise.resolve(attentionPayload());
      }
      return Promise.resolve({});
    });

    const { rerender } = render(<AdminFrame role="instructor"><p>Shell</p></AdminFrame>);
    const sidebar = screen.getAllByRole('navigation', { name: 'Điều hướng giáo viên' })[0];
    await waitFor(() => {
      expect(within(sidebar).getAllByRole('link', { name: /Chấm và duyệt bài/ })[0].textContent).toContain('5');
    });
    fireEvent.click(screen.getByRole('button', { name: /Tài khoản/ }));
    await waitFor(() => expect(screen.getByRole('link', { name: 'Sang khu quản trị' })).toBeTruthy());

    // Switch accountId while new attention/profile requests stay pending -> stale badge & admin link disappear immediately.
    holdNewAccount = true;
    auth.userId = 'u-teacher-2';
    auth.role = 'instructor';
    rerender(<AdminFrame role="instructor"><p>Shell</p></AdminFrame>);
    const nextSidebar = screen.getAllByRole('navigation', { name: 'Điều hướng giáo viên' })[0];
    expect(within(nextSidebar).getAllByRole('link', { name: /Chấm và duyệt bài/ })[0].textContent).not.toContain('5');
    fireEvent.click(screen.getByRole('button', { name: /Tài khoản/ }));
    expect(screen.queryByRole('link', { name: 'Sang khu quản trị' })).toBeNull();
  });
});
