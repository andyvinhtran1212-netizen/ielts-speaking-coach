// The Writing room of the class exam opens with the question at 45% of a wide
// screen, so a Task 1 chart is readable before the learner drags anything. A
// narrow screen stacks the two parts and leaves the height to the answer.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('sitting=sit-1') }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
}));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.test' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

import { MockExamRunner } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';

const state = {
  sitting: {
    id: 'sit-1', user_id: 'learner-1', status: 'lrw_in_progress', writing_submitted_at: null,
    writing_submission: { task1: { text: '', submitted_at: null }, task2: { text: '', submitted_at: null } },
  },
  exam: { reading_title: 'Mock Exam 01', writing_minutes: 60, review_sla_days: 3 },
  exam_mode: 'sequential', assigned_skills: null, active_section: 'writing', collected_section: null,
  section_time_left_seconds: 1800, section_duration_seconds: 3600,
};

let narrow = false;
beforeEach(() => {
  narrow = false;
  localStorage.clear();
  const get = async () => structuredClone(state);
  const post = async () => ({});
  vi.stubGlobal('matchMedia', () => ({ matches: narrow, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('api', { get, getWith: get, post, postWith: post });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function questionShare() {
  render(<MockExamRunner />);
  return Number((await screen.findByRole('separator')).getAttribute('aria-valuenow'));
}

it.each([
  ['nothing', null, 45],
  ['unreadable text', 'wide', 45],
  ['60', '60', 60],
  ['10, below the limit', '10', 25],
  ['95, above the limit', '95', 75],
])('on a wide screen with %s saved', async (_label, saved, expected) => {
  if (saved !== null) localStorage.setItem('mock-writing-split', saved);
  expect(await questionShare()).toBe(expected);
});

it('on a narrow screen with nothing saved the question stays at 25%', async () => {
  narrow = true;
  expect(await questionShare()).toBe(25);
});
