// ADMIN-GRANT-ONLINE-COURSE-1 (D-382): "Cấp khoá online" on the learner
// profile (Khoá và quyền). One request_key per dialog, kept across Gửi lại and
// MFA; inputs locked after the first send; a replay is "Đã cấp từ trước"; a
// second grant of a course already held is confirmed with a warning; access
// is read again before the button comes back.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ search: 'tab=khoa-va-quyen', push: vi.fn(), replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/learners/x',
  useSearchParams: () => new URLSearchParams(nav.search),
  useRouter: () => ({ push: nav.push, replace: nav.replace }),
}));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1' }) }));

import { AdminLearnerProfile } from '@/app/(authed-admin)/(learners)/admin/learners/[ref]/admin-learner-profile';
import { resetLiveHeldGrants } from '@/lib/admin-online-grant-model.mjs';

const UID = '10000000-0000-0000-0000-000000000001';
const SID = '20000000-0000-0000-0000-000000000002';
const P_ONLINE = 'p1000000-0000-4000-8000-000000000001';
const P_CLASS = 'p2000000-0000-4000-8000-000000000002';
const P_ARCHIVED = 'p3000000-0000-4000-8000-000000000003';
const U = `u-${UID}`;

const summary = {
  name: 'Nguyễn Minh Anh',
  cohorts: [],
  courses: null,
  status: { level: 'ok', reasons: [] },
  goal: { target_band: null, exam_date: null, source: 'none' },
  overdue: { count: 0, latest_title: null },
  recent_bands: { writing: [], speaking: [] },
  last_active_at: null,
  latest_note: null,
};
const detail = { ref: U, canonical_ref: U, summary, sources_failed: [], student_id: SID,
  account: { user_id: UID, role: 'student', is_active: true } };

const productItems = [
  { id: P_ONLINE, course_id: 'c1', slug: 'ielts-65', kind: 'online', title: 'IELTS 6.5 online', short_title: 'IELTS 6.5',
    status: 'open', access_days: 90, ai_credits: 40, review_mode: 'ai_instant', archived_at: null },
  { id: P_CLASS, course_id: 'c2', slug: 'lop-toi', kind: 'class', title: 'Lớp tối', status: 'closed', access_days: 60,
    ai_credits: 20, review_mode: 'teacher_review', archived_at: null },
  { id: P_ARCHIVED, course_id: 'c3', slug: 'cu', kind: 'online', title: 'Khoá cũ đã lưu trữ', status: 'closed',
    access_days: 30, ai_credits: 10, review_mode: 'ai_instant', archived_at: '2026-11-01T00:00:00Z' },
];
const heldOnline = { entitlement_id: 'e1000000-0000-4000-8000-000000000001', product_slug: 'ielts-65', course_code: 'O1',
  title: 'IELTS 6.5 online', short_title: 'IELTS 6.5', kind: 'online', state: 'active', expires_at: '2027-01-30T10:00:00Z' };

let accessBody: Record<string, unknown> = { items: [], events: [] };
let accessGate: Promise<void> | null = null;
const api = { getWith: vi.fn(), post: vi.fn(), patch: vi.fn(), deleteWith: vi.fn() };
const accessReads = () => api.getWith.mock.calls.filter(([p]) => p === `/admin/users/${UID}/access`).length;
const grantCalls = () => api.post.mock.calls.filter(([p]) => p === '/admin/entitlements');

function httpError(status: number, code: string, message: string) {
  return Object.assign(new Error(message), { status, code, detail: { code, message } });
}

