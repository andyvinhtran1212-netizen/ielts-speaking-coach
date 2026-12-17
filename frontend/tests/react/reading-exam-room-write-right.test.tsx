// EXAMREAD-0067 FR-015: a Reading tab that gave up the write right sends no PATCH (not on retry, not on
// the hidden-tab flush) and sends its queued answer again once the right is back.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
// next/font does not run under jsdom; the lazy room puts this class on its .av2-root (H49.5).
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
// The frame's tab lock is its own tested unit; here the test plays the other tab.
vi.mock('@/components/exam-room/exam-room-shell', () => ({
  ExamRoomShell: (props: any) => (
    <div>
      <button onClick={() => props.tabGuard?.onWriteRightChange(false)}>lose</button>
      <button onClick={() => props.tabGuard?.onWriteRightChange(true)}>regain</button>
      {props.layout.left}{props.layout.right}
    </div>
  ),
}));

let api: any;
beforeEach(() => {
  Object.assign(window, { renderMarkdown: (t: string) => `<p>${t}</p>`, __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: ['reading'] } });
  window.history.replaceState(null, '', '/reading/exam/session?test_id=test-1');
  localStorage.clear();
  sessionStorage.clear();
  const boot = {
    test: { test_id: 'test-1', title: 'T', time_limit_minutes: 60, total_questions: 1, passages: [{ passage_order: 1, title: 'P', body_markdown: 'B' }], questions: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Who?' }] },
    in_progress: { attempt_id: 'attempt-1', started_at: new Date().toISOString(), time_limit_minutes: 60, answers: [], renderer_affinity: 'next' },
  };
  api = {
    getWith: vi.fn(async () => boot),
    postWith: vi.fn(async (url: string) => (url.endsWith('/renderer-affinity') ? { renderer_affinity: 'next' } : { attempt_id: 'attempt-1' })),
    patchWith: vi.fn(async (_u: string, body: { q_num: number }) => ({ attempt_id: 'attempt-1', q_num: body.q_num })),
  };
  Object.assign(window, { api });
});
afterEach(() => { cleanup(); vi.useRealTimers(); delete (window as any).__AVER_RUNTIME_CONFIG__; });

it('does not PATCH after the right is lost, then sends the queued answer once it is back', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  render(<ReadingExamSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
  fireEvent.click(await screen.findByRole('button', { name: 'regain' }));
  fireEvent.change(screen.getByLabelText('Answer 1'), { target: { value: 'Jones' } });
  fireEvent.click(screen.getByRole('button', { name: 'lose' }));
  await act(async () => { await vi.advanceTimersByTimeAsync(700); });
  // The hidden-tab flush and the retry on "online" take the same road.
  await act(async () => { window.dispatchEvent(new Event('pagehide')); window.dispatchEvent(new Event('online')); await vi.advanceTimersByTimeAsync(700); });
  expect(api.patchWith).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'regain' }));
  await waitFor(() => expect(api.patchWith).toHaveBeenCalled());
  expect(api.patchWith.mock.calls[0][1]).toEqual({ q_num: 1, user_answer: 'Jones' });
});
