// Mục 674 · D-820: the activation-code ledger and the code page on the v2 kit.
// UI-only change. The write cases find controls by role and name only, so the
// same file also passes on the pages as they were before the change.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@local', role: 'admin' }),
}));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));

import { AdminActivationCodeDetail } from '@/app/(authed-admin)/(users)/admin/activation-codes/[codeId]/admin-activation-code-detail';
import { AdminActivationCodes } from '@/app/(authed-admin)/(users)/admin/activation-codes/admin-activation-codes';

type Call = [method: string, path: string, body?: unknown];

const code = (id: string, over: Record<string, unknown> = {}) => ({
  id, code: `CODE-${id}`, code_type: 'mass', permissions: ['writing'], session_limit: 5, is_active: true, is_revoked: false,
  is_used: false, used_by: null, used_at: null, created_at: '2026-11-01T00:00:00Z', expires_at: null, notes: null,
  cohort_id: null, cohort_name: null, grant_credits: null, assigned_users: [], assigned_user_count: 0, ...over,
});
const holder = { user_id: 'u1', name: 'An', email: 'an@example.test', removable: true, is_fallback_used_by: false };
const LIST = [
  code('free'),
  code('used', { is_used: true, used_by: 'u1', used_at: '2026-11-02T00:00:00Z', assigned_users: [holder], assigned_user_count: 1 }),
  code('late', { expires_at: '2026-01-01T00:00:00Z' }),
  code('gone', { is_revoked: true, is_active: false }),
];
const detailOf = (row: Record<string, unknown>) => ({
  ...row,
  assignments: [{ user_id: 'u1', display_name: 'An', email: 'an@example.test', is_active: true, assigned_at: '2026-11-02T00:00:00Z' }],
  access_holders: [{ user_id: 'u1', name: 'An', email: 'an@example.test' }],
});

let writes: Call[];
let reads: string[];
let failing: Set<string>;

