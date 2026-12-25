// Item 961: with today's self-practice turns used up, an open draft can still be opened and saved;
// only submitting waits, and it comes back at 00:00 without a reload.
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const authState = { status: 'signed-in', user: { id: 'u-cap' } };
const search = vi.hoisted(() => ({ value: '' }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(search.value), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({ useLearnerV2: () => ({ state: 'off', accountId: 'u-cap' }) }));

import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';
import { WritingBehavior } from '@/app/(authed-writing)/writing/dashboard/writing-behavior';

const LOCKED = 'Bạn đã nộp đủ 3 bài hôm nay. Mở lại lúc 00:00.';
const RESET = '2026-12-26T00:00:00+07:00';
const NEXT_RESET = '2026-12-27T00:00:00+07:00';
const w = window as any;
const $ = (id: string) => document.getElementById(id)!;
const submit = () => $('modal-btn-submit') as HTMLButtonElement;
const editor = () => $('modal-essay-textarea') as HTMLTextAreaElement;
const bank = (id: string) => document.querySelector<HTMLButtonElement>(`[data-pb-write-id="${id}"]`)!;
const opened = () => !$('submit-modal').classList.contains('hidden') && !$('modal-content').classList.contains('hidden');
const comeBack = () => act(async () => { document.dispatchEvent(new Event('visibilitychange')); });

let used: number;
let resetAt: string;
let drafts: Array<{ session_id: string; prompt_id: string }>;
let eligReads: number;
let eligFails: boolean;
let post: ReturnType<typeof vi.fn>;
let patch: ReturnType<typeof vi.fn>;
const quota = () => ({ limit: 3, used, remaining: 3 - used, quota_date: 'x', reset_at: resetAt });
const PROMPTS = ['p-open', 'p-new'].map((id) => ({ id, task_type: 'task2', title: `Title ${id}`, prompt_text: `Text ${id}` }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  vi.setSystemTime(new Date('2026-12-25T23:30:00+07:00'));
  used = 3; resetAt = RESET; eligReads = 0; eligFails = false;
  drafts = [{ session_id: 's-open', prompt_id: 'p-open' }];
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('confirm', () => true);
  w.WritingSubmitReceipt = { begin: vi.fn(), read: () => null, list: () => [], remove: vi.fn(), normalizeAck: vi.fn() };
  w.WC = { escapeHtml: (value: unknown) => String(value ?? '') };
  post = vi.fn(async (path: string, body: any) => {
    if (path === '/api/writing/self-practice/sessions') {
      const known = drafts.find((d) => d.prompt_id === body.prompt_id);
      const session = known ?? { session_id: `s-${body.prompt_id}`, prompt_id: body.prompt_id };
      if (!known) drafts.push(session);
      return {
        ...session, draft_text: known ? 'Kept text' : '', elapsed_seconds: 0, paste_events: [],
        prompt: PROMPTS.find((p) => p.id === body.prompt_id), quota: quota(),
      };
    }
    if (path.endsWith('/submit') && used >= 3) {
      throw Object.assign(new Error('Mai bạn viết tiếp được'), { status: 429, detail: { error_code: 'daily_limit_reached', ...quota() } });
    }
    return {};
  });
  patch = vi.fn(async (path: string) => ({ session_id: path.split('/').at(-2) }));
  w.api = {
    get: vi.fn(async () => ({})), post, patch,
    getWith: vi.fn(async (path: string) => {
      if (path === '/api/student/permissions') return { writing: true };
      if (path === '/api/writing/my-assignments') return { student: { full_name: 'A' }, assignments: [] };
      if (path === '/api/writing/my-essays') return { essays: [] };
      if (path === '/api/writing/prompt-bank') return { enabled: true, prompts: PROMPTS };
      if (path === '/api/writing/self-practice/eligibility') {
        eligReads += 1;
        if (eligFails) throw new Error('down');
        return { enabled: true, eligible: true, ...quota(), active_sessions: drafts };
      }
      return {};
    }),
  };
});
afterEach(() => {
  cleanup(); vi.useRealTimers(); vi.unstubAllGlobals();
  delete w.api; delete w.WC; delete w.WritingSubmitReceipt;
  window.history.replaceState(null, '', '/');
});

async function mount(query = 'tab=prompt-bank') {
  search.value = query;
  window.history.replaceState(null, '', `/writing/dashboard?${query}`);
  render(<><WritingShell /><WritingBehavior /></>);
}
async function openDraft() {
  await mount();
  await waitFor(() => expect(bank('p-open')?.disabled).toBe(false));
  fireEvent.click(bank('p-open'));
  await waitFor(() => expect(opened()).toBe(true));
}
const savedTexts = () => patch.mock.calls.map((call) => call[1].draft_text);

it('the draft opens and saves, submit is locked with the reason; a prompt without a draft stays locked', async () => {
  await openDraft();
  expect(bank('p-new').disabled).toBe(true);
  expect($('pb-self-practice-banner').textContent).toBe(`${LOCKED} Bài đang viết dở vẫn mở và lưu được.`);
  expect(editor().value).toBe('Kept text');
  expect(submit().disabled).toBe(true);
  expect($('modal-notice').textContent).toBe(LOCKED);
  editor().value = 'Kept text and more';
  fireEvent.click($('modal-btn-save'));
  await waitFor(() => expect(savedTexts()).toContain('Kept text and more'));
});

it.each([['p-open', true], ['p-new', false]])('a link to write %s opens it: %s', async (id, opens) => {
  await mount(`self_practice_prompt_id=${id}`);
  if (opens) {
    await waitFor(() => expect(opened()).toBe(true));
    return;
  }
  await waitFor(() => expect(document.body.textContent).toContain(LOCKED));
  expect(opened()).toBe(false);
  expect(post.mock.calls.some(([path]) => path === '/api/writing/self-practice/sessions')).toBe(false);
});

it('turns used up while writing: the text stays, still saves, and is a draft in the bank', async () => {
  used = 2; drafts = [];
  await mount();
  await waitFor(() => expect(bank('p-new')?.disabled).toBe(false));
  fireEvent.click(bank('p-new'));
  await waitFor(() => expect(opened()).toBe(true));
  expect(submit().disabled).toBe(false);
  editor().value = 'Written before the other tab submitted';
  used = 3;
  fireEvent.click(submit());
  await waitFor(() => expect($('modal-notice').textContent).toBe(LOCKED));
  expect(submit().disabled).toBe(true);
  expect(editor().value).toBe('Written before the other tab submitted');
  editor().value += ', and after';
  fireEvent.click($('modal-btn-save'));
  await waitFor(() => expect(savedTexts()).toContain('Written before the other tab submitted, and after'));
  expect([bank('p-new').disabled, bank('p-open').disabled]).toEqual([false, true]);
});

it('a page open past 00:00 reads the turns once and unlocks submit, keeping the text', async () => {
  await openDraft();
  editor().value = 'Late night text';
  const reads = eligReads;
  await comeBack();
  expect(eligReads).toBe(reads);
  used = 0; resetAt = NEXT_RESET;
  await act(async () => { await vi.advanceTimersByTimeAsync(31 * 60_000); });
  expect(eligReads).toBe(reads + 1);
  expect(submit().disabled).toBe(false);
  expect($('modal-notice').textContent).toContain('3/3');
  expect(editor().value).toBe('Late night text');
  expect(bank('p-new').disabled).toBe(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(60 * 60_000); });
  await comeBack();
  expect(eligReads).toBe(reads + 1);
});

it('a tab that slept through 00:00 reads on return; a failed read keeps the lock and the next return tries again', async () => {
  await openDraft();
  const reads = eligReads;
  used = 0; resetAt = NEXT_RESET; eligFails = true;
  vi.setSystemTime(new Date('2026-12-26T06:00:00+07:00'));
  await comeBack();
  await waitFor(() => expect(eligReads).toBe(reads + 1));
  expect(submit().disabled).toBe(true);
  expect(bank('p-open').disabled).toBe(false);
  eligFails = false;
  await comeBack();
  await waitFor(() => expect(submit().disabled).toBe(false));
  expect(eligReads).toBe(reads + 2);
});
