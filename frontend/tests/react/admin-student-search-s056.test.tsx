import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

const scope = vi.hoisted(() => ({
  profile: { id: 'admin-s056', email: 'admin@test.local', role: 'admin' },
  params: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({ useSearchParams: () => scope.params }));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => scope.profile,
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
import { AdminWritingNew } from '@/app/(authed-admin)/(writing-new)/admin/writing/new/admin-writing-new';
import { STUDENT_SEARCH_DEBOUNCE_MS } from '@/lib/admin-student-search.mjs';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.useFakeTimers();
  scope.profile = { id: 'admin-s056', email: 'admin@test.local', role: 'admin' };
  scope.params = new URLSearchParams();
  window.history.replaceState(null, '', '/admin/classes/cohort-s056');
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

const flushMicrotasks = async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
};

describe('K-D52-S056 admin student search via GET /admin/students?search=', () => {
  it('AdminWritingNew searches /admin/students?search=, keeps selected student across refinements, and drops stale responses', async () => {
    const firstSearch = deferred<unknown>();
    const secondSearch = deferred<unknown>();
    const get = vi.fn((path: string) => {
      if (path === '/admin/students?limit=200') {
        return Promise.resolve([{ id: 'st-1', student_code: 'HV001', full_name: 'Nguyễn An' }]);
      }
      if (path === '/admin/students?limit=200&search=Minh') return firstSearch.promise;
      if (path === '/admin/students?limit=200&search=Lan') return secondSearch.promise;
      if (path === '/admin/students?limit=200&search=NotFound') return Promise.resolve([]);
      return Promise.resolve([]);
    });
    Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get } });

    render(<AdminWritingNew />);
    await flushMicrotasks();
    expect(get).toHaveBeenCalledWith('/admin/students?limit=200');

    const searchInput = screen.getByLabelText('Tìm theo tên hoặc mã') as HTMLInputElement;
    expect(searchInput.disabled).toBe(false);

    fireEvent.change(searchInput, { target: { value: 'Minh' } });
    expect(screen.getAllByLabelText(/Học viên/i)).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(STUDENT_SEARCH_DEBOUNCE_MS); });
    expect(get).toHaveBeenCalledWith('/admin/students?limit=200&search=Minh');

    // A newer search supersedes the earlier in-flight request.
    fireEvent.change(searchInput, { target: { value: 'Lan' } });
    expect(screen.getAllByLabelText(/Học viên/i)).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(STUDENT_SEARCH_DEBOUNCE_MS); });
    expect(get).toHaveBeenCalledWith('/admin/students?limit=200&search=Lan');

    await act(async () => {
      secondSearch.resolve([{ id: 'st-205', student_code: 'HV205', full_name: 'Phạm Lan' }]);
    });
    await flushMicrotasks();

    // Resolving the stale "Minh" search must not overwrite "Lan".
    await act(async () => {
      firstSearch.resolve([{ id: 'st-204', student_code: 'HV204', full_name: 'Lê Minh' }]);
    });
    await flushMicrotasks();

    const select = screen.getByLabelText('Học viên') as HTMLSelectElement;
    expect(within(select).getByRole('option', { name: 'HV205 — Phạm Lan' })).toBeTruthy();
    expect(within(select).queryByRole('option', { name: 'HV204 — Lê Minh' })).toBeNull();

    fireEvent.change(select, { target: { value: 'st-205' } });
    expect(screen.getByText('Phạm Lan')).toBeTruthy();

    // Subsequent empty search result keeps the already-selected student selectable and reports 0 matches.
    fireEvent.change(searchInput, { target: { value: 'NotFound' } });
    expect(screen.getAllByLabelText(/Học viên/i)).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(STUDENT_SEARCH_DEBOUNCE_MS); });
    await flushMicrotasks();
    expect(screen.getByText('Không tìm thấy học viên khớp từ khóa.')).toBeTruthy();
    expect(select.value).toBe('st-205');
    expect(within(select).getByRole('option', { name: 'HV205 — Phạm Lan' })).toBeTruthy();
  });

  it('AdminWritingNew invalidates A immediately when B is typed and blocks stale choices during B debounce', async () => {
    const reqA = deferred<unknown>();
    const reqB = deferred<unknown>();
    const get = vi.fn((path: string) => {
      if (path === '/admin/students?limit=200') {
        return Promise.resolve([{ id: 'st-init', student_code: 'HV001', full_name: 'Nguyễn An' }]);
      }
      if (path === '/admin/students?limit=200&search=QueryA') return reqA.promise;
      if (path === '/admin/students?limit=200&search=QueryB') return reqB.promise;
      return Promise.resolve([]);
    });
    Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get } });

    render(<AdminWritingNew />);
    await flushMicrotasks();
    expect(get).toHaveBeenCalledWith('/admin/students?limit=200');

    const searchInput = screen.getByLabelText('Tìm theo tên hoặc mã') as HTMLInputElement;
    const select = screen.getByLabelText('Học viên') as HTMLSelectElement;

    // Pick initial student so we also assert active selection survives pending search while unchosen/stale rows disappear.
    fireEvent.change(select, { target: { value: 'st-init' } });

    // Start QueryA so reqA is in-flight.
    fireEvent.change(searchInput, { target: { value: 'QueryA' } });
    expect(select.disabled).toBe(true);
    expect(screen.getAllByLabelText(/Học viên/i)).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(STUDENT_SEARCH_DEBOUNCE_MS); });
    expect(get).toHaveBeenCalledWith('/admin/students?limit=200&search=QueryA');

    // Type QueryB before reqA returns, and resolve reqA BEFORE QueryB's 250ms debounce fires.
    fireEvent.change(searchInput, { target: { value: 'QueryB' } });
    expect(select.disabled).toBe(true);
    expect(select.value).toBe('st-init');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
      reqA.resolve([{ id: 'st-a', student_code: 'HVA', full_name: 'Học viên A' }]);
    });
    await flushMicrotasks();

    expect(get).not.toHaveBeenCalledWith('/admin/students?limit=200&search=QueryB');
    expect(select.disabled).toBe(true);
    expect(within(select).queryByRole('option', { name: 'HVA — Học viên A' })).toBeNull();
    expect(within(select).getByRole('option', { name: 'HV001 — Nguyễn An' })).toBeTruthy();

    // Finish remaining 150ms of debounce -> QueryB runs and populates only QueryB + preserved selection.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(get).toHaveBeenCalledWith('/admin/students?limit=200&search=QueryB');

    await act(async () => {
      reqB.resolve([{ id: 'st-b', student_code: 'HVB', full_name: 'Học viên B' }]);
    });
    await flushMicrotasks();

    expect(select.disabled).toBe(false);
    expect(within(select).queryByRole('option', { name: 'HVA — Học viên A' })).toBeNull();
    expect(within(select).getByRole('option', { name: 'HVB — Học viên B' })).toBeTruthy();
    fireEvent.change(select, { target: { value: 'st-b' } });
    expect(select.value).toBe('st-b');
  });

  it('AdminClassDetail member picker searches /admin/students?search= and drops stale responses', async () => {
    const staleSearch = deferred<unknown>();
    const rosterPayload = {
      cohort: { id: 'cohort-s056', name: 'Lớp S056', code_prefix: 'S56', description: null, course_id: null, is_active: true },
      member_count: 1,
      members: [{ student_id: 'st-1', student_code: 'HV001', name: 'Nguyễn An', user_id: 'u-1', sessions: 1, last_active: null, ai_cost_usd: 0 }],
    };
    const get = vi.fn((path: string) => {
      if (path.endsWith('/members')) return Promise.resolve(rosterPayload);
      if (path.endsWith('/repeat-errors')) return Promise.resolve({ items: [], window_days: 30, threshold: 2 });
      if (path === '/admin/students?limit=200') {
        return Promise.resolve([{ id: 'st-1', student_code: 'HV001', full_name: 'Nguyễn An', cohorts: [{ id: 'cohort-s056', name: 'Lớp S056', is_primary: true }] }]);
      }
      if (path === '/admin/students?limit=200&search=Old') return staleSearch.promise;
      if (path === '/admin/students?limit=200&search=Bao') {
        return Promise.resolve([
          { id: 'st-209', student_code: 'HV209', full_name: 'Trần Bảo', cohorts: [{ id: 'other-1', name: 'Lớp Khác', is_primary: true }] },
        ]);
      }
      return Promise.resolve([]);
    });
    const post = vi.fn(async () => ({ ok: true }));
    Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get, post } });

    render(<AdminClassDetail cohortId="cohort-s056" />);
    await flushMicrotasks();

    fireEvent.click(screen.getByRole('button', { name: 'Thêm học viên' }));
    await flushMicrotasks();

    const dialog = screen.getByRole('dialog');
    const searchInput = within(dialog).getByLabelText('Tìm theo tên hoặc mã') as HTMLInputElement;
    const studentSelect = within(dialog).getByLabelText(/^Học viên/) as HTMLSelectElement;
    const addSubmit = within(dialog).getByRole('button', { name: 'Thêm vào lớp' }) as HTMLButtonElement;
    expect(get).toHaveBeenCalledWith('/admin/students?limit=200');
    expect(document.activeElement).toBe(dialog);
    expect(searchInput.compareDocumentPosition(studentSelect) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(studentSelect.tagName).toBe('SELECT');
    expect(studentSelect.value).toBe('');
    expect(within(studentSelect).getByRole('option', { name: /Nguyễn An · HV001/ })).toBeTruthy();
    expect(addSubmit.disabled).toBe(true);

    fireEvent.change(searchInput, { target: { value: 'Old' } });
    // Ensure Playwright-style substring getByLabel('Học viên') resolves uniquely to the <select> even while loading.
    expect(within(dialog).getAllByLabelText(/Học viên/i)).toHaveLength(1);
    expect(within(dialog).getByLabelText(/Học viên/i)).toBe(studentSelect);
    await act(async () => { await vi.advanceTimersByTimeAsync(STUDENT_SEARCH_DEBOUNCE_MS); });
    fireEvent.change(searchInput, { target: { value: 'Bao' } });
    // Ensure Playwright-style substring getByLabel('Học viên') resolves uniquely to the <select> even while loading.
    expect(within(dialog).getAllByLabelText(/Học viên/i)).toHaveLength(1);
    expect(within(dialog).getByLabelText(/Học viên/i)).toBe(studentSelect);
    await act(async () => { await vi.advanceTimersByTimeAsync(STUDENT_SEARCH_DEBOUNCE_MS); });
    await flushMicrotasks();

    await act(async () => {
      staleSearch.resolve([{ id: 'st-stale', student_code: 'HV000', full_name: 'Cũ', cohorts: [] }]);
    });
    await flushMicrotasks();

    expect(get).toHaveBeenCalledWith('/admin/students?limit=200&search=Bao');
    expect(within(studentSelect).getByRole('option', { name: /Trần Bảo · HV209/ })).toBeTruthy();
    expect(within(studentSelect).queryByRole('option', { name: /Cũ · HV000/ })).toBeNull();

    fireEvent.change(studentSelect, { target: { value: 'st-209' } });
    expect(within(dialog).getByText(/Các lớp đang học sẽ được giữ nguyên: Lớp Khác/)).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Thêm vào lớp' }));
    await flushMicrotasks();
    expect(post).toHaveBeenCalledWith('/admin/cohorts/cohort-s056/students', { student_id: 'st-209' });
  });

  it('AdminClassDetail invalidates A immediately when B is typed and blocks stale choices during B debounce', async () => {
    const reqA = deferred<unknown>();
    const reqB = deferred<unknown>();
    const rosterPayload = {
      cohort: { id: 'cohort-s056', name: 'Lớp S056', code_prefix: 'S56', description: null, course_id: null, is_active: true },
      member_count: 0,
      members: [],
    };
    const get = vi.fn((path: string) => {
      if (path.endsWith('/members')) return Promise.resolve(rosterPayload);
      if (path.endsWith('/repeat-errors')) return Promise.resolve({ items: [], window_days: 30, threshold: 2 });
      if (path === '/admin/students?limit=200') {
        return Promise.resolve([{ id: 'st-init', student_code: 'HV001', full_name: 'Nguyễn An', cohorts: [] }]);
      }
      if (path === '/admin/students?limit=200&search=QueryA') return reqA.promise;
      if (path === '/admin/students?limit=200&search=QueryB') return reqB.promise;
      return Promise.resolve([]);
    });
    const post = vi.fn(async () => ({ ok: true }));
    Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get, post } });

    render(<AdminClassDetail cohortId="cohort-s056" />);
    await flushMicrotasks();

    fireEvent.click(screen.getByRole('button', { name: 'Thêm học viên' }));
    await flushMicrotasks();

    const dialog = screen.getByRole('dialog');
    const searchInput = within(dialog).getByLabelText('Tìm theo tên hoặc mã') as HTMLInputElement;
    const studentSelect = within(dialog).getByLabelText(/^Học viên/) as HTMLSelectElement;
    const addSubmit = within(dialog).getByRole('button', { name: 'Thêm vào lớp' }) as HTMLButtonElement;
    expect(get).toHaveBeenCalledWith('/admin/students?limit=200');
    expect(document.activeElement).toBe(dialog);
    expect(searchInput.compareDocumentPosition(studentSelect) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(studentSelect.tagName).toBe('SELECT');
    expect(studentSelect.value).toBe('');
    expect(within(studentSelect).getByRole('option', { name: /Nguyễn An · HV001/ })).toBeTruthy();
    expect(addSubmit.disabled).toBe(true);

    // Pick initial student so we also verify active selection survives pending search while stale rows disappear.
    fireEvent.change(studentSelect, { target: { value: 'st-init' } });

    fireEvent.change(searchInput, { target: { value: 'QueryA' } });
    expect(studentSelect.disabled).toBe(true);
    // Ensure Playwright-style substring getByLabel('Học viên') resolves uniquely to the <select> even while loading.
    expect(within(dialog).getAllByLabelText(/Học viên/i)).toHaveLength(1);
    expect(within(dialog).getByLabelText(/Học viên/i)).toBe(studentSelect);
    await act(async () => { await vi.advanceTimersByTimeAsync(STUDENT_SEARCH_DEBOUNCE_MS); });
    expect(get).toHaveBeenCalledWith('/admin/students?limit=200&search=QueryA');

    // Type QueryB before reqA resolves, then resolve reqA within the 250ms debounce window before QueryB fires.
    fireEvent.change(searchInput, { target: { value: 'QueryB' } });
    expect(studentSelect.disabled).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
      reqA.resolve([{ id: 'st-a', student_code: 'HVA', full_name: 'Học viên A', cohorts: [] }]);
    });
    await flushMicrotasks();

    expect(get).not.toHaveBeenCalledWith('/admin/students?limit=200&search=QueryB');
    expect(studentSelect.disabled).toBe(true);
    expect(within(studentSelect).queryByRole('option', { name: /Học viên A · HVA/ })).toBeNull();
    expect(within(studentSelect).getByRole('option', { name: /Nguyễn An · HV001/ })).toBeTruthy();

    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(get).toHaveBeenCalledWith('/admin/students?limit=200&search=QueryB');

    await act(async () => {
      reqB.resolve([{ id: 'st-b', student_code: 'HVB', full_name: 'Học viên B', cohorts: [] }]);
    });
    await flushMicrotasks();

    expect(studentSelect.disabled).toBe(false);
    expect(within(studentSelect).queryByRole('option', { name: /Học viên A · HVA/ })).toBeNull();
    expect(within(studentSelect).getByRole('option', { name: /Học viên B · HVB/ })).toBeTruthy();
    fireEvent.change(studentSelect, { target: { value: 'st-b' } });
    expect(studentSelect.value).toBe('st-b');
  });

  it('prevents Enter in search input from submitting forms while flushing search immediately', async () => {
    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/members')) {
        return { cohort: { id: 'cohort-s056', name: 'Lớp S056', code_prefix: 'S56', description: null, course_id: null, is_active: true }, member_count: 0, members: [] };
      }
      if (path.endsWith('/repeat-errors')) return { items: [], window_days: 30, threshold: 2 };
      if (path === '/admin/students?limit=200') {
        return [{ id: 'st-1', student_code: 'HV001', full_name: 'Nguyễn An', cohorts: [] }];
      }
      if (path === '/admin/students?limit=200&search=Lan') {
        return [{ id: 'st-2', student_code: 'HV002', full_name: 'Phạm Lan', cohorts: [] }];
      }
      return [];
    });
    const postWith = vi.fn(async () => ({ essay_id: 'e1', job_id: 'j1', eta_seconds: 30, status: 'queued' }));
    const post = vi.fn(async () => ({ ok: true }));
    Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get, post, postWith } });

    const writingView = render(<AdminWritingNew />);
    await flushMicrotasks();
    fireEvent.change(screen.getByLabelText('Học viên'), { target: { value: 'st-1' } });
    fireEvent.change(screen.getByLabelText('Đề bài'), { target: { value: 'Valid prompt text' } });
    fireEvent.change(screen.getByLabelText(/Bài viết/), { target: { value: 'Valid essay text' } });

    const writingSearch = screen.getByLabelText('Tìm theo tên hoặc mã');
    fireEvent.change(writingSearch, { target: { value: 'Lan' } });
    const writingEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    act(() => { writingSearch.dispatchEvent(writingEnter); });
    await flushMicrotasks();
    expect(writingEnter.defaultPrevented).toBe(true);
    expect(get).toHaveBeenCalledWith('/admin/students?limit=200&search=Lan');
    expect(postWith).not.toHaveBeenCalled();
    writingView.unmount();

    render(<AdminClassDetail cohortId="cohort-s056" />);
    await flushMicrotasks();
    fireEvent.click(screen.getByRole('button', { name: 'Thêm học viên' }));
    await flushMicrotasks();
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/^Học viên/), { target: { value: 'st-1' } });
    const classSearch = within(dialog).getByLabelText('Tìm theo tên hoặc mã');
    fireEvent.change(classSearch, { target: { value: 'Lan' } });
    const classEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    act(() => { classSearch.dispatchEvent(classEnter); });
    await flushMicrotasks();
    expect(classEnter.defaultPrevented).toBe(true);
    expect(get).toHaveBeenCalledWith('/admin/students?limit=200&search=Lan');
    expect(post).not.toHaveBeenCalled();
  });
});
