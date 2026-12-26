import assert from 'node:assert/strict';
import { test } from 'node:test';

import { internalHref } from '../lib/internal-href.mjs';
import { nextStep, resultExits } from '../lib/result-next-step-model.mjs';

const row = (skill, title, dueAt, extra = {}) => ({
  submittedAt: null, isMissing: false, state: 'opened',
  assignment: { skill, title, dueAt }, ...extra,
});
const rows = [
  row('speaking', 'Speaking B', '2026-12-05T00:00:00Z'),
  row('writing', 'Writing late', '2026-12-09T00:00:00Z'),
  row('writing', 'Writing soon', '2026-12-03T00:00:00Z'),
  row('writing', 'Writing done', '2026-12-01T00:00:00Z', { submittedAt: '2026-12-01T01:00:00Z' }),
];

test('Bài tiếp: unsubmitted assignment of the same skill, earliest due first', () => {
  const step = nextStep({ skill: 'writing', assignments: rows, assignmentHref: (r) => `/course/class?item=${r.assignment.title.length}`, nextLesson: { href: '/course/lesson/2' } });
  assert.deepEqual(step, { kind: 'assignment', href: '/course/class?item=12', label: 'Writing soon' });
  const noDestination = nextStep({ skill: 'writing', assignments: rows, nextLesson: { href: '/course/lesson/2' } });
  assert.equal(noDestination.kind, 'lesson');
});

test('Bài tiếp: another skill is used when the same skill has none open', () => {
  const step = nextStep({ skill: 'reading', assignments: rows.slice(0, 1), assignmentHref: () => '/course/class?item=9' });
  assert.equal(step.label, 'Speaking B');
});

test('Bài tiếp: falls to next_lesson, then to the skill hub', () => {
  const lesson = nextStep({ skill: 'writing', assignments: [], nextLesson: { href: '/course/lesson/2', title: 'Bài 2' } });
  assert.deepEqual(lesson, { kind: 'lesson', href: '/course/lesson/2', label: 'Bài 2' });
  assert.deepEqual(nextStep({ skill: 'writing' }), { kind: 'hub', href: '/writing/dashboard', label: 'Trang kỹ năng' });
});

test('a failed source (null, error object, unsafe href) is skipped, not fatal', () => {
  const step = nextStep({ skill: 'speaking', assignments: new Error('boom'), nextLesson: { href: 'https://evil.example' } });
  assert.equal(step.kind, 'hub');
  assert.equal(step.href, '/speaking');
  assert.equal(nextStep({ skill: 'unknown' }), null);
  assert.equal(nextStep(undefined), null);
});

test('assignmentHref can build the destination; an unsafe result is skipped', () => {
  const ok = nextStep({ skill: 'writing', assignments: rows, assignmentHref: () => '/course/class?item=1' });
  assert.equal(ok.href, '/course/class?item=1');
  const bad = nextStep({ skill: 'writing', assignments: rows, assignmentHref: () => '//evil.example' });
  assert.equal(bad.kind, 'hub');
});

test('exits: three in order; one without a target is hidden, never a generic page', () => {
  const full = resultExits({ skill: 'writing', hasAnnotations: true, retryHref: '/writing/new?topic=1', assignments: [] });
  assert.deepEqual(full.map((e) => e.key), ['review', 'retry', 'next']);
  assert.equal(full[1].label, 'Làm lại');
  const writingRetry = resultExits({ skill: 'writing', retryHref: '/writing/new?topic=1', retryLabel: 'Viết lại bài này', assignments: [] });
  assert.equal(writingRetry[0].label, 'Viết lại bài này');
  const blankRetryLabel = resultExits({ skill: 'writing', retryHref: '/writing/new?topic=1', retryLabel: '   ', assignments: [] });
  assert.equal(blankRetryLabel[0].label, 'Làm lại');
  const bare = resultExits({ skill: 'writing', hasAnnotations: false, retryHref: null, assignments: [] });
  assert.deepEqual(bare.map((e) => e.key), ['next']);
  assert.equal(bare[0].label, 'Luyện tiếp');
  assert.equal(bare[0].detail, 'Trang kỹ năng');
  assert.equal(bare[0].source, 'hub');
  const lessonExit = resultExits({ skill: 'writing', assignments: [], nextLesson: { href: '/course/lesson/2', title: 'Bài 2' } });
  assert.equal(lessonExit[0].label, 'Bài tiếp');
  assert.equal(lessonExit[0].source, 'lesson');
  const assignmentExit = resultExits({ skill: 'writing', assignments: rows, assignmentHref: () => '/course/class?item=1' });
  assert.equal(assignmentExit[0].label, 'Bài tiếp');
  assert.equal(assignmentExit[0].source, 'assignment');
  assert.deepEqual(resultExits({ skill: 'nope' }), []);
});

test('exits: hub next is hidden when it matches returnHref or hideHub is set', () => {
  assert.deepEqual(
    resultExits({ skill: 'speaking', hasAnnotations: false, retryHref: null, assignments: [], returnHref: '/speaking' }),
    [],
  );
  assert.deepEqual(
    resultExits({
      skill: 'speaking',
      assignments: [],
      nextLesson: { href: '/course/learn/ielts-speaking/l1', title: 'Lesson 1' },
      returnHref: '/speaking',
    }).map((e) => ({ key: e.key, source: e.source })),
    [{ key: 'next', source: 'lesson' }],
  );
  assert.deepEqual(
    resultExits({
      skill: 'speaking',
      assignments: [],
      returnHref: '/course/assigned',
      hideHub: true,
    }),
    [],
  );
});

const HOSTILE = [
  '//evil.example', '/\\evil.example', '/\\/evil.example', 'https://evil.example/x', 'javascript:alert(1)',
  '/a b', '/a\tb', '/a\nb', '/a\u0000b', '/a\u200bb'.replace('\u200b', '\u0085'), '/a/../b', '/./a', 'evil', '', ' /a', '/a\\b',
  null, undefined, 42, {},
];

test('internalHref refuses ambiguous, foreign or control-character targets', () => {
  for (const bad of HOSTILE) assert.equal(internalHref(bad), null, JSON.stringify(bad));
  for (const ok of ['/course/class', '/reading?hub=1', '/writing/result?essay_id=a-1#annotations', '/grammar/error-clinic/x']) {
    assert.equal(internalHref(ok), ok);
  }
});

test('hostile retryHref, assignmentHref and nextLesson.href never reach an exit', () => {
  for (const bad of HOSTILE) {
    const exits = resultExits({
      skill: 'writing', hasAnnotations: true, retryHref: bad,
      assignments: rows, assignmentHref: () => bad, nextLesson: { href: bad },
    });
    for (const exit of exits) {
      assert.ok(exit.href === '#annotations' || internalHref(exit.href) === exit.href, JSON.stringify(bad));
    }
    assert.equal(exits.find((e) => e.key === 'retry'), undefined);
    assert.equal(exits.find((e) => e.key === 'next')?.source, 'hub');
  }
});
