// RESULT-LIST-SMALL-1 (1032): a handed-in class exercise opens with its report,
// and the report never sits under another part. Real course controller and real
// page shell; only the API is a stub.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'u1' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: vi.fn(async () => true) }));

import { CourseBehavior } from '@/app/(authed)/course/exercises/course-behavior';
import { CourseShell } from '@/app/(authed)/course/exercises/page-shell';
import { DEFAULT_REQUEST_TIMEOUT_MS } from '@/lib/request-with-timeout.mjs';

const MCQ = { qid: 'Q1', type: 'mcq', subtype: 'A1', skill: 'X', item_key: 'k1', prompt: 'Câu 1?', options: ['a', 'b'], answer: 0, explain: 'x', points: 1 };
const ESSAY = { qid: 'W1', type: 'writing', prompt: 'Viết', points: 1, item_key: 'w1' };
const REPORT = { questions: [], totals: {}, history: [], summary: { latest_pct: 80, latest_action: 'passed', pass_pct: 70 }, stale: false };
const later = () => { let done!: (value: unknown) => void; const promise = new Promise((r) => { done = r; }); return { promise, done }; };

let asked: string[];
let report: () => Promise<unknown>;
let post: (path: string) => Promise<unknown>;

const el = (id: string) => document.getElementById(id)!;
/** The parts the learner can see right now. */
const shown = () => ['cx-done', 'cx-report', 'cx-reading', 'cx-listening'].filter((id) => !el(id).hidden);
const press = (id: string) => act(async () => { fireEvent.click(el(id)); });
const reportReads = () => asked.filter((path) => path.includes('/course/report')).length;

async function open(questions: unknown[], { reviewOnly = true } = {}) {
  const get = vi.fn(async (path: string) => {
    asked.push(path);
    if (path.includes('/course/report')) return report();
    // Every question answered and saved: the page opens on its verdict.
    if (path.includes('/course-resume')) return { session_id: null, answered: [], completed: ['s1'], stage: 1, item_id: 'i1', last_stage: { right: 1, graded: 1 } };
    if (path.includes('writing')) return { submitted: true, questions: [ESSAY], answers: { W1: 'abc' }, results: [], result: { items: [] } };
    return {
      bank: { id: 'b1', title: 'B', meta: { short_reading: { title: 'R', questions: [] }, short_listening: { title: 'L', questions: [] } } },
      questions,
      mastery: { item_id: 'i1', review_only: reviewOnly, completed_sections: ['reading', 'listening'] },
    };
  });
  (window as { api?: unknown }).api = { base: '', get, post: vi.fn((path: string) => { asked.push(path); return post(path); }) };
  window.history.replaceState({}, '', `/course/exercises?bank=b1&class_item=i1${reviewOnly ? '&view=writing' : ''}`);
  render(<><CourseShell /><CourseBehavior /></>);
  if (reviewOnly) await screen.findByText('Kết quả của bạn đã được lưu');
}

beforeEach(() => {
  asked = [];
  report = async () => REPORT;
  post = async () => ({ result: { submitted_answers: {}, items: [] }, questions: [], tracks: [] });
  window.scrollTo = (() => {}) as typeof window.scrollTo;
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => { cleanup(); window.history.replaceState({}, '', '/'); });

it('the report opens without a tap, from one read, next to the button that goes to it', async () => {
  await open([MCQ, ESSAY]);
  await waitFor(() => expect(el('cx-report').dataset.crReady).toBe('1'));
  expect(shown()).toEqual(['cx-done', 'cx-report']);
  await press('cx-see-report');
  expect(reportReads()).toBe(1);
});

it('the essay hides it; going back shows it again without another read', async () => {
  await open([MCQ, ESSAY]);
  await waitFor(() => expect(el('cx-report').dataset.crReady).toBe('1'));
  await press('cx-writing');
  expect(shown()).toEqual(['cx-done']);
  await press('cx-review-home');
  expect(shown()).toEqual(['cx-done', 'cx-report']);
  expect(reportReads()).toBe(1);
});

it('a report that lands after the learner went to the essay stays hidden', async () => {
  const slow = later();
  report = () => slow.promise;
  await open([MCQ, ESSAY]);
  await press('cx-writing');
  await act(async () => { slow.done(REPORT); });
  expect(shown()).toEqual(['cx-done']);
  await press('cx-review-home');
  expect(shown()).toEqual(['cx-done', 'cx-report']);
  expect(reportReads()).toBe(1);
});

it('an exercise with only an essay asks for no report', async () => {
  await open([ESSAY]);
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  expect(shown()).toEqual(['cx-done']);
  expect(reportReads()).toBe(0);
});

it.each([['reading', 'cr-back'], ['listening', 'cl-back']])('%s: alone while it loads and when it fails; back brings the summary and the report', async (part, back) => {
  await open([MCQ, ESSAY]);
  await waitFor(() => expect(el('cx-report').dataset.crReady).toBe('1'));
  let fail!: (error: Error) => void;
  post = () => new Promise((_, reject) => { fail = reject; });
  await press(`cx-${part}-open`);
  expect(shown()).toEqual([`cx-${part}`]);
  await act(async () => { fail(new Error('offline')); });
  expect(shown()).toEqual([`cx-${part}`]);
  await press(back);
  expect(shown()).toEqual(['cx-done', 'cx-report']);
  expect(screen.getByText('Kết quả của bạn đã được lưu')).toBeTruthy();
  expect(reportReads()).toBe(1);
});

it.each([['reading', 'cr-back'], ['listening', 'cl-back']])('while the exercise is still open, back from %s asks the server for the verdict again', async (part, back) => {
  const verdicts = () => asked.filter((path) => path.includes('/course/verdict')).length;
  const sections = ['reading', 'listening'].map((key) => ({ key, completed: true }));
  post = async (path) => {
    if (path.includes('/course/verdict')) return { passed: true, course_action: 'passed', score_pct: 100, pass_pct: 70, sections };
    if (path.includes('-solution')) throw new Error('offline');
    return { tracks: [], questions: [] };
  };
  await open([MCQ], { reviewOnly: false });
  await waitFor(() => expect(document.getElementById(`cx-${part}-open`)).toBeTruthy());
  expect(verdicts()).toBe(1);
  await press(`cx-${part}-open`);
  await waitFor(() => expect(document.getElementById(back)).toBeTruthy());
  await press(back);
  await waitFor(() => expect(document.getElementById(`cx-${part}-open`)).toBeTruthy());
  expect(verdicts()).toBe(2);
  expect(shown()).toContain('cx-done');
  expect(shown()).not.toContain(`cx-${part}`);
});

it('a handed-in reading that never answers gives the way back after the deadline', async () => {
  await open([MCQ, ESSAY]);
  await waitFor(() => expect(el('cx-report').dataset.crReady).toBe('1'));
  post = () => new Promise(() => {});
  vi.useFakeTimers();
  try {
    await press('cx-reading-open');
    expect(shown()).toEqual(['cx-reading']);
    expect(document.getElementById('cr-back')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS); });
    await press('cr-back');
    expect(shown()).toEqual(['cx-done', 'cx-report']);
  } finally { vi.useRealTimers(); }
});
