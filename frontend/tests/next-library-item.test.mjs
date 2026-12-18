import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  fetchListeningReviewNextSteps,
  fetchNextListeningTest,
  fetchNextReadingPractice,
  fetchNextReadingTest,
  listeningReviewNextStepsFromList,
  miniLessonTitle,
  nextListeningItemFromList,
  nextReadingItemFromList,
  nextReadingPracticeItemFromList,
} from '../lib/next-library-item.mjs';
import { examResultNextStepSummaryVi } from '../lib/exam-result-outcomes.mjs';

describe('nextReadingItemFromList / fetchNextReadingTest', () => {
  test('picks next full Reading test in API order and hides when at end', () => {
    const items = [
      { test_id: 'R-01', title: 'Reading Full 1' },
      { test_id: 'R-02', title: 'Reading Full 2' },
    ];
    assert.deepEqual(
      nextReadingItemFromList({ items, currentTestId: 'R-01', effectiveType: 'full', origin: 'full' }),
      {
        testId: 'R-02',
        title: 'Reading Full 2',
        href: '/core-player/launch?surface=reading_exam&test_id=R-02&from=full',
      },
    );
    assert.equal(nextReadingItemFromList({ items, currentTestId: 'R-02', effectiveType: 'full', origin: 'full' }), null);
  });

  test('orders mini Reading tests identically to reading-mini-test-behavior and strips test_id prefix', () => {
    const items = [
      { test_id: 'ILR-RDG-LSN-L02', title: 'ILR-RDG-LSN-L02 — Passage Two' },
      { test_id: 'ILR-RDG-DRL-02', title: 'ILR-RDG-DRL-02 — Matching' },
      { test_id: 'ILR-RDG-LSN-L01', title: 'ILR-RDG-LSN-L01 — Passage One' },
    ];
    assert.deepEqual(
      nextReadingItemFromList({ items, currentTestId: 'ILR-RDG-LSN-L01', effectiveType: 'mini', origin: 'mini' }),
      {
        testId: 'ILR-RDG-LSN-L02',
        title: 'Passage Two',
        href: '/core-player/launch?surface=reading_exam&test_id=ILR-RDG-LSN-L02&from=mini',
      },
    );
    assert.equal(
      nextReadingItemFromList({ items, currentTestId: 'ILR-RDG-LSN-L02', effectiveType: 'mini', origin: 'mini' })?.testId,
      'ILR-RDG-DRL-02',
    );
    assert.equal(nextReadingItemFromList({ items, currentTestId: 'ILR-RDG-DRL-02', effectiveType: 'mini', origin: 'mini' }), null);
  });

  test('fetchNextReadingTest paginates, fails closed on error, and skips mock/share/adminPreview/classItem', async () => {
    const page1 = Array.from({ length: 50 }, (_, index) => ({ test_id: `R-${index + 1}`, title: `Test ${index + 1}` }));
    const page2 = [{ test_id: 'R-51', title: 'Test 51' }];
    const calls = [];
    const next = await fetchNextReadingTest({
      currentTestId: 'R-50',
      from: 'full',
      fetchPage: async (url) => {
        calls.push(url);
        return url.includes('offset=0') ? { items: page1 } : { items: page2 };
      },
    });
    assert.equal(next?.testId, 'R-51');
    assert.equal(calls.length, 2);

    assert.equal(await fetchNextReadingTest({ currentTestId: 'R-1', from: 'mock', fetchPage: async () => { throw new Error('should not fetch'); } }), null);
    assert.equal(await fetchNextReadingTest({ currentTestId: 'R-1', share: 's1', fetchPage: async () => { throw new Error('should not fetch'); } }), null);
    assert.equal(await fetchNextReadingTest({ currentTestId: 'R-1', classItem: 'c1', fetchPage: async () => { throw new Error('should not fetch'); } }), null);
    assert.equal(await fetchNextReadingTest({ currentTestId: 'R-1', adminPreview: true, fetchPage: async () => { throw new Error('should not fetch'); } }), null);
    assert.equal(await fetchNextReadingTest({ currentTestId: 'R-1', fetchPage: async () => { throw new Error('network error'); } }), null);
  });
});

