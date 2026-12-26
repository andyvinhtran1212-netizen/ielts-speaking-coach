// Item 449 (HELP-FAQ-FALSE-PROMISES-1): /help only points to buttons and
// messages the site really has.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { HELP_GROUPS } from '../lib/help-faq.mjs';
import { regradeRequestCopy } from '../lib/writing-result-model.mjs';

const item = (id) => HELP_GROUPS.flatMap((group) => group.items).find((entry) => entry.id === id);

test('doi-email: no self-service change, points to /contact', () => {
  const faq = item('doi-email');
  assert.equal(faq.a, 'Hiện bạn chưa tự đổi được email đăng nhập trên web. Nếu không đăng nhập được, hãy liên hệ chúng tôi.');
  assert.equal(faq.link, 'Liên hệ');
  assert.equal(faq.href, '/contact');
  assert.doesNotMatch(faq.a, /mã 6 số/);
});

test('yeu-cau-cham-lai: names the buttons the result page renders and promises no email', () => {
  const faq = item('yeu-cau-cham-lai');
  for (const essay of [{ review_mode: null }, { review_mode: 'ai_instant' }]) {
    const { button } = regradeRequestCopy(essay);
    assert.ok(faq.a.includes(`“${button}”`), button);
  }
  assert.match(faq.a, /từ 50 ký tự/);
  assert.match(faq.a, /Bài Speaking hiện chưa có nút này/);
  assert.doesNotMatch(faq.a, /email/i);
});

test('nop-nham: the rewrite button is conditional, not on every result', () => {
  const faq = item('nop-nham');
  assert.match(faq.a, /Nếu phiếu Writing có nút “Viết lại bài này”/);
  assert.match(faq.a, /dùng thêm 1 lượt nếu khoá tính lượt/);
  assert.doesNotMatch(faq.a, /từ phiếu kết quả/);
});
