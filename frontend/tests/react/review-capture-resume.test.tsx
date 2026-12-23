// REVIEW-CAPTURE-RESUME-1 (D-757): submitted but the confidence step is still owed → the review page shows that step,
// then the review. Old page and new page.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';
import { ReadingReviewWorkspace } from '@/app/(reading-review)/reading/review/reading-review-workspace';
import { REVIEW_V2_ON, ReviewV2Context } from '@/components/review-v2/review-v2-context';

const auth = vi.hoisted(() => ({ value: {} as any }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth.value }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));

const signedIn = (id: string) => ({ status: 'signed-in', user: { id, email: 'hv@example.test' } });
const NOT_SUBMITTED = /^Bài làm này chưa nộp/;
const STATES = [{ question_number: 1, blank: false }, { question_number: 2, blank: true }];
const owed = (states: unknown = STATES, attemptId = 'att-1') => Object.assign(new Error('Hãy hoàn tất confidence'), {
  status: 409, code: 'capture_required', detail: { code: 'capture_required', attempt_id: attemptId, question_states: states },
});
const body = (skill: string) => ({
  attempt_id: 'att-1', status: 'submitted', test_id: 'T1', title: 'Loaded test', score: 1, max_score: 2, band_estimate: null,
  ...(skill === 'reading'
    ? { skill_breakdown: {}, my_flagged_q_nums: [], passages: [{ passage_order: 1, title: 'Source', body_markdown: 'Text.' }] }
    : { audio_url: '/a.mp3', sections: [{ section_num: 1, transcript: 'Hello.' }] }),
  review: [
    { q_num: 1, passage_order: 1, correct: false, user_answer: 'A', expected: 'B', prompt: 'One', solution: {} },
    { q_num: 2, passage_order: 1, correct: true, user_answer: 'C', expected: 'C', prompt: 'Two', solution: {} },
  ],
});

let review: () => Promise<unknown>;
let reads = 0;
let post: ReturnType<typeof vi.fn>;
beforeEach(() => {
  auth.value = signedIn('u1');
  reads = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  post = vi.fn(async () => ({ result: { score: 40 } }));
  const getWith = vi.fn(async (path: string) => {
    if (path.startsWith('/api/review-notes')) return { notes: [] };
    if (path.endsWith('/review')) { reads += 1; return structuredClone(await review()); }
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patchWith: vi.fn(), postWith: vi.fn(), post } });
  Object.defineProperty(window, 'renderMarkdown', { configurable: true, value: (text: string) => `<p>${text}</p>` });
  Object.defineProperty(window, 'AverFeedback', { configurable: true, value: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() } });
  Element.prototype.scrollIntoView = vi.fn();
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.load = vi.fn();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); window.history.replaceState(null, '', '/'); });

const form = () => screen.queryByRole('heading', { name: 'Rate your confidence' });
const rateAll = () => {
  fireEvent.click(screen.getAllByRole('button', { name: '4: Fairly sure' })[0]);
  fireEvent.click(screen.getAllByRole('button', { name: '1: Guessed' })[1]);
};
const saveButton = () => screen.getByRole('button', { name: 'Save and view review' });

describe.each([['listening', ListeningReviewWorkspace], ['reading', ReadingReviewWorkspace]] as const)('%s', (skill, Workspace) => {
  describe.each([['old page', false], ['new page', true]] as const)('%s', (_name, isNew) => {
    // The new page's shell owns <main> and the page's h1.
    const tree = () => (isNew
      ? <ReviewV2Context.Provider value={REVIEW_V2_ON}><main><Workspace /></main></ReviewV2Context.Provider> : <Workspace />);
    const open = () => { window.history.replaceState(null, '', `/${skill}/review?attempt_id=att-1`); return render(tree()); };

    it('shows the form, saves it, then reads the review again', async () => {
      review = async () => { throw owed(); };
      open();
      await waitFor(() => expect(form()).toBeTruthy());
      expect(document.querySelectorAll('main')).toHaveLength(1);
      expect(document.querySelectorAll('h1')).toHaveLength(1);
      expect(screen.queryByText(NOT_SUBMITTED)).toBeNull();
      expect(document.querySelectorAll('fieldset')).toHaveLength(2);

      // A failed save keeps the choices.
      rateAll();
      post.mockRejectedValueOnce(new Error('offline'));
      fireEvent.click(saveButton());
      await screen.findByRole('alert');
      expect(screen.getAllByRole('button', { pressed: true })).toHaveLength(2);

      review = async () => body(skill);
      fireEvent.click(saveButton());
      await screen.findByText('Loaded test');
      expect(form()).toBeNull();
      expect(reads).toBe(2);
      expect(post).toHaveBeenLastCalledWith(`/api/mock-corrections/${skill}/attempts/att-1/post-test-capture`, {
        items: [{ question_number: 1, confidence: 4, self_attribution: [] }, { question_number: 2, confidence: 1, self_attribution: [] }],
      });
    });

    it('keeps the old sentence for an attempt that is not submitted', async () => {
      review = async () => { throw Object.assign(new Error('Chưa có chữa bài'), { status: 409, detail: 'Chưa có chữa bài' }); };
      open();
      await screen.findByText(NOT_SUBMITTED);
      expect(form()).toBeNull();
      expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
    });

    it.each([['no questions', () => owed([])], ['another attempt', () => owed(STATES, 'att-2')], ['a broken row', () => owed([{ blank: true }])]])(
      '%s: an error that can be loaded again, never an empty form', async (_case, failure) => {
        review = async () => { throw failure(); };
        open();
        await screen.findByText('Không tải được chữa bài. Vui lòng thử lại.');
        expect(form()).toBeNull();
        expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
      });

    it('drops the form, and a save still in flight, when the account changes', async () => {
      review = async () => { throw owed(); };
      const view = open();
      await waitFor(() => expect(form()).toBeTruthy());
      rateAll();
      let saved!: (value: unknown) => void;
      post.mockImplementationOnce(() => new Promise((resolve) => { saved = resolve; }));
      fireEvent.click(saveButton());
      review = () => new Promise(() => {});
      auth.value = signedIn('u2');
      view.rerender(tree());
      expect(form()).toBeNull();
      await waitFor(() => expect(reads).toBe(2));
      saved({});
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(reads).toBe(2);
    });
  });
});
