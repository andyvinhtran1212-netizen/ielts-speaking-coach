import { afterEach, describe, expect, it, vi } from 'vitest';

import { openClassAssignment } from '@/lib/class-assignment-open';
import { normalizeMyClassResponse } from '@/lib/my-class-model.mjs';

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
