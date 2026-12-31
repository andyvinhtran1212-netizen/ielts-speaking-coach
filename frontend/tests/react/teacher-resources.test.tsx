// TEACHERKIT-0111: /teacher-resources and /admin/teacher-resources against a fake transport.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ value: { status: 'signed-in', user: { id: 'A' } } as { status: string; user: { id: string } | null } }));
vi.mock('client-only', () => ({}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth.value }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));

import { AdminTeacherResources } from '@/app/(authed-admin)/(teacher-resources)/admin/teacher-resources/admin-teacher-resources';
import { TeacherResourcesPage } from '@/app/(authed-v2-teacher-resources)/teacher-resources/teacher-resources-page';
import { detectKind, expiryInstant, vnDate, vnToday } from '@/lib/teacher-resources';

const KINDS = ['slides_pptx', 'slides_pdf', 'handout_pdf', 'teacher_pdf'];
const files = KINDS.map((kind) => ({ kind, filename: `${kind}.pdf`, size_bytes: 2048, uploaded_at: '2026-12-31T00:00:00Z' }));
const kit = (over: object = {}) => ({
  id: 'k1', title: 'Gói giả', skill: 'speaking', target_band: 5.5, minutes: 90, summary: 'Mô tả giả', teaching_idea: null,
  source_kind: 'self_written', source_note: null, published_at: '2026-12-31T00:00:00Z', files, ...over,
});
const adminKit = (over: object = {}) => ({
  ...kit(), internal_note: null, published: false, created_at: '2026-12-31T00:00:00Z', updated_at: '2026-12-31T00:00:00Z', missing: [], ...over,
});
const fail = (status: number, message = 'lời máy chủ') => Object.assign(new Error(message), { status });
const api = { getWith: vi.fn(), post: vi.fn(), postWith: vi.fn(), patch: vi.fn(), upload: vi.fn() };

