// EXAMREAD-0067 FR-015: a Reading tab that gave up the write right sends no PATCH (not on retry, not on
// the hidden-tab flush) and sends its queued answer again once the right is back.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
    test: { test_id: 'test-1', title: 'T', time_limit_minutes: 60, total_questions: 2, passages: [{ passage_order: 1, title: 'P', body_markdown: 'B' }], questions: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Who?' }, { q_num: 2, passage_order: 1, question_type: 'short_answer', prompt: 'Where?' }] },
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

describe('1122: an answer the server could not take goes up by itself', () => {
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const down = () => { api.patchWith.mockImplementation(async () => { throw Object.assign(new Error('x'), { status: 503 }); }); };
  const well = () => { api.patchWith.mockClear(); api.patchWith.mockImplementation(async (_u: string, body: { q_num: number }) => ({ attempt_id: 'attempt-1', q_num: body.q_num })); };
  async function answerWhileDown(room: boolean) {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    (window as any).__AVER_RUNTIME_CONFIG__.examRoomSurfaces = room ? ['reading'] : [];
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: room ? 'Continue' : 'Resume test' }));
    if (room) fireEvent.click(await screen.findByRole('button', { name: 'regain' }));
    down();
    fireEvent.change(await screen.findByLabelText('Answer 1'), { target: { value: 'Jones' } });
    await pass(8000);
    expect(api.patchWith).toHaveBeenCalled();
  }

  it.each([['room', true], ['old page', false]])('%s: once the server is well, without Retry', async (_name, room) => {
    await answerWhileDown(room);
    await pass(60_000);
    well();
    await pass(20_000);
    expect(api.patchWith.mock.calls.map(([, body]: any[]) => body)).toEqual([{ q_num: 1, user_answer: 'Jones' }]);
  });

  it('a tab without the right does not try, and says nothing is saved', async () => {
    await answerWhileDown(true);
    fireEvent.click(screen.getByRole('button', { name: 'lose' }));
    well();
    await pass(60_000);
    expect(api.patchWith).not.toHaveBeenCalled();
  });

  it('stops for every answer once one says the learner is signed out', async () => {
    await answerWhileDown(true);
    api.patchWith.mockImplementation(async () => { throw Object.assign(new Error('x'), { status: 401 }); });
    fireEvent.change(screen.getByLabelText('Answer 2'), { target: { value: 'York' } });
    await pass(1000);
    expect(api.patchWith.mock.calls.at(-1)![1]).toEqual({ q_num: 2, user_answer: 'York' });
    api.patchWith.mockClear();
    await pass(60_000);
    expect(api.patchWith).not.toHaveBeenCalled();
  });

  it('old page: a hidden tab sends nothing on the beat, since another tab may hold a newer answer', async () => {
    await answerWhileDown(false);
    const see = (state: string) => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state }); document.dispatchEvent(new Event('visibilitychange')); };
    try {
      await act(async () => { see('hidden'); await vi.advanceTimersByTimeAsync(5000); });
      well();
      await pass(60_000);
      expect(api.patchWith).not.toHaveBeenCalled();
      await act(async () => { see('visible'); await vi.advanceTimersByTimeAsync(100); });
      expect(api.patchWith).toHaveBeenCalledTimes(1);
    } finally { delete (document as any).visibilityState; }
  });

  it('hidden while down, seen again once well: at once', async () => {
    await answerWhileDown(true);
    const see = (state: string) => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state }); document.dispatchEvent(new Event('visibilitychange')); };
    try {
      await act(async () => { see('hidden'); await vi.advanceTimersByTimeAsync(100); });
      well();
      await act(async () => { see('visible'); await vi.advanceTimersByTimeAsync(100); });
      expect(api.patchWith).toHaveBeenCalledTimes(1);
    } finally { delete (document as any).visibilityState; }
  });
});
