// EXAMMOCK-0071 FR-014: real embedded native Reading and Listening players
// report { type: 'mock-answers', section, questions } to MockExamRunner so the
// "Submit section" confirmation box lists actual unanswered question numbers.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { MockExamRunner } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';
import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';

const nav = vi.hoisted(() => ({ query: 'sitting=sit-1' }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(nav.query),
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const T0 = '2026-11-23T03:00:00Z';
const T1 = '2026-11-23T03:20:00Z';

const READING_PAPER = {
  test_id: 'paper-r',
  title: 'Native Mock Reading',
  time_limit_minutes: 60,
  total_questions: 3,
  passages: [{ passage_order: 1, title: 'Passage 1', body_markdown: 'Reading passage body.' }],
  questions: [
    { q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Question 1' },
    { q_num: 2, passage_order: 1, question_type: 'short_answer', prompt: 'Question 2' },
    { q_num: 3, passage_order: 1, question_type: 'short_answer', prompt: 'Question 3' },
  ],
};

const LISTENING_PAPER = {
  id: 'paper-l',
  title: 'Native Mock Listening',
  test_type: 'full',
  audio_url: 'https://fixture.test/audio.wav',
  sections: [{
    section_num: 1,
    title: 'Part 1',
    exercises: [{
      id: 'ex-1',
      exercise_type: 'dictation',
      payload: {
        questions: [
          { q_num: 1, prompt: 'First answer' },
          { q_num: 2, prompt: 'Second answer' },
          { q_num: 3, prompt: 'Third answer' },
        ],
      },
    }],
  }],
};

function mockStatePayload(section: 'reading' | 'listening') {
  return {
    sitting: {
      id: 'sit-1',
      user_id: 'learner-1',
      status: 'lrw_in_progress',
      listening_attempt_id: section === 'listening' ? 'la-1' : null,
      reading_attempt_id: section === 'reading' ? 'ra-1' : null,
      listening_submitted_at: null,
      reading_submitted_at: null,
      writing_submitted_at: null,
      writing_submission: { task1: { text: '', submitted_at: null }, task2: { text: '', submitted_at: null } },
    },
    exam: {
      listening_test_id: section === 'listening' ? 'paper-l' : null,
      reading_test_code: section === 'reading' ? 'paper-r' : null,
      reading_title: 'November Mock',
      writing_task1: null,
      writing_task2: null,
      speaking_topic_set: {},
      writing_minutes: 60,
      review_sla_days: 3,
    },
    exam_mode: 'retake',
    assigned_skills: [section, 'writing'],
    active_section: section,
    collected_section: null,
    section_time_left_seconds: 1800,
    section_duration_seconds: 3600,
    self_paced: {
      state: 'in_progress',
      started_at: T0,
      expected_end_at: '2026-11-23T04:20:00Z',
      current_section: section,
      starts_in_seconds: 0,
      gap_seconds: 0,
      open_until: null,
      total_seconds: 7200,
      sections: [
        { section, status: 'in_progress', started_at: T0, ends_at: T1 },
        { section: 'writing', status: 'not_started', started_at: null, ends_at: null },
      ],
    },
  };
}

function attemptPayload(section: 'reading' | 'listening') {
  return {
    attempt_id: section === 'reading' ? 'ra-1' : 'la-1',
    started_at: T0,
    time_limit_minutes: 60,
    renderer_affinity: 'next',
    attempt_purpose: 'mock_delivery',
    mock_sitting_id: 'sit-1',
    answers: [{ q_num: 1, user_answer: 'library' }],
  };
}

function setupApi(section: 'reading' | 'listening', options: { holdBoot?: Promise<never> } = {}) {
  const api = {
    get: vi.fn(async (path: string) => {
      if (path.includes('/api/mock-exams/sittings/sit-1')) return mockStatePayload(section);
      if (path.includes('/in-progress')) return { attempt: attemptPayload('listening') };
      if (path.includes('/api/listening/tests/paper-l')) return LISTENING_PAPER;
      if (path.includes('/review-flags')) return { attempt_id: `${section[0]}a-1`, protocol: 'question-cas-v1', review_flags: [] };
      return {};
    }),
    getWith: vi.fn(async (path: string) => {
      if (path.includes('/api/mock-exams/sittings/sit-1')) return mockStatePayload(section);
      if (path.includes('/review-flags')) return { attempt_id: `${section[0]}a-1`, protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/api/reading/test/paper-r/boot')) {
        if (options.holdBoot) return options.holdBoot;
        return { test: READING_PAPER, in_progress: attemptPayload('reading') };
      }
      return {};
    }),
    post: vi.fn(async (path: string) => {
      if (path.includes('/renderer-affinity')) return { renderer_affinity: 'next' };
      return {};
    }),
    postWith: vi.fn(async (path: string) => {
      if (path.includes('/renderer-affinity')) return { renderer_affinity: 'next' };
      return {};
    }),
    patchWith: vi.fn(async (_path: string, body: any) => ({
      attempt_id: section === 'reading' ? 'ra-1' : 'la-1',
      q_num: body.q_num,
      user_answer: body.user_answer,
    })),
  };
  Object.defineProperty(window, 'api', { configurable: true, value: api });
  return api;
}

function bridgeRunnerIframe(frame: HTMLIFrameElement) {
  const posted: Array<{ data: any; origin: string }> = [];
  const parentProxy = {
    postMessage: vi.fn((data: any, origin: string) => {
      posted.push({ data, origin });
      window.dispatchEvent(new MessageEvent('message', {
        data,
        origin,
        source: frame.contentWindow,
      }));
    }),
  };
  Object.defineProperty(window, 'parent', { configurable: true, get: () => parentProxy });
  if (frame.contentWindow) {
    Object.defineProperty(frame.contentWindow, 'postMessage', {
      configurable: true,
      value: vi.fn((data: any, origin: string) => {
        window.dispatchEvent(new MessageEvent('message', {
          data,
          origin,
          source: parentProxy as unknown as Window,
        }));
      }),
    });
  }
  return { parentProxy, posted };
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  nav.query = 'sitting=sit-1';
  localStorage.clear();
  sessionStorage.clear();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Object.defineProperty(window, '__AVER_RUNTIME_CONFIG__', {
    configurable: true,
    value: { examRoomSurfaces: ['mock'] },
  });
  Object.defineProperty(window, 'MockHook', { configurable: true, value: undefined });
  Object.defineProperty(window, 'renderMarkdown', { configurable: true, value: (src: string) => src });
  const request = vi.fn((_name: string, _opts: unknown, cb: (lock: unknown) => unknown) => {
    cb({ name: 'exam-room:mock:sit-1' });
    return new Promise(() => {});
  });
  vi.stubGlobal('navigator', { ...navigator, onLine: true, locks: { request } });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  delete (window as any).api;
  window.history.replaceState(null, '', '/');
});

describe('embedded native players report mock-answers to MockExamRunner (FR-014)', () => {
  it('embedded ReadingExamSession reports live answered/blank questions and updates MockExamRunner submit dialog', async () => {
    setupApi('reading');
    render(<MockExamRunner />);
    const submitButton = await screen.findByRole('button', { name: 'Submit section' });
    await waitFor(() => expect(submitButton.hasAttribute('disabled')).toBe(false));
    // The frame mounts only once this tab holds the write right (FR-013); the enabled button is not that signal.
    const frame = await waitFor(() => {
      const found = document.querySelector('iframe');
      expect(found).toBeTruthy();
      return found as HTMLIFrameElement;
    });
    const { parentProxy, posted } = bridgeRunnerIframe(frame);

    window.history.replaceState(null, '', '/reading/exam/session?test_id=paper-r&sitting_id=sit-1&mock_embed=1');
    render(<ReadingExamSession />);
    const q2Input = await screen.findByRole('textbox', { name: 'Answer 2' });
    await waitFor(() => expect(posted.some((m) => m.data?.type === 'mock-answers')).toBe(true));

    fireEvent.click(submitButton);
    let dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toMatch(/2 unanswered questions/);
    expect(dialog.textContent).toMatch(/Q2 and Q3 are blank/);
    fireEvent.click(within(dialog).getByRole('button', { name: /Keep|Return|Back|Cancel/i }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    fireEvent.change(q2Input, { target: { value: 'museum' } });
    fireEvent.click(submitButton);
    dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toMatch(/1 unanswered question/);
    expect(dialog.textContent).toMatch(/Q3 is blank/);
    expect(dialog.textContent).not.toMatch(/Q2\b/);

    // Same-origin parent request triggers fresh report; wrong origin or non-parent source is ignored.
    const countBefore = posted.length;
    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'mock-answers-request' },
      origin: 'https://evil.example',
      source: parentProxy as unknown as Window,
    }));
    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'mock-answers-request' },
      origin: window.location.origin,
      source: window,
    }));
    expect(posted.length).toBe(countBefore);

    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'mock-answers-request' },
      origin: window.location.origin,
      source: parentProxy as unknown as Window,
    }));
    expect(posted.length).toBe(countBefore + 1);
    expect(posted.at(-1)).toEqual({
      origin: window.location.origin,
      data: {
        type: 'mock-answers',
        section: 'reading',
        questions: [
          { q: 1, answered: true },
          { q: 2, answered: true },
          { q: 3, answered: false },
        ],
      },
    });
  });

  it('embedded ListeningTestSession reports live answered/blank questions and reflects clearing an answer', async () => {
    setupApi('listening');
    render(<MockExamRunner />);
    const submitButton = await screen.findByRole('button', { name: 'Submit section' });
    await waitFor(() => expect(submitButton.hasAttribute('disabled')).toBe(false));
    // The frame mounts only once this tab holds the write right (FR-013); the enabled button is not that signal.
    const frame = await waitFor(() => {
      const found = document.querySelector('iframe');
      expect(found).toBeTruthy();
      return found as HTMLIFrameElement;
    });
    bridgeRunnerIframe(frame);

    window.history.replaceState(null, '', '/listening/test/session?id=paper-l&sitting_id=sit-1&mock_embed=1');
    render(<ListeningTestSession />);
    const q2Input = await screen.findByRole('textbox', { name: 'Answer 2' });

    fireEvent.click(submitButton);
    let dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toMatch(/2 unanswered questions/);
    expect(dialog.textContent).toMatch(/Q2 and Q3 are blank/);
    fireEvent.click(within(dialog).getByRole('button', { name: /Keep|Return|Back|Cancel/i }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    fireEvent.change(q2Input, { target: { value: 'blue' } });
    fireEvent.click(submitButton);
    dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toMatch(/1 unanswered question/);
    expect(dialog.textContent).toMatch(/Q3 is blank/);
    expect(dialog.textContent).not.toMatch(/Q2\b/);
    fireEvent.click(within(dialog).getByRole('button', { name: /Keep|Return|Back|Cancel/i }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    fireEvent.change(q2Input, { target: { value: '' } });
    fireEvent.click(submitButton);
    dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toMatch(/2 unanswered questions/);
    expect(dialog.textContent).toMatch(/Q2 and Q3 are blank/);
  });

  it('never posts mock-answers when standalone or before paper is drawn', async () => {
    const parentPost = vi.fn();
    Object.defineProperty(window, 'parent', { configurable: true, get: () => ({ postMessage: parentPost }) });

    // Standalone Reading (no mock_embed=1)
    setupApi('reading');
    window.history.replaceState(null, '', '/reading/exam/session?test_id=paper-r');
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    const q2Input = await screen.findByRole('textbox', { name: 'Answer 2' });
    fireEvent.change(q2Input, { target: { value: 'museum' } });
    expect(parentPost).not.toHaveBeenCalled();

    cleanup();
    parentPost.mockClear();

    // Embedded Reading still loading (no drawn paper yet)
    setupApi('reading', { holdBoot: new Promise<never>(() => {}) });
    window.history.replaceState(null, '', '/reading/exam/session?test_id=paper-r&sitting_id=sit-1&mock_embed=1');
    render(<ReadingExamSession />);
    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'mock-answers-request' },
      origin: window.location.origin,
      source: window.parent,
    }));
    expect(parentPost).not.toHaveBeenCalled();
  });
});
