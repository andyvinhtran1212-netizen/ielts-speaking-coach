import assert from 'node:assert/strict';
import test from 'node:test';

import { courseRenewHref, onlineCoursesWithSkill, selectOnlineSkillCourse } from '../lib/online-skill-course.mjs';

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
  assert.deepEqual(select([course()]), { canRenew: true, renewOrderCode: null, renewCredits: null });
  assert.deepEqual(select([course({ can_renew: false, renew_order_code: 'AV-1' })]),
    { canRenew: false, renewOrderCode: 'AV-1', renewCredits: null });
  assert.equal(select([course({ ai_credits: 20 })]).renewCredits, 20);
  assert.equal(select([course({ ai_credits: 0 })]).renewCredits, null);
  // Only a literal `true` offers a renewal.
  assert.equal(select([course({ can_renew: 'yes' })]).canRenew, false);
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
    { canRenew: true, renewOrderCode: null, renewCredits: null });
  // No end date: still active.
  assert.equal(select([course({ expires_at: null })]).canRenew, true);
});

test('a course without the skill, or not an online course, is not counted', () => {
  assert.equal(select([course({ features: ['speaking'] })]), null);
  assert.equal(select([course({ features: undefined })]), null);
  assert.equal(select([course({ kind: 'class' })]), null);
  assert.equal(select([course({ kind: null })]), null);
  assert.deepEqual(select([course({ features: ['speaking'] }), course({ kind: 'class' }), course({ can_renew: false })]),
    { canRenew: false, renewOrderCode: null, renewCredits: null });
  assert.equal(selectOnlineSkillCourse({ items: [course()] }, 'speaking', NOW).canRenew, true);
  assert.equal(selectOnlineSkillCourse({ items: [course({ features: ['writing'] })] }, 'speaking', NOW), null);
});

test('renew href: the open order when it resolves, else the course list', () => {
  const live = (href) => href;
  assert.equal(courseRenewHref({ renewOrderCode: 'AV 1/2' }, live), '/enroll/AV%201%2F2');
  assert.equal(courseRenewHref({ renewOrderCode: null }, live), '/courses');
  assert.equal(courseRenewHref({ renewOrderCode: 'AV-1' }, (href) => (href === '/courses' ? href : null)), '/courses');
  assert.equal(courseRenewHref({ renewOrderCode: null }, () => null), null);
});
