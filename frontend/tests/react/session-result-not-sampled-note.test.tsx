import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionResultBehavior } from '@/app/(authed-session-result)/result/session-result-behavior';

// D-409 (item 378): an answer the session did not pick for its one pronunciation
// sample explains why it has no pronunciation block. The sentence is the backend
// p_feedback constant from #3461 (D-396), word for word.
const NOTE = 'Câu này không được chọn để chấm phát âm: mỗi phiên chỉ chấm phát âm trên một câu trả lời đủ dài.';
const PRON_BLOCK_EYEBROW = 'Phân tích phát âm · thang 0–100, khác thang band 0–9';
const USER_ID = '550e8400-e29b-41d4-a716-446655440000';
const QUESTION = 'Do you like your hometown?';

const runtime = vi.hoisted(() => ({ session: null as any }));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: USER_ID } }),
}));
vi.mock('@/lib/auth/auth-me-single-flight.mjs', () => ({
  subscribeAuthMeProfile: () => () => undefined,
  getAuthMeProfile: () => ({ id: USER_ID, vocab_bank_enabled: false, learner_v2_enabled: false }),
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('id=sess-1'),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/lib/session-api', () => ({
  getSessionDetail: async () => runtime.session,
  getSessionAudioUrls: async () => [],
}));

const COMPLETED_PRON = {
  pronunciation_status: 'completed',
  pronunciation_score: 72,
  pronunciation_fluency: 70,
  pronunciation_accuracy: 74,
  pronunciation_completeness: 80,
};

const NOT_SAMPLED_PRON = {
  pronunciation_status: 'not_sampled',
  pronunciation_score: null,
  pronunciation_fluency: null,
  pronunciation_accuracy: null,
  pronunciation_completeness: null,
  pronunciation_sample_scope: 'not_sampled',
};

const PRACTICE_FEEDBACK = {
  strengths: ['Clear ideas'],
  grammar_issues: [],
  vocabulary_issues: [],
  pronunciation_issues: [],
};

function makeSession(response: Record<string, unknown>, mode = 'practice') {
  return {
    id: 'sess-1',
    session_id: 'sess-1',
    status: 'completed',
    part: 1,
    mode,
    topic: 'Hometown',
    started_at: '2026-12-21T02:00:00Z',
    overall_band: 6.5,
    band_fc: 6.5,
    band_lr: 6.5,
    band_gra: 6.5,
    band_p: null,
    question_lookup_failed: false,
    response_lookup_failed: false,
    results_sealed: false,
    questions: [{ id: 'q1', question_text: QUESTION }],
    response_receipts: [],
    responses: [
      {
        id: 'r1',
        question_id: 'q1',
        audio_available: false,
        audio_lookup_failed: false,
        grading_status: 'completed',
        transcript: 'Yes I like my hometown because it is quiet.',
        feedback: PRACTICE_FEEDBACK,
        ...response,
      },
    ],
  };
}

beforeEach(() => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { base: 'https://api.test', get: vi.fn(async () => []), getWith: vi.fn(async () => []), post: vi.fn(async () => ({})) },
  });
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    value: () => ({ auth: { getSession: async () => ({ data: { session: { user: { id: USER_ID }, access_token: 'tok' } } }) } }),
  });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function renderResult(session: unknown) {
  runtime.session = session;
  render(<SessionResultBehavior />);
  await screen.findByText(/Yes I like my hometown/);
}

describe('SessionResultBehavior — not-sampled pronunciation note (D-409)', () => {
  it('(a) practice answer not picked for the sample shows the note and no score block', async () => {
    await renderResult(makeSession(NOT_SAMPLED_PRON));
    expect(screen.getAllByText(NOTE)).toHaveLength(1);
    expect(screen.queryByText(PRON_BLOCK_EYEBROW)).toBeNull();
  });

  it('(b) a graded answer keeps its score block and shows no note', async () => {
    await renderResult(makeSession(COMPLETED_PRON));
    expect(screen.getByText(PRON_BLOCK_EYEBROW)).toBeTruthy();
    expect(screen.getByText('Overall: 72')).toBeTruthy();
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it('(c) an older answer with no sample scope stays as before: no block, no note', async () => {
    await renderResult(makeSession({ pronunciation_status: 'pending', pronunciation_score: null }));
    expect(screen.queryByText(PRON_BLOCK_EYEBROW)).toBeNull();
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it('(d) mock mode with the same sentence in p_feedback shows it exactly once', async () => {
    await renderResult(makeSession({
      ...NOT_SAMPLED_PRON,
      feedback: {
        band_fc: 6.5,
        band_lr: 6.5,
        band_gra: 6.5,
        band_p: null,
        fc_feedback: 'Fluent enough.',
        p_feedback: NOTE,
      },
    }, 'test_part'));
    expect(screen.getByText(/^Chế độ thi thử/)).toBeTruthy();
    expect(screen.getAllByText(NOTE)).toHaveLength(1);
    expect(screen.queryByText(PRON_BLOCK_EYEBROW)).toBeNull();
  });

  it('(d2) mock mode without p_feedback still explains the missing block once', async () => {
    await renderResult(makeSession({
      ...NOT_SAMPLED_PRON,
      feedback: { band_fc: 6.5, band_lr: 6.5, band_gra: 6.5, band_p: null, fc_feedback: 'Fluent enough.' },
    }, 'test_part'));
    expect(screen.getAllByText(NOTE)).toHaveLength(1);
  });

  it.each(['segment', 'full'])('(e) scope %s with a completed grade shows the score block, no note', async (scope) => {
    await renderResult(makeSession({ ...COMPLETED_PRON, pronunciation_sample_scope: scope }));
    expect(screen.getByText(PRON_BLOCK_EYEBROW)).toBeTruthy();
    expect(screen.queryByText(NOTE)).toBeNull();
  });
});
