// Mục 1093 (D-1424): edit, archive and restore a learner profile from /admin/learners/[ref].
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ search: '', push: vi.fn(), replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/learners/x',
  useSearchParams: () => new URLSearchParams(nav.search),
  useRouter: () => ({ push: nav.push, replace: nav.replace }),
}));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1', role: 'admin' }) }));

import { AdminLearnerProfile } from '@/app/(authed-admin)/(learners)/admin/learners/[ref]/admin-learner-profile';

const U = 'u-10000000-0000-0000-0000-000000000001';
const U2 = 'u-10000000-0000-0000-0000-0000000000b2';
const SID = '20000000-0000-0000-0000-000000000002';
const SID2 = '20000000-0000-0000-0000-0000000000b2';
const AT = '2026-12-20T18:30:00+00:00'; // 21/12 in Vietnam

const server: {
  students: Record<string, Record<string, unknown>>;
  noProfile: boolean; active: boolean; failDetail: boolean; failRecord: boolean; conflict: boolean;
} = { students: {}, noProfile: false, active: true, failDetail: false, failRecord: false, conflict: false };

const student = (id: string, name: string) => ({
  id, student_code: id === SID ? 'HV001' : 'HV002', full_name: name, user_id: 'acc', cohorts: [],
  target_band: 6.5, current_band_estimate: 5.5, target_date: '2027-03-20', persona_notes: 'Cần luyện Part 2',
  archived_at: null as string | null, archive_reason: null as string | null,
});
const idOf = (ref: string) => (ref.includes(U2) ? SID2 : SID);
const detail = (ref: string) => {
  const row = server.students[idOf(ref)];
  return {
    ref, canonical_ref: ref, sources_failed: [],
    student_id: server.noProfile ? null : row.id,
    student_archived_at: server.noProfile ? null : row.archived_at,
    account: { user_id: ref.slice(2), role: 'student', is_active: server.active },
    summary: {
      name: row.full_name, cohorts: [], courses: null, status: { level: 'ok', reasons: [] },
      goal: { target_band: row.target_band, exam_date: null, source: 'admin' }, overdue: { count: 0, latest_title: null },
      recent_bands: { writing: [], speaking: [] }, last_active_at: null, latest_note: null,
    },
  };
};
const overview = () => ({
  alerts: { open: [], checked_off: [], undecided: [] },
  goal: {
    admin: { target_band: server.students[SID].target_band, target_date: '2027-03-20' },
    learner: { target_band: 6.5, exam_date: '2027-03-20' },
    conflict: server.students[SID].target_band !== 6.5, estimated_band: null,
  },
  continuity: null, assigned: null, scores: null,
  side: { due_notes: null, courses: null, credits_left: null, credits_carried: null }, sources_failed: [],
});

const api = {
  getWith: vi.fn(), post: vi.fn(), postWith: vi.fn(), patch: vi.fn(), patchWith: vi.fn(), deleteWith: vi.fn(),
};
const fail = (status: number, message: string, code?: string) => Object.assign(new Error(message), { status, code });

