// ENROLL-0060 FR-043 (G05-T07): /contact form rules (behaviour, not source text).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CONTACT_COPY,
  applyErrorReportPrefill,
  buildErrorReportHref,
  contactErrorMessage,
  contactPayload,
  errorReportPrefill,
  isContactServiceUnavailable,
  validateContact,
} from '../lib/contact-model.mjs';

const VALID = { name: ' Minh Anh ', email: ' khach@example.test ', topic: 'account', body: ' Em quên mật khẩu ạ. ' };

test('a complete form has no errors, and the payload is trimmed with an empty honeypot', () => {
  assert.deepEqual(validateContact(VALID), {});
  assert.deepEqual(contactPayload(VALID), {
    name: 'Minh Anh', email: 'khach@example.test', topic: 'account', body: 'Em quên mật khẩu ạ.', website: '',
  });
});

test('every rule says which field is wrong, in the order a person fixes them', () => {
  const errors = validateContact({ name: '  ', email: 'no-at', topic: '', body: 'ngắn' });
  assert.deepEqual(Object.keys(errors), ['name', 'email', 'topic', 'body']);
  assert.equal(errors.name, CONTACT_COPY.nameRequired);
  assert.equal(errors.email, CONTACT_COPY.emailInvalid);
  assert.equal(errors.topic, CONTACT_COPY.topicRequired);
  assert.equal(errors.body, CONTACT_COPY.bodyTooShort);
});

test('length limits match the server: name 120, email 254, body 10..4000 after trimming', () => {
  assert.deepEqual(validateContact({ ...VALID, name: 'n'.repeat(120) }), {});
  assert.equal(validateContact({ ...VALID, name: 'n'.repeat(121) }).name, CONTACT_COPY.nameTooLong);
  assert.equal(validateContact({ ...VALID, email: `${'x'.repeat(250)}@ex.test` }).email, CONTACT_COPY.emailInvalid);
  assert.deepEqual(validateContact({ ...VALID, body: ` ${'x'.repeat(10)} ` }), {});
  assert.equal(validateContact({ ...VALID, body: 'x'.repeat(9) }).body, CONTACT_COPY.bodyTooShort);
  assert.equal(validateContact({ ...VALID, body: 'x'.repeat(4001) }).body, CONTACT_COPY.bodyTooLong);
});

test('an unknown topic is refused and non-string values never throw', () => {
  assert.equal(validateContact({ ...VALID, topic: 'billing' }).topic, CONTACT_COPY.topicRequired);
  assert.doesNotThrow(() => validateContact({ name: null, email: undefined, topic: 3, body: {} }));
});

test('server answers map to the right place; a thrown fetch and a 5xx keep the data and say so', () => {
  assert.deepEqual(contactErrorMessage({ status: 422, detail: { field: 'email', message: 'Email chưa đúng.' } }),
    { message: 'Email chưa đúng.', field: 'email' });
  assert.deepEqual(contactErrorMessage({ status: 429, detail: { message: 'Bạn đã gửi nhiều lần quá.' } }),
    { message: 'Bạn đã gửi nhiều lần quá.', field: null });
  assert.deepEqual(contactErrorMessage({ status: 503, detail: { message: 'x' } }), { message: CONTACT_COPY.unavailable, field: null });
  assert.deepEqual(contactErrorMessage(new TypeError('Failed to fetch')), { message: CONTACT_COPY.network, field: null });
  assert.deepEqual(contactErrorMessage({ status: 422, detail: { field: 'topic', message: 'm' } }), { message: 'm', field: null });
  assert.equal(isContactServiceUnavailable({ status: 503 }), true);
  assert.equal(isContactServiceUnavailable({ status: 422 }), false);
  assert.equal(isContactServiceUnavailable({ status: 500 }), false);
  assert.equal(isContactServiceUnavailable(new TypeError('Failed to fetch')), false);
});

test('a filled honeypot value is passed through to the payload', () => {
  assert.equal(contactPayload({ name: 'a', email: 'a@b.c', topic: 'other', body: 'x'.repeat(12), website: 'spam' }).website, 'spam');
});

test('errorReportPrefill & buildErrorReportHref validate ref and sanitize pathname', () => {
  assert.equal(buildErrorReportHref('/contact', 'err-guest', '/'), '/contact?ref=err-guest&from=%2F');
  assert.equal(buildErrorReportHref('/help', null, '/reading'), '/help');
  assert.equal(buildErrorReportHref('/help', '<script>', '/reading'), '/help');
  assert.equal(buildErrorReportHref('/help', 'req_1:2.a-b', '//evil.test'), '/help?ref=req_1%3A2.a-b');

  assert.deepEqual(errorReportPrefill('?ref=abc-123&from=/reading'), {
    body: 'Mã tham chiếu: abc-123\nTrang: /reading\nMô tả lỗi: ',
    topic: 'other',
  });
  assert.deepEqual(errorReportPrefill('?ref=abc-123&from=/reading?token=secret'), {
    body: 'Mã tham chiếu: abc-123\nTrang: /reading\nMô tả lỗi: ',
    topic: 'other',
  });
  assert.deepEqual(errorReportPrefill('?ref=abc-123&from=//evil'), {
    body: 'Mã tham chiếu: abc-123\nMô tả lỗi: ',
    topic: 'other',
  });
  assert.equal(errorReportPrefill('?from=/reading'), null);
  assert.equal(errorReportPrefill('?ref=<script>&from=/reading'), null);
  assert.equal(errorReportPrefill(`?ref=${'a'.repeat(129)}&from=/reading`), null);

  const emptyNext = applyErrorReportPrefill({ body: '', topic: '' }, errorReportPrefill('?ref=r1&from=/reading'));
  assert.deepEqual(emptyNext, { body: 'Mã tham chiếu: r1\nTrang: /reading\nMô tả lỗi: ', topic: 'other' });
  const draft = { body: 'Em chưa lưu được bài.', topic: 'account' };
  const withDraft = applyErrorReportPrefill(draft, errorReportPrefill('?ref=r1&from=/reading'));
  assert.deepEqual(withDraft, { body: 'Mã tham chiếu: r1\nTrang: /reading\nEm chưa lưu được bài.', topic: 'account' });
  assert.equal(applyErrorReportPrefill(withDraft, errorReportPrefill('?ref=r1&from=/reading')), withDraft);
});
