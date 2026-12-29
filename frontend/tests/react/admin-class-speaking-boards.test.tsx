import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

import { ClassSpeakingBoards } from '@/components/admin/class-speaking-boards';
import { normalizeSpeakingPerformancePayload } from '@/lib/admin-class-speaking-boards-model.mjs';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const DAILY_SAMPLE = {
  tasks: [
    { id: 't1', title: 'Part 1 - Hometown', day: '2026-12-08', due_at: '2026-12-08T16:59:00Z' },
    { id: 't2', title: 'Part 2 - Hobby A', day: '2026-12-09', due_at: '2026-12-09T10:00:00Z' },
    { id: 't3', title: 'Part 2 - Hobby B', day: '2026-12-09', due_at: '2026-12-09T15:00:00Z' },
    { id: 't4', title: 'Part 3 - Future', day: '2026-12-10', due_at: '2026-12-10T15:00:00Z' },
    { id: 't5', title: 'Part 1 - Music', day: '2026-12-11', due_at: '2026-12-11T15:00:00Z' },
  ],
  students: [
    {
      student_id: 'st-active',
      name: 'Nguyễn Minh An',
      student_code: 'HV01',
      activated: true,
      cells: [
        { state: 'done', score: 6.5, session_id: 'sess-1' },
        { state: 'late', score: 6.0, session_id: 'sess-2' },
        { state: 'missing', score: null, session_id: null },
        { state: 'pending', score: null, session_id: null },
        { state: 'none', score: null, session_id: null },
      ],
      done: 2,
      missing: 1,
      streak: 1,
      avg_band: 6.25,
    },
    {
      student_id: 'st-unactivated',
      name: 'Trần Chưa Kích Hoạt',
      student_code: null,
      activated: false,
      cells: [
        { state: 'none', score: null, session_id: null },
        { state: 'none', score: null, session_id: null },
        { state: 'none', score: null, session_id: null },
        { state: 'none', score: null, session_id: null },
        { state: 'none', score: null, session_id: null },
      ],
      done: 0,
      missing: 0,
      streak: 0,
      avg_band: null,
    },
    {
      student_id: 'st-left',
      name: 'Lê Đã Rời Lớp',
      student_code: 'HV99',
      activated: true,
      cells: [
        { state: 'done', score: 7.0, session_id: 'sess-9' },
        { state: 'none', score: null, session_id: null },
        { state: 'none', score: null, session_id: null },
        { state: 'none', score: null, session_id: null },
        { state: 'none', score: null, session_id: null },
      ],
      done: 1,
      missing: 0,
      streak: 0,
      avg_band: 7.0,
    },
  ],
  assignment_count: 5,
  stale: false,
};

const PERF_SAMPLE = {
  items: [
    {
      student_id: 'st-active',
      name: 'Nguyễn Minh An',
      student_code: 'HV01',
      activated: true,
      assigned: 6,
      submitted: 4,
      late: 1,
      missing: 2,
      bands: [5.5, 6.0],
      latest_band: 6.0,
      avg_band: 5.75,
      student_flags: [
        { code: 'missing_streak', severity: 'high', label: 'Thiếu 2 bài liên tiếp', why: 'Chưa nộp 2 bài gần nhất', action: 'Nhắc' },
      ],
      work_flags: [
        { code: 'low_audio', severity: 'medium', label: 'Audio nhỏ', why: 'Cần kiểm tra micro trước khi chốt điểm', action: null },
      ],
      flag_level: 'high',
    },
    {
      student_id: 'st-left',
      name: 'Lê Đã Rời Lớp',
      student_code: 'HV99',
      activated: true,
      assigned: 3,
      submitted: 3,
      late: 0,
      missing: 0,
      bands: [7.0],
      latest_band: 7.0,
      avg_band: 7.0,
      student_flags: [],
      work_flags: [],
      flag_level: null,
    },
    {
      student_id: 'st-unactivated',
      name: 'Trần Chưa Kích Hoạt',
      student_code: null,
      activated: false,
      assigned: 0,
      submitted: 0,
      late: 0,
      missing: 0,
      bands: [],
      latest_band: null,
      avg_band: null,
      student_flags: [],
      work_flags: [],
      flag_level: null,
    },
  ],
  assignment_count: 6,
  kinds: ['daily', 'lesson'],
};

