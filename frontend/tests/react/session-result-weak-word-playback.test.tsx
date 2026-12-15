import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionResultBehavior } from '@/app/(authed-session-result)/result/session-result-behavior';

const USER_ID = '550e8400-e29b-41d4-a716-446655440000';
const UNAVAILABLE_COPY = 'Bản ghi không còn phát được (có thể đã xoá theo chính sách lưu trữ)';

const runtime = vi.hoisted(() => ({
  session: null as any,
  initialAudioUrls: [] as any[],
  getSessionAudioUrls: null as any,
  audioInstances: [] as any[],
  nextPlayPlans: [] as Array<'resolve' | 'reject' | 'onerror'>,
  speakCalls: [] as Array<{ text: string; lang: string }>,
  cancelCalls: 0,
}));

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
  getSessionAudioUrls: (...args: any[]) => runtime.getSessionAudioUrls(...args),
}));

function buildRawPayload({
  word = 'schedule',
  offset = 15_000_000 as number | null,
  duration = 4_000_000 as number | null,
  sampleMeta = undefined as any,
} = {}) {
  return {
    ...(sampleMeta ? { sample_meta: sampleMeta } : {}),
    NBest: [
      {
        PronScore: 68,
        FluencyScore: 70,
        AccuracyScore: 66,
        CompletenessScore: 75,
        Words: [
          {
            Word: 'the',
            Offset: 1_000_000,
            Duration: 2_000_000,
            PronunciationAssessment: { AccuracyScore: 95, ErrorType: 'None' },
            Phonemes: [{ Phoneme: 'dh', AccuracyScore: 95 }],
          },
          {
            Word: word,
            ...(offset !== null ? { Offset: offset } : {}),
            ...(duration !== null ? { Duration: duration } : {}),
            PronunciationAssessment: { AccuracyScore: 42, ErrorType: 'Mispronunciation' },
            Phonemes: [
              { Phoneme: 'sk', AccuracyScore: 38 },
              { Phoneme: 'eh', AccuracyScore: 84 },
            ],
          },
        ],
      },
    ],
  };
}

function makeSession(responseOverrides = {}, sessionOverrides = {}) {
  return {
    id: 'sess-1',
    session_id: 'sess-1',
    status: 'completed',
    part: 2,
    mode: 'practice',
    topic: 'Daily Routine',
    started_at: '2026-12-15T05:00:00Z',
    overall_band: 6.5,
    band_fc: 6.5,
    band_lr: 6.5,
    band_gra: 6.5,
    band_p: 6.0,
    question_lookup_failed: false,
    response_lookup_failed: false,
    results_sealed: false,
    questions: [{ id: 'q1', question_text: 'Describe your daily schedule' }],
    response_receipts: [],
    responses: [
      {
        id: 'r1',
        question_id: 'q1',
        audio_available: true,
        audio_lookup_failed: false,
        grading_status: 'completed',
        pronunciation_status: 'completed',
        pronunciation_score: 68,
        pronunciation_fluency: 70,
        pronunciation_accuracy: 66,
        pronunciation_completeness: 75,
        pronunciation_locale: 'en-GB',
        pronunciation_sample_scope: 'segment',
        pronunciation_sample_start_s: 41.0,
        pronunciation_sample_end_s: 71.0,
        pronunciation_payload: buildRawPayload(),
        feedback: {
          band_fc: 6.5,
          band_lr: 6.5,
          band_gra: 6.5,
          band_p: 6.0,
          strengths: ['Clear ideas'],
        },
        ...responseOverrides,
      },
    ],
    ...sessionOverrides,
  };
}

class MockAudio {
  src: string;
  currentTime = 0;
  readyState = 4;
  paused = true;
  onended: null | (() => void) = null;
  onerror: null | (() => void) = null;
  ontimeupdate: null | (() => void) = null;
  listeners: Record<string, Array<() => void>> = {};
  play = vi.fn(() => {
    this.paused = false;
    const plan = runtime.nextPlayPlans.shift() ?? 'resolve';
    if (plan === 'reject') {
      this.paused = true;
      return Promise.reject(new Error('403 Forbidden'));
    }
    if (plan === 'onerror') {
      this.paused = true;
      queueMicrotask(() => this.onerror?.());
      return new Promise(() => {});
    }
    return Promise.resolve();
  });
  pause = vi.fn(() => {
    this.paused = true;
  });
  addEventListener = vi.fn((event: string, fn: () => void) => {
    if (!this.listeners[event]) this.listeners[event] = [];
    this.listeners[event].push(fn);
  });

