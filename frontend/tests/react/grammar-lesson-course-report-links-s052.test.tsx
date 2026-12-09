import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { AssignedGrammarLesson } from '@/app/(authed)/course/grammar-lesson/workspace';
import { GrammarLessonFeedback } from '@/components/grammar-lesson-feedback';
import { fixLink } from '@/lib/fix-link-model.mjs';
import { renderReport } from '@/public/js/course-report.js';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('assignment_item=item-s052') }));
const auth = vi.hoisted(() => ({
  status: 'signed-in' as 'initial-loading' | 'signed-in' | 'signed-out',
  user: { id: 'learner-s052', email: null } as { id: string; email: string | null } | null,
}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  auth.status = 'signed-in';
  auth.user = { id: 'learner-s052', email: null };
});

it('renders completion next-step links and wrong-answer Wiki/quiz links in AssignedGrammarLesson', async () => {
  const completed = {
    assignment_item_id: 'item-s052',
    assignment_id: 'asg-s052',
    lesson_id: 'M30-B04',
    title: 'Articles',
    instructions: null,
    due_at: null,
    status: 'completed',
    can_submit: false,
    answered_count: 2,
    correct_count: 1,
    question_count: 2,
    attempt_id: 'att-s052',
    focus: 'Dùng mạo từ chính xác',
    article: { category: 'foundations', slug: 'articles', title: 'Articles' },
    questions: [
      {
        id: 'q1',
        prompt: 'Choose the right article.',
        options: ['a', 'an'],
        selected_index: 0,
        is_correct: false,
        correct_index: 1,
        explanation: 'Use an before a vowel sound.',
      },
      {
        id: 'q2',
        prompt: 'Second item.',
        options: ['a', 'the'],
        selected_index: 1,
        is_correct: true,
        correct_index: 1,
        explanation: 'Specific noun uses the.',
      },
    ],
  };

  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get: vi.fn(async () => completed) },
  });

  render(<AssignedGrammarLesson />);

  const next = await screen.findByLabelText('Bước tiếp theo');
  expect(within(next).getByRole('link', { name: 'Ôn lại bài Articles' }).getAttribute('href'))
    .toBe('/grammar/foundations/articles');
  expect(within(next).getByRole('link', { name: 'Luyện quiz ngữ pháp' }).getAttribute('href'))
    .toBe('/grammar/exercises');
  expect(within(next).getByRole('link', { name: '← Lớp của tôi' }).getAttribute('href'))
    .toBe('/course/assigned');

  const wrongFeedback = document.getElementById('feedback-q1')!;
  expect(within(wrongFeedback).getByRole('link', { name: 'Ôn lại bài Articles' }).getAttribute('href'))
    .toBe('/grammar/foundations/articles');
  expect(within(wrongFeedback).getByRole('link', { name: 'Luyện quiz ngữ pháp' }).getAttribute('href'))
    .toBe('/grammar/exercises');

  const rightFeedback = document.getElementById('feedback-q2')!;
  expect(within(rightFeedback).queryByRole('link')).toBeNull();
});

it('falls back to /grammar/search when lesson has no attached Wiki article, and hides learner links for educator feedback', async () => {
  const completedNoArticle = {
    assignment_item_id: 'item-s052',
    assignment_id: 'asg-s052',
    lesson_id: 'M30-B05',
    title: 'Relative Clauses',
    instructions: null,
    due_at: null,
    status: 'completed',
    can_submit: false,
    answered_count: 1,
    correct_count: 0,
    question_count: 1,
    attempt_id: 'att-s052-2',
    focus: 'Mệnh đề quan hệ',
    article: null,
    lesson_notes: 'Đọc lại ghi chú mệnh đề quan hệ.',
    questions: [
      {
        id: 'q1',
        prompt: 'Pick the pronoun.',
        options: ['which', 'who'],
        selected_index: 0,
        is_correct: false,
        correct_index: 1,
        explanation: 'Use who for people.',
      },
    ],
  };

  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get: vi.fn(async () => completedNoArticle) },
  });

  render(<AssignedGrammarLesson />);

  const next = await screen.findByLabelText('Bước tiếp theo');
  expect(within(next).getByRole('link', { name: 'Tìm bài trong Grammar Wiki' }).getAttribute('href'))
    .toBe('/grammar/search?q=Relative%20Clauses');

  cleanup();

  render(
    <GrammarLessonFeedback
      question={completedNoArticle.questions[0] as any}
      educator
      wikiHref="/grammar/search?q=Relative%20Clauses"
      quizHref="/grammar/exercises"
    />,
  );
  expect(screen.queryByRole('link')).toBeNull();
});

it('renders safe Grammar Wiki and quiz study links on weak axes in learner course-report.js (including locked state)', () => {
  const host = document.createElement('div');
  host.innerHTML = renderReport(
    {
      locked: true,
      threshold: 75,
      totals: { answered: 4, correct: 1 },
      questions: [
        { item_key: 'articles', is_correct: false },
        { item_key: 'articles', is_correct: false },
        { item_key: 'chia động từ', is_correct: false },
        { item_key: 'chia động từ', is_correct: false },
      ],
    },
    {
      learner: true,
      verdict: { pct: 25, passed: false },
      resolveAxisLink: (axis: string) => fixLink({ title: axis, code: axis }),
    },
  );

  const links = Array.from(host.querySelectorAll<HTMLAnchorElement>('.cr-axis-link'));
  const hrefs = links.map((a) => a.getAttribute('href'));
  expect(hrefs).toContain('/grammar/error-clinic/article-errors');
  expect(hrefs).toContain(`/grammar/search?q=${encodeURIComponent('chia động từ')}`);
  expect(hrefs).toContain('/grammar/exercises');

  // Unsafe external or backslash-prefixed resolver values fall back to safe internal Wiki search.
  for (const unsafeHref of ['https://evil.example/phish', '/\\evil.example']) {
    const safeHost = document.createElement('div');
    safeHost.innerHTML = renderReport(
      {
        totals: { answered: 2, correct: 0 },
        questions: [
          { item_key: 'tense', is_correct: false, prompt: 'p1', picked: 0, picked_text: 'A', answer: 1, answer_text: 'B' },
          { item_key: 'tense', is_correct: false, prompt: 'p2', picked: 0, picked_text: 'A', answer: 1, answer_text: 'B' },
        ],
      },
      {
        learner: true,
        resolveAxisLink: () => ({ href: unsafeHref, label: 'Bad' }),
      },
    );
    const safeLinks = Array.from(safeHost.querySelectorAll<HTMLAnchorElement>('.cr-axis-link')).map((a) => a.getAttribute('href'));
    expect(safeLinks).not.toContain(unsafeHref);
    expect(safeLinks).toContain('/grammar/search?q=tense');
  }
});
