// ADMINIA-0074 G09-T29 / FR-09-054 / D-279 (ADMIN-EXTEND-GRANT-EXTRA-1 part 2):
// "Cấp thêm lượt…" button and dialog on the admin class detail page.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-grant-extra-1', email: 'admin@test.local', role: 'admin' }),
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

vi.mock('@/lib/admin-courses-api', () => ({
  getAdminCourses: vi.fn(async () => ({ courses: [] })),
}));

import { AdminClassDetail } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-detail';

const COHORT_ID = 'c0000000-0000-4000-8000-000000000001';
const U1 = '10000000-0000-4000-8000-000000000001';
const U2 = '10000000-0000-4000-8000-000000000002';
const U3 = '10000000-0000-4000-8000-000000000003';

const api = {
  get: vi.fn(),
  getWith: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
};

function makeHttpError(
  status: number,
  errorCode: string,
  message: string,
  extra: Record<string, unknown> = {},
) {
  const err = new Error(message) as Error & {
    status: number;
    code: string;
    reason?: string;
    detail: Record<string, unknown>;
  };
  err.status = status;
  err.code = errorCode;
  if (typeof extra.reason === 'string') err.reason = extra.reason;
  err.detail = { error_code: errorCode, code: errorCode, message, ...extra };
  return err;
}

beforeEach(() => {
  window.history.replaceState(null, '', `/admin/classes/${COHORT_ID}`);
  api.get.mockReset().mockImplementation(async (path: string) => {
    if (path.endsWith('/members')) {
      return {
        cohort: {
          id: COHORT_ID,
          name: 'Lớp IELTS 6.5 Tối',
          code_prefix: 'I65',
          description: null,
          course_id: null,
          is_active: true,
        },
        member_count: 4,
        members: [
          { student_id: 'st-1', student_code: 'HV01', name: 'Nguyễn Minh An', user_id: U1, sessions: 2, sessions_completed: 2, last_active: null, ai_cost_usd: 0.1 },
          { student_id: 'st-2', student_code: 'HV02', name: 'Trần Gia Bình', user_id: U2, sessions: 1, sessions_completed: 1, last_active: null, ai_cost_usd: 0.05 },
          { student_id: 'st-3', student_code: 'HV03', name: 'Phạm Thảo Chi', user_id: U3, sessions: 0, sessions_completed: 0, last_active: null, ai_cost_usd: 0 },
          { student_id: 'st-4', student_code: 'HV04', name: 'Lê Hoàng Dũng', user_id: null, sessions: null, sessions_completed: null, last_active: null, ai_cost_usd: null },
        ],
      };
    }
    if (path.endsWith('/repeat-errors')) return { cohort_id: COHORT_ID, window_days: 30, items: [] };
    if (path.endsWith('/lessons')) return { lessons: [] };
    if (path.endsWith('/progress')) return { students: [], degraded: [] };
    return {};
  });
  api.getWith.mockReset().mockImplementation((path: string) => api.get(path));
  api.post.mockReset();
  Object.defineProperty(window, 'api', { configurable: true, value: api });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
  window.history.replaceState(null, '', '/');
});