  constructor(url: string) {
    this.src = url;
    runtime.audioInstances.push(this);
  }
}

class MockUtterance {
  text: string;
  lang = '';
  constructor(text: string) {
    this.text = text;
  }
}

beforeAll(async () => {
  // Load real production drilldown extractor without modifying pronunciation-drilldown.js.
  await import('@/public/js/pronunciation-drilldown.js');
});

beforeEach(() => {
  runtime.session = makeSession();
  runtime.initialAudioUrls = [{ response_id: 'r1', question_id: 'q1', url: 'https://cdn.test/q1-initial.webm', expires_in: 3600 }];
  let firstCall = true;
  runtime.getSessionAudioUrls = vi.fn(async () => {
    if (firstCall) {
      firstCall = false;
      return runtime.initialAudioUrls;
    }
    return [{ response_id: 'r1', question_id: 'q1', url: 'https://cdn.test/q1-fresh.webm', expires_in: 3600 }];
  });
  runtime.audioInstances = [];
  runtime.nextPlayPlans = [];
  runtime.speakCalls = [];
  runtime.cancelCalls = 0;

  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { base: 'https://api.test', get: vi.fn(async () => []), getWith: vi.fn(async () => []), post: vi.fn(async () => ({})) },
  });
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    value: () => ({ auth: { getSession: async () => ({ data: { session: { user: { id: USER_ID }, access_token: 'tok' } } }) } }),
  });
  Object.defineProperty(window, 'speechSynthesis', {
    configurable: true,
    value: {
      cancel: vi.fn(() => {
        runtime.cancelCalls += 1;
      }),
      speak: vi.fn((utterance: any) => {
        runtime.speakCalls.push({ text: String(utterance?.text || ''), lang: String(utterance?.lang || '') });
      }),
    },
  });
  vi.stubGlobal('Audio', MockAudio as any);
  vi.stubGlobal('SpeechSynthesisUtterance', MockUtterance as any);
  vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function renderResult() {
  render(<SessionResultBehavior />);
  return await screen.findByText('schedule');
}

