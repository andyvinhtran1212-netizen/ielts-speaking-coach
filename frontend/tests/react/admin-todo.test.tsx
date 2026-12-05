// ADMINIA-0074 FR-090…093 (G09-T18b): Việc cần làm on /admin under ADMIN_FRAME_V2.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminTodo, InstructorTodo } from '@/app/(authed-admin)/(overview)/admin/admin-todo';
import { INSTRUCTOR_ATTENTION_UPDATED_EVENT } from '@/lib/admin-frame-model.mjs';
import AdminOverviewLayout from '@/app/(authed-admin)/(overview)/layout';
import { AdminAccessGate } from '@/components/admin-access-gate';
import { QUEUE_ROWS } from '@/lib/admin-todo-model.mjs';

vi.mock('client-only', () => ({}));
const auth = vi.hoisted(() => ({ id: 'admin-a' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: auth.id } }),
}));
vi.mock('@/lib/auth-api', () => ({
  getAuthorizationIdentity: async () => ({ id: auth.id, role: 'admin', is_active: true }),
}));
vi.mock('@/lib/admin-mfa-api', () => ({
  getAdminMfaStatus: async () => ({ aal: 'aal2', enforce: true, verified_factor_count: 1, next_step: 'none' }),
}));

const ok = (count: number | null, extra: Record<string, unknown> = {}) => ({
  count, oldest_at: null, overdue: false, error: false, unavailable: false, ...extra,
});
const body = (queues: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  queues: { ...Object.fromEntries(QUEUE_ROWS.map((r) => [r.key, ok(0)])), ...queues },
  classes_week: [{
    cohort_id: 'c1', name: 'IELTS 6.5 T3', has_assignment: false, pending_review: 2, last_assignment_id: null,
    next_lesson: { lesson_id: 'l1', lesson_no: 5, date: '2026-11-25', starts_at: '19:30:00' }, following_lesson: null,
  }],
  attention_learners: [{ ref: 'u1', name: 'Nguyễn An', cohort: { id: 'c1', name: 'IELTS 6.5 T3' }, reasons: [{ code: 'inactive', text: 'Không học 7 ngày' }] }],
  ops_week: { on_time_rate: { value: 0.82, lowest_cohort_id: 'c1' }, inactive_learners: 4, review_wait_median_hours: 5.5 },
  sources_failed: [], generated_at: '2026-11-23T10:00:00Z', ...extra,
});
const api = { get: vi.fn(), getWith: vi.fn() };

