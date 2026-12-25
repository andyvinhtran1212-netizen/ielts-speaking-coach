// Item 1031 C: the mark an exam copy carries at the end of its title is for admins.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(window.location.search) }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.test' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('@/components/ui/shell/learner-sections', () => ({ liveHref: ({ href }: { href: string }) => href }));

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';
import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { ReadingReviewWorkspace } from '@/app/(reading-review)/reading/review/reading-review-workspace';
import { learnerPaperTitle } from '@/lib/learner-paper-title.mjs';
import { normalizeMockExamState } from '@/lib/mock-exam-model.mjs';

const MARK = '(bản riêng cho kỳ thi)';

describe('learnerPaperTitle', () => {
  it.each([
    ['Invented paper', 'Invented paper'],
    [`Invented paper ${MARK}`, 'Invented paper'],
    [`Invented paper ${MARK} ${MARK}`, 'Invented paper'],
    [`Invented paper ${MARK}  `, 'Invented paper'],
    // Only this mark, and only at the end.
    [`${MARK} Invented paper`, `${MARK} Invented paper`],
    ['Invented paper (bản 2)', 'Invented paper (bản 2)'],
    ['Invented paper bản riêng cho kỳ thi', 'Invented paper bản riêng cho kỳ thi'],
    [MARK, 'Reading Test'],
    [null, 'Reading Test'],
  ])('%s', (title, shown) => { expect(learnerPaperTitle(title, 'Reading Test')).toBe(shown); });
});

it('the mock exam page falls back to the name of the Reading paper without the mark', () => {
  const state = normalizeMockExamState({
    sitting: { id: 'sit-1', user_id: 'learner-1', status: 'registered', writing_submission: {} },
    exam: { reading_title: `Invented paper ${MARK}` }, exam_mode: 'sequential', active_section: 'not_started',
  }, 'sit-1');
  expect(state.exam.readingTitle).toBe('Invented paper');
});

const reading = {
  test_id: 'test-1', title: `Invented paper ${MARK}`, time_limit_minutes: 60, total_questions: 1,
  passages: [{ passage_order: 1, title: 'Passage one', body_markdown: 'Body' }],
  questions: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Who?' }],
};
const listening = {
  id: 'paper-a', title: `Invented paper ${MARK}`, test_type: 'mini', audio_url: 'https://fixture.test/audio.wav',
  sections: [{ section_num: 1, title: 'Part 1', exercises: [{ id: 'ex-a', payload: { variant: 'notes_completion', questions: [{ q_num: 1, prompt: 'Library' }] } }] }],
};
const review = {
  attempt_id: 'attempt-1', test_id: 'T-1', title: `Invented paper ${MARK}`, status: 'submitted', score: 0, max_score: 1, band_estimate: null,
  passages: [{ passage_order: 1, title: 'Passage one', body_markdown: 'Body' }],
  sections: [{ section_num: 1, title: 'Part 1', transcript: 'Speaker: sample.' }],
  review: [{ q_num: 1, correct: false, user_answer: 'a', expected: 'b', question_type: 'short_answer', passage_order: 1, section: '1', prompt: 'Who?' }],
};

const PAGES = [
  ['the Reading room', ReadingExamSession, '/reading/exam/session?test_id=test-1', '/reading/exam/session?admin_preview=1&test_id=test-1'],
  ['the Listening room', ListeningTestSession, '/listening/test/session?id=paper-a', '/listening/test/session?admin_preview=1&id=paper-a'],
  ['the Reading review', ReadingReviewWorkspace, '/reading/review?attempt_id=attempt-1&from=mock&sitting=sit-1', '/reading/review?attempt_id=attempt-1&from=admin'],
  ['the Listening review', ListeningReviewWorkspace, '/listening/review?attempt_id=attempt-1&from=mock&sitting=sit-1', '/listening/review?attempt_id=attempt-1&from=admin'],
] as const;

describe.each(PAGES)('%s', (_name, Page, learnerUrl, adminUrl) => {
  beforeEach(() => {
    localStorage.clear(); sessionStorage.clear();
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
    Element.prototype.scrollIntoView = vi.fn();
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const get = vi.fn(async (path: string) => {
      if (path.includes('/review-notes')) return { notes: [], items: [] };
      if (path.endsWith('/review')) return review;
      if (path.includes('/in-progress')) return { attempt: null };
      if (path.includes('/boot')) return { test: reading, in_progress: null };
      if (path.startsWith('/admin/reading')) return reading;
      if (path.includes('paper-a')) return listening;
      return { items: [] };
    });
    Object.assign(window, {
      __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: ['reading', 'listening'] },
      renderMarkdown: (text: string) => `<p>${text}</p>`,
      AverFeedback: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() },
      api: { get, getWith: get, post: vi.fn(async () => ({})), postWith: vi.fn(async () => ({ items: [] })), patchWith: vi.fn(async () => ({})) },
    });
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as any).__AVER_RUNTIME_CONFIG__; window.history.replaceState(null, '', '/'); });

  it('shows a learner the name alone', async () => {
    window.history.replaceState(null, '', learnerUrl);
    render(<Page />);
    expect((await screen.findAllByText(/Invented paper/)).length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain('bản riêng');
  });

  it('keeps the mark for an admin', async () => {
    window.history.replaceState(null, '', adminUrl);
    render(<Page />);
    expect((await screen.findAllByText((text) => text.includes(`Invented paper ${MARK}`))).length).toBeGreaterThan(0);
  });
});
