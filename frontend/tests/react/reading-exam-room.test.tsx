// EXAMREAD-0067 T001 (G08-T07): the exam-room branch of the Reading player.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { READING_OVERDUE_COPY } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-room';
import { localCopyKey, writeLocalCopy } from '@/lib/exam-room/local-copy.mjs';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.com' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
// next/font does not run under jsdom; the lazy room puts this class on its .av2-root (H49.5).
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

const test = (extra: Record<string, unknown> = {}) => ({
  test_id: 'test-1', title: 'Cambridge 19 Test 3', time_limit_minutes: 60, total_questions: 2,
  passages: [{ passage_order: 1, title: 'Passage one', body_markdown: 'Body one' }, { passage_order: 2, title: 'Passage two', body_markdown: 'Body two' }],
  questions: [
    { q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Who wrote it?' },
    { q_num: 2, passage_order: 2, question_type: 'short_answer', prompt: 'When?' },
  ],
  ...extra,
});
const startedAt = () => new Date(Date.now() - 60_000).toISOString();
const attempt = (extra: Record<string, unknown> = {}) => ({
  attempt_id: 'attempt-1', started_at: startedAt(), time_limit_minutes: 60, answers: [], renderer_affinity: 'next', ...extra,
});

let api: { getWith: ReturnType<typeof vi.fn>; postWith: ReturnType<typeof vi.fn>; patchWith: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> };
let confirmSpy: ReturnType<typeof vi.spyOn>;
let promptSpy: ReturnType<typeof vi.spyOn>;

function setup({ flag = true, boot }: { flag?: boolean; boot: () => unknown }) {
  Object.assign(window, { __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: flag ? ['reading'] : [] } });
  api = {
    get: vi.fn(),
    getWith: vi.fn(async (url: string) => {
      if (url.includes('/boot')) { const out = boot(); if (out instanceof Error) throw out; return out; }
      return {};
    }),
    postWith: vi.fn(async (url: string) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      return { attempt_id: 'attempt-1' };
    }),
    patchWith: vi.fn(async (url: string, body: { q_num: number }) => ({ attempt_id: 'attempt-1', q_num: body.q_num })),
  };
  Object.assign(window, { api });
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  Object.assign(window, { renderMarkdown: (text: string) => `<p>${text}</p>` });
  window.history.replaceState(null, '', '/reading/exam/session?test_id=test-1&from=full');
  localStorage.clear();
  sessionStorage.clear();
  confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
  promptSpy = vi.spyOn(window, 'prompt').mockReturnValue(null);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  delete (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__;
});

describe('flag off', () => {
  it('keeps the legacy page, including the window.confirm box', async () => {
    setup({ flag: false, boot: () => ({ test: test(), in_progress: attempt() }) });
    const { container } = render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start a new attempt' }));
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-exam-room-surface]')).toBeNull();
  });
});

