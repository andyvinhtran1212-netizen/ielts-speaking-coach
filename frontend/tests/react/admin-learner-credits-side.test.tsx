// ADMINIA-0074 mục 136 · D-474: right column courses, expiry and credits from G04.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ search: '', push: vi.fn(), replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/learners/x',
  useSearchParams: () => new URLSearchParams(nav.search),
  useRouter: () => ({ push: nav.push, replace: nav.replace }),
}));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1' }) }));

import { AdminLearnerProfile } from '@/app/(authed-admin)/(learners)/admin/learners/[ref]/admin-learner-profile';
import { userIdFromRef } from '@/lib/admin-credits-model.mjs';

const UID1 = '10000000-0000-0000-0000-000000000001';
const UID2 = '10000000-0000-0000-0000-0000000000b2';
const U1 = `u-${UID1}`;
const U2 = `u-${UID2}`;
const S1 = 's-20000000-0000-0000-0000-000000000002';

const baseSummary = (name = 'Nguyễn Minh Anh') => ({
  name,
  cohorts: [{ id: 'c1', name: 'Tue–Thu 19:30' }],
  courses: null,
  status: { level: 'ok', reasons: [] },
  goal: { target_band: 6.5, exam_date: null, source: 'admin' },
  overdue: { count: 0, latest_title: null },
  recent_bands: { writing: [6], speaking: [] },
  last_active_at: null,
  latest_note: null,
});

const overview = () => ({
  alerts: { open: [], checked_off: [], undecided: [] },
  goal: { admin: { target_band: 6.5, target_date: null }, learner: { target_band: 6.5, exam_date: null }, conflict: false, estimated_band: null },
  continuity: { weeks: Array.from({ length: 8 }, () => [false, false, false, false, false, false, false]), streak_days: 0, minutes_this_week: 0, minutes_last_week: 0 },
  assigned: { on_time: 0, late: 0, missing: 0, undecided: 0, open: [], overdue: [] },
  scores: { grammar: [], writing: [], speaking: [], mock: [], milestones: null },
  side: { due_notes: null, courses: null, credits_left: null, credits_carried: null },
  sources_failed: [],
});

const api = { getWith: vi.fn(), post: vi.fn(), postWith: vi.fn(), patch: vi.fn(), deleteWith: vi.fn() };

beforeEach(() => {
  nav.search = '';
  nav.push.mockReset();
  nav.replace.mockReset();
  api.getWith.mockReset();
  window.sessionStorage.clear();
  Object.assign(window, { api });
});

afterEach(() => {
  cleanup();
});

