// ENROLL-0060 FR-037…FR-040, FR-055, FR-056 (sheet ThanhToan screens 2–6):
// /enroll/[orderCode].
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Activity } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({
  value: { status: 'signed-in', user: { id: 'A', email: 'minhanh@x.test' } } as { status: string; user: { id: string; email: string } | null },
}));
const siteInfoMock = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('client-only', () => ({}));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth.value }));
vi.mock('@/lib/site-info', () => ({ getSiteInfo: siteInfoMock.fn }));

import * as learnerSections from '@/components/ui/shell/learner-sections';
import OrderRoutePage from '@/app/(authed-v2-enroll)/enroll/[orderCode]/page';
import { AFTER_HOLD_MS, EnrollOrderPage, POLL_LIMIT_MS, POLL_MS, RETURN_READ_GAP_MS } from '@/app/(authed-v2-enroll)/enroll/[orderCode]/enroll-order-page';
import { emptySiteInfo } from '@/lib/site-info-model.mjs';

const CODE = 'AVER-ABC234';
const ORDER_PATH = `/api/enrollment-orders/${CODE}`;
const apiError = (status: number, detail: unknown) => Object.assign(new Error('HTTP'), { status, detail });

const order = (over: object = {}) => ({
  order_code: CODE, status: 'awaiting_transfer', product: { slug: 'writing-6', title: 'Khoá Writing for IELTS', short_title: 'Writing' },
  tuition_vnd: 10000, access_days: 90, ai_credits: 40, credit_valid_days: 90,
  pay_by: '2026-11-25T05:00:00Z', created_at: '2026-11-23T05:00:00Z',
  transfer_reported_at: null, late_transfer_reported_at: null, confirmed_at: null, info_kind: null,
  received_vnd: null, overpaid_vnd: null, admin_message: null, supplement_by: null,
  cancel_reason: null, cancel_note: null, cancelled_at: null, entitlement_expires_at: null, credits_granted: null,
  // Test-only account number (giả), never a real one.
  transfer: { bank_name: 'Ngân hàng thử', account_no: '0123 4567 89', account_name: 'AVER THU', amount_vnd: 10000, memo: CODE, vietqr_payload: null },
  ...over,
});

let current: Record<string, unknown> = order();
let readError: unknown = null;
let courses: unknown = { items: [] };
const replies: Record<string, unknown> = {};
const postErrors: Record<string, unknown> = {};
const reads: string[] = [];
const posts: Array<{ path: string; body: unknown }> = [];

const defaultGetWith = async (path: string) => {
  reads.push(path);
  if (path === ORDER_PATH) {
    if (readError) throw readError;
    return { order: current };
  }
  if (path === '/api/me/courses') return courses;
  throw new Error(`unexpected ${path}`);
};
const defaultPostWith = async (path: string, body: unknown, _headers?: unknown, _options?: {signal?: AbortSignal}) => {
  posts.push({ path, body });
  if (postErrors[path]) throw postErrors[path];
  return replies[path] ?? { order: current };
};
const getWith = vi.fn(defaultGetWith);
const postWith = vi.fn(defaultPostWith);
const replace = vi.fn();
const writeText = vi.fn(async () => {});
let visibility: DocumentVisibilityState = 'visible';

async function settle() {
  await act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function mount() {
  const view = render(<EnrollOrderPage code={CODE} />);
  await settle();
  return view;
}

const original = window.location;
beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
  proto.close = function (this: HTMLDialogElement) { this.removeAttribute('open'); };
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
});
beforeEach(() => {
  // Inside the hold of `order()`; a test with its own clock sets it again.
  vi.setSystemTime(new Date('2026-11-24T05:00:00Z'));
  auth.value = { status: 'signed-in', user: { id: 'A', email: 'minhanh@x.test' } };
  current = order();
  readError = null;
  courses = { items: [] };
  for (const k of Object.keys(replies)) delete replies[k];
  for (const k of Object.keys(postErrors)) delete postErrors[k];
  reads.length = 0;
  posts.length = 0;
  visibility = 'visible';
  replace.mockClear();
  writeText.mockClear();
  getWith.mockReset().mockImplementation(defaultGetWith);
  postWith.mockReset().mockImplementation(defaultPostWith);
  siteInfoMock.fn.mockReset();
  (window as any).api = { getWith, postWith };
  Object.defineProperty(window, 'location', { configurable: true, value: { ...original, replace } });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  delete (window as any).api;
  Object.defineProperty(window, 'location', { configurable: true, value: original });
});

