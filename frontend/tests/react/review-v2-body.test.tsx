// Item 491 (D-571): the review pages' body in the new tree — the sheet's head,
// the phone column switch, "Thử lại", and the programme result.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ProgrammeResult } from '@/app/(authed-listening-review)/listening/programmes/result/[attemptId]/programme-result';
import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';
import { ReadingReviewWorkspace } from '@/app/(reading-review)/reading/review/reading-review-workspace';
import { REVIEW_V2_ON, ReviewV2Context } from '@/components/review-v2/review-v2-context';

const auth = vi.hoisted(() => ({ value: { status: 'signed-in', user: { id: 'owner', email: 'hv@example.test' } } as any }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth.value }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));

let review: () => Promise<unknown>;
let reviewHeaders: unknown;
beforeEach(() => {
  auth.value = { status: 'signed-in', user: { id: 'owner', email: 'hv@example.test' } };
  const getWith = vi.fn(async (path: string, headers?: unknown) => {
    if (path.startsWith('/api/review-notes')) return { notes: [] };
    if (path.includes('/review')) { reviewHeaders = headers; return structuredClone(await review()); }
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patchWith: vi.fn(), postWith: vi.fn(), post: vi.fn() } });
  Object.assign(window, { marked: { parse: (text: string) => text }, DOMPurify: { sanitize: (html: string) => html } });
  Object.defineProperty(window, 'renderMarkdown', { configurable: true, value: (text: string) => `<p>${text}</p>` });
  Object.defineProperty(window, 'AverFeedback', { configurable: true, value: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() } });
  Object.defineProperty(window, 'aver', { configurable: true, value: { reportError: vi.fn() } });
  Element.prototype.scrollIntoView = vi.fn();
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.load = vi.fn();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); window.history.replaceState(null, '', '/'); });

const v2 = (children: ReactNode) => render(<ReviewV2Context.Provider value={REVIEW_V2_ON}>{children}</ReviewV2Context.Provider>);
const pane = (view: ReturnType<typeof render>) => view.container.querySelector('.exam-split')?.getAttribute('data-pane');
const httpError = (status: number) => Object.assign(new Error('x'), { status });

const reading = (extra = {}) => ({
  attempt_id: 'att-r1', status: 'submitted', test_id: 'rd', title: 'Hand-made goods', score: 1, max_score: 3,
  band_estimate: null, skill_breakdown: {}, my_flagged_q_nums: [],
  passages: [{ passage_order: 1, title: 'Source', body_markdown: 'Makers moved into shared workshops.' }],
  review: [
    { q_num: 1, passage_order: 1, correct: false, user_answer: '', expected: 'A', prompt: 'Blank one' },
    { q_num: 2, passage_order: 1, correct: false, user_answer: 'homes', expected: 'workshops', prompt: 'Wrong one',
      solution: { source_excerpt: 'Makers moved into shared workshops' } },
    { q_num: 3, passage_order: 1, correct: true, user_answer: 'D', expected: 'D', prompt: 'Right one' },
  ],
  ...extra,
});

const listening = () => ({
  attempt_id: 'att-l1', test_id: 'LIS-1', title: 'Museum briefing', status: 'submitted', score: 1, max_score: 2,
  band_estimate: null, audio_url: '/a.mp3',
  sections: [{ section_num: 1, theme: 'Tour', transcript: '**Guide:** It moved to Friday.' }],
  review: [
    { q_num: 1, correct: false, user_answer: 'Thursday', expected: 'Friday', prompt: 'Day', question_type: 'form_completion',
      transcript_anchor: 0, audio_window: { start: 10, end: 16, section: 'Section 1' }, solution: { why_correct: 'Đổi ngày.' } },
    { q_num: 2, correct: true, user_answer: 'ten', expected: 'ten', prompt: 'Time', question_type: 'form_completion', solution: {} },
  ],
});

const programme = (extra = {}) => ({
  attempt_id: 'att-p1', scoring_policy: 'report_only', title: 'Day 12', programme_id: 'listening-skills', form_id: 'f1',
  audio_url: '/p.mp3', audio_granularity: 'item', replay_policy: 'allowed', assisted: false,
  result_summary: { item_count: 3, checked_count: 2, correct_count: 1, unscored_count: 1, blank_count: 0, completion_count: 3 },
  review: [
    { q_num: 1, state: 'checked', correct: true, user_answer: 'A', expected: ['A'], prompt: 'One', question_type: 'short_answer', audio_window: { start: 1, end: 3 } },
    { q_num: 2, state: 'checked', correct: false, user_answer: 'B', expected: ['C'], prompt: 'Two', question_type: 'short_answer' },
    { q_num: 3, state: 'unscored', correct: null, user_answer: 'x', prompt: 'Three', question_type: 'short_answer', self_review: { reference_answers: ['y'] } },
  ],
  ...extra,
});

