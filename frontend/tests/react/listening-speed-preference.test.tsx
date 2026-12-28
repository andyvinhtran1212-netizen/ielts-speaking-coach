// Mục 522: the speed a learner picks in a practice room opens the next practice recording, for that account only.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProgrammeFormRunner } from '@/app/(authed-listening-player)/listening/programmes/form/[testId]/programme-form-runner';
import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { applyListeningSpeed, readListeningSpeed, rememberListeningSpeed } from '@/lib/listening-speed-preference.mjs';

const account = vi.hoisted(() => ({ id: 'learner-1' as string }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: account.id } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font' }));

const questions = [{ q_num: 1, prompt: 'Name: ____', source_item_id: 'item-1', response_type: 'single_choice', options: { A: 'Ann', B: 'Ben' } }];
let playedAt: number[];

beforeEach(() => {
  account.id = 'learner-1';
  localStorage.clear();
  playedAt = [];
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: ['listening', 'listening-practice'] };
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  // What a browser does on load: back to the default speed.
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(function (this: HTMLMediaElement) { this.playbackRate = this.defaultPlaybackRate; });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (this: HTMLMediaElement) { playedAt.push(this.playbackRate); });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  window.history.replaceState(null, '', '/');
});

/** The file is loaded again, so the browser drops back to its default speed. */
function reload(audio: HTMLAudioElement) {
  audio.load();
  fireEvent.loadedMetadata(audio);
}
const audioOf = (view: ReturnType<typeof render>) => view.container.querySelector('audio') as HTMLAudioElement;

describe('storage', () => {
  it('keeps a speed for one account and takes only the four speeds of the player', () => {
    rememberListeningSpeed('a', 1.25);
    expect(readListeningSpeed('a')).toBe(1.25);
    expect(readListeningSpeed('b')).toBe(1);
    rememberListeningSpeed('a', 3);
    expect(readListeningSpeed('a')).toBe(1.25);
  });

  it.each(['abc', '', '0', '16', '-1', 'NaN'])('falls back to 1× for the stored value %j', (value) => {
    rememberListeningSpeed('a', 1.25);
    localStorage.setItem(localStorage.key(0)!, value);
    expect(readListeningSpeed('a')).toBe(1);
  });

  it('reads and writes nothing without an account', () => {
    rememberListeningSpeed(null, 1.5);
    expect(localStorage.length).toBe(0);
    expect(readListeningSpeed(undefined)).toBe(1);
  });

  it('a browser that blocks storage plays at 1× without an error', () => {
    vi.stubGlobal('localStorage', { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } });
    expect(() => rememberListeningSpeed('a', 1.5)).not.toThrow();
    expect(readListeningSpeed('a')).toBe(1);
    expect(() => applyListeningSpeed(null, 1.5)).not.toThrow();
  });
});

describe('Listening room', () => {
  const NEXT = /^Speed .* Press to change/;
  function paper(id: string, test_type: string) {
    const data = {
      id, title: id, test_type, audio_url: `https://audio.fixture.test/${id}.wav`,
      sections: [{ section_num: 1, title: 'Part 1', exercises: [{ id: 'ex-1', exercise_type: 'dictation_gap_fill', payload: { questions } }] }],
    };
    Object.defineProperty(window, 'api', { configurable: true, value: { get: vi.fn(async () => data), getWith: vi.fn(async () => data) } });
  }
  async function open(id: string, { type = 'mini', query = '' } = {}) {
    paper(id, type);
    window.history.replaceState(null, '', `/listening/test/session?id=${id}&admin_preview=1${query}`);
    const view = render(<ListeningTestSession />);
    await waitFor(() => expect(audioOf(view)).toBeTruthy());
    return { view, audio: audioOf(view) };
  }

  it.each([[390, 664], [844, 390]])('a low phone window (%i×%i) shows the remembered speed and can go back to 1×', async (innerWidth, innerHeight) => {
    const before = { innerWidth: window.innerWidth, innerHeight: window.innerHeight };
    Object.assign(window, { innerWidth, innerHeight });
    try {
      rememberListeningSpeed('learner-1', 1.5);
      const { audio } = await open('mini-1');
      expect(await screen.findByRole('button', { name: /^Speed 1,5×/ })).toBeTruthy();
      reload(audio);
      expect(audio.playbackRate).toBe(1.5);
      for (const expected of [0.75, 1]) {
        fireEvent.click(await screen.findByRole('button', { name: NEXT }));
        expect(audio.playbackRate).toBe(expected);
      }
      expect(screen.getAllByRole('button', { name: /^Speed 1×/ })).toHaveLength(1);
      expect(readListeningSpeed('learner-1')).toBe(1);
      cleanup();
      await open('full-1', { type: 'full' });
      expect(screen.queryByRole('button', { name: NEXT })).toBeNull();
    } finally { Object.assign(window, before); }
  });

  it('the next practice paper opens at the chosen speed and its button says so', async () => {
    const first = await open('mini-1');
    fireEvent.click(await screen.findByRole('button', { name: NEXT }));
    expect(first.audio.playbackRate).toBe(1.25);
    first.view.unmount();

    const { audio } = await open('mini-2');
    expect(await screen.findByRole('button', { name: /^Speed 1[.,]25/ })).toBeTruthy();
    expect(audio.playbackRate).toBe(1.25);
    reload(audio);
    expect(audio.playbackRate).toBe(1.25);
  });

  it.each([
    ['a full test', { type: 'full' }],
    ['a practice paper inside a mock sitting', { type: 'mini', query: '&sitting_id=sitting-1' }],
  ])('%s stays at 1×, also on an element that was playing faster', async (_name, options) => {
    rememberListeningSpeed('learner-1', 1.5);
    const { audio } = await open('paper-1', options);
    expect(audio.playbackRate).toBe(1);
    audio.defaultPlaybackRate = 1.5;
    reload(audio);
    expect([audio.playbackRate, audio.defaultPlaybackRate]).toEqual([1, 1]);
    expect(screen.queryByRole('button', { name: NEXT })).toBeNull();
  });

  it('a test recording is put back to 1× when it starts', async () => {
    const { audio } = await open('paper-1', { type: 'full' });
    audio.playbackRate = 1.5;
    fireEvent.click((await screen.findAllByRole('button', { name: /play|start/i }))[0]);
    await waitFor(() => expect(playedAt).toEqual([1]));
  });

  it('another account starts at 1×, and a speed the page set itself is not remembered', async () => {
    rememberListeningSpeed('learner-1', 1.5);
    account.id = 'learner-2';
    const { audio } = await open('mini-1');
    await screen.findByRole('button', { name: NEXT });
    expect(audio.playbackRate).toBe(1);
    audio.playbackRate = 0.75;
    fireEvent(audio, new Event('ratechange'));
    expect(readListeningSpeed('learner-2')).toBe(1);
  });

  it('the older player ignores the remembered speed', async () => {
    (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: [] };
    rememberListeningSpeed('learner-1', 1.5);
    const { audio } = await open('mini-1');
    reload(audio);
    expect(audio.playbackRate).toBe(1);
  });
});

