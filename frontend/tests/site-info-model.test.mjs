// PUBLICSITE-0059 FR-026 (G05-T23): the frontend reading of /api/public/site-info.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AVER_FALLBACK_CONTACT_EMAIL,
  contactRows,
  emptySiteInfo,
  firstContactChannel,
  normalizeSiteInfo,
  resolveContactEmail,
  siteText,
} from '../lib/site-info-model.mjs';

test('a failed or missing answer is every field null and every flag false', () => {
  const empty = {
    contact: { email: null, phone: null, zalo: null, reply_hours: null },
    enroll: { office_hours: null, confirm_sla: null, escalate_after: null },
    login_code_enabled: false,
    enroll_prelearn_chapter1: false,
    orders_open: null,
  };
  assert.deepEqual(emptySiteInfo(), empty);
  for (const raw of [null, undefined, 'oops', [], { contact: 'x', enroll: 3 }]) {
    assert.deepEqual(normalizeSiteInfo(raw), empty);
  }
});

test('texts are trimmed; blank, non-string and placeholder values are null', () => {
  assert.equal(siteText('  hotro@example.com '), 'hotro@example.com');
  assert.equal(siteText('   '), null);
  assert.equal(siteText(42), null);
  assert.equal(siteText('0900 XXX XXX'), null);
});

test('flags are on only for a literal true; orders_open preserves boolean or null', () => {
  const info = normalizeSiteInfo({ login_code_enabled: 'true', enroll_prelearn_chapter1: true, orders_open: 'false' });
  assert.equal(info.login_code_enabled, false);
  assert.equal(info.enroll_prelearn_chapter1, true);
  assert.equal(info.orders_open, null);
  assert.equal(normalizeSiteInfo({ orders_open: true }).orders_open, true);
  assert.equal(normalizeSiteInfo({ orders_open: false }).orders_open, false);
  assert.equal(normalizeSiteInfo({ orders_open: null }).orders_open, null);
});

test('the enrol texts pass through', () => {
  const info = normalizeSiteInfo({ enroll: { office_hours: '8:00–21:00', confirm_sla: 'trong 2 giờ', escalate_after: '' } });
  assert.deepEqual(info.enroll, { office_hours: '8:00–21:00', confirm_sla: 'trong 2 giờ', escalate_after: null });
});

test('contact rows keep the fixed order and skip empty lines', () => {
  const rows = contactRows({ reply_hours: '8:00–21:00', zalo: 'Aver', email: 'a@example.com' });
  assert.deepEqual(rows.map((r) => r.key), ['email', 'zalo', 'reply_hours']);
  assert.equal(rows[1].href, null);
  assert.deepEqual(contactRows(undefined), []);
});

test('resolveContactEmail prefers non-empty site-info email and falls back to AVER_FALLBACK_CONTACT_EMAIL', () => {
  assert.equal(AVER_FALLBACK_CONTACT_EMAIL, 'hello@averlearning.com');
  assert.equal(resolveContactEmail({ contact: { email: '  support@averlearning.com ' } }), 'support@averlearning.com');
  assert.equal(resolveContactEmail({ contact: { email: '' } }), AVER_FALLBACK_CONTACT_EMAIL);
  assert.equal(resolveContactEmail({ contact: { email: 'contact@XXX.test' } }), AVER_FALLBACK_CONTACT_EMAIL);
  assert.equal(resolveContactEmail(emptySiteInfo()), AVER_FALLBACK_CONTACT_EMAIL);
  assert.equal(resolveContactEmail(null), AVER_FALLBACK_CONTACT_EMAIL);
  for (const bad of [
    'ops@aver.vn?subject=override',
    'ops@aver.vn#fragment',
    'ops@aver.vn&body=hi',
    'a b@aver.vn',
    'nodomain',
    'a@@b.com',
    'a@localhost',
    'a..b@example.com',
    'ops@-aver..vn',
    'ops@aver.vn,other.vn',
    '.a@example.com',
    'a@example-.com',
  ]) {
    assert.equal(resolveContactEmail({ contact: { email: bad } }), AVER_FALLBACK_CONTACT_EMAIL, bad);
  }
});

test('firstContactChannel picks email -> phone -> zalo, skips reply_hours, and sanitizes mailto hrefs', () => {
  assert.deepEqual(
    firstContactChannel({ email: 'hi@averlearning.com', phone: '0901234567', zalo: 'https://zalo.me/aver', reply_hours: '8:00–22:00' }),
    { key: 'email', label: 'Email', value: 'hi@averlearning.com', href: 'mailto:hi@averlearning.com' },
  );
  assert.deepEqual(
    firstContactChannel({ email: '', phone: '0901 234 567', zalo: 'https://zalo.me/aver', reply_hours: '8:00–22:00' }),
    { key: 'phone', label: 'Điện thoại', value: '0901 234 567', href: 'tel:0901234567' },
  );
  assert.deepEqual(
    firstContactChannel({ email: null, phone: '0900 XXX XXX', zalo: 'https://zalo.me/aver', reply_hours: '8:00–22:00' }),
    { key: 'zalo', label: 'Zalo', value: 'https://zalo.me/aver', href: 'https://zalo.me/aver' },
  );
  assert.equal(firstContactChannel({ email: null, phone: null, zalo: null, reply_hours: '8:00–22:00' }), null);
  assert.equal(firstContactChannel(null), null);
  assert.equal(firstContactChannel({ email: 'ops@aver.vn?subject=override' })?.href, null);
});
