import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionResultBehavior } from '@/app/(authed-session-result)/result/session-result-behavior';
import {
  SPEAKING_RESULT_REVISIT_MS,
  speakingResultIsRevisit,
  trackSpeakingResultEvent,
} from '@/lib/speaking-result-events';

// SPEAKING-RESULT-EVENTS-1 (D-358): four events on the Speaking result page,
// sent through POST /api/analytics/events with `session_id` at the top level.

const USER_ID = '550e8400-e29b-41d4-a716-446655440000';
const ALLOWED_KEYS = ['question_count', 'is_revisit', 'question_index'];

const runtime = vi.hoisted(() => ({
  session: null as any,
  nextLesson: null as null | { href: string; title?: string },
  playPlans: [] as Array<'resolve' | 'reject' | 'not-allowed'>,
  audioUrlCalls: 0,
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: USER_ID } }),
}));
vi.mock('@/lib/auth/auth-me-single-flight.mjs', () => ({
  subscribeAuthMeProfile: () => () => undefined,
  getAuthMeProfile: () => ({ id: USER_ID, vocab_bank_enabled: false, learner_v2_enabled: true }),
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('id=sess-1'),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/lib/session-api', () => ({
  getSessionDetail: async () => runtime.session,
  getSessionAudioUrls: async () => {
    const n = runtime.audioUrlCalls++;
    return [
      { response_id: 'r1', question_id: 'q1', url: `https://cdn.test/q1-${n}.webm`, expires_in: 3600 },
      { response_id: 'r2', question_id: 'q2', url: `https://cdn.test/q2-${n}.webm`, expires_in: 3600 },
    ];
  },
}));
vi.mock('@/components/ui/result/use-today-next-lesson', () => ({
  useTodayNextLesson: () => runtime.nextLesson,
}));

function payload(word: string) {
  return {
    NBest: [{
      PronScore: 68,
      Words: [{
        Word: word,
        Offset: 15_000_000,
        Duration: 4_000_000,
        PronunciationAssessment: { AccuracyScore: 42, ErrorType: 'Mispronunciation' },
        Phonemes: [{ Phoneme: 'sk', AccuracyScore: 38 }, { Phoneme: 'eh', AccuracyScore: 84 }],
      }],
    }],
  };
}

function response(id: string, questionId: string, word: string) {
  return {
    id,
    question_id: questionId,
    audio_available: true,
    audio_lookup_failed: false,
    grading_status: 'completed',
    pronunciation_status: 'completed',
    pronunciation_score: 68,
    pronunciation_locale: 'en-GB',
    pronunciation_sample_scope: 'segment',
    pronunciation_sample_start_s: 41.0,
    pronunciation_sample_end_s: 71.0,
    pronunciation_payload: payload(word),
    transcript: `I said ${word} today`,
    feedback: { band_fc: 6.5, band_lr: 6.5, band_gra: 6.5, band_p: 6.0, strengths: ['Clear ideas'] },
  };
}

function makeSession(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sess-1',
    session_id: 'sess-1',
    status: 'completed',
    part: 1,
    mode: 'practice',
    topic: 'Daily Routine',
    started_at: '2026-12-19T09:00:00Z',
    completed_at: '2026-12-19T09:10:00Z',
    overall_band: 6.5,
    band_fc: 6.5,
    band_lr: 6.5,
    band_gra: 6.5,
    band_p: 6.0,
    question_lookup_failed: false,
    response_lookup_failed: false,
    results_sealed: false,
    questions: [
      { id: 'q1', question_text: 'Describe your daily schedule' },
      { id: 'q2', question_text: 'Do you like mornings?' },
    ],
    response_receipts: [],
    responses: [response('r1', 'q1', 'schedule'), response('r2', 'q2', 'mornings')],
    ...overrides,
  };
}

class MockAudio {
  src: string;
  currentTime = 0;
  duration = Number.NaN;
  readyState = 4;
  muted = false;
  seeking = false;
  paused = true;
  onended: null | (() => void) = null;
  onerror: null | (() => void) = null;
  ontimeupdate: null | (() => void) = null;
  constructor(src = '') { this.src = src; }
  play = vi.fn(() => {
    const plan = runtime.playPlans.shift() ?? 'resolve';
    if (plan === 'reject') return Promise.reject(new Error('403 Forbidden'));
    if (plan === 'not-allowed') return Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
    this.paused = false;
    return Promise.resolve();
  });
  pause = vi.fn(() => { this.paused = true; });
  load = vi.fn();
  addEventListener = vi.fn();
  removeEventListener = vi.fn();
}

let postWith: ReturnType<typeof vi.fn>;