const originalInnerWidth = window.innerWidth;

function setViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
}

function mockWindowApi(impl: (path: string, signal?: AbortSignal) => Promise<unknown>) {
  const getWith = vi.fn((path: string, _opts?: unknown, reqOpts?: { signal?: AbortSignal }) => impl(path, reqOpts?.signal));
  const get = vi.fn((path: string) => impl(path));
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get, getWith },
  });
  return { get, getWith };
}

beforeEach(() => {
  setViewportWidth(1280);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  setViewportWidth(originalInnerWidth);
});

it('makes zero API calls while collapsed, even when changing the days selector', () => {
  const api = mockWindowApi(async () => DAILY_SAMPLE);
  render(<ClassSpeakingBoards cohortId="c-1" activeMemberIds={new Set(['st-active', 'st-unactivated'])} />);

  expect(api.getWith).not.toHaveBeenCalled();
  expect(api.get).not.toHaveBeenCalled();

  const select = screen.getByLabelText('Ngày có bài gần nhất');
  expect((select as HTMLSelectElement).value).toBe('21');
  fireEvent.change(select, { target: { value: '60' } });
  expect((select as HTMLSelectElement).value).toBe('60');
  expect(api.getWith).not.toHaveBeenCalled();
});

it('defaults to 7 days on narrow screens (<600px) and renders 5 cell states, legend, session links, and departed filter', async () => {
  setViewportWidth(480);
  const api = mockWindowApi(async () => DAILY_SAMPLE);

  render(<ClassSpeakingBoards cohortId="c-1" activeMemberIds={new Set(['st-active', 'st-unactivated'])} />);
  fireEvent.click(screen.getByRole('button', { name: /Bài Speaking hằng ngày/ }));

  await waitFor(() => {
    expect(api.getWith).toHaveBeenCalledWith(
      '/admin/cohorts/c-1/speaking-daily?days=7',
      undefined,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  await screen.findByText('Nguyễn Minh An');

  // Active row renders all 5 states with distinct classes and session link.
  const activeRow = screen.getByText('Nguyễn Minh An').closest('tr')!;
  const cells = within(activeRow).getAllByRole('cell');
  expect(cells[0].className).toContain('is-done');
  expect(cells[1].className).toContain('is-late');
  expect(cells[2].className).toContain('is-missing');
  expect(cells[2].className).not.toContain('is-stale');
  expect(cells[3].className).toContain('is-pending');
  expect(cells[4].className).toContain('is-none');

  const sessionLink = within(cells[0]).getByRole('link');
  expect(sessionLink.getAttribute('href')).toBe('/admin/speaking/sessions?session=sess-1');

  // Per-day task labels B1, B2 on day with 2 tasks.
  expect(screen.getByText('B1')).toBeTruthy();
  expect(screen.getByText('B2')).toBeTruthy();

  // Legend & D-315 B note.
  expect(screen.getByText(/— = không được giao bài này \(vào lớp sau hạn\)/)).toBeTruthy();
  expect(screen.getByText(/Học viên mới vào lớp không bị tính thiếu các bài trước khi vào lớp/)).toBeTruthy();

  // Unactivated badge.
  expect(screen.getByText('chưa kích hoạt')).toBeTruthy();

  // Departed student hidden by default, shown & labeled when toggled on.
  expect(screen.queryByText('Lê Đã Rời Lớp')).toBeNull();
  fireEvent.click(screen.getByLabelText('Hiện học viên đã rời lớp'));
  const leftRow = screen.getByText('Lê Đã Rời Lớp').closest('tr')!;
  expect(within(leftRow).getByText('đã rời lớp')).toBeTruthy();
});

it('shows stale warning and applies neutral is-stale class on missing cells when stale=true', async () => {
  mockWindowApi(async () => ({ ...DAILY_SAMPLE, stale: true }));
  render(<ClassSpeakingBoards cohortId="c-1" activeMemberIds={new Set(['st-active', 'st-unactivated'])} />);

  fireEvent.click(screen.getByRole('button', { name: /Bài Speaking hằng ngày/ }));
  await screen.findByText('Số có thể còn thiếu, tải lại sau.');

  const activeRow = screen.getByText('Nguyễn Minh An').closest('tr')!;
  const missingCell = within(activeRow).getAllByRole('cell')[2];
  expect(missingCell.className).toContain('is-missing');
  expect(missingCell.className).toContain('is-stale');
});

it('shows stale warning on speaking performance board when stale=true and treats missing stale as false', async () => {
  mockWindowApi(async () => ({ ...PERF_SAMPLE, stale: true }));
  render(<ClassSpeakingBoards cohortId="c-1" activeMemberIds={new Set(['st-active', 'st-unactivated'])} />);

  fireEvent.click(screen.getByRole('button', { name: /Hiệu suất Speaking/ }));
  await screen.findByText('Số có thể còn thiếu, tải lại sau.');
  expect(normalizeSpeakingPerformancePayload(PERF_SAMPLE)?.stale).toBe(false);
  expect(normalizeSpeakingPerformancePayload({ ...PERF_SAMPLE, stale: true })?.stale).toBe(true);
});

it('shows separate backend student_flags and work_flags, exact label/why, and solo-open delay note', async () => {
  mockWindowApi(async () => PERF_SAMPLE);
  render(<ClassSpeakingBoards cohortId="c-1" activeMemberIds={new Set(['st-active', 'st-unactivated'])} />);

  fireEvent.click(screen.getByRole('button', { name: /Hiệu suất Speaking/ }));
  await screen.findByText('Số bài nộp có thể trễ vài phút so với bảng hằng ngày.');
  await screen.findByText('Thiếu 2 bài liên tiếp');
  const activeRow = screen.getByText('Nguyễn Minh An').closest('tr')!;
  const flagsCell = within(activeRow).getAllByRole('cell')[6];
  expect(within(flagsCell).getByText('Chưa nộp 2 bài gần nhất')).toBeTruthy();
  expect(within(flagsCell).getByText('Audio nhỏ')).toBeTruthy();
  expect(within(flagsCell).getByText('Cần kiểm tra micro trước khi chốt điểm')).toBeTruthy();
  expect(within(flagsCell).getByText('Học viên')).toBeTruthy();
  expect(within(flagsCell).getByText('Kỹ thuật')).toBeTruthy();
  expect(screen.getAllByText('chưa kích hoạt').length).toBeGreaterThanOrEqual(2);
  expect(screen.queryByText('Lê Đã Rời Lớp')).toBeNull();
});

it('sequences performance request AFTER daily finishes when both are opened together (B2)', async () => {
  const dailyDef = deferred<typeof DAILY_SAMPLE>();
  const calls: string[] = [];
  mockWindowApi(async (path) => {
    calls.push(path);
    if (path.includes('speaking-daily')) return dailyDef.promise;
    return PERF_SAMPLE;
  });

  render(<ClassSpeakingBoards cohortId="c-1" activeMemberIds={new Set(['st-active'])} />);
  fireEvent.click(screen.getByRole('button', { name: /Bài Speaking hằng ngày/ }));
  fireEvent.click(screen.getByRole('button', { name: /Hiệu suất Speaking/ }));

  // Performance must wait while daily is still in flight.
  expect(calls).toEqual(['/admin/cohorts/c-1/speaking-daily?days=21']);

  await act(async () => {
    dailyDef.resolve(DAILY_SAMPLE);
    await dailyDef.promise;
  });

  await waitFor(() => {
    expect(calls).toEqual([
      '/admin/cohorts/c-1/speaking-daily?days=21',
      '/admin/cohorts/c-1/speaking-performance',
    ]);
  });
  await screen.findByText('Thiếu 2 bài liên tiếp');
  // Since daily reconciled right before perf, solo-open delay note must NOT appear.
  expect(screen.queryByText('Số bài nộp có thể trễ vài phút so với bảng hằng ngày.')).toBeNull();
});

it('renders empty states and error state on malformed payload without crashing', async () => {
  const api = mockWindowApi(async (path) => {
    if (path.includes('speaking-daily')) return { tasks: [], students: [], assignment_count: 0, stale: false };
    return { items: [], assignment_count: 0, kinds: [] };
  });

  render(<ClassSpeakingBoards cohortId="c-1" activeMemberIds={new Set()} />);
  fireEvent.click(screen.getByRole('button', { name: /Bài Speaking hằng ngày/ }));
  await screen.findByText('Lớp chưa có bài Speaking hằng ngày.');
  fireEvent.click(screen.getByRole('button', { name: /Hiệu suất Speaking/ }));
  await screen.findByText('Lớp chưa có bài Speaking nào được nộp.');

  api.getWith.mockResolvedValueOnce({ bad: true });
  fireEvent.change(screen.getByLabelText('Ngày có bài gần nhất'), { target: { value: '60' } });
  await screen.findByText('Dữ liệu bài Speaking hằng ngày không đúng định dạng.');
});

it('aborts in-flight requests on collapse and unmount', async () => {
  const signals: AbortSignal[] = [];
  mockWindowApi(async (_path, signal) => {
    if (signal) signals.push(signal);
    return new Promise(() => {});
  });

  const view = render(<ClassSpeakingBoards cohortId="c-1" activeMemberIds={new Set()} />);
  const dailyBtn = screen.getByRole('button', { name: /Bài Speaking hằng ngày/ });
  fireEvent.click(dailyBtn);
  expect(signals).toHaveLength(1);
  expect(signals[0].aborted).toBe(false);

  // Collapsing aborts the first request.
  fireEvent.click(dailyBtn);
  expect(signals[0].aborted).toBe(true);

  // Re-opening and unmounting aborts the second request.
  fireEvent.click(dailyBtn);
  expect(signals).toHaveLength(2);
  expect(signals[1].aborted).toBe(false);
  view.unmount();
  expect(signals[1].aborted).toBe(true);
});

it('starts queued performance request with delay note if daily is collapsed while in flight (M1)', async () => {
  const dailyDef = deferred<typeof DAILY_SAMPLE>();
  const calls: string[] = [];
  mockWindowApi(async (path) => {
    calls.push(path);
    if (path.includes('speaking-daily')) return dailyDef.promise;
    return PERF_SAMPLE;
  });

  render(<ClassSpeakingBoards cohortId="c-1" activeMemberIds={new Set(['st-active'])} />);
  const dailyBtn = screen.getByRole('button', { name: /Bài Speaking hằng ngày/ });
  const perfBtn = screen.getByRole('button', { name: /Hiệu suất Speaking/ });

  fireEvent.click(dailyBtn);
  fireEvent.click(perfBtn);
  expect(calls).toEqual(['/admin/cohorts/c-1/speaking-daily?days=21']);

  // Collapsing daily while still in flight must NOT leave performance stuck loading.
  fireEvent.click(dailyBtn);

  await waitFor(() => {
    expect(calls).toEqual([
      '/admin/cohorts/c-1/speaking-daily?days=21',
      '/admin/cohorts/c-1/speaking-performance',
    ]);
  });
  await screen.findByText('Thiếu 2 bài liên tiếp');
  expect(screen.getByText('Số bài nộp có thể trễ vài phút so với bảng hằng ngày.')).toBeTruthy();
});

it('starts queued performance request with delay note if daily fails (L4)', async () => {
  const dailyDef = deferred<typeof DAILY_SAMPLE>();
  mockWindowApi(async (path) => {
    if (path.includes('speaking-daily')) return dailyDef.promise;
    return PERF_SAMPLE;
  });

  render(<ClassSpeakingBoards cohortId="c-1" activeMemberIds={new Set(['st-active'])} />);
  fireEvent.click(screen.getByRole('button', { name: /Bài Speaking hằng ngày/ }));
  fireEvent.click(screen.getByRole('button', { name: /Hiệu suất Speaking/ }));

  await act(async () => {
    dailyDef.reject(new Error('network error'));
    try {
      await dailyDef.promise;
    } catch {
      // expected rejection
    }
  });

  await screen.findByText('Thiếu 2 bài liên tiếp');
  expect(screen.getByText('Số bài nộp có thể trễ vài phút so với bảng hằng ngày.')).toBeTruthy();
});

it('keeps departed-student toggle visible on performance board when daily is collapsed (M2)', async () => {
  mockWindowApi(async (path) => {
    if (path.includes('speaking-daily')) return DAILY_SAMPLE;
    return PERF_SAMPLE;
  });

  render(<ClassSpeakingBoards cohortId="c-1" activeMemberIds={new Set(['st-active', 'st-unactivated'])} />);
  const dailyBtn = screen.getByRole('button', { name: /Bài Speaking hằng ngày/ });
  fireEvent.click(dailyBtn);
  await screen.findByText('Nguyễn Minh An');
  fireEvent.click(dailyBtn);

  fireEvent.click(screen.getByRole('button', { name: /Hiệu suất Speaking/ }));
  await screen.findByText('Thiếu 2 bài liên tiếp');
  expect(screen.queryByText('Lê Đã Rời Lớp')).toBeNull();

  const toggle = screen.getByLabelText('Hiện học viên đã rời lớp');
  fireEvent.click(toggle);
  const leftRow = screen.getByText('Lê Đã Rời Lớp').closest('tr')!;
  expect(within(leftRow).getByText('đã rời lớp')).toBeTruthy();
});

it('keeps delay note on performance board when daily response is stale: true', async () => {
  mockWindowApi(async (path) => {
    if (path.includes('speaking-daily')) return { ...DAILY_SAMPLE, stale: true };
    return PERF_SAMPLE;
  });

  render(<ClassSpeakingBoards cohortId="c-1" activeMemberIds={new Set(['st-active'])} />);
  fireEvent.click(screen.getByRole('button', { name: /Bài Speaking hằng ngày/ }));
  await screen.findByText('Nguyễn Minh An');

  fireEvent.click(screen.getByRole('button', { name: /Hiệu suất Speaking/ }));
  await screen.findByText('Thiếu 2 bài liên tiếp');
  expect(screen.getByText('Số bài nộp có thể trễ vài phút so với bảng hằng ngày.')).toBeTruthy();
});

it('marks cached grid stale and restores delay note after a failed reload, then clears both on retry', async () => {
  let dailyCalls = 0;
  mockWindowApi(async (path) => {
    if (path.includes('speaking-daily')) {
      dailyCalls += 1;
      if (dailyCalls === 2) throw new Error('Tạm mất kết nối');
      return DAILY_SAMPLE;
    }
    return PERF_SAMPLE;
  });

  render(<ClassSpeakingBoards cohortId="c-1" activeMemberIds={new Set(['st-active'])} />);
  fireEvent.click(screen.getByRole('button', { name: /Bài Speaking hằng ngày/ }));
  await screen.findByText('Nguyễn Minh An');

  const getMissingCell = () => {
    const dailyGrid = screen.getByRole('region', { name: 'Lưới bài Speaking hằng ngày, có thể cuộn ngang' });
    const activeRow = within(dailyGrid).getByText('Nguyễn Minh An').closest('tr')!;
    return within(activeRow).getAllByRole('cell')[2];
  };
  expect(getMissingCell().className).toContain('is-missing');
  expect(getMissingCell().className).not.toContain('is-stale');

  fireEvent.click(screen.getByRole('button', { name: 'Tải lại' }));
  await screen.findByText('Không đọc được bảng bài Speaking hằng ngày');
  expect(screen.getByText('Đang giữ số của lần tải trước — chưa đối chiếu lại được.')).toBeTruthy();
  expect(getMissingCell().className).toContain('is-stale');

  fireEvent.click(screen.getByRole('button', { name: /Hiệu suất Speaking/ }));
  await screen.findByText('Thiếu 2 bài liên tiếp');
  expect(screen.getByText('Số bài nộp có thể trễ vài phút so với bảng hằng ngày.')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  await waitFor(() => {
    expect(screen.queryByText('Không đọc được bảng bài Speaking hằng ngày')).toBeNull();
  });
  expect(getMissingCell().className).toContain('is-missing');
  expect(getMissingCell().className).not.toContain('is-stale');
  expect(screen.queryByText('Số bài nộp có thể trễ vài phút so với bảng hằng ngày.')).toBeNull();
});

it('opening the daily grid after performance keeps the note until performance is read again', async () => {
  const calls: string[] = [];
  mockWindowApi(async (path) => { calls.push(path); return path.includes('speaking-daily') ? DAILY_SAMPLE : PERF_SAMPLE; });
  render(<ClassSpeakingBoards cohortId="c-1" activeMemberIds={new Set(['st-active'])} />);
  fireEvent.click(screen.getByRole('button', { name: /Hiệu suất Speaking/ }));
  await screen.findByText('Thiếu 2 bài liên tiếp');
  fireEvent.click(screen.getByRole('button', { name: /Bài Speaking hằng ngày/ }));
  await screen.findByRole('region', { name: /Lưới bài Speaking hằng ngày/ });
  await waitFor(() => {
    const reads = calls.filter((path) => path.includes('speaking-performance')).length;
    const note = Boolean(screen.queryByText('Số bài nộp có thể trễ vài phút so với bảng hằng ngày.'));
    expect({ reads, note }).not.toEqual({ reads: 1, note: false });
  });
});

it('renders Đã rời lớp / Chưa có tài khoản / Không được giao bài này on none cells (920)', async () => {
  mockWindowApi(async () => ({
    tasks: [
      { id: 't1', title: 'B1', day: '2026-12-01', due_at: null },
      { id: 't2', title: 'B2', day: '2026-12-02', due_at: null },
      { id: 't3', title: 'B3', day: '2026-12-03', due_at: null },
    ],
    students: [{
      student_id: 'st-1',
      name: 'Học viên A',
      student_code: 'HV1',
      activated: false,
      cells: [
        { state: 'none', score: null, session_id: null, reason: 'left' },
        { state: 'none', score: null, session_id: null, reason: 'no-account' },
        { state: 'none', score: null, session_id: null },
      ],
      done: 0,
      missing: 0,
      streak: 0,
      avg_band: null,
    }],
    assignment_count: 3,
    stale: false,
  }));

  render(<ClassSpeakingBoards cohortId="c-1" activeMemberIds={new Set(['st-1'])} />);
  fireEvent.click(screen.getByRole('button', { name: /Bài Speaking hằng ngày/ }));
  await screen.findByRole('region', { name: /Lưới bài Speaking hằng ngày/ });

  expect(screen.getByLabelText('Đã rời lớp').textContent).toBe('—');
  expect(screen.getByLabelText('Chưa có tài khoản').textContent).toBe('—');
  expect(screen.getByLabelText('Không được giao bài này').textContent).toBe('—');
});