describe('AdminLearnerProfile right column credits side (mục 136)', () => {
  it('shows courses, carry note, credits balance, valid credits link, and removes old placeholder text', async () => {
    api.getWith.mockImplementation((path: string) => {
      if (path === `/admin/learners/${U1}`) {
        return Promise.resolve({
          ref: U1,
          canonical_ref: U1,
          summary: baseSummary(),
          sources_failed: [],
          account: { user_id: UID1, role: 'student', is_active: true },
        });
      }
      if (path === `/admin/learners/${U1}/overview`) return Promise.resolve(overview());
      if (path === `/admin/users/${UID1}/access`) {
        return Promise.resolve({
          items: [
            {
              entitlement_id: 'e1',
              kind: 'online',
              title: 'IELTS 6.5',
              short_title: 'IELTS 6.5',
              state: 'active',
              expires_at: '2027-03-20T00:00:00Z',
              credits: { balance: 12, carry_balance: 4, carry_expires_at: '2027-01-20T00:00:00Z' },
            },
          ],
          credits: { total: 12, by_kind: { online: 12, class: 0 } },
          events: [],
        });
      }
      if (path.startsWith(`/admin/users/${UID1}/credits`)) {
        return Promise.resolve({ balance: 12, items: [], next_cursor: null });
      }
      return Promise.reject(new Error(`unexpected path: ${path}`));
    });

    render(<AdminLearnerProfile learnerRef={U1} />);
    await screen.findByText('IELTS 6.5 · Còn hiệu lực · 20/03/2027');
    expect(screen.getByText('12 lượt')).toBeTruthy();
    expect(screen.getByText('trong đó 4 lượt chuyển, dùng tới 20/01/2027')).toBeTruthy();
    expect(screen.queryByText(/cần dữ liệu khoá học/i)).toBeNull();

    const link = screen.getByRole('link', { name: 'Xem chi tiết lượt chấm' });
    const href = link.getAttribute('href') ?? '';
    const refParam = new URL(href, 'https://example.test').searchParams.get('ref');
    expect(userIdFromRef(refParam)).toBe(UID1);
  });

  it('shows "Chưa có tài khoản" with no credits link and makes no G04 calls when unlinked', async () => {
    api.getWith.mockImplementation((path: string) => {
      if (path === `/admin/learners/${S1}`) {
        return Promise.resolve({ ref: S1, canonical_ref: S1, summary: baseSummary(), sources_failed: [], account: null });
      }
      return Promise.resolve(overview());
    });

    render(<AdminLearnerProfile learnerRef={S1} />);
    const courses = await screen.findByRole('region', { name: 'Khoá và hạn' });
    const credits = screen.getByRole('region', { name: 'Lượt chấm còn' });
    expect(within(courses).getByText('Chưa có tài khoản')).toBeTruthy();
    expect(within(credits).getByText('Chưa có tài khoản')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Xem chi tiết lượt chấm' })).toBeNull();
    expect(api.getWith.mock.calls.some(([p]) => String(p).startsWith('/admin/users/'))).toBe(false);
  });

  it('marks the whole credits side as "Chưa đọc được" with Tải lại when either API fails, never printing 0', async () => {
    let failCredits = true;
    api.getWith.mockImplementation((path: string) => {
      if (path === `/admin/learners/${U1}`) {
        return Promise.resolve({
          ref: U1,
          canonical_ref: U1,
          summary: baseSummary(),
          sources_failed: [],
          account: { user_id: UID1, role: 'student', is_active: true },
        });
      }
      if (path === `/admin/learners/${U1}/overview`) return Promise.resolve(overview());
      if (path === `/admin/users/${UID1}/access`) {
        return Promise.resolve({ items: [], credits: { total: 0, by_kind: { online: 0, class: 0 } }, events: [] });
      }
      if (path.startsWith(`/admin/users/${UID1}/credits`)) {
        return failCredits
          ? Promise.reject(Object.assign(new Error('Credits down'), { status: 503 }))
          : Promise.resolve({ balance: 0, items: [], next_cursor: null });
      }
      return Promise.reject(new Error(`unexpected path: ${path}`));
    });

    render(<AdminLearnerProfile learnerRef={U1} />);
    const courses = await screen.findByRole('region', { name: 'Khoá và hạn' });
    const credits = screen.getByRole('region', { name: 'Lượt chấm còn' });
    await within(courses).findByRole('alert');
    expect(within(courses).getByText(/Chưa đọc được/)).toBeTruthy();
    expect(within(credits).getByText(/Chưa đọc được/)).toBeTruthy();
    expect(within(credits).queryByText(/0 lượt/)).toBeNull();

    failCredits = false;
    fireEvent.click(within(credits).getByRole('button', { name: 'Tải lại' }));
    await screen.findByText('Không có khoá');
    expect(within(credits).getByText('0 lượt')).toBeTruthy();
  });

  it('aborts the old learner request and never leaks numbers when switching learners mid-flight', async () => {
    const signals: AbortSignal[] = [];
    let resolveAccess1: (v: unknown) => void = () => undefined;

    api.getWith.mockImplementation((path: string, _params: unknown, opts?: { signal?: AbortSignal }) => {
      if (path === `/admin/learners/${U1}`) {
        return Promise.resolve({ ref: U1, canonical_ref: U1, summary: baseSummary('Học viên A'), sources_failed: [], account: { user_id: UID1, role: 'student', is_active: true } });
      }
      if (path === `/admin/learners/${U2}`) {
        return Promise.resolve({ ref: U2, canonical_ref: U2, summary: baseSummary('Học viên B'), sources_failed: [], account: { user_id: UID2, role: 'student', is_active: true } });
      }
      if (path.endsWith('/overview')) return Promise.resolve(overview());
      if (path === `/admin/users/${UID1}/access`) {
        if (opts?.signal) signals.push(opts.signal);
        return new Promise((r) => { resolveAccess1 = r; });
      }
      if (path.startsWith(`/admin/users/${UID1}/credits`)) {
        return Promise.resolve({ balance: 99, items: [], next_cursor: null });
      }
      if (path === `/admin/users/${UID2}/access`) {
        return Promise.resolve({ items: [{ entitlement_id: 'e2', kind: 'online', title: 'Khoá B', short_title: 'Khoá B', state: 'active', expires_at: null, credits: { balance: 3, carry_balance: 0, carry_expires_at: null } }], events: [] });
      }
      if (path.startsWith(`/admin/users/${UID2}/credits`)) {
        return Promise.resolve({ balance: 3, items: [], next_cursor: null });
      }
      return Promise.reject(new Error(`unexpected path: ${path}`));
    });

    const { rerender } = render(<AdminLearnerProfile learnerRef={U1} />);
    await waitFor(() => expect(signals.length).toBe(1));
    rerender(<AdminLearnerProfile learnerRef={U2} />);

    await screen.findByText('Khoá B · Còn hiệu lực');
    expect(screen.getByText('3 lượt')).toBeTruthy();
    expect(signals[0].aborted).toBe(true);

    resolveAccess1({ items: [{ entitlement_id: 'e1', kind: 'online', title: 'Khoá A', short_title: 'Khoá A', state: 'active', expires_at: null, credits: { balance: 99, carry_balance: 0, carry_expires_at: null } }], events: [] });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText('Khoá B · Còn hiệu lực')).toBeTruthy();
    expect(screen.getByText('3 lượt')).toBeTruthy();
    expect(screen.queryByText(/Khoá A|99 lượt/)).toBeNull();
  });

  it('renders not-yet-started course label and usable date while keeping server total 0 (1007 · D-1291)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-02-04T16:59:59Z'));
    try {
      api.getWith.mockImplementation((path: string) => {
        if (path === `/admin/learners/${U1}`) {
          return Promise.resolve({ ref: U1, canonical_ref: U1, summary: baseSummary(), sources_failed: [], account: { user_id: UID1, role: 'student', is_active: true } });
        }
        if (path === `/admin/learners/${U1}/overview`) return Promise.resolve(overview());
        if (path === `/admin/users/${UID1}/access`) {
          return Promise.resolve({
            items: [{
              entitlement_id: 'e-fut',
              kind: 'online',
              title: 'Kỳ mới',
              short_title: 'Kỳ mới',
              state: 'active',
              starts_at: '2027-02-04T17:00:00Z',
              expires_at: '2027-05-05T10:00:00Z',
              credits: { balance: 40, usable_from: '2027-02-04T17:00:00Z', carry_balance: 0, carry_expires_at: null },
            }],
            credits: { total: 0, by_kind: { online: 0, class: 0 } },
          });
        }
        if (path.startsWith(`/admin/users/${UID1}/credits`)) {
          return Promise.resolve({ balance: 0, items: [], next_cursor: null });
        }
        return Promise.reject(new Error(`unexpected path: ${path}`));
      });
      render(<AdminLearnerProfile learnerRef={U1} />);
      await screen.findByText('Kỳ mới · Chưa bắt đầu · dùng được từ 05/02/2027 · 05/05/2027');
      expect(screen.getByText('0 lượt')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});
