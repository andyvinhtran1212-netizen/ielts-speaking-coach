import assert from 'node:assert/strict';
import { test } from 'node:test';

import { noticeMessage, PARENT_ROUTES, parentHref, withoutNotice } from '../lib/parent-route-model.mjs';

test('table: unique keys and patterns; every message names what was not found and the way back', () => {
  assert.equal(new Set(PARENT_ROUTES.map((r) => r.key)).size, PARENT_ROUTES.length);
  assert.equal(new Set(PARENT_ROUTES.map((r) => r.pattern)).size, PARENT_ROUTES.length);
  for (const row of PARENT_ROUTES) {
    assert.match(row.message, /^Không tìm thấy .+ nên bạn được đưa về .+\.$/);
    assert.ok(row.message.includes(row.parentLabel), `${row.key}: message names the parent`);
    assert.ok(row.parent.startsWith('/') && !row.parent.includes('['), `${row.key}: a fixed parent path`);
    assert.doesNotMatch(row.message, /\b40[34]\b|XXX/);
  }
});

test('parentHref: parent + ?notice=<key>; unknown pattern → null', () => {
  assert.equal(parentHref('/enroll/[orderCode]'), '/account/orders?notice=order-missing');
  assert.equal(parentHref('/nope/[x]'), null);
});

test('noticeMessage accepts only keys of the table, never a string from the URL', () => {
  assert.match(noticeMessage('order-missing'), /Không tìm thấy đơn đăng ký/);
  assert.equal(noticeMessage(['order-missing', 'x']) !== null, true);
  for (const bad of ['<script>alert(1)</script>', 'Không tìm thấy gì', '', null, undefined, 5]) assert.equal(noticeMessage(bad), null);
});

test('withoutNotice drops only that parameter', () => {
  assert.equal(withoutNotice('https://a.test/account/orders?notice=x&page=2#top'), '/account/orders?page=2#top');
  assert.equal(withoutNotice('/courses?notice=x'), '/courses');
});
