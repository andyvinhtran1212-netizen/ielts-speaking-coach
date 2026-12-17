// EXAMREAD-0067 H64: the four faults the staging QA (H53b) found, plus the screens it could not reach.
//   FR-005  "Continue current attempt" is the main button of the "Start a new attempt" box
//   FR-005  a new attempt that cannot start says so inside the box and leaves the running attempt alone
//   FR-015  a tab that is not the writer has read-only fields and sends no autosave
//   H81     offline for the start and for the read-back: the box stays open; English review-mark messages in the room
//   FR-010  time up while offline: not confirmed, never "no score", one submit once the network is back
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { READING_OVERDUE_COPY, READING_START_FAILED_COPY, READING_START_UNREACHABLE_COPY } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-room';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.com' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
// next/font does not run under jsdom; the lazy room puts this class on its .av2-root.
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

const test = () => ({
  test_id: 'test-1', title: 'Cambridge 19 Test 3', time_limit_minutes: 60, total_questions: 2,
  passages: [{ passage_order: 1, title: 'Passage one', body_markdown: 'Body one' }],
  questions: [
    { q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Who wrote it?' },
    { q_num: 2, passage_order: 1, question_type: 'true_false_not_given', prompt: 'It is true.' },
  ],
});
const attempt = (extra: Record<string, unknown> = {}) => ({
  attempt_id: 'attempt-1', started_at: new Date(Date.now() - 60_000).toISOString(), time_limit_minutes: 60, answers: [], renderer_affinity: 'next', ...extra,
});

let api: { getWith: ReturnType<typeof vi.fn>; postWith: ReturnType<typeof vi.fn>; patchWith: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> };
function setup(boot: () => unknown) {
  Object.assign(window, { __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: ['reading'] } });
  api = {
    get: vi.fn(),
    getWith: vi.fn(async (url: string) => (url.includes('/boot') ? boot() : {})),
    postWith: vi.fn(async (url: string) => (url.endsWith('/renderer-affinity') ? { renderer_affinity: 'next' } : { attempt_id: 'attempt-1' })),
    patchWith: vi.fn(async (_url: string, body: { q_num: number }) => ({ attempt_id: 'attempt-1', q_num: body.q_num })),
  };
  Object.assign(window, { api });
}
const isAttemptsPost = ([url]: unknown[]) => String(url).endsWith('/attempts');

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  Object.assign(window, { renderMarkdown: (text: string) => `<p>${text}</p>` });
  window.history.replaceState(null, '', '/reading/exam/session?test_id=test-1');
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  delete (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__;
});

describe('FR-005: the way back is the main button of the box', () => {
  it('"Continue current attempt" is primary and "Start a new attempt" is secondary, with focus on the way back', async () => {
    setup(() => ({ test: test(), in_progress: attempt() }));
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start a new attempt' }));
    const keep = await screen.findByRole('button', { name: 'Continue current attempt' });
    const start = screen.getAllByRole('button', { name: 'Start a new attempt' }).at(-1)!;
    expect(keep.className).toMatch(/primary/);
    expect(keep.className).not.toMatch(/secondary/);
    expect(start.className).toMatch(/secondary/);
    expect(start.className).not.toMatch(/primary|danger/);
    await waitFor(() => expect(document.activeElement).toBe(keep));
  });
});

