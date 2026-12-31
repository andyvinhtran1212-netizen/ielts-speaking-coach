import assert from 'node:assert/strict';
import test from 'node:test';

import { courseRenewAction, courseRenewHref, onlineCoursesWithSkill, onlineSkillRenewOrder, selectExpiredSkillCourse, selectOnlineSkillCourse } from '../lib/online-skill-course.mjs';

// CREDITS-EMPTY-WIRE-ONLINE-1 (D-325): the online course behind a metered skill.

const NOW = Date.parse('2026-12-19T00:00:00Z');
const course = (over = {}) => ({
  kind: 'online', state: 'active', expires_at: '2027-01-30T00:00:00Z',
  features: ['writing', 'speaking'], can_renew: true, renew_order_code: null, ...over,
});
const select = (items) => selectOnlineSkillCourse({ items }, 'writing', NOW);

test('no course, or a payload that is not the courses shape: null', () => {
  assert.equal(select([]), null);
  for (const raw of [null, undefined, {}, { items: 'x' }, 'text', new Error('503')]) {
    assert.equal(selectOnlineSkillCourse(raw, 'writing', NOW), null);
    assert.deepEqual(onlineCoursesWithSkill(raw, 'writing', NOW), []);
  }
});

test('exactly one active online course with the skill: its renew data', () => {
  assert.deepEqual(select([course()]), { slug: null, canRenew: true, renewOrderCode: null, renewCredits: null, nextStartsAt: null, nextCredits: null });
  assert.deepEqual(select([course({ can_renew: false, renew_order_code: 'AV-1' })]),
    { slug: null, canRenew: false, renewOrderCode: 'AV-1', renewCredits: null, nextStartsAt: null, nextCredits: null });
  assert.equal(select([course({ ai_credits: 20 })]).renewCredits, 20);
  assert.equal(select([course({ ai_credits: 0 })]).renewCredits, null);
  // Only a literal `true` offers a renewal.
  assert.equal(select([course({ can_renew: 'yes' })]).canRenew, false);
});

test('slug: the course page to renew on; two terms of one course give the term that can renew', () => {
  assert.equal(select([course({ product_slug: ' writing-65 ' })]).slug, 'writing-65');
  assert.equal(select([course({ product_slug: 7 })]).slug, null);
  const old = course({ course_code: 'W65', product_slug: 'writing-v1', can_renew: false });
  const now = course({ course_code: 'W65', product_slug: 'writing-v2', can_renew: true });
  assert.equal(select([old, now]).slug, 'writing-v2');
  assert.equal(select([now, old]).slug, 'writing-v2');
});

test('two online courses with the skill: null, never a guess', () => {
  assert.equal(select([course(), course({ can_renew: false })]), null);
});

test('an expired course is not counted', () => {
  assert.equal(select([course({ state: 'expired' })]), null);
  assert.equal(select([course({ state: 'revoked' })]), null);
  // Still marked active but past its date.
  assert.equal(select([course({ expires_at: '2026-12-01T00:00:00Z' })]), null);
  // An expired one beside a live one leaves the live one as the single answer.
  assert.deepEqual(select([course({ state: 'expired', can_renew: false }), course()]),
    { slug: null, canRenew: true, renewOrderCode: null, renewCredits: null, nextStartsAt: null, nextCredits: null });
  // No end date: still active.
  assert.equal(select([course({ expires_at: null })]).canRenew, true);
});

test('a course without the skill, or not an online course, is not counted', () => {
  assert.equal(select([course({ features: ['speaking'] })]), null);
  assert.equal(select([course({ features: undefined })]), null);
  assert.equal(select([course({ kind: 'class' })]), null);
  assert.equal(select([course({ kind: null })]), null);
  assert.deepEqual(select([course({ features: ['speaking'] }), course({ kind: 'class' }), course({ can_renew: false })]),
    { slug: null, canRenew: false, renewOrderCode: null, renewCredits: null, nextStartsAt: null, nextCredits: null });
  assert.equal(selectOnlineSkillCourse({ items: [course()] }, 'speaking', NOW).canRenew, true);
  assert.equal(selectOnlineSkillCourse({ items: [course({ features: ['writing'] })] }, 'speaking', NOW), null);
});

