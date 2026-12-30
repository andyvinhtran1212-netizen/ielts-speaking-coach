// Item 938: step 2 of /start opens with the saved goal, sends only what changed, stops on a
// half-typed date, and carries nothing from one account to the next.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => state.auth }));

type Goal = { target_band: number | null; exam_date: string | null };
const signedIn = (id: string) => ({ status: 'signed-in', user: { id, email: `${id}@x.test` } });
const state = vi.hoisted(() => ({ auth: null as any, goals: {} as Record<string, any>, inClass: false }));

import { StartFlow } from '@/app/(authed-v2-start)/start/start-flow';

const BAD_DATE = 'Ngày thi dự kiến chưa hợp lệ. Hãy nhập đủ ngày hoặc xoá hẳn.';
const EMPTY: Goal = { target_band: null, exam_date: null };
const SAVED: Goal = { target_band: 6.5, exam_date: '2027-03-20' };
const assign = vi.fn();
let patch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  state.auth = signedIn('A');
  state.goals = { A: EMPTY, B: EMPTY };
  state.inClass = false;
  assign.mockReset();
  patch = vi.fn(async () => ({}));
  const getWith = async (path: string) => {
    if (path === '/auth/me') {
      const { id, email } = state.auth.user;
      return {
        id, email, display_name: id, avatar_url: null, role: 'student', is_active: true, suspended: false,
        onboarding_completed: false, self_level: null, preferred_topics: [], permissions: [],
        vocab_bank_enabled: false, d1_enabled: false, d3_enabled: false, flashcard_enabled: false,
        vocab_curated_enabled: false, learner_v2_enabled: true, ...state.goals[id],
      };
    }
    if (path.startsWith('/api/class/me')) return { has_class: state.inClass };
    throw Object.assign(new Error('HTTP 404'), { status: 404 });
  };
  (window as any).api = { getWith, get: getWith, patch };
  Object.defineProperty(window, 'location', {
    configurable: true, value: { pathname: '/start', search: '', hash: '', assign, replace: vi.fn() },
  });
});
afterEach(() => { cleanup(); delete (window as any).api; });

const band = () => screen.getByLabelText('Band muốn đạt') as HTMLSelectElement;
const date = () => screen.getByLabelText('Ngày thi dự kiến') as HTMLInputElement;
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const step3 = () => screen.findByRole('heading', { level: 1, name: 'Bạn bắt đầu từ đâu?' });
const sent = () => patch.mock.calls.map((call) => call[1]);
/** What a browser does for a date typed in part: the value is empty and `badInput` is set. */
function halfTyped(on: boolean) {
  Object.defineProperty(date(), 'validity', { configurable: true, value: { badInput: on } });
}
async function openGoal() {
  fireEvent.click(await screen.findByRole('button', { name: 'Bắt đầu' }));
}
function deferred() {
  let settle!: { resolve: (v: unknown) => void; reject: (e: unknown) => void };
  const promise = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  return { promise, ...settle };
}

it('a half-typed date stops at step 2 with a message and sends nothing; a full one goes on', async () => {
  render(<StartFlow />);
  await openGoal();
  fireEvent.change(band(), { target: { value: '7.0' } });
  halfTyped(true);
  press('Tiếp tục');
  expect(screen.getByText(BAD_DATE)).toBeTruthy();
  expect(document.activeElement).toBe(date());
  expect(date().getAttribute('aria-invalid')).toBe('true');
  expect(patch).not.toHaveBeenCalled();
  halfTyped(false);
  fireEvent.change(date(), { target: { value: '2027-05-01' } });
  expect(screen.queryByText(BAD_DATE)).toBeNull();
  press('Tiếp tục');
  await step3();
  expect(sent()).toEqual([{ target_band: 7, exam_date: '2027-05-01' }]);
});

