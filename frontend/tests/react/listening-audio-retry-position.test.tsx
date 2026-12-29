import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';

// LIS-AUDIO-RETRY-KEEP-POSITION-1: reloading failed audio returns to the place
// the learner had reached, however many reloads fail on the way.

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-a', email: 'learner@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const NOW = Date.parse('2026-12-22T06:00:00Z');
const DURATION = 1800;

function paper(testType: string) {
  return {
    id: 'paper-a',
    title: 'Retry Test',
    test_type: testType,
    audio_url: 'https://fixture.test/audio.wav',
    audio_duration_seconds: DURATION,
    sections: [{
      section_num: 1,
      title: 'Part 1',
      exercises: [{
        id: 'exercise-a',
        exercise_type: 'dictation_gap_fill',
        payload: {
          questions: [{ q_num: 1, prompt: 'Prompt 1' }],
          template: { heading: 'Notes', groups: [{ heading: 'Items', items: [{ q_num: 1, prefix: 'Item 1' }] }] },
        },
      }],
    }],
  };
}

let testType: string;
let attempt: Record<string, unknown> | null;
let container: HTMLElement;

function openAttempt(elapsedSeconds: number, extra: Record<string, unknown> = {}) {
  attempt = {
    attempt_id: 'attempt-a',
    started_at: new Date(NOW - elapsedSeconds * 1000).toISOString(),
    server_now: new Date(NOW).toISOString(),
    time_limit_minutes: 60,
    answers: [],
    renderer_affinity: 'next',
    ...extra,
  };
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = function () { this.setAttribute('open', ''); };
  proto.close = function () { this.removeAttribute('open'); };
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  localStorage.clear();
  sessionStorage.clear();
  testType = 'full';
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
  vi.stubGlobal('__AVER_RUNTIME_CONFIG__', { environment: 'staging', examRoomSurfaces: [] });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(window, 'MockHook', { configurable: true, value: undefined });
  const read = async (path: string) => {
    if (path.endsWith('/review-flags')) return { attempt_id: 'attempt-a', protocol: 'question-cas-v1', review_flags: [] };
    if (path.includes('/attempts/in-progress')) return { attempt };
    return paper(testType);
  };
  Object.defineProperty(window, 'api', { configurable: true, value: {
    get: vi.fn(read),
    getWith: vi.fn(read),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string) => {
      if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (path.endsWith('/write-lease')) throw Object.assign(new Error('Not found'), { status: 404 });
      if (path.endsWith('/submit')) {
        const id = String(attempt?.attempt_id);
        attempt = null;
        return { attempt_id: id, status: 'submitted', score: 0, max_score: 1, band_estimate: null, grading_details: [] };
      }
      if (path.endsWith('/attempts')) {
        openAttempt(0, { attempt_id: 'attempt-b' });
        return { attempt_id: 'attempt-b' };
      }
      return { ok: true };
    }),
    patchWith: vi.fn(async () => ({ ok: true })),
    putWith: vi.fn(async () => ({ ok: true })),
  } });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const currentTag = () => container.querySelector('audio[src="https://fixture.test/audio.wav"]') as HTMLAudioElement;

/** jsdom plays nothing: give the tag the state a browser would report. */
function setMedia(audio: HTMLAudioElement, readyState: number, position: number) {
  Object.defineProperty(audio, 'readyState', { configurable: true, value: readyState });
  Object.defineProperty(audio, 'duration', { configurable: true, value: readyState ? DURATION : NaN });
  Object.defineProperty(audio, 'currentTime', { configurable: true, writable: true, value: position });
}

function loads(audio = currentTag()) {
  setMedia(audio, 4, 0);
  fireEvent.loadedMetadata(audio);
  return audio;
}

function playsTo(seconds: number, audio = currentTag()) {
  audio.currentTime = seconds;
  fireEvent.timeUpdate(audio);
}

function failsBeforeMetadata(audio = currentTag()) {
  setMedia(audio, 0, 0);
  fireEvent.error(audio);
}

async function pressReload() {
  const before = currentTag();
  fireEvent.click(await screen.findByRole('button', { name: 'Reload audio' }));
  await waitFor(() => expect(currentTag()).not.toBe(before));
}

async function enter(button: RegExp, search = '?id=paper-a') {
  window.history.replaceState(null, '', `/listening/test/session${search}`);
  ({ container } = render(<ListeningTestSession />));
  fireEvent.click(await screen.findByRole('button', { name: button }));
  await waitFor(() => expect(container.querySelector('.listening-next-player')).not.toBeNull());
}

