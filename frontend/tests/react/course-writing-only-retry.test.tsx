// TESTPOLICY-0057: real UI behavioral test for writing-only Course full retry & verdict.
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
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

const attempt1State = {
  item_id: 'it-1',
  attempt_no: 1,
  questions,
  submitted: true,
  draft: null,
  submission: {
    total: 1,
    clean: 0,
    items: [{
      qid: 'S06-Q01',
      answer: 'Old attempt 1 answer',
      ok: false,
      score: 7,
      feedback: { status: 'revise', errors: [] },
      revision: null,
    }],
  },
  sentence_lab: {
    kind: 'sentence_lab_v1',
    revision_done: true,
    revision_open: false,
    max_revision_items: 6,
  },
};

const attempt2State = {
  item_id: 'it-1',
  attempt_no: 2,
  questions,
  submitted: false,
  draft: null,
  submission: null,
  sentence_lab: {
    kind: 'sentence_lab_v1',
    revision_done: false,
    revision_open: false,
    max_revision_items: 6,
  },
};

beforeEach(() => {
  auth.userId = 'student-1';
  auth.status = 'signed-in';
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

function setupHarness() {
  let retried = false;
  const getCalls: string[] = [];
  const postCalls: Array<{ path: string; body: any }> = [];
  const api = {
    get: vi.fn(async (path: string) => {
      getCalls.push(path);
      if (path.includes('/course-resume')) {
        return {
          session_id: null,
          answered: [],
          completed: [],
          item_id: 'it-1',
          mastery: {
            item_id: 'it-1',
            course_action: 'retry_full',
            attempts: [{
              attempt_no: 1,
              pct: 75,
              completed: true,
              next_action: 'retry_full',
              sections: { writing: { completed: true, pct: 75, weight: 100 } },
            }],
          },
        };
      }
      if (path.startsWith('/api/quiz/course/writing')) {
        return retried ? attempt2State : attempt1State;
      }
      return {
        bank: { id: 'c5-sl-s06', title: 'SL S06' },
        questions,
        mastery: {
          item_id: 'it-1',
          course_action: 'retry_full',
          attempts: [{
            attempt_no: 1,
            pct: 75,
            completed: true,
            next_action: 'retry_full',
            sections: { writing: { completed: true, pct: 75, weight: 100 } },
          }],
        },
      };
    }),
    post: vi.fn(async (path: string, body: unknown) => {
      postCalls.push({ path, body });
      if (path === '/api/quiz/course/full-retry') {
        retried = true;
        return { attempt_no: 2 };
      }
      if (path === '/api/quiz/course/verdict') {
        return {
          passed: false,
          pct: 75,
          pass_pct: 80,
          next_action: 'retry_full',
          retry_reason: 'section_ceiling',
          sections: { writing: { completed: true, pct: 75, weight: 100 } },
        };
      }
      if (path === '/api/quiz/course/writing') {
        return { total: 1, clean: 1, items: [{ qid: 'S06-Q01', ok: true, score: 10 }] };
      }
      return {};
    }),
    postWith: vi.fn(async (path: string, body: unknown) => {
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

describe('writing-only Course retry & verdict UI behavior', () => {
  it('clicks #cx-retry-full to open empty Attempt 2 form and sends attempt_no=2 on draft and submit without calling Quiz', async () => {
    const { postCalls } = setupHarness();
    await waitFor(() => expect(document.getElementById('cx-retry-full')).not.toBeNull());

    fireEvent.click(document.getElementById('cx-retry-full')!);
    await waitFor(() => expect(document.querySelector('textarea.cw-write')).not.toBeNull());

    expect(postCalls.some((c) => c.path === '/api/quiz/course/full-retry')).toBe(true);
    expect(postCalls.some((c) => c.path.includes('/sessions') || c.path.includes('/start'))).toBe(false);

    const textarea = document.querySelector('textarea.cw-write') as HTMLTextAreaElement;
    expect(textarea.value).toBe('');

    fireEvent.input(textarea, { target: { value: 'Attempt 2 fresh answer' } });
    window.dispatchEvent(new Event('pagehide'));
    await waitFor(() => {
      const draftCall = postCalls.find((c) => c.path === '/api/quiz/course/writing/draft');
      expect(draftCall).toBeDefined();
      expect(draftCall!.body).toMatchObject({
        bank_id: 'c5-sl-s06',
        class_item: 'it-1',
        attempt_no: 2,
        answers: { 'S06-Q01': 'Attempt 2 fresh answer' },
      });
    });

    const submitBtn = document.getElementById('cw-submit')!;
    fireEvent.click(submitBtn);
    await waitFor(() => expect(document.getElementById('cw-confirm')).not.toBeNull());
    fireEvent.click(document.getElementById('cw-confirm')!);
    await waitFor(() => {
      const submitCall = postCalls.find((c) => c.path === '/api/quiz/course/writing');
      expect(submitCall).toBeDefined();
      expect(submitCall!.body).toMatchObject({
        bank_id: 'c5-sl-s06',
        class_item: 'it-1',
        attempt_no: 2,
        answers: { 'S06-Q01': 'Attempt 2 fresh answer' },
      });
    });
  });

  it('calls empty-session verdict on #cx-section-home and enters Attempt 2 Writing form on #cx-retry-full', async () => {
    const { postCalls } = setupHarness();
    await waitFor(() => expect(document.getElementById('cx-section-home')).not.toBeNull());

    fireEvent.click(document.getElementById('cx-section-home')!);
    await waitFor(() => expect(document.getElementById('cx-retry-full')).not.toBeNull());

    const verdictCall = postCalls.find((c) => c.path === '/api/quiz/course/verdict');
    expect(verdictCall).toBeDefined();
    expect(verdictCall!.body.session_ids).toEqual([]);

    fireEvent.click(document.getElementById('cx-retry-full')!);
    await waitFor(() => expect(document.querySelector('textarea.cw-write')).not.toBeNull());
    expect((document.querySelector('textarea.cw-write') as HTMLTextAreaElement).value).toBe('');
    expect(postCalls.some((c) => c.path.includes('/sessions') || c.path.includes('/start'))).toBe(false);
  });
});