test('renew href: the open order when it resolves, else the course list', () => {
  const live = (href) => href;
  assert.equal(courseRenewHref({ renewOrderCode: 'AV 1/2' }, live), '/enroll/AV%201%2F2');
  assert.equal(courseRenewHref({ renewOrderCode: null }, live), '/courses');
  // COURSE-RENEW-PENDING-ORDER-1 (D-436) intentional change: an open order
  // whose page is not live gives no link, never /courses (no second purchase).
  assert.equal(courseRenewHref({ renewOrderCode: 'AV-1' }, (href) => (href === '/courses' ? href : null)), null);
  assert.equal(courseRenewHref({ renewOrderCode: null }, () => null), null);
});

test('renew action: an open order wins over can_renew; never falls back to a purchase link', () => {
  const live = (href) => href;
  const onlyCourses = (href) => (href === '/courses' ? href : null);
  // (a) order, active or expired, even with can_renew true.
  assert.deepEqual(courseRenewAction({ renewOrderCode: 'AVER-ABC234', canRenew: false }, live),
    { kind: 'order', href: '/enroll/AVER-ABC234' });
  assert.deepEqual(courseRenewAction({ renewOrderCode: 'AVER-ABC234', canRenew: true }, live, () => '/courses/x/enroll'),
    { kind: 'order', href: '/enroll/AVER-ABC234' });
  // /enroll not live → null, not the course list nor the renew page.
  assert.equal(courseRenewAction({ renewOrderCode: 'AVER-ABC234', canRenew: true }, onlyCourses), null);
  assert.equal(courseRenewAction({ renewOrderCode: 'AVER-ABC234', canRenew: true }, () => null, () => '/courses/x/enroll'), null);
  // (b) can_renew: the caller's renew page, default the live course list.
  assert.deepEqual(courseRenewAction({ renewOrderCode: null, canRenew: true }, live), { kind: 'renew', href: '/courses' });
  assert.deepEqual(courseRenewAction({ renewOrderCode: null, canRenew: true }, live, () => '/courses/x/enroll'),
    { kind: 'renew', href: '/courses/x/enroll' });
  assert.equal(courseRenewAction({ renewOrderCode: null, canRenew: true }, () => null), null);
  // (c) neither.
  assert.equal(courseRenewAction({ renewOrderCode: null, canRenew: false }, live), null);
  assert.equal(courseRenewAction(null, live), null);
});

test('renew order for a skill: read apart from the purchase rule, one code only', () => {
  const row = (over) => ({ kind: 'online', state: 'expired', expires_at: '2020-01-01T00:00:00Z',
    features: ['writing'], can_renew: false, renew_order_code: null, ...over });
  assert.equal(onlineSkillRenewOrder({ items: [row({ renew_order_code: 'AVER-A' })] }, 'writing'), 'AVER-A');
  assert.equal(onlineSkillRenewOrder({ items: [row({ state: 'active', renew_order_code: 'AVER-A' })] }, 'writing'), 'AVER-A');
  // Several codes → ambiguous; a code on another skill or a class row is not ours.
  assert.equal(onlineSkillRenewOrder({ items: [row({ renew_order_code: 'AVER-A' }), row({ renew_order_code: 'AVER-B' })] }, 'writing'), null);
  assert.equal(onlineSkillRenewOrder({ items: [row({ features: ['speaking'], renew_order_code: 'AVER-A' })] }, 'writing'), null);
  assert.equal(onlineSkillRenewOrder({ items: [row({ kind: 'class', renew_order_code: 'AVER-A' })] }, 'writing'), null);
  assert.equal(onlineSkillRenewOrder({ items: [row({ state: 'revoked', renew_order_code: 'AVER-A' })] }, 'writing'), null);
  assert.equal(onlineSkillRenewOrder({ items: [row({})] }, 'writing'), null);
  assert.equal(onlineSkillRenewOrder(null, 'writing'), null);
});