// Item 1154: "30/12/26" is the year 0026 to a date box, and a valid value.
it.each(['0026-12-30', '2005-06-01'])('typed %s: stops with the message and sends nothing; a full year goes on', async (typed) => {
  render(<StartFlow />);
  await openGoal();
  fireEvent.change(band(), { target: { value: '7.0' } });
  fireEvent.change(date(), { target: { value: typed } });
  expect(screen.queryByText(BAD_DATE)).toBeNull();
  press('Tiếp tục');
  expect(screen.getByText(BAD_DATE)).toBeTruthy();
  expect(patch).not.toHaveBeenCalled();
  for (const part of ['0002-12-30', '0020-12-30', '0202-12-30', '2027-12-30']) {
    fireEvent.change(date(), { target: { value: part } });
    expect(screen.queryByText(BAD_DATE)).toBeNull();
  }
  press('Tiếp tục');
  await step3();
  expect(sent()).toEqual([{ target_band: 7, exam_date: '2027-12-30' }]);
});

it.each(['0026-12-30', '2005-06-01'])('saved %s: the box is empty, "Để sau" sends nothing, and "Tiếp tục" clears it', async (saved) => {
  state.goals.A = { target_band: 6.5, exam_date: saved };
  render(<StartFlow />);
  await openGoal();
  expect(date().value).toBe('');
  press('Để sau');
  await step3();
  expect(patch).not.toHaveBeenCalled();
  press('Quay lại');
  // Half typed, then back: the box must not come back with the saved year, which would lock "Tiếp tục".
  halfTyped(true);
  press('Quay lại');
  await openGoal();
  expect(date().value).toBe('');
  press('Tiếp tục');
  await step3();
  expect(sent()).toEqual([{ exam_date: null }]);
});

it('a half-typed date emptied with the keyboard clears the message', async () => {
  render(<StartFlow />);
  await openGoal();
  halfTyped(true);
  press('Tiếp tục');
  fireEvent.keyUp(date(), { key: 'Backspace' });
  expect(screen.getByText(BAD_DATE)).toBeTruthy();
  halfTyped(false);
  fireEvent.keyUp(date(), { key: 'Backspace' });
  expect(screen.queryByText(BAD_DATE)).toBeNull();
});

it('"Để sau" does not check the date, and a saved date it broke is back afterwards', async () => {
  state.goals.A = SAVED;
  render(<StartFlow />);
  await openGoal();
  fireEvent.change(date(), { target: { value: '' } });
  halfTyped(true);
  press('Để sau');
  await step3();
  press('Quay lại');
  expect(date().value).toBe('2027-03-20');
  press('Tiếp tục');
  await step3();
  expect(patch).not.toHaveBeenCalled();
});

it('a saved goal fills both boxes, has no blank band, and is not sent again', async () => {
  state.goals.A = SAVED;
  render(<StartFlow />);
  await openGoal();
  expect([band().value, date().value]).toEqual(['6.5', '2027-03-20']);
  expect([...band().options].map((o) => o.text)).not.toContain('Chưa biết');
  press('Tiếp tục');
  await step3();
  expect(patch).not.toHaveBeenCalled();
});

it('emptying a saved date sends exactly {exam_date: null}, once', async () => {
  state.goals.A = SAVED;
  render(<StartFlow />);
  await openGoal();
  fireEvent.change(date(), { target: { value: '' } });
  press('Tiếp tục');
  await step3();
  press('Quay lại');
  press('Tiếp tục');
  await step3();
  expect(sent()).toEqual([{ exam_date: null }]);
});

it('a band outside the choices (9.0) is shown and never sent back', async () => {
  state.goals.A = { target_band: 9, exam_date: null };
  render(<StartFlow />);
  await openGoal();
  expect(band().value).toBe('9.0');
  fireEvent.change(date(), { target: { value: '2027-05-01' } });
  press('Tiếp tục');
  await step3();
  expect(sent()).toEqual([{ exam_date: '2027-05-01' }]);
});