describe('FR-012: a new attempt that cannot start', () => {
  async function openBox() {
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start a new attempt' }));
    await screen.findByText('Start a new attempt?');
    return screen.getAllByRole('button', { name: 'Start a new attempt' }).at(-1)!;
  }

  it('offline: the box stays open with the message, the running attempt is untouched and can still be continued', async () => {
    setup(() => ({ test: test(), in_progress: attempt() }));
    api.postWith.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/attempts')) throw new TypeError('Failed to fetch');
      return { renderer_affinity: 'next' };
    });
    const start = await openBox();
    const bootsBefore = api.getWith.mock.calls.filter(([url]) => String(url).includes('/boot')).length;
    fireEvent.click(start);
    expect((await screen.findByRole('alert')).textContent).toBe(READING_START_FAILED_COPY);
    expect(screen.getByText('Start a new attempt?')).toBeTruthy();
    expect(api.postWith.mock.calls.filter(isAttemptsPost)).toHaveLength(1);
    // The screen was not replaced, and the server was asked once which attempt is current: still the old one.
    expect(api.getWith.mock.calls.filter(([url]) => String(url).includes('/boot'))).toHaveLength(bootsBefore + 1);
    fireEvent.click(screen.getByRole('button', { name: 'Continue current attempt' }));
    await waitFor(() => expect(screen.queryByText('Start a new attempt?')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByLabelText('Reading passage')).toBeTruthy();
  });

  it('a second try goes through once the network is back, and the box closes into the new attempt', async () => {
    let down = true;
    let boots = 0;
    setup(() => {
      boots += 1;
      return { test: test(), in_progress: attempt({ attempt_id: boots > 1 && !down ? 'attempt-2' : 'attempt-1' }) };
    });
    api.postWith.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/attempts')) {
        if (down) throw new TypeError('Failed to fetch');
        return { attempt_id: 'attempt-2' };
      }
      return { renderer_affinity: 'next' };
    });
    fireEvent.click(await openBox());
    await screen.findByRole('alert');
    down = false;
    fireEvent.click(screen.getAllByRole('button', { name: 'Start a new attempt' }).at(-1)!);
    expect(await screen.findByLabelText('Reading passage')).toBeTruthy();
    expect(screen.queryByText('Start a new attempt?')).toBeNull();
    expect(api.postWith.mock.calls.filter(isAttemptsPost)).toHaveLength(2);
  });

  it('a start whose reply was lost but which reached the server never lets Continue resume the replaced attempt', async () => {
    let serverAttempt = 'attempt-1';
    setup(() => ({ test: test(), in_progress: attempt({ attempt_id: serverAttempt }) }));
    api.postWith.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/attempts')) { serverAttempt = 'attempt-2'; throw new TypeError('Failed to fetch'); }
      return { renderer_affinity: 'next' };
    });
    fireEvent.click(await openBox());
    // The canonical attempt is attempt-2 now: the room opens on it, and nothing says the old one is still there.
    expect(await screen.findByLabelText('Reading passage')).toBeTruthy();
    expect(screen.queryByText(READING_START_FAILED_COPY)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Continue current attempt' })).toBeNull();
    expect(api.postWith.mock.calls.filter(isAttemptsPost)).toHaveLength(1);
  });

  // H81: with no connection at all the page is still the old attempt's, so the box stays open instead of the
  // "Unable to start the test" screen. Nothing is known about the server, so the wording does not claim "still there".
  it('offline for the start and for the read-back: the box stays open with a neutral message', async () => {
    let down = false;
    setup(() => { if (down) throw new TypeError('Failed to fetch'); return { test: test(), in_progress: attempt() }; });
    api.postWith.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/attempts')) { down = true; throw new TypeError('Failed to fetch'); }
      return { renderer_affinity: 'next' };
    });
    fireEvent.click(await openBox());
    expect((await screen.findByRole('alert')).textContent).toBe(READING_START_UNREACHABLE_COPY);
    expect(screen.queryByText(READING_START_FAILED_COPY)).toBeNull();
    expect(screen.queryByText(/Unable to start the test/)).toBeNull();
    expect(screen.getByText('Start a new attempt?')).toBeTruthy();
  });

  // The attempt held here is UNVERIFIED after that outcome: the start may have reached the server, which then
  // replaced the old attempt while both replies were lost. Continue must read the server before any writing.
  it('the start reached the server and both replies were lost: Continue reads the server and opens the NEW attempt, with its own answers', async () => {
    let serverAttempt = 'attempt-1';
    let down = false;
    setup(() => {
      if (down) throw new TypeError('Failed to fetch');
      return serverAttempt === 'attempt-1'
        ? { test: test(), in_progress: attempt() }
        : { test: test(), in_progress: attempt({ attempt_id: 'attempt-2', answers: [{ q_num: 1, user_answer: 'server two' }] }) };
    });
    api.postWith.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/attempts')) { serverAttempt = 'attempt-2'; down = true; throw new TypeError('Failed to fetch'); }
      return { renderer_affinity: 'next' };
    });
    fireEvent.click(await openBox());
    expect((await screen.findByRole('alert')).textContent).toBe(READING_START_UNREACHABLE_COPY);
    down = false;
    fireEvent.click(screen.getByRole('button', { name: 'Continue current attempt' }));
    await waitFor(() => expect(screen.queryByText('Start a new attempt?')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const field = await screen.findByLabelText('Answer 1') as HTMLInputElement;
    expect(field.value).toBe('server two');
    await waitFor(() => expect(field.readOnly).toBe(false)); // the tab guard settles first
    fireEvent.change(field, { target: { value: 'typed after' } });
    await waitFor(() => expect(api.patchWith.mock.calls.length).toBeGreaterThan(0), { timeout: 4000 });
    expect(api.patchWith.mock.calls.every(([url]) => String(url).includes('/attempts/attempt-2/'))).toBe(true);
  });

  it('Continue after the unverified start with the server still unreachable never enters the attempt: the resume error screen with Retry', async () => {
    let down = false;
    setup(() => { if (down) throw new TypeError('Failed to fetch'); return { test: test(), in_progress: attempt() }; });
    api.postWith.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/attempts')) { down = true; throw new TypeError('Failed to fetch'); }
      return { renderer_affinity: 'next' };
    });
    fireEvent.click(await openBox());
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Continue current attempt' }));
    await waitFor(() => expect(screen.queryByText('Start a new attempt?')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText(/Không thể tiếp tục bài thi/)).toBeTruthy();
    expect(screen.queryByLabelText('Answer 1')).toBeNull();
  });

  it('the start never reached the server (still the old attempt after the network is back): Continue reads it and resumes it', async () => {
    let down = false;
    setup(() => { if (down) throw new TypeError('Failed to fetch'); return { test: test(), in_progress: attempt({ answers: [{ q_num: 1, user_answer: 'kept' }] }) }; });
    api.postWith.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/attempts')) { down = true; throw new TypeError('Failed to fetch'); }
      return { renderer_affinity: 'next' };
    });
    fireEvent.click(await openBox());
    await screen.findByRole('alert');
    down = false;
    fireEvent.click(screen.getByRole('button', { name: 'Continue current attempt' }));
    await waitFor(() => expect(screen.queryByText('Start a new attempt?')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(((await screen.findByLabelText('Answer 1')) as HTMLInputElement).value).toBe('kept');
  });

  it('only the start fails (the read-back works): still the old attempt, so "still there" is said', async () => {
    setup(() => ({ test: test(), in_progress: attempt() }));
    api.postWith.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/attempts')) throw new TypeError('Failed to fetch');
      return { renderer_affinity: 'next' };
    });
    fireEvent.click(await openBox());
    expect((await screen.findByRole('alert')).textContent).toBe(READING_START_FAILED_COPY);
  });

  it('a server error with a status on the read-back keeps the existing error screen with Retry', async () => {
    let down = false;
    setup(() => { if (down) throw Object.assign(new Error('HTTP 503'), { status: 503 }); return { test: test(), in_progress: attempt() }; });
    api.postWith.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/attempts')) { down = true; throw new TypeError('Failed to fetch'); }
      return { renderer_affinity: 'next' };
    });
    fireEvent.click(await openBox());
    expect(await screen.findByText(/Không thể bắt đầu bài thi/)).toBeTruthy();
    expect(screen.queryByText(READING_START_FAILED_COPY)).toBeNull();
    expect(screen.queryByText(READING_START_UNREACHABLE_COPY)).toBeNull();
  });

  it('the start answered with a server error (it has a status) keeps the existing error screen', async () => {
    setup(() => ({ test: test(), in_progress: attempt() }));
    api.postWith.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/attempts')) throw Object.assign(new Error('HTTP 500'), { status: 500 });
      return { renderer_affinity: 'next' };
    });
    api.getWith.mockImplementation(async (url: string) => {
      if (url.includes('/boot')) { if (api.postWith.mock.calls.some(isAttemptsPost)) throw new TypeError('Failed to fetch'); return { test: test(), in_progress: attempt() }; }
      return {};
    });
    fireEvent.click(await openBox());
    expect(await screen.findByText(/Không thể bắt đầu bài thi/)).toBeTruthy();
  });

  it('while the request is out the box cannot be closed or sent twice', async () => {
    setup(() => ({ test: test(), in_progress: attempt() }));
    let release: (value: unknown) => void = () => {};
    api.postWith.mockImplementation((url: string) => (String(url).endsWith('/attempts')
      ? new Promise((resolve) => { release = resolve; })
      : Promise.resolve({ renderer_affinity: 'next' })));
    const start = await openBox();
    fireEvent.click(start);
    await waitFor(() => expect((screen.getByRole('button', { name: 'Continue current attempt' }) as HTMLButtonElement).disabled).toBe(true));
    fireEvent.click(screen.getAllByRole('button', { name: /Start a new attempt|Working/ }).at(-1)!);
    expect(api.postWith.mock.calls.filter(isAttemptsPost)).toHaveLength(1);
    await act(async () => { release(Object.assign(new Error('HTTP 503'), { status: 503 })); });
  });

  it('an attempt past its deadline has one button and no box, so nothing here applies', async () => {
    setup(() => ({ test: test(), in_progress: attempt({ submit_deadline_passed: true }) }));
    render(<ReadingExamSession />);
    expect(await screen.findByText(READING_OVERDUE_COPY)).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Start a new attempt' })).toHaveLength(1);
  });
});

