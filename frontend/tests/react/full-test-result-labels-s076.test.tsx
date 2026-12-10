import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('p1=s-p1&p2=s-p2&p3=s-p3'),
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-s076' } }),
}));

vi.mock('@/lib/when-global-ready.mjs', () => ({
  whenGlobalReady: async () => true,
}));

import { FullTestResultBehavior } from '@/app/(authed-full-test-result)/speaking/full-test/result/full-test-result-behavior';

type WindowGlobals = {
  apiDescriptor: PropertyDescriptor | undefined;
  supabaseDescriptor: PropertyDescriptor | undefined;
};

let savedGlobals: WindowGlobals | null = null;

function restoreWindowProp(key: 'api' | 'getSupabase', descriptor: PropertyDescriptor | undefined) {
  if (descriptor) {
    Object.defineProperty(window, key, descriptor);
  } else {
    delete (window as unknown as Record<string, unknown>)[key];
  }
}

beforeEach(() => {
  savedGlobals = {
    apiDescriptor: Object.getOwnPropertyDescriptor(window, 'api'),
    supabaseDescriptor: Object.getOwnPropertyDescriptor(window, 'getSupabase'),
  };
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    value: () => ({
      auth: {
        getSession: async () => ({
          data: { session: { user: { id: 'learner-s076' } } },
        }),
      },
    }),
  });
});

afterEach(() => {
  cleanup();
  if (savedGlobals) {
    restoreWindowProp('api', savedGlobals.apiDescriptor);
    restoreWindowProp('getSupabase', savedGlobals.supabaseDescriptor);
    savedGlobals = null;
  }
  vi.restoreAllMocks();
});

describe('K-D52-S076: Speaking full-test result uses natural Vietnamese pending-score copy', () => {
  it('renders "điểm chính thức" instead of "điểm canonical" while 3-part results are still compiling', async () => {
    const getWith = vi.fn(async (path: string) => {
      if (path === '/api/grammar/categories') return [];
      return {
        result_status: 'pending',
        results_ready: false,
        results_sealed: false,
        is_mock_sitting: false,
        chain_verified: true,
        parts: [],
      };
    });
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { base: '', getWith },
    });

    render(<FullTestResultBehavior />);

    await waitFor(() => {
      expect(screen.getByText('Kết quả đang được tổng hợp')).toBeTruthy();
    });
    expect(
      screen.getByText(
        'Ba Part chưa có đủ điểm chính thức. Hãy đợi ít phút rồi tải lại trang; hệ thống sẽ không hiển thị điểm tạm.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/điểm canonical/i)).toBeNull();
  });
});
