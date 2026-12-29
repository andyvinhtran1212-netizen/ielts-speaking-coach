import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { FullTestBehavior } from '@/app/(authed-full-test)/tests/full-test-behavior';
import { MockResultBehavior } from '@/app/(authed-mock-result)/tests/mock/result/mock-result-behavior';

let sittingQuery = 'sit-pending-1';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(sittingQuery ? `sitting=${sittingQuery}` : ''),
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-p7' } }),
}));

beforeEach(() => {
  sittingQuery = 'sit-pending-1';
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('lists published mock results from GET /api/student/tests even when open exams is empty and supports Xem thêm', async () => {
  const getWith = vi.fn(async (path: string) => {
    if (path === '/api/mock-exams') return { exams: [] };
    if (path === '/api/student/tests') {
      return {
        results: [
          {
            kind: 'mock',
            id: 'sit-rel-1',
            title: 'Kỳ thi thử 01',
            submitted_at: '2026-12-01T10:00:00Z',
            state: 'released',
            overall: 7.0,
            pending_skills: [],
          },
          {
            kind: 'mock',
            id: 'sit-wait-1',
            title: 'Kỳ thi thử đang chấm',
            submitted_at: '2026-12-06T09:00:00Z',
            state: 'reviewing',
            overall: null,
          },
        ],
        results_next_cursor: 'page-2',
        degraded: [],
      };
    }
    if (path === '/api/student/tests?cursor=page-2') {
      return {
        results: [
          {
            kind: 'mock',
            id: 'sit-rel-2',
            title: 'Kỳ thi thử 02',
            submitted_at: '2026-11-20T10:00:00Z',
            state: 'released',
            overall: null,
            pending_skills: ['speaking'],
          },
        ],
        results_next_cursor: null,
        degraded: [],
      };
    }
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

  render(<FullTestBehavior />);
  const section = await screen.findByRole('region', { name: 'Kết quả thi thử đã công bố' });
  expect(await within(section).findByText('Kỳ thi thử 01')).toBeTruthy();
  expect(within(section).getByText('Overall 7.0')).toBeTruthy();
  expect(within(section).queryByText('Kỳ thi thử đang chấm')).toBeNull();
  const link1 = within(section).getByRole('link', { name: /Xem kết quả/ });
  expect(link1.getAttribute('href')).toBe('/tests/mock/result?sitting=sit-rel-1');

  const moreBtn = within(section).getByRole('button', { name: 'Xem thêm kết quả' });
  fireEvent.click(moreBtn);
  expect(await within(section).findByText('Kỳ thi thử 02')).toBeTruthy();
  // D-431: the learner sees the skill name, not its code.
  expect(within(section).getByText('Chưa có band: Speaking')).toBeTruthy();
  expect(within(section).queryByRole('button', { name: 'Xem thêm kết quả' })).toBeNull();
});

it('names every missing skill in learner words and keeps an unknown code as it came (D-431)', async () => {
  const getWith = vi.fn(async (path: string) => {
    if (path === '/api/mock-exams') return { exams: [] };
    if (path === '/api/student/tests') {
      return {
        results: [
          {
            kind: 'mock',
            id: 'sit-rel-3',
            title: 'Kỳ thi thử 03',
            submitted_at: '2026-12-10T10:00:00Z',
            state: 'released',
            overall: null,
            pending_skills: ['listening', 'reading', 'grammar_x'],
          },
        ],
        results_next_cursor: null,
        degraded: [],
      };
    }
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

  render(<FullTestBehavior />);
  const section = await screen.findByRole('region', { name: 'Kết quả thi thử đã công bố' });
  expect(await within(section).findByText('Chưa có band: Listening, Reading, grammar_x')).toBeTruthy();
  expect(within(section).queryByText(/Còn thiếu band/)).toBeNull();
});

it('names missing skills where Object.hasOwn does not exist (Safari 15.0–15.3)', async () => {
  const original = Object.hasOwn;
  // @ts-expect-error simulate an engine without Object.hasOwn
  delete Object.hasOwn;
  try {
    const getWith = vi.fn(async (path: string) => {
      if (path === '/api/mock-exams') return { exams: [] };
      if (path === '/api/student/tests') {
        return {
          results: [
            {
              kind: 'mock',
              id: 'sit-rel-4',
              title: 'Kỳ thi thử 04',
              submitted_at: '2026-12-11T10:00:00Z',
              state: 'released',
              overall: null,
              pending_skills: ['writing', 'toString'],
            },
          ],
          results_next_cursor: null,
          degraded: [],
        };
      }
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<FullTestBehavior />);
    const section = await screen.findByRole('region', { name: 'Kết quả thi thử đã công bố' });
    expect(await within(section).findByText('Chưa có band: Writing, toString')).toBeTruthy();
  } finally {
    Object.hasOwn = original;
  }
});

it('shows empty state without error/retry when no published mock results exist', async () => {
  const getWith = vi.fn(async (path: string) => {
    if (path === '/api/mock-exams') return { exams: [] };
    if (path === '/api/student/tests') return { results: [], results_next_cursor: null, degraded: [] };
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

  render(<FullTestBehavior />);
  const section = await screen.findByRole('region', { name: 'Kết quả thi thử đã công bố' });
  expect(await within(section).findByText('Chưa có kết quả thi thử nào được công bố')).toBeTruthy();
  expect(within(section).queryByRole('button', { name: 'Thử lại' })).toBeNull();
});

it('renders error notice + working "Thử lại" button when GET /api/student/tests fails or is degraded', async () => {
  let attempt = 0;
  const getWith = vi.fn(async (path: string) => {
    if (path === '/api/mock-exams') return { exams: [] };
    attempt += 1;
    if (attempt === 1) throw new Error('503 temporary');
    return {
      results: [
        {
          kind: 'mock',
          id: 'sit-retry-ok',
          title: 'Kỳ thi thử sau thử lại',
          submitted_at: '2026-12-05T10:00:00Z',
          state: 'released',
          overall: 6.5,
        },
      ],
      results_next_cursor: null,
      degraded: [],
    };
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

  render(<FullTestBehavior />);
  const section = await screen.findByRole('region', { name: 'Kết quả thi thử đã công bố' });
  const retryBtn = await within(section).findByRole('button', { name: 'Thử lại' });
  expect(within(section).getByText('Chưa tải được kết quả đã công bố')).toBeTruthy();

  fireEvent.click(retryBtn);
  expect(await within(section).findByText('Kỳ thi thử sau thử lại')).toBeTruthy();
  expect(within(section).queryByRole('button', { name: 'Thử lại' })).toBeNull();
});

it('renders back and practice navigation on the pending approval and error mock-result states', async () => {
  const getWith = vi.fn(async () => {
    throw Object.assign(new Error('Chờ giám khảo duyệt'), { status: 403 });
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

  const pendingView = render(<MockResultBehavior />);
  await screen.findByRole('heading', { name: 'Đang chờ giám khảo duyệt' });
  expect(screen.getByRole('link', { name: 'Về Thi thử' }).getAttribute('href')).toBe('/tests');
  expect(screen.getByRole('link', { name: 'Luyện tập trong lúc chờ' }).getAttribute('href')).toBe('/listening');

  pendingView.unmount();

  getWith.mockRejectedValueOnce(Object.assign(new Error('Server unavailable'), { status: 500 }));
  render(<MockResultBehavior />);
  await screen.findByText(/Không tải được kết quả:/);
  expect(screen.getByRole('link', { name: 'Về Thi thử' }).getAttribute('href')).toBe('/tests');
  expect(screen.getByRole('link', { name: 'Về Trang chủ' }).getAttribute('href')).toBe('/home');
});

it('keeps Xem thêm kết quả available when page 1 has only non-mock/unreleased rows with a next cursor (C1)', async () => {
  const getWith = vi.fn(async (path: string) => {
    if (path === '/api/mock-exams') return { exams: [] };
    if (path === '/api/student/tests') {
      return {
        results: [
          { kind: 'listening_full', id: 'l-1', title: 'Listening 1', submitted_at: '2026-12-06T09:00:00Z', state: null },
          { kind: 'mock', id: 'm-wait', title: 'Mock waiting', submitted_at: '2026-12-06T08:00:00Z', state: 'submitted' },
        ],
        results_next_cursor: 'p2',
        degraded: [],
      };
    }
    if (path === '/api/student/tests?cursor=p2') {
      return {
        results: [
          { kind: 'mock', id: 'm-rel-2', title: 'Mock trang 2', submitted_at: '2026-11-28T08:00:00Z', state: 'released', overall: 7.5 },
        ],
        results_next_cursor: null,
        degraded: [],
      };
    }
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

  render(<FullTestBehavior />);
  const section = await screen.findByRole('region', { name: 'Kết quả thi thử đã công bố' });
  const moreBtn = await within(section).findByRole('button', { name: 'Xem thêm kết quả' });
  expect(within(section).queryByText('Chưa có kết quả thi thử nào được công bố')).toBeNull();

  fireEvent.click(moreBtn);
  expect(await within(section).findByText('Mock trang 2')).toBeTruthy();
  expect(within(section).getByText('Overall 7.5')).toBeTruthy();
});

it('preserves page 1 items and retries the failed cursor when load-more fails (M2)', async () => {
  let page2Calls = 0;
  const getWith = vi.fn(async (path: string) => {
    if (path === '/api/mock-exams') return { exams: [] };
    if (path === '/api/student/tests') {
      return {
        results: [
          { kind: 'mock', id: 'm-1', title: 'Mock trang 1', submitted_at: '2026-12-05T08:00:00Z', state: 'released', overall: 6.5 },
        ],
        results_next_cursor: 'cursor-page-2',
        degraded: [],
      };
    }
    if (path === '/api/student/tests?cursor=cursor-page-2') {
      page2Calls += 1;
      if (page2Calls === 1) throw new Error('page 2 transient failure');
      return {
        results: [
          { kind: 'mock', id: 'm-2', title: 'Mock trang 2', submitted_at: '2026-12-01T08:00:00Z', state: 'released', overall: 7.0 },
        ],
        results_next_cursor: null,
        degraded: [],
      };
    }
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

  render(<FullTestBehavior />);
  const section = await screen.findByRole('region', { name: 'Kết quả thi thử đã công bố' });
  expect(await within(section).findByText('Mock trang 1')).toBeTruthy();

  fireEvent.click(within(section).getByRole('button', { name: 'Xem thêm kết quả' }));
  const retryMore = await within(section).findByRole('button', { name: 'Thử lại' });
  expect(within(section).getByText('Mock trang 1')).toBeTruthy();
  expect(within(section).getByText('Chưa tải được thêm kết quả')).toBeTruthy();

  fireEvent.click(retryMore);
  expect(await within(section).findByText('Mock trang 2')).toBeTruthy();
  expect(within(section).getByText('Mock trang 1')).toBeTruthy();
  expect(page2Calls).toBe(2);
});

it('aborts and ignores stale load-more responses after unmount or remount (M3)', async () => {
  let resolveStale!: (value: unknown) => void;
  let capturedSignal: AbortSignal | undefined;
  const stalePromise = new Promise((resolve) => { resolveStale = resolve; });
  const getWith = vi.fn((path: string, _params?: unknown, options?: { signal?: AbortSignal }) => {
    if (path === '/api/mock-exams') return Promise.resolve({ exams: [] });
    if (path === '/api/student/tests') {
      return Promise.resolve({
        results: [
          { kind: 'mock', id: 'm-1', title: 'Mock trang 1', submitted_at: '2026-12-05T08:00:00Z', state: 'released', overall: 6.5 },
        ],
        results_next_cursor: 'stale-cursor',
        degraded: [],
      });
    }
    if (path === '/api/student/tests?cursor=stale-cursor') {
      capturedSignal = options?.signal;
      return stalePromise;
    }
    return Promise.resolve({});
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

  const view = render(<FullTestBehavior />);
  const section = await screen.findByRole('region', { name: 'Kết quả thi thử đã công bố' });
  const moreBtn = await within(section).findByRole('button', { name: 'Xem thêm kết quả' });
  fireEvent.click(moreBtn);
  expect(capturedSignal?.aborted).toBe(false);

  view.unmount();
  expect(capturedSignal?.aborted).toBe(true);

  resolveStale({
    results: [
      { kind: 'mock', id: 'm-stale', title: 'Stale Mock', submitted_at: '2026-12-01T08:00:00Z', state: 'released', overall: 8.0 },
    ],
    results_next_cursor: null,
    degraded: [],
  });
  await Promise.resolve();
});

it('orders open exams with an active my_sitting_id ahead of unstarted open exams', async () => {
  const getWith = vi.fn(async (path: string) => {
    if (path === '/api/mock-exams') {
      return {
        exams: [
          {
            id: 'exam-new',
            code: 'MOCK-NEW',
            title: 'Kỳ thi chưa bắt đầu',
            status: 'open',
            my_sitting_id: null,
          },
          {
            id: 'exam-active',
            code: 'MOCK-ACTIVE',
            title: 'Kỳ thi đang làm dở',
            status: 'open',
            my_sitting_id: 'sit-active-1',
            exam_mode: 'continue',
          },
        ],
      };
    }
    if (path === '/api/student/tests') {
      return { results: [], results_next_cursor: null, degraded: [] };
    }
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

  render(<FullTestBehavior />);
  const section = await screen.findByRole('region', { name: 'Chọn kỳ thi để tiếp tục' });
  const headings = within(section).getAllByRole('heading', { level: 2 });
  expect(headings.map((h) => h.textContent)).toEqual([
    'Chọn kỳ thi để tiếp tục',
    'Kỳ thi đang làm dở',
    'Kỳ thi chưa bắt đầu',
  ]);
});
