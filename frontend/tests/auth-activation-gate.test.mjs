// W-03 — client half of the activation gate (lib/auth/activation-gate.mjs) and
// its wiring: every fully signed-in AuthedShell layout passes `activationGate`,
// hybrid layouts (authGated=false) keep their public modes, and the provider
// probes the canonical /auth/check-active route. Rendered behaviour (redirect,
// fail-open, no flash) lives in tests/react/auth-activation-gate.test.tsx.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  ACTIVATION_EXEMPT_PREFIXES,
  INACTIVE_OPEN_PATHS,
  activationDecision,
  isInactiveOpenPath,
  isRememberedActive,
  rememberActive,
  requiresActivation,
} from '../lib/auth/activation-gate.mjs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('learner and staff paths require activation; only /login does not', () => {
  for (const path of ['/home', '/onboarding', '/practice/session', '/writing/dashboard',
    '/listening', '/profile', '/course/assigned', '/administrator-notes', '/instructors-faq',
    // Q-13 — a staff role does not replace activation.
    '/admin', '/admin/users', '/instructor', '/instructor/grade', '/instructor/compare']) {
    assert.equal(requiresActivation(path), true, path);
  }
  for (const path of ['/login', '/login/', '/teacher-resources', '/teacher-resources/']) {
    assert.equal(requiresActivation(path), false, path);
  }
  assert.equal(requiresActivation('/loginx'), true);
  assert.equal(requiresActivation('/teacher-resourcesx'), true);
  assert.equal(requiresActivation('/admin/teacher-resources'), true);
  assert.equal(requiresActivation(undefined), false);
  assert.deepEqual([...ACTIVATION_EXEMPT_PREFIXES], ['/login', '/teacher-resources']);
});

test('only a well-formed 2xx answer decides; everything else fails open', () => {
  assert.equal(activationDecision(true, { is_active: true }), 'active');
  assert.equal(activationDecision(true, { is_active: false }), 'inactive');
  assert.equal(activationDecision(false, { is_active: false }), 'unknown');
  assert.equal(activationDecision(true, { is_active: 'false' }), 'unknown');
  assert.equal(activationDecision(true, null), 'unknown');
});

test('LEARNERCORE-0063 FR-091/FR-093: inactive_open needs suspended=false and learner_v2_enabled=true exactly', () => {
  assert.equal(activationDecision(true, { is_active: false, suspended: false, learner_v2_enabled: true }), 'inactive_open');
  assert.equal(activationDecision(true, { is_active: false, suspended: true, learner_v2_enabled: true }), 'inactive');
  assert.equal(activationDecision(true, { is_active: false, suspended: false, learner_v2_enabled: false }), 'inactive');
  // A missing or odd field is the old path (FR-093).
  assert.equal(activationDecision(true, { is_active: false, suspended: false }), 'inactive');
  assert.equal(activationDecision(true, { is_active: false, learner_v2_enabled: true }), 'inactive');
  assert.equal(activationDecision(true, { is_active: false, suspended: false, learner_v2_enabled: 'true' }), 'inactive');
  // An active account is active whatever the flag says; a failed probe still fails open.
  assert.equal(activationDecision(true, { is_active: true, suspended: false, learner_v2_enabled: true }), 'active');
  assert.equal(activationDecision(false, { is_active: false, suspended: false, learner_v2_enabled: true }), 'unknown');
});

test('FR-091: open pages match by path segment, not by string prefix', () => {
  for (const path of ['/home', '/home/', '/start', '/start/goal', '/account', '/account/orders',
    '/profile', '/help', '/help/thanh-toan']) {
    assert.equal(isInactiveOpenPath(path), true, path);
  }
  for (const path of ['/homework', '/home/v2', '/starter', '/accounting', '/profile/v2',
    '/profiles', '/helpdesk', '/listening', '/practice', '/tests', '/course', '/my-class',
    '/onboarding', '/admin', '/', '', undefined, 'home']) {
    assert.equal(isInactiveOpenPath(path), false, String(path));
  }
  assert.deepEqual(INACTIVE_OPEN_PATHS.map((p) => p.path), ['/home', '/start', '/account', '/profile', '/help']);
});

test('per-tab confirmation is keyed by account and survives storage errors', () => {
  const rows = new Map();
  const store = { getItem: (k) => rows.get(k) ?? null, setItem: (k, v) => rows.set(k, v) };
  assert.equal(isRememberedActive(store, 'A'), false);
  rememberActive(store, 'A');
  assert.equal(isRememberedActive(store, 'A'), true);
  assert.equal(isRememberedActive(store, 'B'), false);
  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
  assert.doesNotThrow(() => rememberActive(broken, 'A'));
  assert.equal(isRememberedActive(broken, 'A'), false);
  assert.equal(isRememberedActive(null, 'A'), false);
});

test('AuthedShell gates fully signed-in layouts and leaves hybrid layouts public', () => {
  const shell = read('components/authed-shell.tsx');
  // G09-T19: the staff quick-search dialog may sit beside the page, inside the gate.
  // PUBLICSITE-0059 FR-016: so may the maintenance screen (it only listens to a window event).
  assert.match(shell, /<AuthProvider activationGate=\{authGated\}>\s*\{children\}\s*(?:\{quickSearch && <StaffQuickSearch door=\{quickSearch\} \/>\}\s*)?(?:\{\/\*[^*]*\*\/\}\s*)?<RedirectNotice \/>\s*(?:<MaintenanceGate \/>\s*)?(?:<SessionExpiredGate \/>\s*)?<\/AuthProvider>/);
  const provider = read('lib/auth/auth-provider.tsx');
  assert.match(provider, /getCurrentActiveStatus\(\)/);
  assert.match(provider, /window\.location\.replace\('\/login'\)/);
  // /login itself never mounts the gated provider (no redirect loop).
  assert.doesNotMatch(read('app/(public-auth)/layout.tsx'), /AuthProvider|AuthedShell/);
});
