// Mục 635 (D-758): distinguish unconfirmed course-lesson hand-ins from real
// read failures across all four admin screens (directory, quick-view drawer,
// profile overview, and Việc cần làm).
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ search: '', push: vi.fn(), replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/learners',
  useSearchParams: () => new URLSearchParams(nav.search),
  useRouter: () => ({ push: nav.push, replace: nav.replace }),
}));
vi.mock('client-only', () => ({}));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1', role: 'admin' }) }));
vi.mock('@/lib/admin-error-logs-api', () => ({ getAdminErrorLogStats: vi.fn(async () => null) }));

import { AdminLearners } from '@/app/(authed-admin)/(learners)/admin/learners/admin-learners';
import { AdminLearnerProfile } from '@/app/(authed-admin)/(learners)/admin/learners/[ref]/admin-learner-profile';
import { AdminTodo } from '@/app/(authed-admin)/(overview)/admin/admin-todo';
import { resetAttentionCache } from '@/lib/admin-attention-cache.mjs';
import { QUEUE_ROWS } from '@/lib/admin-todo-model.mjs';

const C = '30000000-0000-0000-0000-000000000001';
const U1 = 'u-10000000-0000-0000-0000-000000000001';
const U2 = 'u-10000000-0000-0000-0000-000000000002';

const row = (ref: string, name: string, extra: Record<string, unknown> = {}) => ({
  ref,
  student_id: `s-${ref}`,
  name,
  email: `${ref}@example.test`,
  student_code: null,
  account_state: 'active',
  profile_state: 'active',
  kind: null,
  courses: null,
  credits_left: null,
  cohorts: [{ id: C, name: 'IELTS 6.5' }],
  attention: [],
  last_active_at: null,
  ...extra,
});

const summary = (extra: Record<string, unknown> = {}) => ({
  name: 'Nguyễn Lan',
  cohorts: [{ id: C, name: 'IELTS 6.5' }],
  courses: null,
  status: { level: null, reasons: [] },
  goal: { target_band: 6.5, exam_date: null, source: 'admin' },
  overdue: null,
  recent_bands: { writing: [], speaking: [] },
  last_active_at: null,
  latest_note: null,
  ...extra,
});

const overview = (sourcesFailed: string[]) => ({
  alerts: { open: [], checked_off: [], undecided: ['late_streak'] },
  goal: {
    admin: { target_band: 6.5, target_date: '2027-03-20' },
    learner: { target_band: 6.5, exam_date: '2027-03-20' },
    conflict: false,
    estimated_band: null,
  },
  continuity: {
    weeks: Array.from({ length: 8 }, () => [false, false, false, false, false, false, false]),
    streak_days: 0,
    minutes_this_week: 0,
    minutes_last_week: 0,
  },
  assigned: { on_time: 1, late: 0, missing: 1, undecided: 1, open: [], overdue: [] },
  scores: { grammar: [], writing: [], speaking: [], mock: [], milestones: null },
  side: { due_notes: null, courses: null, credits_left: null, credits_carried: null },
  sources_failed: sourcesFailed,
});

const okQueue = () => ({ count: 0, oldest_at: null, overdue: false, error: false, unavailable: false });
const todoBody = (extra: Record<string, unknown> = {}) => ({
  queues: Object.fromEntries(QUEUE_ROWS.map((r) => [r.key, okQueue()])),
  classes_week: [],
  attention_learners: [],
  ops_week: { on_time_rate: null, inactive_learners: 0, review_wait_median_hours: null },
  sources_failed: [],
  generated_at: '2026-12-23T05:00:00Z',
  ...extra,
});

const api = { getWith: vi.fn(), post: vi.fn(), postWith: vi.fn(), patch: vi.fn(), deleteWith: vi.fn() };