describe('flag on: before starting', () => {
  it('asks inside the page before replacing a running attempt, never with window.confirm', async () => {
    setup({ boot: () => ({ test: test(), in_progress: attempt() }) });
    render(<ReadingExamSession />);
    expect(await screen.findByRole('button', { name: 'Continue' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Start a new attempt' }));
    expect(await screen.findByText('Start a new attempt?')).toBeTruthy();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(api.postWith.mock.calls.some(([url]) => String(url).endsWith('/attempts'))).toBe(false);
    fireEvent.click(screen.getAllByRole('button', { name: 'Start a new attempt' }).at(-1)!);
    await waitFor(() => expect(api.postWith.mock.calls.some(([url]) => String(url).endsWith('/attempts'))).toBe(true));
  });

  it('offers only "Start a new attempt" for an attempt past its submit deadline', async () => {
    setup({ boot: () => ({ test: test(), in_progress: attempt({ submit_deadline_passed: true }) }) });
    render(<ReadingExamSession />);
    expect(await screen.findByText(READING_OVERDUE_COPY)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Start a new attempt' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Start a new attempt' }));
    expect(screen.queryByText('Start a new attempt?')).toBeNull();
    expect(confirmSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(api.postWith.mock.calls.some(([url]) => String(url).endsWith('/attempts'))).toBe(true));
  });

  it('treats a missing submit_deadline_passed as not overdue', async () => {
    setup({ boot: () => ({ test: test(), in_progress: attempt() }) });
    render(<ReadingExamSession />);
    expect(await screen.findByRole('button', { name: 'Continue' })).toBeTruthy();
    expect(screen.queryByText(READING_OVERDUE_COPY)).toBeNull();
  });

  it('asks for the password in the page, not with window.prompt', async () => {
    let locked = true;
    setup({ boot: () => (locked ? Object.assign(new Error('locked'), { status: 403 }) : { test: test(), in_progress: null }) });
    render(<ReadingExamSession />);
    const field = await screen.findByLabelText('Test password');
    expect(field.getAttribute('aria-invalid')).toBeNull();
    expect(promptSpy).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: 'wrong' } });
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    expect(await screen.findByText('That password is not correct.')).toBeTruthy();
    // The field itself says it is wrong and why, not only the line under it.
    const wrong = screen.getByLabelText('Test password');
    expect(wrong.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(wrong.getAttribute('aria-describedby') ?? '')?.textContent).toBe('That password is not correct.');
    locked = false;
    fireEvent.change(screen.getByLabelText('Test password'), { target: { value: 'right' } });
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    expect(await screen.findByRole('button', { name: 'Start test' })).toBeTruthy();
    expect(sessionStorage.getItem('reading-pw:test-1')).toBe('right');
    expect(promptSpy).not.toHaveBeenCalled();
  });
});

