import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const scope = vi.hoisted(() => ({
  profile: { id: 'admin-1', email: 'admin@aver.test', role: 'admin' },
  search: null as string | null,
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(scope.search ?? window.location.search),
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => scope.profile,
}));

import { AdminClassesDirectory } from '@/app/(authed-admin)/(classes)/admin/classes/admin-classes-directory';

const COURSES = [
  { id: 'course-1', code: 'C1', name: 'Nền tảng', is_active: true, sort_order: 1 },
];

const COHORTS = [
  {
    id: 'co-legacy',
    name: 'Lớp Mã Cũ',
    code_prefix: 'LEG',
    description: null,
    course_id: 'course-1',
    course: COURSES[0],
    member_count: 10,
    unactivated_count: 1,
    is_active: true,
    created_at: '2026-08-01T00:00:00Z',
  },
  {
    id: 'co-metered',
    name: 'Lớp Đã Đo Lượt',
    code_prefix: 'MET',
    description: null,
    course_id: 'course-1',
    course: COURSES[0],
    member_count: 12,
    unactivated_count: 0,
    is_active: true,
    created_at: '2026-09-01T00:00:00Z',
  },
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  scope.profile = { id: 'admin-1', email: 'admin@aver.test', role: 'admin' };
  scope.search = null;
  window.history.replaceState(null, '', '/admin/classes');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('K-D52-S028: /admin/classes ?metering=legacy filter', () => {
  it('default /admin/classes renders all active cohorts without requesting convert-class/pending', async () => {
    const getWith = vi.fn(async (path: string) => {
      if (path === '/admin/cohorts?with_rollup=true') return { cohorts: COHORTS, rollup_failed: false, course_lookup_failed: false };
      if (path === '/admin/courses') return { courses: COURSES };
      throw new Error(`unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get: getWith, getWith } });

    render(<AdminClassesDirectory />);

    expect(await screen.findByText('Lớp Mã Cũ')).toBeTruthy();
    expect(screen.getByText('Lớp Đã Đo Lượt')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Bộ lọc đang áp dụng' })).toBeNull();
    expect((screen.getByLabelText('Đo lượt') as HTMLSelectElement).value).toBe('all');
    expect(getWith.mock.calls.some(([p]) => String(p).includes('convert-class/pending'))).toBe(false);
  });

  it('reads ?metering=legacy on entry, fetches pending conversions, filters rows, and clears filter chip + URL cleanly', async () => {
    window.history.replaceState(null, '', '/admin/classes?metering=legacy');
    const getWith = vi.fn(async (path: string) => {
      if (path === '/admin/cohorts?with_rollup=true') return { cohorts: COHORTS, rollup_failed: false, course_lookup_failed: false };
      if (path === '/admin/courses') return { courses: COURSES };
      if (path === '/admin/credits/convert-class/pending') {
        return {
          items: [
            { cohort_id: 'co-legacy', cohort_name: 'Lớp Mã Cũ', course_code: 'C1', members: 10, pending_members: 4 },
          ],
        };
      }
      throw new Error(`unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get: getWith, getWith } });

    render(<AdminClassesDirectory />);

    expect(await screen.findByText('Lớp Mã Cũ')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('Lớp Đã Đo Lượt')).toBeNull());
    expect(screen.getByText('4 chưa chuyển đo lượt')).toBeTruthy();
    expect(screen.getByText('1 lớp')).toBeTruthy();

    const chips = screen.getByRole('region', { name: 'Bộ lọc đang áp dụng' });
    expect(within(chips).getByText('Đang lọc: Lớp chưa chuyển sang đo lượt')).toBeTruthy();
    expect((screen.getByLabelText('Đo lượt') as HTMLSelectElement).value).toBe('legacy');

    fireEvent.click(within(chips).getByRole('button', { name: 'Bỏ lọc đo lượt' }));

    expect(await screen.findByText('Lớp Đã Đo Lượt')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Bộ lọc đang áp dụng' })).toBeNull();
    expect((screen.getByLabelText('Đo lượt') as HTMLSelectElement).value).toBe('all');
    expect(window.location.search).toBe('');
  });

  it('selecting Chưa chuyển đo lượt updates URL to ?metering=legacy and fetches pending classes; error fails truthfully with Retry', async () => {
    let failPending = true;
    const getWith = vi.fn(async (path: string) => {
      if (path === '/admin/cohorts?with_rollup=true') return { cohorts: COHORTS, rollup_failed: false, course_lookup_failed: false };
      if (path === '/admin/courses') return { courses: COURSES };
      if (path === '/admin/credits/convert-class/pending') {
        if (failPending) throw Object.assign(new Error('credits_unavailable'), { status: 503 });
        return {
          items: [
            { cohort_id: 'co-legacy', cohort_name: 'Lớp Mã Cũ', course_code: 'C1', members: 10, pending_members: 3 },
          ],
        };
      }
      throw new Error(`unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get: getWith, getWith } });

    render(<AdminClassesDirectory />);
    expect(await screen.findByText('Lớp Đã Đo Lượt')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Đo lượt'), { target: { value: 'legacy' } });
    expect(window.location.search).toBe('?metering=legacy');

    const alert = await screen.findByText('Không tải được danh sách lớp chưa chuyển sang đo lượt');
    expect(alert).toBeTruthy();
    expect(screen.queryByText('Không có lớp nào chưa chuyển sang đo lượt')).toBeNull();

    failPending = false;
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));

    expect(await screen.findByText('Lớp Mã Cũ')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('Lớp Đã Đo Lượt')).toBeNull());
    expect(screen.getByText('3 chưa chuyển đo lượt')).toBeTruthy();
  });

  it('discards stale pending conversion response after switching account', async () => {
    window.history.replaceState(null, '', '/admin/classes?metering=legacy');
    const pendingReq1 = deferred<{ items: Array<{ cohort_id: string; pending_members: number }> }>();
    const pendingReq2 = deferred<{ items: Array<{ cohort_id: string; pending_members: number }> }>();
    let pendingCount = 0;

    const getWith = vi.fn(async (path: string) => {
      if (path === '/admin/cohorts?with_rollup=true') return { cohorts: COHORTS, rollup_failed: false, course_lookup_failed: false };
      if (path === '/admin/courses') return { courses: COURSES };
      if (path === '/admin/credits/convert-class/pending') {
        pendingCount += 1;
        return pendingCount === 1 ? pendingReq1.promise : pendingReq2.promise;
      }
      throw new Error(`unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get: getWith, getWith } });

    const view = render(<AdminClassesDirectory />);
    await waitFor(() => expect(pendingCount).toBe(1));

    scope.profile = { id: 'admin-2', email: 'other@aver.test', role: 'admin' };
    view.rerender(<AdminClassesDirectory />);
    await waitFor(() => expect(pendingCount).toBe(2));

    // Resolve stale first account response with co-legacy, second with co-metered
    pendingReq1.resolve({ items: [{ cohort_id: 'co-legacy', pending_members: 99 }] });
    pendingReq2.resolve({ items: [{ cohort_id: 'co-metered', pending_members: 2 }] });

    expect(await screen.findByText('Lớp Đã Đo Lượt')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('Lớp Mã Cũ')).toBeNull());
    expect(screen.getByText('2 chưa chuyển đo lượt')).toBeTruthy();
    expect(screen.queryByText('99 chưa chuyển đo lượt')).toBeNull();
  });

  it('shows loading bar copy while pending fetch is in flight and skips pending fetch if filter switches back to all mid-load', async () => {
    window.history.replaceState(null, '', '/admin/classes?metering=legacy');
    const cohortsReq = deferred<{ cohorts: typeof COHORTS; rollup_failed: boolean; course_lookup_failed: boolean }>();
    const pendingReq = deferred<{ items: Array<{ cohort_id: string; pending_members: number }> }>();
    const getWith = vi.fn(async (path: string) => {
      if (path === '/admin/cohorts?with_rollup=true') return cohortsReq.promise;
      if (path === '/admin/courses') return { courses: COURSES };
      if (path === '/admin/credits/convert-class/pending') return pendingReq.promise;
      throw new Error(`unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get: getWith, getWith } });

    render(<AdminClassesDirectory />);
    expect(screen.getByText('Đang tải số lớp chưa chuyển đo lượt…')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Đo lượt'), { target: { value: 'all' } });
    cohortsReq.resolve({ cohorts: COHORTS, rollup_failed: false, course_lookup_failed: false });

    expect(await screen.findByText('Lớp Đã Đo Lượt')).toBeTruthy();
    expect(screen.getByText('2 lớp')).toBeTruthy();
    expect(getWith.mock.calls.some(([p]) => String(p).includes('convert-class/pending'))).toBe(false);
  });

  it('synchronizes metering filter on query-only navigation without remounting or refetching cohorts', async () => {
    scope.search = 'metering=legacy';
    window.history.replaceState(null, '', '/admin/classes?metering=legacy');
    let cohortsCalls = 0;
    let pendingCalls = 0;
    const getWith = vi.fn(async (path: string) => {
      if (path === '/admin/cohorts?with_rollup=true') {
        cohortsCalls += 1;
        return { cohorts: COHORTS, rollup_failed: false, course_lookup_failed: false };
      }
      if (path === '/admin/courses') return { courses: COURSES };
      if (path === '/admin/credits/convert-class/pending') {
        pendingCalls += 1;
        return {
          items: [
            { cohort_id: 'co-legacy', cohort_name: 'Lớp Mã Cũ', course_code: 'C1', members: 10, pending_members: 4 },
          ],
        };
      }
      throw new Error(`unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get: getWith, getWith } });

    const view = render(<AdminClassesDirectory />);

    expect(await screen.findByText('Lớp Mã Cũ')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('Lớp Đã Đo Lượt')).toBeNull());
    expect(screen.getByText('1 lớp')).toBeTruthy();
    expect((screen.getByLabelText('Đo lượt') as HTMLSelectElement).value).toBe('legacy');
    expect(cohortsCalls).toBe(1);
    expect(pendingCalls).toBe(1);

    // Query-only transition from /admin/classes?metering=legacy to /admin/classes
    scope.search = '';
    window.history.replaceState(null, '', '/admin/classes');
    view.rerender(<AdminClassesDirectory />);

    expect(await screen.findByText('Lớp Đã Đo Lượt')).toBeTruthy();
    expect(screen.getByText('2 lớp')).toBeTruthy();
    expect((screen.getByLabelText('Đo lượt') as HTMLSelectElement).value).toBe('all');
    expect(screen.queryByRole('region', { name: 'Bộ lọc đang áp dụng' })).toBeNull();
    expect(cohortsCalls).toBe(1);
    expect(pendingCalls).toBe(1);

    // Query-only transition back to /admin/classes?metering=legacy refetches pending conversions
    scope.search = 'metering=legacy';
    window.history.replaceState(null, '', '/admin/classes?metering=legacy');
    view.rerender(<AdminClassesDirectory />);

    await waitFor(() => expect(pendingCalls).toBe(2));
    await waitFor(() => expect(screen.queryByText('Lớp Đã Đo Lượt')).toBeNull());
    expect((screen.getByLabelText('Đo lượt') as HTMLSelectElement).value).toBe('legacy');
    expect(screen.getByText('4 chưa chuyển đo lượt')).toBeTruthy();
    expect(cohortsCalls).toBe(1);
  });
});
