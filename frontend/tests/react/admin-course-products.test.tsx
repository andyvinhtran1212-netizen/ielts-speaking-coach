// Mục 347 ADMIN-COURSE-PRODUCT-EDIT-1 (D-367): /admin/courses list and the
// /admin/courses/[id] edit form over G04 `/admin/course-products`.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminCourses } from '@/app/(authed-admin)/(courses)/admin/courses/admin-courses';
import { AdminCourseEdit } from '@/app/(authed-admin)/(courses)/admin/courses/[id]/admin-course-edit';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';

type Product = Record<string, unknown>;
const product = (extra: Product = {}): Product => ({
  id: P1,
  course_id: 'c0000000-0000-4000-8000-000000000001',
  slug: 'ielts-6-5-online',
  kind: 'online',
  title: 'IELTS 6.5 Online',
  short_title: 'IELTS 6.5',
  summary: 'Khoá bốn kỹ năng.',
  status: 'draft',
  is_public: false,
  tuition_vnd: 3_500_000,
  access_days: 90,
  ai_credits: 60,
  credit_valid_days: null,
  features: ['speaking', 'writing'],
  review_mode: 'ai_instant',
  display_order: 1,
  expected_open_on: null,
  presentation: { level_from: '5.0', level_to: '6.5', author: { name: 'Andy' }, faq: [{ q: 'Q?', a: 'A.' }] },
  archived_at: null,
  updated_at: '2026-12-19T03:00:00Z',
  open_orders: 3,
  active_learners: 7,
  ...extra,
});

let server: Product[];
const api = { getWith: vi.fn(), patch: vi.fn() };

function httpError(status: number, detail: unknown) {
  const message = detail && typeof detail === 'object' ? (detail as { message: string }).message : `HTTP ${status}`;
  return Object.assign(new Error(message), { status, detail, code: null });
}

beforeEach(() => {
  // jsdom has no HTMLDialogElement.showModal/close (AdminV2Dialog is a native <dialog>).
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  server = [product(), product({ id: P2, slug: 'ielts-7-online', title: 'IELTS 7.0 Online', status: 'open', is_public: true,
    open_orders: 1, active_learners: 12, archived_at: null })];
  api.getWith.mockReset().mockImplementation((path: string) => {
    const all = path.includes('include_archived=true');
    return Promise.resolve({ items: server.filter((p) => all || !p.archived_at).map((p) => ({ ...p })) });
  });
  api.patch.mockReset().mockImplementation((path: string, body: Product) => {
    const id = path.split('/').pop();
    server = server.map((p) => (p.id === id ? { ...p, ...body, updated_at: '2026-12-20T03:00:00Z' } : p));
    return Promise.resolve({ product: server.find((p) => p.id === id) });
  });
  Object.assign(window, { api });
});
afterEach(() => { cleanup(); });

describe('AdminCourses list', () => {
  it('shows each product with the server counts and a link to edit', async () => {
    render(<AdminCourses />);
    const table = await screen.findByRole('table', { name: 'Danh sách khoá' });
    expect(api.getWith).toHaveBeenCalledWith('/admin/course-products');
    const row = table.querySelector(`tr[data-product-id="${P2}"]`) as HTMLElement;
    expect(row.querySelector('[data-col="open-orders"]')?.textContent).toBe('1');
    expect(row.querySelector('[data-col="active-learners"]')?.textContent).toBe('12');
    expect(within(row).getByText('Đang mở đăng ký')).toBeTruthy();
    expect(within(row).getByRole('link', { name: 'IELTS 7.0 Online' }).getAttribute('href')).toBe(`/admin/courses/${P2}`);
    expect(within(row).getByRole('link', { name: 'Sửa IELTS 7.0 Online' }).getAttribute('href')).toBe(`/admin/courses/${P2}`);
  });

  it('"Hiện cả khoá đã lưu trữ" asks the server for archived products', async () => {
    server[1] = { ...server[1], archived_at: '2026-12-01T00:00:00Z' };
    render(<AdminCourses />);
    await screen.findByRole('table');
    expect(screen.queryByText('IELTS 7.0 Online')).toBeNull();
    fireEvent.click(screen.getByLabelText('Hiện cả khoá đã lưu trữ'));
    await screen.findByText('IELTS 7.0 Online');
    expect(api.getWith).toHaveBeenLastCalledWith('/admin/course-products?include_archived=true');
    expect(screen.getByText('Đã lưu trữ')).toBeTruthy();
  });
});

