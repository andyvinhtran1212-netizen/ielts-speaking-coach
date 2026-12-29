// LISTENING-PART-SNAPBACK-1: a Part the learner opens by hand stays open; the recording
// opens the next Part only when it reaches that Part's cue.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-a', email: 'learner@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const NOW = Date.parse('2026-12-22T06:00:00Z');
const DURATION = 400;

function paper(testType: string) {
  return {
    id: 'paper-a',
    title: 'Retry Test',
    test_type: testType,
    audio_url: 'https://fixture.test/audio.wav',
    audio_duration_seconds: DURATION,
    cue_points: [2, 3, 4].map((part) => ({ type: 'section_start', section_num: part, timestamp_seconds: (part - 1) * 100 })),
    sections: [1, 2, 3, 4].map((part) => ({
      section_num: part,
      title: `Part ${part}`,
      exercises: [{
        id: `exercise-${part}`,
        exercise_type: 'dictation_gap_fill',
        payload: {
          questions: [{ q_num: part, prompt: `Prompt ${part}` }],
          template: { heading: 'Notes', groups: [{ heading: 'Items', items: [{ q_num: part, prefix: `Item ${part}` }] }] },
        },
      }],
    })),
  };
}

let testType: string;
let attempt: Record<string, unknown> | null;
let container: HTMLElement;
let room: boolean;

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

async function open(url = '/listening/test/session?id=paper-a') {
  vi.stubGlobal('__AVER_RUNTIME_CONFIG__', { environment: 'staging', examRoomSurfaces: room ? ['listening'] : [] });
  window.history.replaceState(null, '', url);
  container = render(<ListeningTestSession />).container;
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  await shows(1);
  return loads();
}

const shows = (part: number) => waitFor(() => {
  expect(screen.getByText(`PART ${part}`)).toBeTruthy();
});
const staysOn = async (part: number) => {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  await shows(part);
};
const pick = (part: number) => fireEvent.click(screen.getByRole('button', { name: new RegExp(`^Part ${part}\\b`) }));

describe.each([['the old player', false], ['the exam room', true]])('Listening Part in %s', (_name, on) => {
  beforeEach(() => { room = on; });

  it('opens Part 2 at its cue; going back to Part 1 holds until the cue of Part 3', async () => {
    openAttempt(0);
    await open();
    playsTo(100);
    await shows(2);
    // The current question moves with the Part.
    expect(container.querySelector('button[aria-current]')?.textContent).toBe('2');
    pick(1);
    await staysOn(1);
    playsTo(120);
    await staysOn(1);
    playsTo(199.6);
    await shows(3);
  });

  it('a Part opened ahead of the recording is not pulled back', async () => {
    openAttempt(0);
    await open();
    pick(3);
    await shows(3);
    playsTo(105);
    await staysOn(3);
    playsTo(205);
    await staysOn(3);
    playsTo(305);
    await shows(4);
  });

  it('every Part can be opened after the recording has ended', async () => {
    openAttempt(0);
    const audio = await open();
    playsTo(DURATION);
    fireEvent.ended(audio);
    await shows(4);
    for (const part of [1, 2, 3]) {
      pick(part);
      await staysOn(part);
    }
  });

  it('an attempt opened again starts at the Part the recording is in', async () => {
    openAttempt(230);
    await open();
    await shows(3);
  });

  it('reloading the audio in Part 3 leaves a learner who went back to Part 1 there', async () => {
    openAttempt(0);
    await open();
    playsTo(230);
    await shows(3);
    pick(1);
    await staysOn(1);
    const before = currentTag();
    fireEvent.error(before);
    fireEvent.click(await screen.findByRole('button', { name: 'Reload audio' }));
    await waitFor(() => expect(currentTag()).not.toBe(before));
    const again = loads();
    expect(again.currentTime).toBeGreaterThan(200);
    playsTo(again.currentTime + 1);
    await staysOn(1);
  });

  it('practice: after a seek back the recording opens Part 2 at its cue again', async () => {
    testType = 'practice';
    openAttempt(0, { attempt_purpose: 'practice' });
    await open();
    playsTo(230);
    await shows(3);
    const bar = container.querySelector('input[type="range"]:not([aria-label*="olume"])') as HTMLInputElement;
    fireEvent.change(bar, { target: { value: '50' } });
    expect(currentTag().currentTime).toBe(50);
    pick(1);
    await staysOn(1);
    playsTo(100);
    await shows(2);
  });

  it('practice: after the audio is reloaded from its start, a Part opened by hand holds and Part 2 opens at its cue', async () => {
    testType = 'practice';
    openAttempt(0, { attempt_purpose: 'practice' });
    await open();
    playsTo(230);
    await shows(3);
    const before = currentTag();
    fireEvent.error(before);
    fireEvent.click(await screen.findByRole('button', { name: 'Reload audio' }));
    await waitFor(() => expect(currentTag()).not.toBe(before));
    // Let the effects of the render that swapped the tag finish, as a real download would, before it loads.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(loads().currentTime).toBe(0);
    pick(1);
    await staysOn(1);
    playsTo(100);
    await shows(2);
  });

  it('practice: Play after the end starts over, and Part 2 opens at its cue again', async () => {
    testType = 'practice';
    openAttempt(0, { attempt_purpose: 'practice' });
    const audio = await open();
    playsTo(DURATION);
    await shows(4);
    Object.defineProperty(audio, 'ended', { configurable: true, writable: true, value: true });
    fireEvent.ended(audio);
    pick(1);
    await staysOn(1);
    // What a browser does when Play is pressed on a recording that has ended.
    vi.mocked(HTMLMediaElement.prototype.play).mockImplementation(async () => {
      Object.defineProperty(audio, 'ended', { configurable: true, value: false });
      audio.currentTime = 0;
    });
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: /^(▶ )?(Play|Phát)$/ })[0]); });
    pick(2);
    await staysOn(2);
    pick(1);
    await staysOn(1);
    playsTo(100);
    await shows(2);
  });
});

it.each([['the old player', false], ['the exam room', true]])('embedded in a mock test (%s): going back to Part 1 holds', async (_name, on) => {
  room = on;
  openAttempt(0);
  await open('/listening/test/session?id=paper-a&mock_embed=1');
  playsTo(100);
  await shows(2);
  pick(1);
  await staysOn(1);
});
