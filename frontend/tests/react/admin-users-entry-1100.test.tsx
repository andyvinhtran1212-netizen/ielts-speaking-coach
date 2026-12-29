// Item 1100 (D-1431), first part: the Users page is the only place that issues
// a code to one person and creates a learner profile from an account, so the
// new admin frame needs a way to reach it.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/learners',
  useSearchParams: () => new URLSearchParams(''),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1', email: 'admin@example.test' }) }));

import { AdminLearners } from '@/app/(authed-admin)/(learners)/admin/learners/admin-learners';
import { AdminActivationCodes } from '@/app/(authed-admin)/(users)/admin/activation-codes/admin-activation-codes';

beforeEach(() => {
  const get = (path: string) => {
    if (path.startsWith('/admin/learners')) return Promise.resolve({ items: [], total: 0, page: 1, page_size: 25, sources_failed: [], undecided: [] });
    if (path.startsWith('/admin/cohorts')) return Promise.resolve({ cohorts: [] });
    if (path.startsWith('/admin/access-codes')) return Promise.resolve([]);
    return Promise.resolve({ items: [] });
  };
  Object.assign(window, { api: { get: vi.fn(get), getWith: vi.fn(get) } });
});
afterEach(() => { cleanup(); });

it('the learner directory links to the Users page', async () => {
  render(<AdminLearners />);
  expect((await screen.findByRole('link', { name: 'Tài khoản và mã' })).getAttribute('href')).toBe('/admin/users');
});

it('the code ledger links to the Users page for a code for one person', async () => {
  render(<AdminActivationCodes />);
  expect((await screen.findByRole('link', { name: 'Tạo mã cho một người' })).getAttribute('href')).toBe('/admin/users');
  await screen.findByText('Không có mã phù hợp');
});
