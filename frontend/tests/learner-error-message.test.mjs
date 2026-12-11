import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CLIENT_ERROR_COPY,
  DEFAULT_ERROR_COPY,
  NETWORK_ERROR_COPY,
  SERVER_ERROR_COPY,
  learnerErrorMessage,
} from '../lib/learner-error-message.mjs';

describe('ERR-VI-COPY-1 — learnerErrorMessage', () => {
  test('AbortError returns null so cancelled requests never surface as errors', () => {
    assert.equal(learnerErrorMessage(new DOMException('Aborted', 'AbortError')), null);
    assert.equal(learnerErrorMessage({ name: 'AbortError', message: 'Aborted' }), null);
  });

  test('network TypeErrors map to the Vietnamese connection message', () => {
    for (const msg of ['Failed to fetch', 'NetworkError when attempting to fetch resource.', 'Load failed']) {
      assert.equal(learnerErrorMessage(new TypeError(msg)), NETWORK_ERROR_COPY);
    }
    // Non-network programming TypeError must not claim a network issue.
    assert.notEqual(learnerErrorMessage(new TypeError("Cannot read properties of null")), NETWORK_ERROR_COPY);
  });

  test('coded errors stay untranslated so callers can handle maintenance or custom codes', () => {
    assert.equal(
      learnerErrorMessage({ status: 503, code: 'maintenance', message: 'HTTP 503' }),
      'HTTP 503',
    );
    assert.equal(
      learnerErrorMessage({ status: 402, code: 'credits_unavailable', message: 'Hết lượt', ref: 'R-42' }),
      'Hết lượt Mã lỗi: R-42',
    );
  });

  test('500+ empty, "HTTP 5xx", or generic English maps to server error Vietnamese copy', () => {
    assert.equal(learnerErrorMessage(Object.assign(new Error(''), { status: 500 })), SERVER_ERROR_COPY);
    assert.equal(learnerErrorMessage(Object.assign(new Error('HTTP 500'), { status: 500 })), SERVER_ERROR_COPY);
    assert.equal(learnerErrorMessage(Object.assign(new Error('Internal Server Error'), { status: 503 })), SERVER_ERROR_COPY);
  });

  test('500+ with specific Vietnamese server message is preserved verbatim', () => {
    assert.equal(
      learnerErrorMessage(Object.assign(new Error('Không chấm được bài do thiếu file âm thanh.'), { status: 500 })),
      'Không chấm được bài do thiếu file âm thanh.',
    );
  });

  test('4xx empty or "HTTP 4xx" maps to reload-and-retry copy while 4xx Vietnamese message stays intact', () => {
    assert.equal(learnerErrorMessage(Object.assign(new Error('HTTP 422'), { status: 422 })), CLIENT_ERROR_COPY);
    assert.equal(learnerErrorMessage(Object.assign(new Error(''), { status: 403 })), CLIENT_ERROR_COPY);
    assert.equal(
      learnerErrorMessage(Object.assign(new Error('Bài viết cần ít nhất 50 từ.'), { status: 422 })),
      'Bài viết cần ít nhất 50 từ.',
    );
  });

  test('appends ADR-012 err.ref when present and falls back on non-Error values', () => {
    assert.equal(
      learnerErrorMessage({ status: 500, message: 'HTTP 500', ref: 'ERR-9F2A' }),
      `${SERVER_ERROR_COPY} Mã lỗi: ERR-9F2A`,
    );
    assert.equal(learnerErrorMessage(null, 'Thử lại sau'), 'Thử lại sau');
    assert.equal(learnerErrorMessage(undefined), DEFAULT_ERROR_COPY);
  });

  test('status-less English Error with fallbackUntranslatedWithoutStatus returns caller fallback instead of 4xx copy or raw English', () => {
    const fallback = 'Không thể mở Google Login. Vui lòng thử lại.';
    assert.equal(
      learnerErrorMessage(
        new Error('Unsupported provider: provider is not enabled'),
        fallback,
        { fallbackUntranslatedWithoutStatus: true },
      ),
      fallback,
    );
    assert.notEqual(
      learnerErrorMessage(
        new Error('Unsupported provider: provider is not enabled'),
        fallback,
        { fallbackUntranslatedWithoutStatus: true },
      ),
      CLIENT_ERROR_COPY,
    );
    assert.equal(
      learnerErrorMessage(
        new Error('Tài khoản Google chưa được phép đăng nhập.'),
        fallback,
        { fallbackUntranslatedWithoutStatus: true },
      ),
      'Tài khoản Google chưa được phép đăng nhập.',
    );
  });
});
