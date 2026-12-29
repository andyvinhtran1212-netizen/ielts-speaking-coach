// Item 1100 (D-1431), first part: the Users page is the only place that issues
// a code to one person and creates a learner profile from an account, so the
// new admin frame needs a way to reach it.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/learners',
  useSearchParams: () => new URLSearchParams(''),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1', email: 'admin@example.test' }) }));

import { AdminLearners } from '@/app/(authed-admin)/(learners)/admin/learners/admin-learners';
import { LearnerAccessTab } from '@/app/(authed-admin)/(learners)/admin/learners/[ref]/learner-access-tab';
import { AdminActivationCodes } from '@/app/(authed-admin)/(users)/admin/activation-codes/admin-activation-codes';
import { AdminUsers } from '@/app/(authed-admin)/(users)/admin/users/admin-users';

const USER_1 = {
  id: '10000000-0000-0000-0000-000000000001',
  email: 'alpha@example.test',
  display_name: 'Alpha Learner',
  role: 'student',
  is_active: true,
  created_at: '2026-10-01T00:00:00Z',
  sessions_today: 0,
  cohort_names: [],
  code_summary: { codes: [], code_count: 0, permissions: [], has_active_code: false },
};
const USER_2 = {
  id: '20000000-0000-0000-0000-000000000002',
  email: 'beta@example.test',
  display_name: 'Beta Instructor',
  role: 'instructor',
  is_active: true,
  created_at: '2026-10-02T00:00:00Z',
  sessions_today: 0,
  cohort_names: [],
  code_summary: { codes: [], code_count: 0, permissions: [], has_active_code: false },
};
const LEARNER_SUMMARY = {
  name: 'Alpha Learner',
  cohorts: [],
  courses: null,
  status: { level: 'ok', reasons: [] },
  goal: { target_band: null, exam_date: null, source: 'none' },
  overdue: { count: 0, latest_title: null },
  recent_bands: { writing: [], speaking: [] },
  last_active_at: null,
  latest_note: null,
};

beforeEach(() => {
  const get = (path: string) => {
    if (path.startsWith('/admin/learners')) return Promise.resolve({ items: [], total: 0, page: 1, page_size: 25, sources_failed: [], undecided: [] });
    if (path.startsWith('/admin/cohorts')) return Promise.resolve({ cohorts: [] });
    if (path.startsWith('/admin/access-codes')) return Promise.resolve([]);
    return Promise.resolve({ items: [] });
  };
  Object.assign(window, { api: { get: vi.fn(get), getWith: vi.fn(get) } });
});
afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

it('the learner directory links to the Users page', async () => {
  render(<AdminLearners />);
  expect((await screen.findByRole('link', { name: 'Tài khoản và mã' })).getAttribute('href')).toBe('/admin/users');
});

it('the code ledger links to the Users page for a code for one person', async () => {
  render(<AdminActivationCodes />);
  expect((await screen.findByRole('link', { name: 'Tạo mã cho một người' })).getAttribute('href')).toBe('/admin/users');
  await screen.findByText('Không có mã phù hợp');
});

it('the learner profile account-lock row links to Users with ?user=<account_id> and never email', async () => {
  const detail = {
    ref: `u-${USER_1.id}`,
    canonical_ref: `u-${USER_1.id}`,
    summary: LEARNER_SUMMARY,
    sources_failed: [],
    student_id: null,
    account: { user_id: USER_1.id, email: USER_1.email, role: 'student', is_active: true },
  };
  render(<LearnerAccessTab learnerRef={detail.ref} detail={detail as never} onChanged={vi.fn()} onRecordDone={vi.fn()} />);
  const link = await screen.findByRole('link', { name: 'trang Người dùng' });
  const href = link.getAttribute('href') || '';
  expect(href).toBe(`/admin/users?user=${USER_1.id}`);
  expect(href).not.toContain(USER_1.email);
  expect(href).not.toContain('@');
});

it('the learner profile without an account links to plain /admin/users', async () => {
  const detail = {
    ref: 's-no-account',
    canonical_ref: 's-no-account',
    summary: LEARNER_SUMMARY,
    sources_failed: [],
    student_id: 'student-1',
    account: null,
  };
  render(<LearnerAccessTab learnerRef={detail.ref} detail={detail as never} onChanged={vi.fn()} onRecordDone={vi.fn()} />);
  const link = await screen.findByRole('link', { name: 'trang Người dùng' });
  expect(link.getAttribute('href')).toBe('/admin/users');
});

it('filters /admin/users to ?user=<account_id> and clears back to all users', async () => {
  window.history.replaceState(null, '', `/admin/users?user=${USER_2.id}`);
  const get = (path: string) => {
    if (path === '/admin/users') return Promise.resolve([USER_1, USER_2]);
    if (path.startsWith('/admin/cohorts')) return Promise.resolve({ cohorts: [] });
    return Promise.resolve([]);
  };
  Object.assign(window, { api: { get: vi.fn(get), getWith: vi.fn(get) } });

  render(<AdminUsers initialUserId={USER_2.id} />);
  expect(await screen.findByText(USER_2.email)).toBeTruthy();
  expect(screen.queryByText(USER_1.email)).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Xem tất cả' }));
  expect(await screen.findByText(USER_1.email)).toBeTruthy();
  expect(screen.getByText(USER_2.email)).toBeTruthy();
  expect(window.location.search).toBe('');
});

it('shows not-found copy with "Xem tất cả" when ?user=<id> matches nobody', async () => {
  window.history.replaceState(null, '', '/admin/users?user=missing-id');
  const get = (path: string) => {
    if (path === '/admin/users') return Promise.resolve([USER_1]);
    if (path.startsWith('/admin/cohorts')) return Promise.resolve({ cohorts: [] });
    return Promise.resolve([]);
  };
  Object.assign(window, { api: { get: vi.fn(get), getWith: vi.fn(get) } });

  render(<AdminUsers initialUserId="missing-id" />);
  expect(await screen.findByText('Không tìm thấy tài khoản này')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Xem tất cả' }));
  expect(await screen.findByText(USER_1.email)).toBeTruthy();
  expect(window.location.search).toBe('');
});

it('shows error state and never not-found copy when loading users fails', async () => {
  window.history.replaceState(null, '', `/admin/users?user=${USER_1.id}`);
  const get = (path: string) => {
    if (path === '/admin/users') return Promise.reject(new Error('HTTP 500'));
    if (path.startsWith('/admin/cohorts')) return Promise.resolve({ cohorts: [] });
    return Promise.resolve([]);
  };
  Object.assign(window, { api: { get: vi.fn(get), getWith: vi.fn(get) } });

  render(<AdminUsers initialUserId={USER_1.id} />);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByText('Không tìm thấy tài khoản này')).toBeNull();
  expect(screen.queryByText('Không có tài khoản phù hợp')).toBeNull();
});