it('a failed save keeps every change for the next try', async () => {
  patch.mockRejectedValueOnce(Object.assign(new Error('HTTP 503'), { status: 503 }));
  render(<StartFlow />);
  await openGoal();
  fireEvent.change(band(), { target: { value: '7.0' } });
  fireEvent.change(date(), { target: { value: '2027-05-01' } });
  press('Tiếp tục');
  await screen.findByText(/Chưa lưu được mục tiêu/);
  press('Tiếp tục');
  await step3();
  expect(sent()).toEqual([
    { target_band: 7, exam_date: '2027-05-01' }, { target_band: 7, exam_date: '2027-05-01' },
  ]);
});

it.each([
  ['with a goal', SAVED, ['6.5', '2027-03-20']],
  ['with none', EMPTY, ['', '']],
])('the next account %s sees its own goal, and untouched boxes send nothing', async (_what, goal, shown) => {
  state.goals.B = goal;
  const view = render(<StartFlow />);
  await openGoal();
  fireEvent.change(band(), { target: { value: '7.0' } });
  fireEvent.change(date(), { target: { value: '2027-05-01' } });
  state.auth = signedIn('B');
  view.rerender(<StartFlow />);
  await screen.findByRole('heading', { name: 'Chào B.' });
  await openGoal();
  expect([band().value, date().value]).toEqual(shown);
  press('Tiếp tục');
  await step3();
  expect(patch).not.toHaveBeenCalled();
});

it.each(['resolve', 'reject'] as const)('account changed during the goal save (%s): nothing is written or moved for the next one', async (how) => {
  state.inClass = true;
  const save = deferred();
  patch.mockReturnValueOnce(save.promise);
  const view = render(<StartFlow />);
  await openGoal();
  fireEvent.change(date(), { target: { value: '2027-05-01' } });
  press('Tiếp tục');
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
  state.auth = signedIn('B');
  view.rerender(<StartFlow />);
  await screen.findByRole('heading', { name: 'Chào B.' });
  await openGoal();
  await act(async () => { save[how](new Error('HTTP 503')); });
  expect(patch).toHaveBeenCalledTimes(1);
  expect(assign).not.toHaveBeenCalled();
  expect(screen.queryByText(/Chưa lưu được/)).toBeNull();
  expect([band().value, date().value]).toEqual(['', '']);
  expect((screen.getByRole('button', { name: 'Tiếp tục' }) as HTMLButtonElement).disabled).toBe(false);
});

it('account changed while leaving: the page does not move under the next one', async () => {
  const save = deferred();
  patch.mockReturnValueOnce(save.promise);
  const view = render(<StartFlow />);
  fireEvent.click(await screen.findByRole('button', { name: 'Bỏ qua, vào trang chính' }));
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
  state.auth = signedIn('B');
  view.rerender(<StartFlow />);
  await screen.findByRole('heading', { name: 'Chào B.' });
  await act(async () => { save.resolve({}); });
  expect(assign).not.toHaveBeenCalled();
  expect((screen.getByRole('button', { name: 'Bỏ qua, vào trang chính' }) as HTMLButtonElement).disabled).toBe(false);
});

it('Back restoring the page after "Bỏ qua" reads the account again instead of staying locked', async () => {
  render(<StartFlow />);
  const skip = () => screen.getByRole('button', { name: 'Bỏ qua, vào trang chính' }) as HTMLButtonElement;
  await screen.findByRole('heading', { name: 'Chào A.' });
  fireEvent.click(skip());
  await waitFor(() => expect(assign).toHaveBeenCalledWith('/home'));
  expect(skip().disabled).toBe(true);
  const back = (persisted: boolean) => act(async () => {
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));
  });
  await back(false);
  expect(skip().disabled).toBe(true);
  await back(true);
  await screen.findByRole('heading', { name: 'Chào A.' });
  expect(skip().disabled).toBe(false);
});
