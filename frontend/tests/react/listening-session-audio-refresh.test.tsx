// The recording of a listening session outlives its signed address (two hours):
// the real <audio-player> inside `SessionPlayer`, on a stand-in for <audio>.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { SessionPlayer } from '@/components/learner/listening-session/session-player';

let media: FakeAudio;
class FakeAudio extends EventTarget {
  preload = ''; currentTime = 0; duration = 30; paused = true; ended = false;
  playbackRate = 1; defaultPlaybackRate = 1;
  #src = '';
  constructor() { super(); media = this; }
  get src() { return this.#src; }
  // As browsers do on a new resource.
  set src(value: string) { this.#src = value; this.playbackRate = this.defaultPlaybackRate; }
  load() {}
  async play() { this.paused = false; this.dispatchEvent(new Event('play')); }
  pause() { this.paused = true; }
}

const getWith = vi.fn();
const attach = () => {};
const fail = () => act(async () => { media.dispatchEvent(new Event('error')); });

beforeAll(async () => {
  vi.stubGlobal('Audio', FakeAudio);
  // @ts-ignore: the page loads it as a plain script.
  await import('../../public/js/components/audio-player.js');
});
beforeEach(() => {
  getWith.mockReset();
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });
});
afterEach(cleanup);

function open() {
  const { container } = render(
    <SessionPlayer
      attach={attach} src="https://audio.test/old.mp3" refetchUrl="/api/listening/tests/t/dictation?class_item=c"
      segment={{ start: 4, end: 7 }} loop label="Câu 1" title="Station talk" step="0"
    />,
  );
  return container.querySelector('audio-player')!.shadowRoot!;
}

it('an expired address is replaced without a word, at the same place and the chosen speed', async () => {
  const shadow = open();
  fireEvent.click(shadow.querySelector('[data-speed="0.75"]')!);
  await media.play();
  media.currentTime = 5;
  getWith.mockResolvedValue({ audio_url: 'https://audio.test/new.mp3' });
  await fail();
  await waitFor(() => expect(media.src).toBe('https://audio.test/new.mp3'));
  expect(getWith).toHaveBeenCalledWith('/api/listening/tests/t/dictation?class_item=c', undefined, { noRedirect: true });
  act(() => { media.dispatchEvent(new Event('loadedmetadata')); });
  expect(media.currentTime).toBe(5);
  expect(shadow.querySelector('[data-speed="0.75"]')!.getAttribute('aria-pressed')).toBe('true');
  expect(media.playbackRate).toBe(0.75);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('when no new address comes, it says so; "Tải lại bài nghe" asks again and gets one', async () => {
  open();
  getWith.mockRejectedValueOnce(new Error('offline'));
  await fail();
  expect((await screen.findByRole('alert')).textContent).toContain('Chưa phát được bài nghe.');
  getWith.mockResolvedValue({ audio_url: 'https://audio.test/new.mp3' });
  fireEvent.click(screen.getByRole('button', { name: 'Tải lại bài nghe' }));
  expect(screen.queryByRole('alert')).toBeNull();
  // The old address is tried first and is still expired.
  expect(media.src).toBe('https://audio.test/old.mp3');
  await fail();
  await waitFor(() => expect(media.src).toBe('https://audio.test/new.mp3'));
  expect(screen.queryByRole('alert')).toBeNull();
});