beforeEach(() => {
  nav.search = 'tab=khoa-va-quyen';
  nav.push.mockReset();
  nav.replace.mockReset();
  Object.assign(server, {
    students: { [SID]: student(SID, 'HS Mẫu 1'), [SID2]: student(SID2, 'HS Mẫu 2') },
    noProfile: false, active: true, failDetail: false, failRecord: false,
  });
  api.getWith.mockReset().mockImplementation(async (path: string) => {
    if (path.startsWith('/admin/students/')) {
      if (server.failRecord) throw fail(503, 'Máy chủ đang bận.');
      return { ...server.students[path.split('/')[3]] };
    }
    if (path.endsWith('/overview')) return overview();
    if (/^\/admin\/learners\/[^/]+$/.test(path)) {
      if (server.failDetail) throw fail(503, 'Máy chủ đang bận.');
      return detail(path.split('/')[3]);
    }
    if (path.endsWith('/care-notes')) return { items: [] };
    return { items: [], events: [] };
  });
  api.patch.mockReset().mockImplementation(async (path: string, body: object) => {
    Object.assign(server.students[path.split('/')[3]], body);
    return {};
  });
  api.deleteWith.mockReset().mockImplementation(async (path: string) => {
    const url = new URL(path, 'http://x');
    const row = server.students[url.pathname.split('/')[3]];
    if (!row.archived_at) {
      Object.assign(row, { archived_at: AT, archive_reason: url.searchParams.get('reason') });
      if (url.searchParams.get('deactivate_account')) server.active = false;
    }
    return null;
  });
  api.post.mockReset().mockImplementation(async (path: string) => {
    Object.assign(server.students[path.split('/')[3]], { archived_at: null, archive_reason: null });
    return { status: 'restored', restored_cohort_ids: ['c1', 'c2'], backfilled: 3, backfill_failed: false, backfill_partial: false };
  });
  window.sessionStorage.clear();
  Object.assign(window, { api });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const block = async () => within(await screen.findByRole('region', { name: 'Hồ sơ học viên' }));
const openEdit = async () => {
  fireEvent.click((await block()).getByRole('button', { name: 'Sửa hồ sơ' }));
  return screen.findByRole('dialog', { name: 'Sửa hồ sơ học viên' });
};
const openArchive = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Lưu trữ học viên' }));
  return screen.findByRole('dialog', { name: 'Lưu trữ HS Mẫu 1' });
};
const type = (dialog: HTMLElement, label: RegExp | string, value: string) =>
  fireEvent.change(within(dialog).getByLabelText(label), { target: { value } });
const press = (dialog: HTMLElement, name: string) => fireEvent.click(within(dialog).getByRole('button', { name }));
const archived = (at: string | null = AT) => Object.assign(server.students[SID], { archived_at: at, archive_reason: at ? 'Nghỉ học' : null });

describe('Sửa hồ sơ', () => {
  it('reads the record first, sends only the changed name, and keeps notes and bands', async () => {
    render(<AdminLearnerProfile learnerRef={U} />);
    const dialog = await openEdit();
    expect((within(dialog).getByLabelText('Ghi chú học tập') as HTMLTextAreaElement).value).toBe('Cần luyện Part 2');
    expect((within(dialog).getByLabelText('Band hiện tại') as HTMLInputElement).value).toBe('5.5');
    type(dialog, 'Họ tên', 'HS Mẫu 1 mới');
    press(dialog, 'Lưu thay đổi');
    await screen.findByText('Đã cập nhật hồ sơ học viên.');
    expect(api.patch.mock.calls).toEqual([[`/admin/students/${SID}`, { full_name: 'HS Mẫu 1 mới' }]]);
    expect(server.students[SID]).toMatchObject({ persona_notes: 'Cần luyện Part 2', current_band_estimate: 5.5, target_band: 6.5 });
    expect(screen.queryByRole('dialog')).toBeNull();
    // The name on the page is the one read back.
    expect(screen.getByText(/HS Mẫu 1 mới/, { selector: '.lp-crumb' })).toBeTruthy();
  });

  it('a failed read opens no form', async () => {
    server.failRecord = true;
    render(<AdminLearnerProfile learnerRef={U} />);
    fireEvent.click((await block()).getByRole('button', { name: 'Sửa hồ sơ' }));
    expect((await screen.findByText(/Chưa đọc được hồ sơ nên chưa mở phần sửa/)).textContent).toContain('Máy chủ đang bận.');
    expect(screen.queryByRole('dialog')).toBeNull();
    server.failRecord = false;
    await openEdit();
    expect(screen.queryByText(/Chưa đọc được hồ sơ/)).toBeNull();
  });

  it('an answer that is not this learner opens no form', async () => {
    const real = api.getWith.getMockImplementation() as (p: string) => Promise<unknown>;
    api.getWith.mockImplementation((p: string) => (p.startsWith('/admin/students/') ? Promise.resolve({}) : real(p)));
    render(<AdminLearnerProfile learnerRef={U} />);
    fireEvent.click((await block()).getByRole('button', { name: 'Sửa hồ sơ' }));
    await screen.findByText(/Chưa đọc được hồ sơ nên chưa mở phần sửa/);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a cleared field is sent as null; nothing changed sends nothing', async () => {
    render(<AdminLearnerProfile learnerRef={U} />);
    const dialog = await openEdit();
    press(dialog, 'Lưu thay đổi');
    expect(within(dialog).getByRole('alert').textContent).toContain('Chưa đổi trường nào');
    expect(api.patch).not.toHaveBeenCalled();
    type(dialog, 'Ghi chú học tập', '  ');
    type(dialog, 'Band hiện tại', '');
    press(dialog, 'Lưu thay đổi');
    await screen.findByText('Đã cập nhật hồ sơ học viên.');
    expect(api.patch).toHaveBeenCalledWith(`/admin/students/${SID}`, { current_band_estimate: null, persona_notes: null });
  });

  it('a taken code keeps what was typed and names the likely cause; the next try sends it again', async () => {
    api.patch.mockRejectedValueOnce(fail(500, 'Không cập nhật được học viên. Vui lòng thử lại.'));
    render(<AdminLearnerProfile learnerRef={U} />);
    const dialog = await openEdit();
    type(dialog, 'Mã học viên', 'HV002');
    press(dialog, 'Lưu thay đổi');
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Có thể mã này đã có người dùng.');
    expect((within(dialog).getByLabelText('Mã học viên') as HTMLInputElement).value).toBe('HV002');
    type(dialog, 'Mã học viên', 'HV009');
    press(dialog, 'Lưu thay đổi');
    await screen.findByText('Đã cập nhật hồ sơ học viên.');
    expect(api.patch).toHaveBeenLastCalledWith(`/admin/students/${SID}`, { student_code: 'HV009' });
  });

  it('nothing can be typed while saving, so a failed save loses nothing', async () => {
    let refuse: (e: unknown) => void = () => undefined;
    api.patch.mockImplementationOnce(() => new Promise((_r, reject) => { refuse = reject; }));
    render(<AdminLearnerProfile learnerRef={U} />);
    const dialog = await openEdit();
    const fields = () => ['Mã học viên', 'Họ tên', 'Band hiện tại', 'Band mục tiêu', 'Ngày mục tiêu', 'Ghi chú học tập']
      .map((label) => within(dialog).getByLabelText(label) as HTMLInputElement);
    type(dialog, 'Ghi chú học tập', 'Ghi chú mới');
    press(dialog, 'Lưu thay đổi');
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1));
    expect(fields().every((field) => field.disabled)).toBe(true);
    await act(async () => { refuse(fail(503, 'Máy chủ đang bận.')); });
    expect(within(dialog).getByRole('alert').textContent).toContain('Máy chủ đang bận.');
    expect(fields().some((field) => field.disabled)).toBe(false);
    expect(fields()[5].value).toBe('Ghi chú mới');
  });

  it('a new target band that differs from the learner’s shows in Mục tiêu as a conflict', async () => {
    const view = render(<AdminLearnerProfile learnerRef={U} />);
    const dialog = await openEdit();
    type(dialog, 'Band mục tiêu', '7.5');
    press(dialog, 'Lưu thay đổi');
    await screen.findByText('Đã cập nhật hồ sơ học viên.');
    nav.search = '';
    view.rerender(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText(/Hai nguồn đang lệch/);
  });

  it('a profile archived elsewhere in the meantime is not edited: the page shows it archived', async () => {
    render(<AdminLearnerProfile learnerRef={U} />);
    const button = (await block()).getByRole('button', { name: 'Sửa hồ sơ' });
    archived();
    fireEvent.click(button);
    await screen.findByText(/vừa được lưu trữ/);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('group', { name: 'Hồ sơ đã lưu trữ' })).toBeTruthy();
  });

  it('a person without a learner profile gets no buttons', async () => {
    server.noProfile = true;
    render(<AdminLearnerProfile learnerRef={U} />);
    expect((await block()).getByText('Chưa có hồ sơ học viên')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Sửa hồ sơ|Lưu trữ học viên|Khôi phục/ })).toBeNull();
  });
});

