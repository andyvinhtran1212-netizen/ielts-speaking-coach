// ROOM-LISTENING C7: the practice player's speed and A–B buttons act on the page's own <audio>.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const paper = {
  id: 'paper-mini', title: 'Listening mini', test_type: 'mini', audio_url: 'https://audio.fixture.test/paper.wav',
  sections: [{
    section_num: 1, title: 'Part 1',
    exercises: [{ id: 'ex-1', exercise_type: 'dictation_gap_fill', payload: { questions: [{ q_num: 1, prompt: 'Name: ____' }] } }],
  }],
};

beforeEach(() => {
  localStorage.clear();
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: ['listening'] };
  window.history.replaceState(null, '', '/listening/test/session?id=paper-mini&admin_preview=1');
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  Object.defineProperty(window, 'api', { configurable: true, value: { get: vi.fn(async () => paper), getWith: vi.fn(async () => paper) } });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  window.history.replaceState(null, '', '/');
});

// jsdom's window is 1024×768: the practice player there is the one with a single A–B button and a speed button.
const SET_A = 'Loop: press to set A';
const setB = () => screen.getByRole('button', { name: /^A set at .* Press to set B$/ });

async function openRoom() {
  const view = render(<ListeningTestSession />);
  await screen.findByRole('button', { name: SET_A });
  const audio = view.container.querySelector('audio') as HTMLAudioElement;
  const at = async (seconds: number) => {
    audio.currentTime = seconds;
    await act(async () => { fireEvent.timeUpdate(audio); });
  };
  return { audio, at };
}

it('a speed button changes how fast the recording plays, and a reloaded file keeps it', async () => {
  const { audio } = await openRoom();
  for (const next of [1.25, 1.5, 0.75]) {
    fireEvent.click(screen.getByRole('button', { name: /^Speed .* Press to change/ }));
    expect(audio.playbackRate).toBe(next);
  }
  expect(screen.getByRole('button', { name: /^Speed 0[.,]75/ })).toBeTruthy();
  audio.playbackRate = 1; // what a browser does when the file loads again
  fireEvent.loadedMetadata(audio);
  expect(audio.playbackRate).toBe(0.75);
});

it('A then B repeats that stretch until the loop is cleared', async () => {
  const { audio, at } = await openRoom();
  await at(10);
  fireEvent.click(screen.getByRole('button', { name: SET_A }));
  await at(20);
  fireEvent.click(setB());
  await at(20.3);
  expect(audio.currentTime).toBe(10);
  fireEvent.click(screen.getByRole('button', { name: /^Looping .* Press to clear$/ }));
  await at(25);
  expect(audio.currentTime).toBe(25);
});

it('a loop waits while the window is too low for its buttons, and goes on when they are back', async () => {
  const { audio, at } = await openRoom();
  const { innerWidth, innerHeight } = window;
  const resize = (width: number, height: number) => act(async () => {
    Object.assign(window, { innerWidth: width, innerHeight: height });
    fireEvent(window, new Event('resize'));
  });
  try {
    await at(10);
    fireEvent.click(screen.getByRole('button', { name: SET_A }));
    await at(20);
    fireEvent.click(setB());
    await resize(844, 390);
    expect(screen.queryByRole('button', { name: /^Looping/ })).toBeNull();
    await at(25);
    expect(audio.currentTime).toBe(25);
    await resize(innerWidth, innerHeight);
    expect(screen.getByRole('button', { name: /^Looping .* Press to clear$/ })).toBeTruthy();
    await at(15);
    await at(20.3);
    expect(audio.currentTime).toBe(10);
  } finally {
    Object.assign(window, { innerWidth, innerHeight });
  }
});

it('B at or before A is ignored, so the recording never sticks', async () => {
  const { audio, at } = await openRoom();
  await at(20);
  fireEvent.click(screen.getByRole('button', { name: SET_A }));
  await at(12);
  fireEvent.click(setB());
  await at(30);
  expect(audio.currentTime).toBe(30);
  expect(setB()).toBeTruthy();
});
