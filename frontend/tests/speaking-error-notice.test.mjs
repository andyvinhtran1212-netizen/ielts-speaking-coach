import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { SPEAKING_ERROR_LINKS, speakingRateLimitNotice } from '../lib/speaking-error-notice.mjs';

describe('speakingRateLimitNotice', () => {
  test('returns null for non-429 and unknown errors', () => {
    assert.equal(speakingRateLimitNotice(null), null);
    assert.equal(speakingRateLimitNotice(new Error('network lost')), null);
    assert.equal(speakingRateLimitNotice({ status: 500, message: 'Server error' }), null);
    assert.equal(speakingRateLimitNotice({ status: 403, detail: 'Forbidden' }), null);
  });

  test('extracts string or object server message on HTTP 429 with /account and /help links', () => {
    const quota = speakingRateLimitNotice({
      status: 429,
      message: 'Bạn đã dùng hết 5 lượt của mã kích hoạt.',
      detail: 'Bạn đã dùng hết 5 lượt của mã kích hoạt.',
    });
    assert.deepEqual(quota, {
      status: 429,
      message: 'Bạn đã dùng hết 5 lượt của mã kích hoạt.',
      links: SPEAKING_ERROR_LINKS,
    });

    const dailyObj = speakingRateLimitNotice({
      status: 429,
      detail: { message: 'Bạn đã đạt giới hạn 10 sessions hôm nay.' },
    });
    assert.equal(dailyObj?.message, 'Bạn đã đạt giới hạn 10 sessions hôm nay.');
    assert.deepEqual(
      dailyObj?.links.map((link) => link.href),
      ['/account', '/help'],
    );
  });

  test('falls back cleanly when 429 payload carries only generic status text', () => {
    const bare = speakingRateLimitNotice({ status: 429, message: 'HTTP 429' });
    assert.equal(bare?.status, 429);
    assert.match(bare?.message || '', /hết lượt|giới hạn/);
  });
});
