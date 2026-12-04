import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  params: new URLSearchParams({ essay_id: 'essay-1', from: 'queue' }),
  push: vi.fn(),
  replace: vi.fn(),
  redirect: vi.fn((url: string) => {
    const error = new Error(`NEXT_REDIRECT:${url}`);
    (error as any).url = url;
    throw error;
  }),
  locationHref: '',
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => nav.params,
  useRouter: () => ({ push: nav.push, replace: nav.replace }),
  redirect: nav.redirect,
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@example.test' }),
}));

vi.mock('@/lib/admin-writing-queue-api', () => ({
  getAdminWritingQueuePage: vi.fn(),
}));

vi.mock('@/lib/admin-cohorts-api', () => ({
  getAdminCohorts: vi.fn(),
}));

import AdminWritingInstructorQueuePage from '@/app/(authed-admin-writing-instructor-queue)/admin/writing/instructor-queue/page';
import AdminWritingStatusPage from '@/app/(authed-admin-writing-status)/admin/writing/status/page';
import { AdminWritingQueue } from '@/app/(authed-admin-writing-queue)/admin/writing/queue/admin-writing-queue';
import { AdminWritingGradeBehavior } from '@/app/(authed-admin-writing-grade)/admin/writing/grade/writing-grade-behavior';
import { getAdminCohorts } from '@/lib/admin-cohorts-api';
import { getAdminWritingQueuePage } from '@/lib/admin-writing-queue-api';

const BASE_ESSAY = {
  id: 'essay-1',
  status: 'reviewed',
  task_type: 'task2',
  grading_tier: 'standard',
  analysis_level: 3,
  essay_text: 'Sample IELTS Writing Task 2 essay.',
  created_at: '2026-12-03T08:00:00Z',
  student: { full_name: 'Nguyễn Minh Anh', student_code: 'AV-01' },
  feedback: {
    overall_band_score: 6.5,
    feedback_json: { overallBandScoreSummary: 'Good coherence.' },
  },
  learner_summary: {
    recent_bands: [5.5, 6.0, 6.5],
    target_band: 7.0,
    top_recurring_error: { mistake_type: 'Article usage', essays: 3 },
    profile_href: '/admin/learners/u-u1',
  },
};

function stubLocation() {
  nav.locationHref = '';
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      get href() { return nav.locationHref; },
      set href(next: string) { nav.locationHref = String(next); },
    },
  });
}