describe('nextListeningItemFromList / fetchNextListeningTest', () => {
  test('orders mini Listening tests naturally and returns core-player href', () => {
    const items = [
      { id: 'uuid-10', test_id: 'ILR-LSN-L10', title: 'Bài 10' },
      { id: 'uuid-2', test_id: 'ILR-LSN-L02', title: 'ILR-LSN-L02' },
    ];
    assert.deepEqual(
      nextListeningItemFromList({ items, currentId: 'uuid-2', effectiveType: 'mini', origin: 'mini' }),
      {
        id: 'uuid-10',
        title: 'Bài 10',
        href: '/core-player/launch?surface=listening_test&id=uuid-10&from=mini',
      },
    );
  });

  test('miniLessonTitle formats lesson, foundation, numbered test, and fallback titles without raw codes', () => {
    assert.equal(miniLessonTitle('ILR-LIS-LSN-L03'), 'Mini test · Bài 3');
    assert.equal(miniLessonTitle('ILR-LIS-FND-LESSON-L02'), 'Nền tảng · Mini test · Bài 2');
    assert.equal(miniLessonTitle('MN-1'), 'Mini test · Đề 1');
    assert.equal(miniLessonTitle('MINI-01'), 'Mini test · Đề 1');
    assert.equal(miniLessonTitle('ILR-LIS-CUSTOM'), 'Mini Listening Test');
    assert.equal(miniLessonTitle(''), 'Mini Listening Test');
    assert.equal(miniLessonTitle(null), 'Mini Listening Test');
    assert.notEqual(miniLessonTitle('MN-1'), miniLessonTitle('ILR-LIS-LSN-L01'));
  });

  test('orders practice tests by practice_group and trap-group size, returning /listening/practice-run link', () => {
    const items = [
      { id: 'p-trap-b1', practice_group: 'trap', trap: 'Distractor', title: 'Distractor 1' },
      { id: 'p-trap-a1', practice_group: 'trap', trap: 'Numbers', title: 'Numbers 1' },
      { id: 'p-trap-a2', practice_group: 'trap', trap: 'Numbers', title: 'Numbers 2' },
      { id: 'p-sec-1', practice_group: 'section', trap: null, title: 'Section 1' },
    ];
    // Numbers group has 2 items (sorted before Distractor which has 1 item)
    assert.deepEqual(
      nextListeningItemFromList({ items, currentId: 'p-trap-a2', effectiveType: 'practice', origin: 'practice' }),
      {
        id: 'p-trap-b1',
        title: 'Distractor 1',
        href: '/listening/practice-run?id=p-trap-b1',
      },
    );
    // Last item in 'trap' does not spill into 'section'
    assert.equal(nextListeningItemFromList({ items, currentId: 'p-trap-b1', effectiveType: 'practice', origin: 'practice' }), null);
  });

  test('scopes drill tests to the same drill_type sorted by level/task', () => {
    const items = [
      { id: 'd-2', test_id: 'D2', drill_type: 'map', level: 'L2', task: 'T1', title: 'Map — Town Centre' },
      { id: 'd-1', test_id: 'D1', drill_type: 'map', level: 'L1', task: 'T1', title: 'Map — Park' },
      { id: 'd-other', test_id: 'D3', drill_type: 'form', level: 'L3', task: 'T1', title: 'Form — Club' },
    ];
    assert.deepEqual(
      nextListeningItemFromList({ items, currentId: 'd-1', effectiveType: 'drill', origin: 'drill' }),
      {
        id: 'd-2',
        title: 'Town Centre',
        href: '/core-player/launch?surface=listening_test&id=d-2&from=drill',
      },
    );
    assert.equal(nextListeningItemFromList({ items, currentId: 'd-2', effectiveType: 'drill', origin: 'drill' }), null);
  });
});

