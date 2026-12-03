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
    ).rejects.toThrow('NEXT_REDIRECT:/admin/writing/queue?embed=1&mocklane=1&cohort_id=c1&q=Lan');
  });

  it('redirects /admin/writing/status bookmarks to /admin/writing/grade?panel=status and guards missing id', async () => {
    await expect(
      AdminWritingStatusPage({
        searchParams: Promise.resolve({ essay_id: 'e-9', from: 'queue', cohort_id: 'c1' }),
      }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/writing/grade?essay_id=e-9&panel=status&from=queue&cohort_id=c1');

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

    // Ctrl+Enter shares the Trả bài confirm dialog before delivering and navigating to essay-2.
    confirmSpy.mockReturnValueOnce(false);
    await act(async () => {
      fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true });
    });
    expect(confirmSpy).toHaveBeenCalledWith('Trả bài này cho học viên?');
    expect(post).not.toHaveBeenCalled();
    expect(nav.locationHref).toBe('');

    confirmSpy.mockReturnValueOnce(true);
    await act(async () => {
      fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true });
    });
    expect(confirmSpy).toHaveBeenCalledTimes(2);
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
});
