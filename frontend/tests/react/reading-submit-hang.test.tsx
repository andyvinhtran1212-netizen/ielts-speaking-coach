// Mục 978: a request the network swallows (no reply, no error) must not leave the Reading
// submit waiting forever. Every wait on the way out has a deadline.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.com' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

const FAILED = 'Không thể nộp bài. Kiểm tra kết nối và thử lại.';
const DONE = 'READING · HOÀN THÀNH';
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
const stored = { attempt_id: 'attempt-1', status: 'submitted', score: 1, max_score: 1, review: [{ q_num: 1, user_answer: 'tree', correct_answer: 'tree', is_correct: true }] };
const result = { attempt_id: 'attempt-1', score: 1, max_score: 1, per_question: stored.review };
const paper = {
  test_id: 'test-1', title: 'Synthetic paper', time_limit_minutes: 20, total_questions: 1,
  passages: [{ passage_order: 1, title: 'Passage 1', body_markdown: 'Passage text' }],
  questions: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Question 1' }],
};

type Options = { signal?: AbortSignal; noRedirect?: boolean };
/** Never answers; only a cancelled request ends, as `fetch` does. */
const hang = (options?: Options) => new Promise<never>((_resolve, reject) => {
  options?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
});
const after = <T,>(ms: number, value: T) => new Promise<T>((resolve) => { setTimeout(() => resolve(value), ms); });

let onSubmit: (options?: Options) => Promise<unknown>;
let onReview: (options?: Options) => Promise<unknown>;
/** Reads of the paper after the learner is in the test. */
let onReread: ((options?: Options) => Promise<unknown>) | null;
let submitOptions: Array<Options | undefined>;
let reviews: number;
let startedAt: string;
let showSealedAndReturn: ReturnType<typeof vi.fn>;
const boot = () => ({ test: paper, in_progress: { attempt_id: 'attempt-1', started_at: startedAt, time_limit_minutes: 20, answers: [], renderer_affinity: 'next' } });

beforeAll(async () => {
  // The exam room is loaded on demand. Load it here, or a busy machine spends the first test's waits on it.
  await Promise.all([
    import('@/app/(authed-reading-player)/reading/exam/session/reading-exam-room'),
    import('@/components/exam-room/legacy-room-root'),
  ]);
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
}, 60_000);
vi.setConfig({ testTimeout: 20_000 });

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear(); sessionStorage.clear();
  submitOptions = []; reviews = 0; onReread = null; startedAt = new Date(Date.now() - 60_000).toISOString();
  onSubmit = hang; onReview = async () => { throw httpError(409); };
  showSealedAndReturn = vi.fn();
  Object.assign(window, {
    renderMarkdown: (text: string) => `<p>${text}</p>`,
    MockHook: { attach: vi.fn(async () => {}), sectionElapsedSeconds: vi.fn(() => 0), isSealedResponse: (reply: any) => reply?.sealed === true, showSealedAndReturn },
    api: {
      get: vi.fn(),
      getWith: vi.fn(async (url: string, _headers?: unknown, options?: Options) => {
        if (url.endsWith('/review')) { reviews += 1; return onReview(options); }
        if (url.includes('/review-flags')) return {};
        return onReread ? onReread(options) : boot();
      }),
      postWith: vi.fn(async (url: string, _body: unknown, _headers?: unknown, options?: Options) => {
        if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
        if (url.endsWith('/submit')) { submitOptions.push(options); return onSubmit(options); }
        return {};
      }),
      patchWith: vi.fn(async (_url: string, body: { q_num: number }) => ({ attempt_id: 'attempt-1', q_num: body.q_num })),
    },
  });
});

afterEach(() => {
  cleanup(); vi.useRealTimers(); vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  delete (window as any).__AVER_RUNTIME_CONFIG__; delete (window as any).MockHook;
});

/** One second at a time: effects (and the timers they start) only run between two `act` calls. */
async function wait(seconds: number) {
  for (let i = 0; i < seconds; i += 1) await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
}

async function open({ room = false, query = '', timeUp = false } = {}) {
  Object.assign(window, { __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: room ? ['reading'] : [] } });
  window.history.replaceState(null, '', `/reading/exam/session?test_id=test-1&from=mini${query}`);
  render(<ReadingExamSession />);
  fireEvent.click(await screen.findByRole('button', { name: room ? 'Continue' : 'Resume test' }, { timeout: 4_000 }));
  if (room && !timeUp) await waitFor(() => expect(screen.getByLabelText('Answer 1').closest('fieldset')?.disabled).toBe(false), { timeout: 4_000 });
}

async function submit(room = false) {
  const trigger = async () => (await screen.findAllByRole('button', { name: /^Submit/i }))[0] as HTMLButtonElement;
  // The room keeps Submit locked while it checks for another tab: a click then does nothing.
  await waitFor(async () => expect((await trigger()).disabled).toBe(false), { timeout: 4_000 });
  fireEvent.click(await trigger());
  const dialog = await screen.findByRole(room ? 'alertdialog' : 'dialog', {}, { timeout: 4_000 });
  fireEvent.click(within(dialog).getByRole('button', { name: /^Submit/i }));
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
}

