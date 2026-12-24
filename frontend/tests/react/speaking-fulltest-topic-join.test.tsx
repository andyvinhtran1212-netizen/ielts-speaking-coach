// SPK-FULLTEST-TOPIC-JOIN-1 (D-348): a Full Test stores its topic as
// "A|||A|||B". Admin sessions (table + detail) and the learner's
// "last topic" stat show "A · B"; the stored value is never rewritten.
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));

const RAW = 'Hometown|||Hometown|||Describe a festival|||Custom questions';
const SHOWN = 'Hometown · Describe a festival · Câu hỏi tự soạn';

const mockState = vi.hoisted(() => ({
  getSessions: vi.fn(),
  getDetail: vi.fn(),
  replace: vi.fn(),
  search: '',
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockState.replace }),
  useSearchParams: () => new URLSearchParams(mockState.search),
}));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));
vi.mock('@/lib/admin-speaking-sessions-api', () => ({
  getAdminSpeakingSessions: (query: URLSearchParams) => mockState.getSessions(query),
  getAdminSpeakingSessionDetail: (id: string) => mockState.getDetail(id),
  rebuildAdminSpeakingSummary: vi.fn(),
  regradeAdminSpeakingResponse: vi.fn(),
  regradeAdminSpeakingSession: vi.fn(),
}));

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: '550e8400-e29b-41d4-a716-446655440001' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/app/(authed-speaking)/speaking/speaking-charts', () => ({
  destroyCharts: () => undefined,
  observeThemeFlip: () => () => undefined,
  renderCharts: () => undefined,
}));
vi.mock('@/lib/session-api', () => ({
  getSessionHistory: async () => ({ sessions: [], total: 0, total_pages: 1, page: 1 }),
}));

import { AdminSpeakingSessions } from '@/app/(authed-admin)/(speaking-sessions)/admin/speaking/sessions/admin-speaking-sessions';
import { SpeakingShell } from '@/app/(authed-speaking)/speaking/page-shell';
import { SpeakingStats } from '@/app/(authed-speaking)/speaking/speaking-stats';

const row = {
  id: 'sess-ft-1111',
  user_id: 'u-1',
  user_email: 'student@test.local',
  user_lookup_failed: false,
  mode: 'test_full',
  part: null,
  topic: RAW,
  overall_band: 6.5,
  status: 'completed',
  started_at: '2026-12-01T08:00:00Z',
  error_code: null,
};

const detail = {
  ...row,
  completed_at: '2026-12-01T08:20:00Z',
  band_fc: 6.5, band_lr: 6.5, band_gra: 6.5, band_p: 6.5,
  error_message: null, failed_step: null, last_error_at: null,
  questions_lookup_failed: false, responses_lookup_failed: false, full_test_siblings_lookup_failed: false,
  questions: [], responses: [],
};

const originalApi = Object.getOwnPropertyDescriptor(window, 'api');

beforeEach(() => {
  // jsdom 26 has no HTMLDialogElement.showModal/close (AdminV2Dialog uses native <dialog>).
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  mockState.search = '';
  mockState.replace.mockReset();
  mockState.getSessions.mockReset().mockResolvedValue([row]);
  mockState.getDetail.mockReset().mockResolvedValue(detail);
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  if (originalApi) Object.defineProperty(window, 'api', originalApi);
  else delete (window as { api?: unknown }).api;
});

describe('admin Speaking sessions', () => {
  it('table cell shows the joined topic, never "|||"', async () => {
    render(<AdminSpeakingSessions />);
    const table = await screen.findByRole('region', { name: 'Bảng Sessions Speaking' });
    const cell = await within(table).findByText(SHOWN);
    expect(cell.closest('td')?.getAttribute('data-label')).toBe('Chủ đề');
    expect(table.textContent).not.toContain('|||');
  });

  it('detail dialog "Chủ đề" shows the joined topic', async () => {
    mockState.search = 'session=sess-ft-1111';
    render(<AdminSpeakingSessions />);
    const dialog = await screen.findByRole('dialog');
    const term = await within(dialog).findByText('Chủ đề', { selector: 'dt' });
    expect(term.nextElementSibling?.textContent).toBe(SHOWN);
    expect(dialog.textContent).not.toContain('|||');
    expect(mockState.getDetail).toHaveBeenCalledWith('sess-ft-1111');
  });
});

describe('learner /speaking stats', () => {
  it('"last topic" shows the joined topic', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async (path: string) => {
          if (path === '/api/dashboard/init') {
            return {
              summary: {
                total_sessions: 3,
                avg_band_30d: 6.5,
                last_session_at: '2026-12-10T10:00:00Z',
                last_topic: RAW,
                current_streak: 1,
              },
              sessions: [],
            };
          }
          return {};
        }),
      },
    });
    expect(USER_ID).toBe(auth.user.id);
    render(<><SpeakingShell /><SpeakingStats /></>);
    await waitFor(() => expect(document.getElementById('stat-last-topic')?.textContent).toBe(SHOWN));
  });
});

describe('practice prep header (Full Test Part 1) keeps its group label', () => {
  it('#prep-topic shows "Nhóm 1/3 · X" exactly as practice.js built it', async () => {
    const { act } = await import('@testing-library/react');
    const { PracticePageShell } = await import('@/app/(authed-practice)/practice/session/practice-page-shell');
    const { SpeakingPlayerController } = await import('@/lib/speaking-player-controller.mjs');
    const controller = new SpeakingPlayerController({ document });
    controller.currentState = 'prep';
    render(<PracticePageShell player={controller as any} />);
    // practice.js builds this from RAW "A|||A|||B" with totalGroups counted
    // before de-duplication (practice.js Full Test Part 1 branch).
    act(() => { controller.updateView('prep', { topic: 'Nhóm 1/3 · Hometown' }); });
    await waitFor(() => expect(document.getElementById('prep-topic')?.textContent).toBe('Nhóm 1/3 · Hometown'));
    act(() => { controller.updateView('prep', { topic: 'Custom questions' }); });
    await waitFor(() => expect(document.getElementById('prep-topic')?.textContent).toBe('Câu hỏi tự soạn'));
  });
});
