// Item 1011: a draft whose prompt left the bank can still be read and copied, in the old and the new prompt bank.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'u-1', email: null as string | null } }));
const query = vi.hoisted(() => ({ value: '' }));
vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(query.value),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/writing/dashboard',
}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({ useLearnerV2: () => ({ state: 'off', accountId: auth.user.id }) }));

import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';
import { WritingBehavior } from '@/app/(authed-writing)/writing/dashboard/writing-behavior';
import { WritingBankV2 } from '@/components/learner/practice-list/writing-bank-v2';

const TITLE = 'Bản nháp của đề đã gỡ';
const TEXT = 'My first line.\n\n  A second paragraph, “quoted” & <b>kept</b>. ';
const BANK = '/api/writing/prompt-bank';
const ELIGIBILITY = '/api/writing/self-practice/eligibility';
const draftPath = (id: string) => `/api/writing/self-practice/sessions/${id}`;
const prompt = (id: string, task_type = 'task2') => ({ id, title: `Title ${id}`, prompt_text: `Text ${id}`, task_type, difficulty: null, tags: [] });
const session = (over = {}) => ({
  session_id: 's-gone', prompt_id: 'p-gone', status: 'in_progress', word_count: 132, updated_at: '2026-12-25T03:00:00Z', ...over,
});
const eligibility = (sessions: unknown[], over = {}) => ({
  enabled: true, eligible: true, limit: 3, used: 1, remaining: 2, active_sessions: sessions, ...over,
});

let replies: Record<string, unknown>;
let reads: string[];
let copyText: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;
const w = window as any;

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
  Element.prototype.scrollIntoView = vi.fn();
});
beforeEach(() => {
  auth.user = { id: 'u-1', email: null };
  reads = [];
  replies = {
    '/api/student/permissions': { writing: true },
    '/api/writing/my-assignments': { student: { full_name: 'A' }, assignments: [] },
    '/api/writing/my-essays': { essays: [], self_practice_prompts_known: true },
    [BANK]: { enabled: true, prompts: [prompt('p-1'), prompt('p-2', 'task1_academic')] },
    [ELIGIBILITY]: eligibility([session()]),
    [draftPath('s-gone')]: { session_id: 's-gone', draft_text: TEXT, prompt: { title: 'Secret title', prompt_text: 'Secret prompt' } },
  };
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  w.WritingSubmitReceipt = { begin: vi.fn(), read: () => null, list: () => [], remove: vi.fn(), normalizeAck: vi.fn() };
  w.WC = { escapeHtml: (value: unknown) => String(value ?? '') };
  post = vi.fn(async () => ({}));
  w.api = {
    get: vi.fn(async () => ({})), post, patch: vi.fn(async () => ({})),
    getWith: vi.fn(async (path: string) => {
      reads.push(path);
      const value = replies[path];
      const reply = typeof value === 'function' ? await value() : value;
      if (reply instanceof Error) throw reply;
      return reply ?? {};
    }),
  };
  copyText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copyText } });
});
afterEach(() => {
  cleanup(); vi.unstubAllGlobals();
  delete w.api; delete w.WC; delete w.WritingSubmitReceipt;
  window.history.replaceState(null, '', '/');
});

const block = () => screen.queryByRole('region', { name: TITLE });
const row = async () => (await screen.findByRole('region', { name: TITLE })).querySelector('details')!;
/** What a click, Enter or Space on the row does in a browser. */
const openRow = (details: HTMLDetailsElement) => { details.open = !details.open; fireEvent(details, new Event('toggle')); };
const box = () => screen.queryByRole<HTMLTextAreaElement>('textbox', { name: /^Bản nháp / });

const PAGES = [
  {
    page: 'old',
    settled: async () => {
      await waitFor(() => expect(reads).toContain(ELIGIBILITY));
      await act(async () => { await new Promise((r) => { setTimeout(r, 20); }); });
    },
    view: () => <><WritingShell /><WritingBehavior /></>,
  },
  {
    page: 'new',
    settled: async () => { await act(async () => { await new Promise((r) => { setTimeout(r, 20); }); }); },
    view: () => <WritingBankV2 accountId={auth.user.id} />,
  },
];

