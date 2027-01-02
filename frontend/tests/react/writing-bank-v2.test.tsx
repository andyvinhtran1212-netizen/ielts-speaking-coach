// Item 550: the Writing prompt bank of the new UI, opened by ?tab=prompt-bank or ?prompt=.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => '/writing/dashboard',
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'u-1', email: null } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
const profile = vi.hoisted(() => ({ v2: true }));
vi.mock('@/lib/auth/auth-me-single-flight.mjs', () => ({
  getAuthMeProfile: (id: string) => ({ id, learner_v2_enabled: profile.v2 }),
  subscribeAuthMeProfile: () => () => {},
  sharedAuthMe: vi.fn(async () => ({ id: 'u-1', learner_v2_enabled: profile.v2 })),
}));

import { SkillHubSwitch } from '@/components/learner/skill-hub/skill-hub-switch';

const prompt = (id: string, title: string, over = {}) => ({
  id, title, prompt_text: `Text of ${title}`, task_type: 'task2', difficulty: 'beginner', tags: ['education'], ...over,
});
const PROMPTS = [
  prompt('p-done', 'City Schools'),
  prompt('p-new', 'Old Letters', { task_type: 'task1_general', difficulty: 'advanced', tags: ['formal', 'constructor'] }),
  prompt('p-open', 'Coal Use', { task_type: 'task1_academic', tags: ['environment'], has_prompt_image: true, prompt_image_url: 'https://img.test/a.png' }),
  prompt('p-new2', 'River Towns', { task_type: 'task1_academic', tags: ['environment'] }),
  prompt('p-flag', 'Exam Stress'),
];
const ELIGIBLE = {
  enabled: true, eligible: true, limit: 3, used: 1, remaining: 2,
  active_sessions: [{ session_id: 's-1', prompt_id: 'p-open', status: 'in_progress', word_count: 88, updated_at: '2026-12-20T03:00:00Z' }],
};
const essay = (self_practice_prompt_id: string | null, over = {}) => ({
  id: `e-${Math.random()}`, status: 'delivered', created_at: '2026-12-18T03:00:00Z', is_flagged: false, overall_band_score: 6,
  self_practice_prompt_id, ...over,
});
const ESSAYS = [
  essay('p-done', { created_at: '2026-12-10T03:00:00Z', overall_band_score: 5 }),
  essay('p-done'),
  essay('p-flag', { is_flagged: true, overall_band_score: 0 }),
  essay(null),
];

