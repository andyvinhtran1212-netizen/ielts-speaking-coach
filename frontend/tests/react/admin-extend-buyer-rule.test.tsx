// ADMIN-EXTEND-BUYER-RULE-1 (D-379): the extend dialog of Khoá và quyền follows
// the buyer rule "mỗi khoá được gia hạn một lần, tối đa 14 ngày" for an online
// course: 14 days by default, a warning (never a block) past 14 days or once
// already extended, "Đã gia hạn N lần" on the tab, and after an unknown outcome
// the access is read again before the dialog can open again.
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
import { resetLiveUnconfirmed } from '@/lib/admin-extend-rule-model.mjs';

const UID = '10000000-0000-0000-0000-000000000001';
const SID = '20000000-0000-0000-0000-000000000002';
const E_ONLINE = 'e2000000-0000-4000-8000-000000000002';
const E_OLD = 'e3000000-0000-4000-8000-000000000003';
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

const onlineItem = { entitlement_id: E_ONLINE, product_slug: 'ielts-65', course_code: 'O1', title: 'IELTS 6.5 online',
  short_title: 'IELTS 6.5', kind: 'online', state: 'active', expires_at: '2027-01-30T10:00:00Z' };

let accessBody: Record<string, unknown> = { items: [onlineItem], events: [] };
let accessGate: Promise<void> | null = null;
const api = { getWith: vi.fn(), post: vi.fn(), patch: vi.fn(), deleteWith: vi.fn() };
const accessReads = () => api.getWith.mock.calls.filter(([p]) => p === `/admin/users/${UID}/access`).length;