describe.each(PAGES)('$page prompt bank', ({ page, settled, view }) => {
  function mount(search = 'tab=prompt-bank') {
    query.value = search;
    window.history.replaceState(null, '', `/writing/dashboard?${search}`);
    return render(view());
  }

  it('lists the draft closed, loads its text on opening and copies it exactly, without the removed prompt', async () => {
    mount();
    const details = await row();
    expect(details.querySelector('summary')!.textContent).toBe('132 từ · sửa lần cuối 25/12/2026');
    expect(block()!.textContent).toContain('Đề không còn trong Kho đề nên không nộp được. Bạn vẫn xem và sao chép được bài đang viết.');
    expect(details.open).toBe(false);
    expect(reads).not.toContain(draftPath('s-gone'));

    openRow(details);
    await waitFor(() => expect(box()?.value).toBe(TEXT));
    expect(box()!.readOnly).toBe(true);
    fireEvent.click(within(details).getByRole('button', { name: 'Sao chép' }));
    await waitFor(() => expect(details.textContent).toContain('Đã sao chép.'));
    expect(copyText).toHaveBeenCalledWith(TEXT);
    expect(within(block()!).getAllByRole('button')).toHaveLength(1);
    expect(document.body.textContent).not.toContain('Secret');

    openRow(details); openRow(details);
    await settled();
    expect(reads.filter((path) => path === draftPath('s-gone'))).toHaveLength(1);
    expect(post.mock.calls.filter(([path]) => String(path).includes('self-practice'))).toEqual([]);
  });

  it.each([
    ['the prompt is still in the bank', { [ELIGIBILITY]: eligibility([session({ prompt_id: 'p-1' })]) }, 'tab=prompt-bank'],
    ['the filter hides the prompt of the draft', { [ELIGIBILITY]: eligibility([session({ prompt_id: 'p-1' })]) }, 'tab=prompt-bank&task=task1_academic'],
    ['the bank failed to load', { [BANK]: Object.assign(new Error('down'), { status: 503 }) }, 'tab=prompt-bank'],
    ['the bank is off', { [BANK]: { enabled: false, prompts: [] } }, 'tab=prompt-bank'],
    ['the draft has no words', { [ELIGIBILITY]: eligibility([session({ word_count: 0 })]) }, 'tab=prompt-bank'],
    ['the essay is being submitted', { [ELIGIBILITY]: eligibility([session({ status: 'submitting' })]) }, 'tab=prompt-bank'],
  ])('no block when %s', async (_case, over, search) => {
    Object.assign(replies, over);
    mount(search);
    await settled();
    expect(block()).toBeNull();
  });

  it('no block while the bank is still loading', async () => {
    let answer = (_: unknown) => {};
    const bank = replies[BANK];
    replies[BANK] = () => new Promise((resolve) => { answer = resolve; });
    mount();
    await settled();
    expect(block()).toBeNull();
    await act(async () => { answer(bank); });
    await row();
  });

  it("still opens with today's turns used up, and when the bank is empty", async () => {
    replies[BANK] = { enabled: true, prompts: [] };
    replies[ELIGIBILITY] = eligibility([session()], { used: 3, remaining: 0 });
    // The old page hides the tab button of an empty bank; a link to the bank still shows it.
    mount();
    openRow(await row());
    await waitFor(() => expect(box()?.value).toBe(TEXT));
  });

  it('a failed read can be tried again from the keyboard', async () => {
    const good = replies[draftPath('s-gone')];
    replies[draftPath('s-gone')] = new Error('down');
    mount();
    const details = await row();
    openRow(details);
    expect(details.textContent).toContain('Đang tải bản nháp…');
    await waitFor(() => expect(within(details).getByRole('alert').textContent).toBe('Chưa tải được bản nháp.'));
    replies[draftPath('s-gone')] = good;
    const retry = within(details).getByRole('button', { name: 'Thử lại' });
    retry.focus();
    fireEvent.click(retry);
    expect(document.activeElement).toBe(details.querySelector('summary'));
    await waitFor(() => expect(box()?.value).toBe(TEXT));
    expect(within(details).queryByRole('alert')).toBeNull();
  });

  it('a refused copy selects the text instead', async () => {
    copyText.mockRejectedValue(new Error('denied'));
    mount();
    const details = await row();
    openRow(details);
    await waitFor(() => expect(box()).not.toBeNull());
    fireEvent.click(within(details).getByRole('button', { name: 'Sao chép' }));
    await waitFor(() => expect(details.textContent).toContain('Đoạn chữ đã được chọn'));
    expect(document.activeElement).toBe(box());
    expect([box()!.selectionStart, box()!.selectionEnd]).toEqual([0, TEXT.length]);
  });

  it('another account never sees the draft, even when its text arrives late', async () => {
    let answer = (_: unknown) => {};
    const late = replies[draftPath('s-gone')];
    replies[draftPath('s-gone')] = () => new Promise((resolve) => { answer = resolve; });
    const { rerender } = mount();
    openRow(await row());
    await waitFor(() => expect(reads).toContain(draftPath('s-gone')));
    replies[ELIGIBILITY] = eligibility([]);
    auth.user = { id: 'u-2', email: null };
    rerender(view());
    expect(block()).toBeNull();
    await act(async () => { answer(late); });
    await settled();
    expect(block()).toBeNull();
    expect(document.body.innerHTML).not.toContain('My first line');
  });

  it('filtering the bank keeps an open draft open', async () => {
    mount();
    const details = await row();
    openRow(details);
    await waitFor(() => expect(box()?.value).toBe(TEXT));
    const task = page === 'old'
      ? document.querySelector<HTMLElement>('[data-pb-filter="task1_academic"]')!
      : within(screen.getAllByRole('group', { name: 'Task' })[0]).getByRole('button', { name: /Task 1 Academic/ });
    fireEvent.click(task);
    await settled();
    expect((await row()).open).toBe(true);
    expect(box()?.value).toBe(TEXT);
  });
});

