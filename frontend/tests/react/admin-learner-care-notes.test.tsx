// ADMINIA-0074 FR-032 (G09-T11 / G09-T35): Thẻ Ghi chú chăm sóc.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ search: 'tab=ghi-chu', push: vi.fn(), replace: vi.fn() }));
const me = vi.hoisted(() => ({ id: 'admin-1' }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/learners/x',
  useSearchParams: () => new URLSearchParams(nav.search),
  useRouter: () => ({
    push: (href: string) => {
      nav.push(href);
      const q = href.split('?')[1] ?? '';
      nav.search = q;
    },
    replace: nav.replace,
  }),
}));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => me }));

import { AdminLearnerProfile } from '@/app/(authed-admin)/(learners)/admin/learners/[ref]/admin-learner-profile';

const UID = '10000000-0000-0000-0000-000000000001';
const SID = '20000000-0000-0000-0000-000000000002';
const U = `u-${UID}`;
const baseSummary = (latestNote: unknown = null) => ({
  name: 'Nguyễn Minh Anh',
  cohorts: [{ id: 'c1', name: 'Tue–Thu 19:30' }],
  courses: null,
  status: { level: 'ok', reasons: [] },
  goal: { target_band: null, exam_date: null, source: 'none' },
  overdue: { count: 0, latest_title: null },
  recent_bands: { writing: [], speaking: [] },
  last_active_at: null,
  latest_note: latestNote,
});
const detail = (ref = U, name = 'Nguyễn Minh Anh', latestNote: unknown = null) => ({
  ref,
  canonical_ref: ref,
  summary: { ...baseSummary(latestNote), name },
  sources_failed: [],
  student_id: SID,
  account: { user_id: UID, role: 'student', is_active: true },
});

const editableNote = {
  id: 'note-1',
  author_name: 'Cô Hà',
  created_at: '2026-11-17T03:00:00Z',
  body: 'Đã trao đổi lộ trình Task 2',
  next_action: 'Kiểm tra outline thứ Sáu',
  due_on: '2026-11-20',
  done_at: null,
  is_initial: false,
  editable: true,
};

const lockedNote = {
  id: 'note-2',
  author_name: 'Thầy Nam',
  created_at: '2026-11-15T02:00:00Z',
  body: 'Ghi chú quá hạn 24h',
  next_action: 'Gọi nhắc học viên',
  due_on: '2026-11-19',
  done_at: null,
  is_initial: false,
  editable: false,
};

const initialNote = {
  id: null,
  author_name: null,
  created_at: '2026-11-01T01:00:00Z',
  body: 'Mục tiêu ban đầu từ lúc nhập học',
  next_action: null,
  due_on: null,
  done_at: null,
  is_initial: true,
  editable: false,
};

const api = {
  getWith: vi.fn(),
  postWith: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  patchWith: vi.fn(),
  deleteWith: vi.fn(),
};

beforeEach(() => {
  nav.search = 'tab=ghi-chu';
  nav.push.mockReset();
  nav.replace.mockReset();
  me.id = 'admin-1';
  api.getWith.mockReset().mockImplementation((path: string) => {
    if (String(path).endsWith('/care-notes')) {
      return Promise.resolve({ items: [editableNote, lockedNote, initialNote] });
    }
    return Promise.resolve(detail());
  });
  api.postWith.mockReset();
  api.post.mockReset();
  api.patchWith.mockReset();
  api.patchWith.mockReset();
  api.deleteWith.mockReset().mockResolvedValue(null);
  Object.assign(window, { api });
});

afterEach(() => { cleanup(); });