function events() {
  return postWith.mock.calls
    .filter(([path]) => path === '/api/analytics/events')
    .map(([, body, , opts]) => ({ body, opts }));
}
function named(name: string) {
  return events().filter(({ body }) => body.event_name === name);
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-19T09:20:00Z'));
  runtime.session = makeSession();
  runtime.nextLesson = null;
  runtime.playPlans = [];
  runtime.audioUrlCalls = 0;
  postWith = vi.fn(async () => ({}));
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      base: 'https://api.test',
      get: vi.fn(async () => []),
      getWith: vi.fn(async () => []),
      post: vi.fn(async () => ({})),
      postWith,
    },
  });
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    value: () => ({ auth: { getSession: async () => ({ data: { session: { user: { id: USER_ID }, access_token: 'tok' } } }) } }),
  });
  Object.defineProperty(window, 'speechSynthesis', {
    configurable: true,
    value: { getVoices: () => [], addEventListener: vi.fn(), removeEventListener: vi.fn(), cancel: vi.fn(), speak: vi.fn() },
  });
  vi.stubGlobal('Audio', MockAudio as any);
  vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })));
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
});

async function renderResult() {
  await import('@/public/js/pronunciation-drilldown.js');
  render(<SessionResultBehavior />);
  await screen.findByText('Describe your daily schedule');
  // Let the page's passive effects (the open event) flush before interacting.
  await act(async () => { await Promise.resolve(); });
}

describe('speakingResultIsRevisit', () => {
  const finished = '2026-12-19T09:00:00Z';
  const at = (ms: number) => Date.parse(finished) + ms;

  it('is false at or under 30 minutes and true just past it', () => {
    expect(speakingResultIsRevisit(finished, at(SPEAKING_RESULT_REVISIT_MS - 1))).toBe(false);
    expect(speakingResultIsRevisit(finished, at(SPEAKING_RESULT_REVISIT_MS))).toBe(false);
    expect(speakingResultIsRevisit(finished, at(SPEAKING_RESULT_REVISIT_MS + 1))).toBe(true);
  });

  it('is null without a readable completed_at', () => {
    expect(speakingResultIsRevisit(null)).toBeNull();
    expect(speakingResultIsRevisit(undefined)).toBeNull();
    expect(speakingResultIsRevisit('')).toBeNull();
    expect(speakingResultIsRevisit('not a date')).toBeNull();
  });
});

describe('trackSpeakingResultEvent', () => {
  it('never redirects on 401 and never throws', async () => {
    postWith.mockRejectedValueOnce(Object.assign(new Error('401'), { status: 401 }));
    expect(() => trackSpeakingResultEvent('speaking_result_open', 'sess-1', { question_count: 2 })).not.toThrow();
    await Promise.resolve();
    const [{ opts }] = events();
    expect(opts).toEqual({ noRedirect: true });
  });

  it('keeps only the allowed event_data keys', () => {
    trackSpeakingResultEvent('speaking_result_open', 'sess-1', {
      question_count: 2,
      is_revisit: null,
      question_index: 1,
      word: 'schedule',
    } as any);
    const [{ body }] = events();
    expect(Object.keys(body.event_data).sort()).toEqual([...ALLOWED_KEYS].sort());
    expect(body.session_id).toBe('sess-1');
  });
});

