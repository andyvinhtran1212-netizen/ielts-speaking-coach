import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FullTestResultBehavior } from '@/app/(authed-full-test-result)/speaking/full-test/result/full-test-result-behavior';
import { metadata as fullTestResultMetadata } from '@/app/(authed-full-test-result)/speaking/full-test/result/page';
import { SpeakingShell } from '@/app/(authed-speaking)/speaking/page-shell';
import { SpeakingBehavior } from '@/app/(authed-speaking)/speaking/speaking-behavior';
import { SpeakingStats } from '@/app/(authed-speaking)/speaking/speaking-stats';
import { TAB_DEFS } from '@/lib/speaking-copy.mjs';

const state = vi.hoisted(() => ({
  user: { id: '550e8400-e29b-41d4-a716-446655440000' },
  sessions: [] as any[],
  post: null as any,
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
    {
      id: 's-mock-1',
      started_at: '2026-12-05T10:00:00Z',
      part: 1,
      mode: 'test_full',
      sitting_id: 'sit-4skill-1',
      topic: 'Mock Speaking',
      overall_band: 6.5,
      status: 'completed',
    },
  ];
  state.post = vi.fn(async () => { throw new Error('ECONNRESET'); });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (path: string) => {
        if (path === '/auth/me') return { id: state.user.id, permissions: ['all'] };
        if (path.startsWith('/topics')) return { topics: ['Travel', 'Food', 'Music'] };
        return {};
      }),
      getWith: vi.fn(async () => ({
        overall_band: 7.0,
        parts: [],
        criteria: {},
        strengths: [],
        improvements: [],
        grammar_issues: [],
      })),
      post: state.post,
      postWith: state.post,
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
  it('renders "Thi thử Speaking 3 Part (AI chấm)" on entry card, setup tab, facts group, CTA (including start-error reset), and test_full history badge', async () => {
    render(<><SpeakingShell /><SpeakingBehavior /><SpeakingStats /></>);

    const card = screen.getByRole('link', { name: 'Mở chế độ Thi thử Speaking 3 Part (AI chấm)' });
    expect(within(card).getByRole('heading', { name: 'Thi thử Speaking 3 Part (AI chấm)' })).toBeTruthy();

    expect(screen.getByRole('heading', { name: 'Thi thử Speaking 3 Part (AI chấm)', level: 1 })).toBeTruthy();
    const facts = document.querySelector('dl.speaking-mode-facts[aria-label="Thông tin chế độ Thi thử Speaking 3 Part (AI chấm)"]');
    expect(facts).toBeTruthy();
    expect(screen.getByLabelText('Thông tin chế độ Thi thử Speaking 3 Part (AI chấm)')).toBe(facts);

    const startBtn = screen.getByRole('button', { name: '🏆 Bắt đầu Thi thử Speaking 3 Part (AI chấm)' }) as HTMLButtonElement;
    expect(TAB_DEFS.find((def) => def.tab === 'fulltest')?.label).toBe('Thi thử Speaking 3 Part (AI chấm)');

    await waitFor(() => expect((window as any).api.get).toHaveBeenCalledWith('/auth/me'));
    fireEvent.click(card);
    expect(document.getElementById('tab-fulltest')?.classList.contains('active')).toBe(true);

    fireEvent.change(document.getElementById('ft-p1-topic-1')!, { target: { value: 'Travel' } });
    fireEvent.change(document.getElementById('ft-p1-topic-2')!, { target: { value: 'Food' } });
    fireEvent.change(document.getElementById('ft-p1-topic-3')!, { target: { value: 'Music' } });
    fireEvent.change(document.getElementById('ft-p2-topic')!, { target: { value: 'A trip' } });

    fireEvent.click(startBtn);
    await waitFor(() => expect(state.post).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(startBtn.disabled).toBe(false));
    expect(startBtn.textContent?.trim()).toBe('🏆 Bắt đầu Thi thử Speaking 3 Part (AI chấm)');
    expect(document.getElementById('ft-error')?.textContent).toContain('ECONNRESET');

    await waitFor(() => expect(document.querySelectorAll('#history-tbody tr')).toHaveLength(2));
    const rows = Array.from(document.querySelectorAll('#history-tbody tr')) as HTMLElement[];
    expect(within(rows[0]).getByText('Thi thử Speaking 3 Part (AI chấm)')).toBeTruthy();
    expect(within(rows[0]).queryByText('Thi thử 4 kỹ năng')).toBeNull();
    expect(within(rows[1]).getByText('Thi thử 4 kỹ năng')).toBeTruthy();
    expect(within(rows[1]).queryByText('Thi thử Speaking 3 Part (AI chấm)')).toBeNull();
  });

  it('replaces "Kết quả IELTS Mock Test" on /speaking/full-test/result with "Kết quả Thi thử Speaking 3 Part (AI chấm)"', async () => {
    const readyPayload = () => ({
      result_status: 'ready',
      results_ready: true,
      results_sealed: false,
      is_mock_sitting: false,
      chain_verified: true,
      overall_band: 7.0,
      band_fc: 7.0,
      band_lr: 7.0,
      band_gra: 7.0,
      band_p: 7.0,
      parts: [1, 2, 3].map((part) => ({
        part,
        session_id: `s-p${part}`,
        topic: `Topic ${part}`,
        status: 'completed',
        questions_count: part === 2 ? 1 : 5,
        band_avg: 7.0,
        key_feedback: null,
      })),
      top_strengths: [],
      top_improvements: [],
      top_grammar_issues: [],
      pronunciation: null,
    });
    expect(fullTestResultMetadata.title).toBe('Kết quả Speaking · Aver Learning');

    const getWith = (window as any).api.getWith as ReturnType<typeof vi.fn>;
    getWith.mockResolvedValueOnce(readyPayload());
    render(<FullTestResultBehavior />);

    expect(
      screen.getByRole('heading', { name: 'Kết quả Speaking', level: 1 }),
    ).toBeTruthy();

    await waitFor(() => expect(
      screen.getByRole('heading', { name: 'Kết quả Thi thử Speaking 3 Part (AI chấm)', level: 1 }),
    ).toBeTruthy());
    await waitFor(() => expect(document.title).toBe('Kết quả Thi thử Speaking 3 Part (AI chấm) · Aver Learning'));
    expect(screen.queryByText(/IELTS Mock Test/)).toBeNull();

    cleanup();
    getWith.mockResolvedValueOnce({ ...readyPayload(), is_mock_sitting: true });
    render(<FullTestResultBehavior />);
    await waitFor(() => expect(
      screen.getByRole('heading', { name: 'Kết quả phần Speaking · Thi thử 4 kỹ năng', level: 1 }),
    ).toBeTruthy());
    await waitFor(() => expect(document.title).toBe('Kết quả phần Speaking · Thi thử 4 kỹ năng · Aver Learning'));
    expect(screen.queryByText(/AI chấm/)).toBeNull();

    cleanup();
    getWith.mockResolvedValueOnce({
      ...readyPayload(),
      result_status: 'sealed',
      results_ready: false,
      results_sealed: true,
      is_mock_sitting: true,
    });
    render(<FullTestResultBehavior />);
    await waitFor(() => expect(
      screen.getByRole('heading', { name: 'Kết quả phần Speaking · Thi thử 4 kỹ năng', level: 1 }),
    ).toBeTruthy());
    await waitFor(() => expect(document.title).toBe('Kết quả phần Speaking · Thi thử 4 kỹ năng · Aver Learning'));
    expect(screen.getByText(/niêm phong/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Xem trạng thái bài thi' }).getAttribute('href')).toBe('/tests');
    expect(screen.queryByText(/AI chấm/)).toBeNull();
  });

  it('preserves SpeakingShell orientation facts across all three practice tabs (L-1)', () => {
    render(<SpeakingShell />);
    expect(document.querySelector('dl[aria-label="Thông tin chế độ Luyện tập"]')).toBeTruthy();
    expect(document.querySelector('dl[aria-label="Thông tin chế độ Luyện từng Part"]')).toBeTruthy();
    expect(document.querySelector('dl[aria-label="Thông tin chế độ Thi thử Speaking 3 Part (AI chấm)"]')).toBeTruthy();
    expect(screen.getAllByText(/Ngay sau khi nói/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/Tổng kết cuối phiên/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/Khoảng 11–14 phút/).length).toBeGreaterThanOrEqual(1);
  });
});
