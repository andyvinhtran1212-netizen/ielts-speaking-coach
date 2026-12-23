// Mục 676 · D-799: /admin/writing/queue on the v2 admin kit.
// UI-only change: reads, write payloads and error states stay as they were.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ params: new URLSearchParams(), push: vi.fn(), replace: vi.fn() }));
const queueApi = vi.hoisted(() => ({ page: vi.fn(), cohorts: vi.fn() }));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push, replace: nav.replace }),
  useSearchParams: () => nav.params,
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} data-next-link="" {...rest}>{children}</a>,
}));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1', role: 'admin' }) }));
vi.mock('@/components/authed-shell', () => ({
  AuthedShell: ({ children, pageStylesheets }: { children: React.ReactNode; pageStylesheets: (string | { href: string })[] }) => (
    <div data-testid="shell" data-sheets={pageStylesheets.map((sheet) => (typeof sheet === 'string' ? sheet : sheet.href)).join(' ')}>{children}</div>
  ),
}));
vi.mock('@/lib/admin-cohorts-api', () => ({ getAdminCohorts: (...args: unknown[]) => queueApi.cohorts(...args) }));
vi.mock('@/lib/admin-writing-queue-api', () => ({ getAdminWritingQueuePage: (...args: unknown[]) => queueApi.page(...args) }));

import AdminWritingQueueLayout from '@/app/(authed-admin-writing-queue)/layout';
import { AdminWritingQueue } from '@/app/(authed-admin-writing-queue)/admin/writing/queue/admin-writing-queue';

const essay = (over: Record<string, unknown> = {}) => ({
  id: 'e1', student_id: 'stu-1', student_full_name: 'An Nguyễn', student_code: 'HV-01', task_type: 'task1_academic',
  status: 'graded', analysis_level: 3, selected_model: 'gemini-2.5-pro', word_count: 180, created_at: '2026-12-15T00:00:00Z',
  delivered_at: null, error_message: null, sitting_id: null, is_self_practice: false, grading_skipped_at: null,
  band: 6, deadline: null, task1_image_missing: false, ...over,
});
const queuePage = (items: unknown[]) => ({ items, total: items.length, limit: 25, offset: 0, total_complete: true });

function mockApi(api: Record<string, unknown>) {
  Object.defineProperty(window, 'api', { configurable: true, value: api });
}

beforeEach(() => {
  // jsdom has no modal dialogs.
  const dialog = HTMLDialogElement.prototype;
  dialog.showModal = function showModal() { this.setAttribute('open', ''); };
  dialog.close = function close() { this.removeAttribute('open'); };
  queueApi.cohorts.mockResolvedValue({ cohorts: [] });
});

afterEach(() => {
  cleanup();
  nav.params = new URLSearchParams();
  queueApi.page.mockReset();
  queueApi.cohorts.mockReset();
  delete (window as { api?: unknown }).api;
});

