// ADMINIA-0074 G09-T14 / D-278 (ADMIN-EXTEND-GRANT-EXTRA-1 part 1):
// "Gia hạn {khoá}" button next to "Thu hồi {khoá}" in Khoá và quyền.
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

const UID = '10000000-0000-0000-0000-000000000001';
const UID2 = '30000000-0000-0000-0000-000000000003';
const SID = '20000000-0000-0000-0000-000000000002';
const E1 = 'e1000000-0000-4000-8000-000000000001';
const E_EXPIRED = 'e9000000-0000-4000-8000-000000000009';
const U = `u-${UID}`;
const U2 = `u-${UID2}`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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

const detail = (extra: Record<string, unknown> = {}) => ({
  ref: U,
  canonical_ref: U,
  summary,
  sources_failed: [],
  student_id: SID,
  account: { user_id: UID, role: 'student', is_active: true },
  ...extra,
});

let accessItems: Record<string, unknown>[] = [];
const api = { getWith: vi.fn(), post: vi.fn(), patch: vi.fn(), deleteWith: vi.fn() };

function makeHttpError(status: number, errorCode: string, message: string) {
  const err = new Error(message) as Error & {
    status: number;
    code: string;
    detail: { error_code: string; message: string };
  };
  err.status = status;
  err.code = errorCode;
  err.detail = { error_code: errorCode, message };
  return err;
}

