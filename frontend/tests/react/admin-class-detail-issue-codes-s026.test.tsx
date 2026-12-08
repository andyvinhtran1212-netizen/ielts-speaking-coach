import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

const profileState = vi.hoisted(() => ({ id: 'admin-s026', email: 'admin@test.local', role: 'admin' }));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => profileState,
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

vi.mock('@/lib/admin-courses-api', () => ({
  getAdminCourses: vi.fn(async () => ({ courses: [] })),
}));

import { AdminClassDetail } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-detail';

function makeRoster(isActive = true) {
  return {
    cohort: {
      id: 'cohort-s026',
      name: 'IELTS 6.5 Tối 3-5',
      code_prefix: 'I65',
      description: null,
      course_id: null,
      is_active: isActive,
    },
    member_count: 1,
    members: [
      {
        student_id: 'st-1',
        student_code: 'HV01',
        name: 'Nguyễn Văn An',
        user_id: null,
        sessions: 0,
        last_active: null,
        ai_cost_usd: 0,
      },
    ],
  };
}

function setupApi(postImpl: ReturnType<typeof vi.fn>, roster = makeRoster(true)) {
  const get = vi.fn(async (path: string) => {
    if (path.endsWith('/members')) return roster;
    if (path.endsWith('/repeat-errors')) return { cohort_id: 'cohort-s026', window_days: 30, items: [] };
    return {};
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get, post: postImpl },
  });
  return { get, post: postImpl };
}