describe('ADMIN-EXTEND-GRANT-EXTRA-1 part 2: trang lớp "Cấp thêm lượt…" (D-279)', () => {
  it('grants extra credits to the whole class (omitting user_ids), shows metering note, and renders granted + skipped with roster names and Vietnamese labels', async () => {
    api.post.mockResolvedValueOnce({
      granted: [{ user_id: U1, entitlement_id: 'e-1', balance: 28 }],
      skipped: [
        { user_id: U2, reason: 'no_class_entitlement' },
        { user_id: U3, reason: 'not_usable' },
      ],
    });

    render(<AdminClassDetail cohortId={COHORT_ID} />);
    const openBtn = await screen.findByRole('button', { name: 'Cấp thêm lượt…' });
    expect(screen.getByText('Lượt chỉ bị trừ khi hệ thống bật tính lượt.')).toBeTruthy();

    fireEvent.click(openBtn);
    const dialog = screen.getByRole('dialog', { name: 'Cấp thêm lượt cho lớp' });
    expect(within(dialog).getByText(/Lượt chỉ bị trừ khi hệ thống bật tính lượt\./)).toBeTruthy();

    // Validate client bounds before confirm
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Số lượt cấp thêm/ }), { target: { value: '0' } });
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Lý do/ }), { target: { value: 'Bù lượt buổi nghỉ lễ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tiếp tục' }));
    expect(within(dialog).getByRole('alert').textContent).toMatch(/từ 1 đến 100\.000/);
    expect(api.post).not.toHaveBeenCalled();

    fireEvent.change(within(dialog).getByRole('textbox', { name: /Số lượt cấp thêm/ }), { target: { value: '8' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tiếp tục' }));

    // Confirm step names the activated head count (3 of 4 members have user_id)
    expect(within(dialog).getByText(/3 học viên đã kích hoạt tài khoản/)).toBeTruthy();
    expect(api.post).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cấp lượt' }));

    const resultDialog = await screen.findByRole('dialog', { name: 'Kết quả cấp thêm lượt' });
    expect(api.post).toHaveBeenCalledTimes(1);
    const [calledPath, sentBody] = api.post.mock.calls[0];
    expect(calledPath).toBe('/admin/credits/grant-extra');
    expect('user_ids' in sentBody).toBe(false);
    expect(sentBody).toMatchObject({
      cohort_id: COHORT_ID,
      credits: 8,
      reason: 'Bù lượt buổi nghỉ lễ',
    });
    expect(sentBody.request_key).toMatch(/^[0-9a-f-]{36}$/i);

    const grantedSection = within(resultDialog).getByRole('region', { name: 'Đã cấp' });
    expect(within(grantedSection).getByText(/Nguyễn Minh An/)).toBeTruthy();

    const skippedSection = within(resultDialog).getByRole('region', { name: 'Bỏ qua' });
    expect(within(skippedSection).getByText('Trần Gia Bình: Chưa có quyền học của lớp này')).toBeTruthy();
    expect(
      within(skippedSection).getByText('Phạm Thảo Chi: Quyền học không dùng được (hết hạn/đã thu hồi)'),
    ).toBeTruthy();
  });

  it('grants extra credits to selected learners only (sending user_ids) and disables unactivated roster members', async () => {
    api.post.mockResolvedValueOnce({
      granted: [
        { user_id: U1, entitlement_id: 'e-1', balance: 15 },
        { user_id: U3, entitlement_id: 'e-3', balance: 12 },
      ],
      skipped: [],
    });

    render(<AdminClassDetail cohortId={COHORT_ID} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Cấp thêm lượt…' }));

    const dialog = screen.getByRole('dialog', { name: 'Cấp thêm lượt cho lớp' });
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Học viên đã chọn' }));

    const unactivatedCheckbox = within(dialog).getByRole('checkbox', { name: /Lê Hoàng Dũng/ }) as HTMLInputElement;
    expect(unactivatedCheckbox.disabled).toBe(true);

    fireEvent.change(within(dialog).getByRole('textbox', { name: /Số lượt cấp thêm/ }), { target: { value: '5' } });
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Lý do/ }), { target: { value: 'Bù sự cố âm thanh' } });

    // Empty selection is blocked before confirm
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tiếp tục' }));
    expect(within(dialog).getByRole('alert').textContent).toBe(
      'Chưa chọn học viên nào. Chọn ít nhất một học viên, hoặc cấp cho cả lớp.',
    );

    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Nguyễn Minh An/ }));
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Phạm Thảo Chi/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tiếp tục' }));
    expect(within(dialog).getByText(/cho 2 học viên đã chọn/)).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cấp lượt' }));
    await screen.findByRole('dialog', { name: 'Kết quả cấp thêm lượt' });

    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post.mock.calls[0][1]).toMatchObject({
      cohort_id: COHORT_ID,
      user_ids: [U1, U3],
      credits: 5,
      reason: 'Bù sự cố âm thanh',
    });
  });

  it('on network error or 503 keeps dialog open, shows "Chưa rõ đã cấp chưa, bấm Gửi lại (không cấp trùng)", locks inputs after first send, and retries with the exact same request_key and credits (plus step-up MFA retry)', async () => {
    api.post
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(makeHttpError(503, 'credits_unavailable', 'Chưa cấp được lượt. Vui lòng thử lại.'))
      .mockRejectedValueOnce(makeHttpError(403, 'step_up_required', 'Thao tác này cần nhập lại mã xác thực 2 bước.'))
      .mockResolvedValueOnce({
        granted: [{ user_id: U1, entitlement_id: 'e-1', balance: 20 }],
        skipped: [],
      });

    render(<AdminClassDetail cohortId={COHORT_ID} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Cấp thêm lượt…' }));

    const dialog = screen.getByRole('dialog', { name: 'Cấp thêm lượt cho lớp' });
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Học viên đã chọn' }));
    const cbAn = within(dialog).getByRole('checkbox', { name: /Nguyễn Minh An/ }) as HTMLInputElement;
    fireEvent.click(cbAn);

    const creditsInput = within(dialog).getByRole('textbox', { name: /Số lượt cấp thêm/ }) as HTMLInputElement;
    const reasonInput = within(dialog).getByRole('textbox', { name: /Lý do/ }) as HTMLTextAreaElement;
    fireEvent.change(creditsInput, { target: { value: '12' } });
    fireEvent.change(reasonInput, { target: { value: 'Cấp thêm trước tuần thi thử' } });

    fireEvent.click(within(dialog).getByRole('button', { name: 'Tiếp tục' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cấp lượt' }));

    // 1. Network error -> keeps dialog, shows exact uncertain retry message, locks inputs, hides Quay lại
    await waitFor(() =>
      expect(within(dialog).getByRole('alert').textContent).toBe(
        'Chưa rõ đã cấp chưa, bấm Gửi lại (không cấp trùng)',
      ),
    );
    expect(creditsInput.disabled).toBe(true);
    expect(reasonInput.disabled).toBe(true);
    expect(cbAn.disabled).toBe(true);
    expect(within(dialog).queryByRole('button', { name: 'Quay lại' })).toBeNull();

    // 2. Retry #1 -> 503 -> still uncertain retry message, same request_key
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gửi lại' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(within(dialog).getByRole('alert').textContent).toBe(
        'Chưa rõ đã cấp chưa, bấm Gửi lại (không cấp trùng)',
      ),
    );

    // 3. Retry #2 -> 403 step_up_required -> shows MFA step-up prompt, retries with SAME request_key
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gửi lại' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(3));
    await waitFor(() =>
      expect(within(dialog).getByRole('alert').textContent).toMatch(/cần xác minh mã hai bước/),
    );

    // 4. Retry #3 after MFA -> succeeds!
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gửi lại' }));
    await screen.findByRole('dialog', { name: 'Kết quả cấp thêm lượt' });
    expect(api.post).toHaveBeenCalledTimes(4);

    const firstKey = api.post.mock.calls[0][1].request_key;
    for (let i = 1; i < 4; i += 1) {
      expect(api.post.mock.calls[i][1].request_key).toBe(firstKey);
      expect(api.post.mock.calls[i][1].credits).toBe(12);
      expect(api.post.mock.calls[i][1].user_ids).toEqual([U1]);
      expect(api.post.mock.calls[i][1].reason).toBe('Cấp thêm trước tuần thi thử');
    }
  });

  it('displays exact server messages for all 5 GrantExtraRefused codes and 422 note_contains_contact', async () => {
    const cases = [
      makeHttpError(404, 'cohort_not_found', 'Không tìm thấy lớp.'),
      makeHttpError(404, 'entitlement_not_found', 'Không tìm thấy quyền học này của học viên.'),
      makeHttpError(422, 'not_in_cohort', 'Có học viên không thuộc lớp này.'),
      makeHttpError(422, 'empty_selection', 'Chưa chọn học viên nào. Chọn ít nhất một học viên, hoặc cấp cho cả lớp.'),
      makeHttpError(409, 'request_key_conflict', 'Mã yêu cầu này đã dùng với số lượt hoặc lý do khác. Tải lại trang rồi cấp lại.'),
      makeHttpError(422, 'note_contains_contact', 'Lý do không được chứa email hay số điện thoại. Chỉ ghi lý do nghiệp vụ.'),
    ];

    render(<AdminClassDetail cohortId={COHORT_ID} />);
    const openBtn = await screen.findByRole('button', { name: 'Cấp thêm lượt…' });

    const seenKeys = new Set<string>();
    for (const err of cases) {
      api.post.mockRejectedValueOnce(err);
      fireEvent.click(openBtn);
      const dialog = screen.getByRole('dialog', { name: 'Cấp thêm lượt cho lớp' });
      fireEvent.change(within(dialog).getByRole('textbox', { name: /Số lượt cấp thêm/ }), { target: { value: '6' } });
      fireEvent.change(within(dialog).getByRole('textbox', { name: /Lý do/ }), { target: { value: 'Kiểm tra mã lỗi từ chối' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Tiếp tục' }));
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cấp lượt' }));

      await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe(err.message));
      seenKeys.add(api.post.mock.calls[api.post.mock.calls.length - 1][1].request_key);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Huỷ' }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Cấp thêm lượt cho lớp' })).toBeNull());
    }

    expect(api.post).toHaveBeenCalledTimes(6);
    // Each fresh dialog open minted its own request_key
    expect(seenKeys.size).toBe(6);
  });
});