describe('Lưu trữ', () => {
  it('sends the reason, leaves the account open by default, and shows the state read back', async () => {
    render(<AdminLearnerProfile learnerRef={U} />);
    const dialog = await openArchive();
    expect((within(dialog).getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
    type(dialog, 'Lý do (tuỳ chọn)', 'Nghỉ học');
    press(dialog, 'Lưu trữ');
    await screen.findByText('Đã lưu trữ HS Mẫu 1. Bài làm và điểm được giữ nguyên.');
    const [path] = api.deleteWith.mock.calls[0];
    expect(new URL(path, 'http://x').searchParams.get('reason')).toBe('Nghỉ học');
    expect(path).not.toContain('deactivate_account');
    // Vietnam's day, not UTC's.
    expect(screen.getByRole('group', { name: 'Hồ sơ đã lưu trữ' }).textContent).toContain('Đã lưu trữ ngày 21/12/2026.');
    expect(screen.queryByRole('button', { name: /Sửa hồ sơ|Lưu trữ học viên/ })).toBeNull();
    for (const name of ['Giao bài', 'Cấp quyền luyện lại']) {
      expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
    }
    expect(screen.getByRole('link', { name: 'Thêm ghi chú' })).toBeTruthy();
  });

  it('locking the account needs a reason', async () => {
    render(<AdminLearnerProfile learnerRef={U} />);
    const dialog = await openArchive();
    fireEvent.click(within(dialog).getByRole('checkbox'));
    type(dialog, /^Lý do/, '   ');
    press(dialog, 'Lưu trữ');
    expect(within(dialog).getByRole('alert').textContent).toContain('Ghi lý do');
    expect(api.deleteWith).not.toHaveBeenCalled();
    type(dialog, /^Lý do/, 'Nghỉ học');
    press(dialog, 'Lưu trữ');
    await screen.findByText(/Đã lưu trữ HS Mẫu 1 và khoá tài khoản đăng nhập\./);
    expect(api.deleteWith.mock.calls[0][0]).toContain('deactivate_account=true');
  });

  it('a failure keeps the dialog and the reason; pressing again sends the same archive', async () => {
    api.deleteWith.mockRejectedValueOnce(fail(500, 'Không lưu trữ được học viên. Vui lòng thử lại.'));
    render(<AdminLearnerProfile learnerRef={U} />);
    const dialog = await openArchive();
    type(dialog, /^Lý do/, 'Nghỉ học');
    press(dialog, 'Lưu trữ');
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Chưa lưu trữ được');
    expect((within(dialog).getByLabelText(/^Lý do/) as HTMLTextAreaElement).value).toBe('Nghỉ học');
    press(dialog, 'Lưu trữ');
    await screen.findByText(/^Đã lưu trữ HS Mẫu 1\./);
    expect(api.deleteWith.mock.calls[1]).toEqual(api.deleteWith.mock.calls[0]);
  });

  it('never claims a lock the server did not make (archive repeated after a lost answer)', async () => {
    archived(null);
    render(<AdminLearnerProfile learnerRef={U} />);
    const dialog = await openArchive();
    archived(); // the first, unanswered request already archived without the lock
    fireEvent.click(within(dialog).getByRole('checkbox'));
    type(dialog, /^Lý do/, 'Nghỉ học');
    press(dialog, 'Lưu trữ');
    await screen.findByText(/tài khoản đăng nhập vẫn chưa bị khoá/);
  });

  it('archived but not read back: says both', async () => {
    render(<AdminLearnerProfile learnerRef={U} />);
    const dialog = await openArchive();
    server.failDetail = true;
    press(dialog, 'Lưu trữ');
    const text = (await screen.findByText(/^Đã lưu trữ HS Mẫu 1\./)).textContent;
    expect(text).toContain('Chưa đọc lại được hồ sơ');
  });
});

describe('the profile read after a command never answers', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('still says the learner was archived, and that the page was not read again', async () => {
    render(<AdminLearnerProfile learnerRef={U} />);
    const dialog = await openArchive();
    const real = api.getWith.getMockImplementation() as (p: string) => Promise<unknown>;
    api.getWith.mockImplementation((p: string) => (p === `/admin/learners/${U}` ? new Promise(() => undefined) : real(p)));
    vi.useFakeTimers();
    await act(async () => { press(dialog, 'Lưu trữ'); await vi.advanceTimersByTimeAsync(14_000); });
    expect(screen.queryByText(/^Đã lưu trữ HS Mẫu 1/)).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(screen.getByText(/^Đã lưu trữ HS Mẫu 1\./).textContent).toContain('Chưa đọc lại được hồ sơ');
  });
});

describe('Khôi phục', () => {
  const open = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Khôi phục' }));
    return screen.findByRole('dialog', { name: 'Khôi phục HS Mẫu 1' });
  };

  it.each(['', 'tab=hoc-tap', 'tab=ghi-chu', 'tab=khoa-va-quyen', 'tab=nhat-ky'])('the strip is on every tab (%s)', async (tab) => {
    archived();
    nav.search = tab;
    render(<AdminLearnerProfile learnerRef={U} />);
    expect((await screen.findByRole('group', { name: 'Hồ sơ đã lưu trữ' })).textContent).toContain('21/12/2026');
  });

  it('shows the reason, then the classes given back and the work added', async () => {
    archived();
    render(<AdminLearnerProfile learnerRef={U} />);
    const dialog = await open();
    expect(within(dialog).getByText('Lý do lưu trữ: Nghỉ học')).toBeTruthy();
    press(dialog, 'Khôi phục');
    await screen.findByText('Đã khôi phục HS Mẫu 1; 2 lớp cũ được trả lại. Đã thêm 3 bài đang mở cho học viên.');
    expect(api.post).toHaveBeenCalledWith(`/admin/students/${SID}/restore`, { reactivate_account: false });
    expect(screen.queryByRole('group', { name: 'Hồ sơ đã lưu trữ' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Sửa hồ sơ' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Giao bài' })).toBeTruthy();
  });

  it('409 reads the profile again and says it is no longer archived', async () => {
    archived();
    api.post.mockImplementation(async () => { archived(null); throw fail(409, 'Học viên này chưa được lưu trữ.', 'not_archived'); });
    render(<AdminLearnerProfile learnerRef={U} />);
    press(await open(), 'Khôi phục');
    await screen.findByText('HS Mẫu 1 không còn ở trạng thái lưu trữ.');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Hồ sơ đã lưu trữ' })).toBeNull();
  });

  it('another failure keeps the dialog and the ticked box', async () => {
    archived();
    api.post.mockRejectedValueOnce(fail(500, 'Không khôi phục được học viên.'));
    render(<AdminLearnerProfile learnerRef={U} />);
    const dialog = await open();
    fireEvent.click(within(dialog).getByRole('checkbox'));
    press(dialog, 'Khôi phục');
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Chưa khôi phục được');
    expect((within(dialog).getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
  });

  it('a failed read opens no dialog', async () => {
    archived();
    server.failRecord = true;
    render(<AdminLearnerProfile learnerRef={U} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Khôi phục' }));
    await screen.findByText(/chưa mở phần khôi phục/);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('another profile while a command runs', () => {
  const cases: [string, () => Promise<HTMLElement>, string, 'patch' | 'deleteWith'][] = [
    ['edit', async () => { const d = await openEdit(); type(d, 'Họ tên', 'Tên khác'); return d; }, 'Lưu thay đổi', 'patch'],
    ['archive', openArchive, 'Lưu trữ', 'deleteWith'],
  ];
  it.each(cases)('%s: the late answer shows nothing on the new profile', async (_n, open, button, verb) => {
    let answer: (v: unknown) => void = () => undefined;
    api[verb].mockImplementation(() => new Promise((r) => { answer = r; }));
    const view = render(<AdminLearnerProfile learnerRef={U} />);
    press(await open(), button);
    await waitFor(() => expect(api[verb]).toHaveBeenCalledTimes(1));
    view.rerender(<AdminLearnerProfile learnerRef={U2} />);
    await screen.findByText(/HS Mẫu 2/, { selector: '.lp-crumb' });
    // The tab's own reads start after the name shows; count only once they are out.
    await waitFor(() => {
      const paths = api.getWith.mock.calls.map(([path]) => String(path));
      expect(paths.some((path) => path.startsWith(`/admin/learners/${U2}/ai-cost`))).toBe(true);
      expect(paths).toContain(`/admin/users/${U2.slice(2)}/access`);
    });
    const reads = api.getWith.mock.calls.length;
    await act(async () => { answer(null); await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.queryByText(/Đã lưu trữ|Đã cập nhật/)).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.getWith.mock.calls.length).toBe(reads);
  });

  it('a record read that ends after the switch opens no form on the new profile', async () => {
    let answer: (v: unknown) => void = () => undefined;
    const real = api.getWith.getMockImplementation() as (p: string) => Promise<unknown>;
    api.getWith.mockImplementation((p: string) => (p === `/admin/students/${SID}` ? new Promise((r) => { answer = r; }) : real(p)));
    const view = render(<AdminLearnerProfile learnerRef={U} />);
    fireEvent.click((await block()).getByRole('button', { name: 'Sửa hồ sơ' }));
    view.rerender(<AdminLearnerProfile learnerRef={U2} />);
    await screen.findByText(/HS Mẫu 2/, { selector: '.lp-crumb' });
    await act(async () => { answer({ ...server.students[SID] }); await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
