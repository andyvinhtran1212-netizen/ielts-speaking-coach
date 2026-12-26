import { afterEach, describe, expect, it, vi } from 'vitest';

import { openClassAssignment } from '@/lib/class-assignment-open';
import { normalizeClassAssignment, normalizeMyClassResponse } from '@/lib/my-class-model.mjs';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('CLASS-REVIEW-NEXT-WR-1 openClassAssignment Writing resultPath origin', () => {
  it('appends from=my-class only when opened from my-class', async () => {
    const parsed = normalizeMyClassResponse({
      has_class: true,
      class: { id: 'c1', name: 'IELTS', status: 'active' },
      classes: [{ id: 'c1', name: 'IELTS', status: 'active' }],
      assignments: [{
        item_id: 'w-ret-1',
        state: 'delivered',
        submitted_at: '2026-10-27T15:00:00Z',
        score: null,
        passed_at: null,
        course_action: null,
        writing_expected: false,
        is_late: false,
        is_missing: false,
        review_state: 'returned',
        band: 7.0,
        result_path: '/writing/result?essay_id=essay-ret-1',
        assignment: {
          id: 'w-ret-1',
          cohort_id: 'c1',
          title: 'Returned Task 2',
          skill: 'writing',
          instructions: null,
          due_at: '2026-10-27T16:00:00Z',
          content_config: {},
        },
      }],
      lessons: [],
      progress: { total: 1, submitted: 1, todo: 0, missing: 0, late: 0, on_time_pct: 100 },
    });
    const row = parsed!.assignments![0];

    const assigned: string[] = [];
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign: vi.fn((url: string) => assigned.push(url)) },
    });

    await openClassAssignment(row, { router: { push: () => {} }, isCurrent: () => true, from: 'my-class' });
    await openClassAssignment(row, { router: { push: () => {} }, isCurrent: () => true });

    expect(assigned).toEqual([
      '/writing/result?essay_id=essay-ret-1&from=my-class',
      '/writing/result?essay_id=essay-ret-1',
    ]);
  });
});

describe('ASSIGNED-WRITING-OPEN-EXACT-1 opens the assignment that was pressed', () => {
  const EXACT = '/writing/dashboard?view=all&assignment_id=';

  function writingRow(row: Record<string, unknown> = {}, assignment: Record<string, unknown> = {}) {
    const parsed = normalizeClassAssignment({
      item_id: 'give-1', state: 'assigned', submitted_at: null, score: null, passed_at: null,
      course_action: null, writing_expected: false, is_late: false, is_missing: false,
      review_state: 'not_submitted', band: null, result_path: null,
      ...row,
      assignment: {
        id: 'give-1', cohort_id: null, title: 'Fake Task 2', skill: 'writing',
        instructions: null, due_at: null, content_config: {}, ...assignment,
      },
    });
    if (!parsed) throw new Error('the row broke the contract');
    return parsed;
  }

  it.each([
    ['not submitted', writingRow(), `${EXACT}give-1`],
    ['overdue and still open', writingRow({ is_missing: true }), `${EXACT}give-1`],
    ['an id with special characters', writingRow({ item_id: 'a&b=c d' }, { id: 'a&b=c d' }), `${EXACT}a%26b%3Dc%20d`],
    ['submitted, not returned', writingRow({ submitted_at: '2026-12-20T03:00:00Z', review_state: 'submitted' }), '/writing/dashboard'],
    ['returned', writingRow({ submitted_at: '2026-12-20T03:00:00Z', review_state: 'returned', band: 6.5, result_path: '/writing/result?essay_id=e1' }), '/writing/result?essay_id=e1'],
    ['an old class-ledger row', writingRow({}, { id: 'ledger-1' }), '/writing/dashboard'],
  ])('%s', async (_name, row, destination) => {
    const assign = vi.fn();
    Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, assign } });
    await openClassAssignment(row, { router: { push: () => {} }, isCurrent: () => true });
    expect(assign.mock.calls).toEqual([[destination]]);
  });
});