it('Reading: one h1 with the test title, the score line, the way back; the old band is gone', async () => {
  window.history.replaceState(null, '', '/reading/review?attempt_id=att-r1&from=mini');
  review = async () => reading();
  const view = v2(<ReadingReviewWorkspace />);
  expect((await screen.findByText('Đúng 1 trên 3 câu')).parentElement?.textContent).toBe('Đúng 1 trên 3 câu · sai 1 · bỏ trống 1');
  expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual(['Hand-made goods']);
  expect(within(screen.getByRole('navigation', { name: 'Vị trí trang' })).getAllByRole('link').map((a) => a.getAttribute('href')))
    .toEqual(['/practice', '/reading']);
  expect(screen.getByRole('link', { name: /Mini tests/ }).getAttribute('href')).toBe('/reading/mini-test');
  expect(screen.queryByText('BÀN CHỮA BÀI')).toBeNull();
  expect(view.container.querySelector('main')).toBeNull(); // LearnerShell owns it
  // "Báo lỗi" follows the answer, still one slot per question.
  const card = view.container.querySelector('#reading-review-q-2') as HTMLElement;
  expect(card.querySelectorAll('.rr-card__flag')).toHaveLength(1);
  expect(card.lastElementChild?.className).toBe('rr-card__flag');
});

it('Reading: locating the answer opens the passage column, picking a question goes back', async () => {
  window.history.replaceState(null, '', '/reading/review?attempt_id=att-r1');
  review = async () => reading();
  const view = v2(<ReadingReviewWorkspace />);
  await screen.findByText('Đúng 1 trên 3 câu');
  expect(pane(view)).toBe('questions');
  const card = view.container.querySelector('#reading-review-q-2') as HTMLElement;
  fireEvent.click(within(card).getByRole('button', { name: /Câu 2/ }));
  fireEvent.click(within(card).getByRole('button', { name: 'Đến đoạn này trong bài đọc' }));
  expect(pane(view)).toBe('source');
  expect(screen.getByRole('button', { name: 'Bài đọc' }).getAttribute('aria-pressed')).toBe('true');
  await waitFor(() => expect(view.container.querySelector('.rr-src-hl')?.textContent).toContain('shared workshops'));
  fireEvent.click(screen.getByRole('button', { name: /^Câu 1 —/ }));
  expect(pane(view)).toBe('questions');
});

it('beside the questions only the source column scrolls, never the page', async () => {
  // jsdom applies no stylesheet; review-v2.css makes the column sticky in the two-column layout.
  const sheet = document.head.appendChild(document.createElement('style')); sheet.textContent = '.exam-passage { position: sticky; }';
  const scrollTo = vi.fn(); const before = Element.prototype.scrollTo; Element.prototype.scrollTo = scrollTo as any;
  try {
    window.history.replaceState(null, '', '/reading/review?attempt_id=att-r1');
    review = async () => reading();
    const view = v2(<ReadingReviewWorkspace />);
    await screen.findByText('Đúng 1 trên 3 câu');
    const card = view.container.querySelector('#reading-review-q-2') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: /Câu 2/ }));
    vi.mocked(Element.prototype.scrollIntoView).mockClear();
    fireEvent.click(within(card).getByRole('button', { name: 'Đến đoạn này trong bài đọc' }));
    await waitFor(() => expect(scrollTo).toHaveBeenCalled());
    expect((scrollTo.mock.contexts[0] as HTMLElement).id).toBe('rr-passage-pane');
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
  } finally {
    Element.prototype.scrollTo = before;
    sheet.remove();
  }
});

it('Reading: a failed load offers "Thử lại", which loads the review', async () => {
  window.history.replaceState(null, '', '/reading/review?attempt_id=att-r1');
  review = async () => { throw httpError(500); };
  v2(<ReadingReviewWorkspace />);
  const retry = await screen.findByRole('button', { name: 'Thử lại' });
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Xem lại từng câu');
  review = async () => reading();
  fireEvent.click(retry);
  expect(await screen.findByText('Đúng 1 trên 3 câu')).toBeTruthy();
});