describe('programme practice room', () => {
  const speedButton = (label: string) => screen.findByRole('button', { name: new RegExp(`^Tốc độ ${label}×`) });
  let replay: string;
  let revealed: boolean;
  beforeEach(() => {
    replay = 'allowed';
    revealed = false;
    const items = [{ q_num: 1, first_answer: 'A', state: 'checked', correct: true, expected: ['A'], rationale: '', reference_answers: [], required_facts: [], optional_facts: [], self_review_rationale: '', core_info: '', answer_sentence: '', audio_window: { start: 10, end: 13 } }];
    Object.defineProperty(window, 'api', { configurable: true, value: {
      postWith: vi.fn(async (url: string) => (url.endsWith('/playback-started') ? { accepted: true } : { attempt_id: 'attempt-1', answers: [{ q_num: 1, user_answer: 'A' }] })),
      patchWith: vi.fn(async () => ({})),
      getWith: vi.fn(async (url: string) => {
        if (url.endsWith('/guided-state')) return { attempt_id: 'attempt-1', items: revealed ? items : [] };
        if (url === '/api/listening/tests/attempts/attempt-1') return { attempt_id: 'attempt-1', status: 'in_progress', answers: [{ q_num: 1, user_answer: 'A' }] };
        return { scoring_policy: 'report_only', title: 'Bài luyện', programme_id: 'p', listening_lesson_id: 'l', replay_policy: replay, audio_url: '/audio.wav', sections: [{ exercises: [{ payload: { variant: 'programme_form_v1', questions } }] }] };
      }),
    } });
  });

  it('keeps the chosen speed when the lesson changes on the same page, and the button says so', async () => {
    const view = render(<ProgrammeFormRunner testId="t1" />);
    fireEvent.click(await speedButton('1'));
    expect(audioOf(view).playbackRate).toBe(1.25);
    reload(audioOf(view));
    expect(audioOf(view).playbackRate).toBe(1.25);

    view.rerender(<ProgrammeFormRunner testId="t2" />);
    expect(await speedButton('1,25')).toBeTruthy();
    expect(audioOf(view).playbackRate).toBe(1.25);
    reload(audioOf(view));
    expect(await speedButton('1,25')).toBeTruthy();
  });

  it('applies the speed when the file was ready before the room listened', async () => {
    rememberListeningSpeed('learner-1', 0.75);
    vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(4);
    const view = render(<ProgrammeFormRunner testId="t1" />);
    expect(await speedButton('0,75')).toBeTruthy();
    expect(audioOf(view).playbackRate).toBe(0.75);
  });

  it('a question clip already plays at the remembered speed when its stop is worked out', async () => {
    rememberListeningSpeed('learner-1', 1.5);
    revealed = true;
    render(<ProgrammeFormRunner testId="t1" />);
    await speedButton('1,5');
    fireEvent.click(await screen.findByRole('button', { name: /nghe.*đoạn|đoạn.*nghe/i }));
    await waitFor(() => expect(playedAt).toEqual([1.5]));
  });

  it('a once-only recording plays at 1×, whatever is remembered or left on the element', async () => {
    replay = 'once';
    rememberListeningSpeed('learner-1', 1.5);
    const view = render(<ProgrammeFormRunner testId="t1" />);
    const start = await screen.findByRole('button', { name: /Bắt đầu nghe|Phát|Bắt đầu/ });
    const audio = audioOf(view);
    expect(audio.playbackRate).toBe(1);
    audio.defaultPlaybackRate = 1.5;
    audio.playbackRate = 1.5;
    await waitFor(() => { fireEvent.click(start); expect(playedAt).toEqual([1]); });
    expect(audio.defaultPlaybackRate).toBe(1);
  });

  it('another account starts at 1×', async () => {
    rememberListeningSpeed('learner-1', 1.5);
    account.id = 'learner-2';
    const view = render(<ProgrammeFormRunner testId="t1" />);
    expect(await speedButton('1')).toBeTruthy();
    expect(audioOf(view).playbackRate).toBe(1);
  });
});