describe('FR-017 (0066): a tab that is not the writer', () => {
  it('has read-only fields and sends no autosave, however it is typed into', async () => {
    // Another tab holds the lock: the real frame turns this tab read-only and offers "Use this tab".
    const request = vi.fn((_name: string, opts: { ifAvailable?: boolean }, cb: (lock: unknown) => unknown) => (
      opts?.ifAvailable ? Promise.resolve(cb(null)) : new Promise(() => {})));
    vi.stubGlobal('navigator', { ...navigator, onLine: true, locks: { request } });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setup(() => ({ test: test(), in_progress: attempt() }));
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('This test is open in another tab.')).toBeTruthy();
    const field = screen.getByLabelText('Answer 1') as HTMLInputElement;
    expect(field.readOnly).toBe(true);
    for (const radio of screen.getAllByRole('radio')) expect((radio as HTMLInputElement).disabled).toBe(true);
    fireEvent.change(field, { target: { value: 'Typed anyway' } });
    fireEvent.click(screen.getAllByRole('radio')[0]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
      window.dispatchEvent(new Event('pagehide'));
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(api.patchWith).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Use this tab' })).toBeTruthy();
  });

  it('the writer tab keeps editable fields', async () => {
    setup(() => ({ test: test(), in_progress: attempt() }));
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    const field = await screen.findByLabelText('Answer 1') as HTMLInputElement;
    await waitFor(() => expect(field.readOnly).toBe(false));
    for (const radio of screen.getAllByRole('radio')) expect((radio as HTMLInputElement).disabled).toBe(false);
  });
});

