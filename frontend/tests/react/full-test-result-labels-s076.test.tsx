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

// SPK-RAW-ENGLISH-LABELS-1 (D-340): the hero eyebrow reads Vietnamese.
describe('SPK-RAW-ENGLISH-LABELS-1: full-test result hero label', () => {
  it('labels the overall band "Band tổng quan", with no raw "Overall Band Score"', async () => {
    const getWith = vi.fn(async (path: string) => {
      if (path === '/api/grammar/categories') return [];
      return {
        result_status: 'ready',
        results_ready: true,
        chain_verified: true,
        overall_band: 7.0,
        band_fc: 7.0,
        band_lr: 7.0,
        band_gra: 6.5,
        band_p: 7.5,
        parts: [1, 2, 3].map((part) => ({
          part, session_id: `s-p${part}`, topic: `Topic ${part}`, status: 'completed',
          questions_count: part === 2 ? 1 : 5, band_avg: 7.0,
        })),
        top_strengths: [], top_improvements: [], top_grammar_issues: [], pronunciation: null,
      };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { base: '', getWith } });

    render(<FullTestResultBehavior />);

    expect(await screen.findByText('Band tổng quan')).toBeTruthy();
    expect(document.body.textContent).not.toContain('Overall Band Score');
  });
});
