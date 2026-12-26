// COURSE-EXERCISE-ERROR-COPY-1 (D-366): every failure sentence of the course
// exercise page, for a network failure, a 502 and an abort, plus the server's
// own 422 sentence on the two submits. Behaviour test: calls the functions the
// page calls (TESTPOLICY-0057).
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  listeningOpenError,
  listeningRevealError,
  readingRevealError,
  readingReviewError,
  revisionSubmitError,
  writingSubmitError,
} from '../lib/course-error-copy.mjs';
import { DEFAULT_ERROR_COPY, NETWORK_ERROR_COPY, SERVER_ERROR_COPY } from '../lib/learner-error-message.mjs';

const FAILURES = {
  network: { make: () => new TypeError('Failed to fetch'), copy: NETWORK_ERROR_COPY },
  502: { make: () => Object.assign(new Error('HTTP 502'), { status: 502 }), copy: SERVER_ERROR_COPY },
  abort: { make: () => new DOMException('The operation was aborted.', 'AbortError'), copy: DEFAULT_ERROR_COPY },
};

const SITES = [
  ['reading review', readingReviewError, (c) => `Chưa tải được bài đọc đã nộp. ${c}`],
  ['reading reveal', readingRevealError, (c) => `Chưa mở được lời giải: ${c}`],
  ['listening open', listeningOpenError, (c) => `Chưa mở được audio bài nghe. ${c}`],
  ['listening reveal', listeningRevealError, (c) => `Chưa mở được đáp án: ${c}`],
  ['writing submit', writingSubmitError, (c) => `Chưa nộp được: ${c} Bài viết của bạn vẫn còn ở đây.`],
  ['revision submit', revisionSubmitError, (c) => `Chưa gửi được: ${c} Các câu bạn viết lại vẫn còn ở đây.`],
];

function assertClean(text) {
  assert.ok(!text.includes('..'), `double period: ${text}`);
  assert.ok(!/Chưa nộp được:.*Chưa nộp được/.test(text), `prefix twice: ${text}`);
  assert.ok(!/Chưa gửi được:.*Chưa gửi được/.test(text), `prefix twice: ${text}`);
  assert.ok(!/thử lại.*Hãy thử lại/i.test(text), `retry twice: ${text}`);
  assert.ok(!/Failed to fetch|HTTP 502|aborted/.test(text), `raw error leaked: ${text}`);
}

for (const [site, fn, expected] of SITES) {
  for (const [name, { make, copy }] of Object.entries(FAILURES)) {
    test(`${site}: a ${name} failure reads as learner copy`, () => {
      const text = fn(make());
      assert.equal(text, expected(copy));
      assertClean(text);
    });
  }
}

test('writing submit keeps the server 422 sentence as it is', () => {
  const err = Object.assign(new Error('HTTP 422'), { status: 422,
    detail: { error: 'too_long', message: 'Câu 2 dài quá 40 từ.' } });
  const text = writingSubmitError(err);
  assert.equal(text, 'Chưa nộp được: Câu 2 dài quá 40 từ. Bài viết của bạn vẫn còn ở đây.');
  assertClean(text);
});

test('revision submit keeps the server 422 sentence as it is', () => {
  const err = Object.assign(new Error('HTTP 422'), { status: 422,
    detail: { error: 'revision_closed', message: 'Lượt viết lại đã đóng.' } });
  const text = revisionSubmitError(err);
  assert.equal(text, 'Chưa gửi được: Lượt viết lại đã đóng. Các câu bạn viết lại vẫn còn ở đây.');
  assertClean(text);
});

test('a reason that already carries the prefix is not prefixed twice', () => {
  const err = { status: 409, detail: { message: 'Chưa nộp được: bài đã khoá.' } };
  assert.equal(writingSubmitError(err), 'Chưa nộp được: bài đã khoá. Bài viết của bạn vẫn còn ở đây.');
  const revise = { status: 409, detail: { message: 'Chưa gửi được: lượt đã dùng.' } };
  assert.equal(revisionSubmitError(revise), 'Chưa gửi được: lượt đã dùng. Các câu bạn viết lại vẫn còn ở đây.');
});
