// LEGACY-CLASS-CONVERT-1 (mục 642 · D-770, G09-T43):
// Admin-only legacy-class credit conversion entry points and dialog.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

const profileState = {
  id: 'admin-642-1',
  email: 'admin@test.local',
  role: 'admin',
};

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ ...profileState }),
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

vi.mock('@/lib/admin-courses-api', () => ({
  getAdminCourses: vi.fn(async () => ({
    courses: [{ id: 'course-1', code: 'IELTS65', name: 'IELTS 6.5', is_active: true }],
  })),
}));

const convertApiMocks = vi.hoisted(() => ({
  getConvertClassPreview: vi.fn(),
  getConvertClassPending: vi.fn(),
}));

vi.mock('@/lib/admin-class-convert-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/admin-class-convert-api')>(
    '@/lib/admin-class-convert-api',
  );
  return {
    ...actual,
    getConvertClassPreview: convertApiMocks.getConvertClassPreview,
    getConvertClassPending: convertApiMocks.getConvertClassPending,
  };
});

import { AdminClassDetail } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-detail';
import { ClassConvertLegacyDialog } from '@/components/admin/class-convert-legacy-dialog';
import { ClassGrantExtraDialog } from '@/components/admin/class-grant-extra-dialog';
import type { ConvertClassPreview } from '@/lib/admin-class-convert-model.mjs';

const COHORT_ID = 'c0000000-0000-4000-8000-000000000642';
const COURSE_ID = 'course-1';
const PROD_1 = '20000000-0000-4000-8000-000000000001';
const PROD_2 = '20000000-0000-4000-8000-000000000002';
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

function makePreview(overrides: Partial<ConvertClassPreview> = {}): ConvertClassPreview {
  return {
    cohort: { id: COHORT_ID, name: 'Lớp IELTS Cũ 6.5', course_code: 'IELTS65' },
    product: { id: PROD_1, title: 'Khoá IELTS 6.5 Lớp' },
    products: [{ id: PROD_1, title: 'Khoá IELTS 6.5 Lớp' }],
    suggested_credits: 40,
    members: [
      { user_id: U1, display_name: 'Nguyễn Minh An', state: 'to_convert', expires_at: null },
      { user_id: U2, display_name: 'Trần Gia Bình', state: 'to_convert', expires_at: null },
      { user_id: U3, display_name: 'Phạm Thảo Chi', state: 'already_metered', expires_at: '2027-01-15T00:00:00Z' },
      { user_id: null, display_name: 'Lê Hoàng Dũng', state: 'no_account', expires_at: null },
    ],
    counts: { to_convert: 2, already_metered: 1, no_account: 1 },
    ...overrides,
  };
}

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

const REFUSAL_CASES: Array<[number, string, string]> = [
  [404, 'cohort_not_found', 'Không tìm thấy lớp.'],
  [409, 'cohort_archived', 'Lớp đã lưu trữ, không chuyển được.'],
  [409, 'cohort_has_no_course', 'Lớp chưa gắn khoá học, chưa chuyển sang tính lượt được.'],
  [409, 'no_class_product', 'Khoá của lớp chưa có sản phẩm loại lớp. Tạo sản phẩm ở trang Khoá học trước.'],
  [409, 'product_ambiguous', 'Khoá của lớp có nhiều sản phẩm loại lớp: chọn một sản phẩm.'],
  [422, 'product_invalid', 'Sản phẩm này không phải sản phẩm lớp của khoá, hoặc đã lưu trữ.'],
  [409, 'request_key_conflict', 'Mã yêu cầu này đã dùng cho một lần chuyển lớp khác. Tải lại trang rồi làm lại.'],
];