describe('FR-010: time up while offline', () => {
  it('says the submission is not confirmed, never "no score", and sends one submit once back online', async () => {
    const lost = new TypeError('Failed to fetch');
    let down = true;
    setup(() => ({ test: test(), in_progress: attempt({ started_at: new Date(Date.now() - 61 * 60_000).toISOString() }) }));
    api.postWith.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (String(url).endsWith('/submit')) {
        if (down) throw lost;
        return { attempt_id: 'attempt-1', status: 'submitted', score: 0, max_score: 2, band_estimate: 0, review: [] };
      }
      return { attempt_id: 'attempt-1' };
    });
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    expect(await screen.findByText(/We have not confirmed your submission yet/)).toBeTruthy();
    expect(screen.queryByText(/has no score/)).toBeNull();
    const submits = () => api.postWith.mock.calls.filter(([url]) => String(url).endsWith('/submit')).length;
    const first = submits();
    expect(first).toBeGreaterThanOrEqual(1);
    down = false;
    await act(async () => { window.dispatchEvent(new Event('online')); await new Promise((resolve) => setTimeout(resolve, 80)); });
    await waitFor(() => expect(screen.queryByText(/We have not confirmed your submission yet/)).toBeNull());
    expect(screen.queryByText(/has no score/)).toBeNull();
  });

  it('an online event that arrives while the submit is still in flight is not lost: the retry follows at once', async () => {
    const lost = new TypeError('Failed to fetch');
    let release: (() => void) | null = null;
    let calls = 0;
    setup(() => ({ test: test(), in_progress: attempt({ started_at: new Date(Date.now() - 61 * 60_000).toISOString() }) }));
    api.postWith.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (String(url).endsWith('/submit')) {
        calls += 1;
        if (calls === 1) { await new Promise<void>((resolve) => { release = resolve; }); throw lost; }
        return { attempt_id: 'attempt-1', status: 'submitted', score: 0, max_score: 2, band_estimate: 0, review: [] };
      }
      return { attempt_id: 'attempt-1' };
    });
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(release).not.toBeNull());
    // The network returns while the first POST is still waiting; then that POST fails.
    await act(async () => { window.dispatchEvent(new Event('online')); release?.(); });
    // Well before the 5 s timer: one more submit, sent because of the missed online event.
    await waitFor(() => expect(calls).toBe(2));
    await waitFor(() => expect(screen.queryByText(/We have not confirmed your submission yet/)).toBeNull());
    expect(screen.queryByText(/has no score/)).toBeNull();
  });

  // H81: an English room must not show a Vietnamese sentence. The same shared hook keeps Vietnamese elsewhere.
  it('shows the review-mark load error in English inside the room, never in Vietnamese', async () => {
    setup(() => ({ test: test(), in_progress: attempt() }));
    api.getWith.mockImplementation(async (url: string) => {
      if (url.includes('/review-flags')) throw new TypeError('Failed to fetch');
      return url.includes('/boot') ? { test: test(), in_progress: attempt() } : {};
    });
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    const status = await screen.findByText(/Could not load your review marks\. Check your connection, then press Retry\./);
    expect(status).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/[À-ỹ]/);
  });
});
