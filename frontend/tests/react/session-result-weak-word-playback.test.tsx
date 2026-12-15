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
  nextPlayPlans: [] as Array<'resolve' | 'reject' | 'onerror' | (() => Promise<void>)>,
  nextAudioInit: [] as Array<(audio: any) => void>,
  speakCalls: [] as Array<{ text: string; lang: string; voice: any; utterance: any }>,
  cancelCalls: 0,
  voices: [] as any[],
  voiceListeners: new Set<() => void>(),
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
  private _currentTime = 0;
  duration = Number.NaN;
  readyState = 4;
  muted = false;
  seeking = false;
  paused = true;
  clampSeekTo: number | null = null;
  asyncSeek = false;
  onended: null | (() => void) = null;
  onerror: null | (() => void) = null;
  ontimeupdate: null | (() => void) = null;
  listeners: Record<string, Array<() => void>> = {};

  get currentTime() {
    return this._currentTime;
  }

  set currentTime(val: number) {
    if (this.clampSeekTo !== null) {
      this._currentTime = Math.min(val, this.clampSeekTo);
    } else {
      this._currentTime = val;
    }
    if (this.asyncSeek) {
      this.seeking = true;
    }
  }

  play = vi.fn(() => {
    this.paused = false;
    const plan = runtime.nextPlayPlans.shift() ?? 'resolve';
    if (typeof plan === 'function') {
      return plan();
    }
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
  load = vi.fn();
  addEventListener = vi.fn((event: string, fn: () => void) => {
    if (!this.listeners[event]) this.listeners[event] = [];
    this.listeners[event].push(fn);
  });
  removeEventListener = vi.fn((event: string, fn: () => void) => {
    if (!this.listeners[event]) return;
    this.listeners[event] = this.listeners[event].filter((item) => item !== fn);
  });

  emit(event: string) {
    const fns = [...(this.listeners[event] || [])];
    this.listeners[event] = [];
    for (const fn of fns) fn();
  }

  constructor(url: string) {
    this.src = url;
    const init = runtime.nextAudioInit.shift();
    if (init) init(this);
    runtime.audioInstances.push(this);
  }
}

class MockUtterance {
  text: string;
  lang = '';
  voice: any = null;
  onerror: null | ((event: { error: string }) => void) = null;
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
  runtime.nextAudioInit = [];
  runtime.speakCalls = [];
  runtime.cancelCalls = 0;
  runtime.voices = [{ name: 'Synthetic Local EN-GB', lang: 'en-GB', localService: true, default: true }];
  runtime.voiceListeners = new Set();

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
      getVoices: vi.fn(() => runtime.voices),
      addEventListener: vi.fn((type: string, cb: () => void) => {
        if (type === 'voiceschanged') runtime.voiceListeners.add(cb);
      }),
      removeEventListener: vi.fn((type: string, cb: () => void) => {
        if (type === 'voiceschanged') runtime.voiceListeners.delete(cb);
      }),
      cancel: vi.fn(() => {
        runtime.cancelCalls += 1;
      }),
      speak: vi.fn((utterance: any) => {
        runtime.speakCalls.push({
          text: String(utterance?.text || ''),
          lang: String(utterance?.lang || ''),
          voice: utterance?.voice ?? null,
          utterance,
        });
      }),
    },
  });
  vi.stubGlobal('Audio', MockAudio as any);
  vi.stubGlobal('SpeechSynthesisUtterance', MockUtterance as any);
  vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })));
});

