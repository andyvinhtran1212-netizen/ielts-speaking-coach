// Item 1304: the end-of-stage screen must not say "đúng toàn bộ" when the
// learner has wrong answers it cannot list by axis (reopened on another device,
// questions without `item_key`), and must not count an ungraded answer as wrong.
// The page runs with the real course-runner.js against a fake server.
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'student-1' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: vi.fn(async () => true) }));

import { CourseBehavior } from '@/app/(authed)/course/exercises/course-behavior';
import { CourseShell } from '@/app/(authed)/course/exercises/page-shell';

type Row = { client_id: string; qid: string; answer_given: string };
type Resume = Record<string, unknown>;
const RIGHT = '1';

/** Every correct option is "b". Answers come back graded, as on a Course bank. */
function server({ count, resume, axes = true, sealed = false }: {
  count: number; resume: Resume; axes?: boolean; sealed?: boolean;
}) {
  const state = { offline: false, resume };
  const api = {
    get: vi.fn(async (path: string) => {
      if (path.includes('/course-resume')) {
        return {
          item_id: null, session_id: null, answered: [], completed: [],
          answers_sealed: sealed, ...state.resume,
        };
      }
      return {
        bank: { id: 'b1', title: 'Buổi 1' },
        questions: Array.from({ length: count }, (_, i) => ({
          qid: `q${i}`, type: 'mcq', subtype: 'B1', skill: 'X', prompt: `Câu ${i + 1}?`,
          options: ['a', 'b', 'c', 'd'], item_key: axes ? `Trục ${i % 2}` : null,
        })),
        mastery: { item_id: null, answers_withheld: true, answers_sealed: sealed, retake_size: 2 },
      };
    }),
    post: vi.fn(async (path: string, body: { attempts?: Row[] }) => {
      if (state.offline) throw new Error('Mất mạng');
      if (path === '/api/quiz/sessions') return { id: 'sess-1' };
      if (path === '/api/quiz/course/verdict') return { passed: true, score: 1, threshold: 0.8 };
      const rows = body.attempts || [];
      return {
        ok: true, attempts: rows.length, word_stats: 0,
        ...(sealed ? {} : {
          feedback: rows.map((row) => ({
            qid: row.qid, client_id: row.client_id, is_correct: row.answer_given === RIGHT,
            answer: 1, why_wrong: null, explain: 'x',
          })),
        }),
      };
    }),
    patch: vi.fn(async () => {
      if (state.offline) throw new Error('Mất mạng');
      return {};
    }),
  };
  (window as unknown as { api: unknown }).api = api;
  return state;
}

const done = () => document.getElementById('cx-done') as HTMLElement;
const text = () => (done().textContent || '').replace(/\s+/g, ' ');
const find = <T extends Element>(selector: string) => waitFor(() => {
  const node = document.querySelector<T>(selector);
  expect(node).not.toBeNull();
  return node as T;
});

function open() {
  window.history.replaceState({}, '', '/course/exercises?bank=b1');
  return render(<><CourseShell /><CourseBehavior /></>);
}

async function answer(option: number) {
  fireEvent.click(await find(`.cx-opt[data-i="${option}"]:not([disabled])`));
}

async function answerAll(options: number[]) {
  for (const option of options) {
    await answer(option);
    fireEvent.click(await find('#cx-go'));
  }
}

async function finished() {
  await waitFor(() => expect(done().hidden).toBe(false));
}

function expectNotAllRight() {
  expect(text()).not.toContain('đúng toàn bộ');
  expect(text()).not.toContain('không có trục sai');
}

const nothingYet = { stage: 0 };
const finishedElsewhere = (last_stage: unknown) => ({ stage: 1, completed: ['s-old'], last_stage });

beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

it('reopened on another device with 4 of 8 right: says 4 are not right yet', async () => {
  server({ count: 8, resume: finishedElsewhere({ right: 4, graded: 8 }) });
  open();
  await finished();
  expect(text()).toContain('Session này còn câu cần xem lại');
  expect(text()).toContain('Bạn chưa đúng 4 câu. Trang này chưa hiện được các câu đó thuộc trục nào.');
  expectNotAllRight();
});

it('reopened on another device with 8 of 8 right: still says all right', async () => {
  server({ count: 8, resume: finishedElsewhere({ right: 8, graded: 8 }) });
  open();
  await finished();
  expect(text()).toContain('Session này không có trục sai');
  expect(text()).toContain('Bạn đã trả lời đúng toàn bộ câu trong session.');
});

it('reopened on another device without a stored score: shows the verdict only, no 0/8', async () => {
  server({ count: 8, resume: finishedElsewhere(null) });
  open();
  await finished();
  await waitFor(() => expect(done().querySelector('#cx-verdict .cx-verdict')).not.toBeNull());
  expect(done().querySelector('.cx-done__score')).toBeNull();
  expect(done().querySelector('.cx-session-focus')).toBeNull();
  expectNotAllRight();
});

it('same device with 4 wrong answers: still lists the axes', async () => {
  server({ count: 8, resume: nothingYet });
  open();
  await answerAll([0, 0, 0, 0, 1, 1, 1, 1]);
  await finished();
  expect(text()).toContain('Trục cần xem lại trong session này');
  expect([...done().querySelectorAll('.cx-axis')].map((row) => row.textContent))
    .toEqual(['Trục 02 câu', 'Trục 12 câu']);
});