beforeEach(() => {
  Object.values(api).forEach((mock) => mock.mockReset());
  auth.value = { status: 'signed-in', user: { id: 'A' } };
  Object.defineProperty(window, 'api', { configurable: true, value: api });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('rules', () => {
  it('reads the file type from the name, and says when it cannot', () => {
    expect(['Bài 1.PPTX', 'slide-1.pdf', 'Phiếu buổi 1.pdf', 'giao-vien.pdf', 'Giáo viên 1.pdf', 'bai-1.pdf', 'slide.key'].map(detectKind))
      .toEqual(['slides_pptx', 'slides_pdf', 'handout_pdf', 'teacher_pdf', 'teacher_pdf', null, null]);
  });
  it('uses Vietnam days', () => {
    expect(vnDate('2026-12-31T18:30:00Z', true)).toBe('01/01/2027 01:30');
    expect(vnToday(new Date('2026-12-31T18:30:00Z'))).toBe('2027-01-01');
    expect(new Date(expiryInstant('2027-01-10')!).toISOString()).toBe('2027-01-10T16:59:59.000Z');
    expect(expiryInstant('')).toBeNull();
  });
});

describe('/teacher-resources', () => {
  it.each([
    [404, 'Kho chưa mở'], [403, 'Bạn chưa xem được kho này'], [503, 'Chưa tải được kho học liệu'],
  ])('answers %i in words, never as an empty library', async (status, title) => {
    api.getWith.mockRejectedValue(fail(status));
    render(<TeacherResourcesPage />);
    expect(await screen.findByText(title)).toBeTruthy();
    expect(screen.queryByText('Chưa có gói nào được đăng')).toBeNull();
  });

  it('retries a failed read', async () => {
    api.getWith.mockRejectedValueOnce(fail(503)).mockResolvedValueOnce({ items: [kit()] });
    render(<TeacherResourcesPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByRole('heading', { name: 'Gói giả' })).toBeTruthy();
  });

  it('filters by skill and offers no browser view for PowerPoint', async () => {
    api.getWith.mockResolvedValue({ items: [kit(), kit({ id: 'k2', title: 'Gói viết', skill: 'writing' })] });
    render(<TeacherResourcesPage />);
    const first = await screen.findByRole('list', { name: 'Tệp của Gói giả' });
    expect(within(first).queryByRole('button', { name: 'Xem Slide PowerPoint' })).toBeNull();
    expect(within(first).getByRole('button', { name: 'Tải về Slide PowerPoint' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Writing' }));
    expect(screen.queryByRole('heading', { name: 'Gói giả' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Gói viết' })).toBeTruthy();
  });

  it('opens a PDF in the tab made by the click', async () => {
    const tab = { opener: window, close: vi.fn(), location: { replace: vi.fn() } };
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    api.getWith.mockResolvedValue({ items: [kit()] });
    api.post.mockResolvedValue({ url: 'https://storage.invalid/a', expires_in: 60 });
    render(<TeacherResourcesPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Xem Phiếu học viên' }));
    await waitFor(() => expect(tab.location.replace).toHaveBeenCalledWith('https://storage.invalid/a'));
    expect(tab.opener).toBeNull();
    expect(api.post).toHaveBeenCalledWith('/api/teacher-resources/k1/files/handout_pdf/open', { mode: 'view' });
  });

  it('closes the tab and hides the files when access ended meanwhile', async () => {
    const tab = { opener: window, close: vi.fn(), location: { replace: vi.fn() } };
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    api.getWith.mockResolvedValue({ items: [kit()] });
    api.post.mockRejectedValue(fail(403, 'Quyền đã hết hạn.'));
    render(<TeacherResourcesPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Xem Slide PDF' }));
    expect(await screen.findByText('Quyền đã hết hạn.')).toBeTruthy();
    expect(tab.close).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /Tải về/ })).toBeNull();
  });

  it('says a blocked window and asks for no link', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    api.getWith.mockResolvedValue({ items: [kit()] });
    render(<TeacherResourcesPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Xem Slide PDF' }));
    expect((await screen.findByRole('alert')).textContent).toContain('chặn cửa sổ mới');
    expect(api.post).not.toHaveBeenCalled();
  });

  it('drops one account\'s packages when another signs in', async () => {
    api.getWith.mockResolvedValueOnce({ items: [kit()] }).mockRejectedValueOnce(fail(403));
    const view = render(<TeacherResourcesPage />);
    await screen.findByRole('heading', { name: 'Gói giả' });
    auth.value = { status: 'signed-in', user: { id: 'B' } };
    view.rerender(<TeacherResourcesPage />);
    expect(screen.queryByRole('heading', { name: 'Gói giả' })).toBeNull();
    expect(await screen.findByText('Bạn chưa xem được kho này')).toBeTruthy();
  });
});

describe('/admin/teacher-resources', () => {
  const file = (name: string) => new File(['x'], name);
  async function openKit(item: object) {
    api.getWith.mockResolvedValue({ items: [item] });
    render(<AdminTeacherResources />);
    fireEvent.click(await screen.findByRole('button', { name: 'Mở Gói giả' }));
  }
  const drop = (...picked: File[]) => fireEvent.change(screen.getByLabelText('Tệp của gói: chọn file từ máy'), { target: { files: picked } });

  it('sends each dropped file to its own slot; one failure leaves the others', async () => {
    await openKit(adminKit({ files: [] }));
    api.upload.mockImplementation(async (path: string) => {
      if (path.endsWith('slides_pdf')) throw fail(422, 'Tệp không phải PDF.');
      return { item: adminKit(), audit_logged: true };
    });
    drop(file('bai.pptx'), file('slide.pdf'), file('phieu.pdf'), file('buoi-1.pdf'));
    await waitFor(() => expect(api.upload.mock.calls.map(([path]) => path)).toEqual([
      '/admin/teacher-resources/k1/files/slides_pptx', '/admin/teacher-resources/k1/files/slides_pdf', '/admin/teacher-resources/k1/files/handout_pdf']));
    expect((await screen.findByRole('alert')).textContent).toContain('Tệp không phải PDF.');
    fireEvent.change(screen.getByLabelText('“buoi-1.pdf” là tệp nào?'), { target: { value: 'teacher_pdf' } });
    await waitFor(() => expect(api.upload).toHaveBeenLastCalledWith('/admin/teacher-resources/k1/files/teacher_pdf', expect.any(FormData)));
  });

  it('refuses other file types on the page instead of asking what they are', async () => {
    await openKit(adminKit());
    drop(file('phieu.docx'));
    expect((await screen.findByRole('alert')).textContent).toContain('Sai định dạng.');
    expect(screen.queryByLabelText(/là tệp nào/)).toBeNull();
    expect(api.upload).not.toHaveBeenCalled();
  });

  it('keeps typed details through an upload and saves only what changed', async () => {
    await openKit(adminKit());
    fireEvent.change(screen.getByLabelText('Số phút'), { target: { value: '60' } });
    expect((screen.getByRole('button', { name: 'Đăng gói' }) as HTMLButtonElement).disabled).toBe(true);
    api.upload.mockResolvedValue({ item: adminKit(), audit_logged: true });
    drop(file('phieu.pdf'));
    await screen.findByText(/Đã tải lên Phiếu học viên/);
    expect((screen.getByLabelText('Số phút') as HTMLInputElement).value).toBe('60');
    api.patch.mockResolvedValue({ item: adminKit({ minutes: 60 }), audit_logged: false });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Lưu thông tin' })); });
    expect(api.patch).toHaveBeenCalledWith('/admin/teacher-resources/k1', { minutes: 60 });
    expect(screen.getByText(/Chưa ghi được nhật ký admin/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Đăng gói' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('names what is missing and cannot publish until the server says the package is complete', async () => {
    await openKit(adminKit({ missing: [{ code: 'teacher_pdf', label: 'tờ giáo viên' }] }));
    expect(screen.getByText('Còn thiếu: tờ giáo viên.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Đăng gói' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps the list and the typing when a refresh fails', async () => {
    await openKit(adminKit());
    fireEvent.change(screen.getByLabelText('Tên gói'), { target: { value: 'Tên đang gõ' } });
    api.getWith.mockRejectedValue(fail(503, 'máy chủ bận.'));
    api.post.mockResolvedValue({ item: adminKit(), audit_logged: true });
    api.upload.mockResolvedValue({ item: adminKit(), audit_logged: true });
    drop(file('phieu.pdf'));
    expect(await screen.findByText(/Chưa làm mới được danh sách gói: máy chủ bận\./)).toBeTruthy();
    expect((screen.getByLabelText('Tên gói') as HTMLInputElement).value).toBe('Tên đang gõ');
  });

  it('grants by email and only offers to revoke open manual grants', async () => {
    const row = (over: object) => ({ user_id: 'u', email: 'a@example.test', display_name: null, source: 'manual', state: 'active', granted_at: '2026-12-31T00:00:00Z', expires_at: null, revoked_at: null, ...over });
    api.getWith.mockImplementation(async (path: string) => (path.endsWith('/access')
      ? { items: [row({}), row({ user_id: 'v', email: 'b@example.test', source: 'rental' }), row({ user_id: 'w', email: 'c@example.test', state: 'revoked' })] }
      : { items: [] }));
    render(<AdminTeacherResources />);
    fireEvent.click(await screen.findByText('Quyền xem'));
    expect((await screen.findAllByRole('button', { name: /^Thu hồi quyền/ })).map((b) => b.getAttribute('aria-label'))).toEqual(['Thu hồi quyền của a@example.test']);
    api.post.mockResolvedValue({ user_id: 'x', audit_logged: true });
    fireEvent.change(screen.getByLabelText('Email tài khoản giáo viên'), { target: { value: ' d@example.test ' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cấp quyền xem' })); });
    expect(api.post).toHaveBeenCalledWith('/admin/teacher-resources/access', { email: 'd@example.test', expires_at: null });
  });

  it('says the feature is off instead of showing an empty library', async () => {
    api.getWith.mockRejectedValue(fail(404));
    render(<AdminTeacherResources />);
    expect(await screen.findByText('Kho học liệu chưa được bật')).toBeTruthy();
  });
});