beforeEach(() => {
  accessBody = { items: [], events: [] };
  accessGate = null;
  api.getWith.mockReset().mockImplementation(async (path: string) => {
    if (path === `/admin/users/${UID}/access`) {
      if (accessGate) await accessGate;
      return accessBody;
    }
    if (path === '/admin/course-products') return { items: productItems };
    return detail;
  });
  api.post.mockReset();
  Object.assign(window, { api });
  window.sessionStorage.clear();
  resetLiveHeldGrants(); // a fresh page per test
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function openGrant() {
  const section = await screen.findByRole('region', { name: 'Cấp khoá' });
  fireEvent.click(await within(section).findByRole('button', { name: 'Cấp khoá online' }));
  const dialog = screen.getByRole('dialog', { name: 'Cấp khoá online' });
  const course = await within(dialog).findByRole('combobox', { name: /Khoá/ }) as HTMLSelectElement;
  return {
    section,
    dialog,
    course,
    days: within(dialog).getByRole('textbox', { name: /Số ngày/ }) as HTMLInputElement,
    credits: within(dialog).getByRole('textbox', { name: /Số lượt/ }) as HTMLInputElement,
    reason: within(dialog).getByRole('textbox', { name: /Lý do/ }) as HTMLTextAreaElement,
  };
}

async function fillAndConfirm(f: Awaited<ReturnType<typeof openGrant>>, reason = 'Chuyển khoản tay đơn AVER-0042') {
  fireEvent.change(f.course, { target: { value: P_ONLINE } });
  fireEvent.change(f.reason, { target: { value: reason } });
  fireEvent.click(within(f.dialog).getByRole('button', { name: 'Tiếp tục' }));
  return within(f.dialog).getByRole('status', { name: 'Xác nhận cấp khoá' });
}

describe('ADMIN-GRANT-ONLINE-COURSE-1 (D-382)', () => {
  it('lists every non-archived course, prefills its days and credits, sends the exact body and reloads access before the button returns', async () => {
    render(<AdminLearnerProfile learnerRef={U} />);
    const f = await openGrant();
    const labels = Array.from(f.course.options).map((o) => o.textContent);
    expect(labels).toEqual(['Chọn khoá…', 'IELTS 6.5 (online)', 'Lớp tối (lớp, đóng bán)']);

    fireEvent.change(f.course, { target: { value: P_ONLINE } });
    expect(f.days.value).toBe('90');
    expect(f.credits.value).toBe('40');

    fireEvent.change(f.reason, { target: { value: 'Gọi 0912 345 678' } });
    fireEvent.click(within(f.dialog).getByRole('button', { name: 'Tiếp tục' }));
    expect(within(f.dialog).getByRole('alert').textContent)
      .toBe('Lý do không được chứa email hay số điện thoại. Chỉ ghi lý do nghiệp vụ.');
    expect(grantCalls()).toHaveLength(0);

    fireEvent.change(f.reason, { target: { value: 'Chuyển khoản tay đơn AVER-0042' } });
    fireEvent.click(within(f.dialog).getByRole('button', { name: 'Tiếp tục' }));
    const confirm = within(f.dialog).getByRole('status', { name: 'Xác nhận cấp khoá' });
    expect(confirm.textContent).toContain('Cấp “IELTS 6.5” cho Nguyễn Minh Anh: 90 ngày, 40 lượt.');
    expect(confirm.textContent).toContain('Từ 50 lượt trở xuống không cần mã hai bước.');
    expect(confirm.textContent).not.toContain('quyền còn hạn');

    let release!: () => void;
    const readsBefore = accessReads();
    api.post.mockResolvedValue({ status: 'granted', entitlement: { id: 'e-new' } });
    accessGate = new Promise((r) => { release = r; });
    fireEvent.click(within(f.dialog).getByRole('button', { name: 'Cấp khoá' }));

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Cấp khoá online' })).toBeNull());
    const [, body] = grantCalls()[0];
    expect(body).toEqual({
      user_id: UID, product_id: P_ONLINE, days: 90, credits: 40, review_mode: 'ai_instant',
      reason: 'Chuyển khoản tay đơn AVER-0042', request_key: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(await screen.findByText('Đã cấp “IELTS 6.5” cho Nguyễn Minh Anh.')).toBeTruthy();
    // Access is read again; the button waits for it.
    await waitFor(() => expect(accessReads()).toBeGreaterThan(readsBefore));
    expect(within(f.section).queryByRole('button', { name: 'Cấp khoá online' })).toBeNull();
    release();
    expect(await within(f.section).findByRole('button', { name: 'Cấp khoá online' })).toBeTruthy();
  });

  it('a replay is shown as "Đã cấp từ trước", not as an error', async () => {
    render(<AdminLearnerProfile learnerRef={U} />);
    const f = await openGrant();
    await fillAndConfirm(f);
    api.post.mockResolvedValue({ status: 'replay', entitlement: { id: 'e-old' } });
    fireEvent.click(within(f.dialog).getByRole('button', { name: 'Cấp khoá' }));
    expect(await screen.findByText(/^Đã cấp từ trước: “IELTS 6\.5” cho Nguyễn Minh Anh/)).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'Cấp khoá online' })).toBeNull();
  });

  it('a course already held: the confirm warns there will be 2 entitlements plus N credits, and still lets it send', async () => {
    accessBody = { items: [heldOnline], events: [] };
    render(<AdminLearnerProfile learnerRef={U} />);
    const f = await openGrant();
    const confirm = await fillAndConfirm(f);
    expect(confirm.textContent).toContain('Học viên đang có 1 quyền còn hạn của khoá này. Cấp tiếp thì sẽ có 2 quyền, cộng thêm 40 lượt.');
    api.post.mockResolvedValue({ status: 'granted', entitlement: { id: 'e-2' } });
    fireEvent.click(within(f.dialog).getByRole('button', { name: 'Cấp khoá' }));
    await waitFor(() => expect(grantCalls()).toHaveLength(1));
  });

  it('after a lost answer every input is locked; Gửi lại and the MFA step-up resend the same key and body; a new dialog has a new key', async () => {
    render(<AdminLearnerProfile learnerRef={U} />);
    const f = await openGrant();
    fireEvent.change(f.course, { target: { value: P_ONLINE } });
    fireEvent.change(f.credits, { target: { value: '60' } });
    fireEvent.change(f.reason, { target: { value: 'Cấp bù khoá online' } });
    fireEvent.click(within(f.dialog).getByRole('button', { name: 'Tiếp tục' }));
    expect(within(f.dialog).getByRole('status', { name: 'Xác nhận cấp khoá' }).textContent)
      .toContain('Trên 50 lượt nên cần nhập mã hai bước trước khi cấp.');

    api.post
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(httpError(403, 'step_up_required', 'Cần xác minh'))
      .mockRejectedValueOnce(httpError(503, 'admin_unavailable', 'Chưa lưu được. Vui lòng thử lại.'));
    fireEvent.click(within(f.dialog).getByRole('button', { name: 'Cấp khoá' }));
    await waitFor(() => expect(within(f.dialog).getByRole('alert').textContent).toContain('Chưa rõ đã cấp hay chưa.'));
    for (const input of [f.course, f.days, f.credits, f.reason]) expect(input.disabled).toBe(true);
    expect(within(f.dialog).queryByRole('button', { name: 'Quay lại' })).toBeNull();

    fireEvent.click(within(f.dialog).getByRole('button', { name: 'Gửi lại' }));
    await waitFor(() => expect(within(f.dialog).getByRole('alert').textContent).toMatch(/cần xác minh mã hai bước/));
    fireEvent.click(within(f.dialog).getByRole('button', { name: 'Gửi lại' }));
    await waitFor(() => expect(within(f.dialog).getByRole('alert').textContent)
      .toContain('Chưa lưu được. Vui lòng thử lại.'));
    expect(f.reason.value).toBe('Cấp bù khoá online');

    const calls = grantCalls();
    expect(calls).toHaveLength(3);
    for (const [, body] of calls) expect(body).toEqual(calls[0][1]);
    expect(calls[0][1]).toMatchObject({ credits: 60, product_id: P_ONLINE });
    const firstKey = (calls[0][1] as { request_key: string }).request_key;

    // Closing while the outcome is unknown reads access again. That read still shows nothing new
    // (the first write may not have committed yet), so the request is held: the button reopens
    // it locked with the same key and body, never a new key.
    const footerClose = (dialog: HTMLElement) =>
      within(dialog).getAllByRole('button', { name: 'Đóng' }).find((b) => b.textContent === 'Đóng')!;
    const readsBefore = accessReads();
    fireEvent.click(footerClose(f.dialog));
    await waitFor(() => expect(accessReads()).toBeGreaterThan(readsBefore));
    const section = await screen.findByRole('region', { name: 'Cấp khoá' });
    expect((await within(section).findByText(/Yêu cầu cấp “IELTS 6\.5” chưa rõ kết quả/)).textContent)
      .toContain('không cấp trùng');
    const g = await openGrant();
    expect(within(g.dialog).getByRole('alert').textContent)
      .toBe('Yêu cầu cấp này đã gửi nhưng chưa rõ kết quả. Gửi lại dùng đúng mã yêu cầu cũ nên không cấp trùng.');
    expect(g.course.value).toBe(P_ONLINE);
    expect(g.credits.value).toBe('60');
    expect(g.reason.value).toBe('Cấp bù khoá online');
    for (const input of [g.course, g.days, g.credits, g.reason]) expect(input.disabled).toBe(true);
    expect(within(g.dialog).queryByRole('button', { name: 'Tiếp tục' })).toBeNull();
    api.post.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fireEvent.click(within(g.dialog).getByRole('button', { name: 'Gửi lại' }));
    await waitFor(() => expect(grantCalls()).toHaveLength(4));
    expect(grantCalls()[3][1]).toEqual(calls[0][1]);

    // Dropping the held request takes a deliberate tick; only then does a new dialog get a new key.
    const drop = within(g.dialog).getByRole('button', { name: 'Bỏ yêu cầu này' }) as HTMLButtonElement;
    expect(drop.disabled).toBe(true);
    fireEvent.click(within(g.dialog).getByRole('checkbox'));
    fireEvent.click(drop);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Cấp khoá online' })).toBeNull());
    const h = await openGrant();
    expect(h.reason.value).toBe('');
    expect(h.reason.disabled).toBe(false);
    await fillAndConfirm(h);
    api.post.mockResolvedValueOnce({ status: 'granted', entitlement: { id: 'e-3' } });
    fireEvent.click(within(h.dialog).getByRole('button', { name: 'Cấp khoá' }));
    await waitFor(() => expect(grantCalls()).toHaveLength(5));
    expect((grantCalls()[4][1] as { request_key: string }).request_key).not.toBe(firstKey);
  });

  it('another grant of the same course showing up does not end the hold: reopening still offers the locked body and the original key until the server answers it', async () => {
    render(<AdminLearnerProfile learnerRef={U} />);
    const f = await openGrant();
    await fillAndConfirm(f);
    api.post.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fireEvent.click(within(f.dialog).getByRole('button', { name: 'Cấp khoá' }));
    await waitFor(() => expect(within(f.dialog).getByRole('alert').textContent).toContain('Chưa rõ đã cấp hay chưa.'));
    const first = grantCalls()[0][1] as { request_key: string };
    // An unrelated grant of the same product becomes visible while A's result is still unknown.
    accessBody = { items: [heldOnline], events: [] };
    fireEvent.click(within(f.dialog).getAllByRole('button', { name: 'Đóng' }).find((b) => b.textContent === 'Đóng')!);
    const section = await screen.findByRole('region', { name: 'Cấp khoá' });
    const notice = await within(section).findByText(/Yêu cầu cấp “IELTS 6\.5” chưa rõ kết quả/);
    expect(notice.textContent).toContain('nhưng chưa chắc là của yêu cầu đó');

    const g = await openGrant();
    expect(g.reason.value).toBe('Chuyển khoản tay đơn AVER-0042');
    for (const input of [g.course, g.days, g.credits, g.reason]) expect(input.disabled).toBe(true);
    // The server answers A's own key: a replay ends the hold as "Đã cấp từ trước".
    api.post.mockResolvedValueOnce({ status: 'replay', entitlement: { id: 'e-a' } });
    fireEvent.click(within(g.dialog).getByRole('button', { name: 'Gửi lại' }));
    await waitFor(() => expect(grantCalls()).toHaveLength(2));
    expect(grantCalls()[1][1]).toEqual(first);
    expect(await screen.findByText(/^Đã cấp từ trước: “IELTS 6\.5”/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Cấp khoá online' })).toBeNull());

    // Only now does a new dialog start fresh with its own key.
    const h = await openGrant();
    expect(h.reason.value).toBe('');
    expect(h.reason.disabled).toBe(false);
    await fillAndConfirm(h);
    api.post.mockResolvedValueOnce({ status: 'granted', entitlement: { id: 'e-b' } });
    fireEvent.click(within(h.dialog).getByRole('button', { name: 'Cấp khoá' }));
    await waitFor(() => expect(grantCalls()).toHaveLength(3));
    expect((grantCalls()[2][1] as { request_key: string }).request_key).not.toBe(first.request_key);
  });

  it('the request is held before it is sent: leaving the tab while the answer is pending and coming back resumes the same body and key', async () => {
    const first = render(<AdminLearnerProfile learnerRef={U} />);
    const f = await openGrant();
    await fillAndConfirm(f);
    let answer!: (value: unknown) => void;
    api.post.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    fireEvent.click(within(f.dialog).getByRole('button', { name: 'Cấp khoá' }));
    await waitFor(() => expect(grantCalls()).toHaveLength(1));
    const sentBody = grantCalls()[0][1];
    // Switching to another profile tab unmounts Khoá và quyền while the answer is still pending.
    first.unmount();
    render(<AdminLearnerProfile learnerRef={U} />);
    const section = await screen.findByRole('region', { name: 'Cấp khoá' });
    expect(await within(section).findByText(/Yêu cầu cấp “IELTS 6\.5” chưa rõ kết quả/)).toBeTruthy();
    const g = await openGrant();
    for (const input of [g.course, g.days, g.credits, g.reason]) expect(input.disabled).toBe(true);
    expect(g.reason.value).toBe('Chuyển khoản tay đơn AVER-0042');
    api.post.mockResolvedValueOnce({ status: 'replay', entitlement: { id: 'e-a' } });
    fireEvent.click(within(g.dialog).getByRole('button', { name: 'Gửi lại' }));
    await waitFor(() => expect(grantCalls()).toHaveLength(2));
    expect(grantCalls()[1][1]).toEqual(sentBody);
    expect(await screen.findByText(/^Đã cấp từ trước: “IELTS 6\.5”/)).toBeTruthy();
    // The first, late answer arrives after the hold was already released: nothing comes back.
    answer({ status: 'granted', entitlement: { id: 'e-a' } });
    await waitFor(() => expect(within(section).queryByText(/chưa rõ kết quả/)).toBeNull());
  });

  it('storage refuses the write: leaving the tab while the answer is pending keeps the same key, says a reload would lose it, and the answer still releases it', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
    const first = render(<AdminLearnerProfile learnerRef={U} />);
    const f = await openGrant();
    await fillAndConfirm(f);
    let answer!: (value: unknown) => void;
    api.post.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    fireEvent.click(within(f.dialog).getByRole('button', { name: 'Cấp khoá' }));
    await waitFor(() => expect(grantCalls()).toHaveLength(1));
    const sentBody = grantCalls()[0][1];
    expect(window.sessionStorage.length).toBe(0);
    first.unmount();
    render(<AdminLearnerProfile learnerRef={U} />);
    const section = await screen.findByRole('region', { name: 'Cấp khoá' });
    const notice = await within(section).findByText(/Yêu cầu cấp “IELTS 6\.5” chưa rõ kết quả/);
    expect(notice.textContent).toContain('tải lại trang sẽ mất mã yêu cầu');
    const g = await openGrant();
    for (const input of [g.course, g.days, g.credits, g.reason]) expect(input.disabled).toBe(true);
    fireEvent.click(within(g.dialog).getAllByRole('button', { name: 'Đóng' }).find((b) => b.textContent === 'Đóng')!);
    // The pending answer arrives: the hold is released even though storage never had it.
    answer({ status: 'granted', entitlement: { id: 'e-a' } });
    await waitFor(() => expect(within(section).queryByText(/chưa rõ kết quả/)).toBeNull());
    const h = await openGrant();
    expect(h.reason.disabled).toBe(false);
    await fillAndConfirm(h);
    api.post.mockResolvedValueOnce({ status: 'granted', entitlement: { id: 'e-b' } });
    fireEvent.click(within(h.dialog).getByRole('button', { name: 'Cấp khoá' }));
    await waitFor(() => expect(grantCalls()).toHaveLength(2));
    expect((grantCalls()[1][1] as { request_key: string }).request_key).not.toBe((sentBody as { request_key: string }).request_key);
  });

  it('a late answer to a discarded request does not clear the request held since: B keeps its locked body and key', async () => {
    const first = render(<AdminLearnerProfile learnerRef={U} />);
    const f = await openGrant();
    await fillAndConfirm(f, 'Yêu cầu A');
    let answerA!: (value: unknown) => void;
    api.post.mockImplementationOnce(() => new Promise((resolve) => { answerA = resolve; }));
    fireEvent.click(within(f.dialog).getByRole('button', { name: 'Cấp khoá' }));
    await waitFor(() => expect(grantCalls()).toHaveLength(1));
    const keyA = (grantCalls()[0][1] as { request_key: string }).request_key;
    first.unmount();

    // Back on the tab: A is resumed; the admin deliberately drops it and sends B, whose answer is lost.
    const second = render(<AdminLearnerProfile learnerRef={U} />);
    const g = await openGrant();
    fireEvent.click(within(g.dialog).getByRole('checkbox'));
    fireEvent.click(within(g.dialog).getByRole('button', { name: 'Bỏ yêu cầu này' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Cấp khoá online' })).toBeNull());
    const h = await openGrant();
    await fillAndConfirm(h, 'Yêu cầu B');
    api.post.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fireEvent.click(within(h.dialog).getByRole('button', { name: 'Cấp khoá' }));
    await waitFor(() => expect(within(h.dialog).getByRole('alert').textContent).toContain('Chưa rõ đã cấp hay chưa.'));
    const bodyB = grantCalls()[1][1] as { request_key: string };
    expect(bodyB.request_key).not.toBe(keyA);
    fireEvent.click(within(h.dialog).getAllByRole('button', { name: 'Đóng' }).find((b) => b.textContent === 'Đóng')!);

    // A's late confirmation arrives, then the admin leaves the tab and comes back.
    answerA({ status: 'granted', entitlement: { id: 'e-a' } });
    await new Promise((r) => setTimeout(r, 0));
    second.unmount();
    render(<AdminLearnerProfile learnerRef={U} />);
    const section = await screen.findByRole('region', { name: 'Cấp khoá' });
    expect(await within(section).findByText(/chưa rõ kết quả/)).toBeTruthy();
    const again = await openGrant();
    expect(again.reason.value).toBe('Yêu cầu B');
    for (const input of [again.course, again.days, again.credits, again.reason]) expect(input.disabled).toBe(true);
    api.post.mockResolvedValueOnce({ status: 'replay', entitlement: { id: 'e-b' } });
    fireEvent.click(within(again.dialog).getByRole('button', { name: 'Gửi lại' }));
    await waitFor(() => expect(grantCalls()).toHaveLength(3));
    expect(grantCalls()[2][1]).toEqual(bodyB);
  });

  it.each([
    [409, 'request_key_conflict', 'Mã yêu cầu này đã dùng cho một thao tác khác. Tải lại trang rồi làm lại.'],
    [422, 'note_contains_contact', 'Lý do không được chứa email hay số điện thoại. Chỉ ghi lý do nghiệp vụ.'],
  ])('a %i refusal shows the server sentence, keeps what was typed and offers no resend', async (status, code, message) => {
    render(<AdminLearnerProfile learnerRef={U} />);
    const f = await openGrant();
    await fillAndConfirm(f);
    api.post.mockRejectedValueOnce(httpError(status, code, message));
    fireEvent.click(within(f.dialog).getByRole('button', { name: 'Cấp khoá' }));
    await waitFor(() => expect(within(f.dialog).getByRole('alert').textContent)
      .toBe(`${message} Muốn sửa thì đóng hộp này rồi mở lại.`));
    expect(f.course.value).toBe(P_ONLINE);
    expect(f.days.value).toBe('90');
    expect(f.reason.value).toBe('Chuyển khoản tay đơn AVER-0042');
    expect(within(f.dialog).queryByRole('button', { name: 'Gửi lại' })).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Cấp khoá online' })).toBeTruthy();
    // A refusal granted nothing: the next dialog starts empty with its own key.
    fireEvent.click(within(f.dialog).getAllByRole('button', { name: 'Đóng' }).find((b) => b.textContent === 'Đóng')!);
    const g = await openGrant();
    expect(g.reason.value).toBe('');
    expect(g.reason.disabled).toBe(false);
  });
});
