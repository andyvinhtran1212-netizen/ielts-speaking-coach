// PUBLICSITE-0059 FR-029 — AVER_PUBLIC_COMMERCE has one reader, and every link
// to /courses* is built by coursesHref(), so a flag that is off leaves no link
// to a 404 page.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { courseEnrollHref, courseHubHref, courseRenewTarget, coursesHref, publicCommerceEnabled } from '../lib/public-commerce.mjs';

test('FR-029: coursesHref follows the build flag, one reader', () => {
  assert.equal(publicCommerceEnabled('1'), true);
  assert.equal(publicCommerceEnabled('0'), false);
  assert.equal(publicCommerceEnabled(undefined), false);
  assert.equal(coursesHref(undefined, { flag: '1' }), '/courses');
  assert.equal(coursesHref('khoa-a', { flag: '1' }), '/courses/khoa-a');
  assert.equal(coursesHref(undefined, { flag: '0' }), null);
  assert.equal(coursesHref(undefined, { flag: undefined, fallback: '/' }), '/');
});

test('the default reads the process flag (what Next inlines at build)', () => {
  const saved = process.env.AVER_PUBLIC_COMMERCE;
  try {
    process.env.AVER_PUBLIC_COMMERCE = '1';
    assert.equal(publicCommerceEnabled(), true);
    assert.equal(coursesHref(), '/courses');
    process.env.AVER_PUBLIC_COMMERCE = '0';
    assert.equal(publicCommerceEnabled(), false);
    assert.equal(coursesHref(undefined, { fallback: '/' }), '/');
  } finally {
    if (saved === undefined) delete process.env.AVER_PUBLIC_COMMERCE; else process.env.AVER_PUBLIC_COMMERCE = saved;
  }
});

test('D-150: courseEnrollHref and courseHubHref respect commerce flag and encode slugs', () => {
  assert.equal(courseEnrollHref('writing-6', { flag: '1' }), '/courses/writing-6/enroll');
  assert.equal(courseEnrollHref('khoa a/1', { flag: '1' }), '/courses/khoa%20a%2F1/enroll');
  assert.equal(courseEnrollHref('writing-6', { flag: '0' }), null);
  for (const empty of ['', '   ', null, undefined]) {
    assert.equal(courseEnrollHref(empty, { flag: '1' }), null);
  }
  assert.equal(courseHubHref('writing-6'), '/course?product=writing-6');
  assert.equal(courseHubHref('khoa a/1'), '/course?product=khoa%20a%2F1');
});

test('1195: courseRenewTarget is the enroll page, else the live course list, else null', () => {
  const before = process.env.AVER_PUBLIC_COMMERCE;
  process.env.AVER_PUBLIC_COMMERCE = '1';
  try {
    const live = (href) => href;
    assert.equal(courseRenewTarget('writing-65', live), '/courses/writing-65/enroll');
    assert.equal(courseRenewTarget(null, live), '/courses');
    assert.equal(courseRenewTarget('writing-65', (href) => (href === '/courses' ? href : null)), '/courses');
    assert.equal(courseRenewTarget('writing-65', (href) => (href === '/courses' ? null : href)), null);
  } finally {
    if (before === undefined) delete process.env.AVER_PUBLIC_COMMERCE;
    else process.env.AVER_PUBLIC_COMMERCE = before;
  }
});
