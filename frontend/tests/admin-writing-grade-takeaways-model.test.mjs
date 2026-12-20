// WR-GRADE-TAKEAWAYS-LINES-1 (item 287): Key takeaways as two line boxes.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  applyTakeawayLines,
  canEditTakeawayLines,
  linesToTakeaways,
  takeawayLinesEmptied,
  takeawaysToLines,
} from '../lib/admin-writing-grade-model.mjs';

const CLEAN = {
  strengths: ['Clear thesis', '- Good linking'],
  areasForImprovement: ['Articles', '• Verb tense'],
};

describe('takeawaysToLines / linesToTakeaways', () => {
  test('round trip gives back the same lists, bullets left as typed', () => {
    const lines = takeawaysToLines(CLEAN);
    assert.deepEqual(lines, {
      strengths: 'Clear thesis\n- Good linking',
      areas: 'Articles\n• Verb tense',
    });
    assert.deepEqual(linesToTakeaways(lines.strengths, lines.areas, CLEAN), CLEAN);
  });

  test('null and missing keys show as empty boxes', () => {
    assert.deepEqual(takeawaysToLines(null), { strengths: '', areas: '' });
    assert.deepEqual(takeawaysToLines(undefined), { strengths: '', areas: '' });
    assert.deepEqual(takeawaysToLines({ strengths: ['A'] }), { strengths: 'A', areas: '' });
  });

  test('lines are trimmed and blank lines dropped (CRLF too)', () => {
    assert.deepEqual(
      linesToTakeaways('  A  \n\n   \r\nB\n', '\n C', null),
      { strengths: ['A', 'B'], areasForImprovement: ['C'] },
    );
  });

  test('empty boxes give empty lists', () => {
    assert.deepEqual(linesToTakeaways('', '  \n ', null), { strengths: [], areasForImprovement: [] });
  });

  test('other keys of the original are kept', () => {
    const original = { ...CLEAN, model_note: 'keep-me', extra: { nested: [1] } };
    assert.deepEqual(linesToTakeaways('X', 'Y', original), {
      strengths: ['X'],
      areasForImprovement: ['Y'],
      model_note: 'keep-me',
      extra: { nested: [1] },
    });
  });
});

describe('canEditTakeawayLines', () => {
  test('string lists, null and missing lists open as boxes', () => {
    assert.equal(canEditTakeawayLines(CLEAN), true);
    assert.equal(canEditTakeawayLines(null), true);
    assert.equal(canEditTakeawayLines(undefined), true);
    assert.equal(canEditTakeawayLines({}), true);
    assert.equal(canEditTakeawayLines({ strengths: [' A ', ''], areasForImprovement: [] }), true);
    assert.equal(canEditTakeawayLines({ ...CLEAN, model_note: 'x' }), true);
  });

  test('a list that is not an array opens JSON', () => {
    assert.equal(canEditTakeawayLines({ strengths: 'Clear thesis', areasForImprovement: [] }), false);
    assert.equal(canEditTakeawayLines({ strengths: [], areasForImprovement: null }), false);
    assert.equal(canEditTakeawayLines(['A']), false);
    assert.equal(canEditTakeawayLines('A'), false);
  });

  test('a non-string item opens JSON', () => {
    assert.equal(canEditTakeawayLines({ strengths: ['A', 3], areasForImprovement: [] }), false);
    assert.equal(canEditTakeawayLines({ strengths: [], areasForImprovement: [{ text: 'A' }] }), false);
  });

  test('the snake_case areas_for_improvement key opens JSON', () => {
    assert.equal(canEditTakeawayLines({ strengths: ['A'], areas_for_improvement: ['B'] }), false);
  });

  test('an item holding a line break opens JSON', () => {
    assert.equal(canEditTakeawayLines({ strengths: ['A\nB'], areasForImprovement: [] }), false);
    assert.equal(canEditTakeawayLines({ strengths: [], areasForImprovement: ['A\r\nB'] }), false);
  });
});

describe('applyTakeawayLines', () => {
  const MESSY = { strengths: ['  Clear thesis  ', '', 'Good linking'], areasForImprovement: [' Articles'], model_note: 'keep-me' };

  test('untouched boxes return the original itself, whitespace and blanks included', () => {
    assert.equal(applyTakeawayLines(MESSY, takeawaysToLines(MESSY)), MESSY);
  });

  test('untouched null stays null', () => {
    assert.equal(applyTakeawayLines(null, takeawaysToLines(null)), null);
  });

  test('untouched object with a missing list is not given the key', () => {
    const original = { strengths: ['A'] };
    assert.equal(applyTakeawayLines(original, takeawaysToLines(original)), original);
  });

  test('an edited box is normalised; the untouched one keeps its list as is', () => {
    const lines = takeawaysToLines(MESSY);
    const next = applyTakeawayLines(MESSY, { ...lines, areas: ' Articles\n\n  Verb tense ' });
    assert.deepEqual(next, {
      strengths: ['  Clear thesis  ', '', 'Good linking'],
      areasForImprovement: ['Articles', 'Verb tense'],
      model_note: 'keep-me',
    });
    assert.notEqual(next, MESSY);
  });

  test('editing null gives both lists', () => {
    assert.deepEqual(applyTakeawayLines(null, { strengths: 'A', areas: '' }), { strengths: ['A'], areasForImprovement: [] });
  });

  test('a cleared box saves []', () => {
    assert.deepEqual(applyTakeawayLines(CLEAN, { ...takeawaysToLines(CLEAN), strengths: '' }), {
      strengths: [],
      areasForImprovement: CLEAN.areasForImprovement,
    });
  });
});

describe('takeawayLinesEmptied', () => {
  test('flags only a box that was edited down to nothing', () => {
    const lines = takeawaysToLines(CLEAN);
    assert.deepEqual(takeawayLinesEmptied(CLEAN, lines), { strengths: false, areas: false });
    assert.deepEqual(takeawayLinesEmptied(CLEAN, { ...lines, strengths: ' \n ' }), { strengths: true, areas: false });
    assert.deepEqual(takeawayLinesEmptied(CLEAN, { ...lines, areas: '' }), { strengths: false, areas: true });
  });

  test('boxes that opened empty are not flagged', () => {
    assert.deepEqual(takeawayLinesEmptied(null, { strengths: '', areas: '' }), { strengths: false, areas: false });
  });
});
