import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';

// Item 1040: a recording that waits for data for 15 seconds gets the "Reload audio" box, and the box
// goes away by itself when the recording plays on.
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-a', email: 'learner@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const AUDIO = 'https://fixture.test/audio.wav';
const paper = (type: string) => ({
  id: 'paper-a', title: 'Invented Listening', test_type: type, audio_url: address, audio_duration_seconds: 1800,
  sections: [{ section_num: 1, title: 'Part 1', exercises: [{ id: 'ex-1', exercise_type: 'dictation_gap_fill', payload: {
    questions: [{ q_num: 1, prompt: 'Prompt 1' }],
    template: { heading: 'Notes', groups: [{ heading: 'Items', items: [{ q_num: 1, prefix: 'Item 1' }] }] },
  } }] }],
});

let type: string;
/** The signed address the server gives on the next read. */
let address: string;
let online: boolean;
/** Set while a read of the paper is held back; settles it. */
let reread: { ok: () => void; fail: () => void } | null;
let hold: boolean;
let paperReads: number;
let play: ReturnType<typeof vi.spyOn>;
let pause: ReturnType<typeof vi.spyOn>;
let box: HTMLElement;

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = function () { this.setAttribute('open', ''); };
  proto.close = function () { this.removeAttribute('open'); };
});

beforeEach(() => {
  localStorage.clear(); sessionStorage.clear();
  type = 'full'; address = AUDIO; online = true; reread = null; hold = false; paperReads = 0;
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online });
  Element.prototype.scrollIntoView = vi.fn();
  play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {});
  pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  const attempt = {
    attempt_id: 'attempt-a', started_at: new Date().toISOString(), server_now: new Date().toISOString(),
    time_limit_minutes: 60, answers: [], renderer_affinity: 'next',
  };
  const read = async (path: string) => {
    if (path.endsWith('/review-flags')) return { attempt_id: 'attempt-a', protocol: 'question-cas-v1', review_flags: [] };
    if (path.includes('/attempts/in-progress')) return { attempt };
    paperReads += 1;
    if (hold) await new Promise<void>((resolve, reject) => { reread = { ok: resolve, fail: () => reject(new TypeError('Failed to fetch')) }; });
    return paper(type);
  };
  Object.defineProperty(window, 'MockHook', { configurable: true, value: undefined });
  Object.defineProperty(window, 'api', { configurable: true, value: {
    get: vi.fn(read), getWith: vi.fn(read),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string) => {
      if (path.endsWith('/write-lease')) throw Object.assign(new Error('Not found'), { status: 404 });
      return { renderer_affinity: 'next' };
    }),
    patchWith: vi.fn(async () => ({ ok: true })), putWith: vi.fn(async () => ({ ok: true })),
  } });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers(); vi.restoreAllMocks();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  delete (navigator as any).onLine;
  window.history.replaceState(null, '', '/');
});

const tag = () => box.querySelector(`audio[src="${AUDIO}"]`) as HTMLAudioElement;
const button = () => screen.queryByRole('button', { name: /^(Reload audio|Reloading…)$/ }) as HTMLButtonElement | null;
/** jsdom plays nothing: give the tag the state a browser would report. */
const media = (state: { readyState?: number; currentTime?: number; paused?: boolean }, audio = tag()) => {
  for (const [key, value] of Object.entries(state)) Object.defineProperty(audio, key, { configurable: true, writable: true, value });
};
const fire = (name: string, audio = tag()) => act(async () => { fireEvent(audio, new Event(name)); });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const press = (name: RegExp | string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
const goOnline = () => act(async () => { online = true; window.dispatchEvent(new Event('online')); });

async function open(room: boolean, query = '') {
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: room ? ['listening'] : [] };
  window.history.replaceState(null, '', `/listening/test/session?id=paper-a${query}`);
  box = render(<ListeningTestSession />).container;
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  await screen.findAllByLabelText(/Answer 1|Question 1|Item 1/);
  // The page loads on real timers; the strict clock starts before any audio timer exists.
  vi.useFakeTimers();
  media({ readyState: 4, currentTime: 0, paused: true });
  Object.defineProperty(tag(), 'duration', { configurable: true, value: 1800 });
  await fire('loadedmetadata');
}