async function openEdit() {
  render(<AdminCourseEdit productId={P1} />);
  await screen.findByRole('heading', { name: 'IELTS 6.5 Online' });
}
const input = (label: string) => screen.getByLabelText(label, { exact: false, selector: 'input,textarea,select' }) as HTMLInputElement;

async function save() {
  fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Lưu' }));
}
const reloadButton = () => screen.getAllByRole('button', { name: 'Tải lại' })[0];
const reads = () => api.getWith.mock.calls.length;
/** What the browser would do on a document exit: true = it asks first. */
const leavingAsks = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
/** After an awaited reply: the text can be on the page a moment before the effect that drops the listener. */
const leavesFreely = () => waitFor(() => expect(leavingAsks()).toBe(false));

// COURSE-EDIT-UNSAVED-1 (D-735)
describe('AdminCourseEdit: unsaved changes', () => {
  it('Tải lại asks first; staying keeps the text, dropping it loads the server version', async () => {
    await openEdit();
    fireEvent.change(input('Mô tả ngắn'), { target: { value: 'Đang viết dở' } });
    const before = reads();
    fireEvent.click(reloadButton());
    const dialog = await screen.findByRole('dialog', { name: 'Tải lại khoá?' });
    expect(within(dialog).getByText('Tải lại sẽ bỏ những gì bạn vừa sửa mà chưa lưu.')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Ở lại sửa tiếp' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(input('Mô tả ngắn').value).toBe('Đang viết dở');
    expect(reads()).toBe(before);

    fireEvent.click(reloadButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Tải lại và bỏ thay đổi' }));
    await waitFor(() => expect(input('Mô tả ngắn').value).toBe('Khoá bốn kỹ năng.'));
    expect(screen.queryByRole('dialog')).toBeNull();
    await leavesFreely();
  });

  it('a read that fails after "bỏ thay đổi" still leaves the text in the form', async () => {
    await openEdit();
    fireEvent.change(input('Mô tả ngắn'), { target: { value: 'Đang viết dở' } });
    api.getWith.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fireEvent.click(reloadButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Tải lại và bỏ thay đổi' }));
    expect(await screen.findByText('Chưa tải lại được khoá. Thử lại sau ít phút.')).toBeTruthy();
    expect(input('Mô tả ngắn').value).toBe('Đang viết dở');
    expect(leavingAsks()).toBe(true);
  });

  it('nothing changed, or changed back (a skill unticked and ticked again too): no question', async () => {
    server[0] = { ...server[0], open_orders: 0, active_learners: 0 };
    await openEdit();
    expect(leavingAsks()).toBe(false);
    fireEvent.change(input('Tên ngắn'), { target: { value: 'Khác' } });
    expect(leavingAsks()).toBe(true);
    fireEvent.change(input('Tên ngắn'), { target: { value: 'IELTS 6.5' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Speaking' }));
    expect(leavingAsks()).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Speaking' }));
    expect(leavingAsks()).toBe(false);
    const before = reads();
    fireEvent.click(reloadButton());
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(reads()).toBe(before + 1));
  });

  it('pressing Tải lại twice on a slow server reads once and reports no failure', async () => {
    await openEdit();
    const read = api.getWith.getMockImplementation()!;
    let answer!: () => void;
    api.getWith.mockImplementationOnce((path: string) => new Promise((resolve) => { answer = () => resolve(read(path)); }));
    const before = reads();
    fireEvent.click(reloadButton());
    fireEvent.click(reloadButton());
    expect(reads()).toBe(before + 1);
    answer();
    await waitFor(() => expect((reloadButton() as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByText(/Chưa tải lại được khoá/)).toBeNull();
  });

  it('an invalid value counts as a change; the fields are locked while the page reads', async () => {
    await openEdit();
    fireEvent.change(input('Thời hạn (ngày)'), { target: { value: 'abc' } });
    expect(leavingAsks()).toBe(true);
    fireEvent.click(reloadButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Tải lại và bỏ thay đổi' }));
    expect(input('Tên ngắn').matches(':disabled')).toBe(true);
    await waitFor(() => expect(input('Tên ngắn').matches(':disabled')).toBe(false));
    expect(input('Thời hạn (ngày)').value).toBe('90');
  });

  it('once saved it no longer asks', async () => {
    await openEdit();
    fireEvent.change(input('Lượt chấm AI'), { target: { value: '80' } });
    await save();
    await screen.findByText(/^Đã lưu khoá lúc \d{2}:\d{2}\.$/);
    await leavesFreely();
  });

  it('saved but the re-read failed: no question and no "chưa lưu"; Tải lại shows the saved values', async () => {
    await openEdit();
    fireEvent.change(input('Lượt chấm AI'), { target: { value: '80' } });
    const patched = api.patch.getMockImplementation()!;
    api.patch.mockImplementationOnce((path: string, body: Product) => {
      api.getWith.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      return patched(path, body);
    });
    await save();
    expect(await screen.findByText(/^Đã lưu khoá lúc \d{2}:\d{2}, nhưng chưa tải lại được bản mới/)).toBeTruthy();
    await leavesFreely();
    fireEvent.click(reloadButton());
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(input('Lượt chấm AI').matches(':disabled')).toBe(false));
    expect(input('Lượt chấm AI').value).toBe('80');
    expect(screen.queryByText(/chưa lưu/i)).toBeNull();
  });

  /** The PATCH reply and the re-read are both lost; `write` says what the server did. */
  async function loseTheReply(write: (body: Product) => void) {
    await openEdit();
    api.patch.mockImplementationOnce((_path: string, body: Product) => {
      write(body);
      api.getWith.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      return Promise.reject(new TypeError('Failed to fetch'));
    });
    fireEvent.change(input('Học phí'), { target: { value: '4000000' } });
    await save();
    await screen.findByText(/^Chưa xác nhận đã lưu/);
    fireEvent.click(reloadButton());
    expect(screen.queryByRole('dialog')).toBeNull();
  }

  it('unknown result, Tải lại finds the change on the server: says saved', async () => {
    await loseTheReply((body) => { server[0] = { ...server[0], ...body, updated_at: '2026-12-20T03:00:00Z' }; });
    expect(await screen.findByText(/^Đã lưu khoá lúc \d{2}:\d{2} \(máy chủ trả lời lỗi/)).toBeTruthy();
    expect(input('Học phí').value).toBe('4000000');
    await leavesFreely();
  });

  it('unknown result, Tải lại finds nothing changed: keeps the text, and it can be saved again', async () => {
    await loseTheReply(() => {});
    expect(await screen.findByText('Chưa lưu được khoá. Nội dung bạn sửa vẫn còn, bấm lưu lại.')).toBeTruthy();
    expect(input('Học phí').value).toBe('4000000');
    expect(leavingAsks()).toBe(true);
    await save();
    await screen.findByText(/^Đã lưu khoá lúc \d{2}:\d{2}\.$/);
    expect(server[0].tuition_vnd).toBe(4_000_000);
  });

  it('unknown result, Tải lại finds someone else\'s edit: shows the server version', async () => {
    await loseTheReply(() => { server[0] = { ...server[0], ai_credits: 70, updated_at: '2026-12-20T03:00:00Z' }; });
    expect(await screen.findByText(/^Chưa lưu được khoá\. Trang đã tải lại bản đang có/)).toBeTruthy();
    expect(input('Học phí').value).toBe('3500000');
    expect(input('Lượt chấm AI').value).toBe('70');
  });

  it('unknown result, the course is gone: "Không tìm thấy khoá này."', async () => {
    await loseTheReply(() => { server = server.slice(1); });
    expect(await screen.findByText('Không tìm thấy khoá này.')).toBeTruthy();
  });

  it('text kept while the course gained a learner: a skill taken off can be ticked back', async () => {
    server[0] = { ...server[0], open_orders: 0, active_learners: 0 };
    await openEdit();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Writing' }));
    api.patch.mockImplementationOnce(() => {
      server[0] = { ...server[0], active_learners: 1 };
      return Promise.reject(httpError(503, { error_code: 'orders_unavailable', message: 'Máy chủ bận.' }));
    });
    await save();
    await screen.findByText(/Nội dung bạn sửa vẫn còn/);
    const writing = screen.getByRole('checkbox', { name: 'Writing' }) as HTMLInputElement;
    expect([writing.checked, writing.disabled]).toEqual([false, false]);
    fireEvent.click(writing);
    expect([writing.checked, writing.disabled]).toEqual([true, true]);
    expect(leavingAsks()).toBe(false);
  });
});

describe('AdminCourseEdit', () => {
  it('saves only the changed fields, then reloads the product from the server', async () => {
    await openEdit();
    fireEvent.change(input('Học phí'), { target: { value: '3.900.000' } });
    fireEvent.change(input('Trình độ đến'), { target: { value: '7.0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/đơn đã tạo giữ giá cũ/)).toBeTruthy();
    const getsBefore = api.getWith.mock.calls.length;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    await screen.findByText(/^Đã lưu khoá lúc \d{2}:\d{2}\.$/);
    expect(api.patch).toHaveBeenCalledTimes(1);
    expect(api.patch).toHaveBeenCalledWith(`/admin/course-products/${P1}`, {
      tuition_vnd: 3_900_000,
      presentation: { level_from: '5.0', level_to: '7.0', author: { name: 'Andy' }, faq: [{ q: 'Q?', a: 'A.' }] },
    });
    // One read right before the PATCH (ĐK4) and one after it (canonical reload).
    expect(api.getWith.mock.calls.length - getsBefore).toBe(2);
    expect(input('Học phí').value).toBe('3900000');
  });

  it('opening the course or making it public must pass the confirm dialog', async () => {
    await openEdit();
    fireEvent.change(input('Trạng thái'), { target: { value: 'open' } });
    fireEvent.click(input('Hiện trên danh mục công khai'));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Khoá sẽ nhận đơn đăng ký ngay sau khi lưu.')).toBeTruthy();
    expect(within(dialog).getByText('Khoá sẽ hiện công khai trên danh mục ngay sau khi lưu.')).toBeTruthy();
    expect(within(dialog).getByText(/Hiện có 3 đơn đang mở và 7 học viên đang học/)).toBeTruthy();
    expect(api.patch).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Quay lại' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('ĐK3: leaving open names the open orders in the confirm dialog', async () => {
    server[0] = { ...server[0], status: 'open' };
    await openEdit();
    fireEvent.change(input('Trạng thái'), { target: { value: 'closed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/dừng nhận đơn mới\. Hiện có 3 đơn đang mở/)).toBeTruthy();
  });

  it('shows the server sentence of a 422 and stays in the dialog', async () => {
    api.patch.mockRejectedValueOnce(httpError(422, { error_code: 'check_violation', message: 'Khoá đang mở phải có học phí.' }));
    await openEdit();
    fireEvent.change(input('Thời hạn (ngày)'), { target: { value: '120' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    expect(await within(dialog).findByText('Khoá đang mở phải có học phí.')).toBeTruthy();
  });

  it('ĐK4: if the product moved since it was loaded, nothing is written', async () => {
    await openEdit();
    server[0] = { ...server[0], tuition_vnd: 4_200_000, updated_at: '2026-12-20T02:00:00Z' };
    fireEvent.change(input('Lượt chấm AI'), { target: { value: '80' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Lưu' }));
    expect(await screen.findByText(/vừa đổi ở nơi khác nên chưa lưu/)).toBeTruthy();
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('ĐK5: a 409 product_archived shows the server sentence and the page turns read-only', async () => {
    api.patch.mockImplementationOnce(() => {
      server[0] = { ...server[0], archived_at: '2026-12-20T03:00:00Z' };
      return Promise.reject(httpError(409, { error_code: 'product_archived', message: 'Sản phẩm đã lưu trữ, không sửa được.' }));
    });
    await openEdit();
    fireEvent.change(input('Lượt chấm AI'), { target: { value: '80' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Lưu' }));
    expect(await screen.findByText('Sản phẩm đã lưu trữ, không sửa được.')).toBeTruthy();
    await screen.findByText('Khoá đã lưu trữ: chỉ xem, không sửa được.');
    expect(screen.queryByRole('button', { name: 'Lưu thay đổi' })).toBeNull();
  });

  it('an archived product is view-only: no save button, fields disabled', async () => {
    server[0] = { ...server[0], archived_at: '2026-12-01T00:00:00Z' };
    await openEdit();
    expect(screen.getByText('Khoá đã lưu trữ: chỉ xem, không sửa được.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Lưu thay đổi' })).toBeNull();
    expect(input('Học phí').matches(':disabled')).toBe(true);
  });

  it('a refused check puts the cursor on the first field in error and sends nothing', async () => {
    await openEdit();
    fireEvent.change(input('Thời hạn (ngày)'), { target: { value: '0' } });
    fireEvent.change(input('Hạn dùng lượt'), { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    expect(await screen.findByText('Thời hạn phải từ 1 đến 3.650 ngày.')).toBeTruthy();
    await waitFor(() => expect(document.activeElement?.getAttribute('name')).toBe('access_days'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('PATCH reply lost after the update committed: re-reads, shows the server values, no second PATCH', async () => {
    api.patch.mockImplementationOnce((path: string, body: Product) => {
      server = server.map((p) => (p.id === P1 ? { ...p, ...body, updated_at: '2026-12-20T03:00:00Z' } : p));
      return Promise.reject(new TypeError('Failed to fetch'));
    });
    await openEdit();
    fireEvent.change(input('Học phí'), { target: { value: '4000000' } });
    fireEvent.change(input('Trạng thái'), { target: { value: 'open' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Lưu' }));
    expect(await screen.findByText(/^Đã lưu khoá lúc \d{2}:\d{2} \(máy chủ trả lời lỗi/)).toBeTruthy();
    expect(api.patch).toHaveBeenCalledTimes(1);
    expect(input('Học phí').value).toBe('4000000');
    expect((input('Trạng thái') as unknown as HTMLSelectElement).value).toBe('open');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a 5xx that wrote nothing: re-reads and says it was not saved, keeping what was typed', async () => {
    api.patch.mockRejectedValueOnce(httpError(503, { error_code: 'orders_unavailable', message: 'Máy chủ bận.' }));
    await openEdit();
    fireEvent.change(input('Học phí'), { target: { value: '4000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Lưu' }));
    expect(await screen.findByText('Chưa lưu được khoá. Nội dung bạn sửa vẫn còn, bấm lưu lại.')).toBeTruthy();
    expect(api.patch).toHaveBeenCalledTimes(1);
    expect(input('Học phí').value).toBe('4000000');
    // Saving again still checks for edits made elsewhere in the meantime.
    server[0] = { ...server[0], ai_credits: 70, updated_at: '2026-12-20T02:00:00Z' };
    await save();
    expect(await screen.findByText(/vừa đổi ở nơi khác nên chưa lưu/)).toBeTruthy();
    expect(api.patch).toHaveBeenCalledTimes(1);
  });

  it('reply lost and the re-read fails too: "Chưa xác nhận đã lưu", no write until a fresh read', async () => {
    await openEdit();
    api.patch.mockImplementationOnce((path: string, body: Product) => {
      server = server.map((p) => (p.id === P1 ? { ...p, ...body } : p));
      api.getWith.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      return Promise.reject(new TypeError('Failed to fetch'));
    });
    fireEvent.change(input('Học phí'), { target: { value: '4000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Lưu' }));
    expect(await screen.findByText(/^Chưa xác nhận đã lưu/)).toBeTruthy();
    const save = screen.getByRole('button', { name: 'Lưu thay đổi' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(input('Học phí').matches(':disabled')).toBe(true);
    expect(api.patch).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getAllByRole('button', { name: 'Tải lại' })[0]);
    await waitFor(() => expect(input('Học phí').value).toBe('4000000'));
    expect((screen.getByRole('button', { name: 'Lưu thay đổi' }) as HTMLButtonElement).disabled).toBe(false);
    expect(api.patch).toHaveBeenCalledTimes(1);
  });

  it('a failed Tải lại is shown next to the form, not hidden', async () => {
    await openEdit();
    api.getWith.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Tải lại' })[0]);
    expect(await screen.findByText('Chưa tải lại được khoá. Thử lại sau ít phút.')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'IELTS 6.5 Online' })).toBeTruthy();
  });

  it('a sold skill cannot be unticked while the course has learners or open orders', async () => {
    await openEdit();
    const speaking = screen.getByRole('checkbox', { name: 'Speaking' }) as HTMLInputElement;
    expect(speaking.disabled).toBe(true);
    expect((screen.getByRole('checkbox', { name: 'Ngữ pháp' }) as HTMLInputElement).disabled).toBe(false);
    expect(screen.getByText(/không bỏ được kỹ năng đã bán/)).toBeTruthy();
  });

  it('feature removal is refused at save time when the fresh row has gained a learner', async () => {
    server[0] = { ...server[0], open_orders: 0, active_learners: 0 };
    await openEdit();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Writing' }));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    const dialog = await screen.findByRole('dialog');
    server[0] = { ...server[0], active_learners: 1 };
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    expect(await within(dialog).findByText(/Không bỏ được kỹ năng Writing: khoá đang có 1 học viên/)).toBeTruthy();
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('shows server 409 feature_in_use message verbatim when unused activation codes block removal (1283)', async () => {
    server[0] = { ...server[0], open_orders: 0, active_learners: 0 };
    const msg = 'Khoá đang có 0 học viên, 0 đơn đang mở và 3 mã kích hoạt chưa dùng: chưa bỏ được kỹ năng, vì người đã mua, đã đặt hoặc đang cầm mã sẽ mất kỹ năng đó. Thêm kỹ năng thì được.';
    api.patch.mockRejectedValueOnce(Object.assign(new Error(msg), { status: 409, code: 'feature_in_use' }));
    await openEdit();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Writing' }));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    expect(await within(dialog).findByText(msg)).toBeTruthy();
  });

  it('an untouched form does not call the server', async () => {
    await openEdit();
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    expect(await screen.findByText('Chưa có thay đổi nào để lưu.')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.patch).not.toHaveBeenCalled();
  });
});
