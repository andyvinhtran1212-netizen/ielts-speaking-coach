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
  expect(within(section).getByText('Còn thiếu band: speaking')).toBeTruthy();
  expect(within(section).queryByRole('button', { name: 'Xem thêm kết quả' })).toBeNull();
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
