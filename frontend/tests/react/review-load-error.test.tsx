// Mục 608 (READING-REVIEW-ERROR-COPY-1): a review that fails to load says so in one fixed sentence, and offers
// "Thử lại" only when loading again can help. Both skills, old page and new page.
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
const FIXED = 'Không tải được chữa bài. Vui lòng thử lại.';
const httpError = (status: number) => Object.assign(new Error('boom'), { status });
const body = (skill: string, title: string, extra = {}) => ({
  attempt_id: 'att-1', status: 'submitted', test_id: 'T1', title, score: 1, max_score: 2, band_estimate: null,
  ...(skill === 'reading'
    ? { skill_breakdown: {}, my_flagged_q_nums: [], passages: [{ passage_order: 1, title: 'Source', body_markdown: 'Text.' }] }
    : { audio_url: '/a.mp3', sections: [{ section_num: 1, transcript: 'Hello.' }] }),
  review: [
    { q_num: 1, passage_order: 1, correct: false, user_answer: 'A', expected: 'B', prompt: 'One', solution: {} },
    { q_num: 2, passage_order: 1, correct: true, user_answer: 'C', expected: 'C', prompt: 'Two', solution: {} },
  ],
  ...extra,
});

let review: () => Promise<unknown>;
let reads = 0;
beforeEach(() => {
  auth.value = signedIn('u1');
  reads = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const getWith = vi.fn(async (path: string) => {
    if (path.startsWith('/api/review-notes')) return { notes: [] };
    if (path.endsWith('/review')) { reads += 1; return structuredClone(await review()); }
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patchWith: vi.fn(), postWith: vi.fn(), post: vi.fn() } });
  Object.defineProperty(window, 'renderMarkdown', { configurable: true, value: (text: string) => `<p>${text}</p>` });
  Object.defineProperty(window, 'AverFeedback', { configurable: true, value: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() } });
  Element.prototype.scrollIntoView = vi.fn();
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.load = vi.fn();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); window.history.replaceState(null, '', '/'); });

const retryButton = () => screen.queryByRole('button', { name: 'Thử lại' });

describe.each([['reading', ReadingReviewWorkspace], ['listening', ListeningReviewWorkspace]] as const)('%s', (skill, Workspace) => {
  describe.each([['old page', false], ['new page', true]] as const)('%s', (_name, isNew) => {
    const tree = () => (isNew ? <ReviewV2Context.Provider value={REVIEW_V2_ON}><Workspace /></ReviewV2Context.Provider> : <Workspace />);
    const open = (search = '') => { window.history.replaceState(null, '', `/${skill}/review?attempt_id=att-1${search}`); return render(tree()); };

    it.each([['no network', () => new TypeError('Failed to fetch')], ['500', () => httpError(500)]])(
      '%s: the fixed sentence, then "Thử lại" loads the review', async (_case, failure) => {
        review = async () => { throw failure(); };
        open();
        const alert = await screen.findByRole('alert');
        expect(alert.querySelector('p')?.textContent).toBe(FIXED);
        expect(document.body.textContent).not.toMatch(/Failed to fetch|boom/);
        // The old page keeps its way back, after the button; the new page has it in its head.
        expect([...alert.querySelectorAll('a, button')].map((el) => el.tagName)).toEqual(isNew ? ['BUTTON'] : ['BUTTON', 'A']);

        let answer!: (value: unknown) => void;
        review = () => new Promise((resolve) => { answer = resolve; });
        const button = retryButton()!;
        fireEvent.click(button);
        fireEvent.click(button);
        expect(screen.queryByRole('alert')).toBeNull();
        expect(screen.getByText('Đang tải chữa bài…')).toBeTruthy();
        await waitFor(() => expect(reads).toBe(2));
        answer(body(skill, 'Loaded test'));
        expect((await screen.findAllByText('Loaded test')).length).toBeGreaterThan(0);
        expect(reads).toBe(2);
      });

    it.each([403, 409])('%i: no "Thử lại"', async (status) => {
      review = async () => { throw httpError(status); };
      open();
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).not.toContain('Không tải được');
      expect(retryButton()).toBeNull();
      expect(alert.querySelector('a') === null).toBe(isNew);
    });

    it('an account change during the retry drops the late answer', async () => {
      review = async () => { throw httpError(500); };
      const view = open();
      await screen.findByRole('alert');
      const answers: ((value: unknown) => void)[] = [];
      review = () => new Promise((resolve) => { answers.push(resolve); });
      fireEvent.click(retryButton()!);
      await waitFor(() => expect(answers).toHaveLength(1));
      auth.value = signedIn('u2');
      view.rerender(tree());
      await waitFor(() => expect(answers).toHaveLength(2));
      answers[1]!(body(skill, 'Second account'));
      await screen.findAllByText('Second account');
      answers[0]!(body(skill, 'First account'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.queryByText('First account')).toBeNull();
      expect(screen.getAllByText('Second account').length).toBeGreaterThan(0);
    });

    if (skill === 'reading') it('401 on an anonymous link: no "Thử lại"', async () => {
      auth.value = { status: 'signed-out', user: null };
      review = async () => { throw httpError(401); };
      open('&anon=anon-1');
      expect((await screen.findByRole('alert')).textContent).toContain('liên kết không còn hiệu lực');
      expect(retryButton()).toBeNull();
    });
    else it('grading data that does not match: no "Thử lại"', async () => {
      review = async () => body(skill, 'x', { score: 3 });
      open();
      expect((await screen.findByRole('alert')).textContent).toContain('dữ liệu chấm chưa khớp');
      expect(retryButton()).toBeNull();
    });
  });
});