describe('/admin/writing/queue', () => {
  it('provides the v2 fonts and no longer loads its old sheet', () => {
    render(<AdminWritingQueueLayout><p>nội dung</p></AdminWritingQueueLayout>);
    expect(screen.getByText('nội dung').closest('.av2-font-test')).toBeTruthy();
    const sheets = screen.getByTestId('shell').dataset.sheets?.split(' ') ?? [];
    expect(sheets).toContain('/css/aver-design/admin-surface.css');
    expect(sheets).not.toContain('/css/admin-writing-queue-next.css');
  });

  it('shows a failed first read as an error with retry, never as an empty lane', async () => {
    queueApi.page.mockRejectedValueOnce(new Error('máy chủ bận')).mockResolvedValueOnce(queuePage([essay()]));
    render(<AdminWritingQueue />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Không tải được hàng chờ.');
    expect(alert.textContent).toContain('máy chủ bận');
    expect(screen.queryByText('Mục này đang trống')).toBeNull();
    fireEvent.click(within(alert).getByRole('button', { name: 'Tải lại' }));
    expect(await screen.findByText('An Nguyễn')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(queueApi.page).toHaveBeenCalledTimes(2);
  });

  it('keeps one h1, the lane rail and a client-side link to the Writing hub', async () => {
    queueApi.page.mockResolvedValue(queuePage([essay()]));
    render(<AdminWritingQueue />);
    await screen.findByText('An Nguyễn');
    expect(screen.getAllByRole('heading', { level: 1 }).map((node) => node.textContent)).toEqual(['Hàng chờ chấm']);
    const lanes = within(screen.getByRole('navigation', { name: 'Luồng trạng thái Writing' }));
    expect(lanes.getAllByRole('button')).toHaveLength(6);
    expect(lanes.getByRole('button', { current: 'page' }).textContent).toContain('Cần duyệt');
    const hub = screen.getByRole('link', { name: 'Writing workspace' });
    expect(hub.getAttribute('href')).toBe('/admin/writing');
    expect(hub.hasAttribute('data-next-link')).toBe(true);
  });

  it('drops the header and the lane rail inside the mock hub iframe', async () => {
    nav.params = new URLSearchParams('embed=1&mocklane=1');
    queueApi.page.mockResolvedValue(queuePage([essay({ sitting_id: 's1' })]));
    render(<AdminWritingQueue />);
    await screen.findByText('An Nguyễn');
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Luồng trạng thái Writing' })).toBeNull();
    expect(screen.getByRole('heading', { level: 2, name: 'Mock Writing' })).toBeTruthy();
  });

  it('flags only the Task 1 essay graded without its image', async () => {
    queueApi.page.mockResolvedValue(queuePage([essay({ task1_image_missing: true }), essay({ id: 'e2', student_full_name: 'Bình Trần' })]));
    render(<AdminWritingQueue />);
    const flagged = (await screen.findByText('An Nguyễn')).closest('tr') as HTMLElement;
    expect(within(flagged).getByText('Thiếu hình')).toBeTruthy();
    expect(screen.getAllByText('Thiếu hình')).toHaveLength(1);
  });

  it.each(['graded', 'delivered', 'mock'])('offers no bulk selection on the %s lane', async (lane) => {
    nav.params = new URLSearchParams(lane === 'mock' ? 'mocklane=1' : `status=${lane}`);
    queueApi.page.mockResolvedValue(queuePage([essay({ status: lane === 'mock' ? 'reviewed' : lane })]));
    render(<AdminWritingQueue />);
    await screen.findByText('An Nguyễn');
    expect(screen.queryByLabelText('Chọn tất cả bài đang hiển thị')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Trả bài đã chọn' })).toBeNull();
  });

  it('returns selected essays with the same request body after a confirm', async () => {
    nav.params = new URLSearchParams('status=reviewed');
    queueApi.page.mockResolvedValueOnce(queuePage([essay({ status: 'reviewed' })])).mockResolvedValue(queuePage([]));
    const post = vi.fn(async (..._args: unknown[]) => ({ delivered: ['e1'], skipped: [], delivered_count: 1, skipped_count: 0 }));
    mockApi({ post });
    render(<AdminWritingQueue />);
    fireEvent.click(await screen.findByLabelText('Chọn bài của An Nguyễn'));
    fireEvent.click(screen.getByRole('button', { name: 'Trả bài đã chọn' }));
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Trả 1 bài cho học viên?' })).getByRole('button', { name: 'Trả bài đã chọn' }));
    expect(await screen.findByText('Đã trả 1 bài và đồng bộ lại từ máy chủ.')).toBeTruthy();
    expect(post.mock.calls).toEqual([['/admin/writing/essays/bulk-mark-delivered', { essay_ids: ['e1'] }]]);
  });

  it('starts grading a short mock essay only after a confirm, with the same request body', async () => {
    nav.params = new URLSearchParams('mocklane=1&queue_status=pending');
    const pending = essay({ status: 'pending', word_count: 90, band: null, sitting_id: 's1' });
    queueApi.page.mockResolvedValueOnce(queuePage([pending])).mockResolvedValue(queuePage([]));
    const post = vi.fn(async (..._args: unknown[]) => ({ essay_id: 'e1', job_id: 'j1', status: 'queued', eta_seconds: 45 }));
    const get = vi.fn(async () => ({ essay_id: 'e1', status: 'grading' }));
    mockApi({ post, get });
    render(<AdminWritingQueue />);
    fireEvent.click(await screen.findByRole('button', { name: 'Chấm dù ngắn' }));
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Đưa bài vào hàng chấm?' })).getByRole('button', { name: 'Bắt đầu chấm' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]).toEqual(['/admin/writing/essays/e1/start-grading', { grading_tier: 'standard' }]);
  });

  it('closes the confirm without sending anything', async () => {
    nav.params = new URLSearchParams('mocklane=1');
    queueApi.page.mockResolvedValue(queuePage([essay({ status: 'pending', word_count: 90, sitting_id: 's1' })]));
    const post = vi.fn();
    mockApi({ post });
    render(<AdminWritingQueue />);
    fireEvent.click(await screen.findByRole('button', { name: 'Bỏ qua' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Hủy' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });
});