beforeEach(() => {
  nav.search = 'tab=khoa-va-quyen';
  accessItems = [
    {
      entitlement_id: E1,
      product_slug: 'c1-repractice',
      course_code: 'C1',
      title: 'Course 1 luyện lại',
      short_title: 'Course 1',
      kind: 'repractice',
      state: 'active',
      expires_at: '2026-12-25T10:00:00Z',
    },
    {
      entitlement_id: null,
      product_slug: null,
      course_code: 'C3',
      title: 'Lớp mã cũ',
      short_title: null,
      kind: 'class',
      state: 'active',
      expires_at: null,
    },
  ];
  api.getWith.mockReset().mockImplementation((path: string) => {
    if (path === `/admin/users/${UID}/access`) {
      return Promise.resolve({ items: accessItems });
    }
    if (path === `/admin/users/${UID2}/access`) {
      return Promise.resolve({ items: [] });
    }
    if (path === `/admin/learners/${U2}`) {
      return Promise.resolve(
        detail({
          ref: U2,
          canonical_ref: U2,
          account: { user_id: UID2, role: 'student', is_active: true },
          summary: { ...summary, name: 'Trần Bảo' },
        }),
      );
    }
    return Promise.resolve(detail());
  });
  api.post.mockReset();
  Object.assign(window, { api });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ADMIN-EXTEND-GRANT-EXTRA-1 part 1: nút "Gia hạn {khoá}" (D-278)', () => {
  it('renders "Gia hạn {khoá}" next to "Thu hồi {khoá}", validates bounds 0 / 3651 / <3-char reason before sending, sends exact {days, reason}, formats BOTH dates in VN timezone, and refetches access on success', async () => {
    // Choose timestamps at 18:30Z and 20:00Z so UTC day differs from Asia/Ho_Chi_Minh (+07:00) day!
    // 2099-01-17T18:30:00Z -> 18/01/2099 01:30 VN
    // 2099-01-09T20:00:00Z -> 10/01/2099 03:00 VN
    api.post.mockImplementation(async (path: string, body: { days: number; reason: string }) => {
      if (path === `/admin/entitlements/${E1}/extend`) {
        // Update canonical server access list so we can verify UI updates via refetch
        accessItems = [
          ...accessItems,
          {
            entitlement_id: 'e2000000-0000-4000-8000-000000000002',
            product_slug: 'c2-online',
            course_code: 'C2',
            title: 'Course 2 Online',
            short_title: 'Course 2',
            kind: 'online',
            state: 'active',
            expires_at: '2099-02-01T00:00:00Z',
          },
        ];
        return {
          status: 'extended',
          entitlement: {
            id: E1,
            user_id: UID,
            product_id: 'p1',
            course_id: 'c1',
            source: 'admin_grant',
            status: 'active',
            expires_at: '2099-01-17T18:30:00Z',
            credits_expire_at: '2099-01-09T20:00:00Z',
            review_mode: 'ai_instant',
            revoked_at: null,
          },
          echoedBody: body,
        };
      }
      return { status: 'ok' };
    });

    render(<AdminLearnerProfile learnerRef={U} />);
    const zone = await screen.findByRole('region', { name: 'Vùng nguy hiểm' });
    const extendBtn = await within(zone).findByRole('button', { name: 'Gia hạn Course 1' });
    const revokeBtn = within(zone).getByRole('button', { name: 'Thu hồi Course 1' });
    expect(extendBtn.parentElement).toBe(revokeBtn.parentElement);
    // Legacy code without entitlement_id gets neither Gia hạn nor Thu hồi
    expect(within(zone).queryByRole('button', { name: /Gia hạn Lớp mã cũ/ })).toBeNull();

    fireEvent.click(extendBtn);
    const dialog = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
    const daysInput = within(dialog).getByRole('textbox', { name: /Số ngày gia hạn/ }) as HTMLInputElement;
    const reasonInput = within(dialog).getByRole('textbox', { name: /Lý do/ }) as HTMLTextAreaElement;
    expect(daysInput.value).toBe('30');

    // Out-of-bounds: days = 0 blocked before sending
    fireEvent.change(daysInput, { target: { value: '0' } });
    fireEvent.change(reasonInput, { target: { value: 'Học viên đóng phí gia hạn' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gia hạn quyền' }));
    expect(within(dialog).getByRole('alert').textContent).toMatch(/từ 1 đến 3\.650/);
    expect(api.post).not.toHaveBeenCalled();

    // Out-of-bounds: days = 3651 blocked before sending
    fireEvent.change(daysInput, { target: { value: '3651' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gia hạn quyền' }));
    expect(within(dialog).getByRole('alert').textContent).toBe('Thời hạn tối đa 3.650 ngày.');
    expect(api.post).not.toHaveBeenCalled();

    // Out-of-bounds: 2-character reason blocked before sending
    fireEvent.change(daysInput, { target: { value: '14' } });
    fireEvent.change(reasonInput, { target: { value: '  ab  ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gia hạn quyền' }));
    expect(within(dialog).getByRole('alert').textContent).toBe('Lý do cần ít nhất 3 ký tự.');
    expect(api.post).not.toHaveBeenCalled();

    // Valid submission: days = 14, reason trimmed
    fireEvent.change(reasonInput, { target: { value: '  Gia hạn chuyển khoản trực tiếp  ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gia hạn quyền' }));

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Gia hạn quyền học' })).toBeNull());
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith(`/admin/entitlements/${E1}/extend`, {
      days: 14,
      reason: 'Gia hạn chuyển khoản trực tiếp',
      request_key: expect.stringMatching(UUID_RE),
    });

    // Banner includes BOTH expires_at (18/01/2099 VN, NOT 17/01 UTC) and credits_expire_at (10/01/2099 VN, NOT 09/01 UTC)
    const status = await screen.findByText(/Đã gia hạn Course 1 thêm 14 ngày, hết hạn 18\/01\/2099 \(giờ VN\)\./);
    expect(status.textContent).toContain('Hạn dùng lượt tới 10/01/2099 (giờ VN)');
    expect(status.textContent).not.toContain('vẫn hết hạn ngày');

    // Canonical refetch occurred (both /access and /admin/learners/{ref}) and rendered Course 2 from refetched /access
    expect(api.getWith.mock.calls.filter(([p]) => p === `/admin/users/${UID}/access`).length).toBe(2);
    expect(api.getWith.mock.calls.filter(([p]) => p === `/admin/learners/${U}`).length).toBe(2);
    expect(await within(zone).findByRole('button', { name: 'Gia hạn Course 2' })).toBeTruthy();
  });

  it('displays exact server messages for all three 409 refusals and 422 note_contains_contact without closing or refetching as success', async () => {
    const serverErrors = [
      makeHttpError(409, 'entitlement_revoked', 'Quyền học đã bị thu hồi, không gia hạn được.'),
      makeHttpError(409, 'entitlement_no_expiry', 'Quyền học này không có hạn, không cần gia hạn.'),
      makeHttpError(409, 'entitlement_credits_closed', 'Lượt của quyền học này đã đóng sổ: hãy cấp một quyền học mới.'),
      makeHttpError(422, 'note_contains_contact', 'Lý do không được chứa email hay số điện thoại. Chỉ ghi lý do nghiệp vụ.'),
    ];
    for (const err of serverErrors) {
      api.post.mockRejectedValueOnce(err);
    }

    render(<AdminLearnerProfile learnerRef={U} />);
    const zone = await screen.findByRole('region', { name: 'Vùng nguy hiểm' });
    fireEvent.click(await within(zone).findByRole('button', { name: 'Gia hạn Course 1' }));

    const dialog = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Lý do/ }), {
      target: { value: 'Gia hạn theo yêu cầu học viên' },
    });

    for (const err of serverErrors) {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Gia hạn quyền' }));
      await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe(err.message));
      expect(screen.getByRole('dialog', { name: 'Gia hạn quyền học' })).toBeTruthy();
      expect(screen.queryByText(/Đã gia hạn Course 1/)).toBeNull();
    }
    expect(api.post).toHaveBeenCalledTimes(4);
    expect(api.getWith.mock.calls.filter(([p]) => p === `/admin/users/${UID}/access`).length).toBe(1);
  });

  it('offers "Gia hạn {khoá}" for a long-expired entitlement and appends the past credits_expire_at warning in VN timezone when credits remain expired', async () => {
    accessItems = [
      {
        entitlement_id: E_EXPIRED,
        product_slug: 'c1-repractice',
        course_code: 'C1',
        title: 'Course 1 luyện lại',
        short_title: 'Course 1',
        kind: 'repractice',
        state: 'expired',
        expires_at: '2020-05-01T00:00:00Z',
      },
    ];
    // Server extends expires_at = now + 30d (future), while credits_expire_at = old + 30d = 2020-05-31T19:00:00Z (01/06/2020 VN, still in the past!)
    api.post.mockImplementation(async () => {
      accessItems = [
        {
          ...accessItems[0],
          state: 'active',
          expires_at: '2099-03-15T18:00:00Z',
        },
      ];
      return {
        status: 'extended',
        entitlement: {
          id: E_EXPIRED,
          user_id: UID,
          product_id: 'p1',
          course_id: 'c1',
          source: 'enrollment_order',
          status: 'active',
          expires_at: '2099-03-15T18:00:00Z', // 16/03/2099 01:00 VN
          credits_expire_at: '2020-05-31T19:00:00Z', // 01/06/2020 02:00 VN (past!)
          review_mode: 'ai_instant',
          revoked_at: null,
        },
      };
    });

    render(<AdminLearnerProfile learnerRef={U} />);
    const zone = await screen.findByRole('region', { name: 'Vùng nguy hiểm' });
    const extendBtn = await within(zone).findByRole('button', { name: 'Gia hạn Course 1' });
    // Before extending, expired entitlement is not revocable
    expect(within(zone).queryByRole('button', { name: 'Thu hồi Course 1' })).toBeNull();

    fireEvent.click(extendBtn);
    const dialog = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Lý do/ }), {
      target: { value: 'Mở lại quyền học sau kỳ nghỉ' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gia hạn quyền' }));

    const status = await screen.findByText(/Đã gia hạn Course 1 thêm 30 ngày, hết hạn 16\/03\/2099 \(giờ VN\)\./);
    expect(status.textContent).toContain(
      'Lượt của quyền này vẫn hết hạn ngày 01/06/2020; gia hạn thêm hoặc cấp lượt mới',
    );

    // After refetch, Course 1 is now active so "Thu hồi Course 1" appears too
    expect(await within(zone).findByRole('button', { name: 'Thu hồi Course 1' })).toBeTruthy();
  });

  it('closes an open extend dialog on learner A -> B switch and drops late responses from A', async () => {
    let resolveExtend: (val: unknown) => void = () => {};
    api.post.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveExtend = resolve;
        }),
    );

    const view = render(<AdminLearnerProfile learnerRef={U} />);
    const zone = await screen.findByRole('region', { name: 'Vùng nguy hiểm' });
    fireEvent.click(await within(zone).findByRole('button', { name: 'Gia hạn Course 1' }));

    const dialog = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Lý do/ }), {
      target: { value: 'Gia hạn cho Minh Anh' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gia hạn quyền' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(`/admin/entitlements/${E1}/extend`, {
      days: 30,
      reason: 'Gia hạn cho Minh Anh',
      request_key: expect.stringMatching(UUID_RE),
    }));

    // Switch to learner B while A's extend request is still in-flight
    view.rerender(<AdminLearnerProfile learnerRef={U2} />);
    await screen.findByText(/Trần Bảo/, { selector: '.lp-crumb' });
    expect(screen.queryByRole('dialog', { name: 'Gia hạn quyền học' })).toBeNull();

    resolveExtend({
      status: 'extended',
      entitlement: {
        id: E1,
        user_id: UID,
        product_id: 'p1',
        course_id: 'c1',
        source: 'admin_grant',
        status: 'active',
        expires_at: '2099-01-17T18:30:00Z',
        credits_expire_at: '2099-01-17T18:30:00Z',
        review_mode: 'ai_instant',
        revoked_at: null,
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/Đã gia hạn Course 1/)).toBeNull();
  });

  it('reuses the same request_key on retry after a network error, locks double-click while busy, treats replay as success, and generates a new key after reopening', async () => {
    window.sessionStorage.clear();
    let resolveFirst: (val: unknown) => void = () => {};
    api.post.mockImplementationOnce(
      () => new Promise((resolve) => { resolveFirst = resolve; }),
    );

    render(<AdminLearnerProfile learnerRef={U} />);
    const zone = await screen.findByRole('region', { name: 'Vùng nguy hiểm' });
    fireEvent.click(await within(zone).findByRole('button', { name: 'Gia hạn Course 1' }));

    let dialog = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Lý do/ }), {
      target: { value: 'Thử gửi lại' },
    });
    const submitBtn = within(dialog).getByRole('button', { name: 'Gia hạn quyền' }) as HTMLButtonElement;
    fireEvent.click(submitBtn);
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    expect(submitBtn.disabled).toBe(true);
    fireEvent.click(submitBtn);
    expect(api.post).toHaveBeenCalledTimes(1);

    const firstKey = api.post.mock.calls[0][1].request_key as string;
    expect(firstKey).toMatch(UUID_RE);

    // Reject attempt 1 with a network error -> dialog closes with unconfirmed hold carrying firstKey
    resolveFirst(Promise.reject(new TypeError('Failed to fetch')));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Gia hạn quyền học' })).toBeNull());
    await within(zone).findByText(/vừa gửi chưa rõ kết quả/);

    // Reopen and deliberately resend -> MUST reuse exact firstKey and treat 'replay' as success
    api.post.mockResolvedValueOnce({
      status: 'replay',
      entitlement: {
        id: E1,
        user_id: UID,
        product_id: 'p1',
        course_id: 'c1',
        source: 'admin_grant',
        status: 'active',
        expires_at: '2099-01-17T18:30:00Z',
        credits_expire_at: '2099-01-17T18:30:00Z',
        review_mode: 'ai_instant',
        revoked_at: null,
      },
    });
    fireEvent.click(within(zone).getByRole('button', { name: 'Gia hạn Course 1' }));
    dialog = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
    fireEvent.click(within(within(dialog).getByRole('alert', { name: 'Lần gia hạn trước chưa rõ kết quả' })).getByRole('checkbox'));
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Lý do/ }), {
      target: { value: 'Thử gửi lại' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gia hạn quyền' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));
    expect(api.post.mock.calls[1][1].request_key).toBe(firstKey);
    await screen.findByText(/Đã gia hạn Course 1 thêm 30 ngày/);

    // Reopening after confirmed replay generates a fresh UUID request_key
    api.post.mockResolvedValueOnce({
      status: 'extended',
      entitlement: {
        id: E1,
        user_id: UID,
        product_id: 'p1',
        course_id: 'c1',
        source: 'admin_grant',
        status: 'active',
        expires_at: '2099-02-16T18:30:00Z',
        credits_expire_at: '2099-02-16T18:30:00Z',
        review_mode: 'ai_instant',
        revoked_at: null,
      },
    });
    fireEvent.click(await within(zone).findByRole('button', { name: 'Gia hạn Course 1' }));
    dialog = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Lý do/ }), {
      target: { value: 'Gia hạn mới' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gia hạn quyền' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(3));
    const thirdKey = api.post.mock.calls[2][1].request_key as string;
    expect(thirdKey).toMatch(UUID_RE);
    expect(thirdKey).not.toBe(firstKey);
  });

  it('prefills submitted days and reason when reopening an unconfirmed hold, and keeps the hold on 409 request_key_conflict instead of generating a new key', async () => {
    window.sessionStorage.clear();
    api.post.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    render(<AdminLearnerProfile learnerRef={U} />);
    const zone = await screen.findByRole('region', { name: 'Vùng nguy hiểm' });
    fireEvent.click(await within(zone).findByRole('button', { name: 'Gia hạn Course 1' }));

    let dialog = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Số ngày gia hạn/ }), {
      target: { value: '21' },
    });
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Lý do/ }), {
      target: { value: 'Lý do ban đầu' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gia hạn quyền' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Gia hạn quyền học' })).toBeNull());
    await within(zone).findByText(/vừa gửi chưa rõ kết quả/);
    const firstKey = api.post.mock.calls[0][1].request_key as string;

    // Reopen: days and reason are restored verbatim from the uncertain send.
    fireEvent.click(within(zone).getByRole('button', { name: 'Gia hạn Course 1' }));
    dialog = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
    const daysInput = within(dialog).getByRole('textbox', { name: /Số ngày gia hạn/ }) as HTMLInputElement;
    const reasonInput = within(dialog).getByRole('textbox', { name: /Lý do/ }) as HTMLTextAreaElement;
    expect(daysInput.value).toBe('21');
    expect(reasonInput.value).toBe('Lý do ban đầu');

    // Edit reason and hit 409 request_key_conflict -> hold must stay, key must NOT reset, access reloads.
    api.post.mockRejectedValueOnce(makeHttpError(409, 'request_key_conflict', 'Mã yêu cầu này đã dùng cho một thao tác khác.'));
    const readsBefore = api.getWith.mock.calls.filter(([p]) => p === `/admin/users/${UID}/access`).length;
    fireEvent.click(within(within(dialog).getByRole('alert', { name: 'Lần gia hạn trước chưa rõ kết quả' })).getByRole('checkbox'));
    fireEvent.change(reasonInput, { target: { value: 'Lý do đã sửa' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gia hạn quyền' }));

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Gia hạn quyền học' })).toBeNull());
    expect(await screen.findByText('Yêu cầu trước đã được ghi nhận, vui lòng tải lại.')).toBeTruthy();
    expect(api.post.mock.calls[1][1].request_key).toBe(firstKey);
    await waitFor(() =>
      expect(api.getWith.mock.calls.filter(([p]) => p === `/admin/users/${UID}/access`).length).toBeGreaterThan(readsBefore),
    );
    // Hold is still active after reopening, keeping firstKey and the original payload.
    expect(await within(zone).findByText(/vừa gửi chưa rõ kết quả/)).toBeTruthy();
    expect(window.sessionStorage.length).toBeGreaterThan(0);
    fireEvent.click(within(zone).getByRole('button', { name: 'Gia hạn Course 1' }));
    dialog = screen.getByRole('dialog', { name: 'Gia hạn quyền học' });
    expect((within(dialog).getByRole('textbox', { name: /Số ngày gia hạn/ }) as HTMLInputElement).value).toBe('21');
    expect((within(dialog).getByRole('textbox', { name: /Lý do/ }) as HTMLTextAreaElement).value).toBe('Lý do ban đầu');
  });
});
