// ADMINIA-0074 G09-T10 (FR-020, FR-021, FR-034, FR-035): Danh bạ học viên.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ search: '', push: vi.fn(), notifyLive: false }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/learners',
  useSearchParams: () => new URLSearchParams(nav.search),
  useRouter: () => ({ push: nav.push }),
}));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1' }) }));
vi.mock('@/lib/route-registry.mjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/route-registry.mjs')>();
  return {
    ...actual,
    routeFor: (path: string) => (path === '/admin/notifications' && nav.notifyLive
      ? { path, status: 'live' }
      : actual.routeFor(path)),
  };
});

import { AdminLearners } from '@/app/(authed-admin)/(learners)/admin/learners/admin-learners';

const C = '30000000-0000-0000-0000-000000000001';
const row = (ref: string, extra: Record<string, unknown> = {}) => ({
  ref, student_id: `s-${ref}`, name: `Người ${ref}`, email: `${ref}@example.test`, student_code: null,
  account_state: 'active', profile_state: 'active', kind: null, courses: null, credits_left: null,
  cohorts: [{ id: C, name: 'Tue–Thu 19:30' }], attention: [], last_active_at: null, ...extra,
});
const page = (extra: Record<string, unknown> = {}) => ({
  items: [row('u-1'), row('s-2', { account_state: 'none', email: null, student_id: 's2' }),
    row('u-3', { profile_state: 'none', student_id: null, cohorts: [] })],
  total: 3, page: 1, page_size: 25, sources_failed: [], undecided: [], ...extra,
});
const summary = {
  name: 'Người u-1', cohorts: [{ id: C, name: 'Tue–Thu 19:30' }], courses: null,
  status: { level: 'attention', reasons: [{ code: 'inactive', text: 'Không hoạt động 9 ngày' }] },
  goal: { target_band: 6.5, exam_date: null, source: 'admin' }, overdue: { count: 0, latest_title: null },
  recent_bands: { writing: [6, 6.5], speaking: [] }, last_active_at: null, latest_note: null, sources_failed: [],
};
const api = { getWith: vi.fn(), post: vi.fn(), postWith: vi.fn(), upload: vi.fn() };

beforeEach(() => {
  nav.search = '';
  nav.notifyLive = false;
  nav.push.mockReset();
  api.getWith.mockReset().mockImplementation((path: string) => {
    if (path.startsWith('/admin/cohorts')) return Promise.resolve({ cohorts: [{ id: C, name: 'Tue–Thu 19:30', is_active: true }] });
    if (path.endsWith('/summary')) return Promise.resolve(summary);
    return Promise.resolve(page());
  });
  api.post.mockReset().mockResolvedValue({ ok: true, cohort_id: C, assigned: 2 });
  api.postWith.mockReset();
  api.upload.mockReset();
  window.sessionStorage.clear();
  Object.assign(window, { api });
});
afterEach(() => { cleanup(); });

const table = () => screen.getByRole('table');

