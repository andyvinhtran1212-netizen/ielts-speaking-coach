// D-221 / ADMIN-ENROLLMENT-ORDERS-1: Quản lý đơn đăng ký /admin/enrollments.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', role: 'admin' }),
}));

import button from '@/components/ui/button.module.css';
import { AdminEnrollments } from '@/app/(authed-admin)/(enrollments)/admin/enrollments/admin-enrollments';
import type { AdminOrderCounts, AdminOrderDetail, AdminOrderView } from '@/lib/admin-enrollments-model.mjs';

// jsdom has no HTMLDialogElement.showModal/close (AdminV2Dialog is a native <dialog>).
beforeEach(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

function makeOrder(overrides: Partial<AdminOrderView> = {}): AdminOrderView {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    order_code: 'AVER-AB12CD',
    status: 'transfer_reported',
    product: {
      slug: 'ielts-65-online',
      title: 'IELTS 6.5 Online',
      short_title: 'IELTS 6.5',
    },
    tuition_vnd: 2500000,
    access_days: 90,
    ai_credits: 30,
    credit_valid_days: 90,
    pay_by: '2026-12-20T10:00:00Z',
    created_at: '2026-12-15T03:00:00Z',
    transfer_reported_at: '2026-12-15T04:00:00Z',
    late_transfer_reported_at: null,
    confirmed_at: null,
    reopened_at: null,
    info_kind: null,
    received_vnd: null,
    overpaid_vnd: null,
    admin_message: null,
    supplement_by: null,
    cancel_reason: null,
    cancel_note: null,
    cancelled_at: null,
    entitlement_expires_at: null,
    credits_granted: null,
    learner_note: 'Em da CK qua VCB',
    user: {
      id: 'user-1',
      email: 'minh@example.com',
      display_name: 'Minh Trần',
    },
    ...overrides,
  };
}

function makeDetail(order: AdminOrderView, overrides: Partial<AdminOrderDetail> = {}): AdminOrderDetail {
  return {
    ...order,
    other_open_order_code: null,
    events: [
      {
        at: '2026-12-15T03:00:00Z',
        action: 'create',
        from_status: null,
        to_status: 'awaiting_transfer',
        actor_kind: 'learner',
        actor_id: 'user-1',
        note: null,
      },
      {
        at: '2026-12-15T04:00:00Z',
        action: 'report_transfer',
        from_status: 'awaiting_transfer',
        to_status: 'transfer_reported',
        actor_kind: 'learner',
        actor_id: 'user-1',
        note: 'Em da CK qua VCB',
      },
    ],
    ...overrides,
  };
}

const ORDER_1_ID = '11111111-1111-4111-8111-111111111111';
const ORDER_2_ID = '22222222-2222-4222-8222-222222222222';
const ORDER_3_ID = '33333333-3333-4333-8333-333333333333';

let countsState: AdminOrderCounts;
let detailsById: Record<string, AdminOrderDetail>;
const api = { getWith: vi.fn(), post: vi.fn() };

// ORDER-RECEIVED-TOTAL-LABEL-1: the confirm box now requires the total received.
// Most flows below are about something else (refresh, focus, locks), so they use
// the "Đúng bằng học phí" helper button when the box is still empty, then confirm.
function submitConfirm(dialog: HTMLElement) {
  const input = within(dialog).getByLabelText(/Tổng số tiền đã nhận cho đơn này/) as HTMLInputElement;
  if (!input.value) fireEvent.click(within(dialog).getByRole('button', { name: /Đúng bằng học phí/ }));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận kích hoạt' }));
}

function filterButton(pattern: RegExp): HTMLElement {
  const group = screen.getByRole('group', { name: 'Bộ lọc trạng thái đơn đăng ký' });
  return within(group).getByRole('button', { name: pattern });
}

beforeEach(() => {
  countsState = {
    transfer_reported: 2,
    needs_info: 1,
    expired_late_reported: 1,
    awaiting_transfer: 3,
  };
  const order1 = makeOrder({ id: ORDER_1_ID, order_code: 'AVER-AB12CD' });
  const order2 = makeOrder({
    id: ORDER_2_ID,
    order_code: 'AVER-EF34GH',
    status: 'needs_info',
    user: { id: 'user-2', email: null, display_name: null },
  });
  const order3 = makeOrder({
    id: ORDER_3_ID,
    order_code: 'AVER-EX9999',
    status: 'expired',
    late_transfer_reported_at: '2026-12-15T05:00:00Z',
  });
  detailsById = {
    [ORDER_1_ID]: makeDetail(order1, { other_open_order_code: 'AVER-OTHER1' }),
    [ORDER_2_ID]: makeDetail(order2),
    [ORDER_3_ID]: makeDetail(order3),
  };

  api.getWith.mockReset().mockImplementation((path: string) => {
    if (path === '/admin/enrollment-orders/counts') {
      return Promise.resolve({ ...countsState });
    }
    if (path.startsWith('/admin/enrollment-orders?')) {
      const qs = new URLSearchParams(path.split('?')[1] ?? '');
      const status = qs.get('status');
      const late = qs.get('late');
      const cursor = qs.get('cursor');
      const q = qs.get('q');
      const all = Object.values(detailsById);
      const filtered = all.filter((item) => {
        if (q && item.user.email !== q && !item.order_code.includes(q.toUpperCase())) return false;
        if (late === 'true') return item.status === 'expired' && Boolean(item.late_transfer_reported_at);
        if (status) return item.status === status;
        return true;
      });
      if (!status && !late && !q) {
        return cursor
          ? Promise.resolve({ items: [detailsById[ORDER_2_ID]], next_cursor: null })
          : Promise.resolve({ items: [detailsById[ORDER_1_ID]], next_cursor: 'cur-2' });
      }
      return Promise.resolve({ items: filtered, next_cursor: null });
    }
    if (path.startsWith('/admin/enrollment-orders/')) {
      const id = decodeURIComponent(path.replace('/admin/enrollment-orders/', ''));
      const found = detailsById[id];
      return found ? Promise.resolve(found) : Promise.reject(Object.assign(new Error('Not found'), { status: 404 }));
    }
    return Promise.reject(new Error(`Unexpected GET: ${path}`));
  });
  api.post.mockReset();
  Object.assign(window, { api });
});

afterEach(() => {
  cleanup();
});

