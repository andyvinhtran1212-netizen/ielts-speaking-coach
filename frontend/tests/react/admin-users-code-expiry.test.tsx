import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminActivationCodeDetail } from '@/app/(authed-admin)/(users)/admin/activation-codes/[codeId]/admin-activation-code-detail';
import { AdminAccessCodesPanel } from '@/app/(authed-admin)/(users)/admin/users/admin-access-codes-panel';
import { AdminUsersPanel } from '@/app/(authed-admin)/(users)/admin/users/admin-users-panel';
import { SHORT_YEAR_ERROR } from '@/lib/due-date-year';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-self', email: 'admin@example.test', role: 'admin' }),
}));

let get: ReturnType<typeof vi.fn>;
let getWith: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;

const UNCODED_USER = {
  id: 'u-target',
  email: 'learner@example.test',
  display_name: 'Learner Target',
  role: 'student',
  is_active: true,
  created_at: '2026-10-02T00:00:00Z',
  sessions_today: 0,
  cohort_names: [],
  cohort_lookup_failed: false,
  code_summary: {
    codes: [],
    code_count: 0,
    code_type: null,
    permissions: [],
    has_active_code: false,
  },
};

beforeEach(() => {
  getWith = vi.fn(async (path: string) => {
    if (path === '/admin/users') return [UNCODED_USER];
    if (path === '/admin/access-codes') {
      return [
        {
          id: 'c-new',
          code: 'NEW-EOD-2012',
          is_used: false,
          is_revoked: false,
          is_active: true,
          used_by: null,
          used_at: null,
          created_at: '2026-12-01T00:00:00Z',
          permissions: ['all'],
          session_limit: null,
          expires_at: '2026-12-20T16:59:59+00:00',
          code_type: 'mass',
          cohort_id: null,
          cohort_name: null,
          notes: null,
          assigned_user_count: 0,
          assigned_users: [],
          association_lookup_failed: false,
        },
      ];
    }
    throw new Error(`unexpected getWith ${path}`);
  });
  get = vi.fn(async (path: string) => {
    if (path === '/admin/access-codes/c-new') {
      return {
        id: 'c-new',
        code: 'NEW-EOD-2012',
        is_used: false,
        is_revoked: false,
        is_active: true,
        used_by: null,
        used_at: null,
        created_at: '2026-12-01T00:00:00Z',
        permissions: ['all'],
        session_limit: null,
        expires_at: '2026-12-20T23:59:59+07:00',
        code_type: 'mass',
        cohort_id: null,
        notes: null,
        assignments: [],
        access_holders: [],
      };
    }
    if (path === '/admin/access-codes/c-new/audit') return [];
    throw new Error(`unexpected get ${path}`);
  });
  post = vi.fn(async () => ({ ok: true, code: 'AVER-2026' }));
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get, getWith, post },
  });
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

async function openGenerateDialog() {
  render(<AdminUsersPanel profileId="admin-self" cohorts={[]} cohortsError={null} />);
  const emailCell = await screen.findByText('learner@example.test');
  const row = emailCell.closest('tr') as HTMLElement;
  fireEvent.click(within(row).getByRole('button', { name: 'Tạo + gán mã' }));
  return screen.findByRole('dialog', { name: 'Tạo và gán mã' });
}

describe('CODE-EXPIRY-END-OF-DAY-1 — generate-and-assign VN end-of-day expiry', () => {
  it('shows the VN end-of-day hint and posts 2026-12-20T23:59:59+07:00 when 2026-12-20 is selected', async () => {
    const dialog = await openGenerateDialog();
    expect(within(dialog).getByText(/hết hạn cuối ngày \(giờ VN\)/)).toBeTruthy();

    const dateInput = within(dialog).getByLabelText(/Ngày hết hạn/) as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: '2026-12-20' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo + gán mã' }));

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledWith(
      '/admin/access-codes/generate-and-assign',
      expect.objectContaining({
        user_id: 'u-target',
        expires_at: '2026-12-20T23:59:59+07:00',
      }),
    );
  });

  it('posts expires_at: null when the date field is left blank', async () => {
    const dialog = await openGenerateDialog();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo + gán mã' }));

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledWith(
      '/admin/access-codes/generate-and-assign',
      expect.objectContaining({
        user_id: 'u-target',
        expires_at: null,
      }),
    );
  });

  it('blocks submission and renders an error alert when an impossible or malformed date reaches state', async () => {
    const dialog = await openGenerateDialog();
    const dateInput = within(dialog).getByLabelText(/Ngày hết hạn/) as HTMLInputElement;
    // Simulate a fallback text input delivering an unsanitized impossible calendar date.
    dateInput.type = 'text';
    fireEvent.change(dateInput, { target: { value: '2026-02-30' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo + gán mã' }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toMatch(/Ngày hết hạn không hợp lệ/);
    expect(post).not.toHaveBeenCalled();

    // Correcting to a valid date clears the error and submits VN end-of-day ISO.
    fireEvent.change(dateInput, { target: { value: '2026-12-20' } });
    expect(within(dialog).queryByRole('alert')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo + gán mã' }));

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledWith(
      '/admin/access-codes/generate-and-assign',
      expect.objectContaining({ expires_at: '2026-12-20T23:59:59+07:00' }),
    );
  });

  it('refuses a two-digit year, sends nothing and keeps the typed date (1158)', async () => {
    const dialog = await openGenerateDialog();
    const dateInput = within(dialog).getByLabelText(/Ngày hết hạn/) as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: '0026-12-30' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo + gán mã' }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain(SHORT_YEAR_ERROR);
    expect(post).not.toHaveBeenCalled();
    expect(dateInput.value).toBe('0026-12-30');
  });

  it('blocks submission when native <input type="date"> reports validity.badInput for an invalid typed date', async () => {
    const dialog = await openGenerateDialog();
    const dateInput = within(dialog).getByLabelText(/Ngày hết hạn/) as HTMLInputElement;
    Object.defineProperty(dateInput, 'validity', {
      configurable: true,
      value: { badInput: true },
    });

    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo + gán mã' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toMatch(/Ngày hết hạn không hợp lệ/);
    expect(post).not.toHaveBeenCalled();
  });

  it('continues rendering 20/12/2026 in both the activation-code ledger and detail page', async () => {
    render(<AdminAccessCodesPanel profileId="admin-self" cohorts={[]} cohortsError={null} expiringDays={14} />);
    const codeCell = await screen.findByText('NEW-EOD-2012');
    const row = codeCell.closest('tr') as HTMLElement;
    expect(within(row).getByText('20/12/2026')).toBeTruthy();
    cleanup();

    render(<AdminActivationCodeDetail codeId="c-new" />);
    const term = await screen.findByText('Hạn nhập mã');
    const pair = term.parentElement as HTMLElement;
    expect(within(pair).getByText('20/12/2026')).toBeTruthy();
  });
});
