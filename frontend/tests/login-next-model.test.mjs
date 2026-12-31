import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  activationErrorMessage,
  inactiveBuyerDestination,
  loginDestination,
  normalizeAccessCode,
  normalizeLoginProfile,
} from '../lib/login-model.mjs';

describe('native login canonical model', () => {
  test('accepts only explicit canonical /auth/me booleans', () => {
    assert.deepEqual(normalizeLoginProfile({
      id: ' user-1 ', is_active: true, onboarding_completed: false,
    }), { id: 'user-1', isActive: true, onboardingCompleted: false, learnerV2: false });
    assert.equal(normalizeLoginProfile({
      id: 'user-1', is_active: true, onboarding_completed: false, learner_v2_enabled: true,
    }).learnerV2, true);
    // Soft flag: a wrong type is the old flow, never a rejected profile.
    assert.equal(normalizeLoginProfile({
      id: 'user-1', is_active: true, onboarding_completed: false, learner_v2_enabled: 'true',
    }).learnerV2, false);
    assert.equal(normalizeLoginProfile({ id: 'user-1', is_active: 'true', onboarding_completed: false }), null);
    assert.equal(normalizeLoginProfile({ id: 'user-1', is_active: true }), null);
    assert.equal(normalizeLoginProfile({ is_active: true, onboarding_completed: true }), null);
  });

  test('routes inactive, onboarding and ready accounts without a client-side guess', () => {
    assert.equal(loginDestination({ isActive: false, onboardingCompleted: false }), 'activate');
    assert.equal(loginDestination({ isActive: true, onboardingCompleted: false }), '/onboarding');
    assert.equal(loginDestination({ isActive: true, onboardingCompleted: true }), '/home');
    // G02-T15: a remembered page is used only once activation and onboarding are done.
    assert.equal(loginDestination({ isActive: true, onboardingCompleted: true }, '/writing/dashboard'), '/writing/dashboard');
    assert.equal(loginDestination({ isActive: true, onboardingCompleted: false }, '/writing/dashboard'), '/onboarding');
    assert.equal(loginDestination({ isActive: false, onboardingCompleted: true }, '/writing/dashboard'), 'activate');
    assert.equal(loginDestination({ isActive: true, onboardingCompleted: true }, '//evil.com'), '/home');
  });

  test('first sign-in goes to /start only with learner_v2 (LEARNERCORE-0063 FR-090, FR-065)', () => {
    const first = { isActive: true, onboardingCompleted: false };
    assert.equal(loginDestination({ ...first, learnerV2: true }), '/start');
    assert.equal(loginDestination({ ...first, learnerV2: false }), '/onboarding');
    assert.equal(loginDestination(first), '/onboarding');
    // A valid `next` wins over /start (ENROLL-0060 FR-031); an unsafe one does not.
    assert.equal(loginDestination({ ...first, learnerV2: true }, '/enroll/writing-6'), '/enroll/writing-6');
    assert.equal(loginDestination({ ...first, learnerV2: true }, '//evil.com'), '/start');
    // Flag off keeps the old order: onboarding before any `next`.
    assert.equal(loginDestination({ ...first, learnerV2: false }, '/enroll/writing-6'), '/onboarding');
    // Activation still comes first; onboarded accounts are unchanged.
    assert.equal(loginDestination({ isActive: false, onboardingCompleted: false, learnerV2: true }), 'activate');
    assert.equal(loginDestination({ isActive: true, onboardingCompleted: true, learnerV2: true }), '/home');
  });

  test('normalizes access codes using shared fixture cases (ACCESS-CODE-NORMALIZE-1, #219)', () => {
    const cases = JSON.parse(
      readFileSync(new URL('./fixtures/access-code-normalize-cases.json', import.meta.url), 'utf8'),
    );
    assert.ok(cases.length >= 10);
    for (const c of cases) {
      assert.equal(normalizeAccessCode(c.input), c.normalized, c.name);
    }
    assert.equal(normalizeAccessCode(null), '');
  });

  test('reads the activation error_code and keeps the Vietnamese rate-limit copy (F09)', () => {
    assert.equal(
      activationErrorMessage(429, { detail: { error_code: 'activate_rate_limited', retry_after_s: 42, message: 'x' } }),
      'Quá nhiều lần thử kích hoạt. Vui lòng đợi vài phút rồi thử lại.',
    );
    assert.equal(
      activationErrorMessage(429, { detail: { error_code: 'activate_rate_limited', retry_after_s: 42 } }),
      'Quá nhiều lần thử kích hoạt. Vui lòng đợi vài phút rồi thử lại.',
    );
    assert.equal(
      activationErrorMessage(503, { detail: { error_code: 'activation_unavailable', message: 'm', ref: 'r1' } }),
      'Chưa kiểm tra được lượt kích hoạt. Mã CHƯA được sử dụng — vui lòng thử lại sau ít phút.',
    );
  });

  test('keeps string details, falls back to a structured message, then to the HTTP status', () => {
    assert.equal(activationErrorMessage(400, { detail: 'Bạn đã kích hoạt mã này rồi.' }), 'Bạn đã kích hoạt mã này rồi.');
    assert.equal(
      activationErrorMessage(500, { detail: { error_code: 'internal_error', message: 'Đã xảy ra lỗi nội bộ, vui lòng thử lại.' } }),
      'Đã xảy ra lỗi nội bộ, vui lòng thử lại.',
    );
    for (const payload of [{}, null, { detail: { error_code: 'unknown' } }, { detail: '  ' }, { detail: ['x'] }]) {
      assert.equal(activationErrorMessage(502, payload), 'Kích hoạt thất bại (HTTP 502).');
    }
  });
});