describe('examResultNextStepSummaryVi', () => {
  test('formats Vietnamese counts and fallback', () => {
    assert.equal(examResultNextStepSummaryVi({ incorrect: 2, unanswered: 3 }, 'fallback'), 'Xem lại 2 câu sai và 3 câu chưa làm.');
    assert.equal(examResultNextStepSummaryVi({ incorrect: 1, unanswered: 0 }, 'fallback'), 'Xem lại 1 câu sai.');
    assert.equal(examResultNextStepSummaryVi({ incorrect: 0, unanswered: 2 }, 'fallback'), 'Xem lại 2 câu chưa làm.');
    assert.equal(examResultNextStepSummaryVi({ incorrect: 0, unanswered: 0 }, 'fallback'), 'fallback');
  });
});

describe('listeningReviewNextStepsFromList / fetchListeningReviewNextSteps', () => {
  test('resolves retry UUID and next item from catalog code without leaking non-UUID code into href', async () => {
    const items = [
      { id: '11111111-1111-4111-8111-111111111111', test_id: 'ILR-LST-F01', title: 'Listening Full 1' },
      { id: '22222222-2222-4222-8222-222222222222', test_id: 'ILR-LST-F02', title: 'Listening Full 2' },
    ];
    assert.deepEqual(
      listeningReviewNextStepsFromList({ items, currentCatalogId: 'ILR-LST-F01', effectiveType: 'full', origin: 'full' }),
      {
        retry: {
          id: '11111111-1111-4111-8111-111111111111',
          title: 'Listening Full 1',
          href: '/core-player/launch?surface=listening_test&id=11111111-1111-4111-8111-111111111111&from=full',
        },
        next: {
          id: '22222222-2222-4222-8222-222222222222',
          title: 'Listening Full 2',
          href: '/core-player/launch?surface=listening_test&id=22222222-2222-4222-8222-222222222222&from=full',
        },
      },
    );
    assert.deepEqual(
      listeningReviewNextStepsFromList({ items, currentCatalogId: 'ILR-LST-F99', effectiveType: 'full', origin: 'full' }),
      { retry: null, next: null },
    );

    const calls = [];
    const resolved = await fetchListeningReviewNextSteps({
      currentCatalogId: 'ILR-LST-M01',
      fetchPage: async (path) => {
        calls.push(path);
        if (path.includes('test_type=mini')) {
          return {
            items: [{ id: '33333333-3333-4333-8333-333333333333', test_id: 'ILR-LST-M01', title: 'Mini 1' }],
          };
        }
        return { items: [] };
      },
    });
    assert.equal(calls.length, 2);
    assert.deepEqual(resolved, {
      retry: {
        id: '33333333-3333-4333-8333-333333333333',
        title: 'Mini 1',
        href: '/core-player/launch?surface=listening_test&id=33333333-3333-4333-8333-333333333333&from=mini',
      },
      next: null,
      error: false,
    });

    assert.deepEqual(
      await fetchListeningReviewNextSteps({
        currentCatalogId: 'ILR-LST-F99',
        from: 'full',
        fetchPage: async () => ({ items: [] }),
      }),
      { retry: null, next: null, error: false },
    );

    assert.deepEqual(
      await fetchListeningReviewNextSteps({
        currentCatalogId: 'ILR-LST-F01',
        from: 'full',
        fetchPage: async () => { throw new Error('network down'); },
      }),
      { retry: null, next: null, error: true },
    );

    assert.deepEqual(
      await fetchListeningReviewNextSteps({
        currentCatalogId: 'ILR-LST-F01',
        from: 'full',
        fetchPage: async () => ({ unexpected: true }),
      }),
      { retry: null, next: null, error: true },
    );

    assert.deepEqual(
      await fetchListeningReviewNextSteps({
        currentCatalogId: 'ILR-LST-F01',
        from: 'mock',
        fetchPage: async () => { throw new Error('should not fetch'); },
      }),
      { retry: null, next: null, error: false },
    );
  });
});

