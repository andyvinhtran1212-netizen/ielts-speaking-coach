// Mục 494: with `learner_v2` the first visit is `/start`; without it, or with
// `?view=all`, `/onboarding` is unchanged.
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { OnboardingBehavior } from '@/app/(authed-onboarding)/onboarding/onboarding-behavior';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const original = window.location;
const replace = vi.fn();

function open(search: string, profile: Record<string, unknown>) {
  Object.defineProperty(window, 'location', { configurable: true, value: { ...original, pathname: '/onboarding', search, hash: '', replace } });
  const get = vi.fn(async () => ({
    id: 'learner-1', email: 'a@example.test', display_name: null, avatar_url: null, role: 'student',
    is_active: true, onboarding_completed: false, target_band: null, exam_date: null, self_level: null,
    preferred_topics: [], permissions: [], vocab_bank_enabled: false, d1_enabled: false, d3_enabled: false,
    flashcard_enabled: false, vocab_curated_enabled: false, ...profile,
  }));
  Object.assign(window, { api: { get, getWith: get, patch: vi.fn() } });
  render(<OnboardingBehavior />);
}

beforeEach(() => replace.mockReset());
afterEach(() => {
  cleanup();
  delete (window as any).api;
  Object.defineProperty(window, 'location', { configurable: true, value: original });
});

it.each([
  ['', '/start'],
  ['?next=%2Fcourse%2Fassigned%3Ftab%3D1', '/start?next=%2Fcourse%2Fassigned%3Ftab%3D1'],
])('flag on: %s goes to %s without drawing the old steps', async (search, target) => {
  open(search, { learner_v2_enabled: true });
  await waitFor(() => expect(replace).toHaveBeenCalledWith(target));
  expect(replace).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('heading')).toBeNull();
  expect(screen.getByRole('status').textContent).toBe('Đang kiểm tra tài khoản…');
});

it.each([
  ['flag off', '', { learner_v2_enabled: false }],
  ['flag missing', '', {}],
  ['?view=all', '?view=all', { learner_v2_enabled: true }],
])('%s: keeps the old steps', async (_name, search, profile) => {
  open(search, profile);
  expect(await screen.findByLabelText(/Mục tiêu band score/)).toBeTruthy();
  expect(replace).not.toHaveBeenCalled();
});

it.each([
  ['/home', { onboarding_completed: true }],
  ['/login', { is_active: false }],
])('flag on: %s still comes first', async (target, profile) => {
  open('', { learner_v2_enabled: true, ...profile });
  await waitFor(() => expect(replace).toHaveBeenCalledWith(target));
  expect(replace).toHaveBeenCalledTimes(1);
});
