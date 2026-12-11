import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { FullTestBehavior } from '@/app/(authed-full-test)/tests/full-test-behavior';

let authState: { status: 'loading' | 'signed-in' | 'signed-out'; user: { id: string } | null } = {
  status: 'signed-in',
  user: { id: 'learner-pending-1' },
};

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => authState,
}));

beforeEach(() => {
  authState = { status: 'signed-in', user: { id: 'learner-pending-1' } };
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as any).api;
});

it('D-129: renders "Lượt thi thử chưa có kết quả" with speaking_pending first and sitting_id hrefs', async () => {
  const getWith = vi.fn(async (path: string) => {
    if (path === '/api/mock-exams') return { exams: [] };
    if (path === '/api/student/tests') return { results: [], results_next_cursor: null, degraded: [] };
    if (path === '/api/mock-exams/my-sittings') {
      return {
        sittings: [
          { sitting_id: 'sit-wait-1', code: 'MK-WAIT', title: 'Đề chờ chấm', status: 'all_submitted' },
          { sitting_id: 'sit-spk-1', code: 'MK-SPK', title: null, status: 'speaking_pending' },
          { sitting_id: 'sit-rel-1', code: 'MK-REL', title: 'Đã công bố', status: 'released' },
        ],
      };
    }
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

  render(<FullTestBehavior />);
  const section = await screen.findByRole('region', { name: 'Lượt thi thử chưa có kết quả' });
  const cards = within(section).getAllByRole('article');
  expect(cards).toHaveLength(2);
  expect(within(cards[0]).getByText('MK-SPK')).toBeTruthy();
  expect(within(cards[0]).getByText('Còn phần Speaking')).toBeTruthy();
  expect(within(cards[0]).getByRole('link', { name: 'Làm phần Speaking →' }).getAttribute('href')).toBe(
    '/mock-exam?sitting=sit-spk-1',
  );

  expect(within(cards[1]).getByText('Đề chờ chấm')).toBeTruthy();
  expect(within(cards[1]).getByText('Đang chờ chấm')).toBeTruthy();
  expect(within(cards[1]).getByRole('link', { name: 'Xem trạng thái' }).getAttribute('href')).toBe(
    '/mock-exam?sitting=sit-wait-1',
  );
  expect(within(section).queryByText('Đã công bố')).toBeNull();
  expect(getWith).toHaveBeenCalledWith(
    '/api/mock-exams/my-sittings',
    undefined,
    expect.objectContaining({ noRedirect: true }),
  );
});

it('D-129: hides pending sittings section when my-sittings returns no eligible sittings', async () => {
  const getWith = vi.fn(async (path: string) => {
    if (path === '/api/mock-exams') return { exams: [] };
    if (path === '/api/student/tests') return { results: [], results_next_cursor: null, degraded: [] };
    if (path === '/api/mock-exams/my-sittings') {
      return {
        sittings: [
          { sitting_id: 'sit-live', code: 'MK-LIVE', title: 'Đang làm', status: 'lrw_in_progress' },
          { sitting_id: 'sit-rel', code: 'MK-REL', title: 'Đã công bố', status: 'released' },
        ],
      };
    }
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

  render(<FullTestBehavior />);
  await screen.findByText('Hiện chưa có kỳ thi nào được mở');
  await waitFor(() => expect(getWith).toHaveBeenCalledWith('/api/mock-exams/my-sittings', undefined, expect.any(Object)));
  expect(screen.queryByRole('region', { name: 'Lượt thi thử chưa có kết quả' })).toBeNull();
});

it('D-129: hides pending sittings section on load error without blocking open exams or published results', async () => {
  const getWith = vi.fn(async (path: string) => {
    if (path === '/api/mock-exams') return { exams: [{ id: 'ex-1', code: 'MK-OPEN', title: 'Kỳ thi đang mở' }] };
    if (path === '/api/student/tests') return { results: [], results_next_cursor: null, degraded: [] };
    if (path === '/api/mock-exams/my-sittings') throw new Error('500 failed');
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

  render(<FullTestBehavior />);
  expect(await screen.findByText('Kỳ thi đang mở')).toBeTruthy();
  await waitFor(() => expect(getWith).toHaveBeenCalledWith('/api/mock-exams/my-sittings', undefined, expect.any(Object)));
  expect(screen.queryByRole('region', { name: 'Lượt thi thử chưa có kết quả' })).toBeNull();
});

it('D-129: waits for signed-in auth and hides pending sittings on 401 with noRedirect without redirecting', async () => {
  authState = { status: 'loading', user: null };
  const getWith = vi.fn(async (path: string) => {
    if (path === '/api/mock-exams') return { exams: [] };
    if (path === '/api/student/tests') return { results: [], results_next_cursor: null, degraded: [] };
    if (path === '/api/mock-exams/my-sittings') {
      throw Object.assign(new Error('Unauthorized'), { status: 401 });
    }
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

  const view = render(<FullTestBehavior />);
  expect(getWith).not.toHaveBeenCalled();

  authState = { status: 'signed-in', user: { id: 'learner-pending-1' } };
  view.rerender(<FullTestBehavior />);

  await screen.findByText('Hiện chưa có kỳ thi nào được mở');
  await waitFor(() =>
    expect(getWith).toHaveBeenCalledWith(
      '/api/mock-exams/my-sittings',
      undefined,
      expect.objectContaining({ noRedirect: true }),
    ),
  );
  expect(screen.queryByRole('region', { name: 'Lượt thi thử chưa có kết quả' })).toBeNull();
  expect(window.location.pathname).not.toBe('/login');
});
