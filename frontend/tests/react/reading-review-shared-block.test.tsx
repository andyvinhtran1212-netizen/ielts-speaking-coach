// Mục 983 READING-REVIEW-SHARED-BLOCK-1 on the page: a later question of a group shows the group's block, bank and diagram.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const v2 = vi.hoisted(() => ({ enabled: false }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'review-owner' } }) }));
vi.mock('@/components/ui/shell/learner-sections', () => ({ liveHref: ({ href }: { href: string }) => href }));
vi.mock('@/components/review-v2/review-v2-context', async (load) => ({
  ...(await load<typeof import('@/components/review-v2/review-v2-context')>()), useReviewV2: () => v2,
}));

import { ReadingReviewWorkspace } from '@/app/(reading-review)/reading/review/reading-review-workspace';

const SOLUTION = { steps: 'Tìm từ khoá.' };
const question = (q_num: number, question_type: string, rest: Record<string, unknown> = {}) => ({
  q_num, question_type, passage_order: 1, correct: false, user_answer: '', expected: 'E', prompt: '(see summary above)',
  question_context: { template: null, options: null }, ...rest,
});
// Invented questions, for this test only.
const PAPER = {
  attempt_id: 'attempt-shared', test_id: 'RD-1', title: 'Shared block', status: 'submitted', module: 'academic',
  retry_allowed: true, score: 0, max_score: 5,
  passages: [{ passage_order: 1, title: 'Farm', body_markdown: 'Seeds sit in plugs.' }],
  review: [
    question(27, 'summary_completion', { question_context: {
      template: { summary_text: 'About {{27}} harvests a year. Seeds go into {{28}} plugs.' },
      options: [{ label: 'C', text: 'twenty' }, { label: 'E', text: 'rockwool' }],
    } }),
    question(28, 'summary_completion', { user_answer: 'C' }),
    question(29, 'diagram_label_completion', { prompt: 'Label P', expected: 'pump', question_context: { image_url: '/farm.png', image_alt: 'Farm plan' } }),
    question(30, 'diagram_label_completion', { prompt: 'Label Q', expected: 'tray' }),
  ],
};
const install = (payload: unknown) => {
  const getWith = vi.fn(async (path: string) => (path.includes('/review') && !path.startsWith('/api/review-notes') ? payload : { items: [], notes: [] }));
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, postWith: vi.fn(async () => ({ items: [] })) } });
};
const card = (q: number) => document.querySelector(`#reading-review-q-${q}`) as HTMLElement;

beforeEach(() => {
  window.history.replaceState(null, '', '/reading/review?attempt_id=attempt-shared');
  Element.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(window, 'AverFeedback', { configurable: true, value: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() } });
  (window as any).renderMarkdown = (source: string) => `<p>${source}</p>`;
});
afterEach(() => { cleanup(); v2.enabled = false; window.history.replaceState(null, '', '/'); });

it.each([['old page', false], ['new page', true]])('%s: a later question shows the summary, the word behind its letter and the diagram', async (_name, enabled) => {
  v2.enabled = enabled;
  install(PAPER);
  render(<ReadingReviewWorkspace />);
  await screen.findByRole('button', { name: /^Câu 28 — / });
  expect(document.body.textContent).not.toMatch(/see summary above/i);
  const second = within(card(28));
  expect(second.getByText('Chỗ trống 28 trong đoạn chung.')).toBeTruthy();
  expect(second.getByLabelText('Chỗ trống câu 28')).toBeTruthy();
  expect(second.getByText('— rockwool')).toBeTruthy();
  expect(second.getByText('— twenty')).toBeTruthy();
  expect(within(card(30)).getByRole('img', { name: 'Farm plan' }).getAttribute('src')).toBe('/farm.png');
});

it('a folded card with a solution still names its gap, and shows the summary once opened', async () => {
  install({ ...PAPER, review: PAPER.review.map((item) => ({ ...item, solution: SOLUTION })) });
  render(<ReadingReviewWorkspace />);
  await screen.findByRole('button', { name: /^Câu 28 — / });
  const second = within(card(28));
  expect(second.getByText('Chỗ trống 28 trong đoạn chung.')).toBeTruthy();
  expect(second.queryByLabelText('Chỗ trống câu 28')).toBeNull();
  fireEvent.click(second.getByText('Xem lời giải'));
  expect(second.getByLabelText('Chỗ trống câu 28')).toBeTruthy();
});

it('trying again: the summary is there, the words are choices, and the answer stays hidden', async () => {
  install({ ...PAPER, review: PAPER.review.map((item) => ({ ...item, solution: SOLUTION })) });
  render(<ReadingReviewWorkspace />);
  fireEvent.click(await screen.findByRole('button', { name: 'Thử lại câu sai trước' }));
  const second = within(card(28));
  expect(second.getByLabelText('Chỗ trống câu 28')).toBeTruthy();
  expect(second.getAllByRole('radio')).toHaveLength(2);
  expect(second.queryByText('Đáp án')).toBeNull();
  expect(second.queryByText('— rockwool')).toBeNull();
});