beforeEach(() => {
  const runtime = { window: {} as { WritingRenderers?: unknown } };
  runInNewContext(readFileSync(resolve(process.cwd(), 'public/js/writing-renderers.js'), 'utf8'), runtime);
  Object.defineProperty(window, 'WritingRenderers', { configurable: true, value: runtime.window.WritingRenderers });
  Object.defineProperty(window, 'showToast', { configurable: true, value: vi.fn() });
  sessionStorage.clear();
  nav.push.mockReset();
  nav.replace.mockReset();
  nav.redirect.mockClear();
  stubLocation();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('G09-T17 server redirects (FR-060, FR-061)', () => {
  it('redirects /admin/writing/instructor-queue bookmarks to /admin/writing/queue', async () => {
    await expect(
      AdminWritingInstructorQueuePage({
        searchParams: Promise.resolve({ embed: '1', mocklane: '1', cohort_id: 'c1', q: 'Lan' }),
      }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/writing/queue?mocklane=1&cohort_id=c1&review_view=all_active&embed=1&q=Lan');

    await expect(
      AdminWritingInstructorQueuePage({
        searchParams: Promise.resolve({ view: 'delivered', cohort_id: 'c1', q: 'Lan' }),
      }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/writing/queue?status=delivered&cohort_id=c1&review_view=delivered&q=Lan');

    await expect(
      AdminWritingInstructorQueuePage({
        searchParams: Promise.resolve({ view: 'all_active' }),
      }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/writing/queue?status=all&review_view=all_active');

    await expect(
      AdminWritingInstructorQueuePage({
        searchParams: Promise.resolve({ cohort_id: 'c1', q: 'Lan' }),
      }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/writing/queue?status=all&cohort_id=c1&review_view=all_active&q=Lan');

    await expect(
      AdminWritingInstructorQueuePage({
        searchParams: Promise.resolve({ view: 'queued', cohort_id: 'c1' }),
      }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/writing/queue?status=all&cohort_id=c1&review_view=queued');

    await expect(
      AdminWritingInstructorQueuePage({
        searchParams: Promise.resolve({ view: 'my_claims' }),
      }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/writing/queue?status=all&review_view=my_claims');

    await expect(
      AdminWritingInstructorQueuePage({
        searchParams: Promise.resolve({ view: 'my_claims', mocklane: '1', embed: '1' }),
      }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/writing/queue?mocklane=1&review_view=my_claims&embed=1');
  });

  it('redirects /admin/writing/status bookmarks to /admin/writing/grade?panel=status and guards missing id', async () => {
    await expect(
      AdminWritingStatusPage({
        searchParams: Promise.resolve({ essay_id: 'e-9', from: 'queue', cohort_id: 'c1' }),
      }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/writing/grade?essay_id=e-9&panel=status&from=queue&cohort_id=c1');

    await expect(
      AdminWritingStatusPage({
        searchParams: Promise.resolve({ essay_id: 'e-9', from: 'instructor', view: 'my_claims', cohort_id: 'c1' }),
      }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/writing/grade?essay_id=e-9&panel=status&from=instructor&view=my_claims&cohort_id=c1');

    await expect(
      AdminWritingStatusPage({
        searchParams: Promise.resolve({}),
      }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/writing/queue?status=grading&notice=lien-ket-thieu');
  });
});

describe('G09-T17 unified queue UI (FR-060, FR-064, FR-066, FR-068, FR-069)', () => {
  it('renders Vietnamese counter, default next_lesson sort, plain claim controls, and hides mock deliver', async () => {
    nav.params = new URLSearchParams({ status: 'reviewed' });
    (getAdminCohorts as any).mockResolvedValue({ cohorts: [{ id: 'c1', name: 'Lớp T3-T5' }] });
    (getAdminWritingQueuePage as any).mockResolvedValue({
      items: [
        {
          id: 'e-regular',
          student_id: 's1',
          student_full_name: 'Lê Minh',
          student_code: 'AV-02',
          task_type: 'task2',
          status: 'reviewed',
          analysis_level: 3,
          selected_model: 'gpt-5',
          word_count: 270,
          created_at: '2026-12-03T06:00:00Z',
          waited_from: '2026-12-03T06:00:00Z',
          next_lesson_date: '2026-12-03',
          overdue: false,
          band: 6.5,
          cohort: { id: 'c1', name: 'Lớp T3-T5' },
          review: { id: 'rev-1', status: 'queued', claimed_by: null, claimed_by_name: null },
        },
        {
          id: 'e-mock',
          student_id: 's2',
          student_full_name: 'Trần Hà',
          student_code: 'AV-03',
          task_type: 'task2',
          status: 'reviewed',
          analysis_level: 3,
          selected_model: 'gpt-5',
          word_count: 260,
          created_at: '2026-12-03T06:00:00Z',
          sitting_id: 'sit-1',
        },
      ],
      total: 2,
      total_complete: true,
      limit: 25,
      offset: 0,
      remaining: 11,
      remaining_today_classes: 4,
      overdue_hours: 24,
    });
    const post = vi.fn().mockResolvedValue({ id: 'rev-1', status: 'claimed' });
    Object.defineProperty(window, 'api', { configurable: true, value: { post, get: vi.fn() } });

    render(<AdminWritingQueue />);

    expect(await screen.findByRole('heading', { name: 'Bài chờ duyệt' })).toBeTruthy();
    expect(screen.getByText(/còn 11 bài · 4 bài của lớp học hôm nay/)).toBeTruthy();
    const sentQuery = (getAdminWritingQueuePage as any).mock.calls[0]?.[0] as URLSearchParams;
    expect(sentQuery.get('sort')).toBe('next_lesson');
    expect(screen.getByRole('button', { name: 'Nhận chấm' })).toBeTruthy();
    expect(screen.queryByText(/Claim atomic|Release claim|Hàng đợi Instructor/)).toBeNull();

    // Regular reviewed row gets selection checkbox, mock row does not (FR-069).
    expect(screen.getByRole('checkbox', { name: 'Chọn bài của Lê Minh' })).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: 'Chọn bài của Trần Hà' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Nhận chấm' }));
    await waitFor(() => {
      expect(post).toHaveBeenCalledWith('/admin/instructor/reviews/rev-1/claim', {});
    });
  });

  it('requires truthful readback ownership on claim/release and surfaces error if readback fails or stays unclaimed', async () => {
    nav.params = new URLSearchParams();
    (getAdminCohorts as any).mockResolvedValue({ cohorts: [] });
    const baseRow = {
      id: 'essay-1', student_id: 'stu-1', student_full_name: 'Lê Minh', student_code: 'S1',
      task_type: 'task2', status: 'graded', analysis_level: 3, selected_model: 'gemini-2.5-pro',
      word_count: 280, created_at: '2026-12-03T07:00:00Z',
      review: { id: 'rev-1', status: 'queued', claimed_by: null, claimed_by_name: null, claimed_at: null },
    };
    (getAdminWritingQueuePage as any).mockResolvedValue({
      items: [baseRow], total: 1, total_complete: true, limit: 25, offset: 0, remaining: 1, remaining_today_classes: 0, overdue_hours: 24,
    });
    const post = vi.fn().mockResolvedValue({ id: 'rev-1', status: 'claimed' });
    let readCall = 0;
    const get = vi.fn(async (url: string) => {
      if (!url.includes('/admin/instructor/queue')) throw new Error(`unexpected ${url}`);
      readCall += 1;
      if (readCall === 1) throw new Error('network error');
      return [{
        review: {
          id: 'rev-1', essay_id: 'essay-1', status: 'queued', claimed_by: null,
          claimed_at: null, delivered_at: null, instructor_note: null,
          created_at: '2026-12-03T07:00:00Z', updated_at: '2026-12-03T07:01:00Z',
        },
        essay_id: 'essay-1', student_email: 'minh@example.com', student_level: 3,
        task_type: 'task2', submitted_at: '2026-12-03T07:00:00Z', age_hours: 1, is_overdue: false,
      }];
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { post, get } });

    render(<AdminWritingQueue />);
    fireEvent.click(await screen.findByRole('button', { name: 'Nhận chấm' }));
    expect(await screen.findByText(/chưa đọc lại được trạng thái/i)).toBeTruthy();
    expect(screen.queryByText('Đã nhận chấm bài này.')).toBeNull();
    expect((screen.getByRole('button', { name: 'Nhận chấm' }) as HTMLButtonElement).disabled).toBe(true);

    // Refresh clears the stale-row lock; if readback still lacks claimed ownership, refuse success.
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Nhận chấm' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Nhận chấm' }));
    expect(await screen.findByText(/chưa xác nhận quyền nhận chấm/i)).toBeTruthy();
    expect(screen.queryByText('Đã nhận chấm bài này.')).toBeNull();
  });
});

describe('G09-T17 grade workspace enhancements (FR-061, FR-065, FR-067, FR-069)', () => {
  it('renders learner strip, counter, inline status panel, Ctrl+Enter deliver+next, and J/K shortcuts', async () => {
    nav.params = new URLSearchParams({ essay_id: 'essay-1', from: 'queue', panel: 'status' });
    sessionStorage.setItem('gradeQueue', JSON.stringify({
      accountId: 'admin-1',
      contextKey: '',
      ids: ['essay-0', 'essay-1', 'essay-2'],
      i: 1,
      remaining: 7,
      remainingTodayClasses: 2,
    }));

    const get = vi.fn(async (url: string) => {
      if (url.includes('/status')) {
        return {
          essay_id: 'essay-1', status: 'reviewed', error_message: null, eta_seconds: 60,
          grading_tier: 'standard', created_at: '2026-12-03T08:00:00Z',
          attempt_count: 1, max_attempts: 3, attempt_failures: 0, last_failure: null,
        };
      }
      if (url.includes('/essay-queue')) {
        return { items: [], total: 0, remaining: 7, remaining_today_classes: 2 };
      }
      return BASE_ESSAY;
    });
    const post = vi.fn().mockResolvedValue({ status: 'delivered' });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });

    render(<AdminWritingGradeBehavior />);

    expect(await screen.findByText(/5\.5 → 6 → 6\.5|5\.5 → 6\.0 → 6\.5/)).toBeTruthy();
    expect(screen.getByText(/còn 7 bài · 2 bài của lớp học hôm nay/)).toBeTruthy();
    expect(screen.getByText(/Article usage \(3 bài\)/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Hồ sơ học viên ↗' }).getAttribute('href')).toBe('/admin/learners/u-u1');
    expect(await screen.findByText('Nhận xét đã được duyệt')).toBeTruthy();

    // Typing J or pressing Ctrl+Enter inside an input or modal dialog must NOT navigate or deliver.
    const ratingInput = document.createElement('input');
    document.body.appendChild(ratingInput);
    fireEvent.keyDown(ratingInput, { key: 'j' });
    await act(async () => {
      fireEvent.keyDown(ratingInput, { key: 'Enter', ctrlKey: true });
    });
    expect(nav.locationHref).toBe('');
    expect(post).not.toHaveBeenCalled();
    ratingInput.remove();

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const dialogBtn = document.createElement('button');
    dialog.appendChild(dialogBtn);
    document.body.appendChild(dialog);
    await act(async () => {
      fireEvent.keyDown(dialogBtn, { key: 'Enter', ctrlKey: true });
    });
    expect(nav.locationHref).toBe('');
    expect(post).not.toHaveBeenCalled();
    dialog.remove();

    // Pressing J on window moves to essay-2; K moves to essay-0.
    fireEvent.keyDown(window, { key: 'j' });
    expect(nav.locationHref).toBe('/admin/writing/grade?essay_id=essay-2&from=queue');
    nav.locationHref = '';
    fireEvent.keyDown(window, { key: 'k' });
    expect(nav.locationHref).toBe('/admin/writing/grade?essay_id=essay-0&from=queue');

    // Ctrl+Enter while regrade modal is open must NOT deliver or confirm.
    nav.locationHref = '';
    confirmSpy.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '🔄 Chấm lại' }));
    await act(async () => {
      fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true });
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Hủy' }));

    // Ctrl+Enter delivers immediately WITHOUT window.confirm and navigates to essay-2 (FR-065 / Q19).
    confirmSpy.mockClear();
    await act(async () => {
      fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true });
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith('/admin/writing/essays/essay-1/mark-delivered', {
      method: 'google_docs_paste',
      hide_subbands: false,
    });
    expect(nav.locationHref).toBe('/admin/writing/grade?essay_id=essay-2&from=queue');
  });

  it('refreshes grade workspace immediately when initial detail is pending and first status response is terminal', async () => {
    nav.params = new URLSearchParams({ essay_id: 'essay-race', from: 'queue' });
    let detailCalls = 0;
    const get = vi.fn(async (url: string) => {
      if (url.includes('/status')) {
        return {
          essay_id: 'essay-race', status: 'graded', error_message: null, eta_seconds: 60,
          grading_tier: 'standard', created_at: '2026-12-03T08:00:00Z',
          attempt_count: 1, max_attempts: 3, attempt_failures: 0, last_failure: null,
        };
      }
      detailCalls += 1;
      if (detailCalls === 1) {
        return { ...BASE_ESSAY, id: 'essay-race', status: 'pending', feedback: null };
      }
      return { ...BASE_ESSAY, id: 'essay-race', status: 'graded' };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    render(<AdminWritingGradeBehavior />);

    expect(await screen.findByText('Good coherence.')).toBeTruthy();
    expect(detailCalls).toBeGreaterThanOrEqual(2);
  });

  it('preserves explicit sort=recent and resolves mock_exam_id without mocklane=1', async () => {
    nav.params = new URLSearchParams({ mock_exam_id: 'exam-99' });
    (getAdminCohorts as any).mockResolvedValue({ cohorts: [] });
    (getAdminWritingQueuePage as any).mockResolvedValue({
      items: [], total: 0, total_complete: true, limit: 25, offset: 0,
      remaining: 0, remaining_today_classes: 0, overdue_hours: 24,
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { post: vi.fn(), get: vi.fn() } });

    render(<AdminWritingQueue />);

    await waitFor(() => {
      expect(getAdminWritingQueuePage).toHaveBeenCalled();
    });
    const sent = (getAdminWritingQueuePage as any).mock.calls.at(-1)?.[0] as URLSearchParams;
    expect(sent.get('mock')).toBe('true');
    expect(sent.get('mock_exam_id')).toBe('exam-99');

    fireEvent.change(screen.getByLabelText('Sắp xếp'), { target: { value: 'recent' } });
    expect(nav.push).toHaveBeenLastCalledWith('/admin/writing/queue?mocklane=1&mock_exam_id=exam-99&sort=recent', { scroll: false });

    fireEvent.click(screen.getByRole('button', { name: /^Cần duyệt/ }));
    expect(nav.push).toHaveBeenLastCalledWith('/admin/writing/queue?sort=next_lesson', { scroll: false });

    fireEvent.click(screen.getByRole('button', { name: /^Tất cả/ }));
    expect(nav.push).toHaveBeenLastCalledWith('/admin/writing/queue?status=all&sort=next_lesson', { scroll: false });
  });

  it('hides manual/revoke deliver controls on mock essays and renders empty learner fallbacks (FR-067, FR-069)', async () => {
    nav.params = new URLSearchParams({ essay_id: 'essay-mock', from: 'queue', mocklane: '1' });
    const get = vi.fn(async (url: string) => {
      if (url.includes('/essay-queue')) return { items: [], total: 0, remaining: 1, remaining_today_classes: 0 };
      return {
        ...BASE_ESSAY,
        id: 'essay-mock',
        sitting_id: 'sit-1',
        status: 'delivered',
        learner_summary: {
          recent_bands: [],
          target_band: null,
          top_recurring_error: null,
          profile_href: null,
        },
      };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    render(<AdminWritingGradeBehavior />);

    expect(await screen.findByText('chưa có bài')).toBeTruthy();
    expect(screen.getByText('mục tiêu chưa đặt')).toBeTruthy();
    expect(screen.getByText('Thi thử')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '✓ Trả bài cho học viên' })).toBeNull();
    expect(screen.queryByRole('button', { name: '↩ Thu hồi bài' })).toBeNull();
    expect(document.querySelector('#hide-subbands-wrap')).toBeNull();
  });

  it('keeps J/K/Ctrl+Enter active when lightbox dialog has hidden class, forwards instructor note on Ctrl+Enter, and updates queue counter after deliver', async () => {
    nav.params = new URLSearchParams({ essay_id: 'essay-inst', from: 'queue' });
    sessionStorage.setItem('gradeQueue', JSON.stringify({
      accountId: 'admin-1', contextKey: '', ids: ['essay-inst', 'essay-next'], i: 0,
      remaining: 7, remainingTodayClasses: 2,
    }));
    let deliverCount = 0;
    const get = vi.fn(async (url: string) => {
      if (url.includes('/admin/instructor/queue')) {
        return [{ review: { id: 'rev-inst', status: 'claimed', claimed_by: 'admin-1', claimed_at: '2026-12-03T07:00:00Z', instructor_note: 'Keep working on cohesion' } }];
      }
      if (url.includes('/essay-queue')) {
        return { items: [], total: 0, remaining: deliverCount > 0 ? 6 : 7, remaining_today_classes: deliverCount > 0 ? 1 : 2 };
      }
      return {
        ...BASE_ESSAY,
        id: 'essay-inst',
        grading_tier: 'instructor',
        status: 'reviewed',
        instructor_note: 'Keep working on cohesion',
      };
    });
    const post = vi.fn(async () => { deliverCount += 1; return { status: 'delivered' }; });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });

    render(<AdminWritingGradeBehavior />);
    expect(await screen.findByText(/còn 7 bài · 2 bài của lớp học hôm nay/)).toBeTruthy();

    // Closed image lightbox leaves .av-lightbox.hidden[role="dialog"] in DOM; shortcuts must still work.
    const lightbox = document.createElement('div');
    lightbox.className = 'av-lightbox hidden';
    lightbox.setAttribute('role', 'dialog');
    lightbox.setAttribute('aria-modal', 'true');
    document.body.appendChild(lightbox);

    fireEvent.keyDown(window, { key: 'j' });
    expect(nav.locationHref).toBe('/admin/writing/grade?essay_id=essay-next&from=queue');
    nav.locationHref = '';

    const noteInput = screen.getByLabelText('Tin nhắn cho học viên (tùy chọn)') as HTMLTextAreaElement;
    noteInput.focus();
    fireEvent.change(noteInput, { target: { value: 'Updated note for student' } });
    // Plain J inside focused note input must not navigate, while Ctrl+Enter submits note and advances (FR-065).
    fireEvent.keyDown(noteInput, { key: 'j' });
    expect(nav.locationHref).toBe('');
    await act(async () => {
      fireEvent.keyDown(noteInput, { key: 'Enter', ctrlKey: true });
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith('/admin/instructor/reviews/rev-inst/deliver', { instructor_note: 'Updated note for student' });
    expect(JSON.parse(sessionStorage.getItem('gradeQueue') || '{}').remaining).toBe(6);
    expect(nav.locationHref).toBe('/admin/writing/grade?essay_id=essay-next&from=queue');
    lightbox.remove();
  });

  it('refreshes #grade-queue-count in place after standard deliver and hides instructor deliver button on mock essays', async () => {
    nav.params = new URLSearchParams({ essay_id: 'essay-std', from: 'queue' });
    sessionStorage.setItem('gradeQueue', JSON.stringify({
      accountId: 'admin-1', contextKey: '', ids: ['essay-std', 'essay-next'], i: 0,
      remaining: 5, remainingTodayClasses: 2,
    }));
    const get = vi.fn(async (url: string) => {
      if (url.includes('/essay-queue')) return { items: [], total: 0, remaining: 4, remaining_today_classes: 1 };
      return { ...BASE_ESSAY, id: 'essay-std', status: 'reviewed' };
    });
    const post = vi.fn().mockResolvedValue({ status: 'delivered' });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });

    const { unmount } = render(<AdminWritingGradeBehavior />);
    expect(await screen.findByText(/còn 5 bài · 2 bài của lớp học hôm nay/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '✓ Trả bài cho học viên' }));
    expect(await screen.findByText(/còn 4 bài · 1 bài của lớp học hôm nay/)).toBeTruthy();
    unmount();

    // Mock essay with claimed instructor review must expose ZERO manual deliver buttons (M5).
    nav.params = new URLSearchParams({ essay_id: 'essay-mock-inst', from: 'queue', mocklane: '1' });
    const mockGet = vi.fn(async (url: string) => {
      if (url.includes('/admin/instructor/queue')) {
        return [{ review: { id: 'rev-mock', status: 'claimed', claimed_by: 'admin-1', claimed_at: '2026-12-03T07:00:00Z' } }];
      }
      if (url.includes('/essay-queue')) return { items: [], total: 0, remaining: 1, remaining_today_classes: 0 };
      return {
        ...BASE_ESSAY,
        id: 'essay-mock-inst',
        sitting_id: 'sit-9',
        grading_tier: 'instructor',
        status: 'reviewed',
      };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get: mockGet, post: vi.fn() } });
    render(<AdminWritingGradeBehavior />);
    expect(await screen.findByText('🟢 Bạn đang giữ bài này')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Trả bài cho học viên/ })).toBeNull();
    expect(screen.getByRole('button', { name: '↩ Thả bài' })).toBeTruthy();
  });

  it('shows accessible failed alert fallback in WritingStatusPanel when error_message is empty', async () => {
    nav.params = new URLSearchParams({ essay_id: 'essay-fail-empty', from: 'queue', panel: 'status' });
    const get = vi.fn(async (url: string) => {
      if (url.includes('/status')) {
        return {
          essay_id: 'essay-fail-empty', status: 'failed', error_message: null, eta_seconds: 60,
          grading_tier: 'standard', created_at: '2026-12-03T08:00:00Z',
          attempt_count: 3, max_attempts: 3, attempt_failures: 3, last_failure: null,
        };
      }
      return { ...BASE_ESSAY, id: 'essay-fail-empty', status: 'failed', feedback: null };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });
    render(<AdminWritingGradeBehavior />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/chưa có chi tiết lỗi/i);
  });

  it('refuses false claim/release success when canonical readback is missing or lacks expected state', async () => {
    nav.params = new URLSearchParams();
    (getAdminCohorts as any).mockResolvedValue({ cohorts: [] });
    const baseRow = {
      id: 'essay-1', student_id: 'stu-1', student_full_name: 'Lê Minh', student_code: 'S1',
      task_type: 'task2', status: 'graded', analysis_level: 3, selected_model: 'gemini-2.5-pro',
      word_count: 280, created_at: '2026-12-03T07:00:00Z',
      review: { id: 'rev-1', status: 'claimed', claimed_by: 'admin-1', claimed_by_name: 'Admin 1', claimed_at: '2026-12-03T07:05:00Z' },
    };
    (getAdminWritingQueuePage as any).mockResolvedValue({
      items: [baseRow], total: 1, total_complete: true, limit: 25, offset: 0, remaining: 1, remaining_today_classes: 0, overdue_hours: 24,
    });
    const post = vi.fn().mockResolvedValue({ id: 'rev-1', status: 'queued' });
    let readCall = 0;
    const get = vi.fn(async (url: string) => {
      if (!url.includes('/admin/instructor/queue')) throw new Error(`unexpected ${url}`);
      readCall += 1;
      if (readCall === 1) return [];
      return [{
        review: {
          id: 'rev-1', essay_id: 'essay-1', status: 'claimed', claimed_by: 'admin-1',
          claimed_at: '2026-12-03T07:05:00Z', delivered_at: null, instructor_note: null,
          created_at: '2026-12-03T07:00:00Z', updated_at: '2026-12-03T07:06:00Z',
        },
        essay_id: 'essay-1', student_email: 'minh@example.com', student_level: 3,
        task_type: 'task2', submitted_at: '2026-12-03T07:00:00Z', age_hours: 1, is_overdue: false,
      }];
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { post, get } });

    render(<AdminWritingQueue />);
    fireEvent.click(await screen.findByRole('button', { name: 'Thả bài' }));
    expect(await screen.findByText(/chưa đọc lại được trạng thái/i)).toBeTruthy();
    expect(screen.queryByText('Đã trả bài về hàng chờ.')).toBeNull();
    expect((screen.getByRole('button', { name: 'Thả bài' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Thả bài' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Thả bài' }));
    expect(await screen.findByText(/chưa xác nhận bài đã được thả về hàng chờ/i)).toBeTruthy();
    expect(screen.queryByText('Đã trả bài về hàng chờ.')).toBeNull();
  });

  it('clears stale session queue counts when /essay-queue refresh fails after deliver', async () => {
    nav.params = new URLSearchParams({ essay_id: 'essay-std', from: 'queue' });
    sessionStorage.setItem('gradeQueue', JSON.stringify({
      accountId: 'admin-1', contextKey: '', ids: ['essay-std', 'essay-next'], i: 0,
      remaining: 5, remainingTodayClasses: 2,
    }));
    const get = vi.fn(async (url: string) => {
      if (url.includes('/essay-queue')) throw new Error('queue refresh timeout');
      return { ...BASE_ESSAY, id: 'essay-std', status: 'reviewed' };
    });
    const post = vi.fn().mockResolvedValue({ status: 'delivered' });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });

    render(<AdminWritingGradeBehavior />);
    expect(await screen.findByText(/còn 5 bài · 2 bài của lớp học hôm nay/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '✓ Trả bài cho học viên' }));
    });
    await waitFor(() => {
      expect(screen.getByText('Đã trả bài cho học viên.')).toBeTruthy();
    });
    expect(screen.queryByText(/còn \d+ bài · \d+ bài của lớp học hôm nay/)).toBeNull();
    const stored = JSON.parse(sessionStorage.getItem('gradeQueue') || '{}');
    expect(stored.remaining).toBeUndefined();
    expect(stored.remainingTodayClasses).toBeUndefined();
  });

  it('does not infer overdue badges from assignment deadline when SLA threshold is unavailable', async () => {
    nav.params = new URLSearchParams({ status: 'graded' });
    (getAdminCohorts as any).mockResolvedValue({ cohorts: [] });
    (getAdminWritingQueuePage as any).mockResolvedValue({
      items: [{
        id: 'essay-no-threshold',
        student_id: 'stu-1',
        student_full_name: 'Lê Minh',
        student_code: 'S1',
        task_type: 'task2',
        status: 'graded',
        analysis_level: 3,
        selected_model: 'gemini-2.5-pro',
        word_count: 280,
        created_at: '2026-12-03T07:00:00Z',
        deadline: '2020-01-01T00:00:00Z',
        overdue: null,
        review: null,
      }],
      total: 1,
      total_complete: true,
      limit: 25,
      offset: 0,
      remaining: 1,
      remaining_today_classes: 0,
      overdue_hours: null,
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { post: vi.fn(), get: vi.fn() } });

    render(<AdminWritingQueue />);
    expect(await screen.findByText('Lê Minh')).toBeTruthy();
    expect(screen.queryByText(/Quá hạn/)).toBeNull();
  });

  it('sends review_view from unified queue URL and clears it when switching tabs', async () => {
    nav.params = new URLSearchParams({ status: 'all', review_view: 'my_claims' });
    (getAdminCohorts as any).mockResolvedValue({ cohorts: [] });
    (getAdminWritingQueuePage as any).mockClear();
    (getAdminWritingQueuePage as any).mockResolvedValue({
      items: [],
      total: 0,
      total_complete: true,
      limit: 25,
      offset: 0,
      remaining: 0,
      remaining_today_classes: 0,
      overdue_hours: 48,
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { post: vi.fn(), get: vi.fn() } });

    render(<AdminWritingQueue />);
    expect(await screen.findByRole('heading', { name: /Bài bạn đang giữ/ })).toBeTruthy();
    const sentQuery = (getAdminWritingQueuePage as any).mock.calls[0]?.[0] as URLSearchParams;
    expect(sentQuery.get('review_view')).toBe('my_claims');
    expect(sentQuery.has('status')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: /Chờ trả/ }));
    expect(nav.push).toHaveBeenCalled();
    const pushedUrl = String(nav.push.mock.calls.at(-1)?.[0] || '');
    expect(pushedUrl).toContain('status=reviewed');
    expect(pushedUrl).not.toContain('review_view=');
  });

  it('confirms claim in queued and release in my_claims via canonical readback even after row leaves filtered page', async () => {
    (getAdminCohorts as any).mockResolvedValue({ cohorts: [] });
    const queuedRow = {
      id: 'essay-q1', student_id: 'stu-1', student_full_name: 'Lê Minh', student_code: 'S1',
      task_type: 'task2', status: 'graded', analysis_level: 3, selected_model: 'gemini-2.5-pro',
      word_count: 280, created_at: '2026-12-03T07:00:00Z',
      review: { id: 'rev-q1', status: 'queued', claimed_by: null, claimed_by_name: null, claimed_at: null },
    };
    const claimedRow = {
      ...queuedRow,
      review: { id: 'rev-q1', status: 'claimed', claimed_by: 'admin-1', claimed_by_name: 'Admin 1', claimed_at: '2026-12-03T07:05:00Z' },
    };
    let queueReads = 0;
    (getAdminWritingQueuePage as any).mockImplementation(async (params: URLSearchParams) => {
      queueReads += 1;
      const view = params.get('review_view');
      if (view === 'queued') {
        return queueReads === 1
          ? { items: [queuedRow], total: 1, total_complete: true, limit: 25, offset: 0, remaining: 1, remaining_today_classes: 0, overdue_hours: 48 }
          : { items: [], total: 0, total_complete: true, limit: 25, offset: 0, remaining: 0, remaining_today_classes: 0, overdue_hours: 48 };
      }
      return queueReads === 3
        ? { items: [claimedRow], total: 1, total_complete: true, limit: 25, offset: 0, remaining: 1, remaining_today_classes: 0, overdue_hours: 48 }
        : { items: [], total: 0, total_complete: true, limit: 25, offset: 0, remaining: 0, remaining_today_classes: 0, overdue_hours: 48 };
    });

    const post = vi.fn().mockResolvedValue({ ok: true });
    let currentStatus: 'claimed' | 'queued' = 'claimed';
    const get = vi.fn(async (url: string) => {
      if (!url.includes('/admin/instructor/queue')) throw new Error(`unexpected ${url}`);
      return [{
        review: {
          id: 'rev-q1', essay_id: 'essay-q1', status: currentStatus,
          claimed_by: currentStatus === 'claimed' ? 'admin-1' : null,
          claimed_at: currentStatus === 'claimed' ? '2026-12-03T07:05:00Z' : null,
          delivered_at: null, instructor_note: null,
          created_at: '2026-12-03T07:00:00Z', updated_at: '2026-12-03T07:06:00Z',
        },
        essay_id: 'essay-q1', student_email: 'minh@example.com', student_level: 3,
        task_type: 'task2', submitted_at: '2026-12-03T07:00:00Z', age_hours: 1, is_overdue: false,
      }];
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { post, get } });

    nav.params = new URLSearchParams({ status: 'all', review_view: 'queued' });
    const view = render(<AdminWritingQueue />);
    fireEvent.click(await screen.findByRole('button', { name: 'Nhận chấm' }));
    expect(await screen.findByText('Đã nhận chấm bài này.')).toBeTruthy();
    expect(screen.queryByText('Lê Minh')).toBeNull();

    view.unmount();
    currentStatus = 'queued';
    nav.params = new URLSearchParams({ status: 'all', review_view: 'my_claims' });
    render(<AdminWritingQueue />);
    fireEvent.click(await screen.findByRole('button', { name: 'Thả bài' }));
    expect(await screen.findByText('Đã trả bài về hàng chờ.')).toBeTruthy();
    expect(screen.queryByText('Lê Minh')).toBeNull();
  });

  it('delivers instructor essay immediately via Ctrl+Enter without window.confirm and advances to next', async () => {
    nav.params = new URLSearchParams({ essay_id: 'essay-inst', from: 'queue', status: 'all', review_view: 'my_claims' });
    sessionStorage.setItem('gradeQueue', JSON.stringify({
      accountId: 'admin-1', contextKey: 'status=all&review_view=my_claims',
      ids: ['essay-inst', 'essay-next'], i: 0, remaining: 3, remainingTodayClasses: 1,
    }));
    const get = vi.fn(async (url: string) => {
      if (url.includes('/admin/instructor/queue')) {
        return [{
          review: {
            id: 'rev-inst-1', essay_id: 'essay-inst', status: 'claimed', claimed_by: 'admin-1',
            claimed_at: '2026-12-03T07:05:00Z', delivered_at: null, instructor_note: null,
            created_at: '2026-12-03T07:00:00Z', updated_at: '2026-12-03T07:06:00Z',
          },
          essay_id: 'essay-inst', student_email: 'u1@example.com', student_level: 3,
          task_type: 'task2', submitted_at: '2026-12-03T07:00:00Z', age_hours: 1, is_overdue: false,
        }];
      }
      if (url.includes('/essay-queue')) return { items: [], total: 0, remaining: 2, remaining_today_classes: 1 };
      return { ...BASE_ESSAY, id: 'essay-inst', grading_tier: 'instructor', status: 'reviewed' };
    });
    const post = vi.fn().mockResolvedValue({ status: 'delivered' });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });

    render(<AdminWritingGradeBehavior />);
    await screen.findByText('Good coherence.');

    await act(async () => {
      fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true });
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith('/admin/instructor/reviews/rev-inst-1/deliver', { instructor_note: null });
    expect(nav.locationHref).toBe('/admin/writing/grade?essay_id=essay-next&from=queue&status=all&review_view=my_claims');
  });

  it('handles ambiguous claim POST, failed canonical GET, and failed queue refresh without false success or stale enabled row actions', async () => {
    const queuedRow = {
      id: 'essay-m3',
      student_id: 'stu-1',
      student_full_name: 'Trần Minh',
      student_code: 'TM-01',
      task_type: 'task2',
      status: 'graded',
      analysis_level: 3,
      selected_model: 'gpt-5',
      word_count: 260,
      created_at: '2026-12-03T07:00:00Z',
      waited_from: '2026-12-03T07:00:00Z',
      next_lesson_date: '2026-12-04',
      overdue: false,
      band: 6.5,
      cohort: { id: 'c1', name: 'Lớp T3-T5' },
      review: { id: 'rev-m3', status: 'queued', claimed_by: null, claimed_by_name: null },
    };
    const canonicalClaimed = [{
      review: {
        id: 'rev-m3', essay_id: 'essay-m3', status: 'claimed', claimed_by: 'admin-1',
        claimed_at: '2026-12-03T07:05:00Z', delivered_at: null, instructor_note: null,
        created_at: '2026-12-03T07:00:00Z', updated_at: '2026-12-03T07:06:00Z',
      },
      essay_id: 'essay-m3', student_email: 'tm@example.com', student_level: 3,
      task_type: 'task2', submitted_at: '2026-12-03T07:00:00Z', age_hours: 1, is_overdue: false,
    }];
    let queueMode: 'ok' | 'fail-second' = 'ok';
    let queueCalls = 0;
    (getAdminWritingQueuePage as any).mockImplementation(async () => {
      queueCalls += 1;
      if (queueMode === 'fail-second' && queueCalls > 1) throw new Error('refresh 500');
      if (queueCalls === 1) return { items: [queuedRow], total: 1, total_complete: true, limit: 25, offset: 0, remaining: 1, remaining_today_classes: 0, overdue_hours: 48 };
      return { items: [], total: 0, total_complete: true, limit: 25, offset: 0, remaining: 0, remaining_today_classes: 0, overdue_hours: 48 };
    });

    // Case 1: ambiguous POST failure reconciled cleanly via canonical GET.
    const post = vi.fn().mockRejectedValueOnce(new Error('503 gateway timeout')).mockResolvedValue({ ok: true });
    let getMode: 'ok' | 'fail' = 'ok';
    const get = vi.fn(async () => {
      if (getMode === 'fail') throw new Error('canonical read failed');
      return canonicalClaimed;
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { post, get } });

    nav.params = new URLSearchParams({ status: 'all', review_view: 'queued' });
    const view1 = render(<AdminWritingQueue />);
    fireEvent.click(await screen.findByRole('button', { name: 'Nhận chấm' }));
    expect(await screen.findByText('Đã nhận chấm bài này.')).toBeTruthy();
    view1.unmount();

    // Case 2: failed canonical GET keeps row locked and shows error banner.
    queueCalls = 0;
    getMode = 'fail';
    const view2 = render(<AdminWritingQueue />);
    fireEvent.click(await screen.findByRole('button', { name: 'Nhận chấm' }));
    expect(await screen.findByText(/chưa đọc lại được trạng thái từ máy chủ/i)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Nhận chấm' }) as HTMLButtonElement).disabled).toBe(true);
    view2.unmount();

    // Case 3: succeeded canonical GET + failed queue refresh keeps row locked and shows error instead of green success.
    queueCalls = 0;
    queueMode = 'fail-second';
    getMode = 'ok';
    render(<AdminWritingQueue />);
    fireEvent.click(await screen.findByRole('button', { name: 'Nhận chấm' }));
    expect(await screen.findByText(/chưa làm mới được danh sách hàng chờ/i)).toBeTruthy();
    expect(screen.queryByText('Đã nhận chấm bài này.')).toBeNull();
    expect((screen.getByRole('button', { name: 'Nhận chấm' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('flushes active inline feedback edit on Ctrl+Enter before delivering without confirm (even from graded status) and blocks invalid JSON draft', async () => {
    nav.params = new URLSearchParams({ essay_id: 'essay-inline', from: 'queue', status: 'graded' });
    sessionStorage.setItem('gradeQueue', JSON.stringify({
      accountId: 'admin-1', contextKey: '', ids: ['essay-inline', 'essay-after'], i: 0,
    }));
    const updatedFeedback = { ...BASE_ESSAY.feedback.feedback_json };
    let essayStatus = 'graded';
    const get = vi.fn(async (url: string) => {
      if (url.includes('/essay-queue')) return { items: [], total: 0, remaining: 0, remaining_today_classes: 0 };
      return { ...BASE_ESSAY, id: 'essay-inline', status: essayStatus, feedback: { ...BASE_ESSAY.feedback, feedback_json: updatedFeedback } };
    });
    const patch = vi.fn(async () => {
      essayStatus = 'reviewed';
      return { ok: true };
    });
    const post = vi.fn().mockResolvedValue({ status: 'delivered' });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post } });

    render(<AdminWritingGradeBehavior />);
    await screen.findByText('Good coherence.');

    // First validate invalid JSON editor does not save/deliver on Ctrl+Enter.
    const jsonBtns = screen.queryAllByRole('button', { name: '✏ Sửa JSON' });
    if (jsonBtns.length > 0) {
      fireEvent.click(jsonBtns[0]);
      const jsonBox = document.querySelector('.section-edit textarea') as HTMLTextAreaElement;
      fireEvent.change(jsonBox, { target: { value: '{invalid json' } });
      await act(async () => {
        fireEvent.keyDown(jsonBox, { key: 'Enter', ctrlKey: true });
      });
      expect(patch).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    }

    // Now open string section editor, type draft, confirm J does not navigate while editing, then Ctrl+Enter saves & delivers.
    fireEvent.click(screen.getAllByRole('button', { name: '✏ Sửa' })[0]);
    const summaryBox = document.querySelector('.section-edit textarea') as HTMLTextAreaElement;
    fireEvent.change(summaryBox, { target: { value: 'Edited inline summary' } });
    fireEvent.keyDown(summaryBox, { key: 'j' });
    expect(nav.locationHref).toBe('');

    await act(async () => {
      fireEvent.keyDown(summaryBox, { key: 'Enter', ctrlKey: true });
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(patch).toHaveBeenCalledTimes(1);
    expect(patch.mock.calls[0][0]).toBe('/admin/writing/essays/essay-inline/feedback');
    expect(Object.values(patch.mock.calls[0][1])).toContain('Edited inline summary');
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(
      '/admin/writing/essays/essay-inline/mark-delivered',
      { method: 'google_docs_paste', hide_subbands: false },
    );
    expect(nav.locationHref).toBe('/admin/writing/grade?essay_id=essay-after&from=queue');
  });

  it('saves unedited graded essay first via single save->deliver flow on Ctrl+Enter and requires reviewed post-save status', async () => {
    nav.params = new URLSearchParams({ essay_id: 'essay-unedited-graded', from: 'queue', status: 'graded' });
    sessionStorage.setItem('gradeQueue', JSON.stringify({
      accountId: 'admin-1', contextKey: '', ids: ['essay-unedited-graded', 'essay-next'], i: 0,
    }));
    let postSaveStatus = 'graded';
    const get = vi.fn(async (url: string) => {
      if (url.includes('/essay-queue')) return { items: [], total: 0, remaining: 0, remaining_today_classes: 0 };
      return { ...BASE_ESSAY, id: 'essay-unedited-graded', status: postSaveStatus };
    });
    const patch = vi.fn(async () => ({ ok: true }));
    const post = vi.fn().mockResolvedValue({ status: 'delivered' });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post } });

    render(<AdminWritingGradeBehavior />);
    await screen.findByText('Good coherence.');

    // If canonical readback remains 'graded', deliver must NOT fire.
    await act(async () => {
      fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true });
    });
    expect(patch).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
    expect(nav.locationHref).toBe('');

    // When save transitions server status to 'reviewed', Ctrl+Enter delivers once without confirm.
    patch.mockImplementationOnce(async () => {
      postSaveStatus = 'reviewed';
      return { ok: true };
    });
    await act(async () => {
      fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true });
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(patch).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(
      '/admin/writing/essays/essay-unedited-graded/mark-delivered',
      { method: 'google_docs_paste', hide_subbands: false },
    );
    expect(nav.locationHref).toBe('/admin/writing/grade?essay_id=essay-next&from=queue');
  });

  it('M1 status redirect keeps mock_exam_id, sort, ai_failed, mocklane, and review_view', async () => {
    await expect(
      AdminWritingStatusPage({
        searchParams: Promise.resolve({
          essay_id: 'e-five',
          mock_exam_id: 'exam-9',
          sort: 'recent',
          ai_failed: '1',
          mocklane: '1',
          review_view: 'my_claims',
        }),
      }),
    ).rejects.toThrow(
      'NEXT_REDIRECT:/admin/writing/grade?essay_id=e-five&panel=status&from=queue&mocklane=1&mock_exam_id=exam-9&ai_failed=1&review_view=my_claims&sort=recent',
    );
  });

  it('M2 refreshes queue when claim POST 409 conflicts with another owner, and locks row when refresh fails', async () => {
    nav.params = new URLSearchParams({ status: 'all', review_view: 'queued' });
    (getAdminCohorts as any).mockResolvedValue({ cohorts: [] });
    const queuedRow = {
      id: 'essay-race', student_id: 'stu-1', student_full_name: 'Phạm An', student_code: 'S9',
      task_type: 'task2', status: 'graded', analysis_level: 3, selected_model: 'gemini-2.5-pro',
      word_count: 280, created_at: '2026-12-03T07:00:00Z',
      review: { id: 'rev-race', status: 'queued', claimed_by: null, claimed_by_name: null, claimed_at: null },
    };
    const otherOwnerRow = {
      ...queuedRow,
      review: { id: 'rev-race', status: 'claimed', claimed_by: 'admin-2', claimed_by_name: 'GV Khác', claimed_at: '2026-12-03T07:05:00Z' },
    };
    let pageCalls = 0;
    (getAdminWritingQueuePage as any).mockImplementation(async () => {
      pageCalls += 1;
      if (pageCalls === 1) {
        return { items: [queuedRow], total: 1, total_complete: true, limit: 25, offset: 0, remaining: 1, remaining_today_classes: 0, overdue_hours: 48 };
      }
      if (pageCalls === 2) {
        return { items: [otherOwnerRow], total: 1, total_complete: true, limit: 25, offset: 0, remaining: 1, remaining_today_classes: 0, overdue_hours: 48 };
      }
      if (pageCalls === 3) {
        return { items: [queuedRow], total: 1, total_complete: true, limit: 25, offset: 0, remaining: 1, remaining_today_classes: 0, overdue_hours: 48 };
      }
      throw new Error('queue reload failed');
    });
    const post = vi.fn().mockRejectedValue(new Error('Bài đã có giáo viên khác nhận chấm.'));
    const get = vi.fn(async () => [{
      review: {
        id: 'rev-race', essay_id: 'essay-race', status: 'claimed', claimed_by: 'admin-2',
        claimed_at: '2026-12-03T07:05:00Z', delivered_at: null, instructor_note: null,
        created_at: '2026-12-03T07:00:00Z', updated_at: '2026-12-03T07:05:00Z',
      },
      essay_id: 'essay-race', student_email: 'an@example.com', student_level: 3,
      task_type: 'task2', submitted_at: '2026-12-03T07:00:00Z', age_hours: 1, is_overdue: false,
    }]);
    Object.defineProperty(window, 'api', { configurable: true, value: { post, get } });

    const { unmount } = render(<AdminWritingQueue />);
    fireEvent.click(await screen.findByRole('button', { name: 'Nhận chấm' }));
    expect(await screen.findByText(/Bài đã có giáo viên khác nhận chấm/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Nhận chấm' })).toBeNull());
    expect(screen.getByText('Đang giữ: GV Khác')).toBeTruthy();
    unmount();

    // When loadQueue refresh fails after contradictory canonical GET, the stale row button is locked.
    render(<AdminWritingQueue />);
    fireEvent.click(await screen.findByRole('button', { name: 'Nhận chấm' }));
    expect(await screen.findByText(/Bài đã có giáo viên khác nhận chấm/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Nhận chấm' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('M3 provides UI selector to switch review_view between queued and my_claims', async () => {
    nav.params = new URLSearchParams();
    (getAdminCohorts as any).mockResolvedValue({ cohorts: [] });
    (getAdminWritingQueuePage as any).mockResolvedValue({
      items: [], total: 0, total_complete: true, limit: 25, offset: 0, remaining: 0, remaining_today_classes: 0, overdue_hours: 48,
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { post: vi.fn(), get: vi.fn() } });

    render(<AdminWritingQueue />);
    const selector = await screen.findByLabelText('Phân công chấm') as HTMLSelectElement;
    fireEvent.change(selector, { target: { value: 'queued' } });
    expect(String(nav.push.mock.calls.at(-1)?.[0] || '')).toBe('/admin/writing/queue?status=all&review_view=queued&sort=next_lesson');
    fireEvent.change(selector, { target: { value: 'my_claims' } });
    expect(String(nav.push.mock.calls.at(-1)?.[0] || '')).toBe('/admin/writing/queue?status=all&review_view=my_claims&sort=next_lesson');
  });

  it('M4 blocks executeInstructorDeliver when post-save readback status is still grading', async () => {
    nav.params = new URLSearchParams({ essay_id: 'essay-inst-grading', from: 'queue' });
    sessionStorage.setItem('gradeQueue', JSON.stringify({
      accountId: 'admin-1', contextKey: '', ids: ['essay-inst-grading', 'essay-after'], i: 0,
    }));
    let readbackStatus = 'graded';
    const get = vi.fn(async (url: string) => {
      if (url.includes('/admin/instructor/queue')) {
        return [{ review: { id: 'rev-inst-1', status: 'claimed', claimed_by: 'admin-1', claimed_at: '2026-12-03T07:00:00Z' } }];
      }
      if (url.includes('/essay-queue')) return { items: [], total: 0, remaining: 0, remaining_today_classes: 0 };
      return { ...BASE_ESSAY, id: 'essay-inst-grading', grading_tier: 'instructor', status: readbackStatus };
    });
    const patch = vi.fn(async () => {
      readbackStatus = 'grading';
      return { ok: true };
    });
    const post = vi.fn().mockResolvedValue({ status: 'delivered' });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post } });

    render(<AdminWritingGradeBehavior />);
    await screen.findByText('🟢 Bạn đang giữ bài này');
    fireEvent.click(screen.getAllByRole('button', { name: '✏ Sửa' })[0]);
    const box = document.querySelector('.section-edit textarea') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'Edited while still grading' } });
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    });
    expect(patch).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
    expect(nav.locationHref).toBe('');
    expect(screen.getByText(/Không thể deliver bài ở trạng thái grading/)).toBeTruthy();
  });

  it('M5 re-enables instructor edit and re-deliver controls immediately after revoke-delivery', async () => {
    nav.params = new URLSearchParams({ essay_id: 'essay-inst-revoke', from: 'queue' });
    let delivered = true;
    const get = vi.fn(async (url: string) => {
      if (url.includes('/admin/instructor/queue')) {
        return [{
          review: {
            id: 'rev-inst-rev',
            status: delivered ? 'delivered' : 'claimed',
            claimed_by: 'admin-1',
            claimed_at: '2026-12-03T07:00:00Z',
            delivered_at: delivered ? '2026-12-03T08:00:00Z' : null,
          },
        }];
      }
      return { ...BASE_ESSAY, id: 'essay-inst-revoke', grading_tier: 'instructor', status: delivered ? 'delivered' : 'reviewed' };
    });
    const post = vi.fn(async (url: string) => {
      if (url.endsWith('/revoke-delivery')) {
        delivered = false;
        return { status: 'reviewed' };
      }
      return { status: 'delivered' };
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });

    render(<AdminWritingGradeBehavior />);
    await screen.findByText('✓ Đã trả cho học viên');
    expect((document.getElementById('btn-save') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: '✓ Trả bài cho học viên' })).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '↩ Thu hồi bài' }));
    });
    expect(await screen.findByText('🟢 Bạn đang giữ bài này')).toBeTruthy();
    expect((document.getElementById('btn-save') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByRole('button', { name: '✓ Trả bài cho học viên' })).toBeTruthy();
  });
});
