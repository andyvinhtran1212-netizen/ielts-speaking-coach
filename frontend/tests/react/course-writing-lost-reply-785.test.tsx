// TESTPOLICY-0057: real UI behavioral test for COURSE-WRITING-LOST-REPLY-1 (Mục 785 · D-979).
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ userId: 'student-1', status: 'signed-in' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: auth.status, user: { id: auth.userId } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { CourseBehavior } from '@/app/(authed)/course/exercises/course-behavior';
import { CourseShell } from '@/app/(authed)/course/exercises/page-shell';

const questions = [{
  qid: 'S06-Q01',
  type: 'writing',
  prompt: 'Combine with a relative clause.',
  subtype: 'S06',
}];

const baseMastery = {
  item_id: 'it-1',
  course_action: 'continue',
  attempts: [],
};

const baseWriting = (overrides: Record<string, unknown> = {}) => ({
  item_id: 'it-1',
  attempt_no: 1,
  questions,
  submitted: false,
  in_flight: false,
  draft: null,
  submission: null,
  sentence_lab: {
    kind: 'sentence_lab_v1',
    revision_done: false,
    revision_open: true,
    max_revision_items: 6,
  },
  ...overrides,
});

const netErr = () => new TypeError('Failed to fetch');
const httpErr = (status: number, detail: unknown) => Object.assign(new Error(`HTTP ${status}`), { status, detail });

/** Intercept only course-writing poll waits (>= 1000ms) so RTL waitFor stays live. */
function capturePollTimers() {
  const realSetTimeout = globalThis.setTimeout.bind(globalThis);
  const queue: Array<() => void> = [];
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: TimerHandler, ms?: number, ...args: any[]) => {
    if (typeof ms === 'number' && ms >= 2900 && typeof fn === 'function') {
      queue.push(() => fn(...args));
      return queue.length as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(fn, ms, ...args);
  }) as typeof setTimeout);
  return {
    count: () => queue.length,
    flushNext: async () => {
      const fn = queue.shift();
      if (!fn) throw new Error('Expected a captured poll timer');
      await act(async () => {
        fn();
        await Promise.resolve();
      });
    },
  };
}

function mountCourse({
  getWriting,
  postWriting,
  postRevise,
}: {
  getWriting: () => unknown | Promise<unknown>;
  postWriting?: (body: any) => unknown | Promise<unknown>;
  postRevise?: (body: any) => unknown | Promise<unknown>;
}) {
  const getCalls: string[] = [];
  const postCalls: Array<{ path: string; body: any }> = [];
  const api = {
    get: vi.fn(async (path: string) => {
      getCalls.push(path);
      if (path.includes('/course-resume')) {
        return { session_id: null, answered: [], completed: [], item_id: 'it-1', mastery: baseMastery };
      }
      if (path.startsWith('/api/quiz/course/writing')) {
        return await getWriting();
      }
      return { bank: { id: 'c5-sl-s06', title: 'SL S06' }, questions, mastery: baseMastery };
    }),
    post: vi.fn(async (path: string, body: any) => {
      postCalls.push({ path, body });
      if (path === '/api/quiz/course/writing/draft') return { saved: 1 };
      if (path === '/api/quiz/course/writing') return postWriting ? await postWriting(body) : {};
      if (path === '/api/quiz/course/writing/revise') return postRevise ? await postRevise(body) : {};
      if (path === '/api/quiz/course/verdict') {
        return { passed: true, pct: 90, pass_pct: 80, next_action: 'passed', sections: {} };
      }
      return {};
    }),
    postWith: vi.fn(async (path: string, body: any) => {
      postCalls.push({ path, body });
      return {};
    }),
  };
  (window as unknown as { api: unknown }).api = api;
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  window.history.replaceState({}, '', '/course/exercises?bank=c5-sl-s06&item=it-1');
  const view = render(<><CourseShell /><CourseBehavior /></>);
  return { view, api, getCalls, postCalls };
}

