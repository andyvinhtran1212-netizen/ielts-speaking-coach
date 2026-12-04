import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEBOUNCE_MS,
  QUICK_SEARCH_OPEN_EVENT,
  QuickSearchButton,
  SEARCH_EMPTY,
  SEARCH_FAILED,
  SEARCH_HINT,
  StaffQuickSearch,
} from '@/components/staff-quick-search';
import { shapeStaffSearch } from '@/lib/staff-search';

vi.mock('client-only', () => ({}));
const authState = vi.hoisted(() => ({ user: null as { id: string; email: string | null } | null }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: authState.user ? 'signed-in' : 'initial-loading', user: authState.user, signOut: vi.fn() }),
}));

const ADMIN_RESULT = {
  learners: [
    { title: 'Nguyễn Thị Lan', meta: 'HV001', href: '/admin/students' },
    { title: 'Lan Phạm', meta: null, href: '/admin/students' },
  ],
  classes: [{ title: 'Tue–Thu 19:30', meta: 'TT19', href: '/admin/classes/c-1' }],
  submissions: [],
  content: [{ title: 'Lan chart', meta: 'Writing', href: '/admin/writing/prompts?q=x' }],
  orders: [],
  sources_failed: [],
  unavailable: ['orders'],
};

let post: ReturnType<typeof vi.fn>;
let postWith: ReturnType<typeof vi.fn>;
let assign: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  authState.user = null;
  post = vi.fn(async () => ADMIN_RESULT);
  postWith = vi.fn(async (endpoint: string, body: unknown, _q?: unknown, opts?: unknown) => post(endpoint, body, opts));
  Object.assign(window, { api: { post, postWith } });
  assign = vi.fn();
  Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, assign } });
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => setTimeout(() => cb(0), 0)) as typeof requestAnimationFrame;
});

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

async function type(value: string) {
  fireEvent.change(screen.getByRole('combobox'), { target: { value } });
  await act(async () => { vi.advanceTimersByTime(DEBOUNCE_MS); });
  await act(async () => { await Promise.resolve(); });
}

async function openWith(init: KeyboardEventInit) {
  await act(async () => { fireEvent.keyDown(document.body, init); });
  await act(async () => { vi.runOnlyPendingTimers(); });
}