beforeEach(() => {
  auth.id = 'admin-a';
  api.getWith.mockReset();
  Object.assign(window, { api });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const row = (name: RegExp) => screen.getByRole('rowheader', { name }).closest('tr') as HTMLElement;

describe('AdminTodo', () => {
  it('reads /admin/attention and draws queues, classes, learners and ops', async () => {
    api.getWith.mockResolvedValue(body({
      writing_review: ok(3, { ai_failed: 1, oldest_at: new Date(Date.now() - 3 * 3600_000).toISOString(), overdue: true }),
    }));
    render(<AdminTodo />);
    await screen.findByRole('heading', { name: 'Việc cần làm' });
    await screen.findByText(/1 loại việc đang chờ/);
    expect(api.getWith).toHaveBeenCalledWith('/admin/attention', undefined, { signal: expect.any(AbortSignal) });
    const writing = row(/^Bài chờ duyệt$/);
    expect(writing.textContent).toContain('Writing 3 · AI lỗi cần chấm tay 1');
    expect(writing.textContent).toContain('3 giờ · quá hạn');
    expect(writing.className).toBe('is-overdue');
    expect(within(writing).getByRole('link').getAttribute('href')).toBe('/admin/writing/queue');
    // A zero row says Không có; exams_today is hidden on a day without exams.
    expect(row(/^Yêu cầu chấm lại$/).textContent).toContain('Không có');
    expect(screen.queryByRole('rowheader', { name: /Kỳ thi hôm nay/ })).toBeNull();
    // Links only for live pages.
    expect(within(row(/^Bài Speaking thi thử chờ chấm$/)).queryByRole('link')).toBeNull();
    expect(within(row(/^Đơn đăng ký$/)).queryByRole('link')).toBeNull();
    expect(screen.getByRole('rowheader', { name: 'Lớp IELTS 6.5 T3' }).closest('tr')?.textContent).toContain('Chưa có bài giao');
    expect(screen.getByRole('link', { name: 'Mở lớp' }).getAttribute('href')).toBe('/admin/classes/c1');
    // FR-091: Giao bài… opens the class's Bài tập tab; no last assignment, no results link.
    expect(screen.getByRole('link', { name: 'Giao bài…' }).getAttribute('href')).toBe('/admin/classes/c1?tab=homework');
    expect(screen.queryByRole('link', { name: 'Xem kết quả bài giao' })).toBeNull();
    expect(screen.getByText('Không học 7 ngày')).toBeTruthy();
    // #2587 made /admin/learners/[ref] live on staging, so attention learners link directly.
    expect(screen.getByRole('link', { name: 'Mở hồ sơ' }).getAttribute('href')).toBe('/admin/learners/u1');
    expect(screen.getByText('82%')).toBeTruthy();
    expect(screen.getByText('4 học viên')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Gửi nhắc/ })).toBeNull();
  });

  it('FR-091: a class with a last assignment links its results', async () => {
    const data = body();
    (data.classes_week[0] as Record<string, unknown>).last_assignment_id = 'a 9';
    api.getWith.mockResolvedValue(data);
    render(<AdminTodo />);
    const link = await screen.findByRole('link', { name: 'Xem kết quả bài giao' });
    expect(link.getAttribute('href')).toBe('/admin/classes/c1?tab=homework&assignment_id=a%209');
  });

  it('a failed source turns only its row into a warning, and Tải lại dòng này replaces that row', async () => {
    let attentionCalls = 0;
    api.getWith.mockImplementation(async (path: string) => {
      if (path === '/admin/settings/thresholds') return { items: [] };
      attentionCalls += 1;
      if (attentionCalls === 1) {
        return body({ regrade_new: ok(null, { error: true }), feedback_open: ok(2), incident_groups_open: ok(null, { unavailable: true }) });
      }
      return body({ regrade_new: ok(6), feedback_open: ok(99) });
    });
    render(<AdminTodo />);
    await screen.findByText(/1 loại việc đang chờ, 1 nguồn chưa tải được/);
    const failed = row(/Yêu cầu chấm lại/);
    expect(failed.className).toBe('is-warning');
    expect(failed.textContent).toContain('chưa có');
    expect(failed.textContent).not.toMatch(/\b0\b/);
    expect(row(/^Sự cố$/).textContent).toContain('chưa có trên hệ thống');
    fireEvent.click(within(failed).getByRole('button', { name: 'Tải lại dòng này' }));
    await waitFor(() => expect(row(/^Yêu cầu chấm lại$/).textContent).toContain('6'));
    // Only that row came from the second read.
    expect(row(/^Phản hồi$/).textContent).toContain('2');
    expect(row(/^Phản hồi$/).textContent).not.toContain('99');
  });

  it('shows Kỳ thi hôm nay on an exam day, and does not mark overdue when thresholds failed', async () => {
    api.getWith.mockResolvedValue(body(
      { exams_today: ok(2), regrade_new: ok(1, { overdue: true, oldest_at: new Date(Date.now() - 45 * 60_000).toISOString() }) },
      { sources_failed: ['thresholds'] },
    ));
    render(<AdminTodo />);
    await screen.findByText(/Chưa đọc được ngưỡng vận hành/);
    expect(row(/Kỳ thi hôm nay/).textContent).toContain('2');
    const regrade = row(/^Yêu cầu chấm lại$/);
    expect(regrade.className).toBe('');
    expect(regrade.textContent).not.toContain('quá hạn');
  });

  it('a null block says chưa có, never an empty list; calm state when nothing waits', async () => {
    api.getWith.mockResolvedValue(body({}, {
      classes_week: null, attention_learners: null,
      ops_week: { on_time_rate: null, inactive_learners: null, review_wait_median_hours: null },
    }));
    render(<AdminTodo />);
    await screen.findByText('Không còn việc nào đang chờ', { selector: 'p' });
    expect(screen.getByText(/chưa đọc được buổi học của các lớp/)).toBeTruthy();
    expect(screen.getByText(/chưa đọc được danh sách cần chú ý/)).toBeTruthy();
    expect(screen.queryByText(/Không lớp nào có buổi học/)).toBeNull();
    expect(screen.getAllByText('chưa có', { selector: '.todo-tile-value' })).toHaveLength(3);
  });

  it('a failed read or a foreign shape is an error with Tải lại, and retry fills the page', async () => {
    let attentionCalls = 0;
    api.getWith.mockImplementation(async (path: string) => {
      if (path === '/admin/settings/thresholds') return { items: [] };
      attentionCalls += 1;
      if (attentionCalls === 1) throw new Error('503');
      if (attentionCalls === 2) return { queues: [] };
      return body();
    });
    render(<AdminTodo />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Chưa tải được việc cần làm');
    expect(screen.queryByRole('table')).toBeNull();
    fireEvent.click(within(alert).getByRole('button', { name: 'Tải lại' }));
    await waitFor(() => expect(attentionCalls).toBe(2));
    expect((await screen.findByRole('alert')).textContent).toContain('Chưa tải được');
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại' }));
    await screen.findByText('Không còn việc nào đang chờ', { selector: 'p' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('lets the browser transport use its admin 401 redirect and drops the previous counts', async () => {
    // The default authenticated transport redirects and returns null on 401.
    let attentionCalls = 0;
    api.getWith.mockImplementation(async (path: string) => {
      if (path === '/admin/settings/thresholds') return { items: [] };
      attentionCalls += 1;
      return attentionCalls === 1 ? body({ regrade_new: ok(5) }) : null;
    });
    render(<AdminTodo />);
    await screen.findByRole('rowheader', { name: 'Yêu cầu chấm lại' });
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Chưa tải được việc cần làm');
    expect(api.getWith).toHaveBeenCalledWith('/admin/attention', undefined, { signal: expect.any(AbortSignal) });
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('a row retry that comes back after a full Làm mới is dropped', async () => {
    let stale: (v: unknown) => void = () => {};
    let full: (v: unknown) => void = () => {};
    const attentionSignals: AbortSignal[] = [];
    api.getWith.mockImplementation((path: string, _q?: unknown, opts?: { signal?: AbortSignal }) => {
      if (path === '/admin/settings/thresholds') return Promise.resolve({ items: [] });
      if (opts?.signal) attentionSignals.push(opts.signal);
      if (attentionSignals.length === 1) return Promise.resolve(body({ regrade_new: ok(null, { error: true }) }));
      if (attentionSignals.length === 2) return new Promise((r) => { stale = r; });
      return new Promise((r) => { full = r; });
    });
    render(<AdminTodo />);
    await screen.findByRole('button', { name: 'Tải lại dòng này' });
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại dòng này' }));
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    expect(attentionSignals[1].aborted).toBe(true);
    full(body({ regrade_new: ok(7) }));
    await waitFor(() => expect(row(/^Yêu cầu chấm lại$/).textContent).toContain('7'));
    stale(body({ regrade_new: ok(1) }));
    await new Promise((r) => setTimeout(r, 0));
    expect(row(/^Yêu cầu chấm lại$/).textContent).toContain('7');
    expect(row(/^Yêu cầu chấm lại$/).textContent).not.toContain('Lần thử cuối');
  });

  it('a row retry that fails again keeps the warning; the next one fills the row', async () => {
    let older: (v: unknown) => void = () => {};
    let newer: (v: unknown) => void = () => {};
    let attentionCalls = 0;
    api.getWith.mockImplementation((path: string) => {
      if (path === '/admin/settings/thresholds') return Promise.resolve({ items: [] });
      attentionCalls += 1;
      if (attentionCalls === 1) return Promise.resolve(body({ regrade_new: ok(null, { error: true }) }));
      if (attentionCalls === 2) return new Promise((r) => { older = r; });
      return new Promise((r) => { newer = r; });
    });
    render(<AdminTodo />);
    const button = await screen.findByRole('button', { name: 'Tải lại dòng này' });
    fireEvent.click(button);
    // The row is busy while its retry runs, so one row has one retry at a time.
    expect((button as HTMLButtonElement).disabled).toBe(true);
    older(body({ regrade_new: ok(null, { error: true }) }));
    const again = await screen.findByRole('button', { name: 'Tải lại dòng này' });
    fireEvent.click(again);
    newer(body({ regrade_new: ok(3) }));
    await waitFor(() => expect(row(/^Yêu cầu chấm lại$/).textContent).toContain('3'));
  });

  it('only the newest read fills the page', async () => {
    let first: (v: unknown) => void = () => {};
    const attentionSignals: AbortSignal[] = [];
    api.getWith.mockImplementation((path: string, _q?: unknown, opts?: { signal?: AbortSignal }) => {
      if (path === '/admin/settings/thresholds') return Promise.resolve({ items: [] });
      if (opts?.signal) attentionSignals.push(opts.signal);
      if (attentionSignals.length === 1) return new Promise((r) => { first = r; });
      return Promise.resolve(body({ regrade_new: ok(5) }));
    });
    render(<AdminTodo />);
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    expect(attentionSignals[0].aborted).toBe(true);
    await waitFor(() => expect(row(/^Yêu cầu chấm lại$/).textContent).toContain('5'));
    first(body({ regrade_new: ok(1) }));
    await new Promise((r) => setTimeout(r, 0));
    expect(row(/^Yêu cầu chấm lại$/).textContent).toContain('5');
  });

  it('aborts the prior account’s full read and row retry when the admin gate changes account', async () => {
    let finishFull: (value: unknown) => void = () => {};
    let finishRow: (value: unknown) => void = () => {};
    const attentionSignals: AbortSignal[] = [];
    api.getWith.mockImplementation((path: string, _q?: unknown, opts?: { signal?: AbortSignal }) => {
      if (path === '/admin/settings/thresholds') return Promise.resolve({ items: [] });
      if (opts?.signal) attentionSignals.push(opts.signal);
      if (attentionSignals.length === 1) return Promise.resolve(body({ regrade_new: ok(null, { error: true }), feedback_open: ok(3) }));
      if (attentionSignals.length === 2) return new Promise((resolve) => { finishFull = resolve; });
      if (attentionSignals.length === 3) return new Promise((resolve) => { finishRow = resolve; });
      return Promise.resolve(body({ feedback_open: ok(8) }));
    });
    const view = <AdminAccessGate><AdminTodo /></AdminAccessGate>;
    const { rerender } = render(view);
    await screen.findByRole('button', { name: 'Tải lại dòng này' });
    expect(row(/^Phản hồi$/).textContent).toContain('3');
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại dòng này' }));

    auth.id = 'admin-b';
    rerender(<AdminAccessGate><AdminTodo /></AdminAccessGate>);
    expect(screen.queryByRole('table')).toBeNull();
    expect(attentionSignals[1].aborted).toBe(true);
    expect(attentionSignals[2].aborted).toBe(true);
    await screen.findByRole('rowheader', { name: 'Phản hồi' });
    await act(async () => {
      finishFull(body({ feedback_open: ok(99) }));
      finishRow(body({ regrade_new: ok(42) }));
    });
    expect(row(/^Phản hồi$/).textContent).toContain('8');
    expect(row(/^Yêu cầu chấm lại$/).textContent).toContain('Không có');
  });

  it('inactive-learners tile uses configured non-default inactive_days and never promises remaining entitlement or fixed 7 days', async () => {
    api.getWith.mockImplementation(async (path: string) => {
      if (path === '/admin/settings/thresholds') {
        return { items: [{ key: 'inactive_days', value: 14 }] };
      }
      return body({}, {
        attention_learners: [{
          ref: 'u-no-entitlement',
          name: 'Trần Bình',
          cohort: null,
          reasons: [{ code: 'inactive', text: 'không hoạt động 14 ngày' }],
        }],
        ops_week: { on_time_rate: { value: 0.82, lowest_cohort_id: 'c1' }, inactive_learners: 2, review_wait_median_hours: 5.5 },
      });
    });
    render(<AdminTodo />);
    await screen.findByText('Chưa hoạt động từ 14 ngày');
    expect(screen.getByText('2 học viên')).toBeTruthy();
    expect(screen.getByRole('rowheader', { name: 'Trần Bình' })).toBeTruthy();
    expect(screen.getByText('không hoạt động 14 ngày')).toBeTruthy();
    const tile = screen.getByText('Chưa hoạt động từ 14 ngày').closest('.todo-tile')!;
    expect(tile.textContent).toContain('không lọc theo quyền còn lại');
    expect(tile.textContent).not.toContain('Còn quyền');
    expect(tile.textContent).not.toContain('7 ngày');

    cleanup();
    api.getWith.mockImplementation(async (path: string) => {
      if (path === '/admin/settings/thresholds') throw new Error('503');
      return body({}, { ops_week: { on_time_rate: null, inactive_learners: 1, review_wait_median_hours: null } });
    });
    render(<AdminTodo />);
    const fallbackLabel = await screen.findByText('Học viên chưa hoạt động theo ngưỡng');
    const fallbackTile = fallbackLabel.closest('.todo-tile')!;
    expect(fallbackTile.textContent).toContain('1 học viên');
    expect(fallbackTile.textContent).toContain('không lọc theo quyền còn lại');
    expect(fallbackTile.textContent).not.toContain('Còn quyền');
    expect(fallbackTile.textContent).not.toContain('7 ngày');
  });

  it('shows a partial-load warning and hides calm empty text when attention_learners failed partially', async () => {
    api.getWith.mockResolvedValue(body({}, { attention_learners: [], sources_failed: ['attention_learners.assignments'] }));
    render(<AdminTodo />);
    const note = await screen.findByRole('note');
    expect(note.textContent).toContain('Chưa đọc được đủ nguồn cần chú ý');
    expect(screen.queryByText('Tuần này không có học viên nào cần chú ý.')).toBeNull();
  });

  it('loads admin-todo-next.css in the overview layout only when ADMIN_FRAME_V2=1', () => {
    const prev = process.env.ADMIN_FRAME_V2;
    try {
      delete process.env.ADMIN_FRAME_V2;
      const off = render(<AdminOverviewLayout><p>child</p></AdminOverviewLayout>);
      expect([...off.container.querySelectorAll('link[rel="stylesheet"]')].map((l) => l.getAttribute('href'))).toEqual([
        '/css/aver-design/admin-hub.css',
        '/css/admin-overview.css',
      ]);
      off.unmount();

      process.env.ADMIN_FRAME_V2 = '1';
      const on = render(<AdminOverviewLayout><p>child</p></AdminOverviewLayout>);
      expect([...on.container.querySelectorAll('link[rel="stylesheet"]')].map((l) => l.getAttribute('href'))).toEqual([
        '/css/aver-design/admin-hub.css',
        '/css/admin-overview.css',
        '/css/admin-todo-next.css',
      ]);
    } finally {
      if (prev === undefined) delete process.env.ADMIN_FRAME_V2;
      else process.env.ADMIN_FRAME_V2 = prev;
    }
  });

  it('keeps InstructorTodo in error and badge cleared if reloadRow is clicked during a pending full refresh that fails', async () => {
    let rejectFull: (e: unknown) => void = () => {};
    let call = 0;
    const events: unknown[] = [];
    const onBadge = (e: Event) => { events.push((e as CustomEvent).detail); };
    window.addEventListener(INSTRUCTOR_ATTENTION_UPDATED_EVENT, onBadge);

    api.getWith.mockImplementation((path: string) => {
      if (path !== '/instructor/attention') return Promise.resolve({ items: [] });
      call += 1;
      if (call === 1) {
        return body({ regrade_new: ok(null, { error: true }), feedback_open: ok(3) });
      }
      if (call === 2) {
        return new Promise((_r, reject) => { rejectFull = reject; });
      }
      return body({ regrade_new: ok(1), feedback_open: ok(9) });
    });

    try {
      render(<InstructorTodo />);
      await screen.findByRole('button', { name: 'Tải lại dòng này' });
      events.length = 0;

      // Start full Làm mới (held pending), then resolve Tải lại dòng này while full is pending: must drop late row update.
      fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
      fireEvent.click(screen.getByRole('button', { name: 'Tải lại dòng này' }));
      await act(async () => { await Promise.resolve(); });
      expect(events).toEqual([]);

      // Fail full refresh: workspace enters error and badge receives failed: true without any late row override.
      rejectFull(Object.assign(new Error('503'), { status: 503 }));
      expect((await screen.findByRole('alert')).textContent).toContain('Chưa tải được việc của tôi');
      expect(events).toEqual([{ endpoint: '/instructor/attention', failed: true, status: 503 }]);
    } finally {
      window.removeEventListener(INSTRUCTOR_ATTENTION_UPDATED_EVENT, onBadge);
    }
  });
});