afterEach(() => {
  vi.useRealTimers();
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

    const playMineBtn = screen.getByRole('button', { name: 'Nghe đoạn mình nói từ schedule' });
    const speakSampleBtn = screen.getByRole('button', { name: '▶ Nghe mẫu' });
    expect(playMineBtn.textContent).toBe('▶ Mình nói');
    expect(playMineBtn.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      fireEvent.click(speakSampleBtn);
    });
    expect(runtime.cancelCalls).toBe(1);
    expect(runtime.speakCalls.map(({ text, lang, voice }) => ({
      text,
      lang,
      localService: voice?.localService,
    }))).toEqual([{ text: 'schedule', lang: 'en-GB', localService: true }]);

    await act(async () => {
      fireEvent.click(playMineBtn);
    });
    expect(runtime.audioInstances).toHaveLength(1);
    const audio = runtime.audioInstances[0];
    expect(audio.src).toBe('https://cdn.test/q1-initial.webm');
    // 41.0 + 15_000_000 / 1e7 = 42.5s
    expect(audio.currentTime).toBe(42.5);
    expect(audio.muted).toBe(false);
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(playMineBtn.textContent).toBe('■ Dừng');
    expect(playMineBtn.getAttribute('aria-pressed')).toBe('true');

    // Stops cleanly when playback reaches stopSeconds (42.5 + 0.4 = 42.9s).
    await act(async () => {
      audio.currentTime = 42.95;
      audio.ontimeupdate?.();
    });
    expect(audio.pause).toHaveBeenCalled();
    expect(playMineBtn.textContent).toBe('▶ Mình nói');
    expect(playMineBtn.getAttribute('aria-pressed')).toBe('false');
  });

  it('re-fetches /audio-urls exactly once when expired audio fails, then succeeds on fresh URL', async () => {
    runtime.nextPlayPlans = ['reject', 'resolve'];
    await renderResult();

    const playMineBtn = screen.getByRole('button', { name: 'Nghe đoạn mình nói từ schedule' });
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
    expect(playMineBtn.textContent).toBe('■ Dừng');
  });

  it('stops retrying after 1 failed re-sign attempt and surfaces playback error toast', async () => {
    runtime.nextPlayPlans = ['onerror', 'reject'];
    await renderResult();

    const playMineBtn = screen.getByRole('button', { name: 'Nghe đoạn mình nói từ schedule' });
    await act(async () => {
      fireEvent.click(playMineBtn);
    });

    await vi.waitFor(() => expect(runtime.audioInstances).toHaveLength(2));
    expect(runtime.getSessionAudioUrls).toHaveBeenCalledTimes(2);
    await screen.findByText('Không phát được audio. Hãy thử tải file về máy.');
    expect(playMineBtn.textContent).toBe('▶ Mình nói');
  });

  it('shows unavailable copy and disables Mình nói when question has no audio URL', async () => {
    runtime.initialAudioUrls = [];
    runtime.session = makeSession({ audio_url: null });
    await renderResult();

    expect(screen.getByText(UNAVAILABLE_COPY)).toBeTruthy();
    const playMineBtn = screen.getByRole('button', { name: 'Nghe đoạn mình nói từ schedule' }) as HTMLButtonElement;
    expect(playMineBtn.disabled).toBe(true);

    const speakSampleBtn = screen.getByRole('button', { name: '▶ Nghe mẫu' }) as HTMLButtonElement;
    expect(speakSampleBtn.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(speakSampleBtn);
    });
    expect(runtime.speakCalls.map(({ text, lang }) => ({ text, lang }))).toEqual([{ text: 'schedule', lang: 'en-GB' }]);
  });

  it('hides Mình nói when Offset is missing or legacy full-test cache is unverified, while keeping Nghe mẫu', async () => {
    runtime.session = makeSession({
      pronunciation_sample_scope: 'full',
      pronunciation_sample_start_s: null,
      pronunciation_payload: buildRawPayload({ offset: null }),
    });
    const first = render(<SessionResultBehavior />);
    await screen.findByText('schedule');
    expect(screen.queryByRole('button', { name: /Nghe đoạn mình nói/i })).toBeNull();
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
    expect(screen.queryByRole('button', { name: /Nghe đoạn mình nói/i })).toBeNull();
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
      fireEvent.click(within(card).getByRole('button', { name: 'Nghe đoạn mình nói từ schedule' }));
    });
    expect(runtime.audioInstances[0].currentTime).toBe(2.2);

    unmount();
    expect(runtime.audioInstances[0].pause).toHaveBeenCalled();
    expect(runtime.cancelCalls).toBeGreaterThanOrEqual(1);
  });

  it('isolates per-attempt cleanup on rapid A->B switch when clip A play() rejects late', async () => {
    const twoWordPayload = {
      NBest: [
        {
          PronScore: 60,
          FluencyScore: 65,
          AccuracyScore: 58,
          CompletenessScore: 70,
          Words: [
            {
              Word: 'schedule',
              Offset: 10_000_000,
              Duration: 4_000_000,
              PronunciationAssessment: { AccuracyScore: 40, ErrorType: 'Mispronunciation' },
              Phonemes: [{ Phoneme: 'sk', AccuracyScore: 38 }],
            },
            {
              Word: 'thorough',
              Offset: 30_000_000,
              Duration: 4_000_000,
              PronunciationAssessment: { AccuracyScore: 45, ErrorType: 'Mispronunciation' },
              Phonemes: [{ Phoneme: 'th', AccuracyScore: 42 }],
            },
          ],
        },
      ],
    };
    runtime.session = makeSession({
      pronunciation_sample_scope: 'full',
      pronunciation_sample_start_s: 0,
      pronunciation_payload: twoWordPayload,
    });

    let rejectClipA!: (err: Error) => void;
    runtime.nextPlayPlans = [
      () => new Promise<void>((_, reject) => { rejectClipA = reject; }),
      'resolve',
    ];

    await renderResult();
    vi.useFakeTimers();
    try {
      const btnA = screen.getByRole('button', { name: 'Nghe đoạn mình nói từ schedule' });
      const btnB = screen.getByRole('button', { name: 'Nghe đoạn mình nói từ thorough' });

      await act(async () => {
        fireEvent.click(btnA);
      });
      await act(async () => {
        fireEvent.click(btnB);
      });
      expect(runtime.audioInstances).toHaveLength(2);
      const audioB = runtime.audioInstances[1];
      expect(audioB.currentTime).toBe(3.0);

      // Schedule clip B's stop timer (stopSeconds = 3.4; remaining = 0.15s -> 150ms).
      await act(async () => {
        audioB.currentTime = 3.25;
        audioB.ontimeupdate?.();
      });

      // Late rejection from superseded clip A must NOT cancel clip B's timer or show an error toast.
      await act(async () => {
        rejectClipA(new Error('late abort'));
        await Promise.resolve();
      });
      expect(btnB.textContent).toBe('■ Dừng');
      expect(audioB.pause).not.toHaveBeenCalled();

      // Clip B advances to stopSeconds and its timer stops it cleanly on schedule.
      await act(async () => {
        audioB.currentTime = 3.42;
        vi.advanceTimersByTime(160);
      });
      expect(audioB.pause).toHaveBeenCalledTimes(1);
      expect(btnB.textContent).toBe('▶ Mình nói');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not prematurely stop stalled playback when segment timer fires before currentTime reaches stopSeconds', async () => {
    await renderResult();
    vi.useFakeTimers();
    try {
      const btn = screen.getByRole('button', { name: 'Nghe đoạn mình nói từ schedule' });

      await act(async () => {
        fireEvent.click(btn);
      });
      const audio = runtime.audioInstances[0];
      // Window is 42.5..42.9; schedule timer at 42.75 (150ms remaining).
      await act(async () => {
        audio.currentTime = 42.75;
        audio.ontimeupdate?.();
      });

      // Media clock stays stalled at 42.75 while wall clock advances 200ms -> must NOT pause yet.
      await act(async () => {
        vi.advanceTimersByTime(200);
      });
      expect(audio.pause).not.toHaveBeenCalled();
      expect(btn.textContent).toBe('■ Dừng');

      // Once media resumes and crosses stopSeconds (42.9), ontimeupdate stops it cleanly.
      await act(async () => {
        audio.currentTime = 42.92;
        audio.ontimeupdate?.();
      });
      expect(audio.pause).toHaveBeenCalledTimes(1);
      expect(btn.textContent).toBe('▶ Mình nói');
    } finally {
      vi.useRealTimers();
    }
  });

  it('defers audible play until loadedmetadata + seeked settle on startSeconds and aborts clamped/short seeks', async () => {
    // 1. Delayed loadedmetadata + seeked: zero audible play at 0s until seek settles.
    runtime.nextAudioInit.push((audio) => {
      audio.readyState = 0;
      audio.duration = 75;
      audio.asyncSeek = true;
    });
    const first = render(<SessionResultBehavior />);
    await screen.findByText('schedule');

    const btn1 = screen.getByRole('button', { name: 'Nghe đoạn mình nói từ schedule' });
    await act(async () => {
      fireEvent.click(btn1);
    });
    const delayedAudio = runtime.audioInstances[0];
    expect(delayedAudio.play).not.toHaveBeenCalled();
    expect(delayedAudio.muted).toBe(true);

    await act(async () => {
      delayedAudio.readyState = 1;
      delayedAudio.emit('loadedmetadata');
    });
    expect(delayedAudio.currentTime).toBe(42.5);
    expect(delayedAudio.seeking).toBe(true);
    expect(delayedAudio.play).not.toHaveBeenCalled();

    await act(async () => {
      delayedAudio.seeking = false;
      delayedAudio.emit('seeked');
    });
    expect(delayedAudio.muted).toBe(false);
    expect(delayedAudio.play).toHaveBeenCalledTimes(1);
    expect(btn1.textContent).toBe('■ Dừng');
    first.unmount();

    // 2. Clamped seek (seek settles near 0s despite startSeconds = 42.5): aborts and shows error toast.
    runtime.audioInstances = [];
    runtime.nextAudioInit.push((audio) => {
      audio.readyState = 0;
      audio.duration = Number.NaN;
      audio.asyncSeek = true;
      audio.clampSeekTo = 0;
    });
    render(<SessionResultBehavior />);
    await screen.findByText('schedule');

    const btn2 = screen.getByRole('button', { name: 'Nghe đoạn mình nói từ schedule' });
    await act(async () => {
      fireEvent.click(btn2);
    });
    const clampedAudio = runtime.audioInstances[0];
    await act(async () => {
      clampedAudio.readyState = 1;
      clampedAudio.emit('loadedmetadata');
      clampedAudio.seeking = false;
      clampedAudio.emit('seeked');
    });
    expect(clampedAudio.play).not.toHaveBeenCalled();
    expect(clampedAudio.src).toBe('');
    await screen.findByText('Không thể phát đúng đoạn từ này từ bản ghi.');
    expect(btn2.textContent).toBe('▶ Mình nói');
  });

  it('surfaces unavailable toast and card status when /audio-urls refresh omits questionId (with and without weak words)', async () => {
    // (a) Question with NO weak words: clicking full-answer "▶ Nghe lại" must not vanish silently.
    runtime.session = makeSession({
      pronunciation_payload: {
        NBest: [
          {
            PronScore: 95,
            FluencyScore: 95,
            AccuracyScore: 95,
            CompletenessScore: 95,
            Words: [
              {
                Word: 'great',
                Offset: 1_000_000,
                Duration: 2_000_000,
                PronunciationAssessment: { AccuracyScore: 96, ErrorType: 'None' },
                Phonemes: [{ Phoneme: 'g', AccuracyScore: 96 }],
              },
            ],
          },
        ],
      },
    });
    let callsA = 0;
    runtime.getSessionAudioUrls = vi.fn(async () => {
      callsA += 1;
      return callsA === 1 ? runtime.initialAudioUrls : [];
    });
    runtime.nextPlayPlans = ['reject'];

    const first = render(<SessionResultBehavior />);
    const fullPlayBtn = await screen.findByRole('button', { name: '▶ Nghe lại' });
    await act(async () => {
      fireEvent.click(fullPlayBtn);
    });
    await vi.waitFor(() => expect(screen.queryByRole('button', { name: '▶ Nghe lại' })).toBeNull());
    // Both toast and persistent card status show unavailable copy.
    expect(screen.getAllByText(UNAVAILABLE_COPY).length).toBeGreaterThanOrEqual(2);
    first.unmount();

    // (b) Question WITH timestamped weak words: clicking "▶ Mình nói" surfaces toast & disables button.
    runtime.session = makeSession();
    let callsB = 0;
    runtime.getSessionAudioUrls = vi.fn(async () => {
      callsB += 1;
      return callsB === 1 ? runtime.initialAudioUrls : [];
    });
    runtime.nextPlayPlans = ['reject'];
    render(<SessionResultBehavior />);
    await screen.findByText('schedule');

    const playMineBtn = screen.getByRole('button', { name: 'Nghe đoạn mình nói từ schedule' }) as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(playMineBtn);
    });
    await vi.waitFor(() => expect(playMineBtn.disabled).toBe(true));
    expect(runtime.audioInstances[0].src).toBe('');
    expect(screen.getAllByText(UNAVAILABLE_COPY).length).toBeGreaterThanOrEqual(2);
  });

  it('surfaces real speechSynthesis utterance errors while ignoring canceled/interrupted', async () => {
    await renderResult();
    const speakSampleBtn = screen.getByRole('button', { name: '▶ Nghe mẫu' });

    await act(async () => {
      fireEvent.click(speakSampleBtn);
    });
    const firstUtterance = runtime.speakCalls[0].utterance;
    await act(async () => {
      firstUtterance.onerror?.({ error: 'canceled' });
    });
    expect(screen.queryByText('Không phát được âm mẫu trên trình duyệt này.')).toBeNull();

    await act(async () => {
      firstUtterance.onerror?.({ error: 'synthesis-failed' });
    });
    await screen.findByText('Không phát được âm mẫu trên trình duyệt này.');
  });

  it('skips /audio-urls refresh on NotAllowedError after async seek and plays synchronously on the next tap', async () => {
    runtime.nextAudioInit.push((audio) => {
      audio.readyState = 0;
      audio.duration = 75;
      audio.asyncSeek = true;
    });
    runtime.nextPlayPlans = [
      () => Promise.reject(Object.assign(new Error('Autoplay blocked'), { name: 'NotAllowedError' })),
      'resolve',
    ];

    await renderResult();
    expect(runtime.getSessionAudioUrls).toHaveBeenCalledTimes(1);

    const btn = screen.getByRole('button', { name: 'Nghe đoạn mình nói từ schedule' });
    await act(async () => {
      fireEvent.click(btn);
    });
    const audio = runtime.audioInstances[0];

    await act(async () => {
      audio.readyState = 1;
      audio.emit('loadedmetadata');
      audio.seeking = false;
      audio.emit('seeked');
      await Promise.resolve();
    });

    // Must NOT re-fetch /audio-urls; surfaces tap-to-play toast and resets button.
    expect(runtime.getSessionAudioUrls).toHaveBeenCalledTimes(1);
    await screen.findByText('Trình duyệt chặn tự phát — hãy bấm lại để nghe đoạn này.');
    expect(btn.textContent).toBe('▶ Mình nói');
    expect(audio.src).toBe('https://cdn.test/q1-initial.webm');

    // Second tap reuses the seek-validated audio element synchronously inside the click gesture.
    await act(async () => {
      fireEvent.click(btn);
    });
    expect(runtime.audioInstances).toHaveLength(1);
    expect(runtime.getSessionAudioUrls).toHaveBeenCalledTimes(1);
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(audio.muted).toBe(false);
    expect(btn.textContent).toBe('■ Dừng');
  });

  it('reuses retained audio synchronously on second tap when settled 80ms within the 0.1s window (42.42s for 42.50s)', async () => {
    runtime.nextAudioInit.push((audio) => {
      audio.readyState = 0;
      audio.duration = 75;
      audio.asyncSeek = true;
      audio.clampSeekTo = 42.42;
    });
    runtime.nextPlayPlans = [
      () => Promise.reject(Object.assign(new Error('Autoplay blocked'), { name: 'NotAllowedError' })),
      'resolve',
    ];

    await renderResult();
    const btn = screen.getByRole('button', { name: 'Nghe đoạn mình nói từ schedule' });
    await act(async () => {
      fireEvent.click(btn);
    });
    const audio = runtime.audioInstances[0];
    await act(async () => {
      audio.readyState = 1;
      audio.emit('loadedmetadata');
      audio.seeking = false;
      audio.emit('seeked');
      await Promise.resolve();
    });
    expect(audio.currentTime).toBe(42.42);
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(runtime.getSessionAudioUrls).toHaveBeenCalledTimes(1);

    // Second tap must invoke play() synchronously inside fireEvent.click before any microtask flush.
    fireEvent.click(btn);
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(audio.seeking).toBe(false);
    expect(runtime.audioInstances).toHaveLength(1);
    expect(runtime.getSessionAudioUrls).toHaveBeenCalledTimes(1);
    expect(audio.muted).toBe(false);
  });

  it('rejects 0 < startSeconds <= 0.1 clamped to 0s and forward-clamped seeks firing timeupdate before seeked', async () => {
    // (a) startSeconds = 0.08 clamped to 0s must abort instead of playing unmuted from 0s.
    runtime.session = makeSession({
      pronunciation_sample_scope: 'full',
      pronunciation_sample_start_s: 0,
      pronunciation_payload: buildRawPayload({ offset: 800_000, duration: 4_000_000 }),
    });
    runtime.nextAudioInit.push((audio) => {
      audio.readyState = 0;
      audio.duration = 20;
      audio.asyncSeek = true;
      audio.clampSeekTo = 0;
    });
    const first = render(<SessionResultBehavior />);
    await screen.findByText('schedule');

    const btnSmall = screen.getByRole('button', { name: 'Nghe đoạn mình nói từ schedule' });
    await act(async () => {
      fireEvent.click(btnSmall);
    });
    const smallAudio = runtime.audioInstances[0];
    await act(async () => {
      smallAudio.readyState = 1;
      smallAudio.emit('loadedmetadata');
      smallAudio.seeking = false;
      smallAudio.emit('seeked');
    });
    expect(smallAudio.play).not.toHaveBeenCalled();
    await screen.findByText('Không thể phát đúng đoạn từ này từ bản ghi.');
    expect(btnSmall.textContent).toBe('▶ Mình nói');
    first.unmount();

    // (b) Forward clamp beyond stopSeconds firing timeupdate before seeked must abort with error toast (not silent stop).
    runtime.audioInstances = [];
    runtime.session = makeSession();
    runtime.nextAudioInit.push((audio) => {
      audio.readyState = 0;
      audio.duration = 75;
      audio.asyncSeek = true;
    });
    render(<SessionResultBehavior />);
    await screen.findByText('schedule');

    const btnForward = screen.getByRole('button', { name: 'Nghe đoạn mình nói từ schedule' });
    await act(async () => {
      fireEvent.click(btnForward);
    });
    const forwardAudio = runtime.audioInstances[0];
    await act(async () => {
      forwardAudio.readyState = 1;
      forwardAudio.emit('loadedmetadata');
      // Browser clamps forward past stopSeconds (42.9) and fires timeupdate BEFORE seeked.
      forwardAudio.currentTime = 43.5;
      forwardAudio.ontimeupdate?.();
      forwardAudio.seeking = false;
      forwardAudio.emit('seeked');
    });
    expect(forwardAudio.play).not.toHaveBeenCalled();
    expect(forwardAudio.src).toBe('');
    await screen.findByText('Không thể phát đúng đoạn từ này từ bản ghi.');
    expect(btnForward.textContent).toBe('▶ Mình nói');
  });

  it('pauses active audio and clears audio.src on unmount', async () => {
    const view = render(<SessionResultBehavior />);
    await screen.findByText('schedule');

    const btn = screen.getByRole('button', { name: 'Nghe đoạn mình nói từ schedule' });
    await act(async () => {
      fireEvent.click(btn);
    });
    const audio = runtime.audioInstances[0];
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(btn.textContent).toBe('■ Dừng');

    const pauseCallsBefore = audio.pause.mock.calls.length;
    view.unmount();
    expect(audio.pause.mock.calls.length).toBeGreaterThan(pauseCallsBefore);
    expect(audio.src).toBe('');
  });

  it('disables Nghe mẫu and never calls speak when only remote or non-English voices exist, while preserving Mình nói on a synthetic word', async () => {
    runtime.session = makeSession(
      { pronunciation_payload: buildRawPayload({ word: 'alpha' }) },
      { questions: [{ id: 'q1', question_text: 'Synthetic prompt alpha' }] },
    );
    runtime.voices = [
      { name: 'Remote Cloud EN-GB', lang: 'en-GB', localService: false, default: true },
      { name: 'Unknown Locality EN-US', lang: 'en-US' },
      { name: 'Local Vietnamese', lang: 'vi-VN', localService: true },
    ];

    render(<SessionResultBehavior />);
    await screen.findByText('alpha');

    const speakSampleBtn = screen.getByRole('button', { name: '▶ Nghe mẫu' }) as HTMLButtonElement;
    const playMineBtn = screen.getByRole('button', { name: 'Nghe đoạn mình nói từ alpha' }) as HTMLButtonElement;
    expect(speakSampleBtn.disabled).toBe(true);
    expect(playMineBtn.disabled).toBe(false);
    expect(playMineBtn.textContent).toBe('▶ Mình nói');

    await act(async () => {
      fireEvent.click(speakSampleBtn);
    });
    expect(runtime.speakCalls).toHaveLength(0);

    await act(async () => {
      fireEvent.click(playMineBtn);
    });
    expect(runtime.audioInstances).toHaveLength(1);
    expect(runtime.audioInstances[0].play).toHaveBeenCalledTimes(1);
  });

  it('keeps Nghe mẫu disabled until voiceschanged yields an on-device English voice and guards against mid-click voice removal on a synthetic word', async () => {
    runtime.session = makeSession(
      { pronunciation_locale: 'en-US', pronunciation_payload: buildRawPayload({ word: 'bravo' }) },
      { questions: [{ id: 'q1', question_text: 'Synthetic prompt bravo' }] },
    );
    runtime.voices = [];

    render(<SessionResultBehavior />);
    await screen.findByText('bravo');

    const speakSampleBtn = screen.getByRole('button', { name: '▶ Nghe mẫu' }) as HTMLButtonElement;
    expect(speakSampleBtn.disabled).toBe(true);

    // voiceschanged with remote-only voices must keep Nghe mẫu disabled and never call speak.
    await act(async () => {
      runtime.voices = [{ name: 'Remote EN-US', lang: 'en-US', localService: false, default: true }];
      runtime.voiceListeners.forEach((cb) => cb());
    });
    expect(speakSampleBtn.disabled).toBe(true);
    await act(async () => {
      fireEvent.click(speakSampleBtn);
    });
    expect(runtime.speakCalls).toHaveLength(0);

    // voiceschanged with an on-device English voice enables Nghe mẫu and assigns utterance.voice.
    const localUsVoice = { name: 'On-Device EN-US', lang: 'en-US', localService: true, default: true };
    await act(async () => {
      runtime.voices = [{ name: 'Remote EN-US', lang: 'en-US', localService: false }, localUsVoice];
      runtime.voiceListeners.forEach((cb) => cb());
    });
    expect(speakSampleBtn.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(speakSampleBtn);
    });
    expect(runtime.speakCalls).toHaveLength(1);
    expect(runtime.speakCalls[0].text).toBe('bravo');
    expect(runtime.speakCalls[0].voice).toBe(localUsVoice);
    expect(runtime.speakCalls[0].lang).toBe('en-US');

    // Defense-in-depth: if getVoices() loses the local voice before voiceschanged fires, speakSample refuses to call speak.
    runtime.voices = [{ name: 'Remote EN-US', lang: 'en-US', localService: false }];
    await act(async () => {
      fireEvent.click(speakSampleBtn);
    });
    expect(runtime.speakCalls).toHaveLength(1);
  });
});
