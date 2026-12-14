import assert from 'node:assert/strict';
import test from 'node:test';

import { creditsEmpty, creditsLine } from '../lib/skill-hub-model.mjs';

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
