import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FullTestResultBehavior } from '@/app/(authed-full-test-result)/speaking/full-test/result/full-test-result-behavior';
import { metadata as fullTestResultMetadata } from '@/app/(authed-full-test-result)/speaking/full-test/result/page';
import { SpeakingShell } from '@/app/(authed-speaking)/speaking/page-shell';
import { SpeakingStats } from '@/app/(authed-speaking)/speaking/speaking-stats';
import { TAB_DEFS } from '@/lib/speaking-copy.mjs';

const state = vi.hoisted(() => ({
  user: { id: '550e8400-e29b-41d4-a716-446655440000' },
  sessions: [] as any[],
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams('p1=s-p1'),
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: state.user }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/app/(authed-speaking)/speaking/speaking-charts', () => ({
  destroyCharts: () => undefined,
  observeThemeFlip: () => () => undefined,
  renderCharts: () => undefined,
}));
vi.mock('@/lib/session-api', () => ({
  getSessionHistory: async () => ({
    sessions: state.sessions,
    total: state.sessions.length,
    total_pages: 1,
    page: 1,
  }),
}));

beforeEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/speaking');
  state.sessions = [
    {
      id: 's-full-1',
      started_at: '2026-12-06T10:00:00Z',
      part: 1,
      mode: 'test_full',
      topic: 'Travel|||Food|||Music',
      overall_band: 7.0,
      status: 'completed',
    },
  ];
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => ({})),
      getWith: vi.fn(async () => ({
        overall_band: 7.0,
        parts: [],
        criteria: {},
        strengths: [],
        improvements: [],
        grammar_issues: [],
      })),
    },
  });
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    value: () => ({ auth: { getSession: async () => ({ data: { session: { user: state.user } } }) } }),
  });
});

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});

describe('K-D52-S065: Speaking AI 3-Part test uses distinct Vietnamese label', () => {
  it('renders "Thi thử Speaking 3 Part (AI chấm)" on Speaking entry card, setup tab, CTA, and test_full history badge', async () => {
    render(<><SpeakingShell /><SpeakingStats /></>);

    const card = screen.getByRole('link', { name: 'Mở chế độ Thi thử Speaking 3 Part (AI chấm)' });
    expect(within(card).getByRole('heading', { name: 'Thi thử Speaking 3 Part (AI chấm)' })).toBeTruthy();

    expect(screen.getByRole('heading', { name: 'Thi thử Speaking 3 Part (AI chấm)', level: 1 })).toBeTruthy();
    expect(screen.getByRole('button', { name: '🏆 Bắt đầu Thi thử Speaking 3 Part (AI chấm)' })).toBeTruthy();
    expect(TAB_DEFS.find((def) => def.tab === 'fulltest')?.label).toBe('Thi thử Speaking 3 Part (AI chấm)');

    await waitFor(() => expect(document.querySelectorAll('#history-tbody tr')).toHaveLength(1));
    const row = document.querySelector('#history-tbody tr') as HTMLElement;
    expect(within(row).getByText('Thi thử Speaking 3 Part (AI chấm)')).toBeTruthy();
  });

  it('replaces "Kết quả IELTS Mock Test" on /speaking/full-test/result with "Kết quả Thi thử Speaking 3 Part (AI chấm)"', () => {
    expect(fullTestResultMetadata.title).toBe('Kết quả Thi thử Speaking 3 Part (AI chấm) · Aver Learning');
    render(<FullTestResultBehavior />);

    expect(
      screen.getByRole('heading', { name: 'Kết quả Thi thử Speaking 3 Part (AI chấm)', level: 1 }),
    ).toBeTruthy();
    expect(screen.queryByText(/IELTS Mock Test/)).toBeNull();
  });
});