describe('/enroll/[orderCode] screen 2 (awaiting_transfer)', () => {
  it('shows the hold time from pay_by, the email line, the manual block and no QR image', async () => {
    await mount();
    expect(screen.getByRole('heading', { level: 1, name: `Chuyển khoản cho đơn ${CODE}` })).toBeTruthy();
    // Intentional copy change (item 341 ORDER-CONFIRMED-START-LINK-1): no claim the letter has already gone out.
    expect(screen.getByText('Thông tin chuyển khoản này cũng được gửi tới minhanh@x.test, kèm đường dẫn quay lại trang này.')).toBeTruthy();
    expect(screen.getByText(/Đơn đang được giữ tới 12:00, ngày 25\/11\/2026/)).toBeTruthy();
    expect(screen.getByText(/48 giờ kể từ lúc tạo/)).toBeTruthy();
    expect(screen.getByText(`Ghi đúng nội dung chuyển khoản: ${CODE}`)).toBeTruthy();
    expect(document.querySelector('img, svg[data-qr]')).toBeNull();
  });

  it('"Sao chép" writes the raw account number and amount, says so through role=status, and resets after 3 s', async () => {
    await mount();
    vi.useFakeTimers();
    const account = screen.getByText('Số tài khoản').closest('div')!;
    await act(async () => { fireEvent.click(within(account).getByRole('button', { name: 'Sao chép' })); });
    expect(writeText).toHaveBeenLastCalledWith('0123456789');
    expect(within(account).getByRole('button', { name: 'Đã sao chép' })).toBeTruthy();
    expect(within(account).getByRole('status').textContent).toBe('Đã sao chép số tài khoản.');
    const amount = screen.getByText('Số tiền').closest('div')!;
    await act(async () => { fireEvent.click(within(amount).getByRole('button', { name: 'Sao chép' })); });
    expect(writeText).toHaveBeenLastCalledWith('10000');
    await act(async () => { vi.advanceTimersByTime(3_000); });
    expect(within(account).getByRole('button', { name: 'Sao chép' })).toBeTruthy();
  });

  it('"Tôi đã chuyển khoản" posts once and shows the screen the server returns', async () => {
    replies[`${ORDER_PATH}/report-transfer`] = { order: order({ status: 'transfer_reported', transfer_reported_at: '2026-11-23T06:00:00Z' }), late: false };
    await mount();
    const button = screen.getByRole('button', { name: 'Tôi đã chuyển khoản' });
    await act(async () => { fireEvent.click(button); fireEvent.click(button); });
    await settle();
    expect(posts).toEqual([{ path: `${ORDER_PATH}/report-transfer`, body: {} }]);
    expect(screen.getByRole('heading', { level: 1, name: 'Đã ghi nhận, đang chờ xác nhận' })).toBeTruthy();
  });

  it('after "Tôi đã chuyển khoản" focus goes to the new heading; a failed send leaves it on the button', async () => {
    postErrors[`${ORDER_PATH}/report-transfer`] = apiError(503, null);
    await mount();
    const button = screen.getByRole('button', { name: 'Tôi đã chuyển khoản' });
    button.focus();
    await act(async () => { fireEvent.click(button); });
    await settle();
    expect(screen.getByText('Chưa gửi được. Thử lại.')).toBeTruthy();
    expect(document.activeElement).toBe(button);

    delete postErrors[`${ORDER_PATH}/report-transfer`];
    replies[`${ORDER_PATH}/report-transfer`] = { order: order({ status: 'transfer_reported', transfer_reported_at: '2026-11-23T06:00:00Z' }), late: false };
    await act(async () => { fireEvent.click(button); });
    await settle();
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1, name: 'Đã ghi nhận, đang chờ xác nhận' }));
  });

  it('after a cancel focus goes to the heading of the cancelled order', async () => {
    replies[`${ORDER_PATH}/cancel`] = { order: order({ status: 'cancelled', cancel_reason: 'learner', cancelled_at: '2026-11-23T08:00:00Z' }) };
    await mount();
    const button = screen.getByRole('button', { name: 'Huỷ đơn này' });
    button.focus();
    fireEvent.click(button);
    await act(async () => { fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Huỷ đơn' })); });
    await settle();
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1, name: `Đơn ${CODE} đã huỷ` }));
  });

  it('opening the page does not move focus to the heading', async () => {
    await mount();
    expect(document.activeElement).toBe(document.body);
  });

  it('the note under "Tôi đã chuyển khoản" describes that button and comes before "Huỷ đơn này"', async () => {
    await mount();
    const report = screen.getByRole('button', { name: 'Tôi đã chuyển khoản' });
    const note = screen.getByText(/^Bấm sau khi ngân hàng báo thành công/);
    expect(report.getAttribute('aria-describedby')).toBe(note.id);
    expect(note.compareDocumentPosition(screen.getByRole('button', { name: 'Huỷ đơn này' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('no transfer settings: a notice instead of the block, and the report button is off', async () => {
    current = order({ transfer: null });
    await mount();
    expect(screen.getByText('Chưa có thông tin chuyển khoản')).toBeTruthy();
    expect(screen.queryByText('Số tài khoản')).toBeNull();
    expect((screen.getByRole('button', { name: 'Tôi đã chuyển khoản' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('"Huỷ đơn này" asks once with the sheet text; "Giữ đơn" posts nothing, "Huỷ đơn" cancels', async () => {
    replies[`${ORDER_PATH}/cancel`] = { order: order({ status: 'cancelled', cancel_reason: 'learner', cancelled_at: '2026-11-23T08:00:00Z' }) };
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Huỷ đơn này' }));
    const dialog = screen.getByRole('alertdialog', { name: `Huỷ đơn ${CODE}?` });
    expect(dialog.textContent).toContain('Nếu bạn đã chuyển tiền, đừng huỷ mà báo đã chuyển.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Giữ đơn' }));
    expect(posts).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Huỷ đơn này' }));
    await act(async () => { fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Huỷ đơn' })); });
    await settle();
    expect(posts.map((p) => p.path)).toEqual([`${ORDER_PATH}/cancel`]);
    expect(screen.getByRole('heading', { level: 1, name: `Đơn ${CODE} đã huỷ` })).toBeTruthy();
    expect(screen.getByText('Bạn đã bấm “Huỷ đơn này” lúc 15:00, ngày 23/11/2026.')).toBeTruthy();
  });

  it('a failed cancel keeps the question open with the reason; a later success closes it', async () => {
    postErrors[`${ORDER_PATH}/cancel`] = apiError(503, { error_code: 'upstream' });
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Huỷ đơn này' }));
    await act(async () => { fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Huỷ đơn' })); });
    await settle();
    const dialog = screen.getByRole('alertdialog', { name: `Huỷ đơn ${CODE}?` });
    expect(within(dialog).getByRole('alert').textContent).toBe('Chưa gửi được. Thử lại.');
    expect(screen.getByRole('heading', { level: 1 }).textContent).not.toContain('đã huỷ');
    delete postErrors[`${ORDER_PATH}/cancel`];
    replies[`${ORDER_PATH}/cancel`] = { order: order({ status: 'cancelled', cancel_reason: 'learner', cancelled_at: '2026-11-23T08:00:00Z' }) };
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Huỷ đơn' })); });
    await settle();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: `Đơn ${CODE} đã huỷ` })).toBeTruthy();
    expect(posts.map((p) => p.path)).toEqual([`${ORDER_PATH}/cancel`, `${ORDER_PATH}/cancel`]);
  });

  it('409 invalid_transition reads the order again and says it moved on', async () => {
    postErrors[`${ORDER_PATH}/report-transfer`] = apiError(409, { error_code: 'invalid_transition' });
    await mount();
    current = order({ status: 'confirmed', confirmed_at: '2026-11-23T07:00:00Z', credits_granted: 40 });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Tôi đã chuyển khoản' })); });
    await settle();
    expect(screen.getByText('Đơn đăng ký này vừa đổi trạng thái. Trang đã cập nhật.')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Khoá Writing for IELTS đã mở' })).toBeTruthy();
  });

  it('TRANSFER-WRONG-MEMO-NOTE-1: wrong-memo rule points to the disclosure; trimmed note posts {note} + success banner; blank/whitespace posts {}', async () => {
    replies[`${ORDER_PATH}/report-transfer`] = {
      order: order({ status: 'transfer_reported', transfer_reported_at: '2026-11-23T06:00:00Z' }),
      late: false,
    };
    const view = await mount();

    // Updated line :362 points to "Lỡ ghi sai hoặc thiếu nội dung?" instead of promising instructions on WaitingScreen.
    expect(
      screen.getByText(
        /Lỡ ghi sai hoặc thiếu mã: đừng chuyển lại\. Bấm “Lỡ ghi sai hoặc thiếu nội dung\?” ngay dưới đây/,
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/làm theo hướng dẫn ở màn chờ/)).toBeNull();
    expect(screen.queryByLabelText('Ghi chú cho admin')).toBeNull();

    // Open disclosure, verify hint & character counter, and verify whitespace-only still posts `{}`.
    fireEvent.click(screen.getByRole('button', { name: 'Lỡ ghi sai hoặc thiếu nội dung?' }));
    const area = screen.getByLabelText('Ghi chú cho admin') as HTMLTextAreaElement;
    expect(area.maxLength).toBe(1000);
    expect(
      screen.getByText('Ghi nội dung bạn đã chuyển và giờ chuyển. Không ghi số thẻ, mật khẩu hay mã OTP.'),
    ).toBeTruthy();
    expect(screen.getByText('0 / 1000 ký tự')).toBeTruthy();

    fireEvent.change(area, { target: { value: '   \n  ' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Tôi đã chuyển khoản' })); });
    await settle();
    expect(posts).toEqual([{ path: `${ORDER_PATH}/report-transfer`, body: {} }]);
    expect(screen.queryByText(/Đã gửi kèm ghi chú cho admin/)).toBeNull();
    view.unmount();

    // Re-mount with a trimmed note -> posts `{ note }` and renders "Đã gửi kèm ghi chú cho admin."
    posts.length = 0;
    current = order();
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Lỡ ghi sai hoặc thiếu nội dung?' }));
    const noteBox = screen.getByLabelText('Ghi chú cho admin');
    fireEvent.change(noteBox, { target: { value: '  Nguyễn Văn A, VCB 14:30, ghi thiếu mã  ' } });
    expect(screen.getByText('41 / 1000 ký tự')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Tôi đã chuyển khoản' })); });
    await settle();
    expect(posts).toEqual([
      { path: `${ORDER_PATH}/report-transfer`, body: { note: 'Nguyễn Văn A, VCB 14:30, ghi thiếu mã' } },
    ]);
    expect(screen.getByText('Đã gửi kèm ghi chú cho admin.')).toBeTruthy();
  });
});

describe('/enroll/[orderCode] screen 3 (transfer_reported, needs_info)', () => {
  it('waiting: what happens next, the free Library line, and no "Học trước" block', async () => {
    current = order({ status: 'transfer_reported', transfer_reported_at: '2026-11-23T06:00:00Z' });
    await mount();
    expect(screen.getByRole('heading', { level: 1, name: 'Đã ghi nhận, đang chờ xác nhận' })).toBeTruthy();
    expect(screen.getByText('Trong lúc chờ, Thư viện vẫn mở miễn phí.')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/Học trước/);
    expect(screen.getByText(/Bạn báo đã chuyển khoản · 13:00, ngày 23\/11\/2026/)).toBeTruthy();
  });

  it('FR-040: asks again every 20 s while visible, pauses while hidden, and turns to screen 4 by itself', async () => {
    current = order({ status: 'transfer_reported' });
    vi.useFakeTimers({ shouldAdvanceTime: false });
    render(<EnrollOrderPage code={CODE} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const orderReads = () => reads.filter((p) => p === ORDER_PATH).length;
    expect(orderReads()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
    expect(orderReads()).toBe(2);
    visibility = 'hidden';
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 3); });
    expect(orderReads()).toBe(2);
    current = order({ status: 'confirmed', confirmed_at: '2026-11-23T07:00:00Z', entitlement_expires_at: '2027-02-21T16:59:59Z', credits_granted: 40 });
    visibility = 'visible';
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(0); });
    expect(orderReads()).toBe(3);
    expect(screen.getByRole('heading', { level: 1, name: 'Khoá Writing for IELTS đã mở' })).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 3); });
    expect(orderReads()).toBe(3);
  });

  it('discards an older poll that returns after a visible-tab refresh confirms the order', async () => {
    current = order({ status: 'transfer_reported' });
    vi.useFakeTimers();
    render(<EnrollOrderPage code={CODE} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    let finishOld!: (value: { order: ReturnType<typeof order> }) => void;
    getWith.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
    current = order({ status: 'confirmed' });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    const unlocked = () => screen.getByRole('heading', { name: 'Khoá Writing for IELTS đã mở' });
    expect(unlocked()).toBeTruthy();
    await act(async () => { finishOld({ order: order({ status: 'transfer_reported' }) }); });
    expect(unlocked()).toBeTruthy();
    const readsAfterConfirmation = reads.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 2); });
    expect(reads.length).toBe(readsAfterConfirmation);
  });

  it('FR-040: stops for good after 30 minutes and says the learner need not stay; "Kiểm tra lại" reads once more', async () => {
    current = order({ status: 'transfer_reported' });
    vi.useFakeTimers({ shouldAdvanceTime: false });
    render(<EnrollOrderPage code={CODE} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_LIMIT_MS + POLL_MS); });
    const count = reads.filter((p) => p === ORDER_PATH).length;
    expect(screen.getByText('Trang đã ngừng tự kiểm tra. Bạn không cần ở lại trang này.')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 5); });
    expect(reads.filter((p) => p === ORDER_PATH).length).toBe(count);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra lại' })); await vi.advanceTimersByTimeAsync(0); });
    expect(reads.filter((p) => p === ORDER_PATH).length).toBe(count + 1);
  });

  it('needs_info underpaid: the three numbers, the deadline, the admin message verbatim as text, and a checked supplement', async () => {
    current = order({
      status: 'needs_info', info_kind: 'underpaid', tuition_vnd: 1200000, received_vnd: 1000000,
      admin_message: 'Bạn chuyển thêm <b>200.000 đ</b> nhé.', supplement_by: '2026-11-26T05:00:00Z',
    });
    replies[`${ORDER_PATH}/supplement`] = { order: order({ status: 'transfer_reported' }) };
    await mount();
    expect(screen.getByRole('heading', { name: 'Thiếu tiền · chưa mở khoá' })).toBeTruthy();
    expect(screen.getByText(/Đã nhận 1\.000\.000 đ, đơn cần 1\.200\.000 đ, còn thiếu/)).toBeTruthy();
    // Once in the sentence, once in the transfer block (item 1041).
    expect(screen.getAllByText('200.000 đ')).toHaveLength(2);
    expect(screen.getByText(/trước 12:00, ngày 26\/11\/2026/)).toBeTruthy();
    expect(screen.getByText('Bạn chuyển thêm <b>200.000 đ</b> nhé.')).toBeTruthy();
    expect(document.querySelector('b')).toBeNull();
    fireEvent.change(screen.getByLabelText('Bạn đã bổ sung gì?'), { target: { value: 'ok' } });
    fireEvent.click(screen.getByRole('button', { name: 'Tôi đã bổ sung' }));
    expect(screen.getByText('Ghi chú cần ít nhất 3 ký tự.')).toBeTruthy();
    expect(posts).toEqual([]);
    fireEvent.change(screen.getByLabelText('Bạn đã bổ sung gì?'), { target: { value: '  Đã chuyển thêm 200.000 đ lúc 14:30  ' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Tôi đã bổ sung' })); });
    await settle();
    expect(posts).toEqual([{ path: `${ORDER_PATH}/supplement`, body: { note: 'Đã chuyển thêm 200.000 đ lúc 14:30' } }]);
    expect(screen.getByText('Đã gửi phần bổ sung. Admin sẽ đối chiếu lại đơn này.')).toBeTruthy();
  });

  it('needs_info: a second admin question while the page is open shows the supplement form again', async () => {
    current = order({ status: 'needs_info', info_kind: 'other', admin_message: 'Gửi ảnh biên lai giúp mình.', supplement_by: '2026-11-26T05:00:00Z' });
    replies[`${ORDER_PATH}/supplement`] = { order: current };
    vi.useFakeTimers({ shouldAdvanceTime: false });
    try {
      render(<EnrollOrderPage code={CODE} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      fireEvent.change(screen.getByLabelText('Bạn đã bổ sung gì?'), { target: { value: 'Đã gửi biên lai qua email' } });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Tôi đã bổ sung' })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.queryByLabelText('Bạn đã bổ sung gì?')).toBeNull();
      current = order({ status: 'needs_info', info_kind: 'other', admin_message: 'Biên lai bị mờ, gửi lại giúp mình.', supplement_by: '2026-11-27T05:00:00Z' });
      await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
      expect(screen.getByText('Biên lai bị mờ, gửi lại giúp mình.')).toBeTruthy();
      expect(screen.getByLabelText('Bạn đã bổ sung gì?')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('needs_info not_found: says not to transfer again', async () => {
    current = order({ status: 'needs_info', info_kind: 'not_found' });
    await mount();
    expect(screen.getByRole('heading', { name: 'Chưa tìm thấy khoản chuyển khớp mã đơn' })).toBeTruthy();
    expect(screen.getByText(/Bạn không cần chuyển lại\./)).toBeTruthy();
  });
});

describe('ORDER-UNDERPAID-NO-ACCOUNT-1 (item 1041): where to send the missing part', () => {
  const underpaid = (over: object = {}) => order({
    status: 'needs_info', info_kind: 'underpaid', tuition_vnd: 1200000, received_vnd: 1000000,
    admin_message: 'Bạn chuyển thêm giúp nhé.', supplement_by: '2026-11-26T05:00:00Z',
    transfer: {
      bank_name: 'Ngân hàng thử', account_no: '0123 4567 89', account_name: 'AVER THU', amount_vnd: 1200000, memo: CODE,
      vietqr_payload: '000201', qr_image_url: 'https://qr.invalid/full-tuition.png',
    },
    ...over,
  });
  const block = () => screen.queryByRole('region', { name: 'Chuyển phần còn thiếu theo thông tin này' });
  const ONCE = /Đã chuyển phần này rồi thì đừng chuyển lại/;
  const NO_ACCOUNT = /Chưa có thông tin tài khoản nhận trên trang này/;
  const row = (label: string) => within(block()!).getByText(label).closest('div')!;

  it('shows the account with the missing amount, never the tuition, and no QR', async () => {
    current = underpaid();
    await mount();
    expect(within(block()!).getByRole('heading', { level: 3 })).toBeTruthy();
    expect([...block()!.querySelectorAll('dt')].map((dt) => dt.textContent))
      .toEqual(['Ngân hàng', 'Số tài khoản', 'Chủ tài khoản', 'Số tiền còn thiếu', 'Nội dung']);
    expect(row('Số tiền còn thiếu').textContent).toContain('200.000 đ');
    expect(block()!.textContent).not.toContain('1.200.000');
    expect(within(block()!).getByText(`Ghi đúng nội dung chuyển khoản: ${CODE}.`)).toBeTruthy();
    expect(within(block()!).getByText(ONCE)).toBeTruthy();
    expect(document.querySelector('img, canvas')).toBeNull();
    expect(screen.queryByText(/trong một lần/)).toBeNull();
    // Above the admin's words.
    expect(block()!.compareDocumentPosition(screen.getByText('Lời nhắn của admin')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('copies the raw account number, the missing amount as digits, and the code', async () => {
    current = underpaid();
    await mount();
    for (const label of ['Số tài khoản', 'Số tiền còn thiếu', 'Nội dung']) {
      await act(async () => { fireEvent.click(within(row(label)).getByRole('button', { name: 'Sao chép' })); });
    }
    expect(writeText.mock.calls).toEqual([['0123456789'], ['200000'], [CODE]]);
    expect(within(row('Số tiền còn thiếu')).getByRole('status').textContent).toBe('Đã sao chép số tiền còn thiếu.');
  });

  it('a passed deadline keeps the block', async () => {
    current = underpaid({ supplement_by: '2020-01-01T00:00:00Z' });
    await mount();
    expect(block()).toBeTruthy();
  });

  it('once the supplement is sent, the page stops asking for money and says not to transfer again', async () => {
    current = underpaid();
    replies[`${ORDER_PATH}/supplement`] = { order: current };
    await mount();
    fireEvent.change(screen.getByLabelText('Bạn đã bổ sung gì?'), { target: { value: 'Đã chuyển thêm' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Tôi đã bổ sung' })); });
    await settle();
    expect(screen.getByText(/Bạn đã báo bổ sung, đang chờ admin đối chiếu\. Đừng chuyển lại phần này/)).toBeTruthy();
    expect(block()).toBeNull();
    expect(screen.queryByText(/Chuyển thêm phần còn thiếu/)).toBeNull();
    expect(screen.queryByText('0123 4567 89')).toBeNull();
  });

  it('the server moves a supplemented order to transfer_reported: the waiting screen, no account, no amount', async () => {
    current = underpaid();
    replies[`${ORDER_PATH}/supplement`] = { order: { ...current, status: 'transfer_reported', transfer_reported_at: '2026-12-30T15:00:00Z' } };
    await mount();
    fireEvent.change(screen.getByLabelText('Bạn đã bổ sung gì?'), { target: { value: 'Đã chuyển thêm' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Tôi đã bổ sung' })); });
    await settle();
    expect(screen.getByText('Đã ghi nhận, đang chờ xác nhận')).toBeTruthy();
    expect(block()).toBeNull();
  });
  it('no account from the server: says to ask first, and not "Bạn chưa cần chuyển"', async () => {
    current = underpaid({ transfer: null });
    await mount();
    expect(screen.getByText(NO_ACCOUNT)).toBeTruthy();
    expect(block()).toBeNull();
    expect(screen.queryByText(ONCE)).toBeNull();
    expect(screen.queryByText(/chưa cần chuyển/)).toBeNull();
  });

  it.each([
    ['not_found', { info_kind: 'not_found' }],
    ['other', { info_kind: 'other' }],
    ['underpaid with no received amount', { received_vnd: null }],
  ])('%s: neither the block nor the line about a missing account', async (_name, over) => {
    current = underpaid(over);
    const view = await mount();
    expect(block()).toBeNull();
    expect(screen.queryByText('0123 4567 89')).toBeNull();
    view.unmount();
    current = underpaid({ ...over, transfer: null });
    await mount();
    expect(screen.queryByText(NO_ACCOUNT)).toBeNull();
  });

  describe('after the 30 minutes of polling', () => {
    const orderReads = () => reads.filter((p) => p === ORDER_PATH).length;
    const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const turn = async (to: DocumentVisibilityState) => {
      visibility = to;
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(0); });
    };
    const UNLOCKED = 'Khoá Writing for IELTS đã mở';
    const open = async (value: Record<string, unknown>) => {
      vi.useFakeTimers({ now: new Date('2026-11-25T06:00:00Z') });
      current = value;
      render(<EnrollOrderPage code={CODE} />);
      await tick(0);
    };

    it('back after the bank app, the order is confirmed: one read opens the course', async () => {
      await open(underpaid());
      await turn('hidden');
      await tick(POLL_LIMIT_MS + POLL_MS);
      expect(orderReads()).toBe(1);
      current = order({ status: 'confirmed', confirmed_at: '2026-11-25T06:20:00Z', credits_granted: 40 });
      await turn('visible');
      expect(orderReads()).toBe(2);
      expect(screen.getByRole('heading', { level: 1, name: UNLOCKED })).toBeTruthy();
    });

    it('a phone that froze the hidden tab: the first event after the limit still reads once', async () => {
      await open(underpaid());
      await turn('hidden');
      // The clock moves on but no timer ran.
      vi.setSystemTime(Date.now() + POLL_LIMIT_MS + 60_000);
      await turn('visible');
      expect(orderReads()).toBe(2);
    });

    it('nothing new: one read per return, what is typed stays, and polling does not start again', async () => {
      await open(underpaid());
      await tick(POLL_LIMIT_MS + POLL_MS);
      fireEvent.change(screen.getByLabelText('Bạn đã bổ sung gì?'), { target: { value: 'đang gõ' } });
      const before = orderReads();
      await turn('hidden');
      await turn('visible');
      expect(orderReads()).toBe(before + 1);
      await tick(POLL_MS * 5);
      expect(orderReads()).toBe(before + 1);
      expect((screen.getByLabelText('Bạn đã bổ sung gì?') as HTMLTextAreaElement).value).toBe('đang gõ');
      await turn('hidden');
      await turn('visible');
      expect(orderReads()).toBe(before + 2);
    });

    it('before the limit a return is read once, not twice', async () => {
      await open(underpaid());
      await turn('hidden');
      await tick(60_000);
      const before = orderReads();
      await turn('visible');
      expect(orderReads()).toBe(before + 1);
    });

    it('an order only waiting to be checked is still not read (FR-040)', async () => {
      await open(order({ status: 'transfer_reported' }));
      await tick(POLL_LIMIT_MS + POLL_MS);
      const before = orderReads();
      await turn('hidden');
      await turn('visible');
      expect(orderReads()).toBe(before);
    });
  });

  it('409 and the order cannot be read again: says so instead of "Trang đã cập nhật"', async () => {
    current = underpaid();
    postErrors[`${ORDER_PATH}/supplement`] = apiError(409, { error_code: 'invalid_transition' });
    await mount();
    readError = apiError(503, 'down');
    fireEvent.change(screen.getByLabelText('Bạn đã bổ sung gì?'), { target: { value: 'Đã chuyển thêm' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Tôi đã bổ sung' })); });
    await settle();
    expect(screen.getByText('Đơn vừa đổi trạng thái nhưng trang chưa tải lại được. Bạn tải lại trang nhé.')).toBeTruthy();
    expect(screen.queryByText(/Trang đã cập nhật/)).toBeNull();
  });
});

describe('/enroll/[orderCode] screen 4 (confirmed)', () => {
  const confirmed = (over: object = {}) => order({
    status: 'confirmed', confirmed_at: '2026-11-23T07:00:00Z', entitlement_expires_at: '2027-02-21T16:59:59Z', credits_granted: 40, transfer: null, ...over,
  });

  it('access date, credits, the activated line, and the carry line from /api/me/courses for this course', async () => {
    current = confirmed();
    courses = { items: [{
      product_slug: 'writing-6',
      source: 'enrollment_order',
      expires_at: '2027-02-21T16:59:59Z',
      credits: { carry_balance: 7, carry_expires_at: '2026-12-30T16:59:59Z' },
    }] };
    await mount();
    expect(screen.getByText('hết ngày 21/02/2027')).toBeTruthy();
    // Item 447: credits work only for the skills in the course (Terms 3.1).
    expect(screen.getByText(/40 lượt · cộng vào số lượt bạn đang có; dùng cho kỹ năng có trong khoá này/)).toBeTruthy();
    expect(document.body.textContent).not.toContain('dùng chung');
    expect(screen.getByText('Chuyển từ kỳ trước: 7 lượt, dùng đến 30/12/2026')).toBeTruthy();
    expect(screen.getByText(/Đã kích hoạt\. Mở luôn phần luyện Reading, Listening, ngữ pháp và từ vựng/)).toBeTruthy();
    // Intentional D-150 contract update: "Bắt đầu học" now includes `?product=<slug>`.
    expect(screen.getByRole('link', { name: 'Bắt đầu học' }).getAttribute('href')).toBe('/course?product=writing-6');
    expect(screen.getByRole('link', { name: 'Xem đơn đăng ký của tôi' }).getAttribute('href')).toBe('/account/orders');
    // Item 341: the confirmation line says where the letter goes, not that it has gone.
    expect(screen.getByText('Email xác nhận').nextElementSibling?.textContent).toBe('gửi tới minhanh@x.test');
  });

  it('D-150: encodes product slug in "Bắt đầu học" href and falls back to /course when slug is missing', async () => {
    current = confirmed({ product: { slug: 'khoa a/6', title: 'Khoá Writing for IELTS', short_title: 'Writing' } });
    await mount();
    expect(screen.getByRole('link', { name: 'Bắt đầu học' }).getAttribute('href')).toBe('/course?product=khoa%20a%2F6');
    cleanup();

    current = confirmed({ product: { slug: null, title: 'Khoá Writing for IELTS', short_title: 'Writing' } });
    await mount();
    expect(screen.getByRole('link', { name: 'Bắt đầu học' }).getAttribute('href')).toBe('/course');
  });

  it('carry_balance=0: no carry line and no "50%"', async () => {
    current = confirmed();
    courses = { items: [{ product_slug: 'writing-6', credits: { carry_balance: 0, carry_expires_at: null } }] };
    await mount();
    expect(document.body.textContent).not.toMatch(/Chuyển từ kỳ trước/);
    expect(document.body.textContent).not.toMatch(/50%/);
  });

  it('overpaid: the "Thừa tiền · đã mở khoá" block with the real numbers', async () => {
    current = confirmed({ received_vnd: 1300000, tuition_vnd: 1200000, overpaid_vnd: 100000 });
    await mount();
    expect(screen.getByRole('heading', { name: 'Thừa tiền · đã mở khoá' })).toBeTruthy();
    expect(screen.getByText(/Đã nhận 1\.300\.000 đ, đơn cần 1\.200\.000 đ, thừa/)).toBeTruthy();
  });
});

describe('/enroll/[orderCode] screen 5 (expired, cancelled)', () => {
  it('expired: do not transfer again; "Tôi đã chuyển cho đơn này" records a late report; "Tạo đơn mới" waits for a live page', async () => {
    current = order({ status: 'expired' });
    replies[`${ORDER_PATH}/report-transfer`] = { order: order({ status: 'expired', late_transfer_reported_at: '2026-11-25T06:00:00Z' }), late: true };
    await mount();
    expect(screen.getByRole('heading', { level: 1, name: `Đơn ${CODE} đã hết thời gian giữ` })).toBeTruthy();
    expect(screen.getByText('Sau 48 giờ chưa có báo chuyển khoản nên đơn tự đóng.')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Tạo đơn mới' })).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Tôi đã chuyển cho đơn này' })); });
    await settle();
    expect(posts.map((p) => p.path)).toEqual([`${ORDER_PATH}/report-transfer`]);
    expect(screen.getByText('Đã ghi nhận bạn báo đã chuyển lúc 13:00, ngày 25/11/2026. Admin sẽ đối chiếu theo mã đơn.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Tôi đã chuyển cho đơn này' })).toBeNull();
  });

  // Item 1197: after a late report the details are there to compare, not to pay again.
  const lateOrder = (over: object = {}) => order({ status: 'expired', late_transfer_reported_at: '2026-11-25T06:00:00Z', ...over });

  it.each(['just reported', 'page opened again'])('late report (%s): a comparison block, no copy button, nothing asks for a transfer', async (way) => {
    vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
    if (way === 'just reported') {
      current = order({ status: 'expired' });
      replies[`${ORDER_PATH}/report-transfer`] = { order: lateOrder(), late: true };
      await mount();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Tôi đã chuyển cho đơn này' })); });
      await settle();
    } else {
      current = lateOrder();
      await mount();
    }
    const block = screen.getByRole('region', { name: 'Đối chiếu với khoản bạn đã chuyển' });
    expect(within(block).getByText('Đây là thông tin để bạn so với biên lai, không phải yêu cầu chuyển thêm.')).toBeTruthy();
    expect([...block.querySelectorAll('dl > div')].map((row) => [row.querySelector('dt')?.textContent, row.querySelector('dd')?.textContent])).toEqual([
      ['Ngân hàng', 'Ngân hàng thử'], ['Số tài khoản', '0123 4567 89'], ['Chủ tài khoản', 'AVER THU'],
      ['Số tiền', '10.000 đ'], ['Nội dung', CODE],
    ]);
    expect(within(block).getByText(`Có dòng nào khác thì liên hệ kèm mã đơn ${CODE}.`)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Sao chép/ })).toBeNull();
    expect(screen.getByText(`Đừng chuyển lại. Khi admin thấy khoản chuyển khớp mã ${CODE}, đơn tự mở lại và khoá mở.`)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/Chuyển khoản theo thông tin này|Chuyển đúng học phí|Lỡ ghi sai|chưa bấm nút|Tôi đã chuyển cho đơn này/);
    const again = screen.getByRole('link', { name: 'Tạo đơn mới' });
    expect(again.getAttribute('href')).toBe('/courses/writing-6/enroll');
    expect(again.className).toBe(screen.getByRole('link', { name: 'Hỏi về đơn này' }).className);
  });

  it('late report without transfer details: no comparison block, the rest of the page stays', async () => {
    current = lateOrder({ transfer: null });
    await mount();
    expect(screen.queryByText('Đối chiếu với khoản bạn đã chuyển')).toBeNull();
    expect(screen.queryByText('Chưa có thông tin chuyển khoản')).toBeNull();
    expect(screen.getByText(/^Đã ghi nhận bạn báo đã chuyển lúc/)).toBeTruthy();
  });

  it('expired and not reported: the same words as before, "Tạo đơn mới" is the main button', async () => {
    vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
    current = order({ status: 'expired' });
    await mount();
    expect(screen.getByText(`Đừng chuyển lại. Khi admin thấy khoản chuyển khớp mã ${CODE}, đơn tự mở lại và khoá mở, kể cả khi bạn chưa bấm nút. Bấm “Tôi đã chuyển cho đơn này” để được đối chiếu sớm hơn.`)).toBeTruthy();
    expect(screen.queryByText('Đối chiếu với khoản bạn đã chuyển')).toBeNull();
    expect(screen.getByRole('link', { name: 'Tạo đơn mới' }).className).toMatch(/primary/);
  });

  it('D-150: expired order links "Tạo đơn mới" to /courses/<slug>/enroll when AVER_PUBLIC_COMMERCE is enabled', async () => {
    vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
    current = order({ status: 'expired' });
    await mount();
    expect(screen.getByRole('link', { name: 'Tạo đơn mới' }).getAttribute('href')).toBe('/courses/writing-6/enroll');
  });

  it('cancelled by admin: says so with the admin note verbatim, never the learner sentence', async () => {
    current = order({ status: 'cancelled', cancel_reason: 'admin', cancel_note: 'Không thấy khoản chuyển sau hạn bổ sung.', cancelled_at: '2026-11-27T05:00:00Z' });
    await mount();
    expect(screen.getByText(/Admin đã huỷ đơn này lúc 12:00, ngày 27\/11\/2026/)).toBeTruthy();
    expect(screen.getByText('Không thấy khoản chuyển sau hạn bổ sung.')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/Bạn đã bấm/);
    expect(screen.queryByRole('button', { name: 'Lỡ ghi sai hoặc thiếu nội dung?' })).toBeNull();
  });

  it('TRANSFER-WRONG-MEMO-NOTE-1: ClosedScreen expired (before reporting) sends trimmed {note} once and hides disclosure afterwards', async () => {
    current = order({ status: 'expired' });
    replies[`${ORDER_PATH}/report-transfer`] = {
      order: order({ status: 'expired', late_transfer_reported_at: '2026-11-25T06:00:00Z' }),
      late: true,
    };
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Lỡ ghi sai hoặc thiếu nội dung?' }));
    fireEvent.change(screen.getByLabelText('Ghi chú cho admin'), {
      target: { value: '  Chuyển lúc 22:15 từ ACB, quên ghi mã  ' },
    });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Tôi đã chuyển cho đơn này' })); });
    await settle();
    expect(posts).toEqual([
      { path: `${ORDER_PATH}/report-transfer`, body: { note: 'Chuyển lúc 22:15 từ ACB, quên ghi mã' } },
    ]);
    expect(screen.getByText('Đã gửi kèm ghi chú cho admin.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Lỡ ghi sai hoặc thiếu nội dung?' })).toBeNull();
    expect(screen.queryByLabelText('Ghi chú cho admin')).toBeNull();
  });
});

describe('ORDER-TRANSFER-SCREEN-STALE-1 (item 940): coming back from the bank app', () => {
  const MOVED = 'Đơn đăng ký này vừa đổi trạng thái. Trang đã cập nhật.';
  const orderReads = () => reads.filter((p) => p === ORDER_PATH).length;
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const leave = () => { visibility = 'hidden'; act(() => { document.dispatchEvent(new Event('visibilitychange')); }); };
  const comeBack = async () => {
    visibility = 'visible';
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(0); });
  };
  const openAt = async (now = '2026-11-23T06:00:00Z') => {
    vi.useFakeTimers({ now: new Date(now) });
    render(<EnrollOrderPage code={CODE} />);
    await tick(0);
    expect(orderReads()).toBe(1);
  };
  const heading = (name: string) => screen.queryByRole('heading', { level: 1, name });
  const TRANSFER = `Chuyển khoản cho đơn ${CODE}`;
  const PAST_DUE = `Đơn ${CODE}`;
  const EXPIRED = `Đơn ${CODE} đã hết thời gian giữ`;
  const UNLOCKED = 'Khoá Writing for IELTS đã mở';

  it.each([
    ['transfer_reported', 'Đã ghi nhận, đang chờ xác nhận'],
    ['confirmed', UNLOCKED],
    ['expired', EXPIRED],
  ])('screen 2, the order is now %s: one read shows its screen and says it moved on', async (status, title) => {
    await openAt();
    leave();
    current = order({ status });
    await comeBack();
    expect(orderReads()).toBe(2);
    expect(heading(title)).toBeTruthy();
    expect(heading(TRANSFER)).toBeNull();
    expect(screen.getByText(MOVED)).toBeTruthy();
  });

  it('same status: the note being typed and the open cancel question stay, no message and no loading screen', async () => {
    await openAt();
    fireEvent.click(screen.getByRole('button', { name: 'Lỡ ghi sai hoặc thiếu nội dung?' }));
    fireEvent.change(screen.getByLabelText('Ghi chú cho admin'), { target: { value: 'chuyển lúc 14:30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Huỷ đơn này' }));
    leave();
    let answer!: (value: unknown) => void;
    getWith.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    await comeBack();
    expect(heading(TRANSFER)).toBeTruthy();
    expect(screen.queryByText('Đang tải đơn đăng ký…')).toBeNull();
    await act(async () => { answer({ order: order() }); });
    expect((screen.getByLabelText('Ghi chú cho admin') as HTMLTextAreaElement).value).toBe('chuyển lúc 14:30');
    expect(document.querySelector('dialog[open]')?.textContent).toContain(`Huỷ đơn ${CODE}?`);
    expect(screen.queryByText(MOVED)).toBeNull();
  });

  it('a status change closes the open cancel question for good', async () => {
    await openAt();
    fireEvent.click(screen.getByRole('button', { name: 'Huỷ đơn này' }));
    current = order({ status: 'expired' });
    await comeBack();
    expect(document.querySelector('dialog[open]')).toBeNull();
    current = order();
    await tick(RETURN_READ_GAP_MS);
    await comeBack();
    expect(heading(TRANSFER)).toBeTruthy();
    expect(document.querySelector('dialog[open]')).toBeNull();
  });

  it('a failed read changes nothing and says nothing', async () => {
    await openAt();
    readError = apiError(503, 'down');
    await comeBack();
    expect(orderReads()).toBe(2);
    expect(heading(TRANSFER)).toBeTruthy();
    expect(screen.queryByText(MOVED)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a button pressed while the read is out wins, whichever answers first', async () => {
    await openAt();
    let finishRead!: (value: unknown) => void;
    getWith.mockImplementationOnce(() => new Promise((r) => { finishRead = r; }));
    await comeBack();
    let finishPost!: (value: unknown) => void;
    postWith.mockImplementationOnce(() => new Promise((r) => { finishPost = r; }));
    fireEvent.click(screen.getByRole('button', { name: 'Tôi đã chuyển khoản' }));
    await act(async () => { finishRead({ order: order({ status: 'expired' }) }); });
    expect(heading(TRANSFER)).toBeTruthy();
    await act(async () => { finishPost({ order: order({ status: 'transfer_reported' }) }); });
    expect(heading('Đã ghi nhận, đang chờ xác nhận')).toBeTruthy();
    expect(screen.queryByText(MOVED)).toBeNull();
  });

  it('an old read that answers after the button did does not bring screen 2 back', async () => {
    await openAt();
    let finishRead!: (value: unknown) => void;
    getWith.mockImplementationOnce(() => new Promise((r) => { finishRead = r; }));
    await comeBack();
    replies[`${ORDER_PATH}/report-transfer`] = { order: order({ status: 'transfer_reported' }) };
    fireEvent.click(screen.getByRole('button', { name: 'Tôi đã chuyển khoản' }));
    await tick(0);
    await act(async () => { finishRead({ order: order() }); });
    expect(heading('Đã ghi nhận, đang chờ xác nhận')).toBeTruthy();
  });

  it('coming back twice within 5 seconds reads once; after 5 seconds it reads again', async () => {
    await openAt();
    await comeBack();
    await tick(RETURN_READ_GAP_MS - 1);
    leave();
    await comeBack();
    expect(orderReads()).toBe(2);
    await tick(1);
    await comeBack();
    expect(orderReads()).toBe(3);
  });

  it('a new return drops the earlier read that is still out', async () => {
    await openAt();
    let finishOld!: (value: unknown) => void;
    getWith.mockImplementationOnce(() => new Promise((r) => { finishOld = r; }));
    await comeBack();
    await tick(RETURN_READ_GAP_MS);
    current = order({ status: 'confirmed' });
    await comeBack();
    expect(heading(UNLOCKED)).toBeTruthy();
    await act(async () => { finishOld({ order: order({ status: 'expired' }) }); });
    expect(heading(UNLOCKED)).toBeTruthy();
  });

  it('staying on the tab: no read before pay_by, one read when it passes, none after', async () => {
    await openAt('2026-11-25T04:50:00Z');
    await tick(10 * 60_000 - 1);
    expect(orderReads()).toBe(1);
    current = order({ status: 'expired' });
    await tick(1);
    expect(orderReads()).toBe(2);
    expect(heading(EXPIRED)).toBeTruthy();
    await tick(60 * 60_000);
    expect(orderReads()).toBe(2);
  });

  it('the order still open at pay_by: one more read 6 minutes later shows it expired, then none (item 951)', async () => {
    await openAt('2026-11-25T04:59:00Z');
    await tick(60_000);
    expect(orderReads()).toBe(2);
    expect(heading(PAST_DUE)).toBeTruthy();
    current = order({ status: 'expired' });
    await tick(AFTER_HOLD_MS - 1);
    expect(orderReads()).toBe(2);
    await tick(1);
    expect(orderReads()).toBe(3);
    expect(heading(EXPIRED)).toBeTruthy();
    expect(screen.getByText(MOVED)).toBeTruthy();
    await tick(60 * 60_000);
    expect(orderReads()).toBe(3);
  });

  it('the second read finds nothing new: screen 2 stays and there is no third read', async () => {
    await openAt('2026-11-25T04:59:00Z');
    await tick(60_000);
    readError = apiError(503, 'down');
    await tick(AFTER_HOLD_MS);
    expect(orderReads()).toBe(3);
    expect(heading(PAST_DUE)).toBeTruthy();
    expect(screen.queryByText(MOVED)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    await tick(60 * 60_000);
    expect(orderReads()).toBe(3);
  });

  it('opened just after pay_by while the order is not closed yet: only the later read', async () => {
    await openAt('2026-11-25T05:02:00Z');
    await tick(AFTER_HOLD_MS - 2 * 60_000 - 1);
    expect(orderReads()).toBe(1);
    await tick(1);
    expect(orderReads()).toBe(2);
    await tick(60 * 60_000);
    expect(orderReads()).toBe(2);
  });

  it('leaving the page before the second read: no read', async () => {
    await openAt('2026-11-25T04:59:00Z');
    await tick(60_000);
    cleanup();
    await tick(AFTER_HOLD_MS * 2);
    expect(orderReads()).toBe(2);
  });

  it('a button pressed while the second read is out wins', async () => {
    await openAt('2026-11-25T04:59:00Z');
    await tick(60_000);
    let finishRead!: (value: unknown) => void;
    getWith.mockImplementationOnce(() => new Promise((r) => { finishRead = r; }));
    await tick(AFTER_HOLD_MS);
    replies[`${ORDER_PATH}/report-transfer`] = { order: order({ status: 'transfer_reported' }) };
    fireEvent.click(screen.getByRole('button', { name: 'Tôi đã chuyển khoản' }));
    await tick(0);
    await act(async () => { finishRead({ order: order({ status: 'expired' }) }); });
    expect(heading('Đã ghi nhận, đang chờ xác nhận')).toBeTruthy();
  });

  it('a hold longer than a browser timer can wait is not read early', async () => {
    current = order({ pay_by: '2027-01-25T05:00:00Z' });
    await openAt();
    await tick(60_000);
    expect(orderReads()).toBe(1);
  });

  it('screen 5: an expired order confirmed meanwhile opens the course; a cancelled one is not read again', async () => {
    current = order({ status: 'expired' });
    await openAt('2026-11-26T05:00:00Z');
    current = order({ status: 'confirmed' });
    await comeBack();
    expect(heading(UNLOCKED)).toBeTruthy();
    const after = orderReads();
    await tick(RETURN_READ_GAP_MS);
    await comeBack();
    expect(orderReads()).toBe(after);
    cleanup();
    reads.length = 0;
    current = order({ status: 'cancelled', cancel_reason: 'learner' });
    render(<EnrollOrderPage code={CODE} />);
    await tick(0);
    await comeBack();
    expect(orderReads()).toBe(1);
  });
});

describe('ORDER-PAST-DUE-SCREEN-1 (item 1284): past the hold time, not closed by the server yet', () => {
  const HOLD = 'Đơn đã hết thời gian giữ lúc 12:00, ngày 25/11/2026. Đừng chuyển khoản mới cho đơn này. Nếu bạn chưa chuyển thì không cần làm gì, đơn sẽ tự đóng.';
  const NOTE = 'Nếu bạn đã chuyển khoản, bấm nút này để admin đối chiếu. Khoá chưa mở ngay.';
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const openAt = async (now: string) => {
    vi.useFakeTimers({ now: new Date(now) });
    render(<EnrollOrderPage code={CODE} />);
    await tick(0);
  };
  const text = () => document.body.textContent ?? '';
  const asksForMoney = () => text().includes('0123 4567 89') || text().includes('Chuyển khoản theo thông tin này')
    || text().includes('· Thanh toán') || text().includes('Đơn đang được giữ tới') || text().includes('Thông tin chuyển khoản này cũng được gửi tới')
    || screen.queryAllByRole('button', { name: 'Sao chép' }).length > 0;
  const report = () => screen.getByRole('button', { name: 'Tôi đã chuyển khoản' }) as HTMLButtonElement;

  it.each([
    ['one minute before', '2026-11-25T04:59:00Z', false],
    ['exactly at', '2026-11-25T05:00:00Z', true],
    ['three days after', '2026-11-28T05:00:00Z', true],
  ])('opened %s pay_by', async (_when, now, pastDue) => {
    await openAt(now);
    expect(asksForMoney()).toBe(!pastDue);
    expect(text().includes(HOLD)).toBe(pastDue);
    expect(text().includes(NOTE)).toBe(pastDue);
    expect(screen.getByRole('heading', { level: 1, name: pastDue ? `Đơn ${CODE}` : `Chuyển khoản cho đơn ${CODE}` })).toBeTruthy();
    expect(report().disabled).toBe(false);
    expect(screen.queryByText('Tạo đơn mới')).toBeNull();
  });

  it('left open past pay_by: the screen turns by itself; the note and the focus stay', async () => {
    await openAt('2026-11-25T04:59:00Z');
    readError = apiError(503, 'down');
    fireEvent.click(screen.getByRole('button', { name: 'Lỡ ghi sai hoặc thiếu nội dung?' }));
    const note = screen.getByLabelText('Ghi chú cho admin') as HTMLTextAreaElement;
    fireEvent.change(note, { target: { value: 'chuyển lúc 11:50' } });
    note.focus();
    await tick(60_000 - 1);
    expect(asksForMoney()).toBe(true);
    await tick(1);
    expect(asksForMoney()).toBe(false);
    expect(screen.getByRole('status').textContent).toBe(HOLD);
    expect(screen.getByLabelText('Ghi chú cho admin')).toBe(note);
    expect(note.value).toBe('chuyển lúc 11:50');
    expect(document.activeElement).toBe(note);
  });

  it('left open past pay_by with the cancel question open: the question stays', async () => {
    await openAt('2026-11-25T04:59:00Z');
    fireEvent.click(screen.getByRole('button', { name: 'Huỷ đơn này' }));
    await tick(60_000);
    expect(asksForMoney()).toBe(false);
    expect(document.querySelector('dialog[open]')?.textContent).toContain(`Huỷ đơn ${CODE}?`);
  });

  it('a report on its way when the hold ends stays on its way, then opens the waiting screen', async () => {
    await openAt('2026-11-25T04:59:59Z');
    let answer!: (value: unknown) => void;
    postWith.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    fireEvent.click(report());
    await tick(1_000);
    expect(asksForMoney()).toBe(false);
    expect(screen.getByRole('button', { name: 'Đang gửi…' })).toBeTruthy();
    await act(async () => { answer({ order: order({ status: 'transfer_reported' }) }); });
    expect(screen.getByRole('heading', { level: 1, name: 'Đã ghi nhận, đang chờ xác nhận' })).toBeTruthy();
  });

  it('who has already paid still reports, with the note, even when the account is no longer known', async () => {
    current = order({ transfer: null });
    await openAt('2026-11-26T05:00:00Z');
    expect(text()).not.toContain('Bạn chưa cần chuyển');
    fireEvent.click(screen.getByRole('button', { name: 'Lỡ ghi sai hoặc thiếu nội dung?' }));
    fireEvent.change(screen.getByLabelText('Ghi chú cho admin'), { target: { value: 'chuyển hôm qua' } });
    fireEvent.click(report());
    await tick(0);
    expect(posts).toEqual([{ path: `${ORDER_PATH}/report-transfer`, body: { note: 'chuyển hôm qua' } }]);
  });

  it('a hidden tab whose timer was held back: turns on coming back, even when the read fails', async () => {
    await openAt('2026-11-25T04:00:00Z');
    readError = apiError(503, 'down');
    vi.setSystemTime(new Date('2026-11-25T06:00:00Z'));
    expect(asksForMoney()).toBe(true);
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(0); });
    expect(asksForMoney()).toBe(false);
  });

  it('a clock set back a moment while the page waits: still turns, with no reply from the server', async () => {
    await openAt('2026-11-25T04:59:00Z');
    readError = apiError(503, 'down');
    vi.setSystemTime(new Date('2026-11-25T04:58:59.990Z'));
    await tick(60_000);
    expect(asksForMoney()).toBe(true);
    await tick(10);
    expect(asksForMoney()).toBe(false);
  });

  it('no pay_by: never past due', async () => {
    current = order({ pay_by: null });
    await openAt('2027-01-01T00:00:00Z');
    expect(text()).not.toContain('hết thời gian giữ lúc');
    expect(text()).toContain('0123 4567 89');
  });

  it('a hold longer than a browser timer can wait does not turn early', async () => {
    await openAt('2026-10-01T05:00:00Z');
    await tick(54 * 24 * 3_600_000);
    expect(asksForMoney()).toBe(true);
    await tick(24 * 3_600_000);
    expect(asksForMoney()).toBe(false);
  });

  it.each(['transfer_reported', 'needs_info', 'confirmed', 'expired', 'cancelled'])('%s is not this screen, whatever pay_by says', async (status) => {
    current = order({ status });
    await openAt('2026-11-28T05:00:00Z');
    expect(text()).not.toContain('Đơn đã hết thời gian giữ lúc');
  });
});

describe('/enroll/[orderCode] support CTA (S-057)', () => {
  it.each([
    'awaiting_transfer',
    'transfer_reported',
    'needs_info',
    'confirmed',
    'expired',
    'cancelled',
  ] as const)('renders "Hỏi về đơn này" pointing to /contact in status %s', async (status) => {
    current = order({ status, transfer: status === 'confirmed' ? null : order().transfer });
    await mount();
    expect(screen.getByRole('link', { name: 'Hỏi về đơn này' }).getAttribute('href')).toBe('/contact');
  });

  it('hides "Hỏi về đơn này" when liveHref("/contact") returns null', async () => {
    const originalLiveHref = learnerSections.liveHref;
    const spy = vi.spyOn(learnerSections, 'liveHref').mockImplementation((link) => (
      link.href === '/contact' ? null : originalLiveHref(link)
    ));
    try {
      await mount();
      expect(spy).toHaveBeenCalledWith({ href: '/contact', today: null });
      expect(screen.queryByRole('link', { name: 'Hỏi về đơn này' })).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('/enroll/[orderCode] errors and accounts', () => {
  it('404 order_not_found on read and on action preserves normalized order code on /account/orders?khong-tim-thay=<code>', async () => {
    readError = apiError(404, { error_code: 'order_not_found' });
    await mount();
    expect(replace).toHaveBeenCalledWith(`/account/orders?khong-tim-thay=${CODE}`);

    cleanup();
    replace.mockClear();
    readError = null;
    postErrors[`${ORDER_PATH}/report-transfer`] = apiError(404, { error_code: 'order_not_found' });
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Tôi đã chuyển khoản' }));
    await settle();
    expect(replace).toHaveBeenCalledWith(`/account/orders?khong-tim-thay=${CODE}`);
  });

  it('404 with malformed, Vietnamese, or phone-number route code omits the khong-tim-thay value', async () => {
    for (const badCode of ['GOI 0912345678', 'AVER-TIẾNGV', '0912345678', 'AVER-000001']) {
      cleanup();
      replace.mockClear();
      getWith.mockImplementationOnce(async (path: string) => {
        reads.push(path);
        throw apiError(404, { error_code: 'order_not_found' });
      });
      render(<EnrollOrderPage code={badCode} />);
      await settle();
      expect(replace).toHaveBeenCalledWith('/account/orders?khong-tim-thay');
    }
  });

  it('another failure shows an error with "Thử lại", never a screen', async () => {
    readError = apiError(503, { error_code: 'orders_unavailable' });
    await mount();
    expect(screen.getByText('Chưa tải được đơn đăng ký')).toBeTruthy();
    readError = null;
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await settle();
    expect(screen.getByRole('heading', { level: 1, name: `Chuyển khoản cho đơn ${CODE}` })).toBeTruthy();
  });

  describe('ENROLL-ORDER-ERROR-REASSURE-1 (D-320): load-error screen', () => {
    const REASSURE = /Trang chỉ chưa tải được, đơn của bạn không bị ảnh hưởng\. Nếu bạn đã chuyển khoản, đừng chuyển lại: chúng tôi đối chiếu khoản chuyển theo mã đơn\./;

    async function mountWithCode(rawCode: string) {
      getWith.mockImplementationOnce(async (path: string) => {
        reads.push(path);
        throw apiError(503, { error_code: 'orders_unavailable' });
      });
      const view = render(<EnrollOrderPage code={rawCode} />);
      await settle();
      return view;
    }

    it('503 on a lowercase URL code: shows the normalized code, the reassurance, a contact button and a retry that reads again', async () => {
      await mountWithCode('aver7k2qxm');
      expect(screen.getByText('Chưa tải được đơn đăng ký')).toBeTruthy();
      expect(screen.getByText('Mã đơn: AVER-7K2QXM')).toBeTruthy();
      expect(screen.getByText(/Kết nối có thể đang chập chờn\./)).toBeTruthy();
      expect(screen.getByText(REASSURE, { exact: false })).toBeTruthy();
      expect(screen.getByText('Cần trao đổi về đơn AVER-7K2QXM? Ghi kèm mã đơn khi gửi câu hỏi.')).toBeTruthy();
      expect(screen.getByRole('link', { name: 'Hỏi về đơn này' }).getAttribute('href')).toBe('/contact');
      expect(screen.getByRole('link', { name: '‹ Đơn đăng ký của tôi' }).getAttribute('href')).toBe('/account/orders');
      expect(reads).toEqual(['/api/enrollment-orders/aver7k2qxm']);

      const readsBefore = reads.length;
      fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
      await settle();
      expect(reads.length).toBe(readsBefore + 1);
    });

    it('503 on a garbage URL code: no "Mã đơn" line, still the reassurance and the contact button with the generic sentence', async () => {
      await mountWithCode('GOI 0912345678');
      expect(screen.queryByText(/Mã đơn:/)).toBeNull();
      expect(screen.getByText(REASSURE, { exact: false })).toBeTruthy();
      expect(screen.getByText('Ghi kèm mã đơn khi gửi câu hỏi.')).toBeTruthy();
      expect(screen.queryByText(/Cần trao đổi về đơn/)).toBeNull();
      expect(screen.getByRole('link', { name: 'Hỏi về đơn này' }).getAttribute('href')).toBe('/contact');
    });

    it('503 with letters the code never uses (0/O/1/I/L) shows no "Mã đơn" line', async () => {
      for (const badCode of ['AVER-0O1ILL', 'AVER-7K2QX', 'AVER-7K2QXM9']) {
        cleanup();
        await mountWithCode(badCode);
        expect(screen.queryByText(/Mã đơn:/)).toBeNull();
      }
    });

    it('no contact button or sentence when liveHref("/contact") returns null; the reassurance and retry stay', async () => {
      const originalLiveHref = learnerSections.liveHref;
      const spy = vi.spyOn(learnerSections, 'liveHref').mockImplementation((link) => (
        link.href === '/contact' ? null : originalLiveHref(link)
      ));
      try {
        await mountWithCode('aver7k2qxm');
        expect(screen.queryByRole('link', { name: 'Hỏi về đơn này' })).toBeNull();
        expect(screen.queryByText(/Ghi kèm mã đơn khi gửi câu hỏi/)).toBeNull();
        expect(screen.getByText(REASSURE, { exact: false })).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
      } finally {
        spy.mockRestore();
      }
    });

    it('404 still goes to the not-found page and does not show the error screen', async () => {
      readError = apiError(404, { error_code: 'order_not_found' });
      await mount();
      expect(replace).toHaveBeenCalledWith(`/account/orders?khong-tim-thay=${CODE}`);
      expect(screen.queryByText(REASSURE, { exact: false })).toBeNull();
    });
  });

  it('aborts a pending transfer report when another account takes over', async () => {
    const view = await mount();
    postWith.mockImplementationOnce(() => new Promise(() => {}));
    fireEvent.click(screen.getByRole('button', { name: 'Tôi đã chuyển khoản' }));
    const signal = postWith.mock.calls.at(-1)?.[3]?.signal;
    expect(signal?.aborted).toBe(false);
    auth.value = { status: 'signed-in', user: { id: 'B', email: 'b@x.test' } };
    view.rerender(<EnrollOrderPage code={CODE} />);
    expect(signal?.aborted).toBe(true);
    await settle();
  });

  it('a session switch drops the order in the same render; signed out → /login', async () => {
    const view = await mount();
    expect(screen.getByText(`Ghi đúng nội dung chuyển khoản: ${CODE}`)).toBeTruthy();
    getWith.mockImplementationOnce(async (path: string) => { reads.push(path); return new Promise(() => {}); });
    auth.value = { status: 'signed-in', user: { id: 'B', email: 'b@x.test' } };
    view.rerender(<EnrollOrderPage code={CODE} />);
    expect(screen.queryByText(`Ghi đúng nội dung chuyển khoản: ${CODE}`)).toBeNull();
    auth.value = { status: 'signed-out', user: null };
    view.rerender(<EnrollOrderPage code={CODE} />);
    await settle();
    expect(replace).toHaveBeenCalledWith('/login');
  });
});

describe('D-286 ENROLL-AFTER-TRANSFER-CONTACT-1 on /enroll/[orderCode]', () => {
  it('attaches contactRows inside the existing "Hỗ trợ đơn đăng ký" block without adding a new block', async () => {
    render(
      <EnrollOrderPage
        code={CODE}
        contact={{
          email: 'hotro@averlearning.com',
          phone: '0901 234 567',
          zalo: 'https://zalo.me/aver',
          reply_hours: '8:00–22:00',
        }}
      />,
    );
    await settle();

    const blocks = screen.getAllByRole('region', { name: 'Hỗ trợ đơn đăng ký' });
    expect(blocks).toHaveLength(1);
    const support = within(blocks[0]);
    expect(support.getByText(new RegExp(`Cần trao đổi về đơn ${CODE}`))).toBeTruthy();
    expect(support.getByRole('link', { name: 'hotro@averlearning.com' }).getAttribute('href')).toBe('mailto:hotro@averlearning.com');
    expect(support.getByRole('link', { name: '0901 234 567' }).getAttribute('href')).toBe('tel:0901234567');
    expect(support.getByRole('link', { name: 'https://zalo.me/aver' }).getAttribute('href')).toBe('https://zalo.me/aver');
    expect(support.getByText('8:00–22:00')).toBeTruthy();
    expect(support.getByRole('link', { name: 'Hỏi về đơn này' }).getAttribute('href')).toBe('/contact');
  });

  it('WaitingScreen shows labeled confirm_sla and office_hours when present and hides null values', async () => {
    current = order({ status: 'transfer_reported', transfer_reported_at: '2026-11-23T06:00:00Z' });
    const view = render(
      <EnrollOrderPage
        code={CODE}
        enroll={{ confirm_sla: 'trong 12 giờ', office_hours: '8:00–22:00' }}
      />,
    );
    await settle();
    expect(screen.getByText('Thời gian xác nhận: trong 12 giờ · Giờ làm việc: 8:00–22:00.')).toBeTruthy();

    view.rerender(<EnrollOrderPage code={CODE} enroll={{ confirm_sla: 'trong 12 giờ', office_hours: null }} />);
    expect(screen.getByText('Thời gian xác nhận: trong 12 giờ.')).toBeTruthy();
    expect(screen.queryByText(/Giờ làm việc:/)).toBeNull();

    view.rerender(<EnrollOrderPage code={CODE} enroll={{ confirm_sla: null, office_hours: null }} />);
    expect(screen.queryByText(/Thời gian xác nhận:/)).toBeNull();
    expect(screen.queryByText(/Giờ làm việc:/)).toBeNull();
  });

  it('server Page passes getSiteInfo down and degrades to emptySiteInfo (hidden) on read error', async () => {
    current = order({ status: 'transfer_reported', transfer_reported_at: '2026-11-23T06:00:00Z' });
    siteInfoMock.fn.mockRejectedValueOnce(new Error('site-info down'));

    const failElement = await OrderRoutePage({ params: Promise.resolve({ orderCode: CODE }) });
    render(failElement);
    await settle();
    expect(screen.queryByText(/Thời gian xác nhận:/)).toBeNull();
    expect(screen.queryByText(/Giờ làm việc:/)).toBeNull();
    expect(document.querySelector('[data-channel]')).toBeNull();
    cleanup();

    siteInfoMock.fn.mockResolvedValueOnce({
      ...emptySiteInfo(),
      contact: { email: 'support@averlearning.com', phone: null, zalo: null, reply_hours: null },
      enroll: { confirm_sla: 'trong 12 giờ', office_hours: '8:00–22:00', escalate_after: null },
    });
    const okElement = await OrderRoutePage({ params: Promise.resolve({ orderCode: CODE }) });
    render(okElement);
    await settle();
    expect(screen.getByText('Thời gian xác nhận: trong 12 giờ · Giờ làm việc: 8:00–22:00.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'support@averlearning.com' }).getAttribute('href')).toBe('mailto:support@averlearning.com');
  });
});

describe('/enroll/[orderCode] left inside the app and opened again (item 940)', () => {
  const page = (mode: 'visible' | 'hidden') => <Activity mode={mode}><EnrollOrderPage code={CODE} /></Activity>;

  it('does not repeat the old "vừa đổi trạng thái" notice', async () => {
    const view = render(page('visible'));
    await settle();
    current = order({ status: 'expired' });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await settle();
    expect(screen.getByText('Đơn đăng ký này vừa đổi trạng thái. Trang đã cập nhật.')).toBeTruthy();
    view.rerender(page('hidden'));
    await settle();
    view.rerender(page('visible'));
    await settle();
    expect(screen.queryByText('Đang tải đơn đăng ký…')).toBeNull();
    expect(screen.queryByText('Đơn đăng ký này vừa đổi trạng thái. Trang đã cập nhật.')).toBeNull();
  });

  it('a report cut off by leaving does not leave the buttons locked', async () => {
    postWith.mockImplementationOnce((_path, _body, _headers, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const view = render(page('visible'));
    await settle();
    const report = () => screen.getByRole('button', { name: /đã chuyển|Đang/ }) as HTMLButtonElement;
    fireEvent.click(report());
    await settle();
    expect(report().disabled || report().getAttribute('aria-busy') === 'true' || report().getAttribute('aria-disabled') === 'true').toBe(true);
    view.rerender(page('hidden'));
    await settle();
    view.rerender(page('visible'));
    await settle();
    fireEvent.click(report());
    await settle();
    expect(postWith).toHaveBeenCalledTimes(2);
  });
});
