import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminUsersPanel } from '@/app/(authed-admin)/(users)/admin/users/admin-users-panel';
import { normalizeUsersPayload, selectUsers } from '@/lib/admin-users-model.mjs';

let getWith: ReturnType<typeof vi.fn>;
let usersResponse: unknown[];

beforeEach(() => {
  usersResponse = [];
  getWith = vi.fn(async (path: string) => {
    if (path === '/admin/users') return usersResponse;
    throw new Error(`unexpected getWith ${path}`);
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { getWith },
  });
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

describe('Mục 660 (D-795) — AdminUsersPanel code lookup failure & null sessions', () => {
  it('hides both create and remove buttons, shows warning cells, and renders dashes on failure, then restores on clean reload', async () => {
    usersResponse = [
      {
        id: 'u-failed-empty',
        email: 'failed-empty@example.test',
        display_name: 'Failed Empty',
        role: 'student',
        is_active: true,
        created_at: '2026-12-20T00:00:00Z',
        sessions_today: null,
        cohort_names: [],
        cohort_lookup_failed: false,
        code_summary: {
          codes: [],
          code_count: 0,
          code_type: null,
          permissions: [],
          has_active_code: false,
          lookup_failed: true,
        },
      },
      {
        id: 'u-failed-with-code',
        email: 'failed-coded@example.test',
        display_name: 'Failed Coded',
        role: 'student',
        is_active: true,
        created_at: '2026-12-19T00:00:00Z',
        sessions_today: 0,
        cohort_names: [],
        cohort_lookup_failed: false,
        code_summary: {
          codes: [{ id: 'c-1', code: 'SHOULD-HIDE', code_type: 'direct' }],
          code_count: 1,
          code_type: 'direct',
          permissions: ['all'],
          has_active_code: true,
          lookup_failed: true,
        },
      },
    ];

    render(<AdminUsersPanel profileId="admin-self" cohorts={[]} cohortsError={null} />);
    await screen.findByText('failed-empty@example.test');

    // Stat card "Có mã hiệu lực" must display "—", never 0 or partial count.
    const statCard = screen.getByLabelText('Tổng quan người dùng');
    const codedStat = within(statCard).getByText('Có mã hiệu lực').closest('.au-stat') as HTMLElement;
    expect(within(codedStat).getByText('—')).toBeTruthy();

    const emptyRow = screen.getByText('failed-empty@example.test').closest('tr') as HTMLElement;
    const codedRow = screen.getByText('failed-coded@example.test').closest('tr') as HTMLElement;

    for (const row of [emptyRow, codedRow]) {
      expect(within(row).getAllByText('⚠ Chưa đọc được mã').length).toBe(2);
      expect(within(row).queryByRole('button', { name: 'Tạo + gán mã' })).toBeNull();
      expect(within(row).queryByRole('button', { name: 'Gỡ khỏi mã' })).toBeNull();
      expect(within(row).queryByText('Không có mã active')).toBeNull();
      expect(within(row).queryByText('Chưa có mã')).toBeNull();
    }
    expect(within(codedRow).queryByText('SHOULD-HIDE')).toBeNull();
    expect(within(codedRow).queryByText('all')).toBeNull();

    // sessions_today: null shows "—", while numeric 0 stays "0".
    const emptyCells = within(emptyRow).getAllByRole('cell');
    expect(emptyCells[2].textContent).toBe('—');
    expect(emptyCells[3].textContent).toBe('—');
    expect(emptyCells[7].textContent).toBe('—');
    const codedCells = within(codedRow).getAllByRole('cell');
    expect(codedCells[7].textContent).toBe('0');

    // Reload cleanly: buttons and stat count must reappear.
    usersResponse = [
      {
        id: 'u-failed-empty',
        email: 'failed-empty@example.test',
        display_name: 'Failed Empty',
        role: 'student',
        is_active: true,
        created_at: '2026-12-20T00:00:00Z',
        sessions_today: 3,
        cohort_names: [],
        cohort_lookup_failed: false,
        code_summary: {
          codes: [],
          code_count: 0,
          code_type: null,
          permissions: [],
          has_active_code: false,
          lookup_failed: false,
        },
      },
      {
        id: 'u-failed-with-code',
        email: 'failed-coded@example.test',
        display_name: 'Failed Coded',
        role: 'student',
        is_active: true,
        created_at: '2026-12-19T00:00:00Z',
        sessions_today: 1,
        cohort_names: [],
        cohort_lookup_failed: false,
        code_summary: {
          codes: [{ id: 'c-1', code: 'REAL-CODE', code_type: 'direct' }],
          code_count: 1,
          code_type: 'direct',
          permissions: ['writing'],
          has_active_code: true,
          lookup_failed: false,
        },
      },
    ];

    fireEvent.click(screen.getByRole('button', { name: 'Tải lại' }));
    await waitFor(() => expect(within(codedStat).getByText('1')).toBeTruthy());

    const reloadedEmpty = screen.getByText('failed-empty@example.test').closest('tr') as HTMLElement;
    const reloadedCoded = screen.getByText('failed-coded@example.test').closest('tr') as HTMLElement;
    expect(within(reloadedEmpty).getByRole('button', { name: 'Tạo + gán mã' })).toBeTruthy();
    expect(within(reloadedCoded).getByRole('button', { name: 'Gỡ khỏi mã' })).toBeTruthy();
    expect(within(reloadedCoded).getByText('REAL-CODE')).toBeTruthy();
    expect(within(reloadedEmpty).getAllByRole('cell')[7].textContent).toBe('3');
  });

  it('preserves backward compatibility with legacy server payload omitting lookup_failed', async () => {
    usersResponse = [
      {
        id: 'u-old',
        email: 'old@example.test',
        display_name: 'Old Server User',
        role: 'student',
        is_active: true,
        created_at: '2026-12-18T00:00:00Z',
        sessions_today: 2,
        cohort_names: [],
        cohort_lookup_failed: false,
        code_summary: {
          codes: [],
          code_count: 0,
          code_type: null,
          permissions: [],
          has_active_code: false,
        },
      },
    ];

    render(<AdminUsersPanel profileId="admin-self" cohorts={[]} cohortsError={null} />);
    await screen.findByText('old@example.test');
    const row = screen.getByText('old@example.test').closest('tr') as HTMLElement;
    expect(within(row).getByText('Không có mã active')).toBeTruthy();
    expect(within(row).getByRole('button', { name: 'Tạo + gán mã' })).toBeTruthy();
    expect(within(row).getAllByRole('cell')[7].textContent).toBe('2');

    const statCard = screen.getByLabelText('Tổng quan người dùng');
    const codedStat = within(statCard).getByText('Có mã hiệu lực').closest('.au-stat') as HTMLElement;
    expect(within(codedStat).getByText('0')).toBeTruthy();
  });

  it('shows "Tạo + gán mã" only when code lookup succeeded with no active code, and opens the dialog on click', async () => {
    usersResponse = [
      {
        id: 'u-has-code',
        email: 'has-code@example.test',
        display_name: 'Has Code',
        role: 'student',
        is_active: true,
        created_at: '2026-12-20T00:00:00Z',
        sessions_today: 1,
        cohort_names: [],
        cohort_lookup_failed: false,
        code_summary: {
          codes: [{ id: 'c-1', code: 'ACTIVE-1', code_type: 'direct' }],
          code_count: 1,
          code_type: 'direct',
          permissions: ['all'],
          has_active_code: true,
          lookup_failed: false,
        },
      },
      {
        id: 'u-no-code',
        email: 'no-code@example.test',
        display_name: 'No Code',
        role: 'student',
        is_active: true,
        created_at: '2026-12-19T00:00:00Z',
        sessions_today: 0,
        cohort_names: [],
        cohort_lookup_failed: false,
        code_summary: {
          codes: [],
          code_count: 0,
          code_type: null,
          permissions: [],
          has_active_code: false,
          lookup_failed: false,
        },
      },
      {
        id: 'u-lookup-fail',
        email: 'lookup-fail@example.test',
        display_name: 'Lookup Fail',
        role: 'student',
        is_active: true,
        created_at: '2026-12-18T00:00:00Z',
        sessions_today: null,
        cohort_names: [],
        cohort_lookup_failed: false,
        code_summary: {
          codes: [],
          code_count: 0,
          code_type: null,
          permissions: [],
          has_active_code: false,
          lookup_failed: true,
        },
      },
    ];

    render(<AdminUsersPanel profileId="admin-self" cohorts={[]} cohortsError={null} />);
    await screen.findByText('has-code@example.test');

    const hasCodeRow = screen.getByText('has-code@example.test').closest('tr') as HTMLElement;
    const noCodeRow = screen.getByText('no-code@example.test').closest('tr') as HTMLElement;
    const lookupFailRow = screen.getByText('lookup-fail@example.test').closest('tr') as HTMLElement;

    expect(within(hasCodeRow).queryByRole('button', { name: 'Tạo + gán mã' })).toBeNull();
    expect(within(lookupFailRow).queryByRole('button', { name: 'Tạo + gán mã' })).toBeNull();

    const generateButton = within(noCodeRow).getByRole('button', { name: 'Tạo + gán mã' });
    fireEvent.click(generateButton);
    const dialog = await screen.findByRole('dialog', { name: 'Tạo và gán mã' });
    expect(within(dialog).getByText(/no-code@example\.test/)).toBeTruthy();
  });

  it('normalizes lookup_failed and null sessions_today and sorts unknown code_status distinctly', () => {
    const normalized = normalizeUsersPayload([
      {
        id: 'u-inactive',
        code_summary: { has_active_code: false },
        sessions_today: 0,
      },
      {
        id: 'u-unknown',
        code_summary: { has_active_code: false, lookup_failed: true },
        sessions_today: null,
      },
      {
        id: 'u-active',
        code_summary: { has_active_code: true, lookup_failed: false },
        sessions_today: 4,
      },
    ]);

    expect(normalized.map((u) => [u.id, u.sessions_today, u.code_summary.lookup_failed])).toEqual([
      ['u-inactive', 0, false],
      ['u-unknown', null, true],
      ['u-active', 4, false],
    ]);

    const asc = selectUsers(normalized, {}, { field: 'code_status', order: 'asc' });
    expect(asc.map((u) => u.id)).toEqual(['u-active', 'u-inactive', 'u-unknown']);
    const desc = selectUsers(normalized, {}, { field: 'code_status', order: 'desc' });
    expect(desc.map((u) => u.id)).toEqual(['u-unknown', 'u-inactive', 'u-active']);
  });
});