beforeEach(() => {
  resetAttentionCache();
  nav.search = '';
  nav.push.mockReset();
  nav.replace.mockReset();
  api.getWith.mockReset();
  Object.assign(window, { api });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Mục 635: unconfirmed course work copy', () => {
  it('directory shows plain note and cell label only for unconfirmed rows, never "Chưa đọc được"', async () => {
    api.getWith.mockImplementation((path: string) => {
      if (path.startsWith('/admin/cohorts')) return Promise.resolve({ cohorts: [{ id: C, name: 'IELTS 6.5', is_active: true }] });
      if (path.endsWith('/summary')) {
        return Promise.resolve({ ...summary(), sources_failed: ['assignments_unconfirmed'] });
      }
      return Promise.resolve({
        items: [row(U1, 'Nguyễn Lan'), row(U2, 'Trần Minh', { attention: [{ code: 'inactive', text: 'không hoạt động 10 ngày' }] })],
        total: 2,
        page: 1,
        page_size: 25,
        sources_failed: ['assignments_unconfirmed'],
        undecided: [],
        unconfirmed: [U1],
      });
    });

    render(<AdminLearners />);
    await screen.findByText('Nguyễn Lan');
    expect(screen.queryByText(/Chưa đọc được/)).toBeNull();
    expect(screen.getByText('1 học viên trên trang này có bài trong khoá chưa rõ đã nộp hay chưa, nên chưa tính trễ.')).toBeTruthy();

    const lanRow = screen.getByRole('link', { name: 'Nguyễn Lan' }).closest('tr') as HTMLElement;
    const lanAttention = lanRow.querySelectorAll('td')[7];
    expect(lanAttention.textContent).toBe('Chưa rõ bài khoá');
    expect(lanAttention.classList.contains('is-attention')).toBe(false);

    const minhRow = screen.getByRole('link', { name: 'Trần Minh' }).closest('tr') as HTMLElement;
    const minhAttention = minhRow.querySelectorAll('td')[7];
    expect(minhAttention.textContent).toBe('không hoạt động 10 ngày');
    expect(minhAttention.classList.contains('is-attention')).toBe(true);

    // Quick-view drawer uses the shared summary wording without "Chưa đọc được".
    fireEvent.click(screen.getByRole('button', { name: 'Xem nhanh Nguyễn Lan' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Có bài trong khoá chưa rõ đã nộp hay chưa, nên chưa tính số bài quá hạn.');
    expect(within(dialog).getByText('Chưa xác định được (có bài chưa rõ đã nộp)')).toBeTruthy();
    expect(within(dialog).queryByText(/Chưa đọc được/)).toBeNull();
  });

  it('directory hides "0 học viên", translates real failures, and keeps only undecided copy when filtering', async () => {
    api.getWith.mockImplementation((path: string) => {
      if (path.startsWith('/admin/cohorts')) return Promise.resolve({ cohorts: [{ id: C, name: 'IELTS 6.5', is_active: true }] });
      return Promise.resolve({
        items: [row(U1, 'Nguyễn Lan')],
        total: 1,
        page: 1,
        page_size: 25,
        sources_failed: ['assignments', 'cohorts', 'assignments_unconfirmed'],
        undecided: [U2],
        unconfirmed: [],
      });
    });

    render(<AdminLearners />);
    await screen.findByText('Nguyễn Lan');
    expect(screen.getByText(/Chưa đọc được: Bài được giao, Lớp\./)).toBeTruthy();
    expect(screen.queryByText(/assignments/)).toBeNull();
    expect(screen.queryByText(/0 học viên/)).toBeNull();
    expect(screen.getByText('1 người chưa xác định được có trễ hay không nên chưa có trong kết quả lọc này.')).toBeTruthy();
    expect(screen.queryByText(/trên trang này có bài trong khoá/)).toBeNull();
  });

  it('profile overview separates unconfirmed course work from real read failures', async () => {
    api.getWith.mockImplementation((path: string) => {
      if (path.endsWith('/overview')) return Promise.resolve(overview(['assignments_unconfirmed']));
      return Promise.resolve({ ref: U1, canonical_ref: U1, summary: summary(), sources_failed: ['assignments_unconfirmed'] });
    });

    render(<AdminLearnerProfile learnerRef={U1} />);
    await screen.findByRole('region', { name: 'Tóm tắt học viên Nguyễn Lan' });
    expect(screen.getByText('Chưa xác định được (có bài chưa rõ đã nộp)')).toBeTruthy();
    await waitFor(() => {
      expect(screen.getAllByText('Có bài trong khoá chưa rõ đã nộp hay chưa, nên chưa tính số bài quá hạn.').length).toBeGreaterThanOrEqual(2);
    });
    expect(screen.queryByText(/Chưa đọc được/)).toBeNull();
  });

  it('AdminTodo treats assignments_unconfirmed as a plain note without hiding empty-state copy', async () => {
    api.getWith.mockResolvedValue(todoBody({
      attention_learners: [],
      sources_failed: ['attention_learners.assignments_unconfirmed'],
    }));

    render(<AdminTodo />);
    await screen.findByRole('heading', { name: /Cần chú ý tuần này/ });
    expect(screen.queryByText(/Chưa đọc được đủ nguồn cần chú ý/)).toBeNull();
    const note = screen.getByText('Có học viên chưa rõ đã nộp bài trong khoá hay chưa, nên chưa tính trễ.');
    expect(note.textContent).not.toContain('Làm mới');
    expect(screen.getByText('Tuần này không có học viên nào cần chú ý.')).toBeTruthy();
  });
});