describe('inactiveBuyerDestination (LOGIN-NEXT-INACTIVE-BUYER-1, D-317)', () => {
  const inactive = { isActive: false, onboardingCompleted: false };

  test('lets a not-activated buyer through to purchase-path pages and keeps search and hash', () => {
    assert.equal(inactiveBuyerDestination(inactive, '/courses'), '/courses');
    assert.equal(inactiveBuyerDestination(inactive, '/courses/'), '/courses/');
    assert.equal(inactiveBuyerDestination(inactive, '/courses/x'), '/courses/x');
    assert.equal(inactiveBuyerDestination(inactive, '/courses/x/enroll?ref=1'), '/courses/x/enroll?ref=1');
    assert.equal(inactiveBuyerDestination(inactive, '/courses/x/enroll?ref=1#top'), '/courses/x/enroll?ref=1#top');
    assert.equal(inactiveBuyerDestination(inactive, '/enroll/AVER-1'), '/enroll/AVER-1');
    assert.equal(inactiveBuyerDestination(inactive, '/teacher-resources'), '/teacher-resources');
    assert.equal(inactiveBuyerDestination(inactive, '/account/orders'), '/account/orders');
    assert.equal(inactiveBuyerDestination(inactive, '/account/orders/AVER-1'), '/account/orders/AVER-1');
  });

  test('refuses every other destination', () => {
    for (const next of ['/coursesX', '/courses-x/y', '/account/orders-x', '/enroll', '/enroll/', '/enroll/a/b', '/account',
      '/home', '//evil', '/login', '/writing/dashboard', 'courses', '', null, undefined]) {
      assert.equal(inactiveBuyerDestination(inactive, next), null, String(next));
    }
  });

  test('is null for an activated account and for a missing profile', () => {
    assert.equal(inactiveBuyerDestination({ isActive: true, onboardingCompleted: true }, '/courses/x/enroll'), null);
    assert.equal(inactiveBuyerDestination({ isActive: true, onboardingCompleted: false }, '/courses/x/enroll'), null);
    assert.equal(inactiveBuyerDestination(null, '/courses/x/enroll'), null);
    assert.equal(inactiveBuyerDestination({}, '/courses/x/enroll'), null);
  });

  test('loginDestination still reports activation first', () => {
    assert.equal(loginDestination(inactive, '/courses/x/enroll'), 'activate');
  });
});
