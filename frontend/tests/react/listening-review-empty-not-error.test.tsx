/**
 * LIS-REVIEW-EMPTY-NOT-ERROR-1 (backlog 363): a Listening review with no
 * question shows the empty state instead of "Không tải được chữa bài", and a
 * review whose grading data does not hold together says so, without the
 * retry wording and without "báo giáo viên" for staff.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';
import { listeningReviewDataMismatchMessage, normalizeListeningReview } from '@/lib/listening-review-model.mjs';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'review-owner' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const ATTEMPT = 'd2620000-0000-4000-8000-000000000801';
const LEARNER_MESSAGE = 'Bài làm này có dữ liệu chấm chưa khớp nên chưa hiện được chữa bài. Bạn báo giáo viên nhé.';
const STAFF_MESSAGE = 'Bài làm này có dữ liệu chấm chưa khớp nên chưa hiện được chữa bài.';

function payload(overrides: Record<string, unknown> = {}) {
  return {
    attempt_id: ATTEMPT,
    test_id: 'LISTENING-1',
    title: 'Listening test',
    status: 'submitted',
    score: 1,
    max_score: 2,
    sections: [{ section_num: 1, transcript: 'Hello.' }],
    review: [
      { q_num: 1, correct: false, user_answer: 'A', expected: 'B', solution: {} },
      { q_num: 2, correct: true, user_answer: 'C', expected: 'C', solution: {} },
    ],
    ...overrides,
  };
}

let getWith: ReturnType<typeof vi.fn>;
function open(search: string, answer: () => Promise<unknown>) {
  window.history.replaceState(null, '', `/listening/review?${search}`);
  getWith = vi.fn(answer);
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });
  return render(<ListeningReviewWorkspace />);
}

beforeEach(() => {
  Object.defineProperty(window, 'AverFeedback', { configurable: true, value: {
    attachCardFlag: vi.fn(), mountSurvey: vi.fn(),
  } });
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); window.history.replaceState(null, '', '/'); });

describe('LIS-REVIEW-EMPTY-NOT-ERROR-1 — normalizer', () => {
  it('accepts a review with no question whatever its stale aggregate (seeded 8/0)', () => {
    const data = normalizeListeningReview(payload({ score: 8, max_score: 0, review: [] }));
    expect(data.review).toEqual([]);
    expect(data.score).toBe(8);
  });

  it('still rejects a score above the maximum when there are questions', () => {
    expect(() => normalizeListeningReview(payload({ score: 3, max_score: 2 })))
      .toThrow('invalid-listening-review-score');
  });

  it('keeps the status and section checks for an empty review', () => {
    expect(() => normalizeListeningReview(payload({ review: [], status: 'in_progress' })))
      .toThrow('invalid-listening-review-status');
    expect(() => normalizeListeningReview(payload({ review: [], sections: [null] })))
      .toThrow('invalid-listening-review-section');
  });

  it('words only the three grading-data errors', () => {
    for (const code of ['invalid-listening-review-score', 'invalid-listening-review-item', 'invalid-listening-review-section']) {
      expect(listeningReviewDataMismatchMessage(new Error(code))).toBe(LEARNER_MESSAGE);
      expect(listeningReviewDataMismatchMessage(new Error(code), { staff: true })).toBe(STAFF_MESSAGE);
    }
    for (const other of [new Error('invalid-listening-review'), new Error('invalid-listening-review-status'),
      new Error('Failed to fetch'), Object.assign(new Error('boom'), { status: 500 }), 'invalid-listening-review-score', null]) {
      expect(listeningReviewDataMismatchMessage(other)).toBeNull();
    }
  });
});

describe('LIS-REVIEW-EMPTY-NOT-ERROR-1 — review page', () => {
  // LIS-REVIEW-EMPTY-COPY-1 (D-400): the attempt exists, so the empty state
  // no longer says it was not found.
  it('shows the empty state, not an error, for the seeded 8/0 attempt with no question', async () => {
    open(`attempt_id=${ATTEMPT}`, async () => payload({ score: 8, max_score: 0, review: [] }));
    expect(await screen.findByText('Bài làm này chưa có câu nào để chữa.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.body.textContent).not.toContain('Không tải được chữa bài');
    expect(document.body.textContent).not.toContain('Không tìm thấy bài làm để chữa.');
  });

  it('keeps "not found" for an attempt the server does not have (404)', async () => {
    open(`attempt_id=${ATTEMPT}`, async () => { throw Object.assign(new Error('Not found'), { status: 404 }); });
    expect(await screen.findByText('Không tìm thấy bài làm để chữa.')).toBeTruthy();
    expect(document.body.textContent).not.toContain('Bài làm này chưa có câu nào để chữa.');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('tells the learner the grading data does not match, with no retry wording', async () => {
    open(`attempt_id=${ATTEMPT}`, async () => payload({ score: 3, max_score: 2 }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(LEARNER_MESSAGE);
    expect(alert.textContent).not.toMatch(/thử lại/i);
  });

  it('gives staff the neutral sentence', async () => {
    open(`attempt_id=${ATTEMPT}&from=admin`, async () => payload({ score: 3, max_score: 2 }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(STAFF_MESSAGE);
    expect(alert.textContent).not.toContain('báo giáo viên');
  });

  it('keeps the old message for a malformed payload and for a network or server failure', async () => {
    open(`attempt_id=${ATTEMPT}`, async () => null);
    expect((await screen.findByRole('alert')).textContent).toContain('Không tải được chữa bài. Vui lòng thử lại.');
    cleanup();

    open(`attempt_id=${ATTEMPT}`, async () => { throw new TypeError('Failed to fetch'); });
    expect((await screen.findByRole('alert')).textContent).toContain('Không tải được chữa bài. Vui lòng thử lại.');
    cleanup();

    open(`attempt_id=${ATTEMPT}`, async () => { throw Object.assign(new Error('Server error'), { status: 500 }); });
    expect((await screen.findByRole('alert')).textContent).toContain('Không tải được chữa bài. Vui lòng thử lại.');
  });
});
