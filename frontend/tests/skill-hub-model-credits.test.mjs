import assert from 'node:assert/strict';
import test from 'node:test';

import { creditsEmpty, creditsLine, normalizeSkillHub, resultCopy } from '../lib/skill-hub-model.mjs';

test('creditsLine handles metered, not_metered, unknown, missing credits and non-AI skills', () => {
  assert.deepEqual(creditsLine({ total: 5, metering: 'metered' }, 'speaking'), { kind: 'count', total: 5 });
  assert.deepEqual(creditsLine({ total: 0, metering: 'metered' }, 'writing'), { kind: 'empty', total: 0 });
  assert.deepEqual(creditsLine({ total: 0, metering: 'not_metered' }, 'speaking'), { kind: 'not_metered', total: null });
  assert.deepEqual(creditsLine({ total: 7, metering: 'not_metered' }, 'writing'), { kind: 'not_metered', total: null });
  assert.equal(creditsLine({ total: 0, metering: 'unknown' }, 'speaking'), null);
  assert.equal(creditsLine({ total: 3, metering: 'unknown' }, 'writing'), null);
  assert.equal(creditsLine(null, 'writing'), null);
  assert.equal(creditsLine({ total: 5, metering: 'metered' }, 'listening'), null);
  assert.equal(creditsLine({ total: 0, metering: 'metered' }, 'reading'), null);
});

test('creditsLine rejects invalid totals or metering and stays consistent with creditsEmpty', () => {
  assert.equal(creditsLine({ total: -1, metering: 'metered' }, 'writing'), null);
  assert.equal(creditsLine({ total: 2, metering: 'other' }, 'speaking'), null);
  assert.equal(creditsEmpty({ total: 0, metering: 'metered' }), true);
  assert.equal(creditsEmpty({ total: 0, metering: 'not_metered' }), false);
  assert.equal(creditsEmpty({ total: 0, metering: 'unknown' }), false);
  assert.equal(creditsEmpty(null), false);
});

test('skillTotal overrides total in creditsLine and creditsEmpty for metered skills (D-311)', () => {
  const hub = normalizeSkillHub({
    skill: 'writing',
    credits: { total: 120, skill_total: 0, metering: 'metered' },
  }, 'writing');
  assert.deepEqual(hub.credits, { total: 120, skillTotal: 0, metering: 'metered' });
  assert.deepEqual(creditsLine(hub.credits, 'writing'), { kind: 'empty', total: 0 });
  assert.equal(creditsEmpty(hub.credits), true);

  assert.deepEqual(creditsLine({ total: 120, skillTotal: 35, metering: 'metered' }, 'writing'), { kind: 'count', total: 35 });
  assert.equal(creditsEmpty({ total: 120, skillTotal: 35, metering: 'metered' }), false);

  assert.deepEqual(creditsLine({ total: 120, skillTotal: 0, metering: 'not_metered' }, 'writing'), { kind: 'not_metered', total: null });
  assert.equal(creditsEmpty({ total: 120, skillTotal: 0, metering: 'not_metered' }), false);
});

test('a Writing result that will never turn into a band says why (876)', () => {
  const none = { band: null, correct: null, total: null, pending: false };
  assert.equal(resultCopy({ ...none, state: 'failed' }), 'Chưa chấm được');
  assert.equal(resultCopy({ ...none, state: 'not_graded' }), 'Bị đánh dấu');
  assert.equal(resultCopy({ ...none, pending: true, state: null }), 'Đang chấm');
  assert.equal(resultCopy({ ...none, band: 6.5, state: null }), 'Band 6.5');
});