const playButton = () => screen.getAllByRole('button', { name: /^(Play|▶ Play|Play audio|Resume)/ })[0];
/** Plays to 28 s, then the data stops coming. */
async function stallAt28(room: boolean) {
  await open(room);
  await act(async () => { fireEvent.click(playButton()); });
  media({ paused: false }); await fire('play'); await fire('playing');
  media({ currentTime: 28 }); await fire('timeupdate');
  media({ readyState: 2 }); await fire('waiting');
}
const resume = async (at = 28) => { media({ readyState: 4, currentTime: at }); await fire('playing'); };

describe.each([['new room', true], ['current player', false]])('the audio stops coming: %s', (_name, room) => {
  it('offers Reload after 15 seconds, counted from the first wait', async () => {
    await stallAt28(room);
    await wait(5_000); await fire('waiting');
    await wait(5_000); await fire('waiting');
    await wait(4_900);
    expect(button()).toBeNull();
    await wait(100);
    expect(button()!.disabled).toBe(false);
    if (room) expect(screen.getByText('Audio stopped.')).toBeTruthy();
  });

  it('says nothing when the audio plays on after 14 seconds, and counts the next wait from zero', async () => {
    await stallAt28(room);
    await wait(14_000); await resume();
    await wait(20_000);
    expect(button()).toBeNull();
    media({ readyState: 2 }); await fire('waiting');
    await wait(14_900);
    expect(button()).toBeNull();
    await wait(100);
    expect(button()).toBeTruthy();
  });

  it('takes the box away when the audio plays on by itself', async () => {
    await stallAt28(room);
    await wait(15_000);
    pause.mockClear();
    await resume();
    expect(button()).toBeNull();
    expect(pause).not.toHaveBeenCalled();
  });

  it('keeps the box of a real load error through a late `playing`', async () => {
    await stallAt28(room);
    await wait(15_000);
    await fire('error');
    await resume();
    expect(button()).toBeTruthy();
  });

  it('without a `playing` event, a position more than 1 second further takes the box away', async () => {
    await stallAt28(room);
    await wait(15_000);
    media({ currentTime: 28.9 }); await fire('timeupdate');
    expect(button()).toBeTruthy();
    media({ currentTime: 29.1 }); await fire('timeupdate');
    expect(button()).toBeNull();
  });

  it('audio that comes back during the reload plays on: no new tag, nothing heard twice', async () => {
    await stallAt28(room);
    await wait(15_000);
    const before = tag();
    hold = true; pause.mockClear();
    await press('Reload audio');
    expect(button()!.textContent).toBe('Reloading…');
    await resume();
    expect(button()).toBeNull();
    await act(async () => { reread!.ok(); });
    expect(tag()).toBe(before);
    expect(pause).not.toHaveBeenCalled();
    expect(button()).toBeNull();
    // The next stall gets its own working button.
    media({ readyState: 2 }); await fire('waiting'); await wait(15_000);
    expect(button()!.disabled).toBe(false);
  });

  it('a reload whose read fails keeps the box, and the audio can still take it away', async () => {
    await stallAt28(room);
    await wait(15_000);
    hold = true;
    await press('Reload audio');
    await act(async () => { reread!.fail(); });
    expect(button()!.disabled).toBe(false);
    await resume();
    expect(button()).toBeNull();
  });

  it('a read that fails after the audio came back shows no error', async () => {
    await stallAt28(room);
    await wait(15_000);
    hold = true;
    await press('Reload audio');
    await resume();
    await act(async () => { reread!.fail(); });
    expect(button()).toBeNull();
  });

  it('a reload starts again where the audio is when the read ends, and offers Reload again if the sound never comes', async () => {
    await stallAt28(room);
    await wait(15_000);
    const before = tag();
    hold = true;
    await press('Reload audio');
    media({ currentTime: 28.6 }); await fire('timeupdate'); // a last piece of data, still no `playing`
    await act(async () => { reread!.ok(); });
    const next = tag();
    expect(next).not.toBe(before);
    expect(button()).toBeNull();
    // Play first, then the file details arrive late while the sound is still missing.
    media({ readyState: 0, currentTime: 0, paused: false }, next);
    Object.defineProperty(next, 'duration', { configurable: true, value: 1800 });
    await fire('play', next); await fire('waiting', next);
    await wait(15_000);
    expect(button()).toBeTruthy();
    media({ readyState: 1 }, next); await fire('loadedmetadata', next);
    expect(next.currentTime).toBe(28.6);
    expect(button()).toBeNull();
    await wait(15_000);
    expect(button()).toBeTruthy();
  });

  it('back online: stalled audio gets 3 seconds to play on before one reload', async () => {
    await stallAt28(room);
    online = false;
    await wait(15_000);
    const before = tag(), reads = paperReads;
    await goOnline(); await wait(2_900); await resume(); await wait(5_000);
    expect(paperReads).toBe(reads);
    expect(tag()).toBe(before);

    media({ readyState: 2 }); await fire('waiting'); await wait(15_000);
    await goOnline(); await wait(1_000); await goOnline(); await wait(1_900);
    expect(paperReads).toBe(reads);
    await wait(5_000);
    expect(paperReads).toBe(reads + 1);
    expect(tag()).not.toBe(before);
  });

  it('back online: a real load error reloads at once', async () => {
    await open(room);
    await fire('error');
    const reads = paperReads;
    await goOnline();
    expect(paperReads).toBe(reads + 1);
  });

  it('a server that never answers holds the button for 15 seconds, and its late answer changes nothing', async () => {
    await open(room);
    await fire('error');
    const before = tag();
    hold = true;
    await press('Reload audio');
    await wait(14_900);
    expect(button()!.disabled).toBe(true);
    await wait(100);
    expect(button()!.disabled).toBe(false);
    expect(button()!.textContent).toBe('Reload audio');
    await act(async () => { reread!.ok(); });
    expect(tag()).toBe(before);
    expect(button()).toBeTruthy();
  });

  it('a mock reload takes the fresh address and the place of the exam clock; a clock that never answers holds the button for 15 seconds', async () => {
    let clock = async (): Promise<number> => 30;
    Object.defineProperty(window, 'MockHook', { configurable: true, value: {
      sittingId: () => 'sitting-a', active: () => true, embedded: () => false, attach: async () => {},
      isSealedResponse: () => false, sectionElapsedSeconds: () => clock(),
    } });
    await open(room, '&sitting_id=sitting-a');
    await fire('error');
    clock = () => new Promise(() => {});
    address = `${AUDIO}?signed=2`;
    await press('Reload audio');
    await wait(14_900);
    expect(button()!.disabled).toBe(true);
    await wait(100);
    expect(button()!.disabled).toBe(false);

    clock = async () => 90;
    await press('Reload audio'); await wait(0);
    const next = box.querySelector(`audio[src="${address}"]`) as HTMLAudioElement;
    media({ readyState: 1, currentTime: 0 }, next);
    Object.defineProperty(next, 'duration', { configurable: true, value: 1800 });
    await fire('loadedmetadata', next);
    expect(next.currentTime).toBe(90);
    expect(button()).toBeNull();
  });

  it('the first Play that never gets sound can be reloaded, and its late refusal does not mark the new audio', async () => {
    await open(room);
    let refuse = (_: Error) => {};
    play.mockImplementation(() => new Promise((_resolve, reject) => { refuse = reject; }));
    media({ readyState: 0, paused: false });
    await act(async () => { fireEvent.click(playButton()); });
    await fire('play'); await fire('waiting'); await wait(15_000);
    if (room) expect(screen.getByText('Audio could not start.')).toBeTruthy();
    expect(box.querySelector('dialog[open], [role="dialog"]')).toBeNull(); // nothing in front of the button
    // A browser refuses the waiting Play when the tag is paused.
    pause.mockImplementation(() => { refuse(new DOMException('interrupted', 'AbortError')); });
    await press('Reload audio'); await wait(100);
    expect(button()).toBeNull();
  });

  it('a page that is gone, or audio the learner paused, shows nothing', async () => {
    type = 'practice';
    await stallAt28(room);
    await wait(10_000);
    media({ paused: true }); await fire('pause');
    await wait(20_000);
    expect(button()).toBeNull();
    media({ paused: false }); await fire('waiting');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    cleanup();
    await wait(20_000);
    expect(error).not.toHaveBeenCalled();
  });
});