describe('Speaking result page events', () => {
  it('sends speaking_result_open once with question_count and is_revisit', async () => {
    await renderResult();
    const open = named('speaking_result_open');
    expect(open).toHaveLength(1);
    expect(open[0].body).toEqual({
      event_name: 'speaking_result_open',
      event_data: { question_count: 2, is_revisit: false },
      session_id: 'sess-1',
    });
    expect(open[0].opts).toEqual({ noRedirect: true });
  });

  it('marks a result opened more than 30 minutes after completion as a revisit', async () => {
    vi.setSystemTime(new Date('2026-12-19T09:40:01Z'));
    await renderResult();
    expect(named('speaking_result_open')[0].body.event_data.is_revisit).toBe(true);
  });

  it('sends is_revisit null when completed_at is missing', async () => {
    runtime.session = makeSession({ completed_at: null });
    await renderResult();
    expect(named('speaking_result_open')[0].body.event_data.is_revisit).toBeNull();
  });

  it('sends one question_expand per question, not on collapse or reopen', async () => {
    await renderResult();
    const first = screen.getByRole('button', { name: /Describe your daily schedule/ });
    const second = screen.getByRole('button', { name: /Do you like mornings\?/ });
    await act(async () => { fireEvent.click(first); });
    await act(async () => { fireEvent.click(first); });
    await act(async () => { fireEvent.click(first); });
    await act(async () => { fireEvent.click(second); });
    expect(named('speaking_result_question_expand').map(({ body }) => body)).toEqual([
      { event_name: 'speaking_result_question_expand', event_data: { question_index: 0 }, session_id: 'sess-1' },
      { event_name: 'speaking_result_question_expand', event_data: { question_index: 1 }, session_id: 'sess-1' },
    ]);
  });

  it('sends speaking_weak_word_play when a weak word starts, not when it is stopped', async () => {
    await renderResult();
    const play = await screen.findByRole('button', { name: 'Nghe đoạn mình nói từ mornings' });
    await waitFor(() => expect((play as HTMLButtonElement).disabled).toBe(false));
    await act(async () => { fireEvent.click(play); });
    expect(play.textContent).toBe('■ Dừng');
    await act(async () => { fireEvent.click(play); });
    expect(named('speaking_weak_word_play').map(({ body }) => body)).toEqual([
      { event_name: 'speaking_weak_word_play', event_data: { question_index: 1 }, session_id: 'sess-1' },
    ]);
  });

  async function pressPlay(word: string) {
    const play = await screen.findByRole('button', { name: `Nghe đoạn mình nói từ ${word}` });
    await waitFor(() => expect((play as HTMLButtonElement).disabled).toBe(false));
    await act(async () => { fireEvent.click(play); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    return play;
  }

  it('sends no weak_word_play when play() is refused and the refreshed URL fails too', async () => {
    runtime.playPlans = ['reject', 'reject'];
    await renderResult();
    await pressPlay('mornings');
    await screen.findByText('Không phát được audio. Hãy thử tải file về máy.');
    expect(named('speaking_weak_word_play')).toEqual([]);
  });

  it('sends one weak_word_play when the refreshed URL plays after a refused first try', async () => {
    runtime.playPlans = ['reject', 'resolve'];
    await renderResult();
    const play = await pressPlay('mornings');
    await waitFor(() => expect(play.textContent).toBe('■ Dừng'));
    expect(named('speaking_weak_word_play').map(({ body }) => body)).toEqual([
      { event_name: 'speaking_weak_word_play', event_data: { question_index: 1 }, session_id: 'sess-1' },
    ]);
  });

  it('sends no weak_word_play when the browser blocks playback', async () => {
    runtime.playPlans = ['not-allowed'];
    await renderResult();
    await pressPlay('mornings');
    await screen.findByText('Trình duyệt chặn tự phát — hãy bấm lại để nghe đoạn này.');
    expect(named('speaking_weak_word_play')).toEqual([]);
  });

  it('sends speaking_result_next_click when "Bài tiếp" is clicked', async () => {
    runtime.nextLesson = { href: '/lessons/next-one', title: 'Next one' };
    await renderResult();
    const next = await screen.findByRole('link', { name: 'Bài tiếp' });
    next.addEventListener('click', (event) => event.preventDefault());
    await act(async () => { fireEvent.click(next); });
    expect(named('speaking_result_next_click').map(({ body }) => body)).toEqual([
      { event_name: 'speaking_result_next_click', event_data: {}, session_id: 'sess-1' },
    ]);
    // "Luyện lại chủ đề này" is not the next step.
    expect(named('speaking_result_next_click')).toHaveLength(1);
  });

  it('never sends the spoken words and only allowed event_data keys', async () => {
    runtime.nextLesson = { href: '/lessons/next-one', title: 'Next one' };
    await renderResult();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Describe your daily schedule/ })); });
    const play = await screen.findByRole('button', { name: 'Nghe đoạn mình nói từ schedule' });
    await waitFor(() => expect((play as HTMLButtonElement).disabled).toBe(false));
    await act(async () => { fireEvent.click(play); });
    const sent = events().map(({ body }) => body);
    expect(sent.map((body) => body.event_name)).toEqual([
      'speaking_result_open',
      'speaking_result_question_expand',
      'speaking_weak_word_play',
    ]);
    for (const body of sent) {
      expect(Object.keys(body.event_data).every((key) => ALLOWED_KEYS.includes(key))).toBe(true);
      expect(JSON.stringify(body)).not.toMatch(/schedule|mornings|I said/);
    }
  });

  it('sends no event at all for a sealed mock sitting', async () => {
    runtime.session = makeSession({ results_sealed: true, sitting_id: 'sit-1', responses: [] });
    render(<SessionResultBehavior />);
    await screen.findByRole('link', { name: 'Xem trạng thái bài thi' });
    await act(async () => { await Promise.resolve(); });
    expect(events()).toEqual([]);
  });
});