beforeEach(() => {
  profileState.id = 'admin-s026';
  window.history.replaceState(null, '', '/admin/classes/cohort-s026');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

it('disables "Cấp mã kích hoạt cho lớp" on archived classes without issuing codes', async () => {
  const post = vi.fn();
  setupApi(post, makeRoster(false));
  render(<AdminClassDetail cohortId="cohort-s026" />);

  const trigger = await screen.findByRole('button', { name: 'Cấp mã kích hoạt cho lớp' });
  await waitFor(() => {
    expect((trigger as HTMLButtonElement).disabled).toBe(true);
  });
  expect(trigger.getAttribute('title')).toContain('Lớp đã lưu trữ');
  expect(post).not.toHaveBeenCalled();
});

it('validates count, permissions and session limit before calling POST /admin/access-codes/generate', async () => {
  const post = vi.fn();
  setupApi(post);
  render(<AdminClassDetail cohortId="cohort-s026" />);

  const trigger = await screen.findByRole('button', { name: 'Cấp mã kích hoạt cho lớp' });
  await waitFor(() => {
    expect((trigger as HTMLButtonElement).disabled).toBe(false);
  });
  fireEvent.click(trigger);

  const dialog = screen.getByRole('dialog', { name: 'Cấp mã kích hoạt cho lớp' });
  expect(within(dialog).queryByLabelText('Admin')).toBeNull();

  fireEvent.change(within(dialog).getByLabelText(/Số lượng mã/i), { target: { value: '101' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã kích hoạt' }));
  expect(within(dialog).getByRole('alert').textContent).toContain('Số lượng mã phải từ 1 đến 100');

  fireEvent.change(within(dialog).getByLabelText(/Số lượng mã/i), { target: { value: '2' } });
  fireEvent.click(within(dialog).getByLabelText('Tất cả'));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã kích hoạt' }));
  expect(within(dialog).getByRole('alert').textContent).toContain('Phải chọn ít nhất một quyền');

  fireEvent.click(within(dialog).getByLabelText('Writing'));
  fireEvent.change(within(dialog).getByLabelText(/Giới hạn lượt/i), { target: { value: '0' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã kích hoạt' }));
  expect(within(dialog).getByRole('alert').textContent).toContain('Giới hạn lượt phải là số nguyên');
  expect(post).not.toHaveBeenCalled();
});

it('submits direct class code batch to /admin/access-codes/generate, displays codes, copies and links to ledger', async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  const post = vi.fn(async () => ({
    created: 3,
    codes: ['ABCD-1111', 'ABCD-2222', 'ABCD-3333'],
  }));
  setupApi(post);
  render(<AdminClassDetail cohortId="cohort-s026" />);

  const trigger = await screen.findByRole('button', { name: 'Cấp mã kích hoạt cho lớp' });
  await waitFor(() => {
    expect((trigger as HTMLButtonElement).disabled).toBe(false);
  });
  fireEvent.click(trigger);

  const dialog = screen.getByRole('dialog', { name: 'Cấp mã kích hoạt cho lớp' });
  fireEvent.change(within(dialog).getByLabelText(/Số lượng mã/i), { target: { value: '3' } });
  fireEvent.click(within(dialog).getByLabelText('Tất cả'));
  fireEvent.click(within(dialog).getByLabelText('Writing'));
  fireEvent.click(within(dialog).getByLabelText('Luyện theo Part'));
  fireEvent.change(within(dialog).getByLabelText(/Giới hạn lượt/i), { target: { value: '20' } });
  fireEvent.change(within(dialog).getByLabelText(/Ngày hết hạn/i), { target: { value: '2026-12-31' } });
  fireEvent.change(within(dialog).getByLabelText(/Ghi chú/i), { target: { value: '  Khai giảng T12  ' } });

  fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã kích hoạt' }));

  await waitFor(() => {
    expect(post).toHaveBeenCalledTimes(1);
  });
  expect(post).toHaveBeenCalledWith('/admin/access-codes/generate', {
    count: 3,
    permissions: ['writing', 'practice_part'],
    code_type: 'direct',
    cohort_id: 'cohort-s026',
    session_limit: 20,
    expires_at: new Date('2026-12-31').toISOString(),
    notes: 'Khai giảng T12',
  });

  const list = await within(dialog).findByRole('list', { name: 'Danh sách mã kích hoạt vừa tạo' });
  expect(within(list).getByText('ABCD-1111')).toBeTruthy();
  expect(within(list).getByText('ABCD-2222')).toBeTruthy();
  expect(within(list).getByText('ABCD-3333')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('Đã cấp 3 mã kích hoạt cho lớp IELTS 6.5 Tối 3-5.');

  const ledgerLink = within(dialog).getByRole('link', { name: 'Mở sổ tra cứu mã' });
  expect(ledgerLink.getAttribute('href')).toBe('/admin/activation-codes');

  fireEvent.click(within(dialog).getByRole('button', { name: 'Sao chép tất cả' }));
  await waitFor(() => {
    expect(writeText).toHaveBeenCalledWith('ABCD-1111\nABCD-2222\nABCD-3333');
  });
  expect(within(dialog).getByRole('button', { name: 'Đã sao chép' })).toBeTruthy();

  fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo đợt khác' }));
  expect(within(dialog).getByRole('button', { name: 'Tạo mã kích hoạt' })).toBeTruthy();
});

it('surfaces server error or empty codes response inside the dialog without false success', async () => {
  const post = vi.fn()
    .mockRejectedValueOnce(new Error('Lớp đã lưu trữ'))
    .mockResolvedValueOnce({ created: 0, codes: [] });
  setupApi(post);
  render(<AdminClassDetail cohortId="cohort-s026" />);

  const trigger = await screen.findByRole('button', { name: 'Cấp mã kích hoạt cho lớp' });
  await waitFor(() => {
    expect((trigger as HTMLButtonElement).disabled).toBe(false);
  });
  fireEvent.click(trigger);

  const dialog = screen.getByRole('dialog', { name: 'Cấp mã kích hoạt cho lớp' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã kích hoạt' }));
  await waitFor(() => {
    expect(within(dialog).getByRole('alert').textContent).toContain('Lớp đã lưu trữ');
  });
  expect(screen.queryByText(/Đã cấp/)).toBeNull();

  fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã kích hoạt' }));
  await waitFor(() => {
    expect(within(dialog).getByRole('alert').textContent).toContain('Máy chủ không trả về danh sách mã vừa tạo');
  });
  expect(screen.queryByText(/Đã cấp/)).toBeNull();
});