describe('flag on: in progress', () => {
  async function enter(extraTest: Record<string, unknown> = {}) {
    setup({ boot: () => ({ test: test(extraTest), in_progress: attempt({ answers: [{ q_num: 1, user_answer: 'Smith' }] }) }) });
    const view = render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    await screen.findByLabelText('Reading passage');
    // The one-writing-tab lock is taken asynchronously; typing is refused until then.
    await waitFor(() => expect(screen.getByLabelText('Answer 1').closest('fieldset')?.disabled).toBe(false));
    return view;
  }

  it('draws the shared frame: no email in the top bar, passage position, restored answer', async () => {
    const { container } = await enter();
    expect(container.querySelector('[data-exam-room-surface="reading"]')).not.toBeNull();
    expect(container.textContent).toContain('Reading · Cambridge 19 Test 3');
    expect(container.textContent).toContain('Passage 1 of 2');
    expect(container.textContent).not.toContain('learner@example.com');
    expect((screen.getByLabelText('Answer 1') as HTMLInputElement).value).toBe('Smith');
  });

  it('saves a typed answer with the request the legacy page sends', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await enter();
      fireEvent.change(screen.getByLabelText('Answer 1'), { target: { value: 'Jones' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      await waitFor(() => expect(api.patchWith).toHaveBeenCalled());
      const [url, body, , options] = api.patchWith.mock.calls[0];
      expect(url).toBe('/api/reading/test/attempts/attempt-1/answers');
      expect(body).toEqual({ q_num: 1, user_answer: 'Jones' });
      expect(options).toMatchObject({ noRedirect: true });
    } finally { vi.useRealTimers(); }
  });

  it('keeps a device copy of unsaved answers when a save meets a 401', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await enter();
      api.patchWith.mockRejectedValue(Object.assign(new Error('HTTP 401'), { status: 401 }));
      fireEvent.change(screen.getByLabelText('Answer 1'), { target: { value: 'Jones' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      const key = localCopyKey({ surface: 'reading', ownerKey: 'learner-1', attemptKey: 'attempt-1' });
      await waitFor(() => expect(JSON.parse(localStorage.getItem(key) || 'null')?.answers?.['1']).toMatchObject({ value: 'Jones', baseValue: 'Smith' }));
    } finally { vi.useRealTimers(); }
  });
  it('replays an on-device copy only once the write right is granted, then PATCHes it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      writeLocalCopy(localStorage, {
        surface: 'reading', ownerKey: 'learner-1', attemptKey: 'attempt-1',
        answers: { 1: { value: 'Mine', baseValue: 'Smith' } }, expiresAt: Date.now() + 3_600_000,
      });
      await enter();
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      await waitFor(() => expect(api.patchWith).toHaveBeenCalled());
      expect(api.patchWith.mock.calls[0][1]).toEqual({ q_num: 1, user_answer: 'Mine' });
      expect((screen.getByLabelText('Answer 1') as HTMLInputElement).value).toBe('Mine');
    } finally { vi.useRealTimers(); }
  });

  it('keeps Options in the top bar: size and a saved contrast choice on a mini test, answers unchanged', async () => {
    window.history.replaceState(null, '', '/reading/exam/session?test_id=test-1');
    const view = await enter();
    fireEvent.click(screen.getByRole('button', { name: 'Options' }));
    fireEvent.change(screen.getByLabelText('Text size'), { target: { value: 'large' } });
    fireEvent.change(screen.getByLabelText('Colour theme'), { target: { value: 'dark' } });
    expect(document.body.dataset.textSize).toBe('large');
    expect(document.body.dataset.examTheme).toBe('dark');
    expect(document.querySelectorAll('.reading-room-palette[data-room-palette="dark"]')).toHaveLength(2);
    expect(localStorage.getItem('ielts-exam-theme')).toBe('dark');
    expect((screen.getByLabelText('Answer 1') as HTMLInputElement).value).toBe('Smith');
    expect(api.patchWith).not.toHaveBeenCalled();
    view.unmount();
    render(<ReadingExamSession />);
    await screen.findByRole('button', { name: 'Continue' });
    expect(document.body.dataset.examTheme).toBe('dark');
  });

  it('Options: opening takes the focus, Escape closes it alone and gives the focus back', async () => {
    await enter();
    const button = screen.getByRole('button', { name: 'Options' });
    const heard = vi.fn();
    window.addEventListener('keydown', heard);
    fireEvent.click(button);
    expect(document.activeElement).toBe(screen.getByLabelText('Text size'));
    // Above both columns, not inside the passage, which may be scrolled away.
    expect(screen.getByLabelText('Reading passage').contains(screen.getByLabelText('Text size'))).toBe(false);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByLabelText('Text size')).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(heard).not.toHaveBeenCalled();
    // Typing an answer with Options open: the first Escape closes Options and leaves the learner where they type.
    fireEvent.click(button);
    const answer = screen.getByLabelText('Answer 1');
    answer.focus();
    fireEvent.keyDown(answer, { key: 'Escape' });
    expect(screen.queryByLabelText('Text size')).toBeNull();
    expect(document.activeElement).toBe(answer);
    expect(heard).not.toHaveBeenCalled();
    fireEvent.keyDown(answer, { key: 'Escape' });
    expect(heard).toHaveBeenCalledTimes(1);
    window.removeEventListener('keydown', heard);
  });

  it('offers size but no colour theme in a full test room, which stays light', async () => {
    localStorage.setItem('ielts-exam-theme', 'dark');
    await enter({ test_type: 'full' });
    fireEvent.click(screen.getByRole('button', { name: 'Options' }));
    expect(screen.getByLabelText('Text size')).toBeTruthy();
    expect(screen.queryByLabelText('Colour theme')).toBeNull();
    expect(document.body.dataset.examTheme).toBe('default');
    expect(document.querySelectorAll('.reading-room-palette[data-room-palette="default"]')).toHaveLength(2);
    expect(localStorage.getItem('ielts-exam-theme')).toBe('dark');
  });

  it('reads the attempt without a login redirect and stays in the room on a 401', async () => {
    let calls = 0;
    setup({ boot: () => {
      calls += 1;
      return calls === 1 ? { test: test(), in_progress: attempt({ answers: [{ q_num: 1, user_answer: 'Smith' }] }) } : Object.assign(new Error('HTTP 401'), { status: 401 });
    } });
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(calls).toBeGreaterThan(1));
    const reload = api.getWith.mock.calls.filter(([url]) => String(url).includes('/boot')).at(-1)!;
    expect(reload[2]).toMatchObject({ noRedirect: true });
    expect(screen.getByLabelText('Reading passage')).toBeTruthy();
  });

  it('shows the stored result when an automatic submit committed but its reply was lost', async () => {
    setup({ boot: () => ({ test: test(), in_progress: attempt({ started_at: new Date(Date.now() - 2 * 3600_000).toISOString() }) }) });
    const boot = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation(async (url: string, ...rest: unknown[]) => (url.endsWith('/review')
      ? { attempt_id: 'attempt-1', status: 'submitted', score: 1, max_score: 2, band_estimate: 5.5, review: [{ q_num: 1, correct: true, user_answer: 'Smith' }, { q_num: 2, correct: false, user_answer: '' }] }
      : boot(url, ...rest)));
    api.postWith.mockImplementation(async (url: string) => {
      if (url.endsWith('/submit')) throw Object.assign(new Error('HTTP 422'), { status: 422 });
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      return { attempt_id: 'attempt-1' };
    });
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('Kết quả')).toBeTruthy();
    expect(api.postWith.mock.calls.filter(([url]) => String(url).endsWith('/submit'))).toHaveLength(1);
  });

  it('never says "no score" for a submitted attempt whose review is blocked or whose check fails', async () => {
    let bootCalls = 0;
    setup({ boot: () => {
      bootCalls += 1;
      return bootCalls === 1
        ? { test: test(), in_progress: attempt({ started_at: new Date(Date.now() - 2 * 3600_000).toISOString() }) }
        : { test: test(), in_progress: null };
    } });
    const boot = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation(async (url: string, ...rest: unknown[]) => {
      if (url.endsWith('/review')) throw Object.assign(new Error('HTTP 409'), { status: 409 });
      return boot(url, ...rest);
    });
    api.postWith.mockImplementation(async (url: string) => {
      if (url.endsWith('/submit')) throw Object.assign(new Error('HTTP 422'), { status: 422 });
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      return { attempt_id: 'attempt-1' };
    });
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(api.getWith.mock.calls.filter(([url]) => String(url).includes('/boot')).length).toBeGreaterThan(1));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(screen.queryByText(/no score|has no score/i)).toBeNull();
  });

  it('says the attempt has no score only when the server still lists it as in progress with the deadline passed', async () => {
    let boots = 0;
    // The first boot offers "Continue"; once the submit meets a 422 the server says the deadline has passed (FR-005).
    setup({ boot: () => { boots += 1; return { test: test(), in_progress: attempt({ started_at: new Date(Date.now() - 2 * 3600_000).toISOString(), ...(boots > 1 ? { submit_deadline_passed: true } : {}) }) }; } });
    const boot = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation(async (url: string, ...rest: unknown[]) => {
      if (url.endsWith('/review')) throw Object.assign(new Error('HTTP 409'), { status: 409 });
      return boot(url, ...rest);
    });
    api.postWith.mockImplementation(async (url: string) => {
      if (url.endsWith('/submit')) throw Object.assign(new Error('HTTP 422'), { status: 422 });
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      return { attempt_id: 'attempt-1' };
    });
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    expect(await screen.findByText(/has no score/)).toBeTruthy();
  });

  it('lets an embedded mock section reach every passage and answer there', async () => {
    window.history.replaceState(null, '', '/reading/exam/session?test_id=test-1&mock_embed=1');
    const three = test({
      total_questions: 3,
      passages: [1, 2, 3].map((n) => ({ passage_order: n, title: `Passage ${n} text`, body_markdown: `Body ${n}` })),
      questions: [1, 2, 3].map((n) => ({ q_num: n, passage_order: n, question_type: 'short_answer', prompt: `Prompt ${n}` })),
    });
    setup({ boot: () => ({ test: three, in_progress: attempt() }) });
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    await screen.findByLabelText('Reading passage');
    expect(screen.queryByLabelText('Answer 3')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Passage 3\b/ }));
    const field = await screen.findByLabelText('Answer 3');
    fireEvent.change(field, { target: { value: 'Late' } });
    expect((screen.getByLabelText('Answer 3') as HTMLInputElement).value).toBe('Late');
  });

  it('submits an attempt whose time already ran out once this tab is the writer', async () => {
    setup({ boot: () => ({ test: test(), in_progress: attempt({ started_at: new Date(Date.now() - 2 * 3600_000).toISOString() }) }) });
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(api.postWith.mock.calls.some(([url]) => String(url).endsWith('/submit'))).toBe(true));
  });
  it('keeps "Review answers" and "Back to tests" in the admin preview, with no attempt created', async () => {
    window.history.replaceState(null, '', '/reading/exam/session?test_id=test-1&admin_preview=1');
    setup({ boot: () => ({}) });
    api.get.mockResolvedValue(test());
    render(<ReadingExamSession />);
    const review = await screen.findByRole('link', { name: 'Review answers' });
    expect(review.getAttribute('href')).toBe('/reading/review?admin_test_id=test-1');
    expect(screen.getByRole('link', { name: 'Back to tests' }).getAttribute('href')).toBe('/admin/mock-exams#test-library');
    expect(api.postWith).not.toHaveBeenCalled();
  });
});

