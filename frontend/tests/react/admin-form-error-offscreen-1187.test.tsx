// Mục 1187 (D-1547): ADMIN-FORM-ERROR-OFFSCREEN-1
// - Instructor error banner sticks right below header with a "Đóng" button;
//   success banner stays non-sticky inside main.
// - AdminWritingAssignments moves dialogError into the button row on all 4 steps
//   and catches short years (e.g. 0026) immediately at "Rà lại trước khi giao".
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { AdminWritingAssignments } from '@/app/(authed-admin-writing-assignments)/admin/writing/assignments/admin-writing-assignments';
import { InstructorDashboard } from '@/app/(authed-instructor)/instructor/instructor-dashboard';
import { SHORT_YEAR_ERROR } from '@/lib/due-date-year';

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'inst-1' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/auth-api', () => ({ getAuthorizationIdentity: async () => ({ id: 'inst-1', role: 'instructor', email: 'teacher@example.com' }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }), useSearchParams: () => new URLSearchParams('') }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1', email: 'admin@example.com' }) }));
vi.mock('@/components/theme-toggle', () => ({ ThemeToggleButton: () => null }));
vi.mock('@/components/quick-search', () => ({ QuickSearchButton: () => null }));

const get = vi.fn();
const post = vi.fn();
const patch = vi.fn();

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  get.mockReset();
  post.mockReset();
  patch.mockReset();
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post, patch, delete: vi.fn() } });
});

afterEach(cleanup);

function mockWritingApis() {
  get.mockImplementation(async (path: string) => {
    if (path.startsWith('/admin/writing/assignments')) return { assignments: [], capped: false, malformed: 0 };
    if (path.startsWith('/admin/writing/prompts')) return { prompts: [{ id: 'p-1', title: 'Đề Task 2', task_type: 'task2' }] };
    if (path.startsWith('/admin/writing/cohorts')) return [];
    if (path.startsWith('/admin/students')) return [{ id: 's-1', full_name: 'Nguyễn A', student_code: 'HV1' }];
    return [];
  });
  post.mockImplementation(async (path: string) => {
    if (path.includes('duplicates-preview')) return { duplicate_student_count: 0 };
    return {};
  });
}

it('Writing dialog puts missing-prompt and short-year errors inside the button row with zero POSTs', async () => {
  mockWritingApis();
  render(<AdminWritingAssignments />);
  fireEvent.click(await screen.findByRole('button', { name: 'Giao bài mới' }));
  const dialog = await screen.findByRole('dialog', { name: 'Giao bài Writing' });

  // Step 1: empty draft -> error inside button row
  const reviewBtn = within(dialog).getByRole('button', { name: 'Rà lại trước khi giao' });
  fireEvent.click(reviewBtn);
  const alert1 = await within(dialog).findByText('Chọn ít nhất một đề Writing.');
  expect(alert1.parentElement).toBe(reviewBtn.parentElement);
  expect(post).not.toHaveBeenCalled();

  // Pick student + prompt, enter short year 0026 -> blocked at "Rà lại" with zero POSTs
  fireEvent.click(await within(dialog).findByRole('checkbox', { name: /Nguyễn A/ }));
  fireEvent.click(await within(dialog).findByRole('checkbox', { name: /Đề Task 2/ }));
  fireEvent.change(within(dialog).getByLabelText(/Hạn nộp/), { target: { value: '0026-12-30T19:00' } });
  fireEvent.click(reviewBtn);
  const alert2 = await within(dialog).findByText(SHORT_YEAR_ERROR);
  expect(alert2.parentElement).toBe(reviewBtn.parentElement);
  expect(post).not.toHaveBeenCalled();
});