it('Reading: another account loads its own review and drops the late one', async () => {
  window.history.replaceState(null, '', '/reading/review?attempt_id=att-r1');
  let answerFirst: (value: unknown) => void = () => {};
  const first = new Promise((resolve) => { answerFirst = resolve; });
  const calls = vi.fn();
  review = () => { calls(); return first; };
  const tree = () => <ReviewV2Context.Provider value={REVIEW_V2_ON}><ReadingReviewWorkspace /></ReviewV2Context.Provider>;
  const view = render(tree());
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(1));
  auth.value = { status: 'signed-in', user: { id: 'other', email: 'hv2@example.test' } };
  review = async () => { calls(); return reading({ title: 'Second owner' }); };
  view.rerender(tree());
  expect(await screen.findByRole('heading', { name: 'Second owner' })).toBeTruthy();
  expect(calls).toHaveBeenCalledTimes(2);
  await act(async () => { answerFirst(reading({ title: 'First owner' })); await first; });
  expect(screen.queryByText('First owner')).toBeNull();
});

it('Reading: an anonymous share link still opens, in the old tree, without an account', async () => {
  auth.value = { status: 'signed-out', user: null };
  window.history.replaceState(null, '', '/reading/review?attempt_id=att-r1&anon=guest-1');
  review = async () => reading();
  const view = render(<ReadingReviewWorkspace />);
  expect(await screen.findByText('BÀN CHỮA BÀI')).toBeTruthy();
  expect(reviewHeaders).toEqual({ 'X-Reading-Anon': 'guest-1' });
  expect(view.container.querySelector('.rv-head')).toBeNull();
  expect(view.container.querySelector('.rv-panes')).toBeNull();
});

it('Listening: head, replay without leaving the questions, skills after the questions', async () => {
  window.history.replaceState(null, '', '/listening/review?attempt_id=att-l1');
  review = async () => listening();
  const view = v2(<ListeningReviewWorkspace />);
  expect((await screen.findByText('Đúng 1 trên 2 câu')).parentElement?.textContent).toBe('Đúng 1 trên 2 câu · sai 1 · bỏ trống 0');
  expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual(['Museum briefing']);
  const player = view.container.querySelector('audio-player') as any;
  player.seekTo = vi.fn();
  fireEvent.click(screen.getByRole('button', { name: /Nghe đoạn Section 1/ }));
  expect(player.seekTo).toHaveBeenCalledWith(10);
  expect(player.getAttribute('segment-end')).toBe('16');
  expect(pane(view)).toBe('questions');
  fireEvent.click(screen.getByRole('button', { name: 'Lời thoại' }));
  expect(pane(view)).toBe('source');
});

it('programme result: the result band in words, right and wrong told apart, no second <main>', async () => {
  review = async () => programme();
  const view = v2(<ProgrammeResult attemptId="att-p1" />);
  expect(await screen.findByText('Đúng 1 trên 2 câu')).toBeTruthy();
  expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual(['Day 12']);
  const band = screen.getByRole('region', { name: 'Tóm tắt kết quả' });
  expect(band.textContent).toContain('Hoàn thành 3/3 câu · tự đối chiếu 1 câu · để trống 0 câu');
  expect(band.textContent).toContain('Đây không phải điểm IELTS.');
  expect([...view.container.querySelectorAll('.programme-review-item')].map((row) => row.getAttribute('data-correct')))
    .toEqual(['true', 'false', null]);
  expect(view.container.querySelector('main')).toBeNull();
  expect(view.container.querySelector('.programme-result__hero')).toBeNull();
});

it('programme result: a paper with only self-review items never says "Đúng 0"', async () => {
  review = async () => programme({
    result_summary: { item_count: 1, checked_count: 0, correct_count: 0, unscored_count: 1, blank_count: 0, completion_count: 1 },
    review: [{ q_num: 1, state: 'unscored', correct: null, user_answer: 'x', prompt: 'One', question_type: 'short_answer' }],
  });
  v2(<ProgrammeResult attemptId="att-p1" />);
  const band = await screen.findByRole('region', { name: 'Tóm tắt kết quả' });
  expect(band.textContent).toContain('Tự đối chiếu');
  expect(band.textContent).not.toMatch(/Đúng \d/);
});

it('programme result: a failed load offers "Thử lại"', async () => {
  review = async () => { throw httpError(503); };
  v2(<ProgrammeResult attemptId="att-p1" />);
  const retry = await screen.findByRole('button', { name: 'Thử lại' });
  review = async () => programme();
  await act(async () => { fireEvent.click(retry); });
  expect(await screen.findByText('Đúng 1 trên 2 câu')).toBeTruthy();
});