it('old page opened on another tab: an empty bank still asks for the drafts it left behind', async () => {
  replies[BANK] = { enabled: true, prompts: [] };
  query.value = '';
  render(<><WritingShell /><WritingBehavior /></>);
  await screen.findByText(TITLE);
});

it.each([
  ['a kept draft', [session()], false],
  ['no kept draft', [], true],
  ['a kept draft without words', [session({ word_count: 0 })], true],
])('old page, normal menu, empty bank with %s', async (_name, sessions, tabHidden) => {
  replies[BANK] = { enabled: true, prompts: [] };
  replies[ELIGIBILITY] = eligibility(sessions);
  query.value = '';
  window.history.replaceState(null, '', '/writing/dashboard');
  render(<><WritingShell /><WritingBehavior /></>);
  const tab = document.getElementById('tab-prompt-bank') as HTMLButtonElement;
  await waitFor(() => expect(reads).toContain(ELIGIBILITY));
  await act(async () => { await new Promise((r) => { setTimeout(r, 20); }); });
  expect(tab.hidden).toBe(tabHidden);
  if (tabHidden) return;
  fireEvent.click(tab);
  openRow(await row());
  await waitFor(() => expect(box()?.value).toBe(TEXT));
  expect(document.getElementById('content-prompt-bank')?.classList.contains('hidden')).toBe(false);
});

it('signing out clears the draft from the old page', async () => {
  query.value = 'tab=prompt-bank';
  window.history.replaceState(null, '', '/writing/dashboard?tab=prompt-bank');
  const view = () => <><WritingShell /><WritingBehavior /></>;
  const { rerender } = render(view());
  openRow(await row());
  await waitFor(() => expect(box()?.value).toBe(TEXT));
  auth.status = 'signed-out';
  rerender(view());
  auth.status = 'signed-in';
  expect(document.body.innerHTML).not.toContain(TITLE);
  expect(box()).toBeNull();
});