describe('SessionResultBehavior — weak word playback (D-221)', () => {
  it('renders both buttons, speaks sample via speechSynthesis, seeks segment, and stops at word end', async () => {
    await renderResult();

    const playMineBtn = screen.getByRole('button', { name: '▶ Mình nói' });
    const speakSampleBtn = screen.getByRole('button', { name: '▶ Nghe mẫu' });

    await act(async () => {
      fireEvent.click(speakSampleBtn);
    });
    expect(runtime.cancelCalls).toBe(1);
    expect(runtime.speakCalls).toEqual([{ text: 'schedule', lang: 'en-GB' }]);

    await act(async () => {
      fireEvent.click(playMineBtn);
    });
    expect(runtime.audioInstances).toHaveLength(1);
    const audio = runtime.audioInstances[0];
    expect(audio.src).toBe('https://cdn.test/q1-initial.webm');
    // 41.0 + 15_000_000 / 1e7 = 42.5s
    expect(audio.currentTime).toBe(42.5);
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '■ Dừng' })).toBeTruthy();

    // Stops cleanly when playback reaches stopSeconds (42.5 + 0.4 = 42.9s).
    await act(async () => {
      audio.currentTime = 42.95;
      audio.ontimeupdate?.();
    });
    expect(audio.pause).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '▶ Mình nói' })).toBeTruthy();
  });

  it('re-fetches /audio-urls exactly once when expired audio fails, then succeeds on fresh URL', async () => {
    runtime.nextPlayPlans = ['reject', 'resolve'];
    await renderResult();

    const playMineBtn = screen.getByRole('button', { name: '▶ Mình nói' });
    await act(async () => {
      fireEvent.click(playMineBtn);
    });

    await vi.waitFor(() => expect(runtime.audioInstances).toHaveLength(2));
    // 1 initial load + 1 re-sign retry = 2 total calls
    expect(runtime.getSessionAudioUrls).toHaveBeenCalledTimes(2);
    const retryAudio = runtime.audioInstances[1];
    expect(retryAudio.src).toBe('https://cdn.test/q1-fresh.webm');
    expect(retryAudio.currentTime).toBe(42.5);
    expect(retryAudio.play).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '■ Dừng' })).toBeTruthy();
  });

  it('stops retrying after 1 failed re-sign attempt and surfaces playback error toast', async () => {
    runtime.nextPlayPlans = ['onerror', 'reject'];
    await renderResult();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '▶ Mình nói' }));
    });

    await vi.waitFor(() => expect(runtime.audioInstances).toHaveLength(2));
    expect(runtime.getSessionAudioUrls).toHaveBeenCalledTimes(2);
    await screen.findByText('Không phát được audio. Hãy thử tải file về máy.');
    expect(screen.getByRole('button', { name: '▶ Mình nói' })).toBeTruthy();
  });

  it('shows unavailable copy and disables Mình nói when question has no audio URL', async () => {
    runtime.initialAudioUrls = [];
    runtime.session = makeSession({ audio_url: null });
    await renderResult();

    expect(screen.getByText(UNAVAILABLE_COPY)).toBeTruthy();
    const playMineBtn = screen.getByRole('button', { name: '▶ Mình nói' }) as HTMLButtonElement;
    expect(playMineBtn.disabled).toBe(true);

    const speakSampleBtn = screen.getByRole('button', { name: '▶ Nghe mẫu' }) as HTMLButtonElement;
    expect(speakSampleBtn.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(speakSampleBtn);
    });
    expect(runtime.speakCalls).toEqual([{ text: 'schedule', lang: 'en-GB' }]);
  });

  it('hides Mình nói when Offset is missing or legacy full-test cache is unverified, while keeping Nghe mẫu', async () => {
    runtime.session = makeSession({
      pronunciation_sample_scope: 'full',
      pronunciation_sample_start_s: null,
      pronunciation_payload: buildRawPayload({ offset: null }),
    });
    const first = render(<SessionResultBehavior />);
    await screen.findByText('schedule');
    expect(screen.queryByRole('button', { name: '▶ Mình nói' })).toBeNull();
    expect(screen.getByRole('button', { name: '▶ Nghe mẫu' })).toBeTruthy();
    first.unmount();

    runtime.session = makeSession({
      pronunciation_sample_scope: 'full',
      pronunciation_payload: buildRawPayload({
        offset: 10_000_000,
        sampleMeta: { full_test_sample: true, assessed_scope: 'unverified' },
      }),
    });
    render(<SessionResultBehavior />);
    await screen.findByText('schedule');
    expect(screen.queryByRole('button', { name: '▶ Mình nói' })).toBeNull();
    expect(screen.getByRole('button', { name: '▶ Nghe mẫu' })).toBeTruthy();
  });

  it('ignores stale start_s when scope is full and cancels audio + speechSynthesis on unmount', async () => {
    runtime.session = makeSession({
      pronunciation_sample_scope: 'full',
      pronunciation_sample_start_s: 41.0,
      pronunciation_payload: buildRawPayload({ offset: 22_000_000, duration: 3_000_000 }),
    });
    const { unmount } = render(<SessionResultBehavior />);
    await screen.findByText('schedule');

    const card = screen.getByText('schedule').closest('.result-weak-word') as HTMLElement;
    await act(async () => {
      fireEvent.click(within(card).getByRole('button', { name: '▶ Mình nói' }));
    });
    expect(runtime.audioInstances[0].currentTime).toBe(2.2);

    unmount();
    expect(runtime.audioInstances[0].pause).toHaveBeenCalled();
    expect(runtime.cancelCalls).toBeGreaterThanOrEqual(1);
  });
});
