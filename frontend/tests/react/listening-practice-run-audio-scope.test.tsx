import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ListeningPracticeRun } from '@/app/(authed-listening-practice-run)/listening/practice-run/practice-run-player';

const TEST_ID = '11111111-1111-4111-8111-111111111100';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1' } }),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(`id=${TEST_ID}`),
}));

beforeEach(() => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async (path: string) => {
        if (path === `/api/listening/tests/${TEST_ID}`) {
          return {
            id: TEST_ID,
            test_id: 'PRACTICE-1',
            test_type: 'practice',
            title: 'Numbers Practice',
            audio_url: 'https://audio.test/practice.mp3',
            audio_duration_seconds: 30,
            sections: [{
              section_num: 1,
              exercises: [{
                payload: {
                  instruction: 'Complete the notes.',
                  questions: [
                    { q_num: 1, prompt: 'The number is ____.' },
                    { q_num: 2, prompt: 'Choose one.', options: [{ letter: 'A', text: 'Blue' }] },
                  ],
                },
              }],
            }],
          };
        }
        if (path === `/api/listening/tests/${TEST_ID}/practice-windows`) {
          return { test_id: TEST_ID, windows: { 1: { start: 3, end: 8 }, 2: { start: 9, end: 14 } } };
        }
        if (path === `/api/listening/tests/${TEST_ID}/attempts/in-progress`) {
          return { attempt: { attempt_id: 'attempt-1', started_at: '2026-12-05T00:00:00Z', answers: [] } };
        }
        throw new Error(`Unexpected GET ${path}`);
      }),
      postWith: vi.fn(async (_path: string, body: { q_num: number; user_answer: string }) => ({
        q_num: body.q_num,
        correct: body.user_answer === 'nineteen',
        canonical_correct: body.user_answer === 'nineteen',
        recorded: true,
        answered_before: false,
        audio_window: body.q_num === 1 ? { start: 3, end: 8 } : { start: 9, end: 14 },
      })),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('advancing from whole-clip Q1 to Q2 restores Q2 segment bounds, rewinds audio, and keeps loop off', async () => {
  const view = render(<ListeningPracticeRun />);
  const q1Input = await screen.findByLabelText('Câu trả lời câu 1');
  const player = view.container.querySelector('audio-player') as HTMLElement & {
    reset?: () => void;
    play?: () => void;
  };
  expect(player).toBeTruthy();
  expect(player.getAttribute('segment-start')).toBe('3');
  expect(player.getAttribute('segment-end')).toBe('8');
  expect(player.hasAttribute('auto-loop')).toBe(false);

  const resetSpy = vi.fn();
  player.reset = resetSpy;
  player.play = vi.fn();

  // First miss arms auto-loop on Q1; settling Q1 allows advancing to Q2.
  fireEvent.change(q1Input, { target: { value: 'ninety' } });
  fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));
  await waitFor(() => expect(player.getAttribute('auto-loop')).toBe('true'));

  fireEvent.change(q1Input, { target: { value: 'nineteen' } });
  fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));
  const nextBtn = await screen.findByRole('button', { name: 'Câu tiếp theo →' });

  fireEvent.click(screen.getByRole('button', { name: '▶ Nghe cả bài' }));
  expect(player.hasAttribute('segment-start')).toBe(false);
  expect(player.hasAttribute('segment-end')).toBe(false);

  const resetsBeforeAdvance = resetSpy.mock.calls.length;
  fireEvent.click(nextBtn);

  await screen.findByText('Choose one.');
  expect(player.getAttribute('segment-start')).toBe('9');
  expect(player.getAttribute('segment-end')).toBe('14');
  expect(player.hasAttribute('auto-loop')).toBe(false);
  expect(screen.getByRole('button', { name: '▶ Nghe cả bài' })).toBeTruthy();
  expect(resetSpy.mock.calls.length).toBeGreaterThan(resetsBeforeAdvance);
});