describe('StaffQuickSearch', () => {
  it.each([{ key: 'k', ctrlKey: true }, { key: 'k', metaKey: true }])('opens on %o, Esc closes and returns focus', async (init) => {
    render(<><button type="button">before</button><StaffQuickSearch door="admin" /></>);
    const before = screen.getByText('before');
    before.focus();
    await openWith(init);
    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(screen.getByRole('combobox'));
    expect(screen.getByText(SEARCH_HINT)).toBeTruthy();
    await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'Escape' }); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(before);
  });

  it('leaves Ctrl+K alone while the cursor is in a field', async () => {
    render(<><input aria-label="other" /><StaffQuickSearch door="admin" /></>);
    const field = screen.getByLabelText('other');
    const event = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
    await act(async () => { field.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens from the header button event', async () => {
    render(<><QuickSearchButton /><StaffQuickSearch door="instructor" /></>);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Tìm nhanh/ })); });
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('waits for two characters and 250 ms, then posts q in the body', async () => {
    render(<StaffQuickSearch door="admin" />);
    await act(async () => { window.dispatchEvent(new CustomEvent(QUICK_SEARCH_OPEN_EVENT)); });
    await type('l');
    expect(post).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'la' } });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'lan ' } });
    await act(async () => { vi.advanceTimersByTime(DEBOUNCE_MS - 1); });
    expect(post).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(1); });
    await act(async () => { await Promise.resolve(); });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/admin/search', { q: 'lan' }, { signal: expect.any(AbortSignal) });
    // Groups in order, empty groups hidden (no Bài nộp, no Đơn đăng ký).
    const groups = screen.getAllByRole('group').map((g) => g.getAttribute('aria-label'));
    expect(groups).toEqual(['Học viên', 'Lớp', 'Đề']);
  });

  it('↑ ↓ choose and Enter opens the chosen href', async () => {
    render(<StaffQuickSearch door="admin" />);
    await act(async () => { window.dispatchEvent(new CustomEvent(QUICK_SEARCH_OPEN_EVENT)); });
    await type('lan');
    const input = screen.getByRole('combobox');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    const options = screen.getAllByRole('option');
    expect(options[2].getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(options[2].id);
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(screen.getAllByRole('option')[3].getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(assign).toHaveBeenCalledWith('/admin/students');
  });

  it('teacher door uses /instructor/search and never shows Đề or Đơn đăng ký', async () => {
    post.mockResolvedValueOnce({ ...ADMIN_RESULT });
    render(<StaffQuickSearch door="instructor" />);
    await act(async () => { window.dispatchEvent(new CustomEvent(QUICK_SEARCH_OPEN_EVENT)); });
    await type('lan');
    expect(post).toHaveBeenCalledWith('/instructor/search', { q: 'lan' }, { signal: expect.any(AbortSignal) });
    expect(screen.getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual(['Học viên', 'Lớp']);
  });

  it('says so when nothing matches, when the search fails, and when a group could not be read', async () => {
    render(<StaffQuickSearch door="admin" />);
    await act(async () => { window.dispatchEvent(new CustomEvent(QUICK_SEARCH_OPEN_EVENT)); });
    post.mockResolvedValueOnce({ learners: [], classes: [], submissions: [], content: [], orders: [], sources_failed: [], unavailable: [] });
    await type('zz');
    expect(screen.getByText(SEARCH_EMPTY)).toBeTruthy();
    post.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 503 }));
    await type('zzz');
    expect(screen.getByRole('alert').textContent).toBe(SEARCH_FAILED);
    expect(screen.queryByText(SEARCH_EMPTY)).toBeNull();
    post.mockResolvedValueOnce({ ...ADMIN_RESULT, sources_failed: ['submissions'] });
    await type('lan');
    expect(screen.getByRole('alert').textContent).toContain('Bài nộp');
    expect(screen.getAllByRole('option')).toHaveLength(4);
  });

  it('ignores a slower earlier answer', async () => {
    let resolveFirst: (v: unknown) => void = () => {};
    post.mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }));
    render(<StaffQuickSearch door="admin" />);
    await act(async () => { window.dispatchEvent(new CustomEvent(QUICK_SEARCH_OPEN_EVENT)); });
    await type('ng');
    post.mockResolvedValueOnce({ ...ADMIN_RESULT, learners: [], classes: [], content: [] });
    await type('ngx');
    await act(async () => { resolveFirst(ADMIN_RESULT); await Promise.resolve(); });
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(screen.getByText(SEARCH_EMPTY)).toBeTruthy();
  });

  it.each([
    ['Enter with one old hit', ['Enter']],
    ['↓ then Enter', ['ArrowDown', 'Enter']],
  ])('never opens an old hit while a new query is pending (%s)', async (_label, keys) => {
    post.mockResolvedValueOnce({ ...ADMIN_RESULT, learners: [{ title: 'Old', meta: null, href: '/admin/old' }], classes: [], content: [] });
    render(<StaffQuickSearch door="admin" />);
    await act(async () => { window.dispatchEvent(new CustomEvent(QUICK_SEARCH_OPEN_EVENT)); });
    await type('old');
    expect(screen.getAllByRole('option')).toHaveLength(1);
    let resolveNext: (v: unknown) => void = () => {};
    post.mockImplementationOnce(() => new Promise((r) => { resolveNext = r; }));
    const input = screen.getByRole('combobox');
    // During the debounce…
    fireEvent.change(input, { target: { value: 'olde' } });
    for (const key of keys) fireEvent.keyDown(input, { key });
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(input.getAttribute('aria-expanded')).toBe('false');
    // …and while the request is in flight.
    await act(async () => { vi.advanceTimersByTime(DEBOUNCE_MS); });
    for (const key of keys) fireEvent.keyDown(input, { key });
    expect(assign).not.toHaveBeenCalled();
    await act(async () => { resolveNext({ ...ADMIN_RESULT, learners: [], classes: [], content: [] }); await Promise.resolve(); });
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('shapeStaffSearch', () => {
  it('keeps door groups in order, drops unsafe hrefs and empty groups, names unreadable groups', () => {
    const out = shapeStaffSearch('instructor', {
      learners: [{ title: 'A', href: '//evil.example' }, { title: 'B', meta: null, href: '/instructor' }],
      content: [{ title: 'C', href: '/admin/x' }],
      sources_failed: ['submissions', 'content'],
    });
    expect(out.groups).toEqual([{ group: 'Học viên', items: [{ title: 'B', meta: undefined, href: '/instructor' }] }]);
    expect(out.failed).toEqual(['Bài nộp']);
  });

  it('counts a table-level content failure for Đề, so an otherwise empty answer warns', () => {
    const out = shapeStaffSearch('admin', { learners: [], content: [], sources_failed: ['content:writing_prompts'] });
    expect(out.groups).toEqual([]);
    expect(out.failed).toEqual(['Đề']);
  });

  it('preserves ?as_instructor= in POST /instructor/search and returned /instructor links (ADMINIA-0074 FR-102/103)', async () => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign, search: '?tab=today&as_instructor=gv-7' },
    });
    post.mockResolvedValueOnce({
      learners: [{ title: 'Trần Bình', meta: 'HV7', href: '/instructor?tab=students' }],
      classes: [{ title: 'Lớp 7', meta: 'C7', href: '/instructor?tab=classes' }],
      submissions: [{ title: 'Essay 7', meta: 'Task 2', href: '/instructor/grade?essay_id=e-7' }],
      sources_failed: [],
      unavailable: [],
    });
    render(<StaffQuickSearch door="instructor" />);
    await act(async () => { window.dispatchEvent(new CustomEvent(QUICK_SEARCH_OPEN_EVENT)); });
    await type('bình');
    expect(post).toHaveBeenCalledWith('/instructor/search?as_instructor=gv-7', { q: 'bình' }, { signal: expect.any(AbortSignal) });
    const links = screen.getAllByRole('option').map((el) => el.getAttribute('href'));
    expect(links).toEqual([
      '/instructor?tab=students&as_instructor=gv-7',
      '/instructor?tab=classes&as_instructor=gv-7',
      '/instructor/grade?essay_id=e-7&as_instructor=gv-7',
    ]);
  });

  it.each([
    ['duplicate ?as_instructor=', '?tab=today&as_instructor=a&as_instructor=b'],
    ['empty ?as_instructor=', '?tab=today&as_instructor='],
  ])('refuses to open or call /instructor/search when URL has %s', async (_label, search) => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign, search },
    });
    render(<StaffQuickSearch door="instructor" />);
    await act(async () => { window.dispatchEvent(new CustomEvent(QUICK_SEARCH_OPEN_EVENT)); });
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => { fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true }); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it('does not open or send requests on instructor door when screen rejected scope', async () => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign, search: '?as_instructor=bad-id' },
    });
    render(
      <>
        <main data-instructor-scope-rejected="1">Không mở được workspace giảng viên.</main>
        <StaffQuickSearch door="instructor" />
      </>,
    );
    await act(async () => { window.dispatchEvent(new CustomEvent(QUICK_SEARCH_OPEN_EVENT)); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it('clears loaded results and discards in-flight or debounced searches when switching ?as_instructor= A -> B -> none', async () => {
    let releaseA!: (val: unknown) => void;
    let calls = 0;
    post.mockImplementation(() => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve({
          learners: [{ title: 'Học viên A', meta: 'HV-A', href: '/instructor?student=s-a' }],
          classes: [],
          submissions: [],
          sources_failed: [],
          unavailable: [],
        });
      }
      if (calls === 2) {
        return new Promise((resolve) => { releaseA = resolve; });
      }
      return Promise.resolve({
        learners: [{ title: 'Học viên B', meta: 'HV-B', href: '/instructor?student=s-b' }],
        classes: [],
        submissions: [],
        sources_failed: [],
        unavailable: [],
      });
    });

    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign, search: '?as_instructor=gv-a' },
    });
    const { rerender } = render(<StaffQuickSearch door="instructor" />);
    await act(async () => { window.dispatchEvent(new CustomEvent(QUICK_SEARCH_OPEN_EVENT)); });
    await type('học');
    expect(screen.getByText('Học viên A')).toBeTruthy();

    // Start second search under gv-a (still pending), then switch to gv-b mid-flight
    await type('an');
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign, search: '?as_instructor=gv-b' },
    });
    rerender(<StaffQuickSearch door="instructor" />);
    expect(screen.queryByText('Học viên A')).toBeNull();

    // Delayed response from gv-a must never render into gv-b's view
    await act(async () => {
      releaseA({
        learners: [{ title: 'Trả trễ từ A', meta: 'HV-LATE', href: '/instructor?student=s-late' }],
        classes: [],
        submissions: [],
        sources_failed: [],
        unavailable: [],
      });
    });
    expect(screen.queryByText('Trả trễ từ A')).toBeNull();

    await type('bình');
    expect(screen.getByText('Học viên B')).toBeTruthy();

    // Switching gv-b -> none also clears gv-b's rows immediately
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign, search: '' },
    });
    rerender(<StaffQuickSearch door="instructor" />);
    expect(screen.queryByText('Học viên B')).toBeNull();
  });

  it('aborts in-flight searchStaff AbortSignal on scope switch and blocks go() when live scope rejects', async () => {
    const signals: AbortSignal[] = [];
    postWith.mockImplementation((_endpoint: string, _body: unknown, _q?: unknown, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal) signals.push(opts.signal);
      if (signals.length === 1) return new Promise(() => {});
      return Promise.resolve({
        learners: [{ title: 'Học viên C', meta: 'HV-C', href: '/instructor?student=s-c' }],
        classes: [],
        submissions: [],
        sources_failed: [],
        unavailable: [],
      });
    });

    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign, search: '?as_instructor=gv-a' },
    });
    const { rerender } = render(<StaffQuickSearch door="instructor" />);
    await act(async () => { window.dispatchEvent(new CustomEvent(QUICK_SEARCH_OPEN_EVENT)); });
    await type('học');
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);

    // Switching scope gv-a -> gv-b aborts the pending AbortSignal.
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign, search: '?as_instructor=gv-b' },
    });
    rerender(<StaffQuickSearch door="instructor" />);
    expect(signals[0].aborted).toBe(true);

    // Next search succeeds in gv-b; if workspace rejects scope while results are open, Enter and click must not navigate.
    await type('bình');
    expect(screen.getByText('Học viên C')).toBeTruthy();

    const rejectedHost = document.createElement('div');
    rejectedHost.setAttribute('data-instructor-scope-rejected', '1');
    document.body.appendChild(rejectedHost);
    try {
      const inputEl = screen.getByRole('combobox');
      fireEvent.keyDown(inputEl, { key: 'ArrowDown' });
      fireEvent.keyDown(inputEl, { key: 'Enter' });
      expect(assign).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog')).toBeNull();
    } finally {
      rejectedHost.remove();
    }
  });

  it('clears results and aborts in-flight search when authenticated user changes at the same URL', async () => {
    const signals: AbortSignal[] = [];
    let resolveUserA: (v: unknown) => void = () => {};
    postWith.mockImplementation((_endpoint: string, _body: unknown, _q?: unknown, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal) signals.push(opts.signal);
      if (signals.length === 1) {
        return Promise.resolve({
          learners: [{ title: 'Học viên A', meta: 'HV-A', href: '/instructor?tab=students' }],
          classes: [],
          submissions: [],
          sources_failed: [],
          unavailable: [],
        });
      }
      return new Promise((resolve) => { resolveUserA = resolve; });
    });

    authState.user = { id: 'user-a', email: 'a@example.test' };
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign, search: '?tab=today' },
    });
    const { rerender } = render(<StaffQuickSearch door="instructor" />);
    await act(async () => { window.dispatchEvent(new CustomEvent(QUICK_SEARCH_OPEN_EVENT)); });
    await type('học');
    expect(screen.getByText('Học viên A')).toBeTruthy();

    await type('lớp');
    expect(signals).toHaveLength(2);
    expect(signals[1].aborted).toBe(false);

    // Same-URL account switch A -> B clears results and aborts pending search A.
    authState.user = { id: 'user-b', email: 'b@example.test' };
    rerender(<StaffQuickSearch door="instructor" />);
    expect(signals[1].aborted).toBe(true);
    expect(screen.queryByText('Học viên A')).toBeNull();

    await act(async () => {
      resolveUserA({
        learners: [{ title: 'Rò từ A', meta: 'HV-A', href: '/instructor?tab=students' }],
        classes: [],
        submissions: [],
        sources_failed: [],
        unavailable: [],
      });
      await Promise.resolve();
    });
    expect(screen.queryByText('Rò từ A')).toBeNull();
  });

  it('closes dialog and resets query and results immediately on accountId switch before effects settle', async () => {
    postWith.mockResolvedValueOnce({
      learners: [{ title: 'Học viên A', meta: 'HV-A', href: '/instructor?tab=students' }],
      classes: [],
      submissions: [],
      sources_failed: [],
      unavailable: [],
    });

    authState.user = { id: 'user-a', email: 'a@example.test' };
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign, search: '?tab=today' },
    });
    const { rerender } = render(<StaffQuickSearch door="instructor" />);
    await act(async () => { window.dispatchEvent(new CustomEvent(QUICK_SEARCH_OPEN_EVENT)); });
    await type('học');
    expect(screen.getByText('Học viên A')).toBeTruthy();

    // Switching accountId must close the dialog and reset query/results on the very first render.
    authState.user = { id: 'user-b', email: 'b@example.test' };
    rerender(<StaffQuickSearch door="instructor" />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('Học viên A')).toBeNull();

    await act(async () => { window.dispatchEvent(new CustomEvent(QUICK_SEARCH_OPEN_EVENT)); });
    expect((screen.getByRole('combobox') as HTMLInputElement).value).toBe('');
    expect(screen.queryByText('Học viên A')).toBeNull();
  });
});