it('wrong answers on questions without an axis are not reported as all right', async () => {
  server({ count: 8, resume: nothingYet, axes: false });
  open();
  await answerAll([0, 0, 0, 0, 1, 1, 1, 1]);
  await finished();
  expect(text()).toContain('Bạn chưa đúng 4 câu.');
  expectNotAllRight();
});

it('an answer the server never graded is not counted as wrong, and sending again settles it', async () => {
  const state = server({ count: 8, resume: nothingYet });
  const first = open();
  await answerAll([1, 1, 1, 1, 1, 1, 1]);
  state.offline = true;
  await answer(1);
  await find('#cx-check-retry');

  // Reload: the server knows seven answers, the eighth is only on this device.
  first.unmount();
  state.resume = {
    stage: 0, session_id: 'sess-1',
    answered: Array.from({ length: 7 }, (_, i) => ({ qid: `q${i}`, is_correct: true })),
  };
  open();
  await finished();
  expect(text()).toContain('Chưa có đủ kết quả chấm');
  expect(text()).toContain('Bạn gửi lại kết quả chặng để xem câu nào cần xem lại.');
  expect(text()).not.toContain('chưa đúng');
  expectNotAllRight();

  state.offline = false;
  fireEvent.click(await find('#cx-resend'));
  await waitFor(() => expect(text()).toContain('Bạn đã trả lời đúng toàn bộ câu trong session.'));
  expect(done().querySelector('.cx-done__score')?.textContent).toBe('8/ 8');
});

it('past the deadline there is no "send again", so the text does not ask for it', async () => {
  const state = server({ count: 1, resume: nothingYet, axes: false });
  open();
  await answer(0);
  await find('#cx-go');
  (window as unknown as { api: { patch: unknown } }).api.patch = vi.fn(async () => {
    throw new Error('Bài đã quá hạn nộp.');
  });
  fireEvent.click(await find('#cx-go'));
  await finished();
  expect(state.offline).toBe(false);
  expect(text()).toContain('Chưa có đủ kết quả chấm');
  expect(text()).not.toContain('Bạn gửi lại kết quả chặng');
  expect(done().querySelector('#cx-resend')).toBeNull();
});

it('filling a skipped stage then moving on shows the score the server holds, not 0', async () => {
  const state = server({ count: 20, resume: { stage: 0, completed: ['s-2'], last_stage: { right: 9, graded: 10 } } });
  open();
  await answerAll(Array(10).fill(1));
  await finished();
  expect(done().querySelector('.cx-done__score')?.textContent).toBe('10/ 10');

  state.resume = { stage: 2, completed: ['s-2', 'sess-1'], last_stage: { right: 10, graded: 10 } };
  fireEvent.click(await find('#cx-more'));
  // The stored score is the filled stage's; stage 2 had 9 of 10, so it is not named.
  await waitFor(() => expect(text()).toContain('Chặng gần nhất đã hoàn thành'));
  expect(text()).not.toContain('Chặng 2');
  expect(done().querySelector('.cx-done__score')?.textContent).toBe('10/ 10');
  expect(text()).toContain('đúng toàn bộ');
});

it('reopened with several stages done: the stored score is not given a stage number', async () => {
  server({ count: 18, resume: { stage: 2, completed: ['s-2', 's-1'], last_stage: { right: 10, graded: 10 } } });
  open();
  await finished();
  expect(text()).toContain('Chặng gần nhất đã hoàn thành');
  expect(text()).not.toContain('Chặng 2');
  expect(done().querySelector('.cx-done__score')?.textContent).toBe('10/ 10');
});

it('the last stage finished here keeps its number', async () => {
  server({ count: 18, resume: { stage: 1, completed: ['s-1'], last_stage: { right: 10, graded: 10 } } });
  open();
  await answerAll([0, 0, 0, 0, 1, 1, 1, 1]);
  await finished();
  expect(text()).toContain('Chặng 2 đã hoàn thành');
  expect(done().querySelector('.cx-done__score')?.textContent).toBe('4/ 8');
});

it('filling a skipped stage with no stored score shows the verdict only', async () => {
  const state = server({ count: 20, resume: { stage: 0, completed: ['s-2'] } });
  open();
  await answerAll(Array(10).fill(1));
  await finished();
  state.resume = { stage: 2, completed: ['s-2', 'sess-1'], last_stage: null };
  fireEvent.click(await find('#cx-more'));
  await waitFor(() => expect(done().querySelector('.cx-session-summary')).toBeNull());
  await waitFor(() => expect(done().querySelector('#cx-verdict .cx-verdict')).not.toBeNull());
});

it('a sealed exercise reveals nothing about wrong answers', async () => {
  server({ count: 8, resume: finishedElsewhere(null), sealed: true });
  open();
  await finished();
  expect(text()).toContain('Kết quả chỉ mở sau khi bạn nộp toàn bộ bài.');
  expect(done().querySelector('.cx-done__score')?.textContent).toBe('8 câu');
  expect(done().querySelector('.cx-session-focus')).toBeNull();
  expect(text()).not.toMatch(/chưa đúng|cần xem lại|Chưa có đủ kết quả/);
});
