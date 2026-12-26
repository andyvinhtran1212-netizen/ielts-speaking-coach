import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
    topic: 'Custom questions',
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

// SPK-RAW-ENGLISH-LABELS-1 (D-340): the learner reads Vietnamese labels, while
// the stored topic value still drives "Luyện lại chủ đề này".
it('shows "Câu hỏi tự soạn" for the raw topic and no raw English labels', async () => {
  api.session = makeSession();
  render(<SessionResultBehavior />);
  expect(await screen.findByText('Câu hỏi tự soạn')).toBeTruthy();
  expect(screen.getByText('Band tổng quan')).toBeTruthy();
  expect(document.body.textContent).not.toContain('Custom questions');
  expect(document.body.textContent).not.toContain('Overall Band Score');
});

it('"Luyện lại chủ đề này" still sends the raw topic value in the POST /sessions body', async () => {
  api.session = makeSession();
  const post = vi.fn(async () => ({ session_id: 's-next' }));
  (window as any).api.post = post;
  render(<SessionResultBehavior />);
  await screen.findByText('Câu hỏi tự soạn');
  fireEvent.click(screen.getByRole('button', { name: 'Luyện lại chủ đề này' }));
  await waitFor(() => expect(post).toHaveBeenCalled());
  const [path, body] = post.mock.calls[0] as unknown as [string, Record<string, unknown>];
  expect(path).toBe('/sessions');
  expect(body.topic).toBe('Custom questions');
});