describe('Ghi chú chăm sóc (FR-032; G09-T11)', () => {
  it('renders stored notes, locked done-only note, and read-only initial note', async () => {
    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    const cards = Array.from(document.querySelectorAll('.lp-note-card')) as HTMLElement[];
    expect(cards.length).toBe(3);

    // Editable stored note exposes Done, Edit, Delete
    expect(within(cards[0]).getByRole('button', { name: 'Đánh dấu xong' })).toBeTruthy();
    expect(within(cards[0]).getByRole('button', { name: 'Sửa' })).toBeTruthy();
    expect(within(cards[0]).getByRole('button', { name: 'Xoá' })).toBeTruthy();
    expect(cards[0].textContent).toContain('Hạn 20/11/2026');

    // Locked note retains Done toggle but removes Edit/Delete
    expect(within(cards[1]).getByRole('button', { name: 'Đánh dấu xong' })).toBeTruthy();
    expect(within(cards[1]).queryByRole('button', { name: 'Sửa' })).toBeNull();
    expect(within(cards[1]).queryByRole('button', { name: 'Xoá' })).toBeNull();

    // Virtual initial note renders badge without actions
    expect(within(cards[2]).getByText('Ghi chú ban đầu')).toBeTruthy();
    expect(within(cards[2]).queryByRole('button')).toBeNull();
  });

  it('validates and creates a new care note, refreshing list and learner summary', async () => {
    let notes = [initialNote];
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/care-notes')) return Promise.resolve({ items: notes });
      return Promise.resolve(detail(U, 'Nguyễn Minh Anh', notes[0].is_initial ? null : {
        author: 'Cô Hà', at: '2026-11-17T04:00:00Z', text: notes[0].body,
      }));
    });
    api.postWith.mockImplementation(async (_path: string, body: { body: string; next_action: string | null; due_on: string | null }) => {
      const created = {
        id: 'note-new',
        author_name: 'Cô Hà',
        created_at: '2026-11-17T04:00:00Z',
        body: body.body,
        next_action: body.next_action,
        due_on: body.due_on,
        done_at: null,
        is_initial: false,
        editable: true,
      };
      notes = [created, ...notes];
      return { note: created };
    });

    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Mục tiêu ban đầu từ lúc nhập học');

    fireEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú' }));
    expect(screen.getByRole('alert').textContent).toContain('Nhập nội dung ghi chú.');
    expect(api.postWith).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Nội dung ghi chú'), { target: { value: '  Nhắc nộp bài Writing  ' } });
    fireEvent.change(screen.getByLabelText('Việc tiếp theo (tuỳ chọn)'), { target: { value: '  Gọi kiểm tra  ' } });
    fireEvent.change(screen.getByLabelText('Ngày hẹn (tuỳ chọn)'), { target: { value: '2026-11-25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú' }));

    await screen.findByText('Đã lưu ghi chú chăm sóc.');
    expect(api.postWith).toHaveBeenCalledWith(
      `/admin/learners/${U}/care-notes`,
      { body: 'Nhắc nộp bài Writing', next_action: 'Gọi kiểm tra', due_on: '2026-11-25' },
      undefined,
      { rejectUnauthorized: true },
    );
    expect(await screen.findByText('Nhắc nộp bài Writing')).toBeTruthy();
    expect((screen.getByLabelText('Nội dung ghi chú') as HTMLTextAreaElement).value).toBe('');
  });

  it('toggles done even on locked notes and reopens', async () => {
    let doneAt: string | null = null;
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/care-notes')) {
        return Promise.resolve({ items: [{ ...lockedNote, done_at: doneAt }] });
      }
      return Promise.resolve(detail());
    });
    api.patchWith.mockImplementation(async (_path: string, body: { done?: boolean }) => {
      doneAt = body.done ? '2026-11-17T05:00:00Z' : null;
      return { note: { ...lockedNote, done_at: doneAt } };
    });

    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Ghi chú quá hạn 24h');
    fireEvent.click(screen.getByRole('button', { name: 'Đánh dấu xong' }));
    await screen.findByText('Đã đánh dấu xong.');
    expect(api.patchWith).toHaveBeenCalledWith('/admin/care-notes/note-2', { done: true }, undefined, { rejectUnauthorized: true });
    await screen.findByRole('button', { name: 'Mở lại' });

    fireEvent.click(screen.getByRole('button', { name: 'Mở lại' }));
    await screen.findByText('Đã mở lại ghi chú.');
    expect(api.patchWith).toHaveBeenLastCalledWith('/admin/care-notes/note-2', { done: false }, undefined, { rejectUnauthorized: true });
  });

  it('edits inline cleanly and surfaces 503 care_note_saved_unreadable without retrying', async () => {
    api.patchWith.mockRejectedValueOnce(
      Object.assign(new Error('Đã lưu thay đổi nhưng chưa đọc lại được. Tải lại trang, đừng gửi lại.'), {
        status: 503,
        code: 'care_note_saved_unreadable',
      }),
    );

    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    const card = screen.getByText('Đã trao đổi lộ trình Task 2').closest('.lp-note-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Sửa' }));
    fireEvent.change(within(card).getByLabelText('Sửa nội dung ghi chú'), { target: { value: 'Nội dung đã sửa' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Lưu thay đổi' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Đã lưu thay đổi nhưng chưa đọc lại được. Tải lại trang, đừng gửi lại.');
    expect(within(alert).getByRole('button', { name: 'Tải lại ghi chú' })).toBeTruthy();
    expect(screen.queryByText('Đã cập nhật ghi chú chăm sóc.')).toBeNull();
    expect(api.patchWith).toHaveBeenCalledTimes(1);
  });

  it('requires confirm before deleting and closes modal + locks actions on 409 note_locked until reload', async () => {
    let deleted = false;
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/care-notes')) {
        return Promise.resolve({ items: deleted ? [lockedNote, initialNote] : [editableNote, lockedNote, initialNote] });
      }
      return Promise.resolve(detail());
    });
    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    const card = screen.getByText('Đã trao đổi lộ trình Task 2').closest('.lp-note-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Xoá' }));
    const dlg = screen.getByRole('dialog');
    expect(dlg.textContent).toContain('Xoá ghi chú chăm sóc?');
    expect(api.deleteWith).not.toHaveBeenCalled();

    api.deleteWith.mockRejectedValueOnce(
      Object.assign(new Error('Ghi chú đã hết hạn xoá.'), { status: 409, code: 'note_locked' }),
    );
    fireEvent.click(within(dlg).getByRole('button', { name: 'Xoá ghi chú' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const reloadBtn = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    expect(screen.getAllByText('Ghi chú đã hết hạn xoá.').length).toBeGreaterThanOrEqual(1);
    expect((within(card).getByRole('button', { name: 'Xoá' }) as HTMLButtonElement).disabled).toBe(true);
    expect(api.deleteWith).toHaveBeenCalledWith(
      '/admin/care-notes/note-1',
      undefined,
      undefined,
      { noRedirect: false, rejectUnauthorized: true, signal: undefined },
    );

    fireEvent.click(reloadBtn);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Tải lại ghi chú' })).toBeNull());
    fireEvent.click(within(card).getByRole('button', { name: 'Xoá' }));
    const dlg2 = screen.getByRole('dialog');
    api.deleteWith.mockImplementationOnce(async () => {
      deleted = true;
      return null;
    });
    fireEvent.click(within(dlg2).getByRole('button', { name: 'Xoá ghi chú' }));
    await screen.findByText('Đã xoá ghi chú chăm sóc.');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('switches from Tổng quan via Thêm ghi chú, focuses compose textarea, and updates unchanged vs edited fields cleanly', async () => {
    nav.search = '';
    let notes = [editableNote];
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/overview')) {
        return Promise.resolve({
          sources_failed: [],
          alerts: { open: [], checked_off: [], undecided: [] },
          goal: { admin: { target_band: null, target_date: null }, learner: { target_band: null, exam_date: null }, conflict: false, estimated_band: null },
          continuity: { weeks: [], streak_days: 0, minutes_this_week: 0, minutes_last_week: 0 },
          assigned: { on_time: 0, late: 0, missing: 0, undecided: 0, open: [], overdue: [] },
          scores: { grammar: [], writing: [], speaking: [], mock: [], milestones: null },
          side: { due_notes: [], courses: null, credits_left: null, credits_carried: null },
        });
      }
      if (String(path).endsWith('/care-notes')) return Promise.resolve({ items: notes });
      return Promise.resolve(detail());
    });
    api.patchWith.mockImplementationOnce(async () => {
      const updated = { ...editableNote, body: 'Đã cập nhật nội dung' };
      notes = [updated];
      return { note: updated };
    });

    const { rerender } = render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByRole('link', { name: 'Thêm ghi chú' });
    fireEvent.click(screen.getByRole('link', { name: 'Thêm ghi chú' }));
    rerender(<AdminLearnerProfile learnerRef={U} />);

    const compose = await screen.findByLabelText('Nội dung ghi chú');
    expect(document.activeElement).toBe(compose);

    await screen.findByText('Đã trao đổi lộ trình Task 2');
    const card = screen.getByText('Đã trao đổi lộ trình Task 2').closest('.lp-note-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Sửa' }));
    // Unchanged save closes without network call
    fireEvent.click(within(card).getByRole('button', { name: 'Lưu thay đổi' }));
    expect(api.patchWith).not.toHaveBeenCalled();

    // Changed body sends minimal patch payload
    fireEvent.click(within(card).getByRole('button', { name: 'Sửa' }));
    fireEvent.change(within(card).getByLabelText('Sửa nội dung ghi chú'), { target: { value: 'Đã cập nhật nội dung' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Lưu thay đổi' }));
    await screen.findByText('Đã cập nhật ghi chú chăm sóc.');
    expect(api.patchWith).toHaveBeenCalledWith('/admin/care-notes/note-1', { body: 'Đã cập nhật nội dung' }, undefined, { rejectUnauthorized: true });
  });

  it('drops late care-note creation result after switching to another learner', async () => {
    const U2 = 'u-10000000-0000-0000-0000-0000000000b2';
    let resolveCreate: (v: unknown) => void = () => undefined;
    api.postWith.mockImplementation(() => new Promise((r) => { resolveCreate = r; }));
    api.getWith.mockImplementation((path: string) => {
      if (path.includes(U2)) {
        return path.endsWith('/care-notes') ? Promise.resolve({ items: [] }) : Promise.resolve(detail(U2, 'Trần Bảo Ngọc'));
      }
      return path.endsWith('/care-notes') ? Promise.resolve({ items: [initialNote] }) : Promise.resolve(detail());
    });

    const { rerender } = render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Mục tiêu ban đầu từ lúc nhập học');
    fireEvent.change(screen.getByLabelText('Nội dung ghi chú'), { target: { value: 'Ghi chú của A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú' }));

    rerender(<AdminLearnerProfile learnerRef={U2} />);
    await screen.findByText(/Trần Bảo Ngọc/, { selector: '.lp-crumb' });
    await screen.findByText('Chưa có ghi chú chăm sóc nào.');

    await act(async () => {
      resolveCreate({ note: { ...editableNote, body: 'Ghi chú của A' } });
      await Promise.resolve();
    });
    expect(screen.queryByText('Đã lưu ghi chú chăm sóc.')).toBeNull();
    expect(screen.queryByText('Ghi chú của A')).toBeNull();
  });

  it('locks care-note actions after 503 care_note_saved_unreadable until GET reload succeeds', async () => {
    let serverDoneAt: string | null = null;
    let listReadAttempt = 0;
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/care-notes')) {
        listReadAttempt += 1;
        if (listReadAttempt === 2) {
          return Promise.reject(Object.assign(new Error('Không đọc lại được danh sách.'), { status: 503 }));
        }
        return Promise.resolve({ items: [{ ...editableNote, done_at: serverDoneAt }] });
      }
      return Promise.resolve(detail());
    });
    api.patchWith.mockImplementationOnce(async () => {
      serverDoneAt = '2026-11-17T06:00:00Z';
      throw Object.assign(new Error('Đã lưu thay đổi nhưng chưa đọc lại được. Tải lại trang, đừng gửi lại.'), {
        status: 503,
        code: 'care_note_saved_unreadable',
      });
    });

    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    const card = screen.getByText('Đã trao đổi lộ trình Task 2').closest('.lp-note-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Đánh dấu xong' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Đã lưu thay đổi nhưng chưa đọc lại được.');
    expect((within(card).getByRole('button', { name: 'Đánh dấu xong' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(card).getByRole('button', { name: 'Sửa' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(card).getByRole('button', { name: 'Xoá' }) as HTMLButtonElement).disabled).toBe(true);

    // Clicking locked action does not fire a duplicate PATCH.
    fireEvent.click(within(card).getByRole('button', { name: 'Đánh dấu xong' }));
    expect(api.patchWith).toHaveBeenCalledTimes(1);

    // First reload fails: reconcile lock and banner MUST remain intact.
    fireEvent.click(within(alert).getByRole('button', { name: 'Tải lại ghi chú' }));
    await waitFor(() => { expect(listReadAttempt).toBe(2); });
    const stillLockedAlert = screen.getByRole('alert');
    expect(stillLockedAlert.textContent).toContain('Đã lưu thay đổi nhưng chưa đọc lại được.');
    expect((within(card).getByRole('button', { name: 'Đánh dấu xong' }) as HTMLButtonElement).disabled).toBe(true);

    // Second reload succeeds: refreshed state renders and buttons unlock.
    fireEvent.click(within(stillLockedAlert).getByRole('button', { name: 'Tải lại ghi chú' }));
    const reopenBtn = await within(card).findByRole('button', { name: 'Mở lại' });
    expect((reopenBtn as HTMLButtonElement).disabled).toBe(false);
    expect((within(card).getByRole('button', { name: 'Sửa' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: 'Tải lại ghi chú' })).toBeNull();
  });

  it('keeps compose draft and prevents duplicate POST on indeterminate network or 503 care_notes_unavailable failure until reload succeeds', async () => {
    let notes = [initialNote];
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/care-notes')) return Promise.resolve({ items: notes });
      return Promise.resolve(detail());
    });
    api.postWith.mockImplementationOnce(async () => {
      notes = [{ ...editableNote, id: 'note-committed', body: 'Ghi chú chưa đọc lại' }, ...notes];
      throw new TypeError('Failed to fetch');
    });

    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Mục tiêu ban đầu từ lúc nhập học');
    expect(api.getWith).toHaveBeenCalledWith(
      `/admin/learners/${U}/care-notes`,
      undefined,
      expect.objectContaining({ rejectUnauthorized: true }),
    );

    const textarea = screen.getByLabelText('Nội dung ghi chú') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Ghi chú chưa đọc lại' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú' }));

    const reloadBtn = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    expect(textarea.value).toBe('Ghi chú chưa đọc lại');
    const saveBtn = screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
    fireEvent.submit(textarea.closest('form') as HTMLFormElement);
    expect(api.postWith).toHaveBeenCalledTimes(1);

    fireEvent.click(reloadBtn);
    const list = await screen.findByRole('list');
    await within(list).findByText('Ghi chú chưa đọc lại');
    expect(textarea.value).toBe('Ghi chú chưa đọc lại');
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Chưa xác minh được lần gửi vừa rồi/)).toBeTruthy();
    expect(screen.queryByText(/đã được lưu và đã hiển thị/i)).toBeNull();
    fireEvent.submit(textarea.closest('form') as HTMLFormElement);
    expect(api.postWith).toHaveBeenCalledTimes(1);
    expect(within(list).getAllByText('Ghi chú chưa đọc lại')).toHaveLength(1);

    // Once the admin confirms the note is already in the list, discarding the draft unlocks compose without re-POSTing.
    fireEvent.click(screen.getByRole('button', { name: 'Xoá bản nháp' }));
    expect(textarea.value).toBe('');
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(false);
    expect(api.postWith).toHaveBeenCalledTimes(1);

    // Real backend outage shape on POST (503 care_notes_unavailable) must also lock and demand reload.
    api.postWith.mockRejectedValueOnce(
      Object.assign(new Error('Chưa kết nối được bảng ghi chú chăm sóc.'), {
        status: 503,
        code: 'care_notes_unavailable',
      }),
    );
    fireEvent.change(textarea, { target: { value: 'Ghi chú lúc DB lỗi 503' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú' }));
    await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    expect(textarea.value).toBe('Ghi chú lúc DB lỗi 503');
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps draft and unverified state without claiming success when POST fails before initial load and reload returns an older matching note', async () => {
    const olderDuplicate = {
      ...editableNote,
      id: 'note-older-duplicate',
      body: 'Ghi chú trùng nội dung cũ',
      next_action: 'Gọi phụ huynh',
      due_on: '2026-11-28',
    };
    let resolveInitialList: (v: { items: Array<Record<string, unknown>> }) => void = () => undefined;
    let listReadCount = 0;
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/care-notes')) {
        listReadCount += 1;
        if (listReadCount === 1) {
          return new Promise((resolve) => { resolveInitialList = resolve; });
        }
        return Promise.resolve({ items: [olderDuplicate, initialNote] });
      }
      return Promise.resolve(detail());
    });
    api.postWith.mockRejectedValueOnce(Object.assign(new Error('Gateway timeout'), { status: 504 }));

    render(<AdminLearnerProfile learnerRef={U} />);
    const textarea = await screen.findByLabelText('Nội dung ghi chú') as HTMLTextAreaElement;
    // Initial GET /care-notes is still pending (items === null) when admin submits with blank optional fields.
    expect(screen.getByText('Đang tải ghi chú…')).toBeTruthy();

    fireEvent.change(textarea, { target: { value: 'Ghi chú trùng nội dung cũ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú' }));

    const reloadBtn = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    await act(async () => {
      resolveInitialList({ items: [olderDuplicate, initialNote] });
      await Promise.resolve();
    });

    fireEvent.click(reloadBtn);
    const list = await screen.findByRole('list');
    await within(list).findByText('Ghi chú trùng nội dung cũ');

    // Older identical note MUST NOT verify the failed POST: keep draft, unverified state, lock, and zero success banner.
    expect(textarea.value).toBe('Ghi chú trùng nội dung cũ');
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Chưa xác minh được lần gửi vừa rồi/)).toBeTruthy();
    expect(screen.queryByText(/đã được lưu và đã hiển thị/i)).toBeNull();
    expect(screen.queryByText('Đã lưu ghi chú chăm sóc.')).toBeNull();
    expect(api.postWith).toHaveBeenCalledTimes(1);

    // Admin sees the POST was not recorded and explicitly unlocks to retry once.
    api.postWith.mockResolvedValueOnce({
      note: { ...editableNote, id: 'note-retried', body: 'Ghi chú trùng nội dung cũ', next_action: null, due_on: null },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Cho phép gửi lại' }));
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú' }));
    await waitFor(() => { expect(api.postWith).toHaveBeenCalledTimes(2); });
  });

  it('refreshes parent summary when recovering a 503 care_note_saved_unreadable edit', async () => {
    let currentBody = editableNote.body;
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/care-notes')) {
        return Promise.resolve({ items: [{ ...editableNote, body: currentBody }] });
      }
      return Promise.resolve(detail(U, 'Nguyễn Minh Anh', {
        author: 'Cô Hà', at: '2026-11-17T03:00:00Z', text: currentBody,
      }));
    });
    api.patchWith.mockImplementationOnce(async (_path: string, body: { body?: string }) => {
      currentBody = body.body ?? currentBody;
      throw Object.assign(new Error('Đã lưu thay đổi nhưng chưa đọc lại được. Tải lại trang, đừng gửi lại.'), {
        status: 503,
        code: 'care_note_saved_unreadable',
      });
    });

    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    const card = screen.getByText('Đã trao đổi lộ trình Task 2').closest('.lp-note-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Sửa' }));
    fireEvent.change(within(card).getByLabelText('Sửa nội dung ghi chú'), { target: { value: 'Nội dung sau đối chiếu' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Lưu thay đổi' }));

    const reloadBtn = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    fireEvent.click(reloadBtn);

    await waitFor(() => {
      expect(screen.getAllByText(/Nội dung sau đối chiếu/).length).toBeGreaterThanOrEqual(2);
    });
    expect(screen.getByText('Đã cập nhật ghi chú chăm sóc.')).toBeTruthy();
  });

  it('refreshes parent summary and overview when a care-note write completes after switching to Tổng quan', async () => {
    let resolveCreate: (v: unknown) => void = () => undefined;
    let saved = false;
    api.postWith.mockImplementationOnce(() => new Promise((r) => { resolveCreate = r; }));
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/overview')) {
        return Promise.resolve({
          sources_failed: [],
          alerts: { open: [], checked_off: [], undecided: [] },
          goal: { admin: { target_band: null, target_date: null }, learner: { target_band: null, exam_date: null }, conflict: false, estimated_band: null },
          continuity: { weeks: [], streak_days: 0, minutes_this_week: 0, minutes_last_week: 0 },
          assigned: { on_time: 0, late: 0, missing: 0, undecided: 0, open: [], overdue: [] },
          scores: { grammar: [], writing: [], speaking: [], mock: [], milestones: null },
          side: {
            due_notes: saved ? [{ id: 'note-late', body: 'Nhắc sau chuyển tab', next_action: 'Gọi phụ huynh', due_on: '2026-11-28' }] : [],
            courses: null, credits_left: null, credits_carried: null,
          },
        });
      }
      if (String(path).endsWith('/care-notes')) return Promise.resolve({ items: [initialNote] });
      return Promise.resolve(detail(U, 'Nguyễn Minh Anh', saved
        ? { author: 'Cô Hà', at: '2026-11-17T06:30:00Z', text: 'Nhắc sau chuyển tab' }
        : null));
    });

    const { rerender } = render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Mục tiêu ban đầu từ lúc nhập học');
    fireEvent.change(screen.getByLabelText('Nội dung ghi chú'), { target: { value: 'Nhắc sau chuyển tab' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú' }));

    // Switch to Tổng quan before POST resolves (initial overview has no due_notes).
    fireEvent.click(screen.getByRole('link', { name: 'Tổng quan' }));
    rerender(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Mục tiêu và ngày thi');
    expect(screen.queryByText('Nhắc sau chuyển tab')).toBeNull();

    saved = true;
    await act(async () => {
      resolveCreate({ note: { ...editableNote, id: 'note-late', body: 'Nhắc sau chuyển tab', next_action: 'Gọi phụ huynh', due_on: '2026-11-28' } });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getAllByText(/Nhắc sau chuyển tab/).length).toBeGreaterThanOrEqual(2);
    });
  });

  it('reloads the reopened Ghi chú tab when a care-note write finishes after leaving and returning', async () => {
    let resolveCreate: (v: unknown) => void = () => undefined;
    let notes: Array<Record<string, unknown>> = [initialNote];
    api.postWith.mockImplementationOnce(() => new Promise((r) => { resolveCreate = r; }));
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/overview')) {
        return Promise.resolve({
          sources_failed: [],
          alerts: { open: [], checked_off: [], undecided: [] },
          goal: { admin: { target_band: null, target_date: null }, learner: { target_band: null, exam_date: null }, conflict: false, estimated_band: null },
          continuity: { weeks: [], streak_days: 0, minutes_this_week: 0, minutes_last_week: 0 },
          assigned: { on_time: 0, late: 0, missing: 0, undecided: 0, open: [], overdue: [] },
          scores: { grammar: [], writing: [], speaking: [], mock: [], milestones: null },
          side: { due_notes: [], courses: null, credits_left: null, credits_carried: null },
        });
      }
      if (String(path).endsWith('/care-notes')) return Promise.resolve({ items: notes });
      return Promise.resolve(detail());
    });

    const { rerender } = render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Mục tiêu ban đầu từ lúc nhập học');
    fireEvent.change(screen.getByLabelText('Nội dung ghi chú'), { target: { value: 'Bản mới sau khi quay lại tab' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú' }));

    // Leave Ghi chú and return before POST settles: reopened tab initially reads stale list.
    fireEvent.click(screen.getByRole('link', { name: 'Tổng quan' }));
    rerender(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Mục tiêu và ngày thi');

    fireEvent.click(screen.getByRole('link', { name: 'Ghi chú chăm sóc' }));
    rerender(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Mục tiêu ban đầu từ lúc nhập học');
    expect(within(screen.getByRole('list')).queryByText('Bản mới sau khi quay lại tab')).toBeNull();
    expect((screen.getByLabelText('Nội dung ghi chú') as HTMLTextAreaElement).disabled).toBe(true);

    // Now the in-flight write resolves on the server: reopened tab MUST reload and display the new note.
    const created = { ...editableNote, id: 'note-reopened', body: 'Bản mới sau khi quay lại tab', next_action: null, due_on: null };
    notes = [created, initialNote];
    await act(async () => {
      resolveCreate({ note: created });
      await Promise.resolve();
    });

    await within(screen.getByRole('list')).findByText('Bản mới sau khi quay lại tab');
    expect((screen.getByLabelText('Nội dung ghi chú') as HTMLTextAreaElement).value).toBe('');
  });

  it('keeps reload lock and prior items intact when GET reload returns null, malformed payload, or invalid row element, and enforces rejectUnauthorized on care-notes GET', async () => {
    let listReadAttempt = 0;
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/care-notes')) {
        listReadAttempt += 1;
        if (listReadAttempt === 2) return Promise.resolve(null);
        if (listReadAttempt === 3) return Promise.resolve({});
        if (listReadAttempt === 4) return Promise.resolve({ items: [null] });
        if (listReadAttempt === 5) return Promise.reject(Object.assign(new Error('Hết phiên'), { status: 401 }));
        return Promise.resolve({ items: [editableNote, initialNote] });
      }
      return Promise.resolve(detail());
    });
    api.postWith.mockResolvedValueOnce({ note: { body: 'Thiếu id' } });

    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');
    expect(api.getWith).toHaveBeenCalledWith(
      `/admin/learners/${U}/care-notes`,
      undefined,
      expect.objectContaining({ rejectUnauthorized: true }),
    );

    const textarea = screen.getByLabelText('Nội dung ghi chú') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Thiếu id' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú' }));

    const reloadBtn = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    expect(textarea.value).toBe('Thiếu id');
    expect(screen.queryByText('Đã lưu ghi chú chăm sóc.')).toBeNull();

    // First reload returns null (e.g. silent 401 redirect without throw): lock and prior list MUST stay intact.
    fireEvent.click(reloadBtn);
    await waitFor(() => { expect(listReadAttempt).toBe(2); });
    expect(screen.getByRole('button', { name: 'Tải lại ghi chú' })).toBeTruthy();
    expect(screen.getByText('Đã trao đổi lộ trình Task 2')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(true);

    // Second reload returns malformed {}: lock and prior list MUST STILL stay intact.
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại ghi chú' }));
    await waitFor(() => { expect(listReadAttempt).toBe(3); });
    expect(screen.getByRole('button', { name: 'Tải lại ghi chú' })).toBeTruthy();
    expect(screen.getByText('Đã trao đổi lộ trình Task 2')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(true);

    // Third reload returns malformed row element { items: [null] }: lock and prior list MUST STILL stay intact.
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại ghi chú' }));
    await waitFor(() => { expect(listReadAttempt).toBe(4); });
    expect(screen.getByRole('button', { name: 'Tải lại ghi chú' })).toBeTruthy();
    expect(screen.getByText('Đã trao đổi lộ trình Task 2')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(true);

    // Fourth reload rejects 401 directly: lock stays intact and error surfaces cleanly.
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại ghi chú' }));
    await waitFor(() => { expect(listReadAttempt).toBe(5); });
    expect(screen.getByRole('button', { name: 'Tải lại ghi chú' })).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps pending POST locked across tab switch and preserves 503 care_notes_unavailable lock/draft after returning', async () => {
    let rejectCreate: (err: unknown) => void = () => undefined;
    api.postWith.mockImplementationOnce(() => new Promise((_r, reject) => { rejectCreate = reject; }));
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/overview')) {
        return Promise.resolve({
          sources_failed: [],
          alerts: { open: [], checked_off: [], undecided: [] },
          goal: { admin: { target_band: null, target_date: null }, learner: { target_band: null, exam_date: null }, conflict: false, estimated_band: null },
          continuity: { weeks: [], streak_days: 0, minutes_this_week: 0, minutes_last_week: 0 },
          assigned: { on_time: 0, late: 0, missing: 0, undecided: 0, open: [], overdue: [] },
          scores: { grammar: [], writing: [], speaking: [], mock: [], milestones: null },
          side: { due_notes: [], courses: null, credits_left: null, credits_carried: null },
        });
      }
      if (String(path).endsWith('/care-notes')) return Promise.resolve({ items: [editableNote, initialNote] });
      return Promise.resolve(detail());
    });

    const { rerender } = render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    fireEvent.change(screen.getByLabelText('Nội dung ghi chú'), { target: { value: 'Nháp qua chuyển tab' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú' }));

    // Leave to Tổng quan and return to Ghi chú while POST is still pending.
    fireEvent.click(screen.getByRole('link', { name: 'Tổng quan' }));
    rerender(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Mục tiêu và ngày thi');

    fireEvent.click(screen.getByRole('link', { name: 'Ghi chú chăm sóc' }));
    rerender(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    // Reopened tab MUST keep draft and in-flight lock so a second click cannot duplicate POST.
    const reopenedTextarea = screen.getByLabelText('Nội dung ghi chú') as HTMLTextAreaElement;
    expect(reopenedTextarea.value).toBe('Nháp qua chuyển tab');
    expect(reopenedTextarea.disabled).toBe(true);
    const busyBtn = screen.getByRole('button', { name: 'Đang lưu…' }) as HTMLButtonElement;
    expect(busyBtn.disabled).toBe(true);
    fireEvent.submit(reopenedTextarea.closest('form') as HTMLFormElement);
    expect(api.postWith).toHaveBeenCalledTimes(1);

    // When the in-flight POST later fails with 503 care_notes_unavailable, the reopened tab locks & preserves draft.
    await act(async () => {
      rejectCreate(Object.assign(new Error('Chưa kết nối được bảng ghi chú chăm sóc.'), {
        status: 503,
        code: 'care_notes_unavailable',
      }));
      await Promise.resolve();
    });

    await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    expect((screen.getByLabelText('Nội dung ghi chú') as HTMLTextAreaElement).value).toBe('Nháp qua chuyển tab');
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('treats 503 care_notes_unavailable on PATCH as indeterminate and requires reload before retrying', async () => {
    api.patchWith.mockRejectedValueOnce(
      Object.assign(new Error('Chưa kết nối được bảng ghi chú chăm sóc.'), {
        status: 503,
        code: 'care_notes_unavailable',
      }),
    );

    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    const card = screen.getByText('Đã trao đổi lộ trình Task 2').closest('.lp-note-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Đánh dấu xong' }));

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByRole('button', { name: 'Tải lại ghi chú' })).toBeTruthy();
    expect((within(card).getByRole('button', { name: 'Đánh dấu xong' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps "Cho phép gửi lại" disabled on tab return until the care-notes list finishes loading without error', async () => {
    let notesAttempt = 0;
    let resolveReturnedNotes: (v: unknown) => void = () => undefined;
    let rejectRetryNotes: (e: unknown) => void = () => undefined;
    api.postWith.mockRejectedValueOnce(new TypeError('network down'));
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/overview')) {
        return Promise.resolve({
          sources_failed: [],
          alerts: { open: [], checked_off: [], undecided: [] },
          goal: { admin: { target_band: null, target_date: null }, learner: { target_band: null, exam_date: null }, conflict: false, estimated_band: null },
          continuity: { weeks: [], streak_days: 0, minutes_this_week: 0, minutes_last_week: 0 },
          assigned: { on_time: 0, late: 0, missing: 0, undecided: 0, open: [], overdue: [] },
          scores: { grammar: [], writing: [], speaking: [], mock: [], milestones: null },
          side: { due_notes: [], courses: null, credits_left: null, credits_carried: null },
        });
      }
      if (String(path).endsWith('/care-notes')) {
        notesAttempt += 1;
        if (notesAttempt === 3) return new Promise((r) => { resolveReturnedNotes = r; });
        if (notesAttempt === 4) return new Promise((_r, rej) => { rejectRetryNotes = rej; });
        return Promise.resolve({ items: [editableNote, initialNote] });
      }
      return Promise.resolve(detail());
    });

    const { rerender } = render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    fireEvent.change(screen.getByLabelText('Nội dung ghi chú'), { target: { value: 'Nháp chưa xác minh' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú' }));
    const reloadBtn = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    fireEvent.click(reloadBtn);
    await screen.findByRole('button', { name: 'Cho phép gửi lại' });

    // Switch to Tổng quan and return: list GET #3 is pending so unlock button MUST stay disabled.
    fireEvent.click(screen.getByRole('link', { name: 'Tổng quan' }));
    rerender(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Mục tiêu và ngày thi');

    fireEvent.click(screen.getByRole('link', { name: 'Ghi chú chăm sóc' }));
    rerender(<AdminLearnerProfile learnerRef={U} />);
    const unlockBtn = await screen.findByRole('button', { name: 'Cho phép gửi lại' }) as HTMLButtonElement;
    expect(unlockBtn.disabled).toBe(true);

    // If GET #3 resolves, unlock button enables; trigger reload #4 and fail it -> must stay disabled again.
    await act(async () => {
      resolveReturnedNotes({ items: [editableNote, initialNote] });
      await Promise.resolve();
    });
    expect((screen.getByRole('button', { name: 'Cho phép gửi lại' }) as HTMLButtonElement).disabled).toBe(false);

    // Simulate failed GET after another tab return.
    fireEvent.click(screen.getByRole('link', { name: 'Tổng quan' }));
    rerender(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Mục tiêu và ngày thi');
    fireEvent.click(screen.getByRole('link', { name: 'Ghi chú chăm sóc' }));
    rerender(<AdminLearnerProfile learnerRef={U} />);
    expect((screen.getByRole('button', { name: 'Cho phép gửi lại' }) as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      rejectRetryNotes(new TypeError('load failed'));
      await Promise.resolve();
    });
    expect((screen.getByRole('button', { name: 'Cho phép gửi lại' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('preserves inline edit draft across indeterminate PATCH error, tab switch, and reload without duplicate PATCH', async () => {
    api.patchWith.mockRejectedValueOnce(
      Object.assign(new Error('Chưa kết nối được bảng ghi chú chăm sóc.'), {
        status: 503,
        code: 'care_notes_unavailable',
      }),
    );
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/overview')) {
        return Promise.resolve({
          sources_failed: [],
          alerts: { open: [], checked_off: [], undecided: [] },
          goal: { admin: { target_band: null, target_date: null }, learner: { target_band: null, exam_date: null }, conflict: false, estimated_band: null },
          continuity: { weeks: [], streak_days: 0, minutes_this_week: 0, minutes_last_week: 0 },
          assigned: { on_time: 0, late: 0, missing: 0, undecided: 0, open: [], overdue: [] },
          scores: { grammar: [], writing: [], speaking: [], mock: [], milestones: null },
          side: { due_notes: [], courses: null, credits_left: null, credits_carried: null },
        });
      }
      if (String(path).endsWith('/care-notes')) return Promise.resolve({ items: [editableNote, initialNote] });
      return Promise.resolve(detail());
    });

    const { rerender } = render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    const card = screen.getByText('Đã trao đổi lộ trình Task 2').closest('.lp-note-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Sửa' }));

    const editTextarea = screen.getByLabelText('Sửa nội dung ghi chú') as HTMLTextAreaElement;
    fireEvent.change(editTextarea, { target: { value: 'Bản sửa cần giữ lại sau 503' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));

    await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    expect((screen.getByLabelText('Sửa nội dung ghi chú') as HTMLTextAreaElement).value).toBe('Bản sửa cần giữ lại sau 503');
    expect((screen.getByRole('button', { name: 'Lưu thay đổi' }) as HTMLButtonElement).disabled).toBe(true);

    // Switch tabs and come back: draft still persisted and save still locked.
    fireEvent.click(screen.getByRole('link', { name: 'Tổng quan' }));
    rerender(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Mục tiêu và ngày thi');
    fireEvent.click(screen.getByRole('link', { name: 'Ghi chú chăm sóc' }));
    rerender(<AdminLearnerProfile learnerRef={U} />);

    const returnedEdit = await screen.findByLabelText('Sửa nội dung ghi chú') as HTMLTextAreaElement;
    expect(returnedEdit.value).toBe('Bản sửa cần giữ lại sau 503');
    expect((screen.getByRole('button', { name: 'Lưu thay đổi' }) as HTMLButtonElement).disabled).toBe(true);
    expect(api.patchWith).toHaveBeenCalledTimes(1);

    // Reload unchanged note: edit draft stays open and unlocked so admin can retry cleanly.
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại ghi chú' }));
    await waitFor(() => {
      expect((screen.getByRole('button', { name: 'Lưu thay đổi' }) as HTMLButtonElement).disabled).toBe(false);
    });
    expect((screen.getByLabelText('Sửa nội dung ghi chú') as HTMLTextAreaElement).value).toBe('Bản sửa cần giữ lại sau 503');
  });

  it('drops stale in-flight POST and onChanged updates when admin identity swaps on a mounted profile', async () => {
    let resolveCreate: (v: unknown) => void = () => undefined;
    api.postWith.mockImplementationOnce(() => new Promise((r) => { resolveCreate = r; }));

    const { rerender } = render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    fireEvent.change(screen.getByLabelText('Nội dung ghi chú'), { target: { value: 'Nháp admin 1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú' }));

    // Swap signed-in admin identity while mounted on the same learnerRef, then write new draft.
    me.id = 'admin-2';
    rerender(<AdminLearnerProfile learnerRef={U} />);
    expect(screen.getByText('Đang tải…')).toBeTruthy();
    const draftAdmin2 = await screen.findByLabelText('Nội dung ghi chú') as HTMLTextAreaElement;
    expect(draftAdmin2.value).toBe('');
    expect(draftAdmin2.disabled).toBe(false);
    fireEvent.change(draftAdmin2, { target: { value: 'Nháp riêng admin 2' } });

    await act(async () => {
      resolveCreate({ note: { ...editableNote, id: 'note-admin-1', body: 'Nháp admin 1' } });
      await Promise.resolve();
    });

    expect((screen.getByLabelText('Nội dung ghi chú') as HTMLTextAreaElement).value).toBe('Nháp riêng admin 2');
    expect(screen.queryByText('Đã lưu ghi chú chăm sóc.')).toBeNull();
  });

  it('rejects partial care note rows missing is_initial or editable so an active edit draft is never wiped', async () => {
    let listRead = 0;
    api.patchWith.mockRejectedValueOnce(new Error('503 timeout'));
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/overview')) {
        return Promise.resolve({
          sources_failed: [],
          alerts: { open: [], checked_off: [], undecided: [] },
          goal: { admin: { target_band: null, target_date: null }, learner: { target_band: null, exam_date: null }, conflict: false, estimated_band: null },
          continuity: { weeks: [], streak_days: 0, minutes_this_week: 0, minutes_last_week: 0 },
          assigned: { on_time: 0, late: 0, missing: 0, undecided: 0, open: [], overdue: [] },
          scores: { grammar: [], writing: [], speaking: [], mock: [], milestones: null },
          side: { due_notes: [], courses: null, credits_left: null, credits_carried: null },
        });
      }
      if (String(path).endsWith('/care-notes')) {
        listRead += 1;
        if (listRead === 2) {
          return Promise.resolve({ items: [{ id: 'note-1', body: 'Thiếu is_initial và editable' }] });
        }
        return Promise.resolve({ items: [editableNote, initialNote] });
      }
      return Promise.resolve(detail());
    });

    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    const card = screen.getByText('Đã trao đổi lộ trình Task 2').closest('.lp-note-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Sửa' }));
    const editTextarea = screen.getByLabelText('Sửa nội dung ghi chú') as HTMLTextAreaElement;
    fireEvent.change(editTextarea, { target: { value: 'Nháp sửa không được mất' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));

    await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại ghi chú' }));

    await screen.findByText(/danh sách ghi chú không hợp lệ/i);
    expect((screen.getByLabelText('Sửa nội dung ghi chú') as HTMLTextAreaElement).value).toBe('Nháp sửa không được mất');
    expect((screen.getByRole('button', { name: 'Lưu thay đổi' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Mục tiêu ban đầu từ lúc nhập học')).toBeTruthy();
  });

  it('disables Cho phép gửi lại while background reloadKey GET is pending', async () => {
    let notesRead = 0;
    let resolveReloadKeyGet: (v: { items: Array<Record<string, unknown>> }) => void = () => undefined;
    api.postWith.mockRejectedValueOnce(new Error('network timeout'));
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/overview')) {
        return Promise.resolve({
          sources_failed: [],
          alerts: { open: [], checked_off: [], undecided: [] },
          goal: { admin: { target_band: null, target_date: null }, learner: { target_band: null, exam_date: null }, conflict: false, estimated_band: null },
          continuity: { weeks: [], streak_days: 0, minutes_this_week: 0, minutes_last_week: 0 },
          assigned: { on_time: 0, late: 0, missing: 0, undecided: 0, open: [], overdue: [] },
          scores: { grammar: [], writing: [], speaking: [], mock: [], milestones: null },
          side: { due_notes: [], courses: null, credits_left: null, credits_carried: null },
        });
      }
      if (String(path).endsWith('/care-notes')) {
        notesRead += 1;
        if (notesRead === 1) return Promise.resolve({ items: [editableNote, initialNote] });
        return new Promise((resolve) => { resolveReloadKeyGet = resolve; });
      }
      return Promise.resolve(detail());
    });

    const { rerender } = render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    // Create fails ambiguously -> unverifiedCreate + reloadPrompt.
    fireEvent.change(screen.getByLabelText('Nội dung ghi chú'), { target: { value: 'Ghi chú treo' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú' }));
    await screen.findByRole('button', { name: 'Tải lại ghi chú' });

    // Reload once -> clears reloadPrompt and exposes enabled "Cho phép gửi lại" while unverifiedCreate stays true.
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại ghi chú' }));
    await waitFor(() => expect(notesRead).toBe(2));
    await act(async () => {
      resolveReloadKeyGet({ items: [editableNote, initialNote] });
      await Promise.resolve();
    });
    const resend = await screen.findByRole('button', { name: 'Cho phép gửi lại' }) as HTMLButtonElement;
    expect(resend.disabled).toBe(false);

    // Switch to Tổng quan, trigger an unmounted write while switching back to Ghi chú: reloadKey GET holds resend disabled!
    let resolveDone: (v: unknown) => void = () => undefined;
    api.patchWith.mockImplementationOnce(() => new Promise((resolve) => { resolveDone = resolve; }));
    const card = screen.getByText('Đã trao đổi lộ trình Task 2').closest('.lp-note-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Đánh dấu xong' }));
    fireEvent.click(screen.getByRole('link', { name: 'Tổng quan' }));
    rerender(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Mục tiêu và ngày thi');

    let resolveTabGet: (v: { items: Array<Record<string, unknown>> }) => void = () => undefined;
    let resolveBackgroundReloadKeyGet: (v: { items: Array<Record<string, unknown>> }) => void = () => undefined;
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/overview')) {
        return Promise.resolve({
          sources_failed: [],
          alerts: { open: [], checked_off: [], undecided: [] },
          goal: { admin: { target_band: null, target_date: null }, learner: { target_band: null, exam_date: null }, conflict: false, estimated_band: null },
          continuity: { weeks: [], streak_days: 0, minutes_this_week: 0, minutes_last_week: 0 },
          assigned: { on_time: 0, late: 0, missing: 0, undecided: 0, open: [], overdue: [] },
          scores: { grammar: [], writing: [], speaking: [], mock: [], milestones: null },
          side: { due_notes: [], courses: null, credits_left: null, credits_carried: null },
        });
      }
      if (String(path).endsWith('/care-notes')) {
        notesRead += 1;
        if (notesRead === 3) return new Promise((resolve) => { resolveTabGet = resolve; });
        return new Promise((resolve) => { resolveBackgroundReloadKeyGet = resolve; });
      }
      return Promise.resolve(detail());
    });

    fireEvent.click(screen.getByRole('link', { name: 'Ghi chú chăm sóc' }));
    rerender(<AdminLearnerProfile learnerRef={U} />);
    await waitFor(() => expect(notesRead).toBe(3));
    await act(async () => {
      resolveTabGet({ items: [editableNote, initialNote] });
      await Promise.resolve();
    });
    expect((await screen.findByRole('button', { name: 'Cho phép gửi lại' }) as HTMLButtonElement).disabled).toBe(true);

    // Resolve the unmounted write: busy becomes false AND reloadKey increments, so listLoading MUST keep resend disabled.
    await act(async () => {
      resolveDone({ note: { ...editableNote, done_at: '2026-12-03T10:00:00Z' } });
      await Promise.resolve();
    });
    await waitFor(() => expect(notesRead).toBe(4));
    expect((screen.getByRole('button', { name: 'Cho phép gửi lại' }) as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      resolveBackgroundReloadKeyGet({ items: [{ ...editableNote, done_at: '2026-12-03T10:00:00Z' }, initialNote] });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect((screen.getByRole('button', { name: 'Cho phép gửi lại' }) as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it('drops A -> B -> A stale POST and A -> B loadDetail callbacks on mounted profile swaps', async () => {
    let resolveCreateA: (v: unknown) => void = () => undefined;
    let holdDetailRead = false;
    let heldDetailReads = 0;
    let resolveDetailA: (v: unknown) => void = () => undefined;
    let notes = [editableNote, initialNote];

    api.postWith.mockImplementationOnce(() => new Promise((r) => { resolveCreateA = r; }));
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/care-notes')) return Promise.resolve({ items: notes });
      if (String(path).endsWith('/overview')) {
        return Promise.resolve({
          sources_failed: [],
          alerts: { open: [], checked_off: [], undecided: [] },
          goal: { admin: { target_band: null, target_date: null }, learner: { target_band: null, exam_date: null }, conflict: false, estimated_band: null },
          continuity: { weeks: [], streak_days: 0, minutes_this_week: 0, minutes_last_week: 0 },
          assigned: { on_time: 0, late: 0, missing: 0, undecided: 0, open: [], overdue: [] },
          scores: { grammar: [], writing: [], speaking: [], mock: [], milestones: null },
          side: { due_notes: [], courses: null, credits_left: null, credits_carried: null },
        });
      }
      if (holdDetailRead) {
        holdDetailRead = false;
        heldDetailReads += 1;
        return new Promise((r) => { resolveDetailA = r; });
      }
      return Promise.resolve(detail());
    });

    const { rerender } = render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    // Start POST under admin-1, swap admin-1 -> admin-2 -> admin-1 cleanly via careGenRef.
    fireEvent.change(screen.getByLabelText('Nội dung ghi chú'), { target: { value: 'Nháp A lần 1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú' }));

    me.id = 'admin-2';
    rerender(<AdminLearnerProfile learnerRef={U} />);
    me.id = 'admin-1';
    rerender(<AdminLearnerProfile learnerRef={U} />);

    // Write a new draft in the second admin-1 generation, then settle the old admin-1 POST: must be ignored!
    const draftSecondA = await screen.findByLabelText('Nội dung ghi chú') as HTMLTextAreaElement;
    expect(draftSecondA.value).toBe('');
    fireEvent.change(draftSecondA, { target: { value: 'Nháp A lần 2' } });
    await act(async () => {
      resolveCreateA({ note: { ...editableNote, id: 'note-old-a', body: 'Nháp A lần 1', next_action: null, due_on: null } });
      await Promise.resolve();
    });
    expect((screen.getByLabelText('Nội dung ghi chú') as HTMLTextAreaElement).value).toBe('Nháp A lần 2');
    expect(screen.queryByText('Đã lưu ghi chú chăm sóc.')).toBeNull();

    // Verify loadDetail fired by admin-1 write drops if admin swaps admin-1 -> admin-2 while detail GET is pending.
    holdDetailRead = true;
    const noteNewA = { ...editableNote, id: 'note-new-a', body: 'Nháp A lần 2', next_action: null, due_on: null };
    api.postWith.mockImplementationOnce(async () => {
      notes = [noteNewA, editableNote, initialNote];
      return { note: noteNewA };
    });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú' }));
    await waitFor(() => expect(heldDetailReads).toBe(1));

    me.id = 'admin-2';
    rerender(<AdminLearnerProfile learnerRef={U} />);
    await act(async () => {
      resolveDetailA(detail(U, 'Học viên Cũ Của Admin A'));
      await Promise.resolve();
    });
    expect(screen.queryByText('Học viên Cũ Của Admin A')).toBeNull();
  });

  it('reloads same-URL profile when admin session changes while initial loadDetail is pending and drops stale response', async () => {
    let detailReads = 0;
    let resolveAdmin1: (v: unknown) => void = () => undefined;
    let resolveAdmin2: (v: unknown) => void = () => undefined;

    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/care-notes')) return Promise.resolve({ items: [editableNote, initialNote] });
      if (String(path).endsWith('/overview')) {
        return Promise.resolve({
          sources_failed: [],
          alerts: { open: [], checked_off: [], undecided: [] },
          goal: { admin: { target_band: null, target_date: null }, learner: { target_band: null, exam_date: null }, conflict: false, estimated_band: null },
          continuity: { weeks: [], streak_days: 0, minutes_this_week: 0, minutes_last_week: 0 },
          assigned: { on_time: 0, late: 0, missing: 0, undecided: 0, open: [], overdue: [] },
          scores: { grammar: [], writing: [], speaking: [], mock: [], milestones: null },
          side: { due_notes: [], courses: null, credits_left: null, credits_carried: null },
        });
      }
      detailReads += 1;
      if (detailReads === 1) return new Promise((resolve) => { resolveAdmin1 = resolve; });
      if (detailReads === 2) return new Promise((resolve) => { resolveAdmin2 = resolve; });
      return Promise.resolve(detail(U, 'Học viên Đổi Lần 3'));
    });

    const { rerender } = render(<AdminLearnerProfile learnerRef={U} />);
    expect(screen.getByText('Đang tải…')).toBeTruthy();
    await waitFor(() => expect(detailReads).toBe(1));

    // Switch admin while initial loadDetail is still pending on the same learnerRef URL.
    me.id = 'admin-2';
    rerender(<AdminLearnerProfile learnerRef={U} />);
    await waitFor(() => expect(detailReads).toBe(2));
    expect(screen.getByText('Đang tải…')).toBeTruthy();

    // Old admin-1 read resolves first -> must be dropped so admin-2 stays loading for its own response.
    await act(async () => {
      resolveAdmin1(detail(U, 'Hồ sơ Của Admin 1'));
      await Promise.resolve();
    });
    expect(screen.queryByText('Hồ sơ Của Admin 1')).toBeNull();
    expect(screen.getByText('Đang tải…')).toBeTruthy();

    // New admin-2 read resolves -> renders admin-2 profile cleanly instead of staying stuck on Đang tải….
    await act(async () => {
      resolveAdmin2(detail(U, 'Hồ sơ Của Admin 2'));
      await Promise.resolve();
    });
    await screen.findByText('Hồ sơ Của Admin 2');
    expect(screen.queryByText('Hồ sơ Của Admin 1')).toBeNull();

    // Switching back to admin-1 clears the admin-2 snapshot and triggers a fresh loadDetail for the URL.
    me.id = 'admin-1';
    rerender(<AdminLearnerProfile learnerRef={U} />);
    expect(screen.queryByText('Hồ sơ Của Admin 2')).toBeNull();
    await waitFor(() => expect(detailReads).toBe(3));
    await screen.findByText('Học viên Đổi Lần 3');
  });

  it('aborts in-flight getLearnerDetail AbortSignal when admin switches on same URL and ignores late 401/AbortError', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    let rejectAdmin1: (err: unknown) => void = () => undefined;
    let resolveAdmin2: (v: unknown) => void = () => undefined;
    let reads = 0;

    api.getWith.mockImplementation((path: string, _query?: unknown, opts?: { signal?: AbortSignal }) => {
      if (String(path).endsWith('/care-notes')) return Promise.resolve({ items: [editableNote, initialNote] });
      if (String(path).endsWith('/overview')) {
        return Promise.resolve({
          sources_failed: [],
          alerts: { open: [], checked_off: [], undecided: [] },
          goal: { admin: { target_band: null, target_date: null }, learner: { target_band: null, exam_date: null }, conflict: false, estimated_band: null },
          continuity: { weeks: [], streak_days: 0, minutes_this_week: 0, minutes_last_week: 0 },
          assigned: { on_time: 0, late: 0, missing: 0, undecided: 0, open: [], overdue: [] },
          scores: { grammar: [], writing: [], speaking: [], mock: [], milestones: null },
          side: { due_notes: [], courses: null, credits_left: null, credits_carried: null },
        });
      }
      reads += 1;
      signals.push(opts?.signal);
      if (reads === 1) return new Promise((_r, reject) => { rejectAdmin1 = reject; });
      return new Promise((resolve) => { resolveAdmin2 = resolve; });
    });

    const { rerender } = render(<AdminLearnerProfile learnerRef={U} />);
    await waitFor(() => expect(reads).toBe(1));
    expect(signals[0]?.aborted).toBe(false);

    me.id = 'admin-2';
    rerender(<AdminLearnerProfile learnerRef={U} />);
    await waitFor(() => expect(reads).toBe(2));
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    // Late 401/AbortError from aborted admin-1 read must not render an error or replace admin-2 loading state.
    await act(async () => {
      rejectAdmin1(Object.assign(new Error('Unauthorized'), { status: 401, name: 'AbortError' }));
      await Promise.resolve();
    });
    expect(screen.queryByText(/Chưa tải được hồ sơ/)).toBeNull();
    expect(screen.getByText('Đang tải…')).toBeTruthy();

    await act(async () => {
      resolveAdmin2(detail(U, 'Hồ sơ Admin 2 Sau Abort'));
      await Promise.resolve();
    });
    await screen.findByText('Hồ sơ Admin 2 Sau Abort');
  });

  it('rejects PATCH returning mismatched note.id and surfaces 401 auth errors on POST/PATCH without indeterminate null', async () => {
    api.patchWith.mockResolvedValueOnce({ note: { ...editableNote, id: 'wrong-note-id', body: 'Đã sửa' } });

    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    const card = screen.getByText('Đã trao đổi lộ trình Task 2').closest('.lp-note-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Sửa' }));
    fireEvent.change(within(card).getByLabelText('Sửa nội dung ghi chú'), { target: { value: 'Đã sửa' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Lưu thay đổi' }));

    await screen.findByText(/Máy chủ chưa xác nhận việc lưu ghi chú/);
    expect(screen.queryByText('Đã cập nhật ghi chú chăm sóc.')).toBeNull();
    expect((within(card).getByLabelText('Sửa nội dung ghi chú') as HTMLTextAreaElement).value).toBe('Đã sửa');
    expect(api.patchWith).toHaveBeenCalledWith(
      '/admin/care-notes/note-1',
      { body: 'Đã sửa' },
      undefined,
      { rejectUnauthorized: true },
    );

    const reloadBtn = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    fireEvent.click(reloadBtn);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Tải lại ghi chú' })).toBeNull());

    // 401 auth rejection on PATCH surfaces auth notice cleanly (edit form stays open after reloadAll).
    api.patchWith.mockRejectedValueOnce(Object.assign(new Error('Phiên đăng nhập đã hết hạn.'), { status: 401 }));
    fireEvent.change(within(card).getByLabelText('Sửa nội dung ghi chú'), { target: { value: 'Thử 401 PATCH' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Lưu thay đổi' }));
    await screen.findByText(/Phiên đăng nhập đã hết hạn\./);
    fireEvent.click(within(card).getByRole('button', { name: 'Huỷ' }));

    // 401 auth rejection on POST surfaces auth notice cleanly with rejectUnauthorized: true.
    api.postWith.mockRejectedValueOnce(Object.assign(new Error('Phiên đăng nhập đã hết hạn.'), { status: 401 }));
    fireEvent.change(screen.getByLabelText('Nội dung ghi chú'), { target: { value: 'Thử 401 POST' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú' }));
    await screen.findByText(/Phiên đăng nhập đã hết hạn\./);
    expect(api.postWith).toHaveBeenLastCalledWith(
      `/admin/learners/${U}/care-notes`,
      { body: 'Thử 401 POST', next_action: null, due_on: null },
      undefined,
      { rejectUnauthorized: true },
    );
  });

  it('tracks acknowledged note.id when loadNotes fails after valid POST ACK, omits Cho phép gửi lại, and reconciles on reload with only 1 POST', async () => {
    let notesReads = 0;
    const createdNote = {
      ...editableNote,
      id: 'note-created-unread',
      body: 'Nháp sau readback lỗi',
      next_action: null,
      due_on: null,
    };
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/care-notes')) {
        notesReads += 1;
        if (notesReads === 1) return Promise.resolve({ items: [editableNote, initialNote] });
        if (notesReads === 2) return Promise.reject(Object.assign(new Error('503 readback failed'), { status: 503 }));
        return Promise.resolve({ items: [createdNote, editableNote, initialNote] });
      }
      return Promise.resolve(detail());
    });
    api.postWith.mockResolvedValueOnce({ note: createdNote });

    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    const textarea = screen.getByLabelText('Nội dung ghi chú') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Nháp sau readback lỗi' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú' }));

    const reloadBtn = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    expect(screen.getByText(/Đã lưu ghi chú, chưa làm mới danh sách/i)).toBeTruthy();
    expect(screen.queryByText(/Chưa xác minh được lần gửi vừa rồi/i)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cho phép gửi lại' })).toBeNull();
    expect(textarea.value).toBe('Nháp sau readback lỗi');
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText('Đã lưu ghi chú chăm sóc.')).toBeNull();

    // Reload finds matching acknowledged note.id -> displays it, clears draft/lock, never sends a second POST.
    fireEvent.click(reloadBtn);
    await within(screen.getByRole('list')).findByText('Nháp sau readback lỗi');
    await screen.findByText('Đã lưu ghi chú chăm sóc.');
    expect(screen.queryByRole('button', { name: 'Tải lại ghi chú' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cho phép gửi lại' })).toBeNull();
    expect((screen.getByLabelText('Nội dung ghi chú') as HTMLTextAreaElement).value).toBe('');
    expect(api.postWith).toHaveBeenCalledTimes(1);
  });

  it('keeps acknowledgedCreateId, draft, and lock when immediate readback and first reload omit created.id, clearing only once present', async () => {
    let notesReads = 0;
    const createdNote = {
      ...editableNote,
      id: 'note-stale-readback',
      body: 'Ghi chú chờ xuất hiện',
      next_action: null,
      due_on: null,
    };
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/care-notes')) {
        notesReads += 1;
        // Read 1: initial mount; Read 2: immediate post-create readback (stale); Read 3: first reload (still stale); Read 4: includes createdNote.
        return Promise.resolve({ items: notesReads >= 4 ? [createdNote, editableNote, initialNote] : [editableNote, initialNote] });
      }
      return Promise.resolve(detail());
    });
    api.postWith.mockResolvedValueOnce({ note: createdNote });

    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    const textarea = screen.getByLabelText('Nội dung ghi chú') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Ghi chú chờ xuất hiện' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú' }));

    const reloadBtn1 = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    expect(textarea.value).toBe('Ghi chú chờ xuất hiện');
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText('Đã lưu ghi chú chăm sóc.')).toBeNull();

    // First reload still omits createdNote.id -> draft and lock MUST remain intact.
    fireEvent.click(reloadBtn1);
    const reloadBtn2 = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    await waitFor(() => expect(notesReads).toBe(3));
    expect(textarea.value).toBe('Ghi chú chờ xuất hiện');
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText('Đã lưu ghi chú chăm sóc.')).toBeNull();

    // Second reload includes createdNote.id -> clears draft, unlocks compose, shows success, still only 1 POST.
    fireEvent.click(reloadBtn2);
    await within(screen.getByRole('list')).findByText('Ghi chú chờ xuất hiện');
    await screen.findByText('Đã lưu ghi chú chăm sóc.');
    expect(textarea.value).toBe('');
    expect(screen.queryByRole('button', { name: 'Tải lại ghi chú' })).toBeNull();
    expect(api.postWith).toHaveBeenCalledTimes(1);
  });

  it('refuses to report success and locks notes when toggle-done, edit, or delete readback returns stale list', async () => {
    let notes = [editableNote, lockedNote, initialNote];
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/care-notes')) return Promise.resolve({ items: notes });
      return Promise.resolve(detail());
    });

    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    // 1) Toggle done returns ACK, but GET returns stale done_at: null -> reload lock, no success banner.
    const lockedCard = screen.getByText('Ghi chú quá hạn 24h').closest('.lp-note-card') as HTMLElement;
    api.patchWith.mockResolvedValueOnce({ note: { ...lockedNote, done_at: '2026-11-17T05:00:00Z' } });
    fireEvent.click(within(lockedCard).getByRole('button', { name: 'Đánh dấu xong' }));
    const reload1 = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    expect(screen.queryByText('Đã đánh dấu xong.')).toBeNull();
    expect((within(lockedCard).getByRole('button', { name: 'Đánh dấu xong' }) as HTMLButtonElement).disabled).toBe(true);
    notes = [editableNote, { ...lockedNote, done_at: '2026-11-17T05:00:00Z' }, initialNote];
    fireEvent.click(reload1);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Tải lại ghi chú' })).toBeNull());

    // 2) Edit returns ACK, but GET returns stale old body -> reload lock, no success banner, no duplicate PATCH.
    const card = screen.getByText('Đã trao đổi lộ trình Task 2').closest('.lp-note-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Sửa' }));
    fireEvent.change(within(card).getByLabelText('Sửa nội dung ghi chú'), { target: { value: 'Nội dung mới chờ đồng bộ' } });
    api.patchWith.mockResolvedValueOnce({ note: { ...editableNote, body: 'Nội dung mới chờ đồng bộ' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Lưu thay đổi' }));
    const reload2 = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    expect(screen.queryByText('Đã cập nhật ghi chú chăm sóc.')).toBeNull();
    notes = [{ ...editableNote, body: 'Nội dung mới chờ đồng bộ' }, { ...lockedNote, done_at: '2026-11-17T05:00:00Z' }, initialNote];
    fireEvent.click(reload2);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Tải lại ghi chú' })).toBeNull());
    await screen.findByText('Đã cập nhật ghi chú chăm sóc.');

    // 3) Delete returns 204, but GET still includes note-1 -> closes confirm, locks notes, no success banner.
    const card2 = screen.getByText('Nội dung mới chờ đồng bộ').closest('.lp-note-card') as HTMLElement;
    fireEvent.click(within(card2).getByRole('button', { name: 'Xoá' }));
    const dlg = screen.getByRole('dialog');
    api.deleteWith.mockResolvedValueOnce(null);
    fireEvent.click(within(dlg).getByRole('button', { name: 'Xoá ghi chú' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const reload3 = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    expect(screen.queryByText('Đã xoá ghi chú chăm sóc.')).toBeNull();
    notes = [{ ...lockedNote, done_at: '2026-11-17T05:00:00Z' }, initialNote];
    fireEvent.click(reload3);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Tải lại ghi chú' })).toBeNull());
  });

  it('skips post-unmount onChanged reads and aborts care-notes reload AbortSignal on unmount', async () => {
    let resolveCreate: (v: unknown) => void = () => undefined;
    let reloadSignal: AbortSignal | undefined;
    let notesReads = 0;
    api.getWith.mockImplementation((path: string, _query?: unknown, opts?: { signal?: AbortSignal }) => {
      if (String(path).endsWith('/care-notes')) {
        notesReads += 1;
        if (notesReads === 2) {
          reloadSignal = opts?.signal;
          return new Promise(() => undefined);
        }
        return Promise.resolve({ items: [editableNote, initialNote] });
      }
      return Promise.resolve(detail());
    });
    api.postWith.mockImplementationOnce(() => new Promise((r) => { resolveCreate = r; }));

    const first = render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');
    const detailReadsBeforeUnmount = api.getWith.mock.calls.filter(([p]) => String(p) === `/admin/learners/${U}`).length;

    fireEvent.change(screen.getByLabelText('Nội dung ghi chú'), { target: { value: 'Đang gửi trước unmount' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú' }));
    first.unmount();

    await act(async () => {
      resolveCreate({ note: { ...editableNote, id: 'note-after-unmount', body: 'Đang gửi trước unmount', next_action: null, due_on: null } });
      await Promise.resolve();
    });
    const detailReadsAfterUnmount = api.getWith.mock.calls.filter(([p]) => String(p) === `/admin/learners/${U}`).length;
    expect(detailReadsAfterUnmount).toBe(detailReadsBeforeUnmount);

    // Mount fresh profile, start indeterminate PATCH -> click Tải lại ghi chú -> unmount while GET is pending -> signal must abort.
    notesReads = 0;
    const second = render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');
    const card = screen.getByText('Đã trao đổi lộ trình Task 2').closest('.lp-note-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Sửa' }));
    fireEvent.change(within(card).getByLabelText('Sửa nội dung ghi chú'), { target: { value: 'Sửa để reload abort' } });
    api.patchWith.mockRejectedValueOnce(new TypeError('network down'));
    fireEvent.click(within(card).getByRole('button', { name: 'Lưu thay đổi' }));
    const reloadBtn = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    fireEvent.click(reloadBtn);
    await waitFor(() => expect(notesReads).toBe(2));
    expect(reloadSignal).toBeTruthy();
    expect(reloadSignal?.aborted).toBe(false);
    second.unmount();
    expect(reloadSignal?.aborted).toBe(true);
  });

  it('diffs retained edit draft against edit-start baseline instead of fresher server due_on', async () => {
    let serverNotes = [editableNote, initialNote];
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/care-notes')) return Promise.resolve({ items: serverNotes });
      return Promise.resolve(detail());
    });

    const { rerender } = render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    // Open edit while server has due_on: '2026-11-20', edit ONLY body, then PATCH hits 503 care_notes_unavailable.
    const card = screen.getByText('Đã trao đổi lộ trình Task 2').closest('.lp-note-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Sửa' }));
    fireEvent.change(within(card).getByLabelText('Sửa nội dung ghi chú'), { target: { value: 'Chỉ sửa nội dung mới' } });
    api.patchWith.mockRejectedValueOnce(Object.assign(new Error('503'), { status: 503, code: 'care_notes_unavailable' }));
    fireEvent.click(within(card).getByRole('button', { name: 'Lưu thay đổi' }));
    const reloadBtn = await screen.findByRole('button', { name: 'Tải lại ghi chú' });

    // Meanwhile another tab updated due_on on the server to '2026-12-05'; reload refreshes rendered note row.
    serverNotes = [{ ...editableNote, due_on: '2026-12-05' }, initialNote];
    fireEvent.click(reloadBtn);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Tải lại ghi chú' })).toBeNull());
    rerender(<AdminLearnerProfile learnerRef={U} />);

    // Saving the retained edit sends ONLY { body }, NOT stale due_on: '2026-11-20'.
    const updatedAfter = { ...editableNote, body: 'Chỉ sửa nội dung mới', due_on: '2026-12-05' };
    serverNotes = [updatedAfter, initialNote];
    api.patchWith.mockResolvedValueOnce({ note: updatedAfter });
    fireEvent.click(within(screen.getByDisplayValue('Chỉ sửa nội dung mới').closest('form') as HTMLFormElement).getByRole('button', { name: 'Lưu thay đổi' }));
    await screen.findByText('Đã cập nhật ghi chú chăm sóc.');
    expect(api.patchWith).toHaveBeenLastCalledWith(
      '/admin/care-notes/note-1',
      { body: 'Chỉ sửa nội dung mới' },
      undefined,
      { rejectUnauthorized: true },
    );
  });

  it('keeps recovery lock across a second stale reload for toggle, edit, and delete until expected state appears', async () => {
    let notes = [editableNote, lockedNote, initialNote];
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/care-notes')) return Promise.resolve({ items: notes });
      return Promise.resolve(detail());
    });

    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    // Toggle done: immediate readback AND first reload are stale -> stays locked until second reload confirms done_at.
    const lockedCard = screen.getByText('Ghi chú quá hạn 24h').closest('.lp-note-card') as HTMLElement;
    api.patchWith.mockResolvedValueOnce({ note: { ...lockedNote, done_at: '2026-11-17T05:00:00Z' } });
    fireEvent.click(within(lockedCard).getByRole('button', { name: 'Đánh dấu xong' }));
    const toggleReload1 = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    fireEvent.click(toggleReload1);
    const toggleReload2 = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    expect(screen.queryByText('Đã đánh dấu xong.')).toBeNull();
    expect((within(lockedCard).getByRole('button', { name: 'Đánh dấu xong' }) as HTMLButtonElement).disabled).toBe(true);
    notes = [editableNote, { ...lockedNote, done_at: '2026-11-17T05:00:00Z' }, initialNote];
    fireEvent.click(toggleReload2);
    await screen.findByText('Đã đánh dấu xong.');
    expect(screen.queryByRole('button', { name: 'Tải lại ghi chú' })).toBeNull();

    // Edit: immediate readback AND first reload return old body -> stays locked until second reload confirms new body.
    const editCard = screen.getByText('Đã trao đổi lộ trình Task 2').closest('.lp-note-card') as HTMLElement;
    fireEvent.click(within(editCard).getByRole('button', { name: 'Sửa' }));
    fireEvent.change(within(editCard).getByLabelText('Sửa nội dung ghi chú'), { target: { value: 'Sửa sau 2 lần tải lại' } });
    api.patchWith.mockResolvedValueOnce({ note: { ...editableNote, body: 'Sửa sau 2 lần tải lại' } });
    fireEvent.click(within(editCard).getByRole('button', { name: 'Lưu thay đổi' }));
    const editReload1 = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    fireEvent.click(editReload1);
    const editReload2 = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    expect(screen.queryByText('Đã cập nhật ghi chú chăm sóc.')).toBeNull();
    notes = [{ ...editableNote, body: 'Sửa sau 2 lần tải lại' }, { ...lockedNote, done_at: '2026-11-17T05:00:00Z' }, initialNote];
    fireEvent.click(editReload2);
    await screen.findByText('Đã cập nhật ghi chú chăm sóc.');
    expect(screen.queryByRole('button', { name: 'Tải lại ghi chú' })).toBeNull();

    // Delete: immediate readback AND first reload still return note-1 -> stays locked until second reload omits note-1.
    const delCard = screen.getByText('Sửa sau 2 lần tải lại').closest('.lp-note-card') as HTMLElement;
    fireEvent.click(within(delCard).getByRole('button', { name: 'Xoá' }));
    api.deleteWith.mockResolvedValueOnce(null);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xoá ghi chú' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const delReload1 = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    fireEvent.click(delReload1);
    const delReload2 = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    expect(screen.queryByText('Đã xoá ghi chú chăm sóc.')).toBeNull();
    notes = [{ ...lockedNote, done_at: '2026-11-17T05:00:00Z' }, initialNote];
    fireEvent.click(delReload2);
    await screen.findByText('Đã xoá ghi chú chăm sóc.');
    expect(screen.queryByRole('button', { name: 'Tải lại ghi chú' })).toBeNull();
  });

  it('preserves pending toggle/edit/delete verification across tab switch and resolves or locks on return', async () => {
    let notes = [editableNote, initialNote];
    let resolveEdit: (v: unknown) => void = () => undefined;
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/overview')) {
        return Promise.resolve({
          sources_failed: [],
          alerts: { open: [], checked_off: [], undecided: [] },
          goal: { admin: { target_band: null, target_date: null }, learner: { target_band: null, exam_date: null }, conflict: false, estimated_band: null },
          continuity: { weeks: [], streak_days: 0, minutes_this_week: 0, minutes_last_week: 0 },
          assigned: { on_time: 0, late: 0, missing: 0, undecided: 0, open: [], overdue: [] },
          scores: { grammar: [], writing: [], speaking: [], mock: [], milestones: null },
          side: { due_notes: [], courses: null, credits_left: null, credits_carried: null },
        });
      }
      if (String(path).endsWith('/care-notes')) return Promise.resolve({ items: notes });
      return Promise.resolve(detail());
    });

    const { rerender } = render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    // Start inline edit PATCH, switch to Tổng quan before ACK settles, then settle ACK while off-tab.
    const card = screen.getByText('Đã trao đổi lộ trình Task 2').closest('.lp-note-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Sửa' }));
    fireEvent.change(within(card).getByLabelText('Sửa nội dung ghi chú'), { target: { value: 'Sửa trong lúc chuyển tab' } });
    api.patchWith.mockImplementationOnce(() => new Promise((r) => { resolveEdit = r; }));
    fireEvent.click(within(card).getByRole('button', { name: 'Lưu thay đổi' }));

    fireEvent.click(screen.getByRole('link', { name: 'Tổng quan' }));
    rerender(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Mục tiêu và ngày thi');

    await act(async () => {
      resolveEdit({ note: { ...editableNote, body: 'Sửa trong lúc chuyển tab' } });
      await Promise.resolve();
    });

    // Return to Ghi chú while GET /care-notes still returns stale old body -> locks notes & preserves edit draft!
    fireEvent.click(screen.getByRole('link', { name: 'Ghi chú chăm sóc' }));
    rerender(<AdminLearnerProfile learnerRef={U} />);
    const reloadBtn = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    expect(screen.queryByText('Đã cập nhật ghi chú chăm sóc.')).toBeNull();
    expect(screen.getByDisplayValue('Sửa trong lúc chuyển tab')).toBeTruthy();

    // Once reload returns the edited row, editing closes and success banner appears.
    notes = [{ ...editableNote, body: 'Sửa trong lúc chuyển tab' }, initialNote];
    fireEvent.click(reloadBtn);
    await screen.findByText('Đã cập nhật ghi chú chăm sóc.');
    expect(screen.queryByRole('button', { name: 'Tải lại ghi chú' })).toBeNull();
    expect(await within(screen.getByRole('list')).findByText('Sửa trong lúc chuyển tab')).toBeTruthy();
  });

  it('rejects care-note rows omitting required nullable keys (done_at, next_action, due_on) on readback', async () => {
    for (const omittedKey of ['done_at', 'next_action', 'due_on'] as const) {
      let readCount = 0;
      api.getWith.mockImplementation((path: string) => {
        if (String(path).endsWith('/care-notes')) {
          readCount += 1;
          if (readCount === 1) return Promise.resolve({ items: [editableNote, initialNote] });
          const partial = { ...editableNote } as Record<string, unknown>;
          delete partial[omittedKey];
          return Promise.resolve({ items: [partial, initialNote] });
        }
        return Promise.resolve(detail());
      });
      api.patchWith.mockResolvedValueOnce({ note: { ...editableNote, done_at: '2026-11-17T05:00:00Z' } });

      const view = render(<AdminLearnerProfile learnerRef={U} />);
      await screen.findByText('Đã trao đổi lộ trình Task 2');
      fireEvent.click(screen.getByRole('button', { name: 'Đánh dấu xong' }));
      await screen.findByRole('button', { name: 'Tải lại ghi chú' });
      expect(screen.queryByText('Đã đánh dấu xong.')).toBeNull();
      view.unmount();
    }
  });

  it('blocks creating a new note while toggle/edit/delete pendingVerify is active so pendingVerify cannot be overwritten', async () => {
    let notes = [editableNote, lockedNote, initialNote];
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/care-notes')) return Promise.resolve({ items: notes });
      return Promise.resolve(detail());
    });

    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    // Toggle done ACK succeeds, but GET returns stale done_at: null -> pendingVerify(toggle) is active.
    const lockedCard = screen.getByText('Ghi chú quá hạn 24h').closest('.lp-note-card') as HTMLElement;
    api.patchWith.mockResolvedValueOnce({ note: { ...lockedNote, done_at: '2026-11-17T05:00:00Z' } });
    fireEvent.click(within(lockedCard).getByRole('button', { name: 'Đánh dấu xong' }));
    const reloadBtn = await screen.findByRole('button', { name: 'Tải lại ghi chú' });

    // Create controls MUST be disabled and submitting compose form MUST NOT fire POST or evict toggle pendingVerify.
    const textarea = screen.getByLabelText('Nội dung ghi chú') as HTMLTextAreaElement;
    const createBtn = screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement;
    expect(textarea.disabled).toBe(true);
    expect(createBtn.disabled).toBe(true);
    fireEvent.change(textarea, { target: { value: 'Không được ghi đè pendingVerify' } });
    fireEvent.submit(textarea.closest('form') as HTMLFormElement);
    expect(api.postWith).not.toHaveBeenCalled();

    // Reload with stale list keeps toggle pendingVerify + create lock; reload with confirmed done_at reconciles toggle!
    fireEvent.click(reloadBtn);
    const reloadBtn2 = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText('Đã đánh dấu xong.')).toBeNull();

    notes = [editableNote, { ...lockedNote, done_at: '2026-11-17T05:00:00Z' }, initialNote];
    fireEvent.click(reloadBtn2);
    await screen.findByText('Đã đánh dấu xong.');
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(false);
    expect(api.postWith).not.toHaveBeenCalled();
  });

  it('keeps pendingVerify lock and edit draft on 503 care_note_saved_unreadable for toggle and edit until reload confirms', async () => {
    let notes = [editableNote, lockedNote, initialNote];
    api.getWith.mockImplementation((path: string) => {
      if (String(path).endsWith('/care-notes')) return Promise.resolve({ items: notes });
      return Promise.resolve(detail());
    });

    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Đã trao đổi lộ trình Task 2');

    // 1. Toggle PATCH returns 503 care_note_saved_unreadable -> locks notes & create across stale reload.
    const lockedCard = screen.getByText('Ghi chú quá hạn 24h').closest('.lp-note-card') as HTMLElement;
    api.patchWith.mockRejectedValueOnce(
      Object.assign(new Error('Đã lưu thay đổi nhưng chưa đọc lại được. Tải lại trang, đừng gửi lại.'), {
        status: 503,
        code: 'care_note_saved_unreadable',
      }),
    );
    fireEvent.click(within(lockedCard).getByRole('button', { name: 'Đánh dấu xong' }));
    const reloadToggle1 = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(lockedCard).getByRole('button', { name: 'Đánh dấu xong' }) as HTMLButtonElement).disabled).toBe(true);

    // Stale reload must keep lock & reject new writes.
    fireEvent.click(reloadToggle1);
    const reloadToggle2 = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText('Đã đánh dấu xong.')).toBeNull();
    fireEvent.submit(screen.getByLabelText('Nội dung ghi chú').closest('form') as HTMLFormElement);
    expect(api.postWith).not.toHaveBeenCalled();

    // Confirmed toggle reload clears lock and unlocks writes.
    notes = [editableNote, { ...lockedNote, done_at: '2026-11-17T06:00:00Z' }, initialNote];
    fireEvent.click(reloadToggle2);
    await screen.findByText('Đã đánh dấu xong.');
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(false);

    // 2. Edit PATCH returns 503 care_note_saved_unreadable -> keeps lock + edit draft across stale reload until confirmed.
    const editableCard = screen.getByText('Đã trao đổi lộ trình Task 2').closest('.lp-note-card') as HTMLElement;
    fireEvent.click(within(editableCard).getByRole('button', { name: 'Sửa' }));
    const editInput = within(editableCard).getByLabelText('Sửa nội dung ghi chú') as HTMLTextAreaElement;
    fireEvent.change(editInput, { target: { value: 'Nội dung sửa chờ đọc lại' } });
    api.patchWith.mockRejectedValueOnce(
      Object.assign(new Error('Đã lưu thay đổi nhưng chưa đọc lại được. Tải lại trang, đừng gửi lại.'), {
        status: 503,
        code: 'care_note_saved_unreadable',
      }),
    );
    fireEvent.submit(editInput.closest('form') as HTMLFormElement);
    const reloadEdit1 = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText('Sửa nội dung ghi chú') as HTMLTextAreaElement).value).toBe('Nội dung sửa chờ đọc lại');

    // Stale reload keeps edit draft and lock; re-submitting edit does not fire a second PATCH.
    fireEvent.click(reloadEdit1);
    const reloadEdit2 = await screen.findByRole('button', { name: 'Tải lại ghi chú' });
    expect((screen.getByLabelText('Sửa nội dung ghi chú') as HTMLTextAreaElement).value).toBe('Nội dung sửa chờ đọc lại');
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText('Đã cập nhật ghi chú chăm sóc.')).toBeNull();
    const patchCountBefore = api.patchWith.mock.calls.length;
    fireEvent.submit((screen.getByLabelText('Sửa nội dung ghi chú') as HTMLTextAreaElement).closest('form') as HTMLFormElement);
    expect(api.patchWith).toHaveBeenCalledTimes(patchCountBefore);

    // Confirmed edit reload unlocks writes and clears edit draft.
    notes = [{ ...editableNote, body: 'Nội dung sửa chờ đọc lại' }, notes[1], initialNote];
    fireEvent.click(reloadEdit2);
    await screen.findByText('Đã cập nhật ghi chú chăm sóc.');
    expect(screen.queryByLabelText('Sửa nội dung ghi chú')).toBeNull();
    expect((screen.getByRole('button', { name: 'Lưu ghi chú' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
