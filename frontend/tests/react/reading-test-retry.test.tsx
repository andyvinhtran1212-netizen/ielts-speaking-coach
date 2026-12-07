import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = { status: 'signed-in', user: { id: 'learner-s045' } };

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { ReadingTestBehavior } from '@/app/(authed-reading)/reading/test/reading-test-behavior';

beforeEach(() => {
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
  });
});
