// LEARNERCORE-0063 FR-065: decisions of "Lần đầu vào" at /start.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  START_BANDS,
  bandOptions,
  goalPayload,
  hasActiveOnlineCourse,
  hasClass,
  startRedirect,
  startingPoint,
} from '../lib/start-flow-model.mjs';

describe('start flow model', () => {
  test('shown once: done → /home; a valid next wins; an unsafe next is ignored', () => {
    const v2 = { onboarding_completed: false, learner_v2_enabled: true };
    assert.equal(startRedirect(v2, null), null);
    assert.equal(startRedirect({ ...v2, onboarding_completed: true }, null), '/home');
    assert.equal(startRedirect(v2, '/enroll/writing-6'), '/enroll/writing-6');
    assert.equal(startRedirect(v2, '//evil.com'), null);
    assert.equal(startRedirect(v2, 'https://evil.com'), null);
  });

  test('learner_v2 off or missing → legacy /onboarding; done still → /home', () => {
    assert.equal(startRedirect({ onboarding_completed: false, learner_v2_enabled: false }, null), '/onboarding');
    assert.equal(startRedirect({ onboarding_completed: false }, null), '/onboarding');
    assert.equal(startRedirect(null, null), '/onboarding');
    assert.equal(startRedirect({ onboarding_completed: true, learner_v2_enabled: false }, null), '/home');
    assert.equal(startRedirect({ onboarding_completed: false, learner_v2_enabled: false }, '/enroll/writing-6'), '/enroll/writing-6');
  });

  test('online course only from an active online item of /api/me/courses', () => {
    assert.equal(hasActiveOnlineCourse({ items: [{ kind: 'online', state: 'active' }] }), true);
    assert.equal(hasActiveOnlineCourse({ items: [{ kind: 'online', state: 'expired' }] }), false);
    assert.equal(hasActiveOnlineCourse({ items: [{ kind: 'class', state: 'active' }] }), false);
    assert.equal(hasActiveOnlineCourse(null), false);
    assert.equal(hasActiveOnlineCourse({ detail: 'Not Found' }), false);
  });

  test('class from has_class === true only', () => {
    assert.equal(hasClass({ has_class: true }), true);
    assert.equal(hasClass({ has_class: 'true' }), false);
    assert.equal(hasClass(null), false);
  });

  test('pre-chosen point: class hides step 3, then online, else none', () => {
    assert.equal(startingPoint({ online: true, inClass: true }), 'class');
    assert.equal(startingPoint({ online: true, inClass: false }), 'online');
    assert.equal(startingPoint({ online: false, inClass: false }), 'none');
  });

  test('goal body carries only what was set and valid', () => {
    assert.deepEqual(goalPayload({ band: '', examDate: '' }), {});
    assert.deepEqual(goalPayload({ band: '6.5', examDate: '' }), { target_band: 6.5 });
    assert.deepEqual(goalPayload({ band: '9.5', examDate: '2027-03-01' }), { exam_date: '2027-03-01' });
    assert.deepEqual(goalPayload({ band: '7.0', examDate: '2027-13-45' }), { target_band: 7 });
  });

  test('against a saved goal: only what changed, and an emptied date is null', () => {
    const saved = { band: '6.5', examDate: '2027-03-20' };
    assert.deepEqual(goalPayload(saved, saved), {});
    assert.deepEqual(goalPayload({ band: '6.5', examDate: '' }, saved), { exam_date: null });
    assert.deepEqual(goalPayload({ band: '7.0', examDate: '2027-04-01' }, saved), { target_band: 7, exam_date: '2027-04-01' });
    assert.deepEqual(goalPayload({ band: '', examDate: '2027-03-20' }, saved), {});
    assert.deepEqual(goalPayload({ band: '9.0', examDate: '' }, { band: '9.0', examDate: '' }), {});
    assert.deepEqual(goalPayload({ band: '6.5', examDate: '12027-03-20' }, saved), {});
  });

  test('band choices: a saved band outside them joins in order; null leaves the blank out', () => {
    const values = (saved, empty) => bandOptions(saved, empty).map((o) => o.value);
    assert.deepEqual(bandOptions('', 'Chưa biết')[0], { value: '', label: 'Chưa biết' });
    assert.deepEqual(values('', 'x'), ['', ...START_BANDS]);
    assert.deepEqual(values('9.0', null), [...START_BANDS, '9.0']);
    assert.deepEqual(values('3.5', null), ['3.5', ...START_BANDS]);
    assert.deepEqual(values('6.5', null), [...START_BANDS]);
  });
});