beforeEach(() => {
  auth.userId = 'student-1';
  auth.status = 'signed-in';
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

async function armAndSubmit(text = 'She goes to school.') {
  await waitFor(() => expect(document.querySelector('textarea.cw-write')).not.toBeNull());
  const textarea = document.querySelector('textarea.cw-write') as HTMLTextAreaElement;
  fireEvent.input(textarea, { target: { value: text } });
  fireEvent.click(document.getElementById('cw-submit')!);
  await waitFor(() => expect(document.getElementById('cw-confirm')).not.toBeNull());
  fireEvent.click(document.getElementById('cw-confirm')!);
}

describe('COURSE-WRITING-LOST-REPLY-1 (Mục 785) page behavior', () => {
  it('shows checking/unsure messages, focuses #cw-recheck, auto-rechecks once on online, and reports notReceived copy', async () => {
    const polls = capturePollTimers();
    let loaded = false;
    let getMode: 'dead' | 'absent' = 'dead';
    let postGets = 0;

    const { postCalls } = mountCourse({
      getWriting: () => {
        if (!loaded) { loaded = true; return baseWriting(); }
        postGets += 1;
        if (getMode === 'dead') throw netErr();
        return baseWriting();
      },
      postWriting: () => { throw netErr(); },
    });

    await armAndSubmit();

    await waitFor(() => {
      expect(document.getElementById('cw-note')?.textContent).toContain(
        'Mất kết nối. Đang kiểm tra bài đã tới máy chủ chưa…',
      );
      expect(polls.count()).toBe(1);
    });

    await polls.flushNext();
    await waitFor(() => {
      expect(document.getElementById('cw-recheck')).not.toBeNull();
    });
    expect(document.getElementById('cw-submit')).toBeNull();
    expect(document.getElementById('cw-confirm')).toBeNull();
    expect(document.getElementById('cw-note')?.textContent).toContain(
      'Mất kết nối nên chưa rõ bài đã tới máy chủ chưa. Chữ của bạn vẫn còn ở đây.',
    );
    expect(document.activeElement?.id).toBe('cw-recheck');

    // Online triggers auto-recheck ONCE while unsure; second online does not loop.
    const beforeAuto = postGets;
    window.dispatchEvent(new Event('online'));
    await waitFor(() => {
      expect(postGets).toBe(beforeAuto + 1);
      expect(polls.count()).toBe(1);
    });
    await polls.flushNext();
    await waitFor(() => expect(postGets).toBe(beforeAuto + 2));
    await waitFor(() => expect(document.getElementById('cw-recheck')?.hasAttribute('disabled')).toBe(false));

    const afterFirstAuto = postGets;
    window.dispatchEvent(new Event('online'));
    await Promise.resolve();
    expect(postGets).toBe(afterFirstAuto);

    // Manual recheck when server confirms absent shows notReceived copy.
    getMode = 'absent';
    fireEvent.click(document.getElementById('cw-recheck')!);
    await waitFor(() => {
      expect(document.getElementById('cw-note')?.textContent).toBe(
        'Bài chưa tới máy chủ. Bấm Nộp lại nhé.',
      );
    });
    expect(document.getElementById('cw-submit')).not.toBeNull();
    expect(postCalls.filter((c) => c.path === '/api/quiz/course/writing').length).toBe(1);
  });

  it('shows gradingFailed copy when server returned 409 in_flight and then reports absent', async () => {
    let loaded = false;
    mountCourse({
      getWriting: () => {
        if (!loaded) { loaded = true; return baseWriting(); }
        return baseWriting({ in_flight: false, submitted: false });
      },
      postWriting: () => { throw httpErr(409, { in_flight: true }); },
    });

    await armAndSubmit();
    await waitFor(() => {
      expect(document.getElementById('cw-note')?.textContent).toBe(
        'Bài chưa được chấm xong. Bấm Nộp lại nhé.',
      );
    });
  });

  it('shows grading message while polling in_flight, keeps button disabled when typing, and preserves/copies/dismisses unsent text', async () => {
    const polls = capturePollTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    let loaded = false;
    let poll = 0;
    const { postCalls } = mountCourse({
      getWriting: () => {
        if (!loaded) { loaded = true; return baseWriting(); }
        poll += 1;
        if (poll === 1) return baseWriting({ in_flight: true });
        return baseWriting({
          submitted: true,
          in_flight: false,
          submission: {
            total: 1,
            clean: 1,
            items: [{ qid: 'S06-Q01', answer: 'She goes to school.', ok: true, score: 9 }],
          },
        });
      },
      postWriting: () => { throw netErr(); },
    });

    await armAndSubmit('She goes to school.');

    await waitFor(() => {
      expect(document.getElementById('cw-note')?.textContent).toBe(
        'Bài đã tới máy chủ, đang chấm…',
      );
      expect(polls.count()).toBe(1);
    });

    // Typing during grading must NOT re-enable the submit button.
    const textarea = document.querySelector('textarea.cw-write') as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: 'She goes to <school> every day.' } });
    const btn = document.getElementById('cw-confirm') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.textContent).toBe('Đang chấm…');

    await polls.flushNext();
    await waitFor(() => expect(document.getElementById('cw-unsent-wrap')).not.toBeNull());

    expect(document.getElementById('cw-stale')?.textContent).toContain(
      'Đây là bản đã chấm. Chữ bạn viết thêm sau khi bấm nộp không nằm trong bản này.',
    );
    expect(document.getElementById('cw-unsent-wrap')?.textContent).toContain('Chữ bạn viết thêm (1 câu)');
    expect(document.getElementById('cw-unsent-wrap')?.textContent).toContain('She goes to <school> every day.');
    expect(postCalls.filter((c) => c.path === '/api/quiz/course/writing').length).toBe(1);

    fireEvent.click(document.getElementById('cw-unsent-copy')!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('She goes to <school> every day.'));
    await waitFor(() => expect(document.getElementById('cw-unsent-copy')?.textContent).toBe('Đã sao chép'));

    const unsentKeysBefore = Object.keys(window.localStorage).filter((k) => k.startsWith('cwunsent:'));
    expect(unsentKeysBefore.length).toBe(1);

    fireEvent.click(document.getElementById('cw-unsent-dismiss')!);
    expect(document.getElementById('cw-unsent-wrap')).toBeNull();
    const unsentKeysAfter = Object.keys(window.localStorage).filter((k) => k.startsWith('cwunsent:'));
    expect(unsentKeysAfter.length).toBe(0);
    const doneEl = document.getElementById('cx-done')?.querySelector('.cw-done') || document.getElementById('cx-done');
    expect(document.activeElement).toBe(doneEl);
  });

  it('handles revision submit gradingFailed and unsure -> recheck recovery', async () => {
    const polls = capturePollTimers();
    const submittedState = () => baseWriting({
      submitted: true,
      submission: {
        total: 1,
        clean: 0,
        items: [{
          qid: 'S06-Q01',
          answer: 'Old',
          ok: false,
          score: 5,
          feedback: { status: 'revise', errors: [] },
        }],
      },
      sentence_lab: {
        kind: 'sentence_lab_v1',
        revision_done: false,
        revision_open: true,
        max_revision_items: 6,
      },
    });

    let revisePostCount = 0;
    let getMode: 'initial' | 'dead' | 'done' = 'initial';

    mountCourse({
      getWriting: () => {
        if (getMode === 'initial') return submittedState();
        if (getMode === 'dead') throw netErr();
        return baseWriting({
          ...submittedState(),
          sentence_lab: {
            kind: 'sentence_lab_v1',
            revision_done: true,
            revision_open: true,
            max_revision_items: 6,
          },
        });
      },
      postRevise: () => {
        revisePostCount += 1;
        if (revisePostCount === 1) {
          getMode = 'initial';
          throw httpErr(409, { in_flight: true });
        }
        getMode = 'dead';
        throw netErr();
      },
    });

    await waitFor(() => expect(document.querySelector('textarea.cw-revise')).not.toBeNull());
    fireEvent.input(document.querySelector('textarea.cw-revise')!, { target: { value: 'Fixed sentence' } });
    fireEvent.click(document.getElementById('cw-revise-submit')!);

    await waitFor(() => {
      expect(document.getElementById('cw-revise-note')?.textContent).toBe(
        'Bài chưa được chấm xong. Bấm Nộp lại nhé.',
      );
    });

    fireEvent.click(document.getElementById('cw-revise-submit')!);
    await waitFor(() => expect(polls.count()).toBe(1));
    await polls.flushNext();
    await waitFor(() => expect(document.getElementById('cw-recheck')).not.toBeNull());
    expect(document.activeElement?.id).toBe('cw-recheck');

    getMode = 'done';
    fireEvent.click(document.getElementById('cw-recheck')!);
    await waitFor(() => expect(document.getElementById('cw-revise-bar')).toBeNull());
    expect(revisePostCount).toBe(2);
  });

  it('reloads and alerts when revision submit encounters stale attempt with only #cw-revise-bar on screen', async () => {
    let phase: 'attempt1' | 'attempt2' = 'attempt1';
    const attempt1Submitted = () => baseWriting({
      attempt_no: 1,
      submitted: true,
      submission: {
        total: 1,
        clean: 0,
        items: [{
          qid: 'S06-Q01',
          answer: 'Old',
          ok: false,
          score: 5,
          feedback: { status: 'revise', errors: [] },
        }],
      },
      sentence_lab: {
        kind: 'sentence_lab_v1',
        revision_done: false,
        revision_open: true,
        max_revision_items: 6,
      },
    });
    const attempt2Fresh = () => baseWriting({
      attempt_no: 2,
      submitted: false,
      submission: null,
      sentence_lab: {
        kind: 'sentence_lab_v1',
        revision_done: false,
        revision_open: true,
        max_revision_items: 6,
      },
    });

    mountCourse({
      getWriting: () => (phase === 'attempt1' ? attempt1Submitted() : attempt2Fresh()),
      postRevise: () => {
        phase = 'attempt2';
        throw netErr();
      },
    });

    await waitFor(() => expect(document.getElementById('cw-revise-bar')).not.toBeNull());
    expect(document.getElementById('cw-bar')).toBeNull();
    fireEvent.input(document.querySelector('textarea.cw-revise')!, { target: { value: 'Old attempt edit' } });
    fireEvent.click(document.getElementById('cw-revise-submit')!);

    await waitFor(() => {
      expect(document.getElementById('cw-stale')?.textContent).toContain(
        'Bài này đã chuyển sang lượt làm mới ở nơi khác.',
      );
    });
    expect(document.querySelector('textarea.cw-write')).not.toBeNull();
    expect(document.getElementById('cw-bar')).not.toBeNull();
    expect(document.activeElement?.id).toBe('cw-stale');
  });

  it('keeps late revision typing across grading and moves focus to .cw-done on "Đã xem" (Mục 795)', async () => {
    let done = false;
    let resolveRevise: ((value: unknown) => void) | undefined;
    const submittedState = (revised: boolean) => baseWriting({
      submitted: true,
      submission: {
        total: 1,
        clean: revised ? 1 : 0,
        items: [{
          qid: 'S06-Q01',
          answer: 'Old',
          ok: revised,
          score: revised ? 9 : 5,
          feedback: { status: revised ? 'ok' : 'revise', errors: [] },
          ...(revised ? { revision: { answer: 'First revision' } } : {}),
        }],
      },
      sentence_lab: {
        kind: 'sentence_lab_v1',
        revision_done: revised,
        revision_open: true,
        max_revision_items: 6,
      },
    });

    mountCourse({
      getWriting: () => submittedState(done),
      postRevise: () => new Promise((resolve) => { resolveRevise = resolve; }),
    });

    await waitFor(() => expect(document.querySelector('textarea.cw-revise')).not.toBeNull());
    const textarea = document.querySelector('textarea.cw-revise') as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: 'First revision' } });
    fireEvent.click(document.getElementById('cw-revise-submit')!);
    await waitFor(() => expect(typeof resolveRevise).toBe('function'));

    // Student types more while the revision is being graded.
    fireEvent.input(textarea, { target: { value: 'First revision with extra polish' } });

    await act(async () => {
      done = true;
      resolveRevise!({
        total: 1,
        clean: 1,
        items: [{
          qid: 'S06-Q01',
          answer: 'Old',
          ok: true,
          score: 9,
          feedback: { status: 'ok', errors: [] },
          revision: { answer: 'First revision' },
        }],
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(document.getElementById('cw-unsent-wrap')).not.toBeNull());
    expect(document.getElementById('cw-unsent-wrap')?.textContent).toContain('First revision with extra polish');
    expect(document.getElementById('cw-unsent-wrap')?.textContent).toContain('(viết lại)');

    const dismissBtn = document.getElementById('cw-unsent-dismiss') as HTMLButtonElement;
    dismissBtn.focus();
    fireEvent.click(dismissBtn);

    expect(document.getElementById('cw-unsent-wrap')).toBeNull();
    const resultLine = document.getElementById('cx-done')?.querySelector('.cw-done');
    expect(resultLine).not.toBeNull();
    expect(document.activeElement).toBe(resultLine);
    expect(resultLine?.getAttribute('tabindex')).toBe('-1');
  });

  it('814: switches to close-only on 404 expired, preserves/copies revision before & after closing', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    let open = true;
    let done = false;
    const posted: any[] = [];
    const currentState = () => baseWriting({
      submitted: true,
      questions: [{ ...questions[0], explain: done ? '**Đáp án tham khảo:** Sample answer.' : undefined }],
      submission: {
        total: 1,
        clean: 0,
        items: [{
          qid: 'S06-Q01',
          answer: 'Old',
          ok: false,
          score: 5,
          feedback: { status: 'revise', errors: [] },
          ...(done ? { explain: '**Đáp án tham khảo:** Sample answer.', revision: null } : {}),
        }],
      },
      sentence_lab: {
        kind: 'sentence_lab_v1',
        revision_done: done,
        revision_open: open,
        max_revision_items: 6,
      },
    });

    mountCourse({
      getWriting: () => currentState(),
      postRevise: (body) => {
        posted.push(body);
        if (posted.length === 1) {
          open = false;
          throw httpErr(404, 'Bài giao đã đóng — không viết lại được nữa. Bấm Chốt để xem đáp án.');
        }
        done = true;
        return {
          total: 1,
          clean: 0,
          items: [{
            qid: 'S06-Q01',
            answer: 'Old',
            ok: false,
            score: 5,
            feedback: { status: 'revise', errors: [] },
            explain: '**Đáp án tham khảo:** Sample answer.',
            revision: null,
          }],
        };
      },
    });

    await waitFor(() => expect(document.querySelector('textarea.cw-revise')).not.toBeNull());
    fireEvent.input(document.querySelector('textarea.cw-revise')!, { target: { value: 'Expired rewrite text' } });
    fireEvent.click(document.getElementById('cw-revise-submit')!);

    await waitFor(() => {
      expect(document.getElementById('cw-revise-submit')?.textContent).toBe('Chốt và xem đáp án');
    });
    expect(document.querySelector('textarea.cw-revise')).toBeNull();
    expect(document.getElementById('cw-unsent-wrap')?.textContent).toContain('Expired rewrite text');
    expect(document.getElementById('cw-revise-note')?.textContent).toContain('hết hạn nộp');

    fireEvent.click(document.getElementById('cw-unsent-copy')!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('Expired rewrite text'));

    fireEvent.click(document.getElementById('cw-revise-submit')!);
    await waitFor(() => expect(document.getElementById('cw-revise-bar')).toBeNull());
    expect(posted[1].answers).toEqual({});
    expect(document.getElementById('cx-done')?.textContent).toContain('Sample answer.');
    expect(document.getElementById('cw-unsent-wrap')?.textContent).toContain('Expired rewrite text');
  });

  it('814: switches to close-only on 409 changed with exact copy even when refreshState stays open', async () => {
    let done = false;
    const posted: any[] = [];
    const currentState = () => baseWriting({
      submitted: true,
      questions: [{ ...questions[0], explain: done ? '**Đáp án tham khảo:** Updated sample.' : undefined }],
      submission: {
        total: 1,
        clean: 0,
        items: [{
          qid: 'S06-Q01',
          answer: 'Old',
          ok: false,
          score: 5,
          feedback: { status: 'revise', errors: [] },
          ...(done ? { explain: '**Đáp án tham khảo:** Updated sample.', revision: null } : {}),
        }],
      },
      sentence_lab: {
        kind: 'sentence_lab_v1',
        revision_done: done,
        revision_open: true,
        max_revision_items: 6,
      },
    });

    mountCourse({
      getWriting: () => currentState(),
      postRevise: (body) => {
        posted.push(body);
        if (posted.length === 1) {
          throw httpErr(409, {
            message: 'Đề của bài này đã thay đổi — không chấm lại được. Bấm Chốt để xem đáp án.',
            changed: ['S06-Q01'],
          });
        }
        done = true;
        return {
          total: 1,
          clean: 0,
          items: [{
            qid: 'S06-Q01',
            answer: 'Old',
            ok: false,
            score: 5,
            feedback: { status: 'revise', errors: [] },
            explain: '**Đáp án tham khảo:** Updated sample.',
            revision: null,
          }],
        };
      },
    });

    await waitFor(() => expect(document.querySelector('textarea.cw-revise')).not.toBeNull());
    fireEvent.input(document.querySelector('textarea.cw-revise')!, { target: { value: 'Changed prompt rewrite' } });
    fireEvent.click(document.getElementById('cw-revise-submit')!);

    await waitFor(() => {
      expect(document.getElementById('cw-revise-note')?.textContent).toBe(
        'Đề của bài này đã thay đổi nên không viết lại được nữa. Bấm chốt để xem đáp án tham khảo.',
      );
    });
    expect(document.getElementById('cw-revise-note')?.textContent).not.toContain('hết hạn nộp');
    expect(document.getElementById('cw-revise-submit')?.textContent).toBe('Chốt và xem đáp án');
    expect(document.querySelector('textarea.cw-revise')).toBeNull();
    expect(document.getElementById('cw-unsent-wrap')?.textContent).toContain('Changed prompt rewrite');

    fireEvent.click(document.getElementById('cw-revise-submit')!);
    await waitFor(() => expect(document.getElementById('cw-revise-bar')).toBeNull());
    expect(posted[1].answers).toEqual({});
    expect(document.getElementById('cx-done')?.textContent).toContain('Updated sample.');
    expect(document.getElementById('cw-unsent-wrap')?.textContent).toContain('Changed prompt rewrite');
  });

  it('814: keeps revision text in textarea and persists to localStorage when refreshState fails after 404', async () => {
    let loaded = false;
    mountCourse({
      getWriting: () => {
        if (!loaded) {
          loaded = true;
          return baseWriting({
            submitted: true,
            submission: {
              total: 1,
              clean: 0,
              items: [{
                qid: 'S06-Q01',
                answer: 'Old',
                ok: false,
                score: 5,
                feedback: { status: 'revise', errors: [] },
              }],
            },
          });
        }
        throw netErr();
      },
      postRevise: () => {
        throw httpErr(404, 'Bài giao đã đóng — không viết lại được nữa. Bấm Chốt để xem đáp án.');
      },
    });

    await waitFor(() => expect(document.querySelector('textarea.cw-revise')).not.toBeNull());
    const textarea = document.querySelector('textarea.cw-revise') as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: 'Retryable rewrite' } });
    fireEvent.click(document.getElementById('cw-revise-submit')!);

    await waitFor(() => {
      const btn = document.getElementById('cw-revise-submit') as HTMLButtonElement | null;
      expect(btn?.disabled).toBe(false);
    });
    expect((document.querySelector('textarea.cw-revise') as HTMLTextAreaElement).value).toBe('Retryable rewrite');
    expect(document.getElementById('cw-revise-submit')?.textContent).toBe('Gửi bài viết lại');
    expect(Object.keys(window.localStorage).some((k) => k.startsWith('cwunsent:'))).toBe(true);
  });
});
