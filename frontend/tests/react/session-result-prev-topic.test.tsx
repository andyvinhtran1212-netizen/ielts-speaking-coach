import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { SessionResultBehavior } from '@/app/(authed-session-result)/result/session-result-behavior';

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'u1' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('id=s-curr'),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
const api = vi.hoisted(() => ({ session: null as Record<string, unknown> | null }));
vi.mock('@/lib/session-api', () => ({
  getSessionDetail: async () => api.session,
  getSessionAudioUrls: async () => [],
}));

function makeSession(overrides: Record<string, unknown> = {}) {
  return {
    id: 's-curr',
    session_id: 's-curr',
    status: 'completed',
    part: 2,
    topic: 'Describe a place you like to relax',
    mode: 'practice',
    started_at: '2026-12-10T10:00:00+00:00',
    overall_band: 6.0,
    band_fc: 6.0,
    band_lr: 5.5,
    band_gra: 6.0,
    band_p: 6.5,
    questions: [{ id: 'q1', question_text: 'Describe a place' }],
    responses: [{ id: 'r1', question_id: 'q1', grading_status: 'completed', feedback: { strengths: ['Clear'] } }],
    ...overrides,
  };
}

beforeEach(() => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { base: '', getWith: vi.fn(async () => []), get: vi.fn(async () => []), post: vi.fn() },
  });
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    value: () => ({ auth: { getSession: async () => ({ data: { session: { user: auth.user } } }) } }),
  });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, json: async () => null })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('renders previous same-topic comparison with up/down/same arrows and link across practice and test_part', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-26T03:00:00Z')); // the year of the earlier session
  for (const mode of ['practice', 'test_part'] as const) {
    cleanup();
    api.session = makeSession({
      mode,
      previous_same_topic: {
        session_id: 's-prev-1',
        completed_at: '2026-12-04T03:00:00+00:00',
        started_at: '2026-12-04T02:50:00+00:00',
        overall_band: 5.5,
        band_fc: 5.5,
        band_lr: 5.5,
        band_gra: 6.5,
        band_p: 6.0,
      },
    });

    render(<SessionResultBehavior />);

    const region = await screen.findByRole('region', { name: 'So với lần trước cùng chủ đề' });
    expect(within(region).getByRole('heading', { name: 'So với lần trước cùng chủ đề (04/12)' })).toBeTruthy();
    expect(region.textContent).toContain('Band tổng 5.5 → 6.0 ▲');
    expect(within(region).getByText('FC 5.5 → 6.0 ▲')).toBeTruthy();
    expect(within(region).getByText('LR 5.5 → 5.5 =')).toBeTruthy();
    expect(within(region).getByText('GRA 6.5 → 6.0 ▼')).toBeTruthy();
    expect(within(region).getByText('P 6.0 → 6.5 ▲')).toBeTruthy();

    const prevLink = within(region).getByRole('link', { name: 'Xem phiếu lần trước ›' });
    expect(prevLink.getAttribute('href')).toBe('/result?session_id=s-prev-1');
  }
});

it('omits criteria missing in either session', async () => {
  api.session = makeSession({
    band_p: null,
    previous_same_topic: {
      session_id: 's-prev-2',
      completed_at: '2026-12-04T03:00:00+00:00',
      overall_band: 6.0,
      band_fc: 6.0,
      band_lr: null,
      band_gra: 5.5,
      band_p: 6.0,
    },
  });

  render(<SessionResultBehavior />);

  const region = await screen.findByRole('region', { name: 'So với lần trước cùng chủ đề' });
  expect(region.textContent).toContain('Band tổng 6.0 → 6.0 =');
  expect(within(region).getByText('FC 6.0 → 6.0 =')).toBeTruthy();
  expect(within(region).getByText('GRA 5.5 → 6.0 ▲')).toBeTruthy();
  expect(within(region).queryByText(/^LR /)).toBeNull();
  expect(within(region).queryByText(/^P /)).toBeNull();
});

it('does not render comparison block when previous_same_topic or current overall_band is null', async () => {
  api.session = makeSession({ previous_same_topic: null });
  render(<SessionResultBehavior />);
  await screen.findByText('Band tổng quan');
  expect(screen.queryByRole('region', { name: 'So với lần trước cùng chủ đề' })).toBeNull();

  cleanup();
  api.session = makeSession({
    overall_band: null,
    previous_same_topic: {
      session_id: 's-prev-3',
      completed_at: '2026-12-04T03:00:00+00:00',
      overall_band: 5.5,
    },
  });
  render(<SessionResultBehavior />);
  await screen.findByText('Band tổng quan');
  expect(screen.queryByRole('region', { name: 'So với lần trước cùng chủ đề' })).toBeNull();
});