beforeEach(() => {
  profileState.id = 'admin-642-1';
  profileState.email = 'admin@test.local';
  profileState.role = 'admin';
  window.history.replaceState(null, '', `/admin/classes/${COHORT_ID}`);
  convertApiMocks.getConvertClassPreview.mockReset().mockResolvedValue(makePreview());
  convertApiMocks.getConvertClassPending.mockReset().mockResolvedValue({ items: [] });

  api.get.mockReset().mockImplementation(async (path: string) => {
    if (path.endsWith('/members')) {
      return {
        cohort: {
          id: COHORT_ID,
          name: 'Lớp IELTS Cũ 6.5',
          code_prefix: 'I65',
          description: null,
          course_id: COURSE_ID,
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

describe('LEGACY-CLASS-CONVERT-1 (mục 642 · D-770)', () => {
  it('hides banner and action button when to_convert is 0, and dialog shows empty message without submit button', async () => {
    convertApiMocks.getConvertClassPreview.mockResolvedValueOnce(
      makePreview({ counts: { to_convert: 0, already_metered: 3, no_account: 0 } }),
    );
    render(<AdminClassDetail cohortId={COHORT_ID} />);
    await screen.findByRole('heading', { name: 'Lớp IELTS Cũ 6.5' });
    await waitFor(() => expect(convertApiMocks.getConvertClassPreview).toHaveBeenCalledTimes(1));

    expect(screen.queryByText(/dùng mã cũ, chưa tính lượt/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cấp lượt cho lớp cũ…' })).toBeNull();

    cleanup();
    render(
      <ClassConvertLegacyDialog
        open
        cohortId={COHORT_ID}
        cohortName="Lớp IELTS Cũ 6.5"
        initialPreview={makePreview({ counts: { to_convert: 0, already_metered: 3, no_account: 0 } })}
        onClose={() => {}}
      />,
    );
    const dialog = screen.getByRole('dialog', { name: 'Cấp lượt cho lớp cũ' });
    expect(within(dialog).getByText('Lớp này đã đo lượt')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Tiếp tục' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Xác nhận cấp lượt' })).toBeNull();
  });

  it('keeps rendering class detail without conversion banner when preview returns empty object {}', async () => {
    convertApiMocks.getConvertClassPreview.mockResolvedValueOnce({} as ConvertClassPreview);
    render(<AdminClassDetail cohortId={COHORT_ID} />);
    await screen.findByRole('heading', { name: 'Lớp IELTS Cũ 6.5' });
    await waitFor(() => expect(convertApiMocks.getConvertClassPreview).toHaveBeenCalledTimes(1));

    expect(screen.queryByText(/dùng mã cũ, chưa tính lượt/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cấp lượt cho lớp cũ…' })).toBeNull();
  });

  it('hides banner, action button, preview fetch, and grant-extra link for non-admin teacher role', async () => {
    profileState.role = 'instructor';
    api.post.mockResolvedValueOnce({
      granted: [],
      skipped: [{ user_id: U1, reason: 'no_class_entitlement' }],
    });

    render(<AdminClassDetail cohortId={COHORT_ID} />);
    await screen.findByRole('heading', { name: 'Lớp IELTS Cũ 6.5' });

    expect(convertApiMocks.getConvertClassPreview).not.toHaveBeenCalled();
    expect(screen.queryByText(/dùng mã cũ, chưa tính lượt/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cấp lượt cho lớp cũ…' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Cấp thêm lượt…' }));
    const grantDialog = screen.getByRole('dialog', { name: 'Cấp thêm lượt cho lớp' });
    fireEvent.change(within(grantDialog).getByRole('textbox', { name: /Số lượt cấp thêm/ }), { target: { value: '5' } });
    fireEvent.change(within(grantDialog).getByRole('textbox', { name: /Lý do/ }), { target: { value: 'Bù lượt' } });
    fireEvent.click(within(grantDialog).getByRole('button', { name: 'Tiếp tục' }));
    fireEvent.click(within(grantDialog).getByRole('button', { name: 'Cấp lượt' }));

    const resultDialog = await screen.findByRole('dialog', { name: 'Kết quả cấp thêm lượt' });
    expect(within(resultDialog).queryByRole('button', { name: 'Cấp lượt cho lớp cũ…' })).toBeNull();
  });

  it('renders preview counts, exact no_account label, multi-product picker, validates blank/0 credits, and shows confirm details', async () => {
    const multiPreview = makePreview({
      product: null,
      products: [
        { id: PROD_1, title: 'Gói lớp Cơ bản' },
        { id: PROD_2, title: 'Gói lớp Chuyên sâu' },
      ],
    });

    render(
      <ClassConvertLegacyDialog
        open
        cohortId={COHORT_ID}
        cohortName="Lớp IELTS Cũ 6.5"
        initialPreview={multiPreview}
        onClose={() => {}}
      />,
    );

    const dialog = screen.getByRole('dialog', { name: 'Cấp lượt cho lớp cũ' });
    expect(within(dialog).getByText('Sẽ cấp 2 · đã đo lượt 1 · chưa có tài khoản 1')).toBeTruthy();
    expect(within(dialog).getByText('chưa có tài khoản — cấp sau khi bạn ấy kích hoạt')).toBeTruthy();

    const creditsInput = within(dialog).getByRole('textbox', { name: /Số lượt mỗi người/ }) as HTMLInputElement;
    expect(creditsInput.value).toBe('40');

    const continueBtn = within(dialog).getByRole('button', { name: 'Tiếp tục' }) as HTMLButtonElement;
    expect(continueBtn.disabled).toBe(true);

    const productSelect = within(dialog).getByRole('combobox', { name: /Sản phẩm lớp/ });
    fireEvent.change(productSelect, { target: { value: PROD_2 } });
    expect(continueBtn.disabled).toBe(false);

    fireEvent.change(creditsInput, { target: { value: '' } });
    expect(continueBtn.disabled).toBe(true);

    fireEvent.change(creditsInput, { target: { value: '0' } });
    expect(continueBtn.disabled).toBe(true);

    fireEvent.change(creditsInput, { target: { value: '50' } });
    expect(continueBtn.disabled).toBe(false);

    fireEvent.click(continueBtn);
    const confirmRegion = within(dialog).getByText('Sau khi cấp, bài của các bạn này bắt đầu được tính lượt').closest('div')!;
    expect(within(confirmRegion).getByText(/Lớp IELTS Cũ 6\.5/)).toBeTruthy();
    expect(within(confirmRegion).getByText(/50 lượt\/người/)).toBeTruthy();
    expect(within(confirmRegion).getByText(/2 học viên/)).toBeTruthy();
  });

  it('sends exactly 1 POST on double-click of confirm button', async () => {
    let resolvePost!: (value: unknown) => void;
    api.post.mockImplementationOnce(() => new Promise((resolve) => { resolvePost = resolve; }));

    render(
      <ClassConvertLegacyDialog
        open
        cohortId={COHORT_ID}
        cohortName="Lớp IELTS Cũ 6.5"
        initialPreview={makePreview()}
        onClose={() => {}}
      />,
    );

    const dialog = screen.getByRole('dialog', { name: 'Cấp lượt cho lớp cũ' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tiếp tục' }));
    const confirmBtn = within(dialog).getByRole('button', { name: 'Xác nhận cấp lượt' });
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(api.post).toHaveBeenCalledTimes(1);
    resolvePost({
      status: 'converted',
      converted: [{ user_id: U1, entitlement_id: 'e-1', expires_at: null, balance: 40 }],
      skipped: [],
    });
    await screen.findByRole('dialog', { name: 'Kết quả cấp lượt cho lớp cũ' });
  });

  it('keeps dialog open on network error, locks inputs, and retries with identical request_key and credits', async () => {
    const multiPreview = makePreview({
      product: null,
      products: [
        { id: PROD_1, title: 'Gói A' },
        { id: PROD_2, title: 'Gói B' },
      ],
    });
    api.post
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({
        status: 'converted',
        converted: [{ user_id: U1, entitlement_id: 'e-1', expires_at: null, balance: 40 }],
        skipped: [],
      });

    render(
      <ClassConvertLegacyDialog
        open
        cohortId={COHORT_ID}
        cohortName="Lớp IELTS Cũ 6.5"
        initialPreview={multiPreview}
        onClose={() => {}}
      />,
    );

    const dialog = screen.getByRole('dialog', { name: 'Cấp lượt cho lớp cũ' });
    const productSelect = within(dialog).getByRole('combobox', { name: /Sản phẩm lớp/ }) as HTMLSelectElement;
    const creditsInput = within(dialog).getByRole('textbox', { name: /Số lượt mỗi người/ }) as HTMLInputElement;
    fireEvent.change(productSelect, { target: { value: PROD_2 } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tiếp tục' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận cấp lượt' }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toBe('Chưa rõ đã cấp chưa, bấm Gửi lại (không cấp trùng)');
    expect(creditsInput.disabled).toBe(true);
    expect(productSelect.disabled).toBe(true);

    const firstBody = api.post.mock.calls[0][1];
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gửi lại' }));

    await screen.findByRole('dialog', { name: 'Kết quả cấp lượt cho lớp cũ' });
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(api.post.mock.calls[1][1]).toEqual(firstBody);
    expect(api.post.mock.calls[1][1].request_key).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it('shows server message on 503 credits_unavailable and retries with identical request_key', async () => {
    api.post
      .mockRejectedValueOnce(makeHttpError(503, 'credits_unavailable', 'Chưa xử lý được việc chuyển lớp. Vui lòng thử lại.'))
      .mockResolvedValueOnce({
        status: 'converted',
        converted: [{ user_id: U1, entitlement_id: 'e-1', expires_at: null, balance: 40 }],
        skipped: [],
      });

    render(
      <ClassConvertLegacyDialog
        open
        cohortId={COHORT_ID}
        cohortName="Lớp IELTS Cũ 6.5"
        initialPreview={makePreview()}
        onClose={() => {}}
      />,
    );

    const dialog = screen.getByRole('dialog', { name: 'Cấp lượt cho lớp cũ' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tiếp tục' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận cấp lượt' }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('Chưa xử lý được việc chuyển lớp. Vui lòng thử lại.');
    expect(alert.textContent).toContain('Chưa rõ đã cấp chưa, bấm Gửi lại (không cấp trùng)');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Gửi lại' }));
    await screen.findByRole('dialog', { name: 'Kết quả cấp lượt cho lớp cũ' });
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(api.post.mock.calls[1][1].request_key).toBe(api.post.mock.calls[0][1].request_key);
  });

  it('handles step_up_required retry with same request_key and blocks retry on new_factor_cooloff', async () => {
    api.post
      .mockRejectedValueOnce(makeHttpError(403, 'step_up_required', 'Cần xác minh mã hai bước.'))
      .mockResolvedValueOnce({
        status: 'converted',
        converted: [{ user_id: U1, entitlement_id: 'e-1', expires_at: null, balance: 40 }],
        skipped: [],
      });

    render(
      <ClassConvertLegacyDialog
        open
        cohortId={COHORT_ID}
        cohortName="Lớp IELTS Cũ 6.5"
        initialPreview={makePreview()}
        onClose={() => {}}
      />,
    );

    const dialog = screen.getByRole('dialog', { name: 'Cấp lượt cho lớp cũ' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tiếp tục' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận cấp lượt' }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toMatch(/mã hai bước/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gửi lại' }));

    await screen.findByRole('dialog', { name: 'Kết quả cấp lượt cho lớp cũ' });
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(api.post.mock.calls[1][1].request_key).toBe(api.post.mock.calls[0][1].request_key);

    cleanup();
    api.post.mockReset().mockRejectedValueOnce(
      makeHttpError(403, 'step_up_required', 'Bạn vừa bật xác minh hai bước, chờ 15 phút nữa.', {
        reason: 'new_factor_cooloff',
      }),
    );

    render(
      <ClassConvertLegacyDialog
        open
        cohortId={COHORT_ID}
        cohortName="Lớp IELTS Cũ 6.5"
        initialPreview={makePreview()}
        onClose={() => {}}
      />,
    );

    const cooloffDialog = screen.getByRole('dialog', { name: 'Cấp lượt cho lớp cũ' });
    fireEvent.click(within(cooloffDialog).getByRole('button', { name: 'Tiếp tục' }));
    fireEvent.click(within(cooloffDialog).getByRole('button', { name: 'Xác nhận cấp lượt' }));

    expect((await within(cooloffDialog).findByRole('alert')).textContent).toBe(
      'Bạn vừa bật xác minh hai bước, chờ 15 phút nữa.',
    );
    expect(within(cooloffDialog).queryByRole('button', { name: 'Gửi lại' })).toBeNull();
  });

  it.each(REFUSAL_CASES)('renders server refusal message for %i %s without retry button', async (status, code, message) => {
    api.post.mockRejectedValueOnce(makeHttpError(status, code, message));

    render(
      <ClassConvertLegacyDialog
        open
        cohortId={COHORT_ID}
        cohortName="Lớp IELTS Cũ 6.5"
        initialPreview={makePreview()}
        onClose={() => {}}
      />,
    );

    const dialog = screen.getByRole('dialog', { name: 'Cấp lượt cho lớp cũ' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tiếp tục' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận cấp lượt' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(message);
    expect(within(dialog).queryByRole('button', { name: 'Gửi lại' })).toBeNull();
  });

  it('renders replay identically to converted and resolves names for converted and skipped (including null user_id no_account)', async () => {
    api.post.mockResolvedValueOnce({
      status: 'replay',
      converted: [
        { user_id: U1, entitlement_id: 'e-1', expires_at: null, balance: 40 },
        { user_id: U2, entitlement_id: 'e-2', expires_at: null, balance: 40 },
      ],
      skipped: [
        { user_id: U3, reason: 'already_metered' },
        { user_id: null, reason: 'no_account' },
      ],
    });

    render(
      <ClassConvertLegacyDialog
        open
        cohortId={COHORT_ID}
        cohortName="Lớp IELTS Cũ 6.5"
        initialPreview={makePreview()}
        onClose={() => {}}
      />,
    );

    const dialog = screen.getByRole('dialog', { name: 'Cấp lượt cho lớp cũ' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tiếp tục' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận cấp lượt' }));

    const resultDialog = await screen.findByRole('dialog', { name: 'Kết quả cấp lượt cho lớp cũ' });
    expect(within(resultDialog).getByRole('status').textContent).toBe(
      'Đã cấp 40 lượt/người cho 2 học viên; bỏ qua 2 học viên.',
    );
    const convertedSection = within(resultDialog).getByRole('region', { name: 'Đã cấp' });
    expect(within(convertedSection).getByText(/Nguyễn Minh An/)).toBeTruthy();
    expect(within(convertedSection).getByText(/Trần Gia Bình/)).toBeTruthy();

    const skippedSection = within(resultDialog).getByRole('region', { name: 'Bỏ qua' });
    expect(within(skippedSection).getByText('Phạm Thảo Chi: Đã đo lượt')).toBeTruthy();
    expect(
      within(skippedSection).getByText('Một học viên: chưa có tài khoản — cấp sau khi bạn ấy kích hoạt'),
    ).toBeTruthy();
  });

  it('keeps outcome dialog and member names after admin-class-detail refetches preview, and skips unused /pending', async () => {
    convertApiMocks.getConvertClassPreview
      .mockResolvedValueOnce(makePreview())
      .mockResolvedValueOnce(makePreview())
      .mockResolvedValueOnce(makePreview({ counts: { to_convert: 0, already_metered: 3, no_account: 1 } }));
    api.post.mockResolvedValueOnce({
      status: 'converted',
      converted: [{ user_id: U1, entitlement_id: 'e-1', expires_at: null, balance: 40 }],
      skipped: [{ user_id: null, reason: 'no_account' }],
    });

    render(<AdminClassDetail cohortId={COHORT_ID} />);
    await screen.findByText('Lớp này còn 2 học viên dùng mã cũ, chưa tính lượt');
    const heroButtons = screen.getAllByRole('button', { name: 'Cấp lượt cho lớp cũ…' });
    expect(heroButtons.length).toBe(2); // hero action + banner button

    const membersCallsBefore = api.get.mock.calls.filter(([p]) => String(p).endsWith('/members')).length;
    fireEvent.click(heroButtons[0]);

    const dialog = screen.getByRole('dialog', { name: 'Cấp lượt cho lớp cũ' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tiếp tục' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận cấp lượt' }));

    await screen.findByRole('dialog', { name: 'Kết quả cấp lượt cho lớp cũ' });
    await waitFor(() => {
      expect(convertApiMocks.getConvertClassPreview).toHaveBeenCalledTimes(3);
      const membersCallsAfter = api.get.mock.calls.filter(([p]) => String(p).endsWith('/members')).length;
      expect(membersCallsAfter).toBe(membersCallsBefore + 1);
      expect(screen.queryByText(/dùng mã cũ, chưa tính lượt/)).toBeNull();
    });
    expect(convertApiMocks.getConvertClassPending).not.toHaveBeenCalled();

    // After the preview is read again, the outcome dialog MUST remain open with member names.
    const resultDialog = screen.getByRole('dialog', { name: 'Kết quả cấp lượt cho lớp cũ' });
    expect(within(resultDialog).getByText(/Nguyễn Minh An/)).toBeTruthy();
    expect(within(resultDialog).getByText(/^Một học viên: chưa có tài khoản/)).toBeTruthy();
    expect(within(resultDialog).queryByText('Lớp này đã đo lượt')).toBeNull();
  });

  it('keeps dialog locked and reuses the same request_key when initialPreview changes mid-send', async () => {
    let rejectFirst!: (err: unknown) => void;
    api.post
      .mockImplementationOnce(() => new Promise((_resolve, reject) => {
        rejectFirst = reject;
      }))
      .mockResolvedValueOnce({
        status: 'converted',
        converted: [{ user_id: U1, entitlement_id: 'e-1', expires_at: null, balance: 40 }],
        skipped: [],
      });

    const firstPreview = makePreview();
    const { rerender } = render(
      <ClassConvertLegacyDialog
        open
        cohortId={COHORT_ID}
        cohortName="Lớp IELTS Cũ 6.5"
        initialPreview={firstPreview}
        onClose={() => {}}
      />,
    );

    const dialog = screen.getByRole('dialog', { name: 'Cấp lượt cho lớp cũ' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tiếp tục' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận cấp lượt' }));

    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    // A late preview update arrives while the POST is still in flight.
    rerender(
      <ClassConvertLegacyDialog
        open
        cohortId={COHORT_ID}
        cohortName="Lớp IELTS Cũ 6.5"
        initialPreview={makePreview({ suggested_credits: 99, counts: { to_convert: 1, already_metered: 2, no_account: 1 } })}
        onClose={() => {}}
      />,
    );

    const creditsInput = within(dialog).getByRole('textbox', { name: /Số lượt mỗi người/ }) as HTMLInputElement;
    expect(creditsInput.disabled).toBe(true);
    expect(creditsInput.value).toBe('40');

    rejectFirst(Object.assign(new Error('timeout'), { status: 503 }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('Chưa rõ đã cấp chưa, bấm Gửi lại (không cấp trùng)');
    expect(creditsInput.disabled).toBe(true);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Gửi lại' }));
    await screen.findByRole('dialog', { name: 'Kết quả cấp lượt cho lớp cũ' });
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(api.post.mock.calls[1][1].request_key).toBe(api.post.mock.calls[0][1].request_key);
    expect(api.post.mock.calls[1][1].credits_per_member).toBe(40);
  });

  it('shows why "Tiếp tục" is disabled when course has no class product and accepts null suggested_credits', async () => {
    render(
      <ClassConvertLegacyDialog
        open
        cohortId={COHORT_ID}
        cohortName="Lớp IELTS Cũ 6.5"
        initialPreview={makePreview({ product: null, products: [], suggested_credits: null })}
        onClose={() => {}}
      />,
    );

    const dialog = screen.getByRole('dialog', { name: 'Cấp lượt cho lớp cũ' });
    const nextButton = within(dialog).getByRole('button', { name: 'Tiếp tục' }) as HTMLButtonElement;
    expect(nextButton.disabled).toBe(true);
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Khoá của lớp chưa có sản phẩm loại lớp. Tạo sản phẩm ở trang Khoá học trước.',
    );
    const creditsInput = within(dialog).getByRole('textbox', { name: /Số lượt mỗi người/ }) as HTMLInputElement;
    expect(creditsInput.value).toBe('');
  });

  it('shows "Cấp lượt cho lớp cũ…" link in ClassGrantExtraDialog when skipped has no_class_entitlement and opens legacy dialog', async () => {
    const onOpenLegacyConvert = vi.fn();
    api.post.mockResolvedValueOnce({
      granted: [],
      skipped: [{ user_id: U1, reason: 'no_class_entitlement' }],
    });

    render(
      <ClassGrantExtraDialog
        open
        cohortId={COHORT_ID}
        cohortName="Lớp IELTS Cũ 6.5"
        members={[{ student_id: 'st-1', user_id: U1, name: 'Nguyễn Minh An', student_code: 'HV01' }]}
        onClose={() => {}}
        onOpenLegacyConvert={onOpenLegacyConvert}
      />,
    );

    const dialog = screen.getByRole('dialog', { name: 'Cấp thêm lượt cho lớp' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Số lượt cấp thêm/ }), { target: { value: '5' } });
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Lý do/ }), { target: { value: 'Bù lượt' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tiếp tục' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cấp lượt' }));

    const resultDialog = await screen.findByRole('dialog', { name: 'Kết quả cấp thêm lượt' });
    const linkBtn = within(resultDialog).getByRole('button', { name: 'Cấp lượt cho lớp cũ…' });
    fireEvent.click(linkBtn);
    expect(onOpenLegacyConvert).toHaveBeenCalledTimes(1);
  });

  const U4 = '10000000-0000-4000-8000-000000000004';
  const withNewcomer = () => makePreview({
    members: [
      ...makePreview().members,
      { user_id: U4, display_name: 'Học viên Mới', state: 'to_convert', expires_at: null },
    ],
    counts: { to_convert: 3, already_metered: 1, no_account: 1 },
  });
  const swapped = () => makePreview({
    members: [
      { user_id: U1, display_name: 'Nguyễn Minh An', state: 'to_convert', expires_at: null },
      { user_id: U4, display_name: 'Học viên Mới', state: 'to_convert', expires_at: null },
    ],
  });
  const openConfirm = () => {
    render(
      <ClassConvertLegacyDialog
        open
        cohortId={COHORT_ID}
        cohortName="Lớp IELTS Cũ 6.5"
        initialPreview={makePreview()}
        onClose={() => {}}
      />,
    );
    const dialog = screen.getByRole('dialog', { name: 'Cấp lượt cho lớp cũ' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tiếp tục' }));
    return dialog;
  };

  it.each([
    ['someone joined', withNewcomer, 3],
    ['one person was swapped for another', swapped, 2],
  ])('sends nothing and shows the new list when %s after the page loaded', async (_label, latest, count) => {
    convertApiMocks.getConvertClassPreview.mockResolvedValue(latest());
    api.post.mockResolvedValueOnce({ status: 'converted', converted: [], skipped: [] });

    const dialog = openConfirm();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận cấp lượt' }));

    expect((await within(dialog).findByRole('alert')).textContent).toMatch(/vừa đổi.*Chưa cấp lượt cho ai/);
    expect(api.post).not.toHaveBeenCalled();
    expect(within(dialog).getByText('Học viên Mới')).toBeTruthy();

    // The admin reviews again: the confirm step names the new count, then sends once.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tiếp tục' }));
    expect(within(dialog).getByText(`${count} học viên`)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận cấp lượt' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
  });

  it('sends nothing when the list cannot be read again, and can be confirmed again', async () => {
    convertApiMocks.getConvertClassPreview
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue(makePreview());
    api.post.mockResolvedValueOnce({ status: 'converted', converted: [], skipped: [] });

    const dialog = openConfirm();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận cấp lượt' }));
    expect((await within(dialog).findByRole('alert')).textContent).toMatch(/Chưa đọc lại được danh sách lớp/);
    expect(api.post).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận cấp lượt' }));
    await screen.findByRole('dialog', { name: 'Kết quả cấp lượt cho lớp cũ' });
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('gives up reading the list after 15 seconds instead of holding the dialog', async () => {
    vi.useFakeTimers();
    try {
      convertApiMocks.getConvertClassPreview.mockImplementation((_id: string, signal?: AbortSignal) => (
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        })
      ));
      const dialog = openConfirm();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận cấp lượt' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(15_100); });
      expect(within(dialog).getByRole('alert').textContent).toMatch(/Chưa đọc lại được danh sách lớp/);
      expect((within(dialog).getByRole('button', { name: 'Xác nhận cấp lượt' }) as HTMLButtonElement).disabled).toBe(false);
      expect(api.post).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('says the check failed and lets the admin check again', async () => {
    convertApiMocks.getConvertClassPreview
      .mockRejectedValueOnce(makeHttpError(503, 'credits_unavailable', 'x'))
      .mockResolvedValue(makePreview());
    render(<AdminClassDetail cohortId={COHORT_ID} />);
    await screen.findByText('Chưa kiểm được lớp này còn học viên dùng mã cũ hay không.');
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra lại' }));
    await screen.findByText('Lớp này còn 2 học viên dùng mã cũ, chưa tính lượt');
    expect(screen.queryByText('Chưa kiểm được lớp này còn học viên dùng mã cũ hay không.')).toBeNull();
  });

  it('reads the preview again on "Tải lại" and after a member is removed', async () => {
    api.delete.mockResolvedValue({});
    render(<AdminClassDetail cohortId={COHORT_ID} />);
    await screen.findByText('Lớp này còn 2 học viên dùng mã cũ, chưa tính lượt');

    convertApiMocks.getConvertClassPreview.mockResolvedValue(withNewcomer());
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại' }));
    await screen.findByText('Lớp này còn 3 học viên dùng mã cũ, chưa tính lượt');

    convertApiMocks.getConvertClassPreview.mockResolvedValue(
      makePreview({ counts: { to_convert: 1, already_metered: 1, no_account: 1 } }),
    );
    await waitFor(() => expect((screen.getAllByRole('button', { name: /^Gỡ/ })[0] as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getAllByRole('button', { name: /^Gỡ/ })[0]);
    const confirm = await screen.findByRole('dialog', { name: 'Gỡ học viên khỏi lớp?' });
    fireEvent.click(within(confirm).getByRole('button', { name: /^Gỡ/ }));
    await screen.findByText('Lớp này còn 1 học viên dùng mã cũ, chưa tính lượt');
    expect(api.delete).toHaveBeenCalledTimes(1);
  });
});
