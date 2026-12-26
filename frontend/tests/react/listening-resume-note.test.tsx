import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';

// Item 1040: the line above "Resume test" says what really happens to the recording.
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-a', email: 'learner@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const paper = (type: string) => ({
  id: 'paper-a', title: 'Invented Listening', test_type: type, audio_url: 'https://fixture.test/audio.wav', audio_duration_seconds: 1800,
  sections: [{ section_num: 1, title: 'Part 1', exercises: [{ id: 'ex-1', exercise_type: 'dictation_gap_fill', payload: {
    questions: [{ q_num: 1, prompt: 'Prompt 1' }],
    template: { heading: 'Notes', groups: [{ heading: 'Items', items: [{ q_num: 1, prefix: 'Item 1' }] }] },
  } }] }],
});
let type: string;

beforeEach(() => {
  localStorage.clear(); sessionStorage.clear();
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const now = new Date().toISOString();
  const read = async (path: string) => {
    if (path.endsWith('/review-flags')) return { attempt_id: 'attempt-a', protocol: 'question-cas-v1', review_flags: [] };
    if (path.includes('/attempts/in-progress')) return { attempt: {
      attempt_id: 'attempt-a', started_at: now, server_now: now, time_limit_minutes: 60,
      answers: [{ q_num: 1, user_answer: 'lamp' }], renderer_affinity: 'next',
    } };
    return paper(type);
  };
  Object.defineProperty(window, 'MockHook', { configurable: true, value: undefined });
  Object.defineProperty(window, 'api', { configurable: true, value: {
    get: vi.fn(read), getWith: vi.fn(read), post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string) => {
      if (path.endsWith('/write-lease')) throw Object.assign(new Error('Not found'), { status: 404 });
      return { renderer_affinity: 'next' };
    }),
    patchWith: vi.fn(async () => ({})), putWith: vi.fn(async () => ({})),
  } });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  window.history.replaceState(null, '', '/');
});

const RUNS = 'You have an unfinished attempt with 1 saved answers. Resume to keep your answers. The recording has kept running since the test started, so you may have missed part of it.';
const AGAIN = 'You have an unfinished attempt with 1 saved answers. Resume to keep your answers. The audio starts from the beginning.';

it.each([
  ['a full test', 'the exam room', 'full', ['listening'], RUNS],
  ['a practice recording', 'the exam room', 'practice', ['listening'], AGAIN],
  ['a full test', 'the current player', 'full', [], RUNS],
  ['a practice recording', 'the current player', 'practice', [], AGAIN],
])('coming back to %s in %s', async (_paper, _player, testType, examRoomSurfaces, note) => {
  type = testType;
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces };
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a');
  render(<ListeningTestSession />);
  await screen.findByRole('button', { name: 'Resume test' });
  expect(Boolean(document.querySelector('[data-exam-room-prestart]'))).toBe(examRoomSurfaces.length > 0);
  expect(screen.getByText(/unfinished attempt/).textContent).toBe(note);
});
