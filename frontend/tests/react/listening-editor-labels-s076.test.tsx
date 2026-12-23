import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { AdminListeningContentEditor } from '@/app/(authed-admin-listening)/admin/listening/content/[contentId]/edit/admin-listening-content-editor';

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1' }) }));

const CONTENT_ID = 'content-1';
const BASELINE = {
  id: CONTENT_ID,
  title: 'Cambridge 19 Listening',
  transcript: 'Line one.\nLine two.',
  accent_tag: 'uk_rp',
  cefr_level: 'B2',
  ielts_section: 2,
  topic_tags: ['Travel', 'Work'],
  is_premium: false,
  external_license: null,
  external_source_url: null,
  status: 'draft',
  source_type: 'upload_mp3',
  audio_storage_path: 'content/audio.mp3',
  updated_at: '2026-08-14T01:02:03+00:00',
};

function setApi(overrides: Partial<{ get: (p: string) => Promise<unknown>; patch: (p: string, b: unknown) => Promise<unknown> }>) {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(overrides.get || (async () => BASELINE)),
      patch: vi.fn(overrides.patch || (async () => ({ accepted: true }))),
    },
  });
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

it('shows Vietnamese loading copy without metadata canonical jargon', () => {
  setApi({ get: () => new Promise(() => {}) });
  render(<AdminListeningContentEditor contentId={CONTENT_ID} />);
  const status = screen.getByRole('status');
  expect(status.textContent).toContain('Đang tải dữ liệu nội dung…');
  expect(status.textContent).not.toContain('metadata canonical');
});

it('renders Vietnamese classification, rights, sidebar, and confirm labels while preserving pinned Sửa metadata & conflict actions', async () => {
  setApi({
    get: async () => BASELINE,
    patch: async () => {
      throw Object.assign(new Error('version conflict'), { status: 409 });
    },
  });

  render(<AdminListeningContentEditor contentId={CONTENT_ID} />);
  expect(await screen.findByRole('heading', { name: 'Sửa metadata' })).toBeTruthy();
  expect(screen.getByText('Listening · Trình chỉnh sửa')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Nội dung Listening' }).getAttribute('href')).toBe('/admin/listening');
  expect(screen.getAllByText('Đã đồng bộ với máy chủ').length).toBeGreaterThanOrEqual(1);
  expect(screen.getByLabelText('Giọng đọc')).toBeTruthy();
  expect(screen.getByLabelText('Phần thi IELTS')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Thẻ chủ đề' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Bản quyền và gói trả phí' })).toBeTruthy();
  expect(screen.getByText('Quy định ghi nguồn')).toBeTruthy();
  expect(screen.getByText('Nội dung trả phí')).toBeTruthy();
  expect(screen.getByLabelText('Giấy phép nguồn ngoài')).toBeTruthy();
  expect(screen.getByLabelText('URL nguồn ngoài')).toBeTruthy();
  expect(screen.getByText('Thông tin chỉ đọc')).toBeTruthy();
  expect(screen.getByText('Xem trước thay đổi')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Chưa có thay đổi' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Hoàn tác biểu mẫu' })).toBeTruthy();

  expect(screen.queryByText(/Canonical editor|Đã đồng bộ canonical|License và paid tier|Attribution rule|Premium content|External license|External source URL|Hoàn tác form|Rời editor|\breceipt\b|\bdelta\b|\bsnapshot\b/i)).toBeNull();

  // Dirty form -> check reset & leave confirm dialogs
  fireEvent.change(screen.getByLabelText('Giọng đọc'), { target: { value: 'us_general' } });
  fireEvent.click(screen.getByRole('button', { name: 'Hoàn tác biểu mẫu' }));
  let dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByRole('heading', { name: 'Hoàn tác toàn bộ biểu mẫu?' })).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Tiếp tục sửa' }));

  fireEvent.click(screen.getByRole('button', { name: 'Về chi tiết' }));
  dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByRole('heading', { name: 'Rời trình chỉnh sửa và bỏ thay đổi?' })).toBeTruthy();
  expect(within(dialog).getByRole('button', { name: 'Rời khỏi đây' })).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Tiếp tục sửa' }));

  // Trigger 409 conflict -> check pinned headings/buttons + localized body + reload confirm dialog
  fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
  expect(await screen.findByRole('heading', { name: 'Canonical đã thay đổi ở nơi khác' })).toBeTruthy();
  expect(screen.getByText('Xung đột phiên bản')).toBeTruthy();
  expect(screen.getByText(/Tải dữ liệu mới trước khi tiếp tục\./)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Tải canonical mới' }));
  dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByRole('heading', { name: 'Tải dữ liệu chuẩn mới?' })).toBeTruthy();
  expect(within(dialog).getByRole('button', { name: 'Tải lại' })).toBeTruthy();
});

it('shows Vietnamese load error without contract canonical jargon', async () => {
  setApi({ get: async () => ({ bad: true }) });
  render(<AdminListeningContentEditor contentId={CONTENT_ID} />);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Không mở được trình chỉnh sửa');
  expect(alert.textContent).toContain('Dữ liệu mô tả trả về không đúng định dạng chuẩn.');
  expect(alert.textContent).not.toContain('contract canonical');
});