describe('EXAMREAD-0067 H49: full-test gate, new-attempt box, automatic submit retries', () => {
  async function enterWith(extraTest: Record<string, unknown>) {
    setup({ boot: () => ({ test: test(extraTest), in_progress: attempt() }) });
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    await screen.findByLabelText('Reading passage');
  }
  const optionsHasTheme = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Options' }));
    return screen.queryByLabelText('Colour theme') !== null;
  };

  it('FR-004: from=full in the URL does not make a mini test a full-test room', async () => {
    await enterWith({ test_type: 'mini' });
    expect(optionsHasTheme()).toBe(true);
  });

  it('FR-004: a payload without test_type is not a full-test room even with from=full', async () => {
    await enterWith({});
    expect(optionsHasTheme()).toBe(true);
  });

  it('FR-004: an embedded mock section or an admin preview of a full test is not the full-test room', async () => {
    // A full-test room stays light whatever was chosen before; here the saved dark choice still applies.
    localStorage.setItem('ielts-exam-theme', 'dark');
    window.history.replaceState(null, '', '/reading/exam/session?test_id=test-1&from=full&mock_embed=1');
    await enterWith({ test_type: 'full' });
    expect(document.body.dataset.examTheme).toBe('dark');
  });

  it('FR-005: the box names "Continue current attempt" and keeps the attempt when it is chosen', async () => {
    setup({ boot: () => ({ test: test(), in_progress: attempt() }) });
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start a new attempt' }));
    await screen.findByText('Start a new attempt?');
    fireEvent.click(screen.getByRole('button', { name: 'Continue current attempt' }));
    await waitFor(() => expect(screen.queryByText('Start a new attempt?')).toBeNull());
    expect(api.postWith.mock.calls.some(([url]) => String(url).endsWith('/attempts'))).toBe(false);
  });

  it('FR-005: the device copy of an attempt past its deadline is removed, another attempt\'s copy stays', async () => {
    const mine = { surface: 'reading', ownerKey: 'learner-1', attemptKey: 'attempt-1' };
    const other = { surface: 'reading', ownerKey: 'learner-1', attemptKey: 'attempt-2' };
    for (const scope of [mine, other]) {
      writeLocalCopy(localStorage, { ...scope, answers: { 1: { value: 'Mine', baseValue: '' } }, expiresAt: Date.now() + 3_600_000 });
    }
    setup({ boot: () => ({ test: test(), in_progress: attempt({ submit_deadline_passed: true }) }) });
    render(<ReadingExamSession />);
    await screen.findByText(READING_OVERDUE_COPY);
    await waitFor(() => expect(localStorage.getItem(localCopyKey(mine))).toBeNull());
    expect(localStorage.getItem(localCopyKey(other))).not.toBeNull();
  });

  describe('FR-010 automatic submit that cannot be confirmed', () => {
    // 61 minutes into a 60 minute test: the time is up, the 5 minute grace period still runs.
    const inGrace = () => attempt({ started_at: new Date(Date.now() - 61 * 60_000).toISOString() });
    const submits = () => api.postWith.mock.calls.filter(([url]) => String(url).endsWith('/submit')).length;
    async function reconnect() {
      await act(async () => { window.dispatchEvent(new Event('online')); await new Promise((resolve) => setTimeout(resolve, 30)); });
    }

    function failSubmits(review: () => unknown, delayMs = 0) {
      setup({ boot: () => ({ test: test(), in_progress: inGrace() }) });
      const boot = api.getWith.getMockImplementation()!;
      api.getWith.mockImplementation(async (url: string, ...rest: unknown[]) => {
        if (url.endsWith('/review')) { const out = review(); if (out instanceof Error) throw out; return out; }
        return boot(url, ...rest);
      });
      api.postWith.mockImplementation(async (url: string) => {
        if (url.endsWith('/submit')) {
          if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
          throw Object.assign(new Error('network'), { status: 0 });
        }
        if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
        return { attempt_id: 'attempt-1' };
      });
    }

    it('stops after 3 retries and asks the learner to retry by hand', async () => {
      failSubmits(() => Object.assign(new Error('HTTP 409'), { status: 409 }));
      render(<ReadingExamSession />);
      fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
      await waitFor(() => expect(submits()).toBe(1));
      for (let i = 0; i < 8; i += 1) await reconnect();
      expect(submits()).toBe(4);
      expect(screen.queryByText(/Results|Test results|Kết quả/)).toBeNull();
      expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy(); // unconfirmed_manual: the learner retries by hand
    });

    it('counts retries across a slow request: the "submitting" state does not reset the limit', async () => {
      failSubmits(() => Object.assign(new Error('HTTP 409'), { status: 409 }), 25);
      render(<ReadingExamSession />);
      fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
      await waitFor(() => expect(submits()).toBe(1), { timeout: 2000 });
      for (let i = 0; i < 8; i += 1) {
        await act(async () => { window.dispatchEvent(new Event('online')); await new Promise((resolve) => setTimeout(resolve, 90)); });
      }
      expect(submits()).toBe(4);
    });

    it('lost reply with the review withheld: never POSTs again while the server no longer lists the attempt as in progress', async () => {
      let listed = true;
      failSubmits(() => Object.assign(new Error('HTTP 409'), { status: 409 }));
      const withBoot = api.getWith.getMockImplementation()!;
      api.getWith.mockImplementation(async (url: string, ...rest: unknown[]) => (url.includes('/boot') && !listed
        ? { test: test(), in_progress: null }
        : withBoot(url, ...rest)));
      render(<ReadingExamSession />);
      fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
      await waitFor(() => expect(submits()).toBe(1));
      listed = false; // the first POST committed on the server; /review is withheld (409) and boot no longer lists it
      for (let i = 0; i < 4; i += 1) await reconnect();
      expect(submits()).toBe(1);
      expect(screen.queryByText(/has no score|Test results|Kết quả/)).toBeNull();
    });

    it('offline at the deadline: sends nothing, costs no try, and submits once when the network is back', async () => {
      failSubmits(() => Object.assign(new Error('HTTP 409'), { status: 409 }));
      const withBoot = api.getWith.getMockImplementation()!;
      let down = false;
      api.getWith.mockImplementation(async (url: string, ...rest: unknown[]) => {
        if (url.includes('/boot') && down) throw new Error('offline');
        return withBoot(url, ...rest);
      });
      render(<ReadingExamSession />);
      fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
      await waitFor(() => expect(submits()).toBe(1));
      down = true;
      for (let i = 0; i < 6; i += 1) await reconnect();
      expect(submits()).toBe(1);
      down = false; // back online: the queued submit goes out (the stub still fails it, so this is a try, not a result)
      await reconnect();
      expect(submits()).toBe(2);
    });

    function fail422(bootFor: (call: number) => Record<string, unknown>) {
      const scope = { surface: 'reading', ownerKey: 'learner-1', attemptKey: 'attempt-1' };
      writeLocalCopy(localStorage, { ...scope, answers: { 1: { value: 'Mine', baseValue: '' } }, expiresAt: Date.now() + 3_600_000 });
      const removed: string[] = [];
      const realRemove = Storage.prototype.removeItem;
      vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, key: string) { removed.push(key); return realRemove.call(this, key); });
      let boots = 0;
      setup({ boot: () => { boots += 1; return { test: test(), in_progress: attempt({ answers: [{ q_num: 1, user_answer: 'Mine' }], started_at: new Date(Date.now() - 2 * 3600_000).toISOString(), ...bootFor(boots) }) }; } });
      let removedBeforeSubmit = -1;
      api.postWith.mockImplementation(async (url: string) => {
        if (url.endsWith('/submit')) { removedBeforeSubmit = removed.length; throw Object.assign(new Error('HTTP 422'), { status: 422 }); }
        if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
        return { attempt_id: 'attempt-1' };
      });
      const boot = api.getWith.getMockImplementation()!;
      api.getWith.mockImplementation(async (url: string, ...rest: unknown[]) => {
        if (url.endsWith('/review')) throw Object.assign(new Error('HTTP 409'), { status: 409 });
        return boot(url, ...rest);
      });
      return { copyKey: localCopyKey(scope), removedAfterSubmit: () => removed.slice(removedBeforeSubmit), submitted: () => removedBeforeSubmit >= 0 };
    }

    it('FR-021: 422 with submit_deadline_passed true on the server says "no score" and removes this attempt\'s device copy', async () => {
      const run = fail422((call) => (call > 1 ? { submit_deadline_passed: true } : {}));
      render(<ReadingExamSession />);
      fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
      expect(await screen.findByText(/has no score/)).toBeTruthy();
      expect(run.removedAfterSubmit()).toContain(run.copyKey);
    });

    it('FR-021: 422 while the server does not say the deadline passed (false or the field missing) keeps the copy and never says "no score"', async () => {
      for (const field of [{ submit_deadline_passed: false }, {}]) {
        const run = fail422(() => field);
        const view = render(<ReadingExamSession />);
        fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
        await waitFor(() => expect(run.submitted()).toBe(true));
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
        expect(screen.queryByText(/has no score/)).toBeNull();
        expect(run.removedAfterSubmit()).not.toContain(run.copyKey);
        view.unmount();
        vi.restoreAllMocks();
        localStorage.clear();
      }
    });

    it('never POSTs again once the server lists the attempt as submitted', async () => {
      let reads = 0;
      failSubmits(() => {
        reads += 1;
        return reads < 2
          ? Object.assign(new Error('HTTP 409'), { status: 409 })
          : { attempt_id: 'attempt-1', status: 'submitted', score: 1, max_score: 2, band_estimate: 5.5, review: [{ q_num: 1, correct: true, user_answer: 'Smith' }] };
      });
      render(<ReadingExamSession />);
      fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
      await waitFor(() => expect(submits()).toBe(1));
      const before = submits();
      await reconnect();
      await reconnect();
      expect(await screen.findByText('Kết quả')).toBeTruthy();
      expect(submits()).toBe(before);
    });
  });

  it('jumps to a question cleanly when jsdom omits scrollIntoView and cancels pending rAF on supersede/unmount', async () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextId = 100;
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = ++nextId;
      callbacks.set(id, cb);
      return id;
    });
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      callbacks.delete(id);
    });

    setup({ boot: () => ({ test: test(), in_progress: attempt() }) });
    const { unmount } = render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    await screen.findByLabelText('Reading passage');

    expect((document.createElement('div') as { scrollIntoView?: unknown }).scrollIntoView).toBeUndefined();

    const beforeJumpCalls = rafSpy.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: /^Passage 2:/ }));
    expect(rafSpy).toHaveBeenCalledTimes(beforeJumpCalls + 1);
    const firstFrameId = rafSpy.mock.results.at(-1)?.value as number;
    expect(document.getElementById('q-2')).toBeTruthy();

    expect(() => {
      act(() => {
        const cb = callbacks.get(firstFrameId);
        callbacks.delete(firstFrameId);
        cb?.(0);
      });
    }).not.toThrow();

    fireEvent.click(screen.getByRole('button', { name: /^Passage 1:/ }));
    expect(rafSpy).toHaveBeenCalledTimes(beforeJumpCalls + 2);
    const secondFrameId = rafSpy.mock.results.at(-1)?.value as number;

    fireEvent.click(screen.getByRole('button', { name: /^Passage 2:/ }));
    expect(cancelSpy).toHaveBeenCalledWith(secondFrameId);
    const thirdFrameId = rafSpy.mock.results.at(-1)?.value as number;
    expect(callbacks.has(thirdFrameId)).toBe(true);

    unmount();
    expect(cancelSpy).toHaveBeenCalledWith(thirdFrameId);
    expect(callbacks.has(thirdFrameId)).toBe(false);
  });
});