let replies: Record<string, unknown>;
let post: ReturnType<typeof vi.fn>;
beforeAll(async () => { await import('@/components/learner/practice-list/writing-bank-v2'); }, 30_000);
beforeEach(() => {
  profile.v2 = true;
  replies = {
    '/api/writing/prompt-bank': { enabled: true, prompts: PROMPTS },
    '/api/writing/self-practice/eligibility': ELIGIBLE,
    '/api/writing/my-essays': { essays: ESSAYS, self_practice_prompts_known: true },
    '/api/student/skill-hub?skill=writing': { skill: 'writing', credits: { total: 4, metering: 'metered' } },
  };
  Element.prototype.scrollIntoView = vi.fn();
  // jsdom has no modal dialogs.
  HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
  post = vi.fn(async () => ({}));
  vi.stubGlobal('api', {
    post,
    getWith: async (path: string) => {
      const value = replies[path];
      if (value instanceof Error) throw value;
      return value ?? {};
    },
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

function open(search: string) {
  window.history.replaceState(null, '', `/writing/dashboard${search}`);
  return render(<SkillHubSwitch skill="writing"><p>old writing</p></SkillHubSwitch>);
}
const table = () => screen.findByRole('table', { name: 'Danh sách đề Writing' });
const titles = () => within(screen.getByRole('table', { name: 'Danh sách đề Writing' }))
  .getAllByRole('row').slice(1).map((row) => within(row).getAllByRole('cell')[0].querySelector('a')?.textContent);
const row = (title: string) => screen.getByRole('link', { name: title }).closest('[role="row"]') as HTMLElement;
const group = (name: string) => within(screen.getByRole('group', { name }));

it('flag off keeps the old page', () => {
  profile.v2 = false;
  open('?tab=prompt-bank');
  expect(screen.getByText('old writing')).toBeTruthy();
});

it('lists every prompt with its last self-practice and one action each', async () => {
  open('?tab=prompt-bank');
  await table();
  expect(titles()).toEqual(['Coal Use', 'Old Letters', 'River Towns', 'City Schools', 'Exam Stress']);
  const parts = (title: string) => row(title).textContent;
  expect(parts('Coal Use')).toMatch(/Task 1 Academic.*ít nhất 150.*20 phút.*Đang dở.*88 từ/);
  expect(parts('City Schools')).toMatch(/Band 6\.0.*2 lần viết/);
  expect(parts('Exam Stress')).toMatch(/Chưa có điểm/);
  expect(parts('Exam Stress')).not.toMatch(/Band/);
  expect(parts('Old Letters')).toMatch(/Nâng cao/);
  const action = (title: string, name: string) => within(row(title)).getByRole('link', { name: new RegExp(`^${name}`) }).getAttribute('href');
  expect(action('Coal Use', 'Viết tiếp')).toBe('/writing/dashboard?self_practice_prompt_id=p-open');
  expect(action('Old Letters', 'Viết bài')).toBe('/writing/dashboard?self_practice_prompt_id=p-new');
  expect(action('City Schools', 'Viết lại')).toBe('/writing/dashboard?self_practice_prompt_id=p-done');
  expect(await screen.findByText(/Nộp chấm dùng 1 lượt\. Bạn còn 4 lượt/)).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Giao diện cũ' })).toBeNull();
});

it.each([
  ['the teacher hides the band', { overall_band_score: null }, 'Đã chấm'],
  ['still being marked', { status: 'grading', overall_band_score: null }, 'Chưa có điểm'],
  ['not released yet', { result_sealed: true, overall_band_score: null }, 'Chưa có điểm'],
])('%s: says so without a band', async (_name, over, words) => {
  replies['/api/writing/my-essays'] = { essays: [essay('p-done', over)], self_practice_prompts_known: true };
  open('?tab=prompt-bank');
  await table();
  expect(row('City Schools').textContent).toContain(words);
  expect(row('City Schools').textContent).not.toMatch(/Band/);
});

it('filters live in the URL, and task=task1 from the hub picks a Task 1', async () => {
  open('?tab=prompt-bank&task=task2&status=done');
  await table();
  expect(titles()).toEqual(['City Schools', 'Exam Stress']);
  fireEvent.click(group('Trạng thái').getByRole('button', { name: 'Tất cả' }));
  fireEvent.click(group('Task').getByRole('button', { name: 'Task 1 Academic' }));
  await waitFor(() => expect(titles()).toEqual(['Coal Use', 'River Towns']));
  const params = new URLSearchParams(window.location.search);
  expect([params.get('tab'), params.get('task'), params.get('status')]).toEqual(['prompt-bank', 'task1_academic', null]);
  cleanup();
  open('?tab=prompt-bank&task=task1');
  await table();
  expect(titles().every((title) => ['Coal Use', 'River Towns', 'Old Letters'].includes(title!))).toBe(true);
});

it('a choice with no prompt is dimmed, and an empty mix offers to drop topic and difficulty', async () => {
  open('?tab=prompt-bank&difficulty=advanced&topic=environment');
  const clear = await screen.findByRole('button', { name: 'Bỏ lọc chủ đề và độ khó' });
  const option = (select: string, name: string) => within(screen.getByLabelText(select)).getByRole('option', { name }) as HTMLOptionElement;
  // What is chosen stays choosable even when it matches nothing.
  expect([option('Độ khó', 'Nâng cao').disabled, option('Độ khó', 'Cơ bản').disabled]).toEqual([false, false]);
  fireEvent.click(clear);
  await table();
  expect(titles()).toHaveLength(5);
  fireEvent.change(screen.getByLabelText('Độ khó'), { target: { value: 'advanced' } });
  await waitFor(() => expect(titles()).toEqual(['Old Letters']));
  expect((group('Task').getByRole('button', { name: 'Task 2' }) as HTMLButtonElement).disabled).toBe(true);
  expect(option('Chủ đề', 'Giáo dục').disabled).toBe(true);
});

it('a prompt opened the moment the list appears is still closed with Back', async () => {
  // Clicks right after React puts the row on the page, before its effects have run.
  const clicked = new MutationObserver(() => {
    const link = screen.queryByRole('link', { name: 'Coal Use' });
    if (!link) return;
    clicked.disconnect();
    link.click();
  });
  clicked.observe(document.body, { childList: true, subtree: true });
  open('?tab=prompt-bank&task=task1_academic');
  const dialog = await screen.findByRole('dialog', { name: 'Coal Use' });
  const back = vi.spyOn(window.history, 'back');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Đóng' }));
  expect(back).toHaveBeenCalledTimes(1);
  back.mockRestore();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('the title opens the prompt, keeps the list, and closing goes back', async () => {
  open('?tab=prompt-bank&task=task1_academic');
  await table();
  const back = vi.spyOn(window.history, 'back');
  fireEvent.click(screen.getByRole('link', { name: 'Coal Use' }));
  const dialog = await screen.findByRole('dialog', { name: 'Coal Use' });
  expect(within(dialog).getByText('Text of Coal Use')).toBeTruthy();
  expect(new URLSearchParams(window.location.search).get('prompt')).toBe('p-open');
  expect(new URLSearchParams(window.location.search).get('task')).toBe('task1_academic');
  expect(within(dialog).getByRole('link', { name: 'Viết tiếp' }).getAttribute('href')).toBe('/writing/dashboard?self_practice_prompt_id=p-open');
  // Sent from an effect, after the dialog is already on the page.
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  expect(post).toHaveBeenCalledWith('/api/analytics/events', { event_name: 'prompt_bank_view', event_data: { prompt_id: 'p-open', task_type: 'task1_academic' } });
  fireEvent.error(within(dialog).getByRole('img'));
  expect(within(dialog).getByText('Không tải được hình của đề này.')).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Đóng' }));
  expect(back).toHaveBeenCalledTimes(1);
  back.mockRestore();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(titles()).toEqual(['Coal Use', 'River Towns']);
});

it('a shared ?prompt= link opens the prompt; closing leaves the list in place', async () => {
  open('?tab=prompt-bank&prompt=p-new');
  const dialog = await screen.findByRole('dialog', { name: 'Old Letters' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Đóng' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(window.location.search).not.toContain('prompt=');
  expect(titles()).toHaveLength(5);
});

it('an unknown ?prompt= says so and still shows the bank', async () => {
  open('?tab=prompt-bank&prompt=gone');
  expect(await screen.findByText(/Không tìm thấy đề trong liên kết này/)).toBeTruthy();
  expect(titles()).toHaveLength(5);
  expect(post).not.toHaveBeenCalled();
});

it.each([
  ['the essay list failed', '/api/writing/my-essays', new Error('down')],
  ['an older server without the field', '/api/writing/my-essays', { essays: ESSAYS }],
])('%s: no status is claimed', async (_name, path, reply) => {
  replies[path] = reply;
  open('?tab=prompt-bank&status=todo');
  await table();
  expect(titles()).toHaveLength(5);
  expect(document.body.textContent).not.toMatch(/Chưa làm|Tự luyện gần nhất/);
  expect(screen.queryByRole('group', { name: 'Trạng thái' })).toBeNull();
  expect(within(row('Coal Use')).getByRole('link', { name: /^Viết tiếp/ })).toBeTruthy();
});

it.each([
  ['not eligible', { ...ELIGIBLE, eligible: false }, /cần có quyền Writing/],
  ['no turn left today and no draft', { ...ELIGIBLE, used: 3, remaining: 0, active_sessions: [] }, /đã nộp đủ 3 bài/],
  ['the turns could not be read', new Error('down'), /Chưa kiểm tra được lượt/],
])('%s: prompts are readable, nothing to write, one reason', async (_name, reply, reason) => {
  replies['/api/writing/self-practice/eligibility'] = reply;
  open('?tab=prompt-bank');
  await table();
  expect(screen.getAllByText(reason)).toHaveLength(1);
  expect(screen.queryByRole('link', { name: /^Viết/ })).toBeNull();
  fireEvent.click(screen.getByRole('link', { name: 'Coal Use' }));
  expect(within(await screen.findByRole('dialog')).queryByRole('link', { name: /^Viết/ })).toBeNull();
});

it('no turn left today: an open draft can still be written on, nothing else', async () => {
  replies['/api/writing/self-practice/eligibility'] = { ...ELIGIBLE, limit: 5, used: 5, remaining: 0 };
  open('?tab=prompt-bank');
  await table();
  expect(screen.getByText(/Bạn đã nộp đủ 5 bài hôm nay\. Mở lại lúc 00:00\. Bài đang viết dở vẫn mở và lưu được\./)).toBeTruthy();
  const writes = screen.getAllByRole('link', { name: /^Viết (tiếp|bài|lại)/ });
  expect(writes.map((a) => a.getAttribute('href'))).toEqual(['/writing/dashboard?self_practice_prompt_id=p-open']);
  fireEvent.click(screen.getByRole('link', { name: 'Coal Use' }));
  expect(within(await screen.findByRole('dialog')).getByRole('link', { name: /^Viết tiếp/ })).toBeTruthy();
});

it('an account without metering reads nothing about credits', async () => {
  replies['/api/student/skill-hub?skill=writing'] = { skill: 'writing', credits: { total: 0, metering: 'not_metered' } };
  open('?tab=prompt-bank');
  await table();
  expect(document.body.textContent).not.toMatch(/Nộp chấm dùng/);
});

it('a failed bank can be retried; a closed or empty bank says so', async () => {
  replies['/api/writing/prompt-bank'] = new Error('down');
  open('?tab=prompt-bank');
  expect(await screen.findByText('Chưa tải được kho đề.')).toBeTruthy();
  replies['/api/writing/prompt-bank'] = { enabled: true, prompts: PROMPTS };
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  await table();
  for (const [reply, title, wayBack] of [
    [{ enabled: false, prompts: [] }, 'Kho đề chưa mở', '/writing/dashboard'],
    [{ enabled: true, prompts: [] }, 'Chưa có đề nào', undefined],
  ] as const) {
    cleanup();
    replies['/api/writing/prompt-bank'] = reply;
    open('?tab=prompt-bank');
    expect(await screen.findByText(title)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Về trang Writing' })?.getAttribute('href')).toBe(wayBack);
  }
});

it('item 1176: a closed bank does not promise marking; loading, failed and open keep the line', async () => {
  const promise = () => screen.queryByText(/Nộp để AI chấm theo bốn tiêu chí\./) !== null;
  const intro = () => screen.queryByText(/Đề Task 1 và Task 2, mỗi đề một tiêu đề ngắn tiếng Anh\./) !== null;
  open('?tab=prompt-bank');
  expect(await screen.findByText('Đang tải kho đề Writing')).toBeTruthy();
  expect(promise()).toBe(true);
  await table();
  expect(promise()).toBe(true);
  for (const [reply, title, promised] of [
    [new Error('down'), 'Chưa tải được kho đề.', true],
    [{ enabled: false, prompts: [] }, 'Kho đề chưa mở', false],
  ] as const) {
    cleanup();
    replies['/api/writing/prompt-bank'] = reply;
    open('?tab=prompt-bank');
    expect(await screen.findByText(title)).toBeTruthy();
    expect([intro(), promise()]).toEqual([true, promised]);
  }
});

// ── phone: Task, Chủ đề and Độ khó behind "Bộ lọc" ────────────────────────────

/** `turn(false)` is the phone rotated to 768px or more. */
function phone() {
  let matches = true;
  const listeners = new Set<() => void>();
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() { return query === '(max-width: 767px)' && matches; },
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
  }));
  return (value: boolean) => act(() => { matches = value; listeners.forEach((fn) => fn()); });
}
const filterButton = (name = /^Bộ lọc/) => screen.getByRole('button', { name });
const sheet = () => screen.getByRole('dialog', { name: 'Bộ lọc' });

it('phone: choices apply at once, are counted without the status, and survive every way of closing', async () => {
  phone();
  open('?tab=prompt-bank&status=todo');
  await table();
  expect(screen.queryByRole('group', { name: 'Task' })).toBeNull();
  expect(filterButton().textContent).toBe('Bộ lọc');
  expect((screen.getByLabelText('Trạng thái') as HTMLSelectElement).value).toBe('todo');
  const waysOut: Array<() => void> = [
    () => fireEvent.click(within(sheet()).getByRole('button', { name: /^Xem \d+ đề$/ })),
    () => fireEvent.click(within(sheet()).getByRole('button', { name: 'Đóng bộ lọc' })),
    () => fireEvent.keyDown(document.activeElement!, { key: 'Escape' }),
  ];
  for (const [index, close] of waysOut.entries()) {
    fireEvent.click(filterButton());
    if (index === 0) {
      fireEvent.click(within(sheet()).getByRole('button', { name: 'Task 1 Academic' }));
      expect(within(sheet()).getByRole('button', { name: 'Xem 1 đề' })).toBeTruthy();
      fireEvent.change(within(sheet()).getByLabelText('Chủ đề'), { target: { value: 'environment' } });
    }
    close();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(filterButton());
    expect(filterButton().textContent).toBe('Bộ lọc · 2 đang chọn');
    expect(titles()).toEqual(['River Towns']);
  }
  expect(screen.getByText(/· Task 1 Academic · Môi trường/)).toBeTruthy();
});

it('phone: clearing inside the sheet keeps it open and keeps the status', async () => {
  phone();
  open('?tab=prompt-bank&task=task2&status=todo');
  await screen.findByText('Không có đề nào khớp bộ lọc.');
  fireEvent.click(filterButton());
  expect(within(sheet()).getByText('Không có đề nào khớp.')).toBeTruthy();
  expect(within(sheet()).getByRole('button', { name: 'Đóng' })).toBeTruthy();
  fireEvent.click(within(sheet()).getByRole('button', { name: 'Xoá bộ lọc' }));
  expect(within(sheet()).getByRole('button', { name: 'Xem 2 đề' })).toBeTruthy();
  const params = new URLSearchParams(window.location.search);
  expect([params.get('task'), params.get('status')]).toEqual([null, 'todo']);
});

it('phone: no status when the history is unknown; turning to a wider screen puts the filters back', async () => {
  const turn = phone();
  replies['/api/writing/my-essays'] = new Error('down');
  open('?tab=prompt-bank');
  await table();
  expect(screen.queryByLabelText('Trạng thái')).toBeNull();
  fireEvent.click(filterButton());
  expect(sheet()).toBeTruthy();
  turn(false);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(group('Task').getByRole('button', { name: 'Task 2' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Bộ lọc' })).toBeNull();
});

// The turns come back at `reset_at`; the list must not wait for a reload (item 961).
const RESET = '2026-12-31T00:00:00+07:00';
const usedUp = { ...ELIGIBLE, used: 3, remaining: 0, reset_at: RESET };
const turnsBack = { ...ELIGIBLE, used: 0, remaining: 3, reset_at: '2027-01-01T00:00:00+07:00' };
const canWrite = () => Boolean(within(row('Old Letters')).queryByRole('link', { name: /^Viết bài/ }));
const settle = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

it('left open past 00:00 with no turn left, the list opens by itself and keeps the open prompt', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true, now: Date.parse(RESET) - 60_000 });
  try {
    replies['/api/writing/self-practice/eligibility'] = usedUp;
    open('?tab=prompt-bank&prompt=p-new');
    await table();
    expect(canWrite()).toBe(false);
    await settle(30_000);
    replies['/api/writing/self-practice/eligibility'] = turnsBack;
    expect(canWrite()).toBe(false);
    await settle(32_000);
    expect(canWrite()).toBe(true);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(within(screen.getByRole('dialog')).getByRole('link', { name: 'Viết bài' })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/đã nộp đủ 3 bài/);
  } finally { vi.useRealTimers(); }
});

it('a tab that slept through 00:00 reads on return; a failed read keeps the lock and the next return tries again', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true, now: Date.parse(RESET) + 5_000 });
  try {
    replies['/api/writing/self-practice/eligibility'] = usedUp;
    open('?tab=prompt-bank');
    await table();
    replies['/api/writing/self-practice/eligibility'] = new Error('offline');
    fireEvent(document, new Event('visibilitychange'));
    await settle(50);
    expect(canWrite()).toBe(false);
    expect(document.body.textContent).toMatch(/đã nộp đủ 3 bài/);
    replies['/api/writing/self-practice/eligibility'] = turnsBack;
    fireEvent(document, new Event('visibilitychange'));
    await settle(50);
    expect(canWrite()).toBe(true);
  } finally { vi.useRealTimers(); }
});
