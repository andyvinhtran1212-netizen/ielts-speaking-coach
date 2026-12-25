// Item 1031 B: a Reading tab takes the write right back after the other tab submitted.
// It says how the attempt ended, from the status of GET review, and stops there.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
// The frame's tab lock is its own tested unit; here the test plays the other tab.
vi.mock('@/components/exam-room/exam-room-shell', () => ({
  ExamRoomShell: (props: any) => (
    <div>
      <button onClick={() => void props.tabGuard?.reloadFromServer().then(() => props.tabGuard.onWriteRightChange(true))}>take the right</button>
      <button onClick={() => void Promise.resolve(props.submit?.onSubmit()).catch(() => {})}>send</button>
      <output data-testid="timer">{props.timer ? 'running' : 'none'}</output>
      <output data-testid="save">{props.saveStatus.state}</output>
      <output data-testid="loses-work">{String(props.exit.losesWork())}</output>
      {props.notices}{props.layout.left}{props.layout.right}
    </div>
  ),
}));

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';

const SUBMITTED = 'This test was submitted in another tab or device.';
const NOT_OPEN = 'This test attempt is no longer open.';
const http = (status: number, detail: unknown) => Object.assign(new Error(`HTTP ${status}`), { status, detail });

let open = true;
let review: () => unknown;
let submitReply: () => unknown;
let api: { getWith: ReturnType<typeof vi.fn>; postWith: ReturnType<typeof vi.fn>; patchWith: ReturnType<typeof vi.fn> };
const reviews = () => api.getWith.mock.calls.filter(([url]) => String(url).endsWith('/review'));
const submits = () => api.postWith.mock.calls.filter(([url]) => String(url).endsWith('/submit')).length;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  Object.assign(window, { renderMarkdown: (t: string) => `<p>${t}</p>`, __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: ['reading'] } });
  localStorage.clear();
  sessionStorage.clear();
  open = true;
  review = () => ({ attempt_id: 'attempt-1', status: 'submitted', review: [] });
  submitReply = () => ({ attempt_id: 'attempt-1', score: 1, max_score: 1, per_question: [] });
  const attempt = { attempt_id: 'attempt-1', started_at: new Date(Date.now() - 3_580_000).toISOString(), time_limit_minutes: 60, answers: [{ q_num: 1, user_answer: 'kept' }], renderer_affinity: 'next' };
  api = {
    getWith: vi.fn(async (url: string) => {
      if (url.endsWith('/review')) return review();
      if (url.includes('/boot')) {
        return {
          test: { test_id: 'test-1', title: 'T', time_limit_minutes: 60, total_questions: 1, passages: [{ passage_order: 1, title: 'P', body_markdown: 'B' }], questions: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Who?' }] },
          in_progress: open ? { ...attempt, server_now: new Date().toISOString() } : null,
        };
      }
      return {};
    }),
    postWith: vi.fn(async (url: string) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (url.endsWith('/submit')) return submitReply();
      return { attempt_id: 'attempt-1' };
    }),
    patchWith: vi.fn(async (_url: string, body: { q_num: number }) => ({ attempt_id: 'attempt-1', q_num: body.q_num })),
  };
  Object.assign(window, { api });
});
afterEach(() => { cleanup(); vi.useRealTimers(); window.history.replaceState(null, '', '/'); delete (window as any).__AVER_RUNTIME_CONFIG__; });

const settle = (ms = 100) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function enter(query = 'test_id=test-1&from=full') {
  window.history.replaceState(null, '', `/reading/exam/session?${query}`);
  render(<ReadingExamSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
  await screen.findByRole('button', { name: 'take the right' });
  await settle();
}
const take = async () => { fireEvent.click(screen.getByRole('button', { name: 'take the right' })); await settle(); };
const link = (name: string) => screen.queryByRole('link', { name })?.getAttribute('href') ?? null;

describe('a tab that comes back to an attempt that is over', () => {
  it('submitted: says so, links to the results, stops the clock and sends nothing', async () => {
    await enter();
    await take();
    expect(reviews()).toHaveLength(0);
    fireEvent.change(screen.getByLabelText('Answer 1'), { target: { value: 'typed here' } });
    open = false;
    await take();
    expect(screen.getByRole('alert').textContent).toContain(SUBMITTED);
    expect(link('View results')).toBe('/reading/review?attempt_id=attempt-1&from=full');
    expect(link('Back')).toBe('/reading/test');
    expect(screen.getByTestId('timer').textContent).toBe('none');
    expect(screen.getByTestId('save').textContent).toBe('idle');
    expect(screen.getByTestId('loses-work').textContent).toBe('false');
    // What was typed stays to be read, and cannot be changed.
    const answer = screen.getByLabelText('Answer 1') as HTMLInputElement;
    expect(answer.value).toBe('typed here');
    expect(answer.readOnly || answer.disabled).toBe(true);
    const saves = api.patchWith.mock.calls.length;
    await settle(60_000);
    expect(submits()).toBe(0);
    expect(api.patchWith.mock.calls.length).toBe(saves);
    expect(reviews()).toHaveLength(1);
  });

  it('a shared link reads and opens the results with its own key', async () => {
    localStorage.setItem('reading-anon:share-token', 'anon-key');
    await enter('share=share-token');
    await take();
    open = false;
    await take();
    expect(reviews()[0][1]).toEqual({ 'X-Reading-Anon': 'anon-key' });
    const href = new URL(link('View results')!, 'https://example.test');
    expect(href.pathname).toBe('/reading/review');
    expect(href.searchParams.get('anon')).toBe('anon-key');
  });

  it.each([
    ['409 waiting for the confidence step', () => { throw http(409, { code: 'capture_required', message: 'x' }); }, SUBMITTED],
    ['409 in words: never submitted', () => { throw http(409, 'Attempt chưa được nộp.'); }, NOT_OPEN],
    ['403', () => { throw http(403, 'Kết quả đang chờ giám khảo duyệt.'); }, NOT_OPEN],
    ['404', () => { throw http(404, 'Không tìm thấy.'); }, NOT_OPEN],
    ['503', () => { throw http(503, null); }, NOT_OPEN],
    ['no connection', () => { throw new TypeError('Failed to fetch'); }, NOT_OPEN],
    ['a reply of another shape', () => ({}), NOT_OPEN],
  ])('%s: no link to the results', async (_case, reply, message) => {
    await enter();
    await take();
    open = false;
    review = reply;
    await take();
    expect(screen.getByRole('alert').textContent).toContain(message);
    expect(link('View results')).toBeNull();
    expect(link('Back')).toBe('/reading/test');
  });

  it('review never answers: the tab stops waiting', async () => {
    await enter();
    await take();
    open = false;
    review = () => new Promise(() => {});
    await take();
    await settle(31_000);
    expect(screen.getByRole('alert').textContent).toContain(NOT_OPEN);
  });

  it('this tab is submitting: its own result shows, never the notice', async () => {
    let answer: (value: unknown) => void = () => {};
    submitReply = () => new Promise((resolve) => { answer = resolve; });
    await enter();
    await take();
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await settle();
    expect(submits()).toBe(1);
    open = false;
    await take();
    expect(document.body.textContent).not.toContain(SUBMITTED);
    await act(async () => { answer({ attempt_id: 'attempt-1', score: 1, max_score: 1, per_question: [] }); });
    await settle();
    expect(document.body.textContent).not.toContain(SUBMITTED);
    expect(screen.queryByTestId('timer')).toBeNull();
  });
});