describe('AdminEnrollments', () => {
  it('renders counts, list, search validation, cursor pagination, and canonical events without nested main', async () => {
    const view = render(<AdminEnrollments />);
    expect(view.container.querySelector('main')).toBeNull();

    await waitFor(() => {
      expect(filterButton(/Đã báo chuyển/i).textContent).toContain('2');
    });
    expect(await screen.findByRole('button', { name: 'AVER-AB12CD' })).toBeTruthy();
    expect(screen.getByText('Minh Trần')).toBeTruthy();
    expect(screen.getByText('minh@example.com')).toBeTruthy();

    // Select order -> detail shows warning for other open order & canonical event labels.
    fireEvent.click(screen.getByRole('button', { name: 'AVER-AB12CD' }));
    expect(await screen.findByText(/Học viên còn đơn mở khác:/)).toBeTruthy();
    expect(screen.getByText('AVER-OTHER1')).toBeTruthy();
    expect(screen.getAllByText('Tạo đơn')).toHaveLength(2);
    expect(screen.getByText('Học viên báo đã chuyển')).toBeTruthy();

    // Search over 254 chars shows client validation without calling API.
    const callsBeforeLongSearch = api.getWith.mock.calls.length;
    fireEvent.change(screen.getByLabelText(/Tìm theo email chính xác hoặc mã đơn/i), {
      target: { value: 'a'.repeat(255) },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Tìm' }));
    expect(await screen.findByText(/tối đa 254 ký tự/i)).toBeTruthy();
    expect(api.getWith).toHaveBeenCalledTimes(callsBeforeLongSearch);

    // Search by exact email.
    fireEvent.change(screen.getByLabelText(/Tìm theo email chính xác hoặc mã đơn/i), {
      target: { value: 'minh@example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Tìm' }));
    await waitFor(() => {
      expect(api.getWith).toHaveBeenCalledWith(
        '/admin/enrollment-orders?limit=50&q=minh%40example.com',
        undefined,
        expect.anything(),
      );
    });

    // Clear search and test "Tất cả" + "Tải thêm" + null email/name fallback.
    fireEvent.click(screen.getByRole('button', { name: 'Xoá lọc' }));
    fireEvent.click(filterButton('Tất cả'));
    const loadMore = await screen.findByRole('button', { name: 'Tải thêm' });
    fireEvent.click(loadMore);
    expect(await screen.findByRole('button', { name: 'AVER-EF34GH' })).toBeTruthy();
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
  });

  it('ADMIN-SALES-MOBILE-390-1: learner note sits right under the money facts; the action bar and its reserved room exist only while an action is possible', async () => {
    const factLabels = (container: HTMLElement) =>
      Array.from(container.querySelectorAll('.eo-facts dt')).map((dt) => dt.textContent);

    const first = render(<AdminEnrollments />);
    fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
    expect(await screen.findByText('Em da CK qua VCB', { selector: 'dd' })).toBeTruthy();
    let labels = factLabels(first.container);
    expect(labels[labels.indexOf('Ghi chú của học viên') - 1]).toBe('Đã nhận');
    const actions = first.container.querySelector('.eo-actions') as HTMLElement;
    expect(actions.classList.contains('eo-actions--bar')).toBe(true);
    expect(within(actions).getAllByRole('button').map((b) => b.textContent)).toEqual(['Xác nhận', 'Hỏi thêm', 'Huỷ đơn']);
    expect(first.container.querySelector('section[aria-label="Chi tiết đơn đăng ký"]')?.classList.contains('eo-panel--has-bar')).toBe(true);
    cleanup();

    // A confirmed order with an overpayment: the note follows "Chuyển dư", and no bar is reserved.
    detailsById[ORDER_1_ID] = makeDetail(makeOrder({
      id: ORDER_1_ID,
      order_code: 'AVER-AB12CD',
      status: 'confirmed',
      received_vnd: 2600000,
      overpaid_vnd: 100000,
      confirmed_at: '2026-12-15T06:00:00Z',
    }));
    const second = render(<AdminEnrollments />);
    fireEvent.click(filterButton('Tất cả'));
    fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
    expect(await screen.findByText('Chuyển dư')).toBeTruthy();
    labels = factLabels(second.container);
    expect(labels[labels.indexOf('Ghi chú của học viên') - 1]).toBe('Chuyển dư');
    expect(second.container.querySelector('.eo-actions--bar')).toBeNull();
    expect(second.container.querySelector('.eo-panel--has-bar')).toBeNull();
    expect(screen.getByText('Đơn ở trạng thái kết thúc, không còn thao tác thay đổi.')).toBeTruthy();
  });

  it('uses the v2 buttons everywhere on the screen, one kind per action (ADMIN-ORDERS-BUTTON-CLASS-1, mục 675)', async () => {
    const view = render(<AdminEnrollments />);
    const noLegacyButtonClass = () => {
      const legacy = Array.from(document.body.querySelectorAll('[class]')).filter((el) =>
        Array.from(el.classList).some((cls) => cls.startsWith('av-button') || cls.startsWith('adm-btn')),
      );
      expect(legacy).toEqual([]);
    };

    // Empty detail pane: copy no longer points "to the left" and list buttons are styled.
    expect(await screen.findByText('Chọn một đơn trong danh sách để kiểm tra thông tin và xử lý.')).toBeTruthy();
    expect(view.container.textContent).not.toContain('bên trái');
    expect(screen.getByRole('button', { name: 'Tìm' }).classList.contains(button.primary)).toBe(true);
    expect(screen.getByRole('button', { name: 'Làm mới' }).classList.contains(button.secondary)).toBe(true);
    noLegacyButtonClass();

    // Order detail actions: Xác nhận primary, Hỏi thêm secondary, Huỷ đơn danger.
    fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
    const confirmBtn = await screen.findByRole('button', { name: 'Xác nhận' });
    expect(confirmBtn.classList.contains(button.primary)).toBe(true);
    const askBtn = screen.getByRole('button', { name: 'Hỏi thêm' });
    expect(askBtn.classList.contains(button.secondary)).toBe(true);
    const cancelBtn = screen.getByRole('button', { name: 'Huỷ đơn' });
    expect(cancelBtn.classList.contains(button.danger)).toBe(true);
    noLegacyButtonClass();

    // Dialogs: confirm is primary; cancel confirmation is the only danger button in its dialog.
    fireEvent.click(cancelBtn);
    const cancelDialog = await screen.findByRole('dialog');
    const closeText = within(cancelDialog).getAllByRole('button', { name: 'Đóng' })
      .find((btn) => btn.textContent === 'Đóng') as HTMLElement;
    expect(closeText.classList.contains(button.secondary)).toBe(true);
    expect(within(cancelDialog).getByRole('button', { name: 'Xác nhận huỷ đơn' }).classList.contains(button.danger)).toBe(true);
    noLegacyButtonClass();
    fireEvent.click(closeText);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    const confirmDialog = await screen.findByRole('dialog');
    expect(confirmDialog.querySelectorAll(`.${button.primary}`).length).toBeGreaterThan(0);
    expect(confirmDialog.querySelectorAll(`.${button.danger}`).length).toBe(0);
    noLegacyButtonClass();
  });

  it('confirms an order and reloads counts, list, and detail from API instead of mutating optimistically', async () => {
    api.post.mockImplementationOnce(async (path: string) => {
      expect(path).toBe(`/admin/enrollment-orders/${ORDER_1_ID}/confirm`);
      countsState = { ...countsState, transfer_reported: 1 };
      detailsById[ORDER_1_ID] = makeDetail(
        makeOrder({
          id: ORDER_1_ID,
          order_code: 'AVER-AB12CD',
          status: 'confirmed',
          received_vnd: 2600000,
          overpaid_vnd: 100000,
          confirmed_at: '2026-12-15T06:00:00Z',
        }),
        {
          events: [
            {
              at: '2026-12-15T06:00:00Z',
              action: 'confirm',
              from_status: 'expired',
              to_status: 'confirmed',
              actor_kind: 'admin',
              actor_id: 'admin-1',
              note: 'Khớp sao kê VCB',
            },
          ],
        },
      );
      return { status: 'confirmed' };
    });

    render(<AdminEnrollments />);
    fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));

    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Tổng số tiền đã nhận cho đơn này/), {
      target: { value: '2.600.000' },
    });
    fireEvent.change(within(dialog).getByLabelText(/Ghi chú nội bộ/i), {
      target: { value: 'Khớp sao kê VCB' },
    });
    submitConfirm(dialog);

    expect(await screen.findByText('Đã xác nhận đơn AVER-AB12CD.')).toBeTruthy();
    expect(screen.getByText('Chuyển dư')).toBeTruthy();
    expect(screen.getByText('Admin mở lại & xác nhận')).toBeTruthy();
    expect(filterButton(/Đã báo chuyển/i).textContent).toContain('1');
  });

  it('requires allow_expired checkbox before confirming expired orders', async () => {
    render(<AdminEnrollments />);
    fireEvent.click(filterButton(/Báo chuyển muộn/i));
    fireEvent.click(await screen.findByRole('button', { name: 'AVER-EX9999' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));

    const dialog = screen.getByRole('dialog');
    submitConfirm(dialog);
    expect(
      await within(dialog).findByText(/Đơn đã hết hạn: cần đánh dấu cho phép mở lại đơn hết hạn\./i),
    ).toBeTruthy();
    expect(api.post).not.toHaveBeenCalled();
  });

  describe('Hỏi thêm on an order with a recorded total (item 1041)', () => {
    const WARNING = 'Số này nhỏ hơn số đã ghi. Nhập tổng đã nhận, không nhập riêng lần chuyển mới.';
    const openAsk = async (received: number | null) => {
      const value = makeOrder({
        id: ORDER_1_ID, order_code: 'AVER-AB12CD', status: 'transfer_reported', tuition_vnd: 1200000, received_vnd: received,
      });
      detailsById[ORDER_1_ID] = makeDetail(value);
      render(<AdminEnrollments />);
      fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Hỏi thêm' }));
      const dialog = screen.getByRole('dialog');
      const input = within(dialog).getByLabelText(/Số tiền đã nhận/i) as HTMLInputElement;
      return { dialog, input, type: (raw: string) => fireEvent.change(input, { target: { value: raw } }) };
    };

    it('shows the recorded total, opens empty, and warns only below it', async () => {
      const { dialog, input, type } = await openAsk(1000000);
      expect(input.value).toBe('');
      const recorded = within(dialog).getByText(/^Đã ghi trước đó:/);
      expect(recorded.textContent).toMatch(/1\.000\.000/);
      expect(input.getAttribute('aria-describedby')).toBe(recorded.id);
      expect(within(dialog).queryByText(WARNING)).toBeNull();
      for (const raw of ['1100000', '1000000', '1.100.000', 'abc', '']) {
        type(raw);
        expect(within(dialog).queryByText(WARNING)).toBeNull();
      }
      for (const raw of ['100000', '999.999', '0']) {
        type(raw);
        expect(within(dialog).getByText(WARNING)).toBeTruthy();
      }
    });

    it('the warning does not stop the request', async () => {
      const { dialog, type } = await openAsk(1000000);
      api.post.mockImplementationOnce(async (path: string, body: unknown) => {
        expect(path).toBe(`/admin/enrollment-orders/${ORDER_1_ID}/request-info`);
        expect(body).toEqual({ info_kind: 'underpaid', received_vnd: 100000, message: 'Bạn chuyển bù nhé.', supplement_by: null });
        detailsById[ORDER_1_ID] = makeDetail(makeOrder({
          id: ORDER_1_ID, order_code: 'AVER-AB12CD', status: 'needs_info', info_kind: 'underpaid',
          tuition_vnd: 1200000, received_vnd: 100000, admin_message: 'Bạn chuyển bù nhé.',
        }));
        return { status: 'needs_info' };
      });
      type('100000');
      expect(within(dialog).getByText(WARNING)).toBeTruthy();
      fireEvent.change(within(dialog).getByLabelText(/Lời nhắn gửi học viên/i), { target: { value: 'Bạn chuyển bù nhé.' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Gửi yêu cầu bổ sung' }));
      expect(await screen.findByText('Đã gửi yêu cầu bổ sung cho đơn AVER-AB12CD.')).toBeTruthy();
      expect(api.post).toHaveBeenCalledTimes(1);
    });

    it('nothing recorded yet: the box is as before', async () => {
      const { dialog, input, type } = await openAsk(null);
      type('100000');
      expect(within(dialog).queryByText(/Đã ghi trước đó/)).toBeNull();
      expect(within(dialog).queryByText(WARNING)).toBeNull();
      expect(input.hasAttribute('aria-describedby')).toBe(false);
    });
  });

  it('validates underpaid amount in Hỏi thêm and reloads API after request-info + cancel', async () => {
    api.post.mockImplementationOnce(async (path: string, body: unknown) => {
      expect(path).toBe(`/admin/enrollment-orders/${ORDER_1_ID}/request-info`);
      expect(body).toEqual({
        info_kind: 'underpaid',
        received_vnd: 2000000,
        message: 'Mới nhận được 2.000.000đ, vui lòng chuyển bù.',
        supplement_by: null,
      });
      detailsById[ORDER_1_ID] = makeDetail(
        makeOrder({
          id: ORDER_1_ID,
          order_code: 'AVER-AB12CD',
          status: 'needs_info',
          info_kind: 'underpaid',
          received_vnd: 2000000,
          admin_message: 'Mới nhận được 2.000.000đ, vui lòng chuyển bù.',
        }),
      );
      return { status: 'needs_info' };
    });

    render(<AdminEnrollments />);
    fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Hỏi thêm' }));

    let dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Số tiền đã nhận/i), {
      target: { value: '2500000' },
    });
    fireEvent.change(within(dialog).getByLabelText(/Lời nhắn gửi học viên/i), {
      target: { value: 'Mới nhận được 2.000.000đ, vui lòng chuyển bù.' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gửi yêu cầu bổ sung' }));
    expect(await within(dialog).findByText(/phải nhỏ hơn học phí/i)).toBeTruthy();

    fireEvent.change(within(dialog).getByLabelText(/Số tiền đã nhận/i), {
      target: { value: '2000000' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gửi yêu cầu bổ sung' }));
    expect(await screen.findByText('Đã gửi yêu cầu bổ sung cho đơn AVER-AB12CD.')).toBeTruthy();

    api.post.mockImplementationOnce(async (path: string, body: unknown) => {
      expect(path).toBe(`/admin/enrollment-orders/${ORDER_1_ID}/cancel`);
      expect(body).toEqual({
        message: 'Học viên yêu cầu huỷ đơn để chọn khoá khác.',
        confirm_order_code: 'AVER-AB12CD',
      });
      detailsById[ORDER_1_ID] = makeDetail(
        makeOrder({
          id: ORDER_1_ID,
          order_code: 'AVER-AB12CD',
          status: 'cancelled',
          cancel_reason: 'admin',
          cancel_note: 'Học viên yêu cầu huỷ đơn để chọn khoá khác.',
          cancelled_at: '2026-12-15T07:00:00Z',
        }),
      );
      return { status: 'cancelled' };
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Huỷ đơn' }));
    dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Lý do huỷ gửi học viên/i), {
      target: { value: 'Học viên yêu cầu huỷ đơn để chọn khoá khác.' },
    });
    fireEvent.change(within(dialog).getByLabelText(/Nhập lại mã đơn/i), {
      target: { value: 'AVER-AB12CD' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận huỷ đơn' }));
    expect(await screen.findByText('Đã huỷ đơn AVER-AB12CD.')).toBeTruthy();
    expect(screen.getByText(/không còn thao tác thay đổi/i)).toBeTruthy();
  });

  it('handles AAL2 cooloff, rejects null 401 writes, and refreshes canonical server state on 409 conflicts', async () => {
    api.post
      .mockRejectedValueOnce({ status: 403, detail: { code: 'step_up_required' } })
      .mockRejectedValueOnce({ status: 403, detail: { code: 'step_up_required', reason: 'new_factor_cooloff' } })
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(async () => {
        detailsById[ORDER_1_ID] = makeDetail(
          makeOrder({ id: ORDER_1_ID, order_code: 'AVER-AB12CD', status: 'confirmed', received_vnd: 2500000 }),
        );
        throw { status: 409, detail: { message: 'Đơn đã được xử lý trước đó.' } };
      });

    render(<AdminEnrollments />);
    fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));

    const dialog = screen.getByRole('dialog');
    submitConfirm(dialog);
    expect(await within(dialog).findByText(/AAL2/i)).toBeTruthy();

    submitConfirm(dialog);
    expect(await within(dialog).findByText(/24 giờ/i)).toBeTruthy();

    // api.js resolves null on 401 redirect: rejected instead of reaching success banner, and locks dialog.
    submitConfirm(dialog);
    expect(await within(dialog).findByText(/Phiên đăng nhập đã hết hạn/i)).toBeTruthy();
    expect(screen.queryByText('Đã xác nhận đơn AVER-AB12CD.')).toBeNull();
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Xác nhận kích hoạt' }).textContent).toBe('Xác nhận kích hoạt');
    });
    expect((within(dialog).getByRole('button', { name: 'Xác nhận kích hoạt' }) as HTMLButtonElement).disabled).toBe(true);

    // Close and open a fresh dialog to test 409 conflict: refreshes canonical state and disables resubmit.
    fireEvent.click(within(dialog).getAllByRole('button', { name: 'Đóng' })[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
    const dialog2 = screen.getByRole('dialog');
    submitConfirm(dialog2);
    expect(await within(dialog2).findByText(/Đơn đã được xử lý trước đó\./i)).toBeTruthy();
    await waitFor(() => {
      expect(within(dialog2).getByRole('button', { name: 'Xác nhận kích hoạt' }).textContent).toBe('Xác nhận kích hoạt');
    });
    expect((within(dialog2).getByRole('button', { name: 'Xác nhận kích hoạt' }) as HTMLButtonElement).disabled).toBe(true);
    const postCountAfter409 = api.post.mock.calls.length;
    submitConfirm(dialog2);
    expect(api.post).toHaveBeenCalledTimes(postCountAfter409);
    fireEvent.click(within(dialog2).getAllByRole('button', { name: 'Đóng' })[0]);
    expect(await screen.findByText(/không còn thao tác thay đổi/i)).toBeTruthy();
  });

  it('keeps row B detail and keyboard focus isolated when user switches selection while row A refresh is in flight', async () => {
    let resolveConfirm!: (value: unknown) => void;
    let resolvePostActionDetail!: (value: AdminOrderDetail) => void;
    let holdNextOrder1Detail = false;
    api.post.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveConfirm = resolve;
      }),
    );
    const baseGetWith = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation((path: string) => {
      if (path.startsWith('/admin/enrollment-orders?')) {
        return Promise.resolve({
          items: [detailsById[ORDER_1_ID], detailsById[ORDER_2_ID]],
          next_cursor: null,
        });
      }
      if (holdNextOrder1Detail && path === `/admin/enrollment-orders/${ORDER_1_ID}`) {
        holdNextOrder1Detail = false;
        return new Promise<AdminOrderDetail>((resolve) => {
          resolvePostActionDetail = resolve;
        });
      }
      return baseGetWith(path);
    });

    render(<AdminEnrollments />);
    const rowBBtn = await screen.findByRole('button', { name: 'AVER-EF34GH' });

    // Open confirm dialog on order 1, submit, and switch selection + focus to row B during post-action refresh.
    fireEvent.click(screen.getByRole('button', { name: 'AVER-AB12CD' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
    const dialog = screen.getByRole('dialog');
    holdNextOrder1Detail = true;
    submitConfirm(dialog);

    resolveConfirm({ status: 'confirmed' });
    await waitFor(() => {
      expect(typeof resolvePostActionDetail).toBe('function');
    });

    rowBBtn.focus();
    fireEvent.click(rowBBtn);
    expect(await screen.findByRole('heading', { name: 'AVER-EF34GH' })).toBeTruthy();
    expect(document.activeElement).toBe(rowBBtn);

    resolvePostActionDetail(detailsById[ORDER_1_ID]);
    expect(await screen.findByText('Đã xác nhận đơn AVER-AB12CD.')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'AVER-EF34GH' })).toBeTruthy();
    expect(document.activeElement).toBe(rowBBtn);
  });

  it('keeps the table mounted, disables Tải thêm, and keeps row B clickable while post-action list refresh is pending', async () => {
    let resolveDeferredList!: (value: { items: AdminOrderDetail[]; next_cursor: string | null }) => void;
    let holdNextList = false;
    api.post.mockResolvedValueOnce({ status: 'confirmed' });

    const baseGetWith = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation((path: string) => {
      if (path.startsWith('/admin/enrollment-orders?')) {
        if (holdNextList) {
          holdNextList = false;
          return new Promise((resolve) => {
            resolveDeferredList = resolve;
          });
        }
        return Promise.resolve({
          items: [detailsById[ORDER_1_ID], detailsById[ORDER_2_ID]],
          next_cursor: 'cur-2',
        });
      }
      return baseGetWith(path);
    });

    render(<AdminEnrollments />);
    const rowBBtn = await screen.findByRole('button', { name: 'AVER-EF34GH' });
    const tableBeforeRefresh = screen.getByRole('table');
    expect((screen.getByRole('button', { name: 'Tải thêm' }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'AVER-AB12CD' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
    const dialog = screen.getByRole('dialog');
    holdNextList = true;
    submitConfirm(dialog);

    await waitFor(() => {
      expect(typeof resolveDeferredList).toBe('function');
    });

    // Table stays mounted (same DOM node) while list GET is pending, Tải thêm is disabled, and row B is interactive.
    expect(screen.getByRole('table')).toBe(tableBeforeRefresh);
    expect(rowBBtn.isConnected).toBe(true);
    expect(screen.getByText('Đang cập nhật…')).toBeTruthy();
    expect(screen.queryByText('Đang tải danh sách đơn đăng ký…')).toBeNull();
    expect((screen.getByRole('button', { name: 'Tải thêm' }) as HTMLButtonElement).disabled).toBe(true);

    rowBBtn.focus();
    fireEvent.click(rowBBtn);
    expect(await screen.findByRole('heading', { name: 'AVER-EF34GH' })).toBeTruthy();
    expect(document.activeElement).toBe(rowBBtn);

    resolveDeferredList({
      items: [detailsById[ORDER_1_ID], detailsById[ORDER_2_ID]],
      next_cursor: 'cur-2',
    });
    expect(await screen.findByText('Đã xác nhận đơn AVER-AB12CD.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Tải thêm' }) as HTMLButtonElement).disabled).toBe(false);
    expect(document.activeElement).toBe(rowBBtn);
  });

  it('replays loaded cursor pages on post-action refresh, recovers via Thử lại after page-2 failure, and avoids over-counting after Tải thêm', async () => {
    let failSecondPageRefresh = false;
    api.post.mockImplementationOnce(async () => {
      detailsById[ORDER_1_ID] = makeDetail(
        makeOrder({ id: ORDER_1_ID, order_code: 'AVER-AB12CD', status: 'confirmed', received_vnd: 2500000 }),
      );
      return { status: 'confirmed' };
    });

    const baseGetWith = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation((path: string) => {
      if (path.startsWith('/admin/enrollment-orders?')) {
        const qs = new URLSearchParams(path.split('?')[1] ?? '');
        const cursor = qs.get('cursor');
        if (!qs.get('status') && !qs.get('late') && !qs.get('q')) {
          if (cursor === 'cur-3') {
            return Promise.resolve({ items: [detailsById[ORDER_3_ID]], next_cursor: null });
          }
          if (cursor === 'cur-2') {
            if (failSecondPageRefresh) {
              return Promise.reject({ status: 503, detail: 'Temporary upstream failure' });
            }
            return Promise.resolve({ items: [detailsById[ORDER_2_ID]], next_cursor: 'cur-3' });
          }
          return Promise.resolve({ items: [detailsById[ORDER_1_ID]], next_cursor: 'cur-2' });
        }
      }
      return baseGetWith(path);
    });

    render(<AdminEnrollments />);
    fireEvent.click(filterButton('Tất cả'));
    expect(await screen.findByRole('button', { name: 'AVER-AB12CD' })).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Tải thêm' }));
    expect(await screen.findByRole('button', { name: 'AVER-EF34GH' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'AVER-EX9999' })).toBeNull();

    // Confirm row 1 -> post-action refresh replays cursor=cur-2 and keeps page-2 row mounted.
    fireEvent.click(screen.getByRole('button', { name: 'AVER-AB12CD' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
    const dialog = screen.getByRole('dialog');
    submitConfirm(dialog);

    expect(await screen.findByText('Đã xác nhận đơn AVER-AB12CD.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'AVER-AB12CD' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'AVER-EF34GH' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'AVER-EX9999' })).toBeNull();

    // If page-2 fails on refresh, page-1 canonical rows stay visible and error banner is surfaced.
    failSecondPageRefresh = true;
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'AVER-AB12CD' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'AVER-EF34GH' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Tải thêm' })).toBeTruthy();

    // Once API recovers, clicking "Thử lại" replays both pages, restores page-2 row, and clears alert.
    failSecondPageRefresh = false;
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByRole('button', { name: 'AVER-EF34GH' })).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull();
    });
    expect(screen.queryByRole('button', { name: 'AVER-EX9999' })).toBeNull();

    // Fail page-2 again, then recover via "Tải thêm" instead of "Thử lại": subsequent refresh replays 2 pages (not 3).
    failSecondPageRefresh = true;
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    failSecondPageRefresh = false;
    fireEvent.click(screen.getByRole('button', { name: 'Tải thêm' }));
    expect(await screen.findByRole('button', { name: 'AVER-EF34GH' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await waitFor(() => {
      expect(screen.queryByText('Đang cập nhật…')).toBeNull();
    });
    expect(screen.getByRole('button', { name: 'AVER-EF34GH' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'AVER-EX9999' })).toBeNull();
  });

  it('locks dialog resubmit on 503 and network errors and keeps selection changes isolated from the locked dialog', async () => {
    api.post
      .mockRejectedValueOnce({ status: 503, detail: 'Service Unavailable' })
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));

    const baseGetWith = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation((path: string) => {
      if (path.startsWith('/admin/enrollment-orders?')) {
        return Promise.resolve({
          items: [detailsById[ORDER_1_ID], detailsById[ORDER_2_ID]],
          next_cursor: null,
        });
      }
      return baseGetWith(path);
    });

    render(<AdminEnrollments />);
    fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));

    const confirmDialog = screen.getByRole('dialog');
    submitConfirm(confirmDialog);
    const alert503 = await within(confirmDialog).findByRole('alert');
    expect(alert503.textContent).toContain('Chưa xác minh được kết quả');
    expect(alert503.textContent).not.toContain('Chưa xác nhận đơn');
    expect(within(confirmDialog).getByRole('button', { name: 'Kiểm tra lại' })).toBeTruthy();
    await waitFor(() => {
      expect(within(confirmDialog).getByRole('button', { name: 'Xác nhận kích hoạt' }).textContent).toBe(
        'Xác nhận kích hoạt',
      );
    });
    const confirmSubmit = within(confirmDialog).getByRole('button', { name: 'Xác nhận kích hoạt' }) as HTMLButtonElement;
    expect(confirmSubmit.disabled).toBe(true);
    fireEvent.click(confirmSubmit);
    expect(api.post).toHaveBeenCalledTimes(1);

    // Changing selection while dialog is locked keeps dialog bound and locked to AVER-AB12CD.
    fireEvent.click(screen.getByRole('button', { name: 'AVER-EF34GH' }));
    expect(within(confirmDialog).getByRole('heading', { name: 'Xác nhận đơn AVER-AB12CD' })).toBeTruthy();
    expect(confirmSubmit.disabled).toBe(true);
    fireEvent.click(within(confirmDialog).getAllByRole('button', { name: 'Đóng' })[0]);
    expect(await screen.findByRole('heading', { name: 'AVER-EF34GH' })).toBeTruthy();

    // Network failure on a fresh dialog for AVER-EF34GH also locks resubmit cleanly.
    fireEvent.click(await screen.findByRole('button', { name: 'Hỏi thêm' }));
    const infoDialog = screen.getByRole('dialog');
    fireEvent.change(within(infoDialog).getByLabelText(/Loại vấn đề/i), {
      target: { value: 'not_found' },
    });
    fireEvent.change(within(infoDialog).getByLabelText(/Lời nhắn gửi học viên/i), {
      target: { value: 'Chưa thấy giao dịch trên sao kê.' },
    });
    fireEvent.click(within(infoDialog).getByRole('button', { name: 'Gửi yêu cầu bổ sung' }));
    expect(await within(infoDialog).findByRole('alert')).toBeTruthy();
    await waitFor(() => {
      expect(within(infoDialog).getByRole('button', { name: 'Gửi yêu cầu bổ sung' }).textContent).toBe(
        'Gửi yêu cầu bổ sung',
      );
    });
    expect(
      (within(infoDialog).getByRole('button', { name: 'Gửi yêu cầu bổ sung' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(api.post).toHaveBeenCalledTimes(2);
  });

  it('preserves row A success banner and focus isolation after A -> B -> A selection cycle during refresh', async () => {
    let resolveStaleOrder1Detail!: (value: AdminOrderDetail) => void;
    let holdNextOrder1Detail = false;
    const staleOrder1 = detailsById[ORDER_1_ID];
    const freshOrder1 = makeDetail(
      makeOrder({ id: ORDER_1_ID, order_code: 'AVER-AB12CD', status: 'confirmed', received_vnd: 2500000 }),
    );
    api.post.mockImplementationOnce(async () => {
      detailsById[ORDER_1_ID] = freshOrder1;
      return { status: 'confirmed' };
    });

    const baseGetWith = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation((path: string) => {
      if (path.startsWith('/admin/enrollment-orders?')) {
        return Promise.resolve({
          items: [detailsById[ORDER_1_ID], detailsById[ORDER_2_ID]],
          next_cursor: null,
        });
      }
      if (holdNextOrder1Detail && path === `/admin/enrollment-orders/${ORDER_1_ID}`) {
        holdNextOrder1Detail = false;
        return new Promise<AdminOrderDetail>((resolve) => {
          resolveStaleOrder1Detail = resolve;
        });
      }
      return baseGetWith(path);
    });

    render(<AdminEnrollments />);
    const rowABtn = await screen.findByRole('button', { name: 'AVER-AB12CD' });
    const rowBBtn = screen.getByRole('button', { name: 'AVER-EF34GH' });

    fireEvent.click(rowABtn);
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
    const dialog = screen.getByRole('dialog');
    holdNextOrder1Detail = true;
    submitConfirm(dialog);

    await waitFor(() => {
      expect(typeof resolveStaleOrder1Detail).toBe('function');
    });

    // User switches A -> B -> A while the original refresh detail GET is still pending.
    fireEvent.click(rowBBtn);
    expect(await screen.findByRole('heading', { name: 'AVER-EF34GH' })).toBeTruthy();
    rowABtn.focus();
    fireEvent.click(rowABtn);
    expect(await screen.findByText(/không còn thao tác thay đổi/i)).toBeTruthy();
    expect(document.activeElement).toBe(rowABtn);

    // Resolving the superseded detail GET preserves A's success banner, fresh detail, and rowABtn focus.
    resolveStaleOrder1Detail(staleOrder1);
    expect(await screen.findByText('Đã xác nhận đơn AVER-AB12CD.')).toBeTruthy();
    expect(screen.getByText(/không còn thao tác thay đổi/i)).toBeTruthy();
    expect(document.activeElement).toBe(rowABtn);
  });

  it('does not steal focus after A -> B -> A when post-action loadDetail(A) finishes before deferred loadOrders()', async () => {
    let resolveDeferredList!: (value: { items: AdminOrderDetail[]; next_cursor: string | null }) => void;
    let holdNextList = false;
    const freshOrder1 = makeDetail(
      makeOrder({ id: ORDER_1_ID, order_code: 'AVER-AB12CD', status: 'confirmed', received_vnd: 2500000 }),
    );
    api.post.mockImplementationOnce(async () => {
      detailsById[ORDER_1_ID] = freshOrder1;
      return { status: 'confirmed' };
    });

    const baseGetWith = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation((path: string) => {
      if (path.startsWith('/admin/enrollment-orders?')) {
        if (holdNextList) {
          holdNextList = false;
          return new Promise((resolve) => {
            resolveDeferredList = resolve;
          });
        }
        return Promise.resolve({
          items: [detailsById[ORDER_1_ID], detailsById[ORDER_2_ID]],
          next_cursor: null,
        });
      }
      return baseGetWith(path);
    });

    render(<AdminEnrollments />);
    const rowABtn = await screen.findByRole('button', { name: 'AVER-AB12CD' });
    const rowBBtn = screen.getByRole('button', { name: 'AVER-EF34GH' });

    fireEvent.click(rowABtn);
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
    const dialog = screen.getByRole('dialog');
    holdNextList = true;
    submitConfirm(dialog);

    // Post-action loadDetail(A) resolves immediately ('ok') while loadOrders() is still pending.
    expect(await screen.findByText(/không còn thao tác thay đổi/i)).toBeTruthy();
    await waitFor(() => {
      expect(typeof resolveDeferredList).toBe('function');
    });

    // User cycles A -> B -> A while deferred list refresh is still in flight.
    fireEvent.click(rowBBtn);
    expect(await screen.findByRole('heading', { name: 'AVER-EF34GH' })).toBeTruthy();
    rowABtn.focus();
    fireEvent.click(rowABtn);
    expect(await screen.findByText(/không còn thao tác thay đổi/i)).toBeTruthy();
    expect(document.activeElement).toBe(rowABtn);

    // Resolving loadOrders() shows A's success banner without stealing focus from rowABtn.
    resolveDeferredList({
      items: [detailsById[ORDER_1_ID], detailsById[ORDER_2_ID]],
      next_cursor: null,
    });
    expect(await screen.findByText('Đã xác nhận đơn AVER-AB12CD.')).toBeTruthy();
    expect(document.activeElement).toBe(rowABtn);
  });

  it('verifies targetOrder.id (not switched row) on ambiguous 503/hang, surfaces confirmation without failure or second POST, and supports read-only Kiểm tra lại', async () => {
    let rejectPendingPost!: (err: unknown) => void;
    api.post.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectPendingPost = reject;
        }),
    );

    let order1GetCount = 0;
    let failOrder2GetOnce = false;
    const baseGetWith = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation((path: string) => {
      if (path.startsWith('/admin/enrollment-orders?')) {
        return Promise.resolve({
          items: [detailsById[ORDER_1_ID], detailsById[ORDER_2_ID]],
          next_cursor: null,
        });
      }
      if (path === `/admin/enrollment-orders/${ORDER_1_ID}`) {
        order1GetCount += 1;
      }
      if (failOrder2GetOnce && path === `/admin/enrollment-orders/${ORDER_2_ID}`) {
        failOrder2GetOnce = false;
        return Promise.reject({ status: 503, detail: 'Upstream read timeout' });
      }
      return baseGetWith(path);
    });

    render(<AdminEnrollments />);
    const rowABtn = await screen.findByRole('button', { name: 'AVER-AB12CD' });
    const rowBBtn = screen.getByRole('button', { name: 'AVER-EF34GH' });

    fireEvent.click(rowABtn);
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
    const confirmDialog = screen.getByRole('dialog');
    submitConfirm(confirmDialog);

    await waitFor(() => {
      expect(typeof rejectPendingPost).toBe('function');
    });

    // Admin switches selection to row B while POST for row A is hanging, then POST completes on server before returning 503.
    fireEvent.click(rowBBtn);
    expect(await screen.findByRole('heading', { name: 'AVER-EF34GH' })).toBeTruthy();

    detailsById[ORDER_1_ID] = makeDetail(
      makeOrder({
        id: ORDER_1_ID,
        order_code: 'AVER-AB12CD',
        status: 'confirmed',
        received_vnd: 2500000,
        confirmed_at: '2026-12-15T06:00:00Z',
      }),
      {
        events: [
          ...detailsById[ORDER_1_ID].events,
          {
            at: '2026-12-15T06:00:00Z',
            action: 'confirm',
            from_status: 'transfer_reported',
            to_status: 'confirmed',
            actor_kind: 'admin',
            actor_id: 'admin-1',
            note: null,
          },
        ],
      },
    );
    const getsBeforeReject = order1GetCount;
    rejectPendingPost({ status: 503, detail: 'Gateway Timeout' });

    // Verifies exact targetOrder.id (ORDER_1_ID), surfaces confirmed banner, keeps row B selected, and sends 0 extra POSTs.
    expect(await screen.findByText('Đã xác nhận đơn AVER-AB12CD.')).toBeTruthy();
    expect(order1GetCount).toBe(getsBeforeReject + 1);
    expect(screen.getByRole('heading', { name: 'AVER-EF34GH' })).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText(/Chưa xác nhận đơn/i)).toBeNull();
    expect(api.post).toHaveBeenCalledTimes(1);

    // Second scenario: POST 503 AND initial verification GET 503 -> shows read-only "Kiểm tra lại", then confirms on retry GET without second POST.
    api.post.mockRejectedValueOnce({ status: 503, detail: 'Service Unavailable' });
    failOrder2GetOnce = true;
    fireEvent.click(await screen.findByRole('button', { name: 'Hỏi thêm' }));
    const infoDialog = screen.getByRole('dialog');
    fireEvent.change(within(infoDialog).getByLabelText(/Loại vấn đề/i), {
      target: { value: 'not_found' },
    });
    fireEvent.change(within(infoDialog).getByLabelText(/Lời nhắn gửi học viên/i), {
      target: { value: 'Chưa thấy giao dịch trên sao kê.' },
    });
    fireEvent.click(within(infoDialog).getByRole('button', { name: 'Gửi yêu cầu bổ sung' }));

    const alert = await within(infoDialog).findByRole('alert');
    await waitFor(() => {
      expect(alert.textContent).toContain('Chưa xác minh được kết quả');
      expect(within(infoDialog).getByRole('button', { name: 'Kiểm tra lại' })).toBeTruthy();
    });
    expect(alert.textContent).not.toContain('Chưa gửi yêu cầu bổ sung');
    expect(
      (within(infoDialog).getByRole('button', { name: 'Gửi yêu cầu bổ sung' }) as HTMLButtonElement).disabled,
    ).toBe(true);

    // Clicking "Kiểm tra lại" sends ONLY GET for ORDER_2_ID (0 extra POSTs) and surfaces confirmed outcome.
    detailsById[ORDER_2_ID] = makeDetail(
      makeOrder({
        id: ORDER_2_ID,
        order_code: 'AVER-EF34GH',
        status: 'needs_info',
        info_kind: 'not_found',
        admin_message: 'Chưa thấy giao dịch trên sao kê.',
      }),
      {
        events: [
          ...detailsById[ORDER_2_ID].events,
          {
            at: '2026-12-15T06:10:00Z',
            action: 'request_info',
            from_status: 'needs_info',
            to_status: 'needs_info',
            actor_kind: 'admin',
            actor_id: 'admin-1',
            note: 'not_found',
          },
        ],
      },
    );
    fireEvent.click(within(infoDialog).getByRole('button', { name: 'Kiểm tra lại' }));
    expect(await screen.findByText('Đã gửi yêu cầu bổ sung cho đơn AVER-EF34GH.')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.post).toHaveBeenCalledTimes(2);
  });

  it('displays cancel_note separately from prior info_kind/admin_message immediately and after reload', async () => {
    api.post
      .mockImplementationOnce(async () => {
        detailsById[ORDER_1_ID] = makeDetail(
          makeOrder({
            id: ORDER_1_ID,
            order_code: 'AVER-AB12CD',
            status: 'needs_info',
            info_kind: 'underpaid',
            received_vnd: 2000000,
            admin_message: 'Mới nhận được 2.000.000đ, vui lòng chuyển bù.',
          }),
        );
        return { status: 'needs_info' };
      })
      .mockImplementationOnce(async () => {
        detailsById[ORDER_1_ID] = makeDetail(
          makeOrder({
            id: ORDER_1_ID,
            order_code: 'AVER-AB12CD',
            status: 'cancelled',
            info_kind: 'underpaid',
            received_vnd: 2000000,
            admin_message: 'Mới nhận được 2.000.000đ, vui lòng chuyển bù.',
            cancel_reason: 'admin',
            cancel_note: 'Hết hạn bổ sung, huỷ theo yêu cầu.',
            cancelled_at: '2026-12-15T08:00:00Z',
          }),
        );
        return { status: 'cancelled' };
      });

    const firstMount = render(<AdminEnrollments />);
    fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Hỏi thêm' }));
    const infoDialog = screen.getByRole('dialog');
    fireEvent.change(within(infoDialog).getByLabelText(/Số tiền đã nhận/i), { target: { value: '2000000' } });
    fireEvent.change(within(infoDialog).getByLabelText(/Lời nhắn gửi học viên/i), {
      target: { value: 'Mới nhận được 2.000.000đ, vui lòng chuyển bù.' },
    });
    fireEvent.click(within(infoDialog).getByRole('button', { name: 'Gửi yêu cầu bổ sung' }));
    expect(await screen.findByText('Đã gửi yêu cầu bổ sung cho đơn AVER-AB12CD.')).toBeTruthy();

    fireEvent.click(await screen.findByRole('button', { name: 'Huỷ đơn' }));
    const cancelDialog = screen.getByRole('dialog');
    fireEvent.change(within(cancelDialog).getByLabelText(/Lý do huỷ gửi học viên/i), {
      target: { value: 'Hết hạn bổ sung, huỷ theo yêu cầu.' },
    });
    fireEvent.change(within(cancelDialog).getByLabelText(/Nhập lại mã đơn/i), { target: { value: 'AVER-AB12CD' } });
    fireEvent.click(within(cancelDialog).getByRole('button', { name: 'Xác nhận huỷ đơn' }));

    expect(await screen.findByText('Đã huỷ đơn AVER-AB12CD.')).toBeTruthy();
    expect(screen.getByText('Lý do huỷ')).toBeTruthy();
    expect(screen.getByText('Hết hạn bổ sung, huỷ theo yêu cầu.')).toBeTruthy();
    expect(screen.getByText('Chuyển thiếu tiền: Mới nhận được 2.000.000đ, vui lòng chuyển bù.')).toBeTruthy();
    expect(screen.queryByText(/Chuyển thiếu tiền:\s*Hết hạn bổ sung/)).toBeNull();

    // Simulate page reload and re-select cancelled order.
    firstMount.unmount();
    render(<AdminEnrollments />);
    fireEvent.click(filterButton('Đã huỷ'));
    fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
    expect(await screen.findByText('Lý do huỷ')).toBeTruthy();
    expect(screen.getByText('Hết hạn bổ sung, huỷ theo yêu cầu.')).toBeTruthy();
    expect(screen.getByText('Chuyển thiếu tiền: Mới nhận được 2.000.000đ, vui lòng chuyển bù.')).toBeTruthy();
    expect(screen.queryByText(/Chuyển thiếu tiền:\s*Hết hạn bổ sung/)).toBeNull();
  });

  it('persists unresolved lock per order across close, row switch, return, and reopen without allowing second POST', async () => {
    api.post.mockRejectedValueOnce({ status: 503, detail: 'Service Unavailable' });

    const baseGetWith = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation((path: string) => {
      if (path.startsWith('/admin/enrollment-orders?')) {
        return Promise.resolve({
          items: [detailsById[ORDER_1_ID], detailsById[ORDER_2_ID]],
          next_cursor: null,
        });
      }
      return baseGetWith(path);
    });

    render(<AdminEnrollments />);
    const rowABtn = await screen.findByRole('button', { name: 'AVER-AB12CD' });
    const rowBBtn = screen.getByRole('button', { name: 'AVER-EF34GH' });

    fireEvent.click(rowABtn);
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
    const dialog1 = screen.getByRole('dialog');
    submitConfirm(dialog1);

    await waitFor(() => {
      expect(within(dialog1).getByRole('button', { name: 'Kiểm tra lại' })).toBeTruthy();
    });
    expect(
      (within(dialog1).getByRole('button', { name: 'Xác nhận kích hoạt' }) as HTMLButtonElement).disabled,
    ).toBe(true);

    // Close dialog, switch to B, return to A, and reopen (even via another button like "Hỏi thêm").
    fireEvent.click(within(dialog1).getAllByRole('button', { name: 'Đóng' })[0]);
    fireEvent.click(rowBBtn);
    expect(await screen.findByRole('heading', { name: 'AVER-EF34GH' })).toBeTruthy();
    fireEvent.click(rowABtn);
    expect(await screen.findByRole('heading', { name: 'AVER-AB12CD' })).toBeTruthy();

    fireEvent.click(await screen.findByRole('button', { name: 'Hỏi thêm' }));
    const reopenedDialog = screen.getByRole('dialog');
    expect(within(reopenedDialog).getByRole('heading', { name: 'Xác nhận đơn AVER-AB12CD' })).toBeTruthy();
    expect(within(reopenedDialog).getByRole('button', { name: 'Kiểm tra lại' })).toBeTruthy();
    const lockedSubmit = within(reopenedDialog).getByRole('button', { name: 'Xác nhận kích hoạt' }) as HTMLButtonElement;
    expect(lockedSubmit.disabled).toBe(true);
    fireEvent.click(lockedSubmit);
    expect(api.post).toHaveBeenCalledTimes(1);

    // Concurrent learner cancel does not resolve admin's pending confirm.
    detailsById[ORDER_1_ID] = makeDetail(
      makeOrder({
        id: ORDER_1_ID,
        order_code: 'AVER-AB12CD',
        status: 'cancelled',
        cancel_reason: 'learner',
      }),
      {
        events: [
          ...detailsById[ORDER_1_ID].events,
          {
            at: '2026-12-15T06:05:00Z',
            action: 'cancel',
            from_status: 'transfer_reported',
            to_status: 'cancelled',
            actor_kind: 'learner',
            actor_id: 'user-1',
            note: null,
          },
        ],
      },
    );
    fireEvent.click(within(reopenedDialog).getByRole('button', { name: 'Kiểm tra lại' }));
    await waitFor(() => {
      expect(within(reopenedDialog).getByRole('alert').textContent).toContain('Chưa xác minh được kết quả');
    });
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(api.post).toHaveBeenCalledTimes(1);

    // Once matching admin confirm appears, Kiểm tra lại unlocks & closes cleanly.
    detailsById[ORDER_1_ID] = makeDetail(
      makeOrder({
        id: ORDER_1_ID,
        order_code: 'AVER-AB12CD',
        status: 'confirmed',
        received_vnd: 2500000,
      }),
      {
        events: [
          ...detailsById[ORDER_1_ID].events,
          {
            at: '2026-12-15T06:06:00Z',
            action: 'confirm',
            from_status: 'transfer_reported',
            to_status: 'confirmed',
            actor_kind: 'admin',
            actor_id: 'admin-1',
            note: null,
          },
        ],
      },
    );
    fireEvent.click(within(reopenedDialog).getByRole('button', { name: 'Kiểm tra lại' }));
    expect(await screen.findByText('Đã xác nhận đơn AVER-AB12CD.')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('guards verify GET against stale A -> B -> A detail overwrite, mismatched fresh.id, list failure masking, and unmount abort', async () => {
    // 1) Mismatched fresh.id + A -> B -> A stale verify GET isolation.
    let resolveDeferredVerify!: (value: AdminOrderDetail) => void;
    let holdNextOrder1Verify = false;
    let failOrdersRefreshOnce = false;
    const capturedSignals: AbortSignal[] = [];

    const baseGetWith = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation((path: string, _params?: unknown, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal) capturedSignals.push(opts.signal);
      if (path.startsWith('/admin/enrollment-orders?')) {
        if (failOrdersRefreshOnce) {
          failOrdersRefreshOnce = false;
          return Promise.reject({ status: 503, detail: 'List refresh unavailable' });
        }
        return Promise.resolve({
          items: [detailsById[ORDER_1_ID], detailsById[ORDER_2_ID]],
          next_cursor: null,
        });
      }
      if (path === `/admin/enrollment-orders/${ORDER_1_ID}` && holdNextOrder1Verify) {
        holdNextOrder1Verify = false;
        return new Promise<AdminOrderDetail>((resolve) => {
          resolveDeferredVerify = resolve;
        });
      }
      return baseGetWith(path);
    });

    api.post.mockRejectedValueOnce({ status: 503, detail: 'Service Unavailable' });
    const view1 = render(<AdminEnrollments />);
    const rowABtn = await screen.findByRole('button', { name: 'AVER-AB12CD' });
    const rowBBtn = screen.getByRole('button', { name: 'AVER-EF34GH' });

    const origOrder1 = detailsById[ORDER_1_ID];
    fireEvent.click(rowABtn);
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
    const dialog = screen.getByRole('dialog');
    // Return mismatched ID (even with confirmed + confirm event) on the verify GET triggered by POST 503.
    detailsById[ORDER_1_ID] = {
      ...origOrder1,
      id: ORDER_2_ID,
      status: 'confirmed',
      received_vnd: 2500000,
      events: [
        ...origOrder1.events,
        {
          at: '2026-12-15T06:00:00Z',
          action: 'confirm',
          from_status: 'transfer_reported',
          to_status: 'confirmed',
          actor_kind: 'admin',
          actor_id: 'admin-1',
          note: null,
        },
      ],
    };
    submitConfirm(dialog);
    await waitFor(() => {
      expect(within(dialog).getByRole('alert').textContent).toContain('không khớp đơn AVER-AB12CD');
    });
    expect(screen.getByRole('dialog')).toBeTruthy();

    // Restore valid ORDER_1_ID detail and test A -> B -> A during pending verify GET.
    detailsById[ORDER_1_ID] = origOrder1;
    holdNextOrder1Verify = true;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Kiểm tra lại' }));
    await waitFor(() => {
      expect(typeof resolveDeferredVerify).toBe('function');
    });

    const newerOrder1 = makeDetail(
      makeOrder({
        id: ORDER_1_ID,
        order_code: 'AVER-AB12CD',
        status: 'transfer_reported',
        learner_note: 'Ghi chú mới từ loadDetail',
      }),
    );
    fireEvent.click(rowBBtn);
    expect(await screen.findByRole('heading', { name: 'AVER-EF34GH' })).toBeTruthy();
    detailsById[ORDER_1_ID] = newerOrder1;
    fireEvent.click(rowABtn);
    expect(await screen.findByText('Ghi chú mới từ loadDetail')).toBeTruthy();

    // Resolving the stale verify GET with older snapshot does NOT clobber newer loadDetail(A) state.
    resolveDeferredVerify(origOrder1);
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Kiểm tra lại' }).textContent).toBe('Kiểm tra lại');
    });
    expect(screen.getByText('Ghi chú mới từ loadDetail')).toBeTruthy();

    // 2) Low: confirmed verify GET + failing loadOrders keeps error banner & "Thử lại" visible (not masked by success).
    detailsById[ORDER_1_ID] = makeDetail(
      makeOrder({
        id: ORDER_1_ID,
        order_code: 'AVER-AB12CD',
        status: 'confirmed',
        received_vnd: 2500000,
      }),
      {
        events: [
          ...origOrder1.events,
          {
            at: '2026-12-15T06:00:00Z',
            action: 'confirm',
            from_status: 'transfer_reported',
            to_status: 'confirmed',
            actor_kind: 'admin',
            actor_id: 'admin-1',
            note: null,
          },
        ],
      },
    );
    failOrdersRefreshOnce = true;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Kiểm tra lại' }));
    expect(await screen.findByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect(screen.queryByText('Đã xác nhận đơn AVER-AB12CD.')).toBeNull();

    // 3) Unmount during verify GET aborts its AbortSignal cleanly.
    view1.unmount();
    cleanup();
    detailsById[ORDER_1_ID] = origOrder1;
    const signalsBefore = capturedSignals.length;
    api.post.mockRejectedValueOnce({ status: 503, detail: 'Service Unavailable' });
    const view2 = render(<AdminEnrollments />);
    fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
    const dialog2 = screen.getByRole('dialog');
    holdNextOrder1Verify = true;
    submitConfirm(dialog2);
    await waitFor(() => {
      expect(typeof resolveDeferredVerify).toBe('function');
    });
    const verifySignal = capturedSignals.slice(signalsBefore).at(-1);
    expect(verifySignal?.aborted).toBe(false);
    view2.unmount();
    expect(verifySignal?.aborted).toBe(true);
    resolveDeferredVerify(origOrder1);
  });

  it('reconciles unresolved lock on loadDetail confirmation and clears detailLoading when verify claims detailSeqRef ahead of in-flight loadDetail', async () => {
    let failOrder1GetOnce = false;
    let resolveInFlightLoadDetail!: (value: AdminOrderDetail) => void;
    let holdNextOrder1LoadDetail = false;
    let order1GetCalls = 0;

    const baseGetWith = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation((path: string, _params?: unknown, opts?: { signal?: AbortSignal }) => {
      if (path.startsWith('/admin/enrollment-orders?')) {
        return Promise.resolve({
          items: [detailsById[ORDER_1_ID], detailsById[ORDER_2_ID]],
          next_cursor: null,
        });
      }
      if (path === `/admin/enrollment-orders/${ORDER_1_ID}`) {
        order1GetCalls += 1;
        if (failOrder1GetOnce) {
          failOrder1GetOnce = false;
          return Promise.reject({ status: 503, detail: 'Temporary read outage' });
        }
        if (holdNextOrder1LoadDetail) {
          holdNextOrder1LoadDetail = false;
          return new Promise<AdminOrderDetail>((resolve) => {
            resolveInFlightLoadDetail = resolve;
          });
        }
      }
      return baseGetWith(path, undefined, opts);
    });

    const origOrder1 = detailsById[ORDER_1_ID];
    render(<AdminEnrollments />);
    const rowABtn = await screen.findByRole('button', { name: 'AVER-AB12CD' });
    const rowBBtn = screen.getByRole('button', { name: 'AVER-EF34GH' });

    // 1) request_info hits 503 (+ initial verify GET 503); user closes and switches to B.
    api.post.mockRejectedValueOnce({ status: 503, detail: 'Service Unavailable' });
    fireEvent.click(rowABtn);
    fireEvent.click(await screen.findByRole('button', { name: 'Hỏi thêm' }));
    const infoDialog = screen.getByRole('dialog');
    fireEvent.change(within(infoDialog).getByLabelText(/Loại vấn đề/i), { target: { value: 'not_found' } });
    fireEvent.change(within(infoDialog).getByLabelText(/Lời nhắn gửi học viên/i), {
      target: { value: 'Chưa thấy giao dịch trên sao kê.' },
    });
    failOrder1GetOnce = true;
    fireEvent.click(within(infoDialog).getByRole('button', { name: 'Gửi yêu cầu bổ sung' }));
    await waitFor(() => {
      expect(within(infoDialog).getByRole('button', { name: 'Kiểm tra lại' })).toBeTruthy();
    });
    fireEvent.click(within(infoDialog).getAllByRole('button', { name: 'Đóng' })[0]);
    fireEvent.click(rowBBtn);
    expect(await screen.findByRole('heading', { name: 'AVER-EF34GH' })).toBeTruthy();

    // Server committed the request_info; returning to A lets loadDetail reconcile and clear the lock so Huỷ đơn opens cleanly.
    const committedOrder1 = makeDetail(
      makeOrder({
        id: ORDER_1_ID,
        order_code: 'AVER-AB12CD',
        status: 'needs_info',
        info_kind: 'not_found',
        admin_message: 'Chưa thấy giao dịch trên sao kê.',
      }),
      {
        events: [
          ...origOrder1.events,
          {
            at: '2026-12-15T06:10:00Z',
            action: 'request_info',
            from_status: 'transfer_reported',
            to_status: 'needs_info',
            actor_kind: 'admin',
            actor_id: 'admin-1',
            note: 'not_found',
          },
        ],
      },
    );
    detailsById[ORDER_1_ID] = committedOrder1;
    fireEvent.click(rowABtn);
    expect(await screen.findByText('Chưa thấy giao dịch: Chưa thấy giao dịch trên sao kê.')).toBeTruthy();

    fireEvent.click(await screen.findByRole('button', { name: 'Huỷ đơn' }));
    const cancelDialog = screen.getByRole('dialog');
    expect(within(cancelDialog).getByRole('heading', { name: 'Huỷ đơn AVER-AB12CD' })).toBeTruthy();
    expect(within(cancelDialog).queryByRole('button', { name: 'Kiểm tra lại' })).toBeNull();
    fireEvent.click(within(cancelDialog).getAllByRole('button', { name: 'Đóng' })[0]);

    // 2) Verify completing ahead of an in-flight loadDetail clears detailLoading instead of leaving spinner stuck.
    api.post.mockRejectedValueOnce({ status: 503, detail: 'Service Unavailable' });
    failOrder1GetOnce = true;
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
    const confirmDialog = screen.getByRole('dialog');
    submitConfirm(confirmDialog);
    await waitFor(() => {
      expect(within(confirmDialog).getByRole('button', { name: 'Kiểm tra lại' })).toBeTruthy();
    });

    // Switch A -> B -> A with A's loadDetail held in-flight (detailLoading === true), then click Kiểm tra lại while still loading.
    fireEvent.click(rowBBtn);
    expect(await screen.findByRole('heading', { name: 'AVER-EF34GH' })).toBeTruthy();
    holdNextOrder1LoadDetail = true;
    fireEvent.click(rowABtn);
    expect(await screen.findByText('Đang tải chi tiết đơn…')).toBeTruthy();
    await waitFor(() => {
      expect(typeof resolveInFlightLoadDetail).toBe('function');
    });

    // Verify GET runs next and returns settled detail, clearing detailLoading despite in-flight loadDetail returning superseded.
    const callsBeforeVerify = order1GetCalls;
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Kiểm tra lại' }));
    await waitFor(() => {
      expect(order1GetCalls).toBe(callsBeforeVerify + 1);
      expect(screen.queryByText('Đang tải chi tiết đơn…')).toBeNull();
    });
    expect(screen.getByRole('heading', { name: 'AVER-AB12CD' })).toBeTruthy();

    // Older loadDetail resolves as superseded and spinner stays off.
    resolveInFlightLoadDetail(origOrder1);
    await waitFor(() => {
      expect(screen.queryByText('Đang tải chi tiết đơn…')).toBeNull();
    });
  });

  it('closes open locked dialog and aborts in-flight verify when loadDetail confirms the pending action, and rejects mismatched loadDetail payloads without clearing lock', async () => {
    let failOrder1GetOnce = false;
    let holdNextOrder1Verify = false;
    let returnMismatchedOrder1Once = false;
    let resolveInFlightVerify!: (detail: AdminOrderDetail) => void;
    let capturedVerifySignal: AbortSignal | undefined;

    const baseGetWith = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation((path: string, _hdrs?: Record<string, string>, opts?: { signal?: AbortSignal }) => {
      if (path.startsWith('/admin/enrollment-orders?')) {
        return Promise.resolve({
          items: [detailsById[ORDER_1_ID], detailsById[ORDER_2_ID]],
          next_cursor: null,
        });
      }
      if (path === `/admin/enrollment-orders/${ORDER_1_ID}`) {
        if (failOrder1GetOnce) {
          failOrder1GetOnce = false;
          return Promise.reject({ status: 503, detail: 'Upstream read timeout' });
        }
        if (holdNextOrder1Verify) {
          holdNextOrder1Verify = false;
          capturedVerifySignal = opts?.signal;
          return new Promise<AdminOrderDetail>((resolve) => {
            resolveInFlightVerify = resolve;
          });
        }
        if (returnMismatchedOrder1Once) {
          returnMismatchedOrder1Once = false;
          return Promise.resolve(detailsById[ORDER_2_ID]);
        }
      }
      return baseGetWith(path);
    });

    const origOrder1 = detailsById[ORDER_1_ID];
    render(<AdminEnrollments />);
    const rowABtn = await screen.findByRole('button', { name: 'AVER-AB12CD' });
    const rowBBtn = screen.getByRole('button', { name: 'AVER-EF34GH' });

    // 1) Trigger ambiguous 503 on request_info for order A so dialog stays open and locked.
    api.post.mockRejectedValueOnce({ status: 503, detail: 'Service Unavailable' });
    fireEvent.click(rowABtn);
    fireEvent.click(await screen.findByRole('button', { name: 'Hỏi thêm' }));
    const infoDialog = screen.getByRole('dialog');
    fireEvent.change(within(infoDialog).getByLabelText(/Loại vấn đề/i), { target: { value: 'not_found' } });
    fireEvent.change(within(infoDialog).getByLabelText(/Lời nhắn gửi học viên/i), {
      target: { value: 'Chưa thấy giao dịch trên sao kê.' },
    });
    failOrder1GetOnce = true;
    fireEvent.click(within(infoDialog).getByRole('button', { name: 'Gửi yêu cầu bổ sung' }));
    await waitFor(() => {
      expect(within(infoDialog).getByRole('button', { name: 'Kiểm tra lại' })).toBeTruthy();
    });

    // 2) Mismatched loadDetail payload (returns ORDER_2_ID while ORDER_1_ID is selected) routes to error, does NOT install order B detail, and preserves the lock.
    returnMismatchedOrder1Once = true;
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    expect(await screen.findByText(/phản hồi máy chủ không khớp đơn đang chọn/i)).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'AVER-EF34GH' })).toBeNull();
    // Dialog remains open and locked because mismatched payload did NOT clear the lock.
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Kiểm tra lại' })).toBeTruthy();

    // 3) Start in-flight verify ("Kiểm tra lại"), then trigger workspace refresh whose loadDetail confirms the pending request_info.
    holdNextOrder1Verify = true;
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Kiểm tra lại' }));
    await waitFor(() => {
      expect(typeof resolveInFlightVerify).toBe('function');
    });
    expect(capturedVerifySignal?.aborted).toBe(false);

    const committedOrder1 = makeDetail(
      makeOrder({
        id: ORDER_1_ID,
        order_code: 'AVER-AB12CD',
        status: 'needs_info',
        info_kind: 'not_found',
        admin_message: 'Chưa thấy giao dịch trên sao kê.',
      }),
      {
        events: [
          ...origOrder1.events,
          {
            at: '2026-12-15T06:10:00Z',
            action: 'request_info',
            from_status: 'transfer_reported',
            to_status: 'needs_info',
            actor_kind: 'admin',
            actor_id: 'admin-1',
            note: 'not_found',
          },
        ],
      },
    );
    detailsById[ORDER_1_ID] = committedOrder1;

    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));

    // loadDetail confirms pending submission -> closes the open dialog immediately, aborts in-flight verify, and renders confirmed detail.
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(capturedVerifySignal?.aborted).toBe(true);
    expect(await screen.findByText('Chưa thấy giao dịch: Chưa thấy giao dịch trên sao kê.')).toBeTruthy();

    // Late resolution of the aborted verify with stale unconfirmed payload is ignored (does NOT re-open dialog or overwrite detail).
    resolveInFlightVerify(origOrder1);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(screen.getByText('Chưa thấy giao dịch: Chưa thấy giao dịch trên sao kê.')).toBeTruthy();

    // Subsequent action (Huỷ đơn) opens cleanly unlocked (proving lock + dialog state were cleared).
    fireEvent.click(screen.getByRole('button', { name: 'Huỷ đơn' }));
    const cancelDialog = screen.getByRole('dialog');
    expect(within(cancelDialog).getByRole('heading', { name: 'Huỷ đơn AVER-AB12CD' })).toBeTruthy();
    expect(within(cancelDialog).queryByRole('button', { name: 'Kiểm tra lại' })).toBeNull();
    expect(rowBBtn).toBeTruthy();
  });

  it('refreshes counts and list with confirmed success banner when loadDetail or refreshWorkspace confirms a pending action, and preserves refresh errors', async () => {
    let countsCalls = 0;
    let listCalls = 0;
    let failOrder1GetOnce = false;
    let failNextListOnce = false;

    const baseGetWith = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation((path: string) => {
      if (path === '/admin/enrollment-orders/counts') {
        countsCalls += 1;
        return Promise.resolve({
          transfer_reported: detailsById[ORDER_1_ID].status === 'transfer_reported' ? 1 : 0,
          needs_info:
            (detailsById[ORDER_1_ID].status === 'needs_info' ? 1 : 0) +
            (detailsById[ORDER_2_ID].status === 'needs_info' ? 1 : 0),
          confirmed: detailsById[ORDER_1_ID].status === 'confirmed' ? 1 : 0,
        });
      }
      if (path.startsWith('/admin/enrollment-orders?')) {
        listCalls += 1;
        if (failNextListOnce) {
          failNextListOnce = false;
          return Promise.reject({ status: 503, detail: 'List refresh failed' });
        }
        return Promise.resolve({
          items: [detailsById[ORDER_1_ID], detailsById[ORDER_2_ID]],
          next_cursor: null,
        });
      }
      if (path === `/admin/enrollment-orders/${ORDER_1_ID}` && failOrder1GetOnce) {
        failOrder1GetOnce = false;
        return Promise.reject({ status: 503, detail: 'Upstream read timeout' });
      }
      return baseGetWith(path);
    });

    const origOrder1 = detailsById[ORDER_1_ID];
    render(<AdminEnrollments />);
    const rowABtn = await screen.findByRole('button', { name: 'AVER-AB12CD' });
    const rowBBtn = screen.getByRole('button', { name: 'AVER-EF34GH' });

    // (a) Row reselection confirming pending submission refreshes counts + list and shows pending.successText.
    api.post.mockRejectedValueOnce({ status: 503, detail: 'Service Unavailable' });
    fireEvent.click(rowABtn);
    fireEvent.click(await screen.findByRole('button', { name: 'Hỏi thêm' }));
    const infoDialog = screen.getByRole('dialog');
    fireEvent.change(within(infoDialog).getByLabelText(/Loại vấn đề/i), { target: { value: 'not_found' } });
    fireEvent.change(within(infoDialog).getByLabelText(/Lời nhắn gửi học viên/i), {
      target: { value: 'Chưa thấy giao dịch trên sao kê.' },
    });
    failOrder1GetOnce = true;
    fireEvent.click(within(infoDialog).getByRole('button', { name: 'Gửi yêu cầu bổ sung' }));
    await waitFor(() => {
      expect(within(infoDialog).getByRole('button', { name: 'Kiểm tra lại' })).toBeTruthy();
    });
    fireEvent.click(within(infoDialog).getAllByRole('button', { name: 'Đóng' })[0]);
    fireEvent.click(rowBBtn);
    expect(await screen.findByRole('heading', { name: 'AVER-EF34GH' })).toBeTruthy();

    const committedInfoOrder1 = makeDetail(
      makeOrder({
        id: ORDER_1_ID,
        order_code: 'AVER-AB12CD',
        status: 'needs_info',
        info_kind: 'not_found',
        admin_message: 'Chưa thấy giao dịch trên sao kê.',
      }),
      {
        events: [
          ...origOrder1.events,
          {
            at: '2026-12-15T06:10:00Z',
            action: 'request_info',
            from_status: 'transfer_reported',
            to_status: 'needs_info',
            actor_kind: 'admin',
            actor_id: 'admin-1',
            note: 'not_found',
          },
        ],
      },
    );
    detailsById[ORDER_1_ID] = committedInfoOrder1;

    const countsBeforeReselect = countsCalls;
    const listBeforeReselect = listCalls;
    fireEvent.click(rowABtn);

    expect(await screen.findByText('Đã gửi yêu cầu bổ sung cho đơn AVER-AB12CD.')).toBeTruthy();
    await waitFor(() => {
      expect(countsCalls).toBe(countsBeforeReselect + 1);
      expect(listCalls).toBe(listBeforeReselect + 1);
    });
    // Row A status pill in the table reflects refreshed needs_info state (not stale transfer_reported).
    const rowATr = screen.getByRole('button', { name: 'AVER-AB12CD' }).closest('tr')!;
    expect(within(rowATr).getByText('Cần bổ sung')).toBeTruthy();

    // (b) Standalone loadDetail confirmation when loadOrders fails preserves refresh error banner (does NOT overwrite with success).
    api.post.mockRejectedValueOnce({ status: 503, detail: 'Service Unavailable' });
    failOrder1GetOnce = true;
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
    const confirmDialog1 = screen.getByRole('dialog');
    submitConfirm(confirmDialog1);
    await waitFor(() => {
      expect(within(confirmDialog1).getByRole('button', { name: 'Kiểm tra lại' })).toBeTruthy();
    });
    fireEvent.click(within(confirmDialog1).getAllByRole('button', { name: 'Đóng' })[0]);
    fireEvent.click(rowBBtn);
    expect(await screen.findByRole('heading', { name: 'AVER-EF34GH' })).toBeTruthy();

    detailsById[ORDER_1_ID] = makeDetail(
      makeOrder({
        id: ORDER_1_ID,
        order_code: 'AVER-AB12CD',
        status: 'confirmed',
        received_vnd: 2500000,
        confirmed_at: '2026-12-15T06:20:00Z',
      }),
      {
        events: [
          ...committedInfoOrder1.events,
          {
            at: '2026-12-15T06:20:00Z',
            action: 'confirm',
            from_status: 'needs_info',
            to_status: 'confirmed',
            actor_kind: 'admin',
            actor_id: 'admin-1',
            note: null,
          },
        ],
      },
    );
    failNextListOnce = true;
    fireEvent.click(rowABtn);
    expect(await screen.findByText(/List refresh failed/i)).toBeTruthy();
    expect(screen.queryByText('Đã xác nhận đơn AVER-AB12CD.')).toBeNull();

    // (c) refreshWorkspace ("Làm mới") confirming a pending submission on ORDER_2_ID does a single counts+list refresh and preserves pending.successText.
    fireEvent.click(rowBBtn);
    expect(await screen.findByRole('heading', { name: 'AVER-EF34GH' })).toBeTruthy();
    const origOrder2 = detailsById[ORDER_2_ID];
    api.post.mockRejectedValueOnce({ status: 503, detail: 'Service Unavailable' });
    let failOrder2GetOnce = true;
    const prevImpl = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation((path: string) => {
      if (path === `/admin/enrollment-orders/${ORDER_2_ID}` && failOrder2GetOnce) {
        failOrder2GetOnce = false;
        return Promise.reject({ status: 503, detail: 'Upstream read timeout' });
      }
      return prevImpl(path);
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
    const confirmDialog2 = screen.getByRole('dialog');
    submitConfirm(confirmDialog2);
    await waitFor(() => {
      expect(within(confirmDialog2).getByRole('button', { name: 'Kiểm tra lại' })).toBeTruthy();
    });

    detailsById[ORDER_2_ID] = makeDetail(
      makeOrder({
        id: ORDER_2_ID,
        order_code: 'AVER-EF34GH',
        status: 'confirmed',
        received_vnd: 2500000,
        confirmed_at: '2026-12-15T06:30:00Z',
      }),
      {
        events: [
          ...origOrder2.events,
          {
            at: '2026-12-15T06:30:00Z',
            action: 'confirm',
            from_status: 'needs_info',
            to_status: 'confirmed',
            actor_kind: 'admin',
            actor_id: 'admin-1',
            note: null,
          },
        ],
      },
    );

    const countsBeforeWorkspaceRefresh = countsCalls;
    const listBeforeWorkspaceRefresh = listCalls;
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));

    expect(await screen.findByText('Đã xác nhận đơn AVER-EF34GH.')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(countsCalls).toBe(countsBeforeWorkspaceRefresh + 1);
    expect(listCalls).toBe(listBeforeWorkspaceRefresh + 1);
  });

  it('preserves confirmed success banner when filter or search changes mid-refresh, and clears it on the next filter change', async () => {
    let failOrder1GetOnce = false;
    let holdNextTransferList = false;
    let resolveHeldTransferList!: (value: { items: AdminOrderDetail[]; next_cursor: string | null }) => void;
    let heldTransferListSignal: AbortSignal | undefined;

    const baseGetWith = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation((path: string, _params?: unknown, opts?: { signal?: AbortSignal }) => {
      if (path === `/admin/enrollment-orders/${ORDER_1_ID}` && failOrder1GetOnce) {
        failOrder1GetOnce = false;
        return Promise.reject({ status: 503, detail: 'Upstream read timeout' });
      }
      if (path.startsWith('/admin/enrollment-orders?') && holdNextTransferList && path.includes('status=transfer_reported')) {
        holdNextTransferList = false;
        heldTransferListSignal = opts?.signal;
        return new Promise((resolve) => {
          resolveHeldTransferList = resolve;
        });
      }
      return baseGetWith(path);
    });

    const origOrder1 = detailsById[ORDER_1_ID];
    render(<AdminEnrollments />);
    const rowABtn = await screen.findByRole('button', { name: 'AVER-AB12CD' });

    // 1) Create an unresolved ambiguous request_info on ORDER_1_ID, close dialog, and deselect via row switch.
    api.post.mockRejectedValueOnce({ status: 503, detail: 'Service Unavailable' });
    fireEvent.click(rowABtn);
    fireEvent.click(await screen.findByRole('button', { name: 'Hỏi thêm' }));
    const infoDialog = screen.getByRole('dialog');
    fireEvent.change(within(infoDialog).getByLabelText(/Loại vấn đề/i), { target: { value: 'not_found' } });
    fireEvent.change(within(infoDialog).getByLabelText(/Lời nhắn gửi học viên/i), {
      target: { value: 'Chưa thấy giao dịch trên sao kê.' },
    });
    failOrder1GetOnce = true;
    fireEvent.click(within(infoDialog).getByRole('button', { name: 'Gửi yêu cầu bổ sung' }));
    await waitFor(() => {
      expect(within(infoDialog).getByRole('button', { name: 'Kiểm tra lại' })).toBeTruthy();
    });
    fireEvent.click(within(infoDialog).getAllByRole('button', { name: 'Đóng' })[0]);

    // Switch to "Cần bổ sung" to select ORDER_2_ID, then back to "Đã báo chuyển" before server commit reflects in list.
    fireEvent.click(filterButton(/Cần bổ sung/i));
    fireEvent.click(await screen.findByRole('button', { name: 'AVER-EF34GH' }));
    expect(await screen.findByRole('heading', { name: 'AVER-EF34GH' })).toBeTruthy();
    fireEvent.click(filterButton(/Đã báo chuyển/i));
    const rowABtnAgain = await screen.findByRole('button', { name: 'AVER-AB12CD' });

    // Server commits request_info on ORDER_1_ID. Selecting row A triggers loadDetail -> confirms pending action -> starts counts+list pass.
    detailsById[ORDER_1_ID] = makeDetail(
      makeOrder({
        id: ORDER_1_ID,
        order_code: 'AVER-AB12CD',
        status: 'needs_info',
        info_kind: 'not_found',
        admin_message: 'Chưa thấy giao dịch trên sao kê.',
      }),
      {
        events: [
          ...origOrder1.events,
          {
            at: '2026-12-15T06:10:00Z',
            action: 'request_info',
            from_status: 'transfer_reported',
            to_status: 'needs_info',
            actor_kind: 'admin',
            actor_id: 'admin-1',
            note: 'not_found',
          },
        ],
      },
    );
    countsState = { ...countsState, transfer_reported: 0, needs_info: 2 };
    holdNextTransferList = true;
    fireEvent.click(rowABtnAgain);

    await waitFor(() => {
      expect(typeof resolveHeldTransferList).toBe('function');
    });
    expect(heldTransferListSignal?.aborted).toBe(false);

    // Admin switches filter tab to "Cần bổ sung" BEFORE the post-confirm transfer_reported list refresh resolves!
    fireEvent.click(filterButton(/Cần bổ sung/i));
    expect(heldTransferListSignal?.aborted).toBe(true);

    // Resolving the aborted stale list request must NOT drop or overwrite the confirmed banner; the new tab pass surfaces it!
    resolveHeldTransferList({ items: [], next_cursor: null });
    expect(await screen.findByText('Đã gửi yêu cầu bổ sung cho đơn AVER-AB12CD.')).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'AVER-AB12CD' })).toBeTruthy();

    // Once shown, a subsequent filter switch clears the consumed banner as normal.
    fireEvent.click(filterButton('Tất cả'));
    await waitFor(() => {
      expect(screen.queryByText('Đã gửi yêu cầu bổ sung cho đơn AVER-AB12CD.')).toBeNull();
    });
  });

  it('guards overlapping refreshWorkspace calls against duplicate counts/list passes and stale null-banner overwrites, and moves focus to detail heading when focused selected row leaves filtered list', async () => {
    let countsCalls = 0;
    let listCalls = 0;
    let holdOrder1DetailQueue: Array<{
      resolve: (detail: AdminOrderDetail) => void;
      signal?: AbortSignal;
    }> = [];
    let interceptOrder1Details = 0;

    const baseGetWith = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation((path: string, _params?: unknown, opts?: { signal?: AbortSignal }) => {
      if (path === '/admin/enrollment-orders/counts') {
        countsCalls += 1;
        return Promise.resolve({ ...countsState });
      }
      if (path.startsWith('/admin/enrollment-orders?')) {
        listCalls += 1;
        return baseGetWith(path);
      }
      if (path === `/admin/enrollment-orders/${ORDER_1_ID}` && interceptOrder1Details > 0) {
        interceptOrder1Details -= 1;
        return new Promise<AdminOrderDetail>((resolve) => {
          holdOrder1DetailQueue.push({ resolve, signal: opts?.signal });
        });
      }
      return baseGetWith(path);
    });

    render(<AdminEnrollments />);
    const rowABtn = await screen.findByRole('button', { name: 'AVER-AB12CD' });
    fireEvent.click(rowABtn);
    expect(await screen.findByRole('heading', { name: 'AVER-AB12CD' })).toBeTruthy();

    // (a) Slow manual "Làm mới" (#1) overlapped by search resubmit (#2):
    // #1's stale detail completion must NOT fire a second counts/list pass.
    interceptOrder1Details = 1;
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await waitFor(() => {
      expect(holdOrder1DetailQueue).toHaveLength(1);
    });
    const staleRefreshDetail = holdOrder1DetailQueue[0];
    expect(staleRefreshDetail.signal?.aborted).toBe(false);

    api.post.mockImplementationOnce(async () => {
      countsState = { ...countsState, transfer_reported: 0, confirmed: 1 };
      detailsById[ORDER_1_ID] = makeDetail(
        makeOrder({
          id: ORDER_1_ID,
          order_code: 'AVER-AB12CD',
          status: 'confirmed',
          received_vnd: 2500000,
          confirmed_at: '2026-12-15T06:00:00Z',
        }),
      );
      return { status: 'confirmed' };
    });

    // Resolving the aborted #1 loadDetail AFTER #2 has already completed triggers 0 extra counts/list passes:
    const countsBeforeOverlap1 = countsCalls;
    const listBeforeOverlap1 = listCalls;
    fireEvent.submit(screen.getByLabelText(/Tìm theo email chính xác hoặc mã đơn/i).closest('form')!);
    expect(staleRefreshDetail.signal?.aborted).toBe(true);

    // Unblock the aborted #1 loadDetail AFTER #2 has already completed:
    await waitFor(() => {
      expect(countsCalls).toBe(countsBeforeOverlap1 + 1);
      expect(listCalls).toBe(listBeforeOverlap1 + 1);
    });
    staleRefreshDetail.resolve(detailsById[ORDER_1_ID]);
    await Promise.resolve();
    expect(countsCalls).toBe(countsBeforeOverlap1 + 1);
    expect(listCalls).toBe(listBeforeOverlap1 + 1);

    // (b) Post-confirm refreshWorkspace (#1, successText="Đã xác nhận đơn AVER-AB12CD.") overlapped by manual "Làm mới" (#2) while #1's loadDetail is in flight:
    // Only 1 counts+list pass runs, #2 displays the queued success banner, AND when row A had focus and leaves the filtered list, focus moves to detailHeadingRef instead of body.
    holdOrder1DetailQueue = [];
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
    const confirmDialog = screen.getByRole('dialog');
    interceptOrder1Details = 1;
    submitConfirm(confirmDialog);

    await waitFor(() => {
      expect(holdOrder1DetailQueue).toHaveLength(1);
    });
    const postActionDetail = holdOrder1DetailQueue[0];
    const countsBeforeOverlap2 = countsCalls;
    const listBeforeOverlap2 = listCalls;

    // Focus the selected row A button before "Làm mới" refreshes the transfer_reported list and removes confirmed row A!
    const currentRowABtn = screen.getByRole('button', { name: 'AVER-AB12CD' });
    currentRowABtn.focus();
    expect(document.activeElement).toBe(currentRowABtn);

    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    expect(postActionDetail.signal?.aborted).toBe(true);

    expect(await screen.findByText('Đã xác nhận đơn AVER-AB12CD.')).toBeTruthy();
    expect(countsCalls).toBe(countsBeforeOverlap2 + 1);
    expect(listCalls).toBe(listBeforeOverlap2 + 1);

    // Row A was removed from the "Đã báo chuyển" table while remaining selected -> keyboard focus moved to "Chi tiết đơn" heading instead of body!
    expect(screen.queryByRole('button', { name: 'AVER-AB12CD' })).toBeNull();
    // The move runs in an effect after the rows are drawn, so on a busy machine it can land just after the banner.
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Chi tiết đơn' }));
    });

    // Late resolution of #1's aborted loadDetail triggers 0 extra counts/list passes and does NOT clear the success banner.
    postActionDetail.resolve(detailsById[ORDER_1_ID]);
    await Promise.resolve();
    expect(countsCalls).toBe(countsBeforeOverlap2 + 1);
    expect(listCalls).toBe(listBeforeOverlap2 + 1);
    expect(screen.getByText('Đã xác nhận đơn AVER-AB12CD.')).toBeTruthy();
  });

  it('prevents an older in-flight refreshWorkspace/loadDetail from overwriting confirmed detail or banner after verifyOrderAfterAmbiguousOutcome (M1)', async () => {
    let failVerifyGetOnce = false;
    let holdNextRefreshDetail = false;
    let resolveStaleRefreshDetail!: (detail: AdminOrderDetail) => void;
    let staleRefreshSignal: AbortSignal | undefined;

    const baseGetWith = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation((path: string, _params?: unknown, opts?: { signal?: AbortSignal }) => {
      if (path === `/admin/enrollment-orders/${ORDER_1_ID}`) {
        if (failVerifyGetOnce) {
          failVerifyGetOnce = false;
          return Promise.reject({ status: 503, detail: 'Read timeout' });
        }
        if (holdNextRefreshDetail) {
          holdNextRefreshDetail = false;
          staleRefreshSignal = opts?.signal;
          return new Promise<AdminOrderDetail>((resolve) => {
            resolveStaleRefreshDetail = resolve;
          });
        }
      }
      return baseGetWith(path);
    });

    const stalePreCommitOrder1 = detailsById[ORDER_1_ID];
    render(<AdminEnrollments />);
    fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
    expect(await screen.findByRole('heading', { name: 'AVER-AB12CD' })).toBeTruthy();

    // 1) Ambiguous 503 on confirm + initial verify read fails once so dialog stays open with "Kiểm tra lại".
    api.post.mockRejectedValueOnce({ status: 503, detail: 'Upstream timeout' });
    failVerifyGetOnce = true;
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    const dialog = screen.getByRole('dialog');
    submitConfirm(dialog);
    const retryVerifyBtn = await within(dialog).findByRole('button', { name: 'Kiểm tra lại' });

    // 2) Start an older manual "Làm mới" whose loadDetail hangs on a pre-commit snapshot (bumping detailSeqRef & refreshSeqRef).
    holdNextRefreshDetail = true;
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await waitFor(() => {
      expect(typeof resolveStaleRefreshDetail).toBe('function');
    });
    expect(staleRefreshSignal?.aborted).toBe(false);

    // 3) Server commits confirm; admin clicks "Kiểm tra lại" -> verifyOrderAfterAmbiguousOutcome confirms!
    detailsById[ORDER_1_ID] = makeDetail(
      makeOrder({
        id: ORDER_1_ID,
        order_code: 'AVER-AB12CD',
        status: 'confirmed',
        received_vnd: 2500000,
        confirmed_at: '2026-12-15T06:00:00Z',
      }),
      {
        events: [
          ...stalePreCommitOrder1.events,
          {
            at: '2026-12-15T06:00:00Z',
            action: 'confirm',
            from_status: 'transfer_reported',
            to_status: 'confirmed',
            actor_kind: 'admin',
            actor_id: 'admin-1',
            note: null,
          },
        ],
      },
    );
    countsState = { ...countsState, transfer_reported: 0, confirmed: 1 };
    fireEvent.click(retryVerifyBtn);

    expect(await screen.findByText('Đã xác nhận đơn AVER-AB12CD.')).toBeTruthy();
    expect(staleRefreshSignal?.aborted).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(/không còn thao tác thay đổi/i)).toBeTruthy();

    // 4) Late resolution of the older pre-commit loadDetail must NOT restore "Xác nhận" or wipe the success banner.
    resolveStaleRefreshDetail(stalePreCommitOrder1);
    await Promise.resolve();
    expect(screen.queryByRole('button', { name: 'Xác nhận' })).toBeNull();
    expect(screen.getByText(/không còn thao tác thay đổi/i)).toBeTruthy();
    expect(screen.getByText('Đã xác nhận đơn AVER-AB12CD.')).toBeTruthy();
  });

  it('disables Tải thêm until both loadOrders and loadCounts settle (M2) and never steals user-placed focus after async action refresh (M4)', async () => {
    let holdNextCounts = false;
    let resolveHeldCounts!: (counts: typeof countsState) => void;
    let holdPostConfirmList = false;
    let resolvePostConfirmList!: (value: { items: AdminOrderDetail[]; next_cursor: string | null }) => void;

    const baseGetWith = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation((path: string) => {
      if (path === '/admin/enrollment-orders/counts' && holdNextCounts) {
        holdNextCounts = false;
        return new Promise((resolve) => {
          resolveHeldCounts = resolve;
        });
      }
      if (path.startsWith('/admin/enrollment-orders?') && holdPostConfirmList) {
        holdPostConfirmList = false;
        return new Promise((resolve) => {
          resolvePostConfirmList = resolve;
        });
      }
      return baseGetWith(path);
    });

    render(<AdminEnrollments />);
    await screen.findByRole('button', { name: 'AVER-AB12CD' });

    // Switch to "Tất cả" (which returns next_cursor='cur-2') while holding loadCounts so loadOrders finishes first:
    holdNextCounts = true;
    fireEvent.click(filterButton(/Tất cả/i));
    const loadMoreBtn = (await screen.findByRole('button', { name: 'Tải thêm' })) as HTMLButtonElement;
    expect(loadMoreBtn.disabled).toBe(true);

    resolveHeldCounts({ ...countsState });
    await waitFor(() => {
      expect(loadMoreBtn.disabled).toBe(false);
    });

    // Now select row A, confirm, and move keyboard focus to the search input while post-action list refresh is in-flight:
    fireEvent.click(screen.getByRole('button', { name: 'AVER-AB12CD' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
    api.post.mockImplementationOnce(async () => {
      detailsById[ORDER_1_ID] = makeDetail(
        makeOrder({ id: ORDER_1_ID, order_code: 'AVER-AB12CD', status: 'confirmed', received_vnd: 2500000 }),
      );
      return { status: 'confirmed' };
    });
    holdPostConfirmList = true;
    submitConfirm(screen.getByRole('dialog'));

    await waitFor(() => {
      expect(typeof resolvePostConfirmList).toBe('function');
    });
    const searchInput = screen.getByLabelText(/Tìm theo email chính xác hoặc mã đơn/i);
    searchInput.focus();
    expect(document.activeElement).toBe(searchInput);

    resolvePostConfirmList({ items: [detailsById[ORDER_2_ID]], next_cursor: null });
    expect(await screen.findByText('Đã xác nhận đơn AVER-AB12CD.')).toBeTruthy();
    expect(document.activeElement).toBe(searchInput);
  });

  it('accumulates multiple confirmed action banners when a second action confirms during an in-flight filter-switch counts/list pass (M3)', async () => {
    let holdCounts = false;
    const heldCountsList: Array<{ resolve: (counts: typeof countsState) => void; signal?: AbortSignal }> = [];

    const baseGetWith = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation((path: string, _params?: unknown, opts?: { signal?: AbortSignal }) => {
      if (path === '/admin/enrollment-orders/counts' && holdCounts) {
        return new Promise((resolve, reject) => {
          opts?.signal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            { once: true },
          );
          heldCountsList.push({ resolve, signal: opts?.signal });
        });
      }
      return baseGetWith(path);
    });

    render(<AdminEnrollments />);
    await screen.findByRole('button', { name: 'AVER-AB12CD' });

    // 1) Confirm ORDER_1_ID while holding counts so its post-action counts/list pass is in-flight:
    fireEvent.click(screen.getByRole('button', { name: 'AVER-AB12CD' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
    api.post.mockImplementationOnce(async () => {
      detailsById[ORDER_1_ID] = makeDetail(
        makeOrder({ id: ORDER_1_ID, order_code: 'AVER-AB12CD', status: 'confirmed', received_vnd: 2500000 }),
      );
      return { status: 'confirmed' };
    });
    holdCounts = true;
    submitConfirm(screen.getByRole('dialog'));
    await waitFor(() => {
      expect(heldCountsList.length).toBe(1);
    });

    // 2) Admin switches filter tab to "Cần bổ sung" (aborting #1's counts pass so runOrderAction #1 settles, while the tab's counts pass stays pending):
    fireEvent.click(filterButton(/Cần bổ sung/i));
    const rowBBtn = await screen.findByRole('button', { name: 'AVER-EF34GH' });
    expect(heldCountsList[0].signal?.aborted).toBe(true);

    // 3) Before the tab's counts pass settles, admin selects ORDER_2_ID and confirms it too:
    holdCounts = false;
    fireEvent.click(rowBBtn);
    expect(await screen.findByRole('heading', { name: 'AVER-EF34GH' })).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
    api.post.mockImplementationOnce(async () => {
      detailsById[ORDER_2_ID] = makeDetail(
        makeOrder({ id: ORDER_2_ID, order_code: 'AVER-EF34GH', status: 'confirmed', received_vnd: 2500000 }),
      );
      return { status: 'confirmed' };
    });
    submitConfirm(screen.getByRole('dialog'));

    expect(
      await screen.findByText('Đã xác nhận đơn AVER-AB12CD. · Đã xác nhận đơn AVER-EF34GH.'),
    ).toBeTruthy();
  });

  it('mounts <aver-admin-chrome active="enrollments"> and renders /admin/enrollments active inside Lớp & Người dùng (M5)', async () => {
    await import('../../public/js/components/aver-admin-chrome');
    const chromeEl = document.createElement('aver-admin-chrome');
    chromeEl.setAttribute('active', 'enrollments');
    document.body.appendChild(chromeEl);
    try {
      const shadow = chromeEl.shadowRoot;
      expect(shadow).toBeTruthy();
      const groups = Array.from(shadow!.querySelectorAll('.nav-group'));
      const learnersGroup = groups.find(
        (group) => group.querySelector('.nav-group-title')?.textContent?.trim() === 'Lớp & Người dùng',
      );
      expect(learnersGroup).toBeTruthy();
      const hrefs = Array.from(learnersGroup!.querySelectorAll<HTMLAnchorElement>('a.nav-item')).map((a) =>
        a.getAttribute('href'),
      );
      expect(hrefs).toEqual([
        '/admin/users',
        '/admin/enrollments',
        '/admin/activation-codes',
        '/admin/classes',
        '/admin/instructors',
      ]);
      const activeLink = learnersGroup!.querySelector<HTMLAnchorElement>('a.nav-item[href="/admin/enrollments"]');
      expect(activeLink?.classList.contains('active')).toBe(true);
      expect(activeLink?.getAttribute('aria-current')).toBe('page');
    } finally {
      chromeEl.remove();
    }
  });

  it('does not abort selected order B refreshWorkspace when order A confirms via Kiểm tra lại, and preserves A banner after B finishes loading (R2-M1)', async () => {
    let failOrder1VerifyOnce = false;
    let holdOrder2RefreshDetail = false;
    let resolveOrder2RefreshDetail!: (detail: AdminOrderDetail) => void;
    let order2RefreshSignal: AbortSignal | undefined;

    const baseGetWith = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation((path: string, _params?: unknown, opts?: { signal?: AbortSignal }) => {
      if (path === `/admin/enrollment-orders/${ORDER_1_ID}` && failOrder1VerifyOnce) {
        failOrder1VerifyOnce = false;
        return Promise.reject({ status: 503, detail: 'Read timeout' });
      }
      if (path === `/admin/enrollment-orders/${ORDER_2_ID}` && holdOrder2RefreshDetail) {
        holdOrder2RefreshDetail = false;
        order2RefreshSignal = opts?.signal;
        return new Promise<AdminOrderDetail>((resolve) => {
          resolveOrder2RefreshDetail = resolve;
        });
      }
      return baseGetWith(path);
    });

    const origOrder1 = detailsById[ORDER_1_ID];
    render(<AdminEnrollments />);
    await screen.findByRole('button', { name: 'AVER-AB12CD' });
    fireEvent.click(filterButton(/Tất cả/i));
    fireEvent.click(await screen.findByRole('button', { name: 'Tải thêm' }));
    const rowBBtn = await screen.findByRole('button', { name: 'AVER-EF34GH' });

    // 1) Ambiguous 503 on ORDER_1_ID confirm + failed initial verify so locked dialog stays open with "Kiểm tra lại".
    fireEvent.click(screen.getByRole('button', { name: 'AVER-AB12CD' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
    api.post.mockRejectedValueOnce({ status: 503, detail: 'Upstream timeout' });
    failOrder1VerifyOnce = true;
    const dialog = screen.getByRole('dialog');
    submitConfirm(dialog);
    const retryVerifyBtn = await within(dialog).findByRole('button', { name: 'Kiểm tra lại' });

    // 2) Switch selection behind the dialog to ORDER_2_ID and trigger "Làm mới" on ORDER_2_ID while holding ORDER_2_ID's loadDetail.
    fireEvent.click(rowBBtn);
    expect(await screen.findByRole('heading', { name: 'AVER-EF34GH' })).toBeTruthy();
    holdOrder2RefreshDetail = true;
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await waitFor(() => {
      expect(typeof resolveOrder2RefreshDetail).toBe('function');
    });
    expect(screen.getByText('Đang tải chi tiết đơn…')).toBeTruthy();

    // 3) Server commits ORDER_1_ID confirm; admin clicks "Kiểm tra lại" on ORDER_1_ID dialog.
    detailsById[ORDER_1_ID] = makeDetail(
      makeOrder({
        id: ORDER_1_ID,
        order_code: 'AVER-AB12CD',
        status: 'confirmed',
        received_vnd: 2500000,
        confirmed_at: '2026-12-15T06:00:00Z',
      }),
      {
        events: [
          ...origOrder1.events,
          {
            at: '2026-12-15T06:00:00Z',
            action: 'confirm',
            from_status: 'transfer_reported',
            to_status: 'confirmed',
            actor_kind: 'admin',
            actor_id: 'admin-1',
            note: null,
          },
        ],
      },
    );
    fireEvent.click(retryVerifyBtn);

    expect(await screen.findByText('Đã xác nhận đơn AVER-AB12CD.')).toBeTruthy();
    // ORDER_2_ID's in-flight loadDetail was NOT aborted!
    expect(order2RefreshSignal?.aborted).toBe(false);

    // 4) Resolve ORDER_2_ID's loadDetail -> ORDER_2_ID exits loading cleanly and preserves ORDER_1_ID's confirmation banner.
    resolveOrder2RefreshDetail(detailsById[ORDER_2_ID]);
    await waitFor(() => {
      expect(screen.queryByText('Đang tải chi tiết đơn…')).toBeNull();
    });
    expect(screen.getByRole('heading', { name: 'AVER-EF34GH' })).toBeTruthy();
    expect(screen.getByText('Đã xác nhận đơn AVER-AB12CD.')).toBeTruthy();
  });

  it('prevents a slow verifyOrderAfterAmbiguousOutcome response from overwriting a newer detail snapshot requested after verify started (R2-M2)', async () => {
    let holdNextOrder1Get = false;
    let resolveSlowVerifyGet!: (detail: AdminOrderDetail) => void;

    const baseGetWith = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation((path: string) => {
      if (path === `/admin/enrollment-orders/${ORDER_1_ID}` && holdNextOrder1Get) {
        holdNextOrder1Get = false;
        return new Promise<AdminOrderDetail>((resolve) => {
          resolveSlowVerifyGet = resolve;
        });
      }
      return baseGetWith(path);
    });

    const origOrder1 = detailsById[ORDER_1_ID];
    render(<AdminEnrollments />);
    fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
    expect(await screen.findByRole('heading', { name: 'AVER-AB12CD' })).toBeTruthy();

    // 1) Submit "Hỏi thêm" -> 503 ambiguous error -> automatic verifyOrderAfterAmbiguousOutcome starts FIRST and hangs.
    fireEvent.click(screen.getByRole('button', { name: 'Hỏi thêm' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Loại vấn đề/i), { target: { value: 'not_found' } });
    fireEvent.change(within(dialog).getByLabelText(/Lời nhắn gửi học viên/i), {
      target: { value: 'Chưa thấy giao dịch trên sao kê.' },
    });
    api.post.mockRejectedValueOnce({ status: 503, detail: 'Gateway timeout' });
    holdNextOrder1Get = true;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gửi yêu cầu bổ sung' }));
    await waitFor(() => {
      expect(typeof resolveSlowVerifyGet).toBe('function');
    });

    const verifyNeedsInfoSnapshot = makeDetail(
      makeOrder({
        id: ORDER_1_ID,
        order_code: 'AVER-AB12CD',
        status: 'needs_info',
        info_kind: 'not_found',
        admin_message: 'Chưa thấy giao dịch trên sao kê.',
        learner_note: 'Em da CK qua VCB',
      }),
      {
        events: [
          ...origOrder1.events,
          {
            at: '2026-12-15T06:05:00Z',
            action: 'request_info',
            from_status: 'transfer_reported',
            to_status: 'needs_info',
            actor_kind: 'admin',
            actor_id: 'admin-1',
            note: 'not_found',
          },
        ],
      },
    );

    // 2) Before slow verify resolves, learner replies with a newer supplement and a newer "Làm mới" (born AFTER verify) loads it:
    const newerSupplementSnapshot = makeDetail(
      makeOrder({
        id: ORDER_1_ID,
        order_code: 'AVER-AB12CD',
        status: 'transfer_reported',
        learner_note: 'Em da chuyen bu 200k',
      }),
    );
    detailsById[ORDER_1_ID] = newerSupplementSnapshot;
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới', hidden: true }));
    expect(await screen.findByText('Em da chuyen bu 200k')).toBeTruthy();

    // 3) Now the older verify GET finally resolves with its stale needs_info snapshot:
    // It confirms the pending request_info lock and announces the banner, WITHOUT overwriting the newer supplement detail!
    resolveSlowVerifyGet(verifyNeedsInfoSnapshot);
    expect(await screen.findByText('Đã gửi yêu cầu bổ sung cho đơn AVER-AB12CD.')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('Em da chuyen bu 200k')).toBeTruthy();
  });

  describe('ORDER-EMAILS-VISIBLE-1 (D-280 UI)', () => {
    it('renders "Thư đã gửi" with Vietnamese template/status labels, neutral benign skip, and warning config skip', async () => {
      detailsById[ORDER_1_ID] = makeDetail(makeOrder({ id: ORDER_1_ID, order_code: 'AVER-AB12CD' }), {
        emails_lookup_failed: false,
        emails: [
          {
            template: 'order_created',
            status: 'sent',
            attempts: 1,
            last_error_code: null,
            created_at: '2026-12-15T03:00:00Z',
            sent_at: '2026-12-15T03:01:00Z',
            next_attempt_at: null,
          },
          {
            template: 'order_pay_reminder',
            status: 'skipped',
            attempts: 0,
            last_error_code: 'no_longer_applies',
            created_at: '2026-12-15T04:00:00Z',
            sent_at: null,
            next_attempt_at: null,
          },
          {
            template: 'order_confirmed',
            status: 'skipped',
            attempts: 0,
            last_error_code: 'sender_unconfigured',
            created_at: '2026-12-15T05:00:00Z',
            sent_at: null,
            next_attempt_at: null,
          },
          {
            template: 'order_needs_info',
            status: 'failed',
            attempts: 5,
            last_error_code: 'attempts_exhausted',
            created_at: '2026-12-15T06:00:00Z',
            sent_at: null,
            next_attempt_at: null,
          },
        ],
      });

      render(<AdminEnrollments />);
      fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
      const emailsHeading = await screen.findByRole('heading', { name: 'Thư đã gửi' });
      const emailsSection = emailsHeading.parentElement as HTMLElement;

      expect(within(emailsSection).getByText('Xác nhận đặt đơn')).toBeTruthy();
      expect(within(emailsSection).getByText('Đã gửi').getAttribute('data-tone')).toBe('ok');

      expect(within(emailsSection).getByText('Nhắc chuyển khoản')).toBeTruthy();
      const benignSkip = within(emailsSection).getByText('Không cần gửi (đơn đã xử lý)');
      expect(benignSkip.getAttribute('data-tone')).toBe('neutral');

      expect(within(emailsSection).getByText('Đã xác nhận')).toBeTruthy();
      const warnSkip = within(emailsSection).getByText('Bỏ qua: chưa gửi được (chưa cấu hình địa chỉ gửi)');
      expect(warnSkip.getAttribute('data-tone')).toBe('warning');

      expect(within(emailsSection).getByText('Cần bổ sung')).toBeTruthy();
      expect(within(emailsSection).getByText('Lỗi').getAttribute('data-tone')).toBe('danger');
      expect(within(emailsSection).getByText(/Thử 5 lần/)).toBeTruthy();
    });

    it('renders "⚠ không đọc được thư" instead of an empty state when emails_lookup_failed is true', async () => {
      detailsById[ORDER_1_ID] = makeDetail(makeOrder({ id: ORDER_1_ID, order_code: 'AVER-AB12CD' }), {
        emails: null,
        emails_lookup_failed: true,
      });

      render(<AdminEnrollments />);
      fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
      expect(await screen.findByRole('heading', { name: 'Thư đã gửi' })).toBeTruthy();
      expect(screen.getByRole('alert').textContent).toContain('⚠ không đọc được thư');
      expect(screen.queryByText('Chưa có thư nào được tạo cho đơn này.')).toBeNull();
    });

    it('renders sweep overdue and stuck email warnings without variable names, and warns instead of 0 on count lookup failure', async () => {
      countsState = {
        ...countsState,
        orders_overdue: 3,
        orders_overdue_lookup_failed: false,
        emails_stuck: 2,
        emails_stuck_lookup_failed: false,
      };
      render(<AdminEnrollments />);
      expect(
        await screen.findByText('Lịch quét đơn có thể đang dừng: 3 đơn quá hạn chưa huỷ · 2 thư đơn chưa gửi'),
      ).toBeTruthy();
      expect(screen.getByText('2 thư đơn chưa tới học viên')).toBeTruthy();

      cleanup();
      countsState = {
        ...countsState,
        orders_overdue: null,
        orders_overdue_lookup_failed: true,
        emails_stuck: null,
        emails_stuck_lookup_failed: true,
      };
      render(<AdminEnrollments />);
      expect(await screen.findByText('⚠ Không kiểm tra được số đơn quá hạn chưa huỷ.')).toBeTruthy();
      expect(screen.getByText('⚠ Không kiểm tra được số thư đơn đang kẹt.')).toBeTruthy();
      expect(screen.queryByText(/0 thư đơn/)).toBeNull();
      expect(screen.queryByText(/0 đơn quá hạn/)).toBeNull();
    });
  });

  describe('ORDER-DAILY-RECONCILE-1 (D-281 UI & CSV)', () => {
    it('renders "Hôm nay" summary with "chưa trừ hoàn tiền", missing received count, and today_lookup_failed warning', async () => {
      countsState = {
        ...countsState,
        today: {
          confirmed: 2,
          tuition_vnd_sum: 5000000,
          received_vnd_sum: 2500000,
          received_missing: 1,
          open: 6,
        },
        today_lookup_failed: false,
      };
      render(<AdminEnrollments />);
      expect(await screen.findByText(/2 đơn đã xác nhận/)).toBeTruthy();
      const todayBox = screen.getByRole('region', { name: 'Hôm nay' });
      expect(within(todayBox).getByText(/\(1 đơn chưa ghi số tiền nhận\)/)).toBeTruthy();
      expect(within(todayBox).getByText(/chưa trừ hoàn tiền/)).toBeTruthy();
      expect(within(todayBox).getByText('6 đơn đang chờ')).toBeTruthy();

      cleanup();
      countsState = {
        ...countsState,
        today: null,
        today_lookup_failed: true,
      };
      render(<AdminEnrollments />);
      expect(await screen.findByText('⚠ Không tải được số đối soát hôm nay.')).toBeTruthy();
      const failedBox = screen.getByRole('region', { name: 'Hôm nay' });
      expect(within(failedBox).queryByText(/0 đơn đã xác nhận/)).toBeNull();
    });

    it('filters by Vietnam confirmation date and exports multi-page sorted BOM CSV without PII and with formula-injection protection', async () => {
      const page1Order = makeDetail(
        makeOrder({
          id: 'c-late',
          order_code: 'AVER-LATE99',
          status: 'confirmed',
          product: { slug: 'p1', title: '-Speaking Intensive', short_title: null },
          tuition_vnd: 2800000,
          received_vnd: null,
          confirmed_at: '2026-12-18T10:15:30Z',
          learner_note: 'ghi chu bi mat 1',
          user: { id: 'u-p1', email: 'secret1@example.com', display_name: 'Học Viên Một' },
        }),
      );
      const page2Order = makeDetail(
        makeOrder({
          id: 'c-mid',
          order_code: '+AVER-MID888',
          status: 'confirmed',
          product: { slug: 'p2', title: '@Reading Master', short_title: null },
          tuition_vnd: 1900000,
          received_vnd: 1900000,
          confirmed_at: '2026-12-18T05:00:00Z',
          learner_note: 'ghi chu bi mat 2',
          user: { id: 'u-p2', email: 'secret2@example.com', display_name: 'Học Viên Hai' },
        }),
      );
      const page3Order = makeDetail(
        makeOrder({
          id: 'c-early',
          order_code: '=AVER-EARL77',
          status: 'confirmed',
          product: { slug: 'p3', title: 'Writing 6.5, Online', short_title: null },
          tuition_vnd: 2500000,
          received_vnd: 2450000,
          confirmed_at: '2026-12-18T01:20:05Z',
          learner_note: 'ghi chu bi mat 3',
          user: { id: 'u-p3', email: 'secret3@example.com', display_name: 'Học Viên Ba' },
        }),
      );

      api.getWith.mockImplementation((path: string) => {
        if (path === '/admin/enrollment-orders/counts') {
          return Promise.resolve({ ...countsState });
        }
        if (path.startsWith('/admin/enrollment-orders?')) {
          const qs = new URLSearchParams(path.split('?')[1] ?? '');
          if (qs.get('confirmed_from') === '2026-12-18' && qs.get('confirmed_to') === '2026-12-18') {
            const cur = qs.get('cursor');
            if (!cur) return Promise.resolve({ items: [page1Order], next_cursor: 'csv-cur-2' });
            if (cur === 'csv-cur-2') return Promise.resolve({ items: [page2Order], next_cursor: 'csv-cur-3' });
            if (cur === 'csv-cur-3') return Promise.resolve({ items: [page3Order], next_cursor: null });
          }
          return Promise.resolve({ items: [detailsById[ORDER_1_ID]], next_cursor: null });
        }
        return Promise.reject(new Error(`Unexpected GET: ${path}`));
      });

      let capturedBlob: Blob | null = null;
      let clickedDownloadName = '';
      const origCreateObjectURL = URL.createObjectURL;
      const origRevokeObjectURL = URL.revokeObjectURL;
      URL.createObjectURL = vi.fn((obj: Blob | MediaSource) => {
        capturedBlob = obj as Blob;
        return 'blob:aver-test-csv';
      });
      URL.revokeObjectURL = vi.fn();
      const clickSpy = vi
        .spyOn(HTMLAnchorElement.prototype, 'click')
        .mockImplementation(function (this: HTMLAnchorElement) {
          clickedDownloadName = this.download;
        });

      try {
        render(<AdminEnrollments />);
        await screen.findByRole('button', { name: 'AVER-AB12CD' });

        fireEvent.change(screen.getByLabelText('Ngày xác nhận (giờ VN)'), {
          target: { value: '2026-12-18' },
        });
        fireEvent.click(screen.getByRole('button', { name: 'Lọc ngày này' }));

        await waitFor(() => {
          expect(api.getWith).toHaveBeenCalledWith(
            '/admin/enrollment-orders?limit=50&confirmed_from=2026-12-18&confirmed_to=2026-12-18',
            undefined,
            expect.anything(),
          );
        });
        expect(screen.getByRole('button', { name: /Bỏ lọc ngày \(2026-12-18\)/ })).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: 'Tải CSV' }));
        await waitFor(() => {
          expect(capturedBlob).not.toBeNull();
        });
        expect(clickedDownloadName).toBe('doi-soat-don-2026-12-18.csv');
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:aver-test-csv');

        const buf = await new Promise<ArrayBuffer>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as ArrayBuffer);
          reader.onerror = () => reject(reader.error);
          reader.readAsArrayBuffer(capturedBlob!);
        });
        const bytes = new Uint8Array(buf);
        // UTF-8 BOM: EF BB BF
        expect([bytes[0], bytes[1], bytes[2]]).toEqual([0xef, 0xbb, 0xbf]);

        const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
        expect(csvText.charCodeAt(0)).toBe(0xfeff);
        // Strictly zero PII or learner note in CSV:
        for (const pii of [
          'secret1@example.com',
          'secret2@example.com',
          'secret3@example.com',
          'Học Viên Một',
          'Học Viên Hai',
          'Học Viên Ba',
          'ghi chu bi mat',
        ]) {
          expect(csvText).not.toContain(pii);
        }

        const lines = csvText.slice(1).trim().split('\r\n');
        expect(lines).toHaveLength(4);
        expect(lines[0]).toBe(
          'Mã đơn,Khoá,Học phí (VND - chưa trừ hoàn tiền),Đã nhận (VND - chưa trừ hoàn tiền),Giờ xác nhận (VN),Trạng thái,Ngày thu hồi quyền,Lý do thu hồi',
        );
        // Sorted ascending by confirmed_at across all 3 pages (01:20Z -> 08:20 VN, 05:00Z -> 12:00 VN, 10:15Z -> 17:15 VN):
        expect(lines[1]).toBe(
          '\'=AVER-EARL77,"Writing 6.5, Online",2500000,2450000,18/12/2026 08:20:05,Đã xác nhận,,',
        );
        expect(lines[2]).toBe(
          "'+AVER-MID888,'@Reading Master,1900000,1900000,18/12/2026 12:00:00,Đã xác nhận,,",
        );
        expect(lines[3]).toBe(
          "AVER-LATE99,'-Speaking Intensive,2800000,,18/12/2026 17:15:30,Đã xác nhận,,",
        );

        // Clicking another status tab clears the date filter so status/late queries never 422.
        fireEvent.click(filterButton(/Đã báo chuyển/i));
        await waitFor(() => {
          expect(screen.queryByRole('button', { name: /Bỏ lọc ngày/ })).toBeNull();
        });
      } finally {
        clickSpy.mockRestore();
        URL.createObjectURL = origCreateObjectURL;
        URL.revokeObjectURL = origRevokeObjectURL;
      }
    });
  });

  it('opens a deep-linked order: starts on Tất cả, searches its code and auto-opens the detail', async () => {
    render(<AdminEnrollments initialOrderCode="AVER-EX9999" />);

    await waitFor(() => {
      expect(api.getWith).toHaveBeenCalledWith(
        '/admin/enrollment-orders?limit=50&q=AVER-EX9999',
        undefined,
        expect.anything(),
      );
    });
    expect(
      api.getWith.mock.calls.some(([path]) => String(path).includes('status=transfer_reported')),
    ).toBe(false);
    expect(await screen.findByRole('button', { name: 'AVER-EX9999' })).toBeTruthy();
    await waitFor(() => {
      expect(api.getWith).toHaveBeenCalledWith(
        `/admin/enrollment-orders/${ORDER_3_ID}`,
        undefined,
        expect.anything(),
      );
    });
    expect((screen.getByLabelText(/Tìm theo email chính xác hoặc mã đơn/i) as HTMLInputElement).value).toBe(
      'AVER-EX9999',
    );
  });

  // D-734 / ORDER-DETAIL-NOT-IN-VIEW-1: jsdom has no layout, so the column count and the heading's place are given.
  describe('bringing the order detail into view', () => {
    let scrolled: { target: Element; block: unknown }[];
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    const heading = () => screen.getByRole('heading', { name: 'Chi tiết đơn' });
    const panel = () => screen.getByRole('region', { name: 'Chi tiết đơn đăng ký' });
    const layout = (columns: string) => {
      document.querySelector<HTMLElement>('.eo-workspace')!.style.gridTemplateColumns = columns;
    };

    beforeEach(() => {
      scrolled = [];
      Element.prototype.scrollIntoView = function scrollIntoView(this: Element, options) {
        scrolled.push({ target: this, block: (options as ScrollIntoViewOptions).block });
      };
    });
    afterEach(() => {
      vi.restoreAllMocks();
      Element.prototype.scrollIntoView = originalScrollIntoView;
    });

    async function openList(columns: string) {
      render(<AdminEnrollments />);
      const card = await screen.findByRole('button', { name: 'AVER-AB12CD' });
      layout(columns);
      return card;
    }

    it('one column: a card scrolls to the detail and focuses its heading at once; "Quay lại danh sách" returns to the card', async () => {
      const card = await openList('358px');
      fireEvent.click(card);
      expect(scrolled).toEqual([{ target: panel(), block: 'start' }]);
      expect(document.activeElement).toBe(heading());
      await screen.findByRole('heading', { name: 'AVER-AB12CD', level: 3 });
      expect(within(panel()).getByText('Đơn AVER-AB12CD')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Quay lại danh sách' }));
      expect(scrolled.at(-1)!.target).toBe(card);
      expect(document.activeElement).toBe(card);
    });

    it('two columns: a card neither scrolls nor moves focus', async () => {
      const card = await openList('600px 500px');
      card.focus();
      fireEvent.click(card);
      await screen.findByRole('heading', { name: 'AVER-AB12CD', level: 3 });
      expect(scrolled).toEqual([]);
      expect(document.activeElement).toBe(card);
    });

    it('an open action box is left alone', async () => {
      const card = await openList('358px');
      fireEvent.click(card);
      fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
      const dialog = await screen.findByRole('dialog');
      await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
      const focused = document.activeElement;
      scrolled.length = 0;
      fireEvent.click(card);
      expect(scrolled).toEqual([]);
      expect(document.activeElement).toBe(focused);
    });

    it.each([
      ['358px', /^Danh sách đơn \(/],
      ['600px 500px', /^Chi tiết đơn$/],
    ])('%s: when the focused card leaves the list after a refresh, focus goes to the right heading', async (columns, name) => {
      const card = await openList(columns);
      fireEvent.click(card);
      await screen.findByRole('heading', { name: 'AVER-AB12CD', level: 3 });
      card.focus();
      detailsById[ORDER_1_ID] = { ...detailsById[ORDER_1_ID], status: 'confirmed' };
      fireEvent.submit(screen.getByRole('button', { name: 'Tìm' }).closest('form')!);
      await waitFor(() => expect(screen.queryByRole('button', { name: 'AVER-AB12CD' })).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name })));
      if (columns === '358px') {
        // The card is gone, so the way back leads to the top of the list.
        heading().focus();
        fireEvent.click(screen.getByRole('button', { name: 'Quay lại danh sách' }));
        expect(document.activeElement).toBe(screen.getByRole('heading', { name }));
      }
    });

    describe('from a link', () => {
      const place = (top: number) =>
        vi.spyOn(HTMLHeadingElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, top, 300, 24));

      /** Opens the link with the counts held back; `counts` lets them finish. */
      async function openLink() {
        const base = api.getWith.getMockImplementation()!;
        let counts!: (ok: boolean) => void;
        api.getWith.mockImplementation((path: string) =>
          path === '/admin/enrollment-orders/counts'
            ? new Promise((resolve, reject) => {
                counts = (ok) => (ok ? resolve({ ...countsState }) : reject(new Error('down')));
              })
            : base(path),
        );
        render(<AdminEnrollments initialOrderCode="AVER-EX9999" />);
        await screen.findByRole('heading', { name: 'AVER-EX9999', level: 3 });
        return counts;
      }

      it.each([true, false])('scrolls once, after the counts are in (counts ok: %s)', async (ok) => {
        place(2500);
        const counts = await openLink();
        expect(scrolled).toEqual([]);
        counts(ok);
        await waitFor(() => expect(scrolled).toEqual([{ target: panel(), block: 'start' }]));
        fireEvent.submit(screen.getByRole('button', { name: 'Tìm' }).closest('form')!);
        await waitFor(() => expect(api.getWith.mock.calls.filter(([path]) => String(path).endsWith('/counts'))).toHaveLength(2));
        counts(true);
        await waitFor(() => expect(screen.queryByText('Đang cập nhật…')).toBeNull());
        expect(scrolled).toHaveLength(1);
      });

      it.each(['wheel', 'touchstart', 'pointerdown', 'keydown'])('does not scroll after a %s', async (event) => {
        place(2500);
        const counts = await openLink();
        window.dispatchEvent(new Event(event));
        counts(true);
        await waitFor(() => expect(filterButton(/Chờ chuyển khoản/).textContent).toMatch(/3/));
        expect(scrolled).toEqual([]);
      });

      it('a restored position ("scroll" event) does not stop it; a heading already in view does', async () => {
        place(2500);
        const counts = await openLink();
        window.dispatchEvent(new Event('scroll'));
        counts(true);
        await waitFor(() => expect(scrolled).toHaveLength(1));
        cleanup();

        scrolled.length = 0;
        place(120);
        const again = await openLink();
        again(true);
        await waitFor(() => expect(filterButton(/Chờ chuyển khoản/).textContent).toMatch(/3/));
        expect(scrolled).toEqual([]);
      });
    });
  });

  // D-699 / ORDER-SEARCH-ALL-STATUS-1: a search looks at every order, and the detail follows it.
  describe('searching for an order', () => {
    const ORDER_4_ID = '44444444-4444-4444-8444-444444444444';
    const searchBox = () => screen.getByLabelText(/Tìm theo email chính xác hoặc mã đơn/i) as HTMLInputElement;
    const listCalls = () =>
      api.getWith.mock.calls.map(([path]) => String(path)).filter((path) => path.startsWith('/admin/enrollment-orders?'));
    const isActive = (name: RegExp | string) =>
      within(screen.getByRole('group', { name: 'Bộ lọc trạng thái đơn đăng ký' }))
        .getByRole('button', { name })
        .getAttribute('aria-pressed') === 'true';

    function search(term: string) {
      fireEvent.change(searchBox(), { target: { value: term } });
      fireEvent.click(screen.getByRole('button', { name: 'Tìm' }));
    }

    /** Holds the next matching request until release() is called. */
    function holdNext(match: string) {
      const base = api.getWith.getMockImplementation()!;
      let held = false;
      let release!: () => void;
      api.getWith.mockImplementation((path: string) => {
        if (held || !path.includes(match)) return base(path);
        held = true;
        return new Promise((resolve, reject) => {
          release = () => base(path).then(resolve, reject);
        });
      });
      return () => release();
    }

    beforeEach(() => {
      detailsById[ORDER_4_ID] = makeDetail(
        makeOrder({
          id: ORDER_4_ID,
          order_code: 'AVER-WT7777',
          status: 'awaiting_transfer',
          transfer_reported_at: null,
          user: { id: 'user-4', email: 'lan@example.com', display_name: 'Lan' },
        }),
      );
    });

    it('finds an order that has not been reported as paid, and opens it', async () => {
      render(<AdminEnrollments />);
      await screen.findByRole('button', { name: 'AVER-AB12CD' });
      expect(isActive(/Đã báo chuyển/)).toBe(true);
      const before = listCalls().length;

      searchBox().focus();
      search('AVER-WT7777');

      expect(await screen.findByRole('heading', { name: 'AVER-WT7777' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'AVER-WT7777' })).toBeTruthy();
      expect(listCalls().slice(before)).toEqual(['/admin/enrollment-orders?limit=50&q=AVER-WT7777']);
      expect(isActive('Tất cả')).toBe(true);
      // Opening by itself does not move the cursor out of the search box.
      expect(document.activeElement).toBe(searchBox());
    });

    it('opens the only order of an email, and picks none when the email has several', async () => {
      render(<AdminEnrollments />);
      await screen.findByRole('button', { name: 'AVER-AB12CD' });

      search('lan@example.com');
      expect(await screen.findByRole('heading', { name: 'AVER-WT7777' })).toBeTruthy();

      search('minh@example.com');
      expect(await screen.findByRole('button', { name: 'AVER-EX9999' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'AVER-AB12CD' })).toBeTruthy();
      expect(screen.getByText('Chọn một đơn trong danh sách để kiểm tra thông tin và xử lý.')).toBeTruthy();
    });

    it('drops the confirmation date filter', async () => {
      render(<AdminEnrollments />);
      await screen.findByRole('button', { name: 'AVER-AB12CD' });
      fireEvent.change(screen.getByLabelText('Ngày xác nhận (giờ VN)'), { target: { value: '2026-12-15' } });
      fireEvent.click(screen.getByRole('button', { name: 'Lọc ngày này' }));
      await waitFor(() => expect(listCalls().at(-1)).toContain('confirmed_from='));

      search('AVER-WT7777');
      expect(await screen.findByRole('heading', { name: 'AVER-WT7777' })).toBeTruthy();
      expect(listCalls().at(-1)).toBe('/admin/enrollment-orders?limit=50&q=AVER-WT7777');
    });

    it('goes back to every status when the same keyword is searched again, with one load', async () => {
      render(<AdminEnrollments />);
      await screen.findByRole('button', { name: 'AVER-AB12CD' });
      search('AVER-WT7777');
      await screen.findByRole('heading', { name: 'AVER-WT7777' });

      // A tab still narrows the result, and says so when it has none.
      fireEvent.click(filterButton(/Cần bổ sung/));
      expect(await screen.findByText('Không có trong mục “Cần bổ sung”.')).toBeTruthy();
      let before = listCalls().length;
      fireEvent.click(screen.getByRole('button', { name: 'Tìm' }));
      expect(await screen.findByRole('button', { name: 'AVER-WT7777' })).toBeTruthy();
      expect(isActive('Tất cả')).toBe(true);
      expect(listCalls()).toHaveLength(before + 1);

      // The button next to that sentence does the same.
      fireEvent.click(filterButton(/Cần bổ sung/));
      const lookEverywhere = await screen.findByRole('button', { name: 'Tìm trong tất cả' });
      before = listCalls().length;
      fireEvent.click(lookEverywhere);
      expect(await screen.findByRole('heading', { name: 'AVER-WT7777' })).toBeTruthy();
      expect(isActive('Tất cả')).toBe(true);
      expect(listCalls()).toHaveLength(before + 1);

      // Same keyword, already on every status: one refresh, the open order stays open meanwhile.
      before = listCalls().length;
      const release = holdNext('/admin/enrollment-orders?');
      fireEvent.click(screen.getByRole('button', { name: 'Tìm' }));
      await waitFor(() => expect(listCalls()).toHaveLength(before + 1));
      expect(await screen.findByRole('heading', { name: 'AVER-WT7777' })).toBeTruthy();
      release();
      await waitFor(() => expect(screen.queryByText('Đang cập nhật…')).toBeNull());
      expect(screen.getByRole('heading', { name: 'AVER-WT7777' })).toBeTruthy();
      expect(listCalls()).toHaveLength(before + 1);
    });

    it('takes the open order and its confirm button away as soon as another one is searched', async () => {
      render(<AdminEnrollments />);
      fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
      expect(await screen.findByRole('button', { name: 'Xác nhận' })).toBeTruthy();

      const release = holdNext('q=AVER-WT7777');
      search('AVER-WT7777');
      expect(screen.queryByRole('button', { name: 'Xác nhận' })).toBeNull();
      expect(screen.queryByRole('heading', { name: 'AVER-AB12CD' })).toBeNull();
      expect(screen.queryByText(/Không tìm thấy đơn nào/)).toBeNull();
      release();
      expect(await screen.findByRole('heading', { name: 'AVER-WT7777' })).toBeTruthy();
    });

    it('says what to type when nothing is found, and closes the order that was open', async () => {
      render(<AdminEnrollments />);
      fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
      await screen.findByRole('button', { name: 'Xác nhận' });

      search('AVER-NOPE00');
      expect(
        await screen.findByText(
          'Không tìm thấy đơn nào với “AVER-NOPE00”. Cần nhập đủ email, hoặc mã đơn dạng AVER-7K2QXM.',
        ),
      ).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Xác nhận' })).toBeNull();
      expect(screen.getByText('Chọn một đơn trong danh sách để kiểm tra thông tin và xử lý.')).toBeTruthy();
    });

    it('closes the open order when the same search no longer returns it', async () => {
      render(<AdminEnrollments />);
      await screen.findByRole('button', { name: 'AVER-AB12CD' });
      search('lan@example.com');
      await screen.findByRole('heading', { name: 'AVER-WT7777' });

      detailsById[ORDER_4_ID] = makeDetail({
        ...detailsById[ORDER_4_ID],
        user: { id: 'user-4', email: 'lan.moi@example.com', display_name: 'Lan' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Tìm' }));
      expect(await screen.findByText(/Không tìm thấy đơn nào với “lan@example.com”/)).toBeTruthy();
      await waitFor(() => expect(screen.queryByRole('heading', { name: 'AVER-WT7777' })).toBeNull());
    });

    it('does not say "not found" when the load failed, and opens the order once a retry works', async () => {
      render(<AdminEnrollments />);
      await screen.findByRole('button', { name: 'AVER-AB12CD' });
      const base = api.getWith.getMockImplementation()!;
      let failing = true;
      api.getWith.mockImplementation((path: string) =>
        failing && path.includes('q=AVER-WT7777')
          ? Promise.reject({ status: 500, detail: 'boom' })
          : base(path),
      );

      search('AVER-WT7777');
      const retry = await screen.findByRole('button', { name: 'Thử lại' });
      expect(screen.queryByText(/Không tìm thấy đơn nào|Chưa có đơn đăng ký phù hợp|Không có trong mục/)).toBeNull();

      failing = false;
      fireEvent.click(retry);
      expect(await screen.findByRole('heading', { name: 'AVER-WT7777' })).toBeTruthy();
    });

    it('keeps the "đã xác nhận" message of order A when order B is searched during the refresh', async () => {
      render(<AdminEnrollments />);
      fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
      api.post.mockImplementationOnce(async () => {
        detailsById[ORDER_1_ID] = makeDetail({ ...detailsById[ORDER_1_ID], status: 'confirmed' });
        return { status: 'confirmed' };
      });
      const release = holdNext('/admin/enrollment-orders?');
      const before = listCalls().length;
      submitConfirm(screen.getByRole('dialog'));
      await waitFor(() => expect(listCalls()).toHaveLength(before + 1));

      search('AVER-WT7777');
      expect(await screen.findByRole('heading', { name: 'AVER-WT7777' })).toBeTruthy();
      expect(screen.getByText(/xác nhận.*AVER-AB12CD/i)).toBeTruthy();
      release();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(screen.getByRole('heading', { name: 'AVER-WT7777' })).toBeTruthy();
      expect(screen.getByText(/xác nhận.*AVER-AB12CD/i)).toBeTruthy();
    });
  });

  // D-293 / TRANSFER-WRONG-MEMO-NOTE-1-ADMIN: the buyer's own words, shown to the admin as plain text.
  describe('learner note on the order detail', () => {
    const noteBlock = () => screen.queryByText('Ghi chú của học viên')?.closest('div') ?? null;

    it('shows the exact note under "Ghi chú của học viên"', async () => {
      detailsById[ORDER_1_ID] = makeDetail(
        makeOrder({ id: ORDER_1_ID, order_code: 'AVER-AB12CD', learner_note: 'Em ghi nham noi dung: AVER AB12CD luc 21:05' }),
      );
      render(<AdminEnrollments />);
      fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
      await screen.findByRole('heading', { name: 'AVER-AB12CD' });
      const block = noteBlock();
      expect(block).not.toBeNull();
      expect(within(block as HTMLElement).getByText('Em ghi nham noi dung: AVER AB12CD luc 21:05')).toBeTruthy();
      expect(screen.queryByText('Ghi chú học viên')).toBeNull();
    });

    it('renders HTML-looking text as escaped text, never as markup', async () => {
      const hostile = '<img src=x onerror="window.__noteXss = 1"> <b>dam</b> **chu** [link](https://evil.test)';
      detailsById[ORDER_1_ID] = makeDetail(
        makeOrder({ id: ORDER_1_ID, order_code: 'AVER-AB12CD', learner_note: hostile }),
      );
      render(<AdminEnrollments />);
      fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
      await screen.findByRole('heading', { name: 'AVER-AB12CD' });
      const block = noteBlock() as HTMLElement;
      expect(block).not.toBeNull();
      const dd = block.querySelector('dd') as HTMLElement;
      expect(dd.textContent).toBe(hostile);
      expect(dd.children).toHaveLength(0);
      expect(block.querySelector('img, b, a')).toBeNull();
      expect((window as unknown as { __noteXss?: number }).__noteXss).toBeUndefined();
    });

    it.each([null, '', '   \n '])('has no block when the order has no note (%j)', async (value) => {
      detailsById[ORDER_1_ID] = makeDetail(
        makeOrder({ id: ORDER_1_ID, order_code: 'AVER-AB12CD', learner_note: value }),
      );
      render(<AdminEnrollments />);
      fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
      await screen.findByRole('heading', { name: 'AVER-AB12CD' });
      expect(screen.queryByText('Ghi chú của học viên')).toBeNull();
      expect(screen.queryByText('Ghi chú học viên')).toBeNull();
    });
  });
});


// ORDER-RECEIVED-TOTAL-LABEL-1 (D-296): both boxes ask for the TOTAL received
// (top-up transfers included). The confirm box makes it required, never prefills
// the tuition, and the backend stays unchanged (received_vnd is still optional there).
describe('AdminEnrollments: tổng số tiền đã nhận (ORDER-RECEIVED-TOTAL-LABEL-1)', () => {
  const LABEL = /Tổng số tiền đã nhận cho đơn này/;
  const TUITION_BUTTON = /Đúng bằng học phí \(2\.500\.000 đ\)/;

  async function openConfirm(): Promise<HTMLElement> {
    render(<AdminEnrollments />);
    fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
    return screen.getByRole('dialog');
  }

  function serverConfirms(received: number, note: string | null) {
    api.post.mockImplementationOnce(async (path: string) => {
      expect(path).toBe(`/admin/enrollment-orders/${ORDER_1_ID}/confirm`);
      detailsById[ORDER_1_ID] = makeDetail(
        makeOrder({ id: ORDER_1_ID, order_code: 'AVER-AB12CD', status: 'confirmed', received_vnd: received, confirmed_at: '2026-12-15T06:00:00Z' }),
        {
          events: [{
            at: '2026-12-15T06:00:00Z', action: 'confirm', from_status: 'transfer_reported', to_status: 'confirmed',
            actor_kind: 'admin', actor_id: 'admin-1', note,
          }],
        },
      );
      return { status: 'confirmed' };
    });
  }

  const received = (dialog: HTMLElement) => within(dialog).getByLabelText(LABEL) as HTMLInputElement;
  const submit = (dialog: HTMLElement) => fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận kích hoạt' }));

  it('starts empty and required (no tuition prefilled); an empty box sends nothing', async () => {
    const dialog = await openConfirm();
    expect(received(dialog).value).toBe('');
    expect(received(dialog).getAttribute('placeholder')).toBeNull();
    expect(received(dialog).hasAttribute('required')).toBe(true);
    expect(within(dialog).getByText('Cộng cả các lần chuyển bù.')).toBeTruthy();
    submit(dialog);
    expect(await within(dialog).findByText(/Nhập tổng số tiền đã nhận cho đơn này/)).toBeTruthy();
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.change(received(dialog), { target: { value: '   ' } });
    submit(dialog);
    expect(api.post).not.toHaveBeenCalled();
  });

  it('"Đúng bằng học phí (X đ)" fills the box; confirm sends exactly that received_vnd', async () => {
    serverConfirms(2500000, null);
    const dialog = await openConfirm();
    fireEvent.click(within(dialog).getByRole('button', { name: TUITION_BUTTON }));
    expect(received(dialog).value).toBe('2500000');
    submit(dialog);
    expect(await screen.findByText('Đã xác nhận đơn AVER-AB12CD.')).toBeTruthy();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post.mock.calls[0][1]).toEqual({ note: null, allow_expired: false, received_vnd: 2500000 });
  });

  it('below the tuition: warns, asks for a note, blocks without one, sends with one', async () => {
    const dialog = await openConfirm();
    fireEvent.change(received(dialog), { target: { value: '2.000.000' } });
    expect(within(dialog).getByText(/Thấp hơn học phí 2\.500\.000 đ: dùng 'Yêu cầu bổ sung' nếu chưa đủ, hoặc ghi chú lý do \(giảm giá\/miễn\)/)).toBeTruthy();
    expect(within(dialog).getByLabelText(/Ghi chú nội bộ \(bắt buộc\)/)).toBeTruthy();
    submit(dialog);
    expect(await within(dialog).findAllByText(/Cần ghi chú lý do/)).toHaveLength(1);
    expect(api.post).not.toHaveBeenCalled();

    serverConfirms(2000000, 'Giảm giá 20% theo chương trình');
    fireEvent.change(within(dialog).getByLabelText(/Ghi chú nội bộ/), { target: { value: 'Giảm giá 20% theo chương trình' } });
    submit(dialog);
    expect(await screen.findByText('Đã xác nhận đơn AVER-AB12CD.')).toBeTruthy();
    expect(api.post.mock.calls[0][1]).toEqual({ note: 'Giảm giá 20% theo chương trình', allow_expired: false, received_vnd: 2000000 });
  });

  it('above the tuition: blocks without a note, sends with one; equal needs none', async () => {
    const dialog = await openConfirm();
    fireEvent.change(received(dialog), { target: { value: '2600000' } });
    expect(within(dialog).queryByText(/Thấp hơn học phí/)).toBeNull();
    expect(within(dialog).getByLabelText(/Ghi chú nội bộ \(bắt buộc\)/)).toBeTruthy();
    submit(dialog);
    expect(await within(dialog).findByText(/lớn hơn học phí: cần ghi chú cách xử lý phần thừa/)).toBeTruthy();
    expect(api.post).not.toHaveBeenCalled();

    fireEvent.change(received(dialog), { target: { value: '2500000' } });
    expect(within(dialog).queryByText(/Thấp hơn học phí/)).toBeNull();
    expect(within(dialog).getByLabelText(/Ghi chú nội bộ \(tuỳ chọn\)/)).toBeTruthy();
    serverConfirms(2500000, null);
    submit(dialog);
    expect(await screen.findByText('Đã xác nhận đơn AVER-AB12CD.')).toBeTruthy();
    expect(api.post.mock.calls[0][1]).toEqual({ note: null, allow_expired: false, received_vnd: 2500000 });
  });

  it('the confirm box and the Hỏi thêm box use the same label and hint', async () => {
    render(<AdminEnrollments />);
    fireEvent.click(await screen.findByRole('button', { name: 'AVER-AB12CD' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xác nhận' }));
    const confirmDialog = screen.getByRole('dialog');
    const confirmField = within(confirmDialog).getByLabelText(LABEL).closest('label') as HTMLElement;
    expect(confirmField.textContent).toContain('Tổng số tiền đã nhận cho đơn này');
    expect(confirmField.textContent).toContain('Cộng cả các lần chuyển bù.');
    fireEvent.click(within(confirmDialog).getAllByRole('button', { name: 'Đóng' }).at(-1) as HTMLElement);

    fireEvent.click(await screen.findByRole('button', { name: 'Hỏi thêm' }));
    const infoDialog = screen.getByRole('dialog');
    const infoField = within(infoDialog).getByLabelText(LABEL).closest('label') as HTMLElement;
    expect(infoField.textContent).toContain('Tổng số tiền đã nhận cho đơn này');
    expect(infoField.textContent).toContain('Cộng cả các lần chuyển bù.');
    expect(infoField.textContent).toContain('Bắt buộc nhập số tiền nhỏ hơn 2.500.000 đ.');
    // underpaid keeps its own rule: the amount is still required and below the tuition.
    fireEvent.click(within(infoDialog).getByRole('button', { name: 'Gửi yêu cầu bổ sung' }));
    expect(await within(infoDialog).findByText(/Cần nhập số tiền đã nhận khi đánh dấu chuyển thiếu/)).toBeTruthy();
    expect(api.post).not.toHaveBeenCalled();
  });
});

// OPEN-ALERT-WAITING-COUNT-1 (D-332): "Đang chờ mở" line from /counts.
describe('AdminEnrollments open-alert line', () => {
  async function renderWith(extra: Partial<AdminOrderCounts>) {
    countsState = { ...countsState, ...extra };
    render(<AdminEnrollments />);
    // Tab badges still come from the number fields.
    await waitFor(() => expect(filterButton(/Đã báo chuyển/i).textContent).toContain('2'));
    expect(filterButton(/Chờ chuyển khoản/i).textContent).toContain('3');
  }

  it('shows who waits for which course, joined with " · "', async () => {
    await renderWith({
      open_alerts_waiting: [
        { product_title: 'Speaking 7.0', waiting: 2 },
        { product_title: 'Reading 6.0', waiting: 1 },
      ],
      open_alerts_unsent_after_open: [],
      open_alerts_lookup_failed: false,
    });
    const line = await screen.findByTestId('open-alerts-line');
    expect(line.getAttribute('role')).toBe('status');
    expect(within(line).getByText('Đang chờ mở: Speaking 7.0 · 2 người · Reading 6.0 · 1 người')).toBeTruthy();
    expect(within(line).queryByText(/đã mở, chưa gửi thư/)).toBeNull();
  });

  it('warns when an open course still has alert mail unsent', async () => {
    await renderWith({
      open_alerts_waiting: [],
      open_alerts_unsent_after_open: [{ product_title: 'Writing nền tảng', unsent: 3, not_queued: 0, pending: 2, failed: 1 }],
      open_alerts_lookup_failed: false,
    });
    const line = await screen.findByTestId('open-alerts-line');
    expect(within(line).getByText('⚠ Writing nền tảng đã mở, chưa gửi thư: 3 (2 chờ gửi, 1 lỗi)')).toBeTruthy();
    expect(within(line).queryByText(/Đang chờ mở/)).toBeNull();
  });

  it('shows "⚠ chưa đếm được" and never 0 when the count failed', async () => {
    await renderWith({
      open_alerts_waiting: null,
      open_alerts_unsent_after_open: null,
      open_alerts_lookup_failed: true,
    });
    const line = await screen.findByTestId('open-alerts-line');
    expect(line.textContent).toBe('Đang chờ mở: ⚠ chưa đếm được');
    expect(line.textContent).not.toMatch(/\d/);
  });

  it.each([
    ['empty lists', { open_alerts_waiting: [], open_alerts_unsent_after_open: [], open_alerts_lookup_failed: false }],
    ['no table yet (null, no failure)', { open_alerts_waiting: null, open_alerts_unsent_after_open: null, open_alerts_lookup_failed: false }],
    ['an older backend without the fields', {}],
  ])('hides the line for %s', async (_name, extra) => {
    await renderWith(extra as Partial<AdminOrderCounts>);
    expect(screen.queryByTestId('open-alerts-line')).toBeNull();
    expect(screen.queryByText(/Đang chờ mở/)).toBeNull();
  });
});

describe('AdminEnrollments config strips', () => {
  type ConfigStatusPayload = Record<string, unknown> | undefined;

  function serveConfigStatus(current: { value: ConfigStatusPayload }) {
    const base = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation(async (path: string, ...rest: unknown[]) => {
      const res = await base(path, ...rest);
      if (path.startsWith('/admin/enrollment-orders?') && current.value !== undefined) {
        return { ...res, config_status: current.value };
      }
      return res;
    });
  }

  const READY = { orders_enabled: true, orders_missing: [], email_missing: [], site_url_problem: null };

  it('renders neither strip when everything is ready', async () => {
    serveConfigStatus({ value: READY });
    const view = render(<AdminEnrollments />);
    expect(await screen.findByRole('button', { name: 'AVER-AB12CD' })).toBeTruthy();
    expect(view.container.querySelector('[data-config-strip]')).toBeNull();
  });

  it('shows the paused strip when the orders flag is off', async () => {
    serveConfigStatus({ value: { ...READY, orders_enabled: false } });
    render(<AdminEnrollments />);
    expect(await screen.findByText('Nhận đơn đang tắt')).toBeTruthy();
    expect(screen.getByText(/cờ enrollment_orders tắt/)).toBeTruthy();
  });

  it('names missing order variables and clears the strip on refresh once ready', async () => {
    const current: { value: ConfigStatusPayload } = {
      value: { ...READY, orders_missing: ['ENROLL_BANK_ACCOUNT_NO', 'ENROLL_BANK_NAME'] },
    };
    serveConfigStatus(current);
    const view = render(<AdminEnrollments />);
    expect(await screen.findByText(/ENROLL_BANK_ACCOUNT_NO, ENROLL_BANK_NAME/)).toBeTruthy();

    current.value = READY;
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await waitFor(() => {
      expect(view.container.querySelector('[data-config-strip="orders"]')).toBeNull();
    });
  });

  it('shows the learner email strip for missing variables and site URL problems', async () => {
    const current: { value: ConfigStatusPayload } = {
      value: { ...READY, email_missing: ['RESEND_API_KEY', 'LEARNER_EMAIL_FROM'], site_url_problem: 'missing' },
    };
    serveConfigStatus(current);
    const view = render(<AdminEnrollments />);
    expect(await screen.findByText('Email học viên chưa gửi được')).toBeTruthy();
    expect(screen.getByText(/RESEND_API_KEY, LEARNER_EMAIL_FROM/)).toBeTruthy();
    expect(screen.getByText(/bị bỏ link/)).toBeTruthy();

    current.value = { ...READY, site_url_problem: 'invalid' };
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    expect(await screen.findByText(/PUBLIC_SITE_URL không phải https/)).toBeTruthy();
    expect(view.container.querySelector('[data-config-strip="email"]')).not.toBeNull();
  });
});

describe('ADMIN-ORDERS-7DAY-CARD-1 (D-337)', () => {
  it('renders all 4 blocks, wait-time definition, channels note, and isolated block errors', async () => {
    api.getWith.mockImplementation((path: string) => {
      if (path === '/admin/enrollment-orders/counts') {
        return Promise.resolve({
          awaiting_transfer: 0,
          transfer_reported: 1,
          needs_info: 0,
          confirmed: 2,
          expired: 1,
          cancelled: 1,
          expired_late_reported: 1,
          window_summary: {
            days: 7,
            start_day: '2026-12-15',
            end_day: '2026-12-21',
            by_course: [
              { product_title: 'IELTS Reading Pro', count: 3 },
              { product_title: 'IELTS Writing Core', count: 2 },
            ],
            by_course_error: false,
            funnel: {
              created: 5,
              reported: 3,
              late_reported: 1,
              confirmed: 2,
              confirmed_after_expire: 1,
              expired: 1,
              cancelled: 1,
              tuition_vnd_sum: 5000000,
              received_vnd_sum: 2000000,
              received_missing: 1,
              confirmed_from_prior: 2,
              confirmed_from_prior_error: false,
            },
            funnel_error: false,
            wait_time: null,
            wait_time_error: true,
            learning_start: {
              buyers: 2,
              started: 1,
              without_lessons: 0,
            },
            learning_start_error: false,
            channels: null,
            channels_note: 'thẻ này chưa tính nguồn khách.',
          },
        });
      }
      return Promise.resolve({ items: [], next_cursor: null });
    });

    render(<AdminEnrollments />);
    const card = await screen.findByRole('region', { name: '7 ngày qua' });
    expect(within(card).getByText('15/12–21/12 (giờ VN, 7 ngày)')).toBeTruthy();
    expect(within(card).getByText('IELTS Reading Pro')).toBeTruthy();
    expect(within(card).getByText(/5 tạo → 3 đã báo chuyển \(gồm 1 báo muộn\) → 2 đã xác nhận \(gồm 1 xác nhận đơn hết hạn\)/)).toBeTruthy();
    expect(within(card).getByText(/1 đơn chưa ghi số tiền thực nhận/)).toBeTruthy();
    expect(within(card).getByText('Xác nhận trong 7 ngày (đơn tạo trước): 2')).toBeTruthy();
    // Isolated block failure leaves other blocks intact.
    expect(within(card).getByText('Không tải được thời gian chờ xác nhận.')).toBeTruthy();
    expect(within(card).getByText('1/2 người mua đã mở hoặc hoàn thành bài học')).toBeTruthy();
    expect(within(card).getByText('Kênh: thẻ này chưa tính nguồn khách.')).toBeTruthy();
  });

  it('renders wait-time metrics and explicit definition when wait_time succeeds', async () => {
    api.getWith.mockImplementation((path: string) => {
      if (path === '/admin/enrollment-orders/counts') {
        return Promise.resolve({
          awaiting_transfer: 0,
          transfer_reported: 1,
          needs_info: 0,
          confirmed: 2,
          expired: 0,
          cancelled: 0,
          expired_late_reported: 0,
          window_summary: {
            days: 7,
            start_day: '2026-12-15',
            end_day: '2026-12-21',
            by_course: [],
            by_course_error: false,
            funnel: {
              created: 0,
              reported: 0,
              late_reported: 0,
              confirmed: 0,
              confirmed_after_expire: 0,
              expired: 0,
              cancelled: 0,
              tuition_vnd_sum: 0,
              received_vnd_sum: 0,
              received_missing: 0,
            },
            funnel_error: false,
            wait_time: {
              count: 3,
              open_count: 1,
              median_hours: 20,
              max_hours: 26,
              over_12h: 2,
            },
            wait_time_error: false,
            learning_start: { buyers: 0, started: 0, without_lessons: 0 },
            learning_start_error: false,
            channels: null,
            channels_note: 'thẻ này chưa tính nguồn khách.',
          },
        });
      }
      return Promise.resolve({ items: [], next_cursor: null });
    });

    render(<AdminEnrollments />);
    const card = await screen.findByRole('region', { name: '7 ngày qua' });
    expect(within(card).getByText(/Trung vị: 20 giờ · Lâu nhất: 26 giờ · Quá 12 giờ: 2 đơn/)).toBeTruthy();
    expect(within(card).getByText(/từ lần đầu học viên báo đã chuyển khoản trong cửa sổ đến lúc xác nhận/)).toBeTruthy();
    expect(within(card).getByText('Kênh: thẻ này chưa tính nguồn khách.')).toBeTruthy();
    expect(within(card).queryByText(/report_transfer|H10|mục 280/)).toBeNull();
  });
});

describe('1266 · Điều kiện hoàn tiền (Điều 4.1) read-only block', () => {
  const confirmedSummary = {
    id: ORDER_2_ID,
    order_code: 'AVER-RF1266',
    status: 'confirmed',
    product: { slug: 'writing-65', title: 'Writing 6.5', short_title: 'W6.5' },
    tuition_vnd: 1500000,
    access_days: 90,
    ai_credits: 40,
    credit_valid_days: 90,
    pay_by: '2026-01-12T03:00:00Z',
    created_at: '2026-01-10T02:00:00Z',
    transfer_reported_at: '2026-01-10T02:30:00Z',
    late_transfer_reported_at: null,
    confirmed_at: '2026-01-10T03:00:00Z',
    reopened_at: null,
    info_kind: null,
    received_vnd: 1500000,
    overpaid_vnd: null,
    admin_message: null,
    supplement_by: null,
    cancel_reason: null,
    cancel_note: null,
    cancelled_at: null,
    entitlement_expires_at: '2026-04-10T16:59:59Z',
    credits_granted: 40,
    learner_note: null,
    user: { id: 'u1', email: 'hv@example.com', display_name: 'Học Viên' },
  };

  function setupDetail(detailPayload: Record<string, unknown>) {
    api.getWith.mockImplementation((path: string) => {
      if (path === '/admin/enrollment-orders/counts') {
        return Promise.resolve({
          awaiting_transfer: 0,
          transfer_reported: 1,
          needs_info: 0,
          confirmed: 1,
          expired: 0,
          cancelled: 0,
          expired_late_reported: 0,
        });
      }
      if (path === `/admin/enrollment-orders/${ORDER_2_ID}`) {
        return Promise.resolve(detailPayload);
      }
      return Promise.resolve({ items: [confirmedSummary], next_cursor: null });
    });
  }

  it('renders both timestamps, past-deadline caveat, renewal note, revoked details, copyable template, and no refund button', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    setupDetail({
      ...confirmedSummary,
      events: [],
      other_open_order_code: null,
      emails: [],
      emails_lookup_failed: false,
      refund_check_lookup_failed: false,
      refund_check: {
        anchor_at: '2026-01-20T00:00:00Z',
        anchor_source: 'entitlement_starts_at',
        anchor_vn_date: '2026-01-20',
        renewal_starts_later: true,
        deadline_at: '2026-01-27T16:59:59.999999Z',
        deadline_vn_date: '2026-01-27',
        past_deadline: true,
        received_vnd: 1500000,
        received_vnd_missing: false,
        entitlement: {
          id: 'ent-1',
          status: 'revoked',
          starts_at: '2026-01-20T00:00:00Z',
          expires_at: '2026-04-20T16:59:59Z',
          renews_entitlement_id: 'ent-0',
          revoked_at: '2026-01-22T09:15:00Z',
          revoke_reason: 'Hoàn theo yêu cầu ngày 22/01',
        },
        entitlement_lookup_failed: false,
        first_submission_status: 'none',
        first_submission_at: null,
        first_submission_source: null,
        writing: { status: 'ok', count: 0, first_at: null, error: null },
        speaking: { status: 'ok', count: 0, first_at: null, error: null },
        ai_usage_logs: { status: 'ok', count: 0, first_at: null, error: null },
        course_writing: { status: 'ok', count: 1, first_at: '2026-01-21T03:00:00Z', error: null },
        course_pronunciation: { status: 'ok', count: 2, first_at: '2026-01-21T04:00:00Z', error: null },
        course_activity_note: 'người bán tự quyết',
      },
    });

    render(<AdminEnrollments />);
    fireEvent.click(await screen.findByRole('button', { name: 'AVER-RF1266' }));
    const block = await screen.findByRole('region', { name: 'Điều kiện hoàn tiền (Điều 4.1)' });

    expect(within(block).getByText('Yêu cầu gửi trước hết ngày 27/01/2026 thì còn trong hạn')).toBeTruthy();
    expect(
      within(block).getByText('Đã qua hạn xin hoàn ngày 27/01/2026. Nếu học viên gửi yêu cầu trước đó thì vẫn tính.'),
    ).toBeTruthy();
    expect(
      within(block).getByText('Kỳ mới bắt đầu ngày 20/01/2026, 7 ngày tính từ ngày đó. Bài nộp trước ngày này không tính.'),
    ).toBeTruthy();
    expect(within(block).getByText('Bài đầu tiên nộp để chấm: chưa có')).toBeTruthy();
    expect(within(block).getByText('Số tiền đã nhận: 1.500.000 đ')).toBeTruthy();
    expect(within(block).getByText('Bài viết trong khoá: 1 (người bán tự quyết)')).toBeTruthy();
    expect(within(block).getByText('Lượt phát âm trong khoá: 2 (người bán tự quyết)')).toBeTruthy();
    expect(within(block).getByText(/Đã thu hồi quyền lúc 22\/01\/2026 16:15:00/)).toBeTruthy();
    expect(within(block).getByText('Lý do thu hồi: Hoàn theo yêu cầu ngày 22/01')).toBeTruthy();

    // No refund button or "đã hoàn" order status.
    expect(within(block).queryByRole('button', { name: /Hoàn tiền|Thu hồi quyền/i })).toBeNull();
    expect(within(block).queryByText(/đã hoàn/i)).toBeNull();

    // Copyable template button copies expected format.
    fireEvent.click(within(block).getByRole('button', { name: 'Sao chép mẫu' }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/^Hoàn 1\.500\.000 đ ngày \d{2}\/\d{2}\/\d{4}, đơn AVER-RF1266$/));
    });
    expect(await within(block).findByText('Đã sao chép mẫu')).toBeTruthy();
  });

  it('shows "chưa đọc được" on source error and "cần xem tay" on secondary ai_usage_logs hit', async () => {
    setupDetail({
      ...confirmedSummary,
      events: [],
      other_open_order_code: null,
      emails: [],
      emails_lookup_failed: false,
      refund_check_lookup_failed: false,
      refund_check: {
        anchor_at: '2026-01-10T03:00:00Z',
        anchor_source: 'confirmed_at',
        anchor_vn_date: '2026-01-10',
        renewal_starts_later: false,
        deadline_at: '2026-01-17T16:59:59.999999Z',
        deadline_vn_date: '2026-01-17',
        past_deadline: false,
        received_vnd: null,
        received_vnd_missing: true,
        entitlement: null,
        entitlement_lookup_failed: false,
        first_submission_status: 'needs_manual_review',
        first_submission_at: null,
        first_submission_source: null,
        writing: { status: 'ok', count: 0, first_at: null, error: null },
        speaking: { status: 'error', count: null, first_at: null, error: 'chưa đọc được' },
        ai_usage_logs: { status: 'ok', count: 1, first_at: '2026-01-12T08:00:00Z', error: null },
        course_writing: { status: 'error', count: null, first_at: null, error: 'chưa đọc được' },
        course_pronunciation: { status: 'ok', count: 0, first_at: null, error: null },
        course_activity_note: 'người bán tự quyết',
      },
    });

    render(<AdminEnrollments />);
    fireEvent.click(await screen.findByRole('button', { name: 'AVER-RF1266' }));
    const block = await screen.findByRole('region', { name: 'Điều kiện hoàn tiền (Điều 4.1)' });

    expect(within(block).getByText('Bài đầu tiên nộp để chấm: cần xem tay')).toBeTruthy();
    expect(within(block).getByText('⚠ Speaking: chưa đọc được')).toBeTruthy();
    expect(within(block).getByText('Bài viết trong khoá: chưa đọc được')).toBeTruthy();
    expect(within(block).getByText('Số tiền đã nhận: chưa có số')).toBeTruthy();
    expect(within(block).queryByText(/Bài đầu tiên nộp để chấm: chưa có/)).toBeNull();
  });

  it('shows lookup error banner when whole refund_check block fails', async () => {
    setupDetail({
      ...confirmedSummary,
      events: [],
      other_open_order_code: null,
      emails: [],
      emails_lookup_failed: false,
      refund_check: null,
      refund_check_lookup_failed: true,
    });

    render(<AdminEnrollments />);
    fireEvent.click(await screen.findByRole('button', { name: 'AVER-RF1266' }));
    const block = await screen.findByRole('region', { name: 'Điều kiện hoàn tiền (Điều 4.1)' });
    expect(within(block).getByText('⚠ Chưa đọc được dữ liệu điều kiện hoàn tiền.')).toBeTruthy();
    expect(within(block).queryByText(/chưa có/i)).toBeNull();
  });

  it('renders both revocation columns at the end of the order list table without "hoàn tiền" in headers', async () => {
    const revokedSummary = {
      ...confirmedSummary,
      entitlement_revoked_at: '2026-01-14T09:00:00Z',
      entitlement_revoke_reason: 'Hoàn 1.500.000 đ ngày 14/01/2026, đơn AVER-RF1266',
    };
    api.getWith.mockImplementation((path: string) => {
      if (path === '/admin/enrollment-orders/counts') {
        return Promise.resolve({
          awaiting_transfer: 0,
          transfer_reported: 1,
          needs_info: 0,
          confirmed: 1,
          expired: 0,
          cancelled: 0,
          expired_late_reported: 0,
        });
      }
      return Promise.resolve({ items: [revokedSummary], next_cursor: null });
    });

    render(<AdminEnrollments />);
    const table = await screen.findByRole('table');
    const headers = within(table).getAllByRole('columnheader').map((el) => el.textContent?.trim());
    expect(headers.slice(-2)).toEqual(['Ngày thu hồi quyền', 'Lý do thu hồi']);
    expect(headers[4]).not.toMatch(/hoàn tiền/i);
    expect(headers[5]).not.toMatch(/hoàn tiền/i);
    expect(within(table).getByText('14/01/2026 16:00:00')).toBeTruthy();
    expect(within(table).getByText('Hoàn 1.500.000 đ ngày 14/01/2026, đơn AVER-RF1266')).toBeTruthy();
  });
});