describe('AdminLearners', () => {
  it('asks for learners by default, one row per person, missing halves said plainly', async () => {
    render(<AdminLearners />);
    await screen.findByText('Người u-1');
    expect(api.getWith).toHaveBeenCalledWith('/admin/learners?role=user%2Cstudent&page=1', undefined, undefined);
    expect(within(table()).getByText('Chưa có tài khoản')).toBeTruthy();
    expect(within(table()).getByText('Chưa có hồ sơ học viên')).toBeTruthy();
    expect(within(table()).getAllByText('chưa có').length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: 'Người u-1' }).getAttribute('href')).toBe('/admin/learners/u-1');
    expect(screen.getByText('3 người · sắp theo tên')).toBeTruthy();
  });

  it('puts filters in the URL from page 1, and course filters wait for G04', async () => {
    nav.search = 'page=2';
    render(<AdminLearners />);
    await screen.findByText('Người u-1');
    fireEvent.change(screen.getByRole('combobox', { name: /Cần chú ý/ }), { target: { value: 'late_streak' } });
    expect(nav.push).toHaveBeenCalledWith('/admin/learners?attention=late_streak');
    expect((screen.getByRole('combobox', { name: /Dạng học viên/ }) as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByRole('option', { name: /Sắp hết hạn/ }) as HTMLOptionElement).disabled).toBe(true);
  });

  it('searches after a pause in typing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<AdminLearners />);
      await screen.findByText('Người u-1');
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'lan@example.test' } });
      await act(async () => { vi.advanceTimersByTime(400); });
      expect(nav.push).toHaveBeenCalledWith('/admin/learners?q=lan%40example.test');
    } finally { vi.useRealTimers(); }
  });

  it('adds the selected people to a class, leaving out those with no profile', async () => {
    render(<AdminLearners />);
    await screen.findByText('Người u-1');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Chọn tất cả trên trang' }));
    const bar = screen.getByRole('toolbar');
    await waitFor(() => expect(within(bar).getByRole('option', { name: 'Tue–Thu 19:30' })).toBeTruthy());
    fireEvent.change(within(bar).getByRole('combobox', { name: 'Lớp cần gán' }), { target: { value: C } });
    await act(async () => { fireEvent.click(within(bar).getByRole('button', { name: 'Gán' })); });
    expect(api.post).toHaveBeenCalledWith(`/admin/cohorts/${C}/students/bulk`, { student_ids: ['s-u-1', 's2'] });
    expect(await screen.findByText(/Bỏ qua 1 người chưa có hồ sơ học viên: Người u-3/)).toBeTruthy();
  });

  it('surfaces a yellow warning banner when bulk assign returns backfill_partial=true (D-294)', async () => {
    api.post.mockResolvedValueOnce({
      ok: true,
      cohort_id: C,
      assigned: 2,
      backfilled: 4,
      backfill_failed: false,
      backfill_partial: true,
    });
    render(<AdminLearners />);
    await screen.findByText('Người u-1');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Chọn tất cả trên trang' }));
    const bar = screen.getByRole('toolbar');
    await waitFor(() => expect(within(bar).getByRole('option', { name: 'Tue–Thu 19:30' })).toBeTruthy());
    fireEvent.change(within(bar).getByRole('combobox', { name: 'Lớp cần gán' }), { target: { value: C } });
    await act(async () => { fireEvent.click(within(bar).getByRole('button', { name: 'Gán' })); });
    const warn = await screen.findByRole('alert');
    expect(warn.className).toContain('is-warning');
    expect(warn.textContent).toContain('Đã thêm bài sổ lớp; bài Writing đang mở hãy bù ở màn Writing.');
  });

  it.each([null, { ok: true, cohort_id: 'another-class', assigned: 2 }])(
    'keeps the selected learners if class assignment is unconfirmed (%j)', async (reply) => {
      api.post.mockResolvedValueOnce(reply).mockResolvedValueOnce({ ok: true, cohort_id: C, assigned: 0 });
      render(<AdminLearners />);
      await screen.findByText('Người u-1');
      fireEvent.click(screen.getByRole('checkbox', { name: 'Chọn tất cả trên trang' }));
      const bar = screen.getByRole('toolbar');
      fireEvent.change(within(bar).getByRole('combobox', { name: 'Lớp cần gán' }), { target: { value: C } });
      const assign = within(bar).getByRole('button', { name: 'Gán' });
      await act(async () => { fireEvent.click(assign); });
      expect(api.post).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(/Đã thêm .* học viên vào lớp/)).toBeNull();
      expect(screen.getByRole('alert').textContent).toContain('chưa xác nhận việc gán lớp');
      expect((screen.getByRole('checkbox', { name: 'Chọn tất cả trên trang' }) as HTMLInputElement).checked).toBe(true);
      await act(async () => { fireEvent.click(assign); });
      expect(api.post).toHaveBeenCalledTimes(2);
      expect(await screen.findByText(/Đã thêm 0 học viên vào lớp/)).toBeTruthy();
    },
  );

  it.each([null, { id: 'new-id', student_code: 'wrong-code' }])(
    'keeps the draft if the server has not confirmed creation (%j)', async (reply) => {
      api.postWith.mockResolvedValueOnce(reply).mockResolvedValueOnce({ id: 'new-id', student_code: 'HV-1' });
      render(<AdminLearners />);
      await screen.findByText('Người u-1');
      fireEvent.click(screen.getByRole('button', { name: 'Thêm học viên' }));
      const dialog = within(screen.getByRole('dialog'));
      fireEvent.change(dialog.getByLabelText('Mã học viên'), { target: { value: 'HV-1' } });
      fireEvent.change(dialog.getByLabelText('Họ tên'), { target: { value: 'Một học viên' } });
      const save = dialog.getByRole('button', { name: 'Tạo học viên' });
      await act(async () => { fireEvent.click(save); });
      expect(api.postWith).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('Đã tạo học viên.')).toBeNull();
      expect(dialog.getByRole('alert').textContent).toContain('chưa xác nhận việc tạo học viên');
      expect((dialog.getByLabelText('Mã học viên') as HTMLInputElement).value).toBe('HV-1');
      await act(async () => { fireEvent.click(save); });
      expect(api.postWith).toHaveBeenCalledTimes(2);
      expect(await screen.findByText('Đã tạo học viên.')).toBeTruthy();
    },
  );

  it('lets the same CSV be selected again after losing the receipt and displays a valid partial import', async () => {
    api.upload.mockResolvedValueOnce(null).mockResolvedValueOnce({ imported: 1, errors: [{ row: 3, error: 'Already exists' }] });
    render(<AdminLearners />);
    await screen.findByText('Người u-1');
    const file = new File(['student_code,full_name\nHV-1,Một học viên'], 'learners.csv', { type: 'text/csv' });
    const input = screen.getByLabelText('Chọn tệp CSV học viên') as HTMLInputElement;
    await act(async () => { fireEvent.change(input, { target: { files: [file] } }); });
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Đã import .* học viên/)).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('chưa xác nhận việc nhập CSV');
    expect(input.value).toBe('');
    await act(async () => { fireEvent.change(input, { target: { files: [file] } }); });
    expect(api.upload).toHaveBeenCalledTimes(2);
    expect(await screen.findByText('Đã import 1 học viên; 1 dòng cần kiểm tra.')).toBeTruthy();
    expect(screen.getByText('Dòng 3: Already exists')).toBeTruthy();
  });

  it('formats structured CSV import errors in Vietnamese instead of raw JSON', async () => {
    api.upload.mockResolvedValueOnce({
      imported: 1,
      errors: [
        { row: 3, code: 'HV012', error: 'target_band phải từ 0 đến 9.' },
        { row: 5, code: '', error: 'Thiếu student_code hoặc full_name.' },
        'Lỗi chung',
      ],
    });
    render(<AdminLearners />);
    await screen.findByText('Người u-1');
    const file = new File(['student_code,full_name\nHV-1,Một học viên'], 'learners.csv', { type: 'text/csv' });
    const input = screen.getByLabelText('Chọn tệp CSV học viên') as HTMLInputElement;
    await act(async () => { fireEvent.change(input, { target: { files: [file] } }); });
    expect(await screen.findByText('Đã import 1 học viên; 3 dòng cần kiểm tra.')).toBeTruthy();
    expect(screen.getByText('Dòng 3 · HV012: target_band phải từ 0 đến 9.')).toBeTruthy();
    expect(screen.getByText('Dòng 5: Thiếu student_code hoặc full_name.')).toBeTruthy();
    expect(screen.getByText('Lỗi chung')).toBeTruthy();
    expect(screen.queryByText(/"row":/)).toBeNull();
  });

  it('hides reminder actions in the bulk bar and quick drawer until /admin/notifications is live (K-D52-S027)', async () => {
    render(<AdminLearners />);
    await screen.findByText('Người u-1');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Chọn Người u-1' }));
    const bar = screen.getByRole('toolbar', { name: 'Thao tác với người đã chọn' });
    expect(within(bar).queryByRole('button', { name: 'Gửi nhắc đăng ký lại…' })).toBeNull();
    expect(nav.push).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem('av-notify-from-learners')).toBeNull();
  });

  it('opens "Xem nhanh" with the shared block, closes with Esc and gives focus back', async () => {
    render(<AdminLearners />);
    await screen.findByText('Người u-1');
    const opener = screen.getByRole('button', { name: 'Xem nhanh Người u-1' });
    opener.focus();
    await act(async () => { fireEvent.click(opener); });
    const drawer = await screen.findByRole('dialog');
    await within(drawer).findByText(/Cần chú ý: Không hoạt động 9 ngày/);
    expect(within(drawer).getByText(/Writing: 6 · 6\.5/)).toBeTruthy();
    expect(within(drawer).getByRole('link', { name: 'Mở hồ sơ' }).getAttribute('href')).toBe('/admin/learners/u-1');
    expect(within(drawer).queryByRole('link', { name: 'Gửi nhắc' })).toBeNull();
    expect(api.getWith).toHaveBeenCalledWith('/admin/learners/u-1/summary', undefined, undefined);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(opener);
  });

  it('shows an error with Tải lại, and an empty filter result keeps the filters', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    api.getWith.mockImplementation((path: string) => (path.startsWith('/admin/learners')
      ? Promise.reject(new Error('Chưa tải được danh bạ học viên.')) : Promise.resolve({ cohorts: [] })));
    const view = render(<AdminLearners />);
    expect((await screen.findByRole('alert')).textContent).toContain('Chưa tải được danh bạ học viên.');
    expect(screen.getByRole('button', { name: 'Tải lại' })).toBeTruthy();
    view.unmount();
    nav.search = 'q=zzz';
    api.getWith.mockImplementation((path: string) => (path.startsWith('/admin/learners')
      ? Promise.resolve(page({ items: [], total: 0 })) : Promise.resolve({ cohorts: [] })));
    render(<AdminLearners />);
    expect(await screen.findByText(/Không có ai khớp bộ lọc/)).toBeTruthy();
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('zzz');
    warn.mockRestore();
  });

  it('drops an older answer that arrives after the newer query', async () => {
    let releaseOld: (v: unknown) => void = () => {};
    api.getWith.mockImplementation((path: string) => {
      if (path.startsWith('/admin/cohorts')) return Promise.resolve({ cohorts: [] });
      if (path.includes('q=lan')) return Promise.resolve(page({ items: [row('u-9', { name: 'Lan mới' })], total: 1 }));
      return new Promise((resolve) => { releaseOld = resolve; });
    });
    const view = render(<AdminLearners />);
    nav.search = 'q=lan';
    view.rerender(<AdminLearners />);
    await screen.findByText('Lan mới');
    await act(async () => { releaseOld(page()); });
    expect(screen.queryByText('Người u-1')).toBeNull();
    expect(screen.getByText('Lan mới')).toBeTruthy();
  });

  it('pages on the server, 25 per page', async () => {
    api.getWith.mockImplementation((path: string) => (path.startsWith('/admin/learners')
      ? Promise.resolve(page({ total: 60 })) : Promise.resolve({ cohorts: [] })));
    render(<AdminLearners />);
    await screen.findByText('Trang 1 trên 3');
    fireEvent.click(screen.getByRole('button', { name: 'Sau ›' }));
    expect(nav.push).toHaveBeenCalledWith('/admin/learners?page=2');
  });

  it('keeps selection across pages, reloads without clearing, clears on filter change, and exports CSV for all selected pages', async () => {
    const p1Rows = [
      row('u-1', { name: 'Trang1 A', last_active_at: '2026-11-23T23:30:00Z' }),
      row('u-2', { name: 'Trang1 B', last_active_at: null }),
    ];
    const p2Rows = [
      row('u-26', { name: 'Trang2 C', last_active_at: '2026-11-20T10:00:00Z' }),
    ];
    let failPage2Once = false;
    api.getWith.mockImplementation((path: string) => {
      if (path.startsWith('/admin/cohorts')) return Promise.resolve({ cohorts: [{ id: C, name: 'Tue–Thu 19:30', is_active: true }] });
      if (path.includes('page=2')) {
        if (failPage2Once) {
          failPage2Once = false;
          return Promise.reject(new Error('Mất kết nối tạm thời'));
        }
        return Promise.resolve(page({ items: p2Rows, total: 30, page: 2 }));
      }
      return Promise.resolve(page({ items: p1Rows, total: 30, page: 1 }));
    });

    const capturedBlobs: Blob[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn((blob: Blob) => { capturedBlobs.push(blob); return 'blob:csv'; }),
    });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const view = render(<AdminLearners />);
      await screen.findByText('Trang1 A');
      fireEvent.click(screen.getByRole('checkbox', { name: 'Chọn Trang1 A' }));
      expect(screen.getByRole('toolbar').textContent).toContain('Đã chọn 1 người');
      expect(screen.getByRole('toolbar').textContent).not.toContain('ở trang khác');

      // Move to page 2 -> selection kept and off-page count shown.
      nav.search = 'page=2';
      view.rerender(<AdminLearners />);
      await screen.findByText('Trang2 C');
      expect(screen.getByRole('toolbar').textContent).toContain('Đã chọn 1 người (1 người ở trang khác)');

      // Select one on page 2 as well -> 2 selected, 1 off-page.
      fireEvent.click(screen.getByRole('checkbox', { name: 'Chọn Trang2 C' }));
      expect(screen.getByRole('toolbar').textContent).toContain('Đã chọn 2 người (1 người ở trang khác)');

      // Export CSV contains both page-1 and page-2 selected learners with VN dd/mm/yyyy dates.
      fireEvent.click(screen.getByRole('button', { name: 'Xuất danh sách (CSV)' }));
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(capturedBlobs).toHaveLength(1);
      const csvBuf = await new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(reader.error);
        reader.readAsArrayBuffer(capturedBlobs[0]);
      });
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(csvBuf);
      expect(csvText.startsWith('\uFEFF')).toBe(true);
      const csvLines = csvText.replace(/^\uFEFF/, '').trim().split('\r\n');
      expect(csvLines).toHaveLength(3); // 1 header + 2 selected rows
      expect(csvLines[1]).toContain('Trang1 A');
      expect(csvLines[1]).toContain('24/11/2026');
      expect(csvLines[2]).toContain('Trang2 C');
      expect(csvLines[2]).toContain('20/11/2026');

      // Reload after an error preserves selection ("Tải lại" does not wipe selection).
      failPage2Once = true;
      nav.search = 'page=2&ignored=1';
      // Stay on same filterKey (page=2) -> use a failed load via Tải lại when triggered:
      nav.search = 'page=2';
      // Simulate page 1 -> fail page 2 -> click Tải lại
      nav.search = 'page=1';
      view.rerender(<AdminLearners />);
      await screen.findByText('Trang1 A');
      expect(screen.getByRole('toolbar').textContent).toContain('Đã chọn 2 người (1 người ở trang khác)');

      nav.search = 'page=2';
      view.rerender(<AdminLearners />);
      await screen.findByText(/Mất kết nối tạm thời/);
      expect(screen.getByRole('toolbar').textContent).toContain('Đã chọn 2 người');
      fireEvent.click(screen.getByRole('button', { name: 'Tải lại' }));
      await screen.findByText('Trang2 C');
      expect(screen.getByRole('toolbar').textContent).toContain('Đã chọn 2 người (1 người ở trang khác)');

      // Filter change clears selection.
      nav.search = 'attention=late_streak';
      view.rerender(<AdminLearners />);
      await screen.findByText('Trang1 A');
      expect(screen.queryByRole('toolbar')).toBeNull();
    } finally {
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: origCreateObjectURL });
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: origRevokeObjectURL });
      clickSpy.mockRestore();
      warn.mockRestore();
    }
  });

  it('disables Gán and Gửi nhắc with "Tối đa 500 người mỗi lần" when selecting > 500 learners', async () => {
    nav.notifyLive = true;
    const bulkRows = Array.from({ length: 501 }, (_v, idx) => row(`u-${idx + 1}`, { name: `HV ${idx + 1}` }));
    api.getWith.mockImplementation((path: string) => {
      if (path.startsWith('/admin/cohorts')) return Promise.resolve({ cohorts: [{ id: C, name: 'Tue–Thu 19:30', is_active: true }] });
      return Promise.resolve(page({ items: bulkRows, total: 501, page: 1, page_size: 501 }));
    });

    render(<AdminLearners />);
    await screen.findByText('HV 1');

    // Testing Library queries over the whole page visit all 501 rows (seconds on a busy machine): look in the head and the toolbar only.
    const head = document.querySelector('thead') as HTMLElement;
    fireEvent.click(within(head).getByRole('checkbox', { name: 'Chọn tất cả trên trang' }));
    const bar = document.querySelector('[role="toolbar"][aria-label="Thao tác với người đã chọn"]') as HTMLElement;
    expect(bar).toBeTruthy();
    await waitFor(() => expect(within(bar).getByRole('option', { name: 'Tue–Thu 19:30' })).toBeTruthy());
    fireEvent.change(within(bar).getByRole('combobox', { name: 'Lớp cần gán' }), { target: { value: C } });

    expect(bar.textContent).toContain('Đã chọn 501 người');
    expect(within(bar).getByText('Tối đa 500 người mỗi lần')).toBeTruthy();
    expect((within(bar).getByRole('button', { name: 'Gán' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(bar).getByRole('button', { name: 'Gửi nhắc đăng ký lại…' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(bar).getByRole('button', { name: 'Xuất danh sách (CSV)' }) as HTMLButtonElement).disabled).toBe(false);
    expect(api.post).not.toHaveBeenCalled();
  });

  it('refreshes selected row snapshots when revisiting a page or reloading so CSV exports up-to-date data', async () => {
    let page1Visit = 0;
    api.getWith.mockImplementation((path: string) => {
      if (path.startsWith('/admin/cohorts')) return Promise.resolve({ cohorts: [{ id: C, name: 'Tue–Thu 19:30', is_active: true }] });
      if (path.includes('page=2')) {
        return Promise.resolve(page({
          items: [row('u-26', { name: 'Trang2 C', last_active_at: '2026-11-20T10:00:00Z' })],
          total: 30,
          page: 2,
        }));
      }
      page1Visit += 1;
      const updated = page1Visit >= 2;
      return Promise.resolve(page({
        items: [row('u-1', {
          name: 'Trang1 A',
          cohorts: updated ? [{ id: C, name: 'Lớp Mới Nâng Cấp' }] : [{ id: C, name: 'Lớp Cũ' }],
          credits_left: updated ? 9 : 2,
          last_active_at: updated ? '2026-12-01T10:00:00Z' : '2026-11-10T10:00:00Z',
        })],
        total: 30,
        page: 1,
      }));
    });

    const capturedBlobs: Blob[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn((blob: Blob) => { capturedBlobs.push(blob); return 'blob:csv-sync'; }),
    });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    try {
      const view = render(<AdminLearners />);
      await screen.findByText('Lớp Cũ');
      fireEvent.click(screen.getByRole('checkbox', { name: 'Chọn Trang1 A' }));

      // Go to page 2 and select another learner so off-page row stays preserved.
      nav.search = 'page=2';
      view.rerender(<AdminLearners />);
      await screen.findByText('Trang2 C');
      fireEvent.click(screen.getByRole('checkbox', { name: 'Chọn Trang2 C' }));

      // Return to page 1 where API now returns updated cohort, credits, and last_active_at for u-1.
      nav.search = 'page=1';
      view.rerender(<AdminLearners />);
      await screen.findByText('Lớp Mới Nâng Cấp');
      expect(screen.getByRole('toolbar').textContent).toContain('Đã chọn 2 người (1 người ở trang khác)');

      fireEvent.click(screen.getByRole('button', { name: 'Xuất danh sách (CSV)' }));
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(capturedBlobs).toHaveLength(1);
      const csvBuf = await new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(reader.error);
        reader.readAsArrayBuffer(capturedBlobs[0]);
      });
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(csvBuf);
      const csvLines = csvText.replace(/^\uFEFF/, '').trim().split('\r\n');
      expect(csvLines).toHaveLength(3);
      expect(csvLines[1]).toContain('Lớp Mới Nâng Cấp');
      expect(csvLines[1]).toContain(',9,01/12/2026,');
      expect(csvLines[1]).not.toContain('Lớp Cũ');
      expect(csvLines[2]).toContain('Trang2 C');
      expect(csvLines[2]).toContain('20/11/2026');
    } finally {
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: origCreateObjectURL });
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: origRevokeObjectURL });
      clickSpy.mockRestore();
    }
  });
});