describe('reloading failed Listening audio', () => {
  it('returns to 600 s after one reload that failed before its metadata', async () => {
    openAttempt(0);
    await enter(/Resume test/);
    playsTo(600, loads());
    fireEvent.error(currentTag());
    await pressReload();
    failsBeforeMetadata();
    await pressReload();
    expect(loads().currentTime).toBe(600);
  });

  it('returns to the resumed position when the first load of a resumed attempt fails', async () => {
    openAttempt(300);
    await enter(/Resume test/);
    failsBeforeMetadata();
    vi.setSystemTime(NOW + 60_000); // not recomputed from the clock: that minute was never heard
    await pressReload();
    expect(loads().currentTime).toBe(300);
  });

  it('starts a new attempt at 0 when its audio fails at once, even after an attempt that reached 600 s', async () => {
    openAttempt(0);
    await enter(/Resume test/);
    playsTo(600, loads());
    fireEvent.click(container.querySelector('#btn-submit') as HTMLElement);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Submit answers' })).at(-1)!);
    fireEvent.click(await screen.findByRole('button', { name: 'Làm lại đề này' }));
    await waitFor(() => expect(container.querySelector('.listening-next-player')).not.toBeNull());
    failsBeforeMetadata();
    await pressReload();
    expect(loads().currentTime).toBe(0);
  });

  it('keeps following the exam clock in a mock sitting', async () => {
    const elapsed = vi.fn(async () => 42);
    Object.defineProperty(window, 'MockHook', { configurable: true, value: {
      active: () => true, attach: vi.fn(async () => {}), sectionElapsedSeconds: elapsed,
    } });
    openAttempt(0, { attempt_purpose: 'mock_delivery', mock_sitting_id: 'sit-1' });
    await enter(/Resume test/, '?id=paper-a&sitting_id=sit-1');
    playsTo(600, loads());
    fireEvent.error(currentTag());
    elapsed.mockResolvedValue(700);
    await pressReload();
    failsBeforeMetadata();
    elapsed.mockResolvedValue(715);
    await pressReload();
    expect(loads().currentTime).toBe(715);
  });

  // MOCK-CLASS-AUDIO-SKIPS-OPENING-1 (item 1236)
  const enterSitting = async (elapsed: () => Promise<number | null>) => {
    Object.defineProperty(window, 'MockHook', { configurable: true, value: {
      active: () => true, attach: vi.fn(async () => {}), sectionElapsedSeconds: elapsed,
    } });
    openAttempt(0, { attempt_purpose: 'mock_delivery', mock_sitting_id: 'sit-1' });
    await enter(/Resume test/, '?id=paper-a&sitting_id=sit-1');
  };

  it.each(['full', 'mini'])('plays a %s paper from the start for a learner who was waiting when the section opened', async (type) => {
    testType = type;
    const elapsed = vi.fn(async () => 9);
    await enterSitting(elapsed);
    vi.setSystemTime(NOW + 60_000); // presses Play a minute later: still from the start
    expect(loads().currentTime).toBe(0);
    playsTo(3);
    fireEvent.error(currentTag());
    elapsed.mockResolvedValue(12);
    await pressReload();
    expect(loads().currentTime).toBe(0);
    playsTo(180);
    fireEvent.error(currentTag());
    elapsed.mockResolvedValue(200);
    await pressReload();
    expect(loads().currentTime).toBe(200);
  });

  it('sends a learner who arrives late to where the class is', async () => {
    await enterSitting(vi.fn(async () => 60));
    expect(loads().currentTime).toBe(60);
  });

  it('is not moved by a late event of the replaced tag or by timeupdate 0 before metadata', async () => {
    openAttempt(0);
    await enter(/Resume test/);
    const first = loads();
    playsTo(600, first);
    fireEvent.error(first);
    await pressReload();
    playsTo(900, first);
    setMedia(currentTag(), 0, 0);
    fireEvent.timeUpdate(currentTag());
    fireEvent.error(currentTag());
    await pressReload();
    expect(loads().currentTime).toBe(600);
  });

  it('keeps 600 s when a loaded tag falls back to 0 on the error', async () => {
    openAttempt(0);
    await enter(/Resume test/);
    playsTo(600, loads());
    playsTo(0);
    fireEvent.error(currentTag());
    await pressReload();
    expect(loads().currentTime).toBe(600);
  });

  it('leaves practice audio where the learner puts it', async () => {
    testType = 'practice';
    openAttempt(300);
    await enter(/Resume/);
    playsTo(600, loads());
    playsTo(120);
    fireEvent.error(currentTag());
    await pressReload();
    expect(loads().currentTime).toBe(0); // practice never seeks on load; the learner does
  });
});

describe('audio failure wording', () => {
  const alertText = () => container.querySelector('.ft-audio-error span')?.textContent;

  async function openPlayer(search: string) {
    if (!search.includes('mock_embed')) return enter(/Resume test/, search);
    window.history.replaceState(null, '', `/listening/test/session${search}`);
    ({ container } = render(<ListeningTestSession />)); // an embedded section enters by itself
    await waitFor(() => expect(container.querySelector('.listening-next-player')).not.toBeNull());
  }

  it.each([
    ['an ordinary test', '?id=paper-a', {}, ''],
    ['a mock sitting', '?id=paper-a&sitting_id=sit-1', { attempt_purpose: 'mock_delivery', mock_sitting_id: 'sit-1' }, 'timer'],
    ['an embedded mock section', '?id=paper-a&mock_embed=1', {}, 'timer'],
  ])('mentions the timer only in a mock: %s', async (_name, search, extra, timer) => {
    Object.defineProperty(window, 'MockHook', { configurable: true, value: {
      active: () => true, attach: vi.fn(async () => {}), sectionElapsedSeconds: vi.fn(async () => 0),
    } });
    openAttempt(0, extra);
    await openPlayer(search);
    failsBeforeMetadata();
    await waitFor(() => expect(alertText()).toBe(timer
      ? 'Unable to load audio. Reload the audio; the test timer continues.'
      : 'Unable to load audio. Reload the audio to continue.'));

    await pressReload();
    loads();
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(new Error('blocked'));
    fireEvent.click(await screen.findByRole('button', { name: '▶ Play' }));
    await waitFor(() => expect(alertText()).toBe(timer
      ? 'Audio could not start. Reload the audio and select Play. The test timer continues.'
      : 'Audio could not start. Reload the audio and select Play.'));
  });
});