describe('Reading submit that gets no reply (normal page)', () => {
  it('the server has it: the result after the deadline, one submit, the hung request cancelled', async () => {
    onReview = async () => stored;
    await open();
    await submit();
    await wait(29);
    expect(screen.queryByText(DONE)).toBeNull();
    expect(submitOptions[0]?.signal?.aborted).toBe(false);
    await wait(2);
    expect(screen.getByText(DONE)).toBeTruthy();
    expect(submitOptions).toHaveLength(1);
    expect(submitOptions[0]?.signal?.aborted).toBe(true);
  });

  it('the server does not have it: the message and "Thử lại"', async () => {
    await open();
    await submit();
    await wait(31);
    expect(screen.getByText(FAILED)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect([submitOptions.length, reviews]).toEqual([1, 1]);
  });

  it('a reply after 20 seconds is still the result, with nothing sent twice', async () => {
    onSubmit = () => after(20_000, result);
    await open();
    await submit();
    await wait(21);
    expect(screen.getByText(DONE)).toBeTruthy();
    await wait(30);
    expect([submitOptions.length, reviews]).toEqual([1, 0]);
  });

  it('a longer deadline in the transport (300 s, 60 s for a read) does not win over this one', async () => {
    const lateFailure = (ms: number) => () => after(ms, null).then(() => { throw httpError(408); });
    onSubmit = lateFailure(300_000); onReview = lateFailure(60_000);
    await open();
    await submit();
    await wait(46);
    expect(screen.getByText(FAILED)).toBeTruthy();
  });

  it('refused after the time ran out, and the attempt read hangs: the message after 15 seconds, never "no score"', async () => {
    onSubmit = async () => { vi.setSystemTime(Date.now() + 40 * 60_000); throw httpError(422); };
    await open();
    let read: Options | undefined;
    onReread = (options) => { read = options; return hang(options); };
    await submit();
    await wait(14);
    expect(screen.queryByText(FAILED)).toBeNull();
    await wait(2);
    expect(screen.getByText(FAILED)).toBeTruthy();
    expect(read?.signal?.aborted).toBe(true);
    expect(screen.queryByText(/không có điểm/)).toBeNull();
  });

  it('a sealed mock whose reply is slow still ends on the receipt', async () => {
    onSubmit = () => after(20_000, { received: true, sealed: true });
    await open({ query: '&sitting_id=sit-1' });
    await submit();
    await wait(21);
    expect(showSealedAndReturn.mock.calls).toEqual([['reading']]);
    expect(submitOptions).toHaveLength(1);
  });

  it('a sealed mock whose reply never comes: the message, and nothing says it was submitted', async () => {
    onReview = async () => { throw httpError(403); };
    await open({ query: '&sitting_id=sit-1' });
    await submit();
    await wait(31);
    expect(screen.getByText(FAILED)).toBeTruthy();
    expect(showSealedAndReturn).not.toHaveBeenCalled();
  });
});

describe('Reading submit that gets no reply (exam room)', () => {
  it('manual submit, the server has it: the result, one submit', async () => {
    onReview = async () => stored;
    await open({ room: true });
    await submit(true);
    await wait(31);
    expect(screen.getByText('Kết quả')).toBeTruthy();
    expect(submitOptions).toHaveLength(1);
    expect(submitOptions[0]?.signal?.aborted).toBe(true);
  });

  it('manual submit, the server does not have it: the box can be used again', async () => {
    await open({ room: true });
    await submit(true);
    await wait(31);
    const dialog = screen.getByRole('alertdialog');
    const button = within(dialog).getByRole('button', { name: /Submit|Try again/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    onSubmit = async () => result;
    fireEvent.click(button);
    await wait(1);
    expect(screen.getByText('Kết quả')).toBeTruthy();
    expect(submitOptions).toHaveLength(2);
  });

  it('automatic submit when the time runs out: the stored result, one submit', async () => {
    startedAt = new Date(Date.now() - 21 * 60_000).toISOString();
    onReview = async () => stored;
    await open({ room: true, timeUp: true });
    await waitFor(() => expect(submitOptions).toHaveLength(1));
    await wait(31);
    expect(screen.getByText('Kết quả')).toBeTruthy();
    expect(submitOptions).toHaveLength(1);
  });

  it('automatic submit the server does not have, and the attempt read hangs: nothing is sent blind, then it is sent again', async () => {
    startedAt = new Date(Date.now() - 20 * 60_000 - 5_000).toISOString();
    await open({ room: true, timeUp: true });
    await waitFor(() => expect(submitOptions).toHaveLength(1));
    let reads = 0;
    onReread = (options) => { reads += 1; return hang(options); };
    await wait(31 + 6);
    expect(reads).toBe(1);
    await wait(14);
    expect(submitOptions).toHaveLength(1);
    // The network is back: the next check answers, so the submit is sent again.
    onReread = async () => boot();
    onSubmit = async () => result;
    await wait(12);
    expect(submitOptions).toHaveLength(2);
    expect(screen.getByText('Kết quả')).toBeTruthy();
  });
});
