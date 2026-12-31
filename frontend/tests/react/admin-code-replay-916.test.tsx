import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminAccessCodesPanel } from '@/app/(authed-admin)/(users)/admin/users/admin-access-codes-panel';
import { AdminUsersPanel } from '@/app/(authed-admin)/(users)/admin/users/admin-users-panel';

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

const SOURCE_CODE = {
  id: 'c-src',
  code: 'SRC1-CODE-2026',
  is_used: true,
  is_revoked: false,
  is_active: true,
  used_by: 'u-target',
  used_at: '2026-12-01T00:00:00Z',
  created_at: '2026-12-01T00:00:00Z',
  permissions: ['writing'],
  session_limit: 5,
  expires_at: null,
  code_type: 'direct',
  cohort_id: 'coh-1',
  cohort_name: 'Class 1',
  notes: null,
  assigned_user_count: 1,
  assigned_users: [],
  association_lookup_failed: false,
  grant_credits: null,
};

function httpError(message: string, status: number) {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

beforeEach(() => {
  window.sessionStorage.clear();
  getWith = vi.fn(async (path: string) => {
    if (path === '/admin/users') return [UNCODED_USER];
    if (path === '/admin/access-codes') return [SOURCE_CODE];
    throw new Error(`unexpected getWith ${path}`);
  });
  get = vi.fn(async () => []);
  post = vi.fn(async () => ({ ok: true, code: 'AVER-2026', replayed: false }));
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get, getWith, post },
  });
  if (typeof HTMLDialogElement !== 'undefined') {
    HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
    HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
  }
});

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

async function openGenerateDialog() {
  const emailCell = await screen.findByText('learner@example.test');
  const row = emailCell.closest('tr') as HTMLElement;
  fireEvent.click(within(row).getByRole('button', { name: 'Tạo + gán mã' }));
  return screen.findByRole('dialog', { name: 'Tạo và gán mã' });
}