beforeEach(() => {
  // jsdom has no modal dialogs.
  const dialog = HTMLDialogElement.prototype;
  dialog.showModal = function showModal() { this.setAttribute('open', ''); };
  dialog.close = function close() { this.removeAttribute('open'); };
  writes = [];
  reads = [];
  failing = new Set();
  const get = vi.fn(async (path: string) => {
    reads.push(path);
    if (failing.has(path)) throw new Error('mất mạng');
    if (path === '/admin/access-codes') return LIST;
    if (path === '/admin/access-codes/used') return detailOf(LIST[1]);
    if (path.endsWith('/audit')) return { items: [], entries: [] };
    if (path === '/admin/settings/thresholds') return {};
    return [];
  });
  const write = (method: string) => vi.fn(async (path: string, body?: unknown) => {
    writes.push(body === undefined ? [method, path] : [method, path, body]);
    return {};
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get, getWith: get, post: write('POST'), patch: write('PATCH'), delete: write('DELETE') },
  });
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

async function rowOf(name: string) {
  return (await screen.findByText(name)).closest('tr') as HTMLElement;
}
async function menuItem(codeName: string, item: RegExp) {
  const row = await rowOf(codeName);
  fireEvent.click(within(row).getByRole('button', { name: `Thao tác khác với mã ${codeName}` }));
  return screen.getByRole('menuitem', { name: item });
}
const ledgerReads = () => reads.filter((path) => path === '/admin/access-codes').length;

describe('activation-code writes keep their method, path and body', () => {
  it('edits permissions and the session limit', async () => {
    render(<AdminActivationCodes />);
    fireEvent.click(await menuItem('CODE-free', /Sửa quyền/));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Full Test', hidden: true }));
    fireEvent.change(screen.getByLabelText(/Giới hạn lượt/), { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu quyền', hidden: true }));
    await screen.findByText('Đã cập nhật quyền cho mã CODE-free.');
    expect(writes).toEqual([['PATCH', '/admin/access-codes/free', { permissions: ['writing', 'practice_full'], session_limit: 12 }]]);
    expect(ledgerReads()).toBe(2);
  });

  it.each([
    ['refill', 'CODE-free', /Cấp mã mới/, 'Cấp mã mới', 'Đã cấp mã mới.', ['POST', '/admin/access-codes/free/refill', { client_request_id: expect.any(String) }]],
    ['revoke an unused code', 'CODE-free', /Thu hồi mã/, 'Thu hồi', 'Đã thu hồi mã.', ['DELETE', '/admin/access-codes/free']],
  ])('%s asks first, then writes once and reloads', async (_name, codeName, item, confirm, done, expected) => {
    render(<AdminActivationCodes />);
    fireEvent.click(await menuItem(codeName, item));
    expect(writes).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: confirm, hidden: true }));
    await screen.findByText(done);
    expect(writes).toEqual([expected]);
    expect(ledgerReads()).toBe(2);
  });

  it('removes one user from a code after asking', async () => {
    render(<AdminActivationCodes />);
    fireEvent.click(within(await rowOf('CODE-used')).getByRole('button', { name: 'Gỡ' }));
    expect(writes).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Gỡ khỏi mã', hidden: true }));
    await screen.findByText('Đã gỡ người dùng khỏi mã.');
    expect(writes).toEqual([['DELETE', '/admin/access-codes/used/users/u1']]);
  });

  it('does not offer to revoke a used code from the menu', async () => {
    render(<AdminActivationCodes />);
    const item = await menuItem('CODE-used', /Thu hồi mã/);
    expect(item.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(item);
    expect(screen.queryByRole('button', { name: 'Thu hồi', hidden: true })).toBeNull();
    expect(writes).toEqual([]);
  });

  it('revokes a used code on its page only with the code retyped and a reason', async () => {
    render(<AdminActivationCodeDetail codeId="used" />);
    const region = await screen.findByRole('region', { name: 'Vùng nguy hiểm' });
    const submit = within(region).getByRole('button', { name: 'Thu hồi mã đã dùng' });
    fireEvent.change(within(region).getByLabelText('Gõ lại mã CODE-used để xác nhận'), { target: { value: 'CODE-use' } });
    fireEvent.click(submit);
    expect((await within(region).findByRole('alert')).textContent).toBe('Gõ lại đúng mã cần thu hồi.');
    expect(writes).toEqual([]);
    fireEvent.change(within(region).getByLabelText('Gõ lại mã CODE-used để xác nhận'), { target: { value: ' CODE-used ' } });
    fireEvent.change(within(region).getByLabelText(/Lý do thu hồi/), { target: { value: ' Học viên đã chuyển lớp ' } });
    fireEvent.click(submit);
    await waitFor(() => expect(writes).toEqual([['POST', '/admin/access-codes/used/revoke-used', { confirm_code: 'CODE-used', reason: 'Học viên đã chuyển lớp' }]]));
    await waitFor(() => expect(reads.filter((path) => path === '/admin/access-codes/used/audit')).toHaveLength(2));
  });
});

describe('activation-code pages on the v2 kit', () => {
  it('shows each ledger state in words', async () => {
    render(<AdminActivationCodes />);
    for (const [name, state, label] of [['CODE-free', 'unused', 'Chưa dùng'], ['CODE-used', 'used', 'Đã dùng'], ['CODE-late', 'expired', 'Hết hạn nhập'], ['CODE-gone', 'revoked', 'Đã thu hồi']]) {
      const cell = (await rowOf(name)).querySelector('[data-ledger-state]') as HTMLElement;
      expect(cell.dataset.ledgerState).toBe(state);
      expect(cell.textContent).toContain(label);
    }
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('a failed ledger read shows the error, no empty state and no zero counts', async () => {
    failing.add('/admin/access-codes');
    render(<AdminActivationCodes />);
    expect((await screen.findByRole('alert')).textContent).toContain('Không tải được mã kích hoạt: mất mạng');
    expect(screen.queryByText('Không có mã phù hợp')).toBeNull();
    expect(screen.queryByText('0')).toBeNull();
    failing.clear();
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại' }));
    expect(await screen.findByText('CODE-free')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a failed code read can be retried', async () => {
    failing.add('/admin/access-codes/used');
    render(<AdminActivationCodeDetail codeId="used" />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Không tải được mã: mất mạng');
    failing.clear();
    fireEvent.click(within(alert).getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'CODE-used' })).toBeTruthy();
  });

  it('opens the row menu inside the v2 root and returns focus on Escape', async () => {
    render(<AdminActivationCodes />);
    const item = await menuItem('CODE-free', /Sửa quyền/);
    expect(item.closest('.av2-root')).toBeTruthy();
    expect(document.activeElement).toBe(item);
    fireEvent.keyDown(item, { key: 'ArrowDown' });
    expect(document.activeElement?.textContent).toContain('Cấp mã mới');
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Thao tác khác với mã CODE-free' }));
  });

  it('the layout provides the v2 fonts', async () => {
    const { default: Layout } = await import('@/app/(authed-admin)/(users)/admin/activation-codes/layout');
    render(<Layout><p>nội dung</p></Layout>);
    expect(screen.getByText('nội dung').closest('.av2-font-test')).toBeTruthy();
  });
});