test('two terms of the same course collapse to one; future term exposes nextStartsAt and nextCredits (611)', () => {
  const twoRunning = [
    course({ course_code: 'W-65', starts_at: '2026-11-01T00:00:00Z', can_renew: false }),
    course({ course_code: 'W-65', starts_at: '2026-12-01T00:00:00Z', can_renew: true }),
  ];
  assert.equal(onlineCoursesWithSkill({ items: twoRunning }, 'writing', NOW).length, 1);
  assert.deepEqual(select(twoRunning), {
    slug: null, canRenew: true, renewOrderCode: null, renewCredits: null, nextStartsAt: null, nextCredits: null,
  });

  const earlyRenew = [
    course({ course_code: 'W-65', starts_at: '2026-11-01T00:00:00Z', can_renew: true }),
    course({
      course_code: 'W-65',
      starts_at: '2027-02-05T23:59:59.999999+07:00',
      expires_at: '2027-05-06T00:00:00Z',
      can_renew: false,
      credits: { balance: 40 },
    }),
  ];
  assert.deepEqual(select(earlyRenew), {
    slug: null,
    canRenew: false,
    renewOrderCode: null,
    renewCredits: null,
    nextStartsAt: '2027-02-05T23:59:59.999999+07:00',
    nextCredits: 40,
  });
});

test('1246: the one expired course to renew, only when nothing else is a possible answer', () => {
  const ended = (over = {}) => course({
    course_code: 'W65', product_slug: 'writing-65', state: 'expired', expires_at: '2026-12-01T00:00:00Z', ...over,
  });
  const pick = (...items) => selectExpiredSkillCourse({ items }, 'writing');
  assert.deepEqual(pick(ended()), {
    slug: 'writing-65', canRenew: true, renewOrderCode: null, renewCredits: null, nextStartsAt: null, nextCredits: null,
  });
  assert.equal(pick(ended({ course_code: null })).slug, 'writing-65');
  assert.equal(pick(ended(), ended({ course_code: 'S65', features: ['speaking'] })).slug, 'writing-65');
  for (const raw of [null, {}, { items: 'x' }, { items: [null] }]) assert.equal(selectExpiredSkillCourse(raw, 'writing'), null);

  // Two courses: by code, and a row without a code is a course of its own.
  assert.equal(pick(ended(), ended({ course_code: 'W70' })), null);
  assert.equal(pick(ended(), ended({ course_code: null })), null);
  assert.equal(pick(ended({ features: ['speaking'] })), null);
  // Something runs or starts soon: a class, another skill, a later term, or a row only this device calls expired.
  assert.equal(pick(ended(), course({ kind: 'class', course_code: 'C1' })), null);
  assert.equal(pick(ended(), course({ kind: null, course_code: null })), null);
  assert.equal(pick(ended(), course({ course_code: 'S65', features: ['speaking'] })), null);
  assert.equal(pick(ended(), course({ course_code: 'W65', starts_at: '2099-01-01T00:00:00Z', expires_at: '2099-04-01T00:00:00Z' })), null);
  assert.equal(pick(course({ course_code: 'W65', expires_at: '2020-01-01T00:00:00Z' })), null);
  // A class that has ended does not count.
  assert.equal(pick(ended(), ended({ kind: 'class', course_code: 'C1' })).slug, 'writing-65');

  // The latest term decides; on the same end date the one that can be renewed.
  const older = ended({ product_slug: 'writing-v1', expires_at: '2026-09-01T00:00:00Z' });
  assert.equal(pick(older, ended({ product_slug: 'writing-v2' })).slug, 'writing-v2');
  assert.equal(pick(older, ended({ can_renew: false })), null);
  assert.equal(pick(ended({ can_renew: false }), ended({ product_slug: 'writing-v2' })).slug, 'writing-v2');
  // An order on any term of the course: never a second purchase.
  assert.equal(pick(older, ended({ renew_order_code: 'AV-1' })), null);
  assert.equal(pick({ ...older, renew_order_code: 'AV-1' }, ended()), null);
});
