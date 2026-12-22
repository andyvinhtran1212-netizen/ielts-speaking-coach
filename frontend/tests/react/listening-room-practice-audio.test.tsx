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

async function openRoom() {
  const view = render(<ListeningTestSession />);
  await screen.findByRole('button', { name: 'Set A' });
  const audio = view.container.querySelector('audio') as HTMLAudioElement;
  const at = async (seconds: number) => {
    audio.currentTime = seconds;
    await act(async () => { fireEvent.timeUpdate(audio); });
  };
  return { audio, at };
}

it('a speed button changes how fast the recording plays, and a reloaded file keeps it', async () => {
  const { audio } = await openRoom();
  fireEvent.click(screen.getByRole('button', { name: /0[.,]75/ }));
  expect(audio.playbackRate).toBe(0.75);
  expect(screen.getByRole('button', { name: /0[.,]75/ }).getAttribute('aria-pressed')).toBe('true');
  audio.playbackRate = 1; // what a browser does when the file loads again
  fireEvent.loadedMetadata(audio);
  expect(audio.playbackRate).toBe(0.75);
});

it('A then B repeats that stretch until the loop is cleared', async () => {
  const { audio, at } = await openRoom();
  await at(10);
  fireEvent.click(screen.getByRole('button', { name: 'Set A' }));
  await at(20);
  fireEvent.click(screen.getByRole('button', { name: 'Set B' }));
  await at(20.3);
  expect(audio.currentTime).toBe(10);
  fireEvent.click(screen.getByRole('button', { name: 'Clear loop' }));
  await at(25);
  expect(audio.currentTime).toBe(25);
});

it('B at or before A is ignored, so the recording never sticks', async () => {
  const { audio, at } = await openRoom();
  await at(20);
  fireEvent.click(screen.getByRole('button', { name: 'Set A' }));
  await at(12);
  fireEvent.click(screen.getByRole('button', { name: 'Set B' }));
  await at(30);
  expect(audio.currentTime).toBe(30);
  expect(screen.getByRole('button', { name: 'Set B' }).getAttribute('aria-pressed')).toBe('false');
});