it('Writing dialog step 2 (review), step 3 (pendingRequest) and step 4 (pendingReceipt) show errors in button row', async () => {
  mockWritingApis();
  // Step 2: valid 4-digit year shows 2026 in review step
  render(<AdminWritingAssignments />);
  fireEvent.click(await screen.findByRole('button', { name: 'Giao bài mới' }));
  const dialog = await screen.findByRole('dialog', { name: 'Giao bài Writing' });
  fireEvent.click(await within(dialog).findByRole('checkbox', { name: /Nguyễn A/ }));
  fireEvent.click(await within(dialog).findByRole('checkbox', { name: /Đề Task 2/ }));
  fireEvent.change(within(dialog).getByLabelText(/Hạn nộp/), { target: { value: '2026-12-30T19:00' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Rà lại trước khi giao' }));
  expect(await within(dialog).findByText(/30\/12\/2026/)).toBeTruthy();

  post.mockRejectedValueOnce(Object.assign(new Error('Mạng chập chờn'), { status: 503 }));
  const confirmBtn = within(dialog).getByRole('button', { name: 'Xác nhận giao 1 bài' });
  fireEvent.click(confirmBtn);
  const retryBtn = await within(dialog).findByRole('button', { name: 'Retry với cùng request_id' });
  const alert3 = await within(dialog).findByText(/Chưa nhận được biên nhận hoàn chỉnh/);
  expect(alert3.parentElement).toBe(retryBtn.parentElement);
  cleanup();
  sessionStorage.clear();

  // Step 4: pendingReceipt verification error stays inside button row
  sessionStorage.setItem('awa-pending-receipt:admin-1', JSON.stringify({
    requestId: '00000000-0000-4000-8000-000000000001',
    assignmentIds: ['a-1'],
    firstId: 'a-1',
    groupId: 'g-1',
    createdCount: 1,
    duplicateStudentIds: [],
  }));
  get.mockImplementation(async (path: string) => {
    if (path.startsWith('/admin/writing/assignments')) return { assignments: [], capped: false, malformed: 0 };
    return {};
  });
  render(<AdminWritingAssignments />);
  fireEvent.click(await screen.findByRole('button', { name: 'Giao bài mới' }));
  const receiptDialog = await screen.findByRole('dialog', { name: 'Đối chiếu biên nhận' });
  const verifyBtn = within(receiptDialog).getByRole('button', { name: 'Thử đối chiếu lại' });
  fireEvent.click(verifyBtn);
  const alert4 = await within(receiptDialog).findByRole('alert');
  expect(alert4.parentElement).toBe(verifyBtn.parentElement);
});

it('InstructorDashboard pins only error banner inside sticky header with working Đóng button', async () => {
  get.mockImplementation(async (path: string) => {
    if (path.includes('/cohorts')) return [{ id: 'c1', name: 'Lớp A', created_at: '2026-12-01T00:00:00Z' }];
    if (path.includes('/students')) return [];
    if (path.includes('/codes')) return [];
    if (path.includes('/prompts')) return [];
    return [];
  });
  post.mockRejectedValueOnce(Object.assign(new Error('Không tạo được lớp'), { status: 400 }));

  const { container } = render(<InstructorDashboard />);
  fireEvent.click(await screen.findByRole('button', { name: 'Lớp & Mã' }));
  fireEvent.change(await screen.findByLabelText(/Tên lớp mới/), { target: { value: 'Lớp test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Tạo lớp' }));

  const errAlert = await screen.findByRole('alert');
  expect(errAlert.textContent).toContain('Không tạo được lớp');
  const stickyTop = container.querySelector('.ins-sticky-top');
  expect(stickyTop?.contains(errAlert)).toBe(true);

  fireEvent.click(within(errAlert).getByRole('button', { name: 'Đóng' }));
  expect(screen.queryByRole('alert')).toBeNull();

  // Next success action renders non-sticky status banner outside .ins-sticky-top
  post.mockResolvedValueOnce({ id: 'c2', name: 'Lớp test 2' });
  fireEvent.change(screen.getByLabelText(/Tên lớp mới/), { target: { value: 'Lớp test 2' } });
  fireEvent.click(screen.getByRole('button', { name: 'Tạo lớp' }));
  const okBanner = await screen.findByRole('status');
  expect(stickyTop?.contains(okBanner)).toBe(false);

  // Next failing action shows the sticky error banner again
  post.mockRejectedValueOnce(Object.assign(new Error('Lỗi lần hai'), { status: 400 }));
  fireEvent.change(screen.getByLabelText(/Tên lớp mới/), { target: { value: 'Lớp lỗi 2' } });
  fireEvent.click(screen.getByRole('button', { name: 'Tạo lớp' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Lỗi lần hai'));
  expect(stickyTop?.contains(screen.getByRole('alert'))).toBe(true);
});
