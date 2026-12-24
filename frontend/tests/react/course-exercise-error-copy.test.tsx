// COURSE-EXERCISE-ERROR-COPY-1 (D-366): on the real course exercise page a
// failed Writing submit shows learner copy (never "Failed to fetch") and the
// server's 422 sentence stays as the server wrote it. The copy of every site is
// covered in tests/course-error-copy.test.mjs; this checks the page wiring.
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ userId: 'student-1', status: 'signed-in' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: auth.status, user: { id: auth.userId } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { CourseBehavior } from '@/app/(authed)/course/exercises/course-behavior';
import { CourseShell } from '@/app/(authed)/course/exercises/page-shell';

const questions = [{ qid: 'S06-Q01', type: 'writing', prompt: 'Combine with a relative clause.', subtype: 'S06' }];

function mount(submitError: unknown) {
  const api = {
    get: vi.fn(async (path: string) => {
      if (path.includes('/course-resume')) {
        return { session_id: null, answered: [], completed: [], item_id: 'it-1', mastery: null };
      }
      if (path.startsWith('/api/quiz/course/writing')) {
        return { item_id: 'it-1', attempt_no: 1, questions, submitted: false, draft: null, submission: null,
          sentence_lab: { kind: 'sentence_lab_v1', revision_done: false, revision_open: false, max_revision_items: 6 } };
      }
      return { bank: { id: 'c5-sl-s06', title: 'SL S06' }, questions, mastery: null };
    }),
    post: vi.fn(async (path: string) => {
      if (path === '/api/quiz/course/writing') throw submitError;
      return {};
    }),
    postWith: vi.fn(async () => ({})),
  };
  (window as unknown as { api: unknown }).api = api;
  window.history.replaceState({}, '', '/course/exercises?bank=c5-sl-s06&item=it-1');
  render(<><CourseShell /><CourseBehavior /></>);
  return api;
}

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

async function submit() {
  await waitFor(() => expect(document.querySelector('textarea.cw-write')).not.toBeNull());
  fireEvent.input(document.querySelector('textarea.cw-write')!, { target: { value: 'My sentence.' } });
  fireEvent.click(document.getElementById('cw-submit')!);
  await waitFor(() => expect(document.getElementById('cw-confirm')).not.toBeNull());
  fireEvent.click(document.getElementById('cw-confirm')!);
}

it('a network failure on the Writing submit shows learner copy and keeps the answer', async () => {
  mount(new TypeError('Failed to fetch'));
  await submit();
  await waitFor(
    () => expect(document.getElementById('cw-note')?.textContent).toBe(
      'Chưa nộp được: Không kết nối được máy chủ. Bạn kiểm tra mạng rồi thử lại nhé. Bài viết của bạn vẫn còn ở đây.',
    ),
    { timeout: 5000 },
  );
  expect((document.querySelector('textarea.cw-write') as HTMLTextAreaElement).value).toBe('My sentence.');
}, 8000);

it('a 422 on the Writing submit shows the server sentence as it is', async () => {
  mount(Object.assign(new Error('HTTP 422'), { status: 422,
    detail: { error: 'too_long', message: 'Câu 1 dài quá 40 từ.' } }));
  await submit();
  await waitFor(() => expect(document.getElementById('cw-note')?.textContent).toBe(
    'Chưa nộp được: Câu 1 dài quá 40 từ. Bài viết của bạn vẫn còn ở đây.'));
});
