// EXAMREAD-0067 FR-015 / EXAMROOM-0066 FR-017 (H101): with the `reading` flag on, a shared attempt reads /boot twice —
// the page's own boot and ONE re-read by the tab guard before the tab may write (by design, CR #2558) — and a
// sign-in or sign-out in another tab adds none.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';

const auth = vi.hoisted(() => ({ user: null as null | { id: string } }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => (auth.user ? { status: 'signed-in', user: auth.user } : { status: 'signed-out', user: null }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

let api: any;
const bootCalls = () => api.getWith.mock.calls.filter((call: unknown[]) => String(call[0]).endsWith('/boot')).length;

beforeEach(() => {
  auth.user = null;
  Object.assign(window, { renderMarkdown: (t: string) => `<p>${t}</p>`, __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: ['reading'] } });
  window.history.replaceState(null, '', '/reading/exam/session?share=share-token&from=mini');
  localStorage.clear();
  sessionStorage.clear();
  const boot = {
    test: { test_id: 'test-1', title: 'T', time_limit_minutes: 60, total_questions: 1, passages: [{ passage_order: 1, title: 'P', body_markdown: 'B' }], questions: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Who?' }] },
    in_progress: { attempt_id: 'attempt-1', anon_id: 'anon-capability', started_at: new Date().toISOString(), time_limit_minutes: 60, answers: [{ q_num: 1, user_answer: 'server answer' }], renderer_affinity: 'next' },
  };
  api = {
    getWith: vi.fn(async () => boot),
    postWith: vi.fn(async () => ({ renderer_affinity: 'next' })),
    patchWith: vi.fn(async (_u: string, body: { q_num: number }) => ({ attempt_id: 'attempt-1', q_num: body.q_num })),
  };
  Object.assign(window, { api });
});
afterEach(() => { cleanup(); delete (window as any).__AVER_RUNTIME_CONFIG__; });

it('reads /boot once for the page and once for the tab guard, and a user change adds no boot', async () => {
  const view = render(<ReadingExamSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
  const input = await screen.findByLabelText('Answer 1');
  // The tab may write only after the guard's re-read has returned.
  await waitFor(() => expect((input as HTMLInputElement).readOnly || (input as HTMLInputElement).disabled).toBe(false));
  expect(bootCalls()).toBe(2);

  fireEvent.change(input, { target: { value: 'pending guest answer' } });
  auth.user = { id: 'cross-tab-user' };
  await act(async () => { view.rerender(<ReadingExamSession />); });
  auth.user = null;
  await act(async () => { view.rerender(<ReadingExamSession />); });
  expect((screen.getByLabelText('Answer 1') as HTMLInputElement).value).toBe('pending guest answer');
  expect(bootCalls()).toBe(2);
});

it('does not accept an answer while the guard is still reading the server', async () => {
  let release: () => void = () => {};
  const first = api.getWith.getMockImplementation();
  let calls = 0;
  api.getWith.mockImplementation(async (...args: unknown[]) => {
    if (String(args[0]).endsWith('/boot')) calls += 1;
    if (String(args[0]).endsWith('/boot') && calls === 2) await new Promise<void>((resolve) => { release = resolve; });
    return first(...args);
  });
  render(<ReadingExamSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
  await waitFor(() => expect(calls).toBe(2));
  const input = await screen.findByLabelText('Answer 1');
  fireEvent.change(input, { target: { value: 'too early' } });
  expect(api.patchWith).not.toHaveBeenCalled();
  expect((input as HTMLInputElement).value).not.toBe('too early');
  await act(async () => { release(); });
});