describe('Mục 916 · D-1188 — AdminUsersPanel client_request_id replay handling', () => {
  it('reuses the same client_request_id after a network drop even across modal close/reopen', async () => {
    post
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ ok: true, code: 'REPLAY-CODE', replayed: true });

    render(<AdminUsersPanel profileId="admin-self" cohorts={[]} cohortsError={null} />);
    const dialog1 = await openGenerateDialog();
    fireEvent.click(within(dialog1).getByRole('button', { name: 'Tạo + gán mã' }));

    await within(dialog1).findByRole('alert');
    expect(post).toHaveBeenCalledTimes(1);
    const firstId = post.mock.calls[0][1].client_request_id;
    expect(firstId).toMatch(/^[0-9a-f-]{36}$/i);

    // Close and reopen the dialog; same payload must reuse the stored UUID.
    fireEvent.click(within(dialog1).getByRole('button', { name: 'Hủy' }));
    const dialog2 = await openGenerateDialog();
    fireEvent.click(within(dialog2).getByRole('button', { name: 'Tạo + gán mã' }));

    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][1].client_request_id).toBe(firstId);
    const banner = await screen.findByRole('status');
    expect(banner.textContent).toMatch(/đã được cấp từ lần gửi trước/i);
    expect(banner.textContent).toMatch(/không tạo thêm/i);
  });

  it('reuses client_request_id after 5xx but clears it after 4xx', async () => {
    post
      .mockRejectedValueOnce(httpError('Server error', 503))
      .mockRejectedValueOnce(httpError('Bad request', 400))
      .mockResolvedValueOnce({ ok: true, code: 'FRESH-CODE' });

    render(<AdminUsersPanel profileId="admin-self" cohorts={[]} cohortsError={null} />);
    const dialog = await openGenerateDialog();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo + gán mã' }));
    await within(dialog).findByRole('alert');
    const id1 = post.mock.calls[0][1].client_request_id;

    // Retry after 503 keeps same UUID.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo + gán mã' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][1].client_request_id).toBe(id1);

    // After 400, next attempt must generate a fresh UUID.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo + gán mã' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(3));
    expect(post.mock.calls[2][1].client_request_id).not.toBe(id1);
  });

  it('refreshes codes list and reports "Lần trước chưa rõ kết quả" when fields change after an uncertain error', async () => {
    post.mockRejectedValueOnce(httpError('Gateway timeout', 504));

    render(<AdminUsersPanel profileId="admin-self" cohorts={[]} cohortsError={null} />);
    const dialog = await openGenerateDialog();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo + gán mã' }));
    await within(dialog).findByRole('alert');

    const limitInput = within(dialog).getByLabelText(/Giới hạn lượt/);
    fireEvent.change(limitInput, { target: { value: '12' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo + gán mã' }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toMatch(/Lần trước chưa rõ kết quả/);
    expect(getWith).toHaveBeenCalledWith('/admin/access-codes', undefined, undefined);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('reports left_cohort cleanly when replay detects the learner left the class', async () => {
    post.mockResolvedValueOnce({
      ok: true,
      code: 'COH-REPLAY',
      replayed: true,
      cohort_joined: false,
      cohort_join_reason: 'left_cohort',
    });

    render(<AdminUsersPanel profileId="admin-self" cohorts={[]} cohortsError={null} />);
    const dialog = await openGenerateDialog();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo + gán mã' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/đã được cấp từ lần gửi trước/i);
    expect(alert.textContent).toMatch(/đã rời lớp/i);
  });
});

describe('Mục 916 · D-1188 — AdminAccessCodesPanel refill client_request_id', () => {
  async function triggerRefillConfirm() {
    fireEvent.click(await screen.findByRole('button', { name: /Thao tác khác với mã SRC1-CODE-2026/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Cấp mã mới' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Cấp mã mới' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cấp mã mới' }));
  }

  it('reuses refill client_request_id after 5xx and shows replayed copy', async () => {
    post
      .mockRejectedValueOnce(httpError('Upstream timeout', 502))
      .mockResolvedValueOnce({ ok: true, new_code: 'NEW-REF1-CODE', replayed: true });

    render(<AdminAccessCodesPanel profileId="admin-self" cohorts={[]} cohortsError={null} expiringDays={14} />);
    await triggerRefillConfirm();
    await screen.findByRole('alert');
    const firstId = post.mock.calls[0][1].client_request_id;
    expect(firstId).toMatch(/^[0-9a-f-]{36}$/i);

    await triggerRefillConfirm();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][1].client_request_id).toBe(firstId);
    const status = await screen.findByRole('status');
    expect(status.textContent).toMatch(/NEW-REF1-CODE/);
    expect(status.textContent).toMatch(/đã được cấp từ lần gửi trước/i);
  });

  const sentIds = () => post.mock.calls.map((call) => call[1].client_request_id);
  const codesPanel = (profileId = 'admin-self') => (
    <AdminAccessCodesPanel profileId={profileId} cohorts={[]} cohortsError={null} expiringDays={14} />
  );

  it('asks for a new code with a new id after a clear refusal and after a success', async () => {
    post
      .mockRejectedValueOnce(httpError('Refused', 409))
      .mockResolvedValueOnce({ ok: true, new_code: 'NEW-1' })
      .mockResolvedValueOnce({ ok: true, new_code: 'NEW-2' });
    render(codesPanel());
    await triggerRefillConfirm();
    await screen.findByRole('alert');
    await triggerRefillConfirm();
    await screen.findByRole('status');
    await triggerRefillConfirm();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(3));
    expect(new Set(sentIds()).size).toBe(3);
  });

  it('never hands an unanswered request to another admin or another code', async () => {
    post.mockRejectedValue(httpError('Upstream timeout', 502));
    const view = render(codesPanel('admin-self'));
    await triggerRefillConfirm();
    await screen.findByRole('alert');
    view.unmount();

    const second = render(codesPanel('admin-other'));
    await triggerRefillConfirm();
    await screen.findByRole('alert');
    second.unmount();

    getWith.mockImplementation(async () => [{ ...SOURCE_CODE, id: 'c-src-2' }]);
    render(codesPanel('admin-self'));
    await triggerRefillConfirm();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(3));
    expect(new Set(sentIds()).size).toBe(3);
  });

  it('reloads the codes instead of sending when the source code changed after an unanswered request', async () => {
    post.mockRejectedValueOnce(httpError('Upstream timeout', 502));
    const view = render(codesPanel());
    await triggerRefillConfirm();
    await screen.findByRole('alert');
    view.unmount();

    getWith.mockImplementation(async () => [{ ...SOURCE_CODE, session_limit: 9 }]);
    render(codesPanel());
    await triggerRefillConfirm();
    expect((await screen.findByRole('alert')).textContent).toMatch(/Lần trước chưa rõ kết quả/);
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe('Mục 916 · D-1188 — AdminUsersPanel after a success', () => {
  it('gives the same person a second code when the admin asks again', async () => {
    render(<AdminUsersPanel profileId="admin-self" cohorts={[]} cohortsError={null} />);
    for (const count of [1, 2]) {
      const dialog = await openGenerateDialog();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo + gán mã' }));
      await waitFor(() => expect(post).toHaveBeenCalledTimes(count));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    }
    expect(post.mock.calls[0][1].client_request_id).not.toBe(post.mock.calls[1][1].client_request_id);
  });
});
