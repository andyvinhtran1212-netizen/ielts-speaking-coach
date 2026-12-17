import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_FULL_TEST_MIN_VIEWPORT_PX,
  fullTestEntryDecision,
  fullTestMinViewportPx,
  fullTestPhoneBlockedEvent,
  fullTestWidthBucket,
  measureViewportWidth,
} from '../lib/full-test-device-gate.mjs';

describe('PHONEGATE-0081 full-test-device-gate', () => {
  test('uses default 768px threshold: 767 is blocked and 768 is allowed', () => {
    assert.equal(DEFAULT_FULL_TEST_MIN_VIEWPORT_PX, 768);
    assert.equal(fullTestEntryDecision({ width: 767, min: 768 }), 'blocked');
    assert.equal(fullTestEntryDecision({ width: 768, min: 768 }), 'allowed');
    assert.equal(fullTestEntryDecision({ width: 390, min: 768 }), 'blocked');
    assert.equal(fullTestEntryDecision({ width: 820, min: 768 }), 'allowed');
  });

  test('respects valid configured threshold (800 -> 799 blocked, 800 allowed)', () => {
    const min = fullTestMinViewportPx({ fullTestMinViewportPx: 800 });
    assert.equal(min, 800);
    assert.equal(fullTestEntryDecision({ width: 799, min }), 'blocked');
    assert.equal(fullTestEntryDecision({ width: 800, min }), 'allowed');
    assert.equal(fullTestMinViewportPx({ fullTestMinViewportPx: 320 }), 320);
  });

  test('falls back to 768 when config is missing, malformed, or below 320', () => {
    for (const bad of [undefined, null, {}, { fullTestMinViewportPx: null }, { fullTestMinViewportPx: '800' },
      { fullTestMinViewportPx: NaN }, { fullTestMinViewportPx: Infinity }, { fullTestMinViewportPx: -1 },
      { fullTestMinViewportPx: 0 }, { fullTestMinViewportPx: 319 }, { fullTestMinViewportPx: 319.9 }]) {
      assert.equal(fullTestMinViewportPx(bad), 768);
    }
    assert.equal(fullTestMinViewportPx({ fullTestMinViewportPx: 800.9 }), 800);
  });

  test('measureViewportWidth handles missing window or invalid innerWidth safely', () => {
    assert.equal(measureViewportWidth(undefined), null);
    assert.equal(measureViewportWidth(null), null);
    assert.equal(measureViewportWidth({ innerWidth: '390' }), null);
    assert.equal(measureViewportWidth({ innerWidth: 0 }), null);
    assert.equal(measureViewportWidth({ innerWidth: NaN }), null);
    assert.equal(measureViewportWidth({ innerWidth: 390 }), 390);
    assert.equal(measureViewportWidth({ innerWidth: 1024 }), 1024);
  });

  test('fullTestWidthBucket maps narrow widths into expected analytics buckets', () => {
    assert.equal(fullTestWidthBucket(320), '<360');
    assert.equal(fullTestWidthBucket(359), '<360');
    assert.equal(fullTestWidthBucket(360), '360-479');
    assert.equal(fullTestWidthBucket(479), '360-479');
    assert.equal(fullTestWidthBucket(480), '480-767');
    assert.equal(fullTestWidthBucket(767), '480-767');
  });

  test('fullTestPhoneBlockedEvent builds the analytics payload with surface and width_bucket', () => {
    assert.deepEqual(fullTestPhoneBlockedEvent('/tests', 390), {
      event_name: 'full_test_phone_blocked',
      event_data: { surface: '/tests', width_bucket: '360-479' },
    });
    assert.deepEqual(fullTestPhoneBlockedEvent('/reading/exam/session', 350), {
      event_name: 'full_test_phone_blocked',
      event_data: { surface: '/reading/exam/session', width_bucket: '<360' },
    });
  });
});
