import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  MAX_PRIOR_WRITING_ESSAYS,
  buildLearnerWritingContextView,
  learnerRefForDetail,
  learnerWritingAttemptsPath,
  learnerWritingProfileHref,
  shouldShowLearnerWritingContext,
} from '../lib/admin-writing-learner-context-model.mjs';

describe('WRITING-GRADE-LEARNER-CONTEXT-1 pure model (#229 / D-252)', () => {
  test('visibility guard hides block on blind grading, mock sitting, or missing student.id', () => {
    const base = {
      id: 'essay-1',
      blind_grading_active: false,
      sitting_id: null,
      student: { id: 'stu-101', full_name: 'Học viên A' },
    };
    assert.equal(shouldShowLearnerWritingContext(base), true);
    assert.equal(shouldShowLearnerWritingContext({ ...base, blind_grading_active: true }), false);
    assert.equal(shouldShowLearnerWritingContext({ ...base, sitting_id: 'sit-99' }), false);
    assert.equal(shouldShowLearnerWritingContext({ ...base, student: { full_name: 'No ID' } }), false);
    assert.equal(shouldShowLearnerWritingContext(null), false);
  });

  test('builds s-<student.id> ref, attempts endpoint, and liveHref-wrapped profileHref', () => {
    const detail = { id: 'essay-1', sitting_id: null, student: { id: '11111111-2222-3333-4444-555555555555' } };
    const ref = learnerRefForDetail(detail);
    assert.equal(ref, 's-11111111-2222-3333-4444-555555555555');
    assert.equal(
      learnerWritingAttemptsPath(detail),
      '/admin/learners/s-11111111-2222-3333-4444-555555555555/attempts?skill=writing',
    );
    assert.equal(
      learnerWritingProfileHref(ref),
      '/admin/learners/s-11111111-2222-3333-4444-555555555555',
    );
    assert.equal(
      learnerWritingProfileHref(ref, { resolveLiveHref: () => null }),
      null,
    );
  });

  test('marks first essay when only current essay or 0 prior essays exist', () => {
    const out = buildLearnerWritingContextView(
      {
        items: [
          {
            skill: 'writing',
            kind: 'essay',
            id: 'essay-current',
            title: 'Writing Task 2',
            state: 'submitted',
            result_text: null,
            submitted_at: '2026-12-15T10:00:00Z',
            open_href: '/admin/writing/grade?essay_id=essay-current',
          },
        ],
        next_cursor: null,
        writing_repeated_errors: null,
        weak_grammar_groups: null,
        sources_failed: [],
      },
      { currentEssayId: 'essay-current', learnerRef: 's-stu-1' },
    );
    assert.equal(out.ok, true);
    if (!out.ok) return;
    assert.equal(out.isFirstEssay, true);
    assert.equal(out.totalPriorCount, 0);
    assert.deepEqual(out.priorEssays, []);
    assert.match(out.summaryText, /Bài đầu tiên/);
  });

  test('handles 1 prior essay without band and formats date in Asia/Ho_Chi_Minh', () => {
    const out = buildLearnerWritingContextView(
      {
        items: [
          {
            skill: 'writing',
            kind: 'essay',
            id: 'essay-prev-1',
            title: 'Writing Task 1 (Academic)',
            state: 'submitted',
            result_text: null,
            // 2026-12-15 22:30 UTC == 16/12/2026 05:30 ICT
            submitted_at: '2026-12-15T22:30:00Z',
            open_href: '/admin/writing/grade?essay_id=essay-prev-1',
          },
        ],
        writing_repeated_errors: null,
        sources_failed: [],
      },
      { currentEssayId: 'essay-current', learnerRef: 's-stu-1', resolveLiveHref: () => null },
    );
    assert.equal(out.ok, true);
    if (!out.ok) return;
    assert.equal(out.isFirstEssay, false);
    assert.equal(out.profileHref, null);
    assert.equal(out.priorEssays.length, 1);
    assert.deepEqual(out.priorEssays[0], {
      id: 'essay-prev-1',
      dateLabel: '16/12/2026',
      taskLabel: 'Writing Task 1 (Academic)',
      state: 'submitted',
      stateLabel: 'Chờ trả bài',
      bandText: null,
      openHref: '/admin/writing/grade?essay_id=essay-prev-1',
    });
  });

  test('excludes current essay, caps >=4 prior essays to 3, and keeps raw repeated errors', () => {
    const items = [
      { skill: 'writing', id: 'essay-current', title: 'Writing Task 2', state: 'submitted', result_text: null, submitted_at: '2026-12-16T01:00:00Z', open_href: '/admin/writing/grade?essay_id=essay-current' },
      { skill: 'writing', id: 'e-1', title: 'Writing Task 2', state: 'done', result_text: 'Band 7.0', submitted_at: '2026-12-14T08:00:00Z', open_href: '/admin/writing/grade?essay_id=e-1' },
      { skill: 'writing', id: 'e-2', title: 'Writing Task 1 (General)', state: 'done', result_text: 'Band 6.5', submitted_at: '2026-12-12T08:00:00Z', open_href: '/admin/writing/grade?essay_id=e-2' },
      { skill: 'writing', id: 'e-3', title: 'Writing Task 2', state: 'failed', result_text: null, submitted_at: '2026-12-10T08:00:00Z', open_href: '//evil.example/phish' },
      { skill: 'writing', id: 'e-4', title: 'Writing Task 2', state: 'done', result_text: 'Band 6.0', submitted_at: '2026-12-08T08:00:00Z', open_href: '/admin/writing/grade?essay_id=e-4' },
    ];
    const out = buildLearnerWritingContextView(
      {
        items,
        writing_repeated_errors: [
          { mistake_type: 'Subject-Verb Agreement', count: 3, criterion: 'Grammatical Range & Accuracy' },
          { mistake_type: 'Article Usage', count: 2, criterion: null },
        ],
        sources_failed: [],
      },
      { currentEssayId: 'essay-current', learnerRef: 's-stu-1' },
    );
    assert.equal(out.ok, true);
    if (!out.ok) return;
    assert.equal(out.totalPriorCount, 4);
    assert.equal(out.priorEssays.length, MAX_PRIOR_WRITING_ESSAYS);
    assert.deepEqual(
      out.priorEssays.map((r) => r.id),
      ['e-1', 'e-2', 'e-3'],
    );
    assert.equal(out.priorEssays[0].bandText, 'Band 7.0');
    assert.equal(out.priorEssays[2].bandText, null);
    assert.equal(out.priorEssays[2].openHref, null);
    assert.deepEqual(out.repeatedErrors, [
      { mistakeType: 'Subject-Verb Agreement', criterion: 'Grammatical Range & Accuracy', count: 3 },
      { mistakeType: 'Article Usage', criterion: null, count: 2 },
    ]);
  });

  test('fails closed when writing source failed or payload is malformed', () => {
    const failedSource = buildLearnerWritingContextView(
      { items: [], writing_repeated_errors: null, sources_failed: ['writing'] },
      { currentEssayId: 'e-1', learnerRef: 's-stu-1' },
    );
    assert.equal(failedSource.ok, false);
    assert.equal(buildLearnerWritingContextView(null).ok, false);
    assert.equal(buildLearnerWritingContextView({}).ok, false);
  });

  test('filters strictly before current submitted_at (from detail or matched item) and shows "Chưa có bài trước..." when only current + newer essays exist', () => {
    const threeItems = [
      {
        skill: 'writing',
        id: 'essay-after',
        title: 'Writing Task 2',
        state: 'done',
        result_text: 'Band 7.5',
        submitted_at: '2026-12-16T08:00:00.000000Z',
        open_href: '/admin/writing/grade?essay_id=essay-after',
      },
      {
        skill: 'writing',
        id: 'essay-current',
        title: 'Writing Task 2',
        state: 'submitted',
        result_text: null,
        submitted_at: '2026-12-09T08:00:00.000000Z',
        open_href: '/admin/writing/grade?essay_id=essay-current',
      },
      {
        skill: 'writing',
        id: 'essay-before',
        title: 'Writing Task 1 (Academic)',
        state: 'done',
        result_text: 'Band 6.0',
        submitted_at: '2026-12-02T08:00:00.000000Z',
        open_href: '/admin/writing/grade?essay_id=essay-before',
      },
    ];

    // (a) Explicit currentSubmittedAt from detail.created_at (+00:00 offset)
    const withDetailTs = buildLearnerWritingContextView(
      { items: threeItems, next_cursor: null, writing_repeated_errors: null, sources_failed: [] },
      {
        currentEssayId: 'essay-current',
        currentSubmittedAt: '2026-12-09T08:00:00+00:00',
        learnerRef: 's-stu-1',
      },
    );
    assert.equal(withDetailTs.ok, true);
    if (!withDetailTs.ok) return;
    assert.equal(withDetailTs.isFirstEssay, false);
    assert.equal(withDetailTs.totalPriorCount, 1);
    assert.deepEqual(withDetailTs.priorEssays.map((row) => row.id), ['essay-before']);
    assert.equal(withDetailTs.summaryText, '1 bài trước');

    // (b) Fallback to matching currentEssayId in payload.items when currentSubmittedAt is omitted
    const withMatchedItemTs = buildLearnerWritingContextView(
      { items: threeItems, next_cursor: null, writing_repeated_errors: null, sources_failed: [] },
      { currentEssayId: 'essay-current', learnerRef: 's-stu-1' },
    );
    assert.equal(withMatchedItemTs.ok, true);
    if (!withMatchedItemTs.ok) return;
    assert.deepEqual(withMatchedItemTs.priorEssays.map((row) => row.id), ['essay-before']);

    // (c) Only current + after exist -> excludes after and reports "Chưa có bài trước..." (NOT first essay!)
    const onlyCurrentAndAfter = buildLearnerWritingContextView(
      {
        items: threeItems.slice(0, 2),
        next_cursor: null,
        writing_repeated_errors: null,
        sources_failed: [],
      },
      {
        currentEssayId: 'essay-current',
        currentSubmittedAt: '2026-12-09T08:00:00Z',
        learnerRef: 's-stu-1',
      },
    );
    assert.equal(onlyCurrentAndAfter.ok, true);
    if (!onlyCurrentAndAfter.ok) return;
    assert.equal(onlyCurrentAndAfter.isFirstEssay, false);
    assert.equal(onlyCurrentAndAfter.totalPriorCount, 0);
    assert.deepEqual(onlyCurrentAndAfter.priorEssays, []);
    assert.equal(onlyCurrentAndAfter.emptyMessage, 'Chưa có bài trước thời điểm nộp bài này.');
    assert.equal(onlyCurrentAndAfter.summaryText, 'Chưa có bài trước');
  });

  test('renders lower-bound 3/29+ count when payload.next_cursor indicates more pages', () => {
    const items = [
      {
        skill: 'writing',
        id: 'essay-current',
        title: 'Writing Task 2',
        state: 'submitted',
        result_text: null,
        submitted_at: '2026-12-30T10:00:00Z',
        open_href: '/admin/writing/grade?essay_id=essay-current',
      },
      ...Array.from({ length: 29 }, (_, idx) => {
        const day = String(29 - idx).padStart(2, '0');
        return {
          skill: 'writing',
          id: `prior-${idx + 1}`,
          title: 'Writing Task 2',
          state: 'done',
          result_text: 'Band 6.5',
          submitted_at: `2026-12-${day}T08:00:00Z`,
          open_href: `/admin/writing/grade?essay_id=prior-${idx + 1}`,
        };
      }),
    ];

    const out = buildLearnerWritingContextView(
      {
        items,
        next_cursor: 'eyJhdCI6IjIwMjYtMTItMDFUMDg6MDA6MDBaIn0=',
        writing_repeated_errors: null,
        sources_failed: [],
      },
      {
        currentEssayId: 'essay-current',
        currentSubmittedAt: '2026-12-30T10:00:00Z',
        learnerRef: 's-stu-1',
      },
    );
    assert.equal(out.ok, true);
    if (!out.ok) return;
    assert.equal(out.hasMore, true);
    assert.equal(out.totalPriorCount, 29);
    assert.equal(out.priorEssays.length, MAX_PRIOR_WRITING_ESSAYS);
    assert.equal(out.summaryText, '3/29+ bài trước');
  });
});