describe('nextReadingPracticeItemFromList / fetchNextReadingPractice', () => {
  test('picks next vocab or skill reading item in order and preserves active filters', () => {
    const vocabItems = [
      { slug: 'urban-farming', title: 'Urban Farming' },
      { slug: 'ocean-plastic', title: 'Ocean Plastic' },
    ];
    assert.deepEqual(
      nextReadingPracticeItemFromList({
        items: vocabItems,
        currentSlug: 'urban-farming',
        library: 'vocab',
        rawParams: new URLSearchParams('from=vocab&difficulty=foundation&tag=society'),
      }),
      {
        slug: 'ocean-plastic',
        title: 'Ocean Plastic',
        href: '/reading/vocab/ocean-plastic?difficulty=foundation&tag=society&from=vocab',
      },
    );
    assert.equal(
      nextReadingPracticeItemFromList({ items: vocabItems, currentSlug: 'ocean-plastic', library: 'vocab' }),
      null,
    );

    const skillItems = [
      { slug: 'skimming-one', title: 'ILR-SKL-01 — Main Idea Drift' },
      { slug: 'skimming-two', title: 'ILR-SKL-02 — Paragraph Headings' },
    ];
    assert.deepEqual(
      nextReadingPracticeItemFromList({
        items: skillItems,
        currentSlug: 'skimming-one',
        library: 'skill',
        rawParams: new URLSearchParams('from=skill&difficulty=intermediate&skill=skimming'),
      }),
      {
        slug: 'skimming-two',
        title: 'Paragraph Headings',
        href: '/reading/skill/skimming-two?difficulty=intermediate&skill=skimming&from=skill',
      },
    );
  });

  test('fetchNextReadingPractice stops early on hit, paginates across 100-item pages, and surfaces errors safely', async () => {
    const page1 = Array.from({ length: 100 }, (_, index) => ({
      slug: `vocab-${index + 1}`,
      title: `Vocab ${index + 1}`,
    }));
    const page2 = [{ slug: 'vocab-101', title: 'Vocab 101' }];
    const calls = [];
    const hitEarly = await fetchNextReadingPractice({
      currentSlug: 'vocab-1',
      library: 'vocab',
      rawParams: new URLSearchParams('from=vocab&q=city'),
      fetchPage: async (path) => {
        calls.push(path);
        return { items: page1 };
      },
    });
    assert.equal(calls.length, 1);
    assert.match(calls[0], /^\/api\/reading\/vocab\?q=city&limit=100&offset=0$/);
    assert.equal(hitEarly.error, false);
    assert.equal(hitEarly.item?.slug, 'vocab-2');

    const pagedCalls = [];
    const hitPage2 = await fetchNextReadingPractice({
      currentSlug: 'vocab-100',
      library: 'skill',
      rawParams: new URLSearchParams('from=skill&skill=inference'),
      fetchPage: async (path) => {
        pagedCalls.push(path);
        return path.includes('offset=0') ? { items: page1 } : { items: page2 };
      },
    });
    assert.equal(pagedCalls.length, 2);
    assert.match(pagedCalls[0], /\/api\/reading\/skill\?skill=inference&limit=100&offset=0/);
    assert.match(pagedCalls[1], /\/api\/reading\/skill\?skill=inference&limit=100&offset=100/);
    assert.deepEqual(hitPage2, {
      item: {
        slug: 'vocab-101',
        title: 'Vocab 101',
        href: '/reading/skill/vocab-101?skill=inference&from=skill',
      },
      error: false,
    });

    assert.deepEqual(
      await fetchNextReadingPractice({
        currentSlug: 'vocab-101',
        library: 'vocab',
        fetchPage: async () => ({ items: page2 }),
      }),
      { item: null, error: false },
    );

    assert.deepEqual(
      await fetchNextReadingPractice({
        currentSlug: 'vocab-1',
        library: 'vocab',
        fetchPage: async () => { throw new Error('500'); },
      }),
      { item: null, error: true },
    );

    assert.deepEqual(
      await fetchNextReadingPractice({
        currentSlug: 'vocab-1',
        library: 'vocab',
        fetchPage: async () => ({ unexpected: true }),
      }),
      { item: null, error: true },
    );

    const aborted = new AbortController();
    aborted.abort();
    assert.deepEqual(
      await fetchNextReadingPractice({
        currentSlug: 'vocab-1',
        library: 'vocab',
        signal: aborted.signal,
        fetchPage: async () => { throw new Error('should not fetch'); },
      }),
      { item: null, error: false },
    );
  });
});
