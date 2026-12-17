import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState: { status: string; user: { id: string } | null } = {
  status: 'signed-in',
  user: { id: 'learner-s045' },
};

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { ReadingTestBehavior } from '@/app/(authed-reading)/reading/test/reading-test-behavior';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  authState.status = 'signed-in';
  authState.user = { id: 'learner-s045' };
  window.history.replaceState(null, '', '/reading/test');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as any).api;
  window.history.replaceState(null, '', '/');
});

describe('K-D52-S045 /reading/test retry action on load failure', () => {
  it('renders Thử lại on load failure and reloads tests using the selected module filter when clicked', async () => {
    let testCalls = 0;
    const requestedPaths: string[] = [];
    const getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/api/reading/test')) {
        requestedPaths.push(path);
        testCalls += 1;
        if (testCalls === 1 || testCalls === 2) {
          throw new Error('503 temporary backend error');
        }
        return {
          total: 1,
          items: [
            {
              test_id: 'AVR-READ-001',
              title: 'Academic Reading Practice 01',
              module: 'academic',
              passage_count: 3,
              total_questions: 40,
              time_limit_minutes: 60,
            },
          ],
        };
      }
      if (path.startsWith('/api/student/skill-hub')) {
        return { recent_attempts: [] };
      }
      return {};
    });

    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<ReadingTestBehavior />);

    const errorEl = await screen.findByText(/Không tải được danh sách bài thi\. Vui lòng thử lại\./);
    expect(errorEl.textContent).not.toContain('503 temporary backend error');

    const moduleSelect = screen.getByLabelText('Mô-đun') as HTMLSelectElement;
    fireEvent.change(moduleSelect, { target: { value: 'academic' } });

    const retryBtn = await screen.findByRole('button', { name: 'Thử lại' });
    fireEvent.click(retryBtn);

    expect(await screen.findByText('Academic Reading Practice 01')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
    expect(requestedPaths).toEqual([
      '/api/reading/test?limit=50&test_type=full',
      '/api/reading/test?module=academic&limit=50&test_type=full',
      '/api/reading/test?module=academic&limit=50&test_type=full',
    ]);
    const skillHubCalls = getWith.mock.calls.filter(([path]) => String(path).startsWith('/api/student/skill-hub'));
    expect(skillHubCalls).toHaveLength(1);
  });

  it('aborts in-flight requests and ignores late responses across module change and account switch', async () => {
    const firstAll = deferred<any>();
    const academicLoad = deferred<any>();
    const accountBLoad = deferred<any>();
    const signals: AbortSignal[] = [];

    const getWith = vi.fn((path: string, _headers?: unknown, opts?: { signal?: AbortSignal }) => {
      if (path.startsWith('/api/student/skill-hub')) {
        return Promise.resolve({ history: [] });
      }
      if (opts?.signal) signals.push(opts.signal);
      if (signals.length === 1) return firstAll.promise;
      if (signals.length === 2) return academicLoad.promise;
      return accountBLoad.promise;
    });

    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    const { rerender } = render(<ReadingTestBehavior />);
    await act(async () => { await Promise.resolve(); });
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);

    // Switching module aborts the stale request and ignores its late resolution.
    fireEvent.change(screen.getByLabelText('Mô-đun'), { target: { value: 'academic' } });
    await act(async () => { await Promise.resolve(); });
    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(true);

    await act(async () => {
      academicLoad.resolve({
        total: 1,
        items: [{ test_id: 'AVR-READ-ACAD', title: 'Academic Only Test', module: 'academic' }],
      });
      await Promise.resolve();
    });
    expect(screen.getByText('Academic Only Test')).toBeTruthy();

    await act(async () => {
      firstAll.resolve({
        total: 1,
        items: [{ test_id: 'AVR-READ-STALE', title: 'Stale Module Test', module: 'academic' }],
      });
      await Promise.resolve();
    });
    expect(screen.queryByText('Stale Module Test')).toBeNull();
    expect(screen.getByText('Academic Only Test')).toBeTruthy();

    // Switching account starts a fresh keyed request and ignores prior account's late failures.
    authState.user = { id: 'learner-s045-b' };
    rerender(<ReadingTestBehavior />);
    await act(async () => { await Promise.resolve(); });
    expect(signals).toHaveLength(3);
    expect(signals[1].aborted).toBe(true);
    expect(screen.queryByText('Academic Only Test')).toBeNull();

    await act(async () => {
      accountBLoad.resolve({
        total: 1,
        items: [{ test_id: 'AVR-READ-B', title: 'Learner B Test', module: 'academic' }],
      });
      await Promise.resolve();
    });
    expect(screen.getByText('Learner B Test')).toBeTruthy();
  });
});
