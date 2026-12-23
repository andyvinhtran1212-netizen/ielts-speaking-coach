// CLASS-OPEN-ERROR-COPY-1 (D-365): My Class (`my-class-workspace.tsx`) and the
// shared opener (`class-assignment-open.ts`) speak learner copy, never a raw
// error: a failed open toasts it, an aborted open toasts nothing and frees the
// button, a failed class read shows it, and an unknown player surface tells the
// learner what to do.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { MyClassWorkspace } from '@/app/(authed-my-class)/course/assigned/my-class-workspace';
import { openClassAssignment } from '@/lib/class-assignment-open';
import { DEFAULT_ERROR_COPY, NETWORK_ERROR_COPY, SERVER_ERROR_COPY } from '@/lib/learner-error-message.mjs';

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
// The normalizer only emits a 'player' target for Speaking today, so the
// unknown-surface guard is reached by overriding its answer for one test.
const startTarget = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('@/lib/my-class-model.mjs', async (original) => {
  const real = await original<Record<string, any>>();
  return {
    ...real,
    normalizeClassStartResponse: (raw: unknown, itemId: string) => startTarget.value
      ?? real.normalizeClassStartResponse(raw, itemId),
  };
});

const CLASS = { id: 'c1', name: 'Lớp 1', description: null, course: null };

function payload() {
  return {
    has_class: true,
    class: CLASS,
    classes: [CLASS],
    assignments: [{
      item_id: 'item-1', state: 'assigned', submitted_at: null, passed_at: null, score: null,
      course_action: 'start', is_late: false, is_missing: false, writing_expected: null,
      review_state: null, band: null, result_path: null,
      assignment: { id: 'a-1', cohort_id: 'c1', cohort_name: 'Lớp 1', title: 'Bài đọc', skill: 'reading',
        instructions: null, due_at: new Date(Date.now() + 2 * 3600 * 1000).toISOString(), content_config: {} },
    }],
    lessons: [],
    progress: { total: 1, submitted: 0, todo: 1, missing: 0, late: 0, on_time_pct: null },
    degraded: [],
  };
}

let get: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;

function mount(read: () => Promise<unknown> = async () => payload()) {
  get = vi.fn(read);
  post = vi.fn(async () => undefined);
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post } });
  return render(<MyClassWorkspace />);
}

beforeEach(() => {
  Object.defineProperty(window, 'showToast', { configurable: true, value: vi.fn() });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  push.mockReset();
  startTarget.value = null;
  delete (window as any).api;
});

const OPEN_FAILURES: Array<[string, () => unknown, string | null]> = [
  ['network', () => new TypeError('Failed to fetch'), `Không mở được bài: ${NETWORK_ERROR_COPY}`],
  ['502', () => Object.assign(new Error('HTTP 502'), { status: 502 }), `Không mở được bài: ${SERVER_ERROR_COPY}`],
  ['abort', () => new DOMException('The operation was aborted.', 'AbortError'), null],
];

it.each(OPEN_FAILURES)('a %s failure on open gives learner copy and frees the button', async (_name, error, toast) => {
  mount();
  const [button] = await screen.findAllByRole('button', { name: 'Làm bài' });
  post.mockImplementation(async () => { throw error(); });
  fireEvent.click(button);
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  await waitFor(() => expect((screen.getAllByRole('button', { name: 'Làm bài' })[0] as HTMLButtonElement).disabled).toBe(false));
  if (toast) expect(window.showToast).toHaveBeenCalledWith(toast, 'error', { timeout: 6000 });
  else expect(window.showToast).not.toHaveBeenCalled();
  fireEvent.click(screen.getAllByRole('button', { name: 'Làm bài' })[0]);
  await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
});

it.each([
  ['network', () => new TypeError('Failed to fetch'), NETWORK_ERROR_COPY],
  ['502', () => Object.assign(new Error('HTTP 502'), { status: 502 }), SERVER_ERROR_COPY],
  // An abort the page did not ask for still needs a sentence on the error screen.
  ['abort', () => new DOMException('The operation was aborted.', 'AbortError'), DEFAULT_ERROR_COPY],
] as Array<[string, () => unknown, string]>)('a %s failure on the first class read shows learner copy', async (_name, error, copy) => {
  mount(async () => { throw error(); });
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Không tải được lớp của bạn.');
  expect(alert.textContent).toContain(copy);
});

it('a failed refresh keeps the page and warns in learner copy', async () => {
  // The page listens for visibilitychange from a passive effect that runs after
  // the ready render commits. Under a loaded CI runner the buttons could show
  // before that effect ran, so the event went unheard and the warning never came.
  // Wait for the listener itself, then for the refresh read, then for the text.
  const listen = vi.spyOn(document, 'addEventListener');
  mount();
  await screen.findAllByRole('button', { name: 'Làm bài' });
  await waitFor(() => expect(listen.mock.calls.some(([type]) => type === 'visibilitychange')).toBe(true));
  get.mockImplementation(async () => { throw Object.assign(new Error('Bad Gateway'), { status: 502 }); });
  document.dispatchEvent(new Event('visibilitychange'));
  await waitFor(() => expect(get.mock.calls.length).toBeGreaterThanOrEqual(2));
  expect(await screen.findByText(`Không đồng bộ được trạng thái mới: ${SERVER_ERROR_COPY}`)).toBeTruthy();
  listen.mockRestore();
  expect(screen.getAllByRole('button', { name: 'Làm bài' }).length).toBeGreaterThan(0);
});

it('an unknown player surface tells the learner to ask the teacher', async () => {
  startTarget.value = { kind: 'player', surface: 'hologram_exam', query: { test_id: 't1' } };
  Object.defineProperty(window, 'api', { configurable: true, value: { post: vi.fn(async () => ({})) } });
  const row = { itemId: 'item-1', resultPath: null, assignment: { skill: 'reading' } };
  await expect(openClassAssignment(row, { router: { push }, isCurrent: () => true }))
    .rejects.toThrow('Dạng bài này chưa có trên web. Bạn báo giáo viên nhé.');
  expect(push).not.toHaveBeenCalled();
});