beforeEach(() => {
  accessBody = { items: [onlineItem], events: [] };
  accessGate = null;
  api.getWith.mockReset().mockImplementation(async (path: string) => {
    if (path.includes('/ai-cost')) {
      return { window_days: 30, total_usd: 0, unpriced_calls: 0, by_feature: [] };
    }
    if (path === `/admin/users/${UID}/access`) {
      if (accessGate) await accessGate;
      return accessBody;
    }
    return detail;
  });
  api.post.mockReset();
  Object.assign(window, { api });
  window.sessionStorage.clear();
  resetLiveUnconfirmed(); // a fresh page per test
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function openDialog(title = 'IELTS 6.5') {
  render(<AdminLearnerProfile learnerRef={U} />);
  const zone = await screen.findByRole('region', { name: 'Vùng nguy hiểm' });
  fireEvent.click(await within(zone).findByRole('button', { name: `Gia hạn ${title}` }));
  const dialog = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
  return {
    zone,
    dialog,
    days: within(dialog).getByRole('textbox', { name: /Số ngày gia hạn/ }) as HTMLInputElement,
    reason: within(dialog).getByRole('textbox', { name: /Lý do/ }) as HTMLTextAreaElement,
    submit: within(dialog).getByRole('button', { name: 'Gia hạn quyền' }) as HTMLButtonElement,
  };
}

const warning = (dialog: HTMLElement) => within(dialog).queryByRole('status', { name: 'Lưu ý luật người mua' });

describe('ADMIN-EXTEND-BUYER-RULE-1 (D-379)', () => {
  it('online course: 14 days by default, no reason filled in, no warning at 14, a warning at 15 that keeps the button on', async () => {
    const { dialog, days, reason, submit } = await openDialog();
    expect(days.value).toBe('14');
    expect(reason.value).toBe('');
    expect(warning(dialog)).toBeNull();

    fireEvent.change(days, { target: { value: '15' } });
    const box = warning(dialog)!;
    expect(box.textContent).toContain('Luật người mua: mỗi lần gia hạn tối đa 14 ngày; bạn đang nhập 15 ngày.');
    expect(box.textContent).toContain('Bạn vẫn gia hạn được nếu có lý do riêng.');
    // No carried-over credits: the description names only this course's credits.
    expect(dialog.textContent).toContain('Lượt của khoá này được cộng 15 ngày.');
    expect(dialog.textContent).not.toContain('lượt bảo lưu');
    expect(submit.disabled).toBe(false);

    api.post.mockResolvedValue({ status: 'extended', entitlement: { id: E_ONLINE, expires_at: '2027-02-14T10:00:00Z',
      credits_expire_at: '2027-02-14T10:00:00Z' } });
    fireEvent.change(reason, { target: { value: 'Học viên ốm, có giấy' } });
    fireEvent.click(submit);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(`/admin/entitlements/${E_ONLINE}/extend`,
      { days: 15, reason: 'Học viên ốm, có giấy', request_key: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i) }));
  });

  it('already extended once: the tab says so, the dialog warns with date and reason and still sends', async () => {
    accessBody = { items: [onlineItem], events: [
      { entitlement_id: E_ONLINE, action: 'extend', actor_id: 'admin-1', actor_kind: 'admin', before: null, after: null,
        reason: 'Đi thi', at: '2026-12-12T03:00:00Z' },
      { entitlement_id: E_ONLINE, action: 'grant', actor_id: null, actor_kind: 'system', before: null, after: null,
        reason: null, at: '2026-12-01T03:00:00Z' },
      { entitlement_id: E_OLD, action: 'extend', actor_id: 'admin-1', actor_kind: 'admin', before: null, after: null,
        reason: 'Khoá cũ', at: '2026-11-01T03:00:00Z' },
    ] };
    const { zone, dialog, days, submit } = await openDialog();
    expect(within(zone).getByText('IELTS 6.5: Đã gia hạn 1 lần')).toBeTruthy();
    expect(days.value).toBe('14');
    const box = warning(dialog)!;
    expect(box.textContent).toContain('Khoá này đã gia hạn 1 lần, lần gần nhất ngày 12/12/2026, lý do: “Đi thi”.');
    expect(box.textContent).toContain('Bạn vẫn gia hạn được nếu có lý do riêng.');
    expect(submit.disabled).toBe(false);
  });

  it('the dialog names the course once: no "khoá “Khoá …”" when the title already says Khoá', async () => {
    accessBody = { items: [{ ...onlineItem, short_title: 'Khoá Ngữ pháp nền tảng' }], events: [] };
    const { dialog } = await openDialog('Khoá Ngữ pháp nền tảng');
    expect(dialog.textContent).toContain('Gia hạn quyền vào Khoá Ngữ pháp nền tảng cho Nguyễn Minh Anh.');
    expect(dialog.textContent).not.toMatch(/khoá\s*“?Khoá/i);
    cleanup();
    accessBody = { items: [onlineItem], events: [] };
    const second = await openDialog();
    expect(second.dialog.textContent).toContain('Gia hạn quyền vào khoá IELTS 6.5 cho Nguyễn Minh Anh.');
  });

  it('the tab no longer says the course part or AI cost is pending; it renders Chi phí AI', async () => {
    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByRole('region', { name: 'Vùng nguy hiểm' });
    expect(screen.queryByText(/Chưa mở phần khoá học/)).toBeNull();
    expect(screen.queryByText(/G04/)).toBeNull();
    expect(screen.queryByText('Chi phí AI của học viên sẽ hiện ở đây khi có API chi phí.')).toBeNull();
    expect(screen.getByRole('region', { name: 'Chi phí AI' })).toBeTruthy();
  });

  it('carried-over credits: the description says they keep their own expiry', async () => {
    accessBody = { items: [{ ...onlineItem, credits: { balance: 8, usable_from: null, usable_until: null,
      carry_balance: 3, carry_expires_at: '2027-01-05T10:00:00Z' } }], events: [] };
    const { dialog } = await openDialog();
    expect(dialog.textContent).toContain('Lượt của khoá này được cộng 14 ngày; lượt bảo lưu từ khoá trước giữ hạn cũ.');
  });

  it('a repractice entitlement keeps 30 days and no buyer-rule warning', async () => {
    accessBody = { items: [{ ...onlineItem, kind: 'repractice', short_title: 'Course 1' }], events: [] };
    const { dialog, days } = await openDialog('Course 1');
    expect(days.value).toBe('30');
    fireEvent.change(days, { target: { value: '60' } });
    expect(warning(dialog)).toBeNull();
  });

  it('a network error closes the dialog, reads access again, and keeps the keyed hold on an unrelated change until replay confirms the same key', async () => {
    const { zone, reason, submit } = await openDialog();
    expect(accessReads()).toBe(1);
    let release: () => void = () => {};
    accessGate = new Promise<void>((resolve) => { release = resolve; });
    // Another change landed on the server (no matching request_key in /access events).
    accessBody = { items: [{ ...onlineItem, expires_at: '2027-02-28T10:00:00Z' }], events: [{ entitlement_id: E_ONLINE, action: 'extend', actor_id: 'admin-2',
      actor_kind: 'admin', before: null, after: null, reason: 'Thay đổi khác', at: '2026-12-20T03:00:00Z' }] };
    api.post.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fireEvent.change(reason, { target: { value: 'Học viên ốm' } });
    fireEvent.click(submit);

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Gia hạn quyền học' })).toBeNull());
    expect(await screen.findByText(/Chưa rõ đã gia hạn IELTS 6\.5 hay chưa: Không kết nối được máy chủ\./)).toBeTruthy();
    await waitFor(() => expect(accessReads()).toBe(2));
    // While the access read is pending there is nothing to press.
    expect(within(zone).queryByRole('button', { name: 'Gia hạn IELTS 6.5' })).toBeNull();

    release();
    const again = await within(zone).findByRole('button', { name: 'Gia hạn IELTS 6.5' });
    expect(within(zone).getByText('IELTS 6.5: Đã gia hạn 1 lần')).toBeTruthy();
    fireEvent.click(again);
    const dialog = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
    expect(warning(dialog)!.textContent).toContain('Khoá này đã gia hạn 1 lần');
    // Unrelated change without matching request_key MUST keep the hold and original payload of A.
    const hold = within(dialog).getByRole('alert', { name: 'Lần gia hạn trước chưa rõ kết quả' });
    const firstCall = api.post.mock.calls[0][1] as { days: number; reason: string; request_key: string };
    expect((within(dialog).getByRole('textbox', { name: /Số ngày gia hạn/ }) as HTMLInputElement).value).toBe(String(firstCall.days));
    expect((within(dialog).getByRole('textbox', { name: /Lý do/ }) as HTMLTextAreaElement).value).toBe(firstCall.reason);

    // Replaying the same request_key clears the hold.
    api.post.mockResolvedValueOnce({ status: 'replay', entitlement: { id: E_ONLINE, expires_at: '2027-02-13T10:00:00Z',
      credits_expire_at: '2027-02-13T10:00:00Z' } });
    fireEvent.click(within(hold).getByRole('checkbox'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gia hạn quyền' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));
    expect(api.post.mock.calls[1][1]).toEqual(firstCall);
    await waitFor(() => expect(window.sessionStorage.length).toBe(0));
  });

  it('a lost answer followed by a read that still shows the old state is held as unconfirmed, not offered as a plain retry', async () => {
    const { zone, reason, submit } = await openDialog();
    // The first POST times out on the client while the server has not committed yet:
    // the recovery read answers the unchanged state (no extend event, same expiry).
    api.post.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fireEvent.change(reason, { target: { value: 'Học viên ốm' } });
    fireEvent.click(submit);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Gia hạn quyền học' })).toBeNull());
    await waitFor(() => expect(accessReads()).toBe(2));

    const notice = await within(zone).findByText(/IELTS 6\.5: Lần gia hạn 14 ngày vừa gửi chưa rõ kết quả/);
    expect(notice.textContent).toContain('chỉ gia hạn lại khi chắc lần trước không được ghi');

    fireEvent.click(within(zone).getByRole('button', { name: 'Gia hạn IELTS 6.5' }));
    let dialog = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
    const hold = within(dialog).getByRole('alert', { name: 'Lần gia hạn trước chưa rõ kết quả' });
    const again = within(dialog).getByRole('button', { name: 'Gia hạn quyền' }) as HTMLButtonElement;
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Lý do/ }), { target: { value: 'Học viên ốm' } });
    expect(again.disabled).toBe(true);
    fireEvent.click(again);
    expect(api.post).toHaveBeenCalledTimes(1);
    // Only a deliberate tick sends again.
    fireEvent.click(within(hold).getByRole('checkbox'));
    expect(again.disabled).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Huỷ' }));

    // A later read with an unrelated change (no request_key) keeps the hold; matching request_key clears it.
    const firstKey = (api.post.mock.calls[0][1] as { request_key: string }).request_key;
    accessBody = { items: [{ ...onlineItem, expires_at: '2027-02-13T10:00:00Z' }], events: [{ entitlement_id: E_ONLINE,
      action: 'extend', actor_id: 'admin-1', actor_kind: 'admin', before: null, after: null, reason: 'Khác',
      at: '2026-12-20T03:00:00Z' }] };
    fireEvent.click(within(zone).getByRole('button', { name: 'Kiểm tra lại' }));
    await waitFor(() => expect(accessReads()).toBe(3));
    expect(within(zone).getByText(/vừa gửi chưa rõ kết quả/)).toBeTruthy();

    accessBody = { items: [{ ...onlineItem, expires_at: '2027-02-13T10:00:00Z' }], events: [{ entitlement_id: E_ONLINE,
      action: 'extend', actor_id: 'admin-1', actor_kind: 'admin', before: null, after: null, reason: 'Học viên ốm',
      at: '2026-12-20T03:00:00Z', request_key: firstKey }] };
    fireEvent.click(within(zone).getByRole('button', { name: 'Kiểm tra lại' }));
    await waitFor(() => expect(accessReads()).toBe(4));
    expect(await within(zone).findByText('IELTS 6.5: Đã gia hạn 1 lần')).toBeTruthy();
    expect(within(zone).queryByText(/vừa gửi chưa rõ kết quả/)).toBeNull();
    fireEvent.click(within(zone).getByRole('button', { name: 'Gia hạn IELTS 6.5' }));
    dialog = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
    expect(within(dialog).queryByRole('alert', { name: 'Lần gia hạn trước chưa rõ kết quả' })).toBeNull();
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('storage refuses the write: an unchanged read keeps the hold on the open tab and after a tab switch, and says a reload would lose it', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
    const { zone, reason, submit } = await openDialog();
    api.post.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fireEvent.change(reason, { target: { value: 'Học viên ốm' } });
    fireEvent.click(submit);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Gia hạn quyền học' })).toBeNull());
    // The recovery read shows the old state (no extend event, same expiry).
    await waitFor(() => expect(accessReads()).toBe(2));
    const notice = await within(zone).findByText(/IELTS 6\.5: Lần gia hạn 14 ngày vừa gửi chưa rõ kết quả/);
    expect(notice.textContent).toContain('tải lại trang sẽ mất nó');
    expect(window.sessionStorage.length).toBe(0);
    fireEvent.click(within(zone).getByRole('button', { name: 'Gia hạn IELTS 6.5' }));
    let dialog = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
    expect(within(dialog).getByRole('alert', { name: 'Lần gia hạn trước chưa rõ kết quả' })).toBeTruthy();
    expect((within(dialog).getByRole('button', { name: 'Gia hạn quyền' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Huỷ' }));

    // Kiểm tra lại with the state still unchanged keeps the hold.
    fireEvent.click(within(zone).getByRole('button', { name: 'Kiểm tra lại' }));
    await waitFor(() => expect(accessReads()).toBe(3));
    expect(within(zone).getByText(/vừa gửi chưa rõ kết quả/)).toBeTruthy();

    // A profile-tab switch (unmount, mount) on the same page keeps it too.
    cleanup();
    render(<AdminLearnerProfile learnerRef={U} />);
    const again = await screen.findByRole('region', { name: 'Vùng nguy hiểm' });
    await waitFor(() => expect(accessReads()).toBe(4));
    expect(await within(again).findByText(/vừa gửi chưa rõ kết quả/)).toBeTruthy();
    fireEvent.click(within(again).getByRole('button', { name: 'Gia hạn IELTS 6.5' }));
    dialog = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
    expect((within(dialog).getByRole('button', { name: 'Gia hạn quyền' }) as HTMLButtonElement).disabled).toBe(true);
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('the extension is held before it is sent: leaving the tab while the answer is pending keeps it unconfirmed after coming back', async () => {
    render(<AdminLearnerProfile learnerRef={U} />);
    const zone = await screen.findByRole('region', { name: 'Vùng nguy hiểm' });
    fireEvent.click(await within(zone).findByRole('button', { name: 'Gia hạn IELTS 6.5' }));
    const dialog = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
    let answer!: (value: unknown) => void;
    api.post.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Lý do/ }), { target: { value: 'Học viên ốm' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gia hạn quyền' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    // Switching to another profile tab unmounts Khoá và quyền; the access read still shows the old state.
    cleanup();
    render(<AdminLearnerProfile learnerRef={U} />);
    const again = await screen.findByRole('region', { name: 'Vùng nguy hiểm' });
    expect(await within(again).findByText(/IELTS 6\.5: Lần gia hạn 14 ngày vừa gửi chưa rõ kết quả/)).toBeTruthy();
    fireEvent.click(within(again).getByRole('button', { name: 'Gia hạn IELTS 6.5' }));
    const reopened = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
    expect(within(reopened).getByRole('alert', { name: 'Lần gia hạn trước chưa rõ kết quả' })).toBeTruthy();
    expect((within(reopened).getByRole('button', { name: 'Gia hạn quyền' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(reopened).getByRole('button', { name: 'Huỷ' }));

    // The late answer confirms the extension: the hold is released.
    answer({ status: 'extended', entitlement: { id: E_ONLINE, expires_at: '2027-02-13T10:00:00Z', credits_expire_at: '2027-02-13T10:00:00Z' } });
    await waitFor(() => expect(window.sessionStorage.length).toBe(0));
    fireEvent.click(within(again).getByRole('button', { name: 'Kiểm tra lại' }));
    await waitFor(() => expect(within(again).queryByText(/vừa gửi chưa rõ kết quả/)).toBeNull());
  });

  it('a late answer to an earlier send does not release the hold taken by a later send', async () => {
    const first = render(<AdminLearnerProfile learnerRef={U} />);
    let zone = await screen.findByRole('region', { name: 'Vùng nguy hiểm' });
    fireEvent.click(await within(zone).findByRole('button', { name: 'Gia hạn IELTS 6.5' }));
    let dialog = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
    let answerA!: (value: unknown) => void;
    api.post.mockImplementationOnce(() => new Promise((resolve) => { answerA = resolve; }));
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Lý do/ }), { target: { value: 'Lần A' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gia hạn quyền' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    first.unmount();

    // Back on the tab, still unconfirmed: the admin ticks and sends B, whose answer is lost.
    const second = render(<AdminLearnerProfile learnerRef={U} />);
    zone = await screen.findByRole('region', { name: 'Vùng nguy hiểm' });
    await within(zone).findByText(/vừa gửi chưa rõ kết quả/);
    fireEvent.click(within(zone).getByRole('button', { name: 'Gia hạn IELTS 6.5' }));
    dialog = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
    fireEvent.click(within(within(dialog).getByRole('alert', { name: 'Lần gia hạn trước chưa rõ kết quả' })).getByRole('checkbox'));
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Lý do/ }), { target: { value: 'Lần B' } });
    api.post.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gia hạn quyền' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Gia hạn quyền học' })).toBeNull());

    // A's late confirmation arrives; the admin leaves the tab and comes back (access still unchanged).
    answerA({ status: 'extended', entitlement: { id: E_ONLINE, expires_at: '2027-02-13T10:00:00Z', credits_expire_at: '2027-02-13T10:00:00Z' } });
    await new Promise((r) => setTimeout(r, 0));
    second.unmount();
    render(<AdminLearnerProfile learnerRef={U} />);
    zone = await screen.findByRole('region', { name: 'Vùng nguy hiểm' });
    expect(await within(zone).findByText(/vừa gửi chưa rõ kết quả/)).toBeTruthy();
    fireEvent.click(within(zone).getByRole('button', { name: 'Gia hạn IELTS 6.5' }));
    dialog = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
    expect((within(dialog).getByRole('button', { name: 'Gia hạn quyền' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('a 4xx refusal releases the hold and keeps the dialog', async () => {
    const { dialog, reason, submit, zone } = await openDialog();
    api.post.mockRejectedValueOnce(Object.assign(new Error('Quyền học đã bị thu hồi.'), { status: 409, code: 'entitlement_revoked' }));
    fireEvent.change(reason, { target: { value: 'Học viên ốm' } });
    fireEvent.click(submit);
    await waitFor(() => expect(within(dialog).getByRole('alert')).toBeTruthy());
    expect(window.sessionStorage.length).toBe(0);
    expect(within(zone).queryByText(/vừa gửi chưa rõ kết quả/)).toBeNull();
  });

  it('a 5xx is an unknown outcome too: closes and reads access again', async () => {
    const { reason, submit } = await openDialog();
    api.post.mockRejectedValueOnce(Object.assign(new Error('HTTP 502'), { status: 502 }));
    fireEvent.change(reason, { target: { value: 'Học viên ốm' } });
    fireEvent.click(submit);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Gia hạn quyền học' })).toBeNull());
    await waitFor(() => expect(accessReads()).toBe(2));
    expect(await screen.findByText(/Máy chủ đang gặp sự cố/)).toBeTruthy();
  });
});
