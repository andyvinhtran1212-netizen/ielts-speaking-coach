import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = { status: 'signed-in', user: { id: 'u-sp-1' } };
const learnerV2 = vi.hoisted(() => ({ state: 'on' as 'off' | 'on' | 'pending' }));
const searchState = vi.hoisted(() => new URLSearchParams('tab=prompt-bank'));

vi.mock('next/navigation', () => ({ useSearchParams: () => searchState, useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLearnerV2: () => ({ state: learnerV2.state, accountId: 'u-sp-1' }),
}));

import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';
import { WritingBehavior } from '@/app/(authed-writing)/writing/dashboard/writing-behavior';
import { WritingNextStepsV2 } from '@/app/(authed-writing-result)/writing/result/writing-result-v2';

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Object.defineProperty(window, 'confirm', { configurable: true, value: () => true });
  Object.defineProperty(window, 'WritingSubmitReceipt', {
    configurable: true,
    value: { begin: vi.fn(), read: () => null, list: () => [], remove: vi.fn(), normalizeAck: vi.fn() },
  });
  Object.defineProperty(window, 'WC', {
    configurable: true,
    value: {
      escapeHtml: (value: unknown) => String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;'),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as any).api;
  delete (window as any).WritingSubmitReceipt;
  delete (window as any).WC;
  vi.restoreAllMocks();
});

describe('WRITINGSELF-0106 (D-020) dashboard & result UI', () => {
  it('renders Kho đề quota banner, Viết đề này button, Tự luyện essay badge, untimed editor & draft/submit routing', async () => {
    const patchCalls: Array<{ path: string; body: any }> = [];
    const postCalls: Array<{ path: string; body: any }> = [];

    const api = {
      get: vi.fn(async () => ({})),
      getWith: vi.fn(async (path: string) => {
        if (path === '/api/student/permissions') return { writing: true };
        if (path === '/api/writing/my-assignments') return { student: { full_name: 'Minh Thư' }, assignments: [] };
        if (path === '/api/writing/my-essays') {
          return {
            essays: [{
              id: 'e-sp-1',
              task_type: 'task2',
              prompt_preview: 'Self practice prompt',
              status: 'delivered',
              created_at: '2026-12-04T00:00:00Z',
              delivered_at: '2026-12-04T00:01:00Z',
              is_self_practice: true,
            }],
          };
        }
        if (path === '/api/writing/prompt-bank') {
          return {
            enabled: true,
            prompts: [{ id: 'p-1', task_type: 'task2', title: 'Urban Parks', prompt_text: 'Discuss parks in cities.' }],
          };
        }
        if (path === '/api/writing/self-practice/eligibility') {
          return {
            enabled: true,
            eligible: true,
            reason: null,
            limit: 3,
            used: 1,
            remaining: 2,
            quota_date: '2026-12-04',
            timezone: 'Asia/Saigon',
            reset_at: '2026-12-05T00:00:00+07:00',
            active_sessions: [],
          };
        }
        return {};
      }),
      post: vi.fn(async (path: string, body: any) => {
        postCalls.push({ path, body });
        if (path === '/api/writing/self-practice/sessions') {
          return {
            session_id: 'sp-sess-1',
            prompt_id: 'p-1',
            status: 'in_progress',
            draft_text: 'Saved self-practice draft',
            word_count: 3,
            elapsed_seconds: 15,
            paste_events: [],
            prompt: { id: 'p-1', task_type: 'task2', title: 'Urban Parks', prompt_text: 'Discuss parks in cities.' },
            quota: { limit: 3, used: 1, remaining: 2, quota_date: '2026-12-04', timezone: 'Asia/Saigon', reset_at: '2026-12-05T00:00:00+07:00' },
          };
        }
        if (path === '/api/writing/self-practice/sessions/sp-sess-1/submit') {
          return {
            session_id: 'sp-sess-1',
            essay_id: 'e-sp-2',
            status: 'submitted',
            is_flagged: false,
            flag_reasons: [],
            message: 'OK',
            replayed: false,
            quota: { limit: 3, used: 2, remaining: 1, quota_date: '2026-12-04', timezone: 'Asia/Saigon', reset_at: '2026-12-05T00:00:00+07:00' },
          };
        }
        return {};
      }),
      patch: vi.fn(async (path: string, body: any) => {
        patchCalls.push({ path, body });
        return { session_id: 'sp-sess-1', word_count: 5, elapsed_seconds: 16 };
      }),
    };
    Object.defineProperty(window, 'api', { configurable: true, value: api });

    render(<><WritingShell /><WritingBehavior /></>);

    await waitFor(() => {
      const banner = document.getElementById('pb-self-practice-banner')!;
      expect(banner.textContent).toContain('2/3 bài tự luyện');
    });

    const essaysList = document.getElementById('essays-list')!;
    expect(within(essaysList).getByText('Tự luyện')).toBeTruthy();

    const writeBtn = document.querySelector<HTMLButtonElement>('[data-pb-write-id="p-1"]')!;
    expect(writeBtn.textContent).toBe('Viết đề này');
    fireEvent.click(writeBtn);

    await waitFor(() => {
      expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false);
    });

    expect(document.getElementById('modal-timer')!.textContent).toContain('Không giới hạn thời gian');
    expect(document.getElementById('modal-notice')!.textContent).toContain('2/3 bài tự luyện');
    const textarea = document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;
    expect(textarea.value).toBe('Saved self-practice draft');
    textarea.value = 'Updated draft text for submission test';

    fireEvent.click(document.getElementById('modal-btn-save')!);
    await waitFor(() => {
      expect(patchCalls.some((c) => c.path === '/api/writing/self-practice/sessions/sp-sess-1/draft')).toBe(true);
    });
    expect(patchCalls.some((c) => c.path.includes('/my-assignments/'))).toBe(false);

    fireEvent.click(document.getElementById('modal-btn-submit')!);
    await waitFor(() => {
      expect(postCalls.some((c) => c.path === '/api/writing/self-practice/sessions/sp-sess-1/submit')).toBe(true);
    });
    expect(postCalls.some((c) => c.path.includes('/my-assignments/'))).toBe(false);
  });

  it('disables Viết đề này and shows daily limit message when remaining is 0', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async () => ({})),
        getWith: vi.fn(async (path: string) => {
          if (path === '/api/student/permissions') return { writing: true };
          if (path === '/api/writing/my-assignments') return { student: { full_name: 'A' }, assignments: [] };
          if (path === '/api/writing/my-essays') return { essays: [] };
          if (path === '/api/writing/prompt-bank') {
            return {
              enabled: true,
              prompts: [{ id: 'p-1', task_type: 'task2', title: 'Urban Parks', prompt_text: 'Prompt body' }],
            };
          }
          if (path === '/api/writing/self-practice/eligibility') {
            return {
              enabled: true,
              eligible: true,
              limit: 3,
              used: 3,
              remaining: 0,
              active_sessions: [],
            };
          }
          return {};
        }),
        post: vi.fn(),
      },
    });

    render(<><WritingShell /><WritingBehavior /></>);
    await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>('[data-pb-write-id="p-1"]');
      expect(btn).toBeTruthy();
      expect(btn!.disabled).toBe(true);
    });
    expect(document.getElementById('pb-self-practice-banner')!.textContent).toContain('đủ 3 bài tự luyện');
  });

  it('renders Viết lại bài này link in WritingNextStepsV2 only when retry_eligible && retry_prompt_id', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async () => ({})),
        getWith: vi.fn(async (path: string) => {
          if (path === '/api/me/courses') return { total: 2, courses: [] };
          return {};
        }),
      },
    });

    const { rerender } = render(
      <WritingNextStepsV2 hasAnnotations={false} essay={{ retry_eligible: false, retry_prompt_id: null }} />,
    );
    expect(screen.queryByRole('link', { name: /Viết lại bài này/ })).toBeNull();

    rerender(
      <WritingNextStepsV2 hasAnnotations={false} essay={{ retry_eligible: true, retry_prompt_id: 'prompt-99' }} />,
    );
    const link = await screen.findByRole('link', { name: /Viết lại bài này/ });
    expect(link.getAttribute('href')).toBe('/writing/dashboard?self_practice_prompt_id=prompt-99');
  });

  it('keeps Submit disabled, disables Kho đề cards, and flushes draft on 429 limit_reached (M7)', async () => {
    let eligCalls = 0;
    const patchCalls: Array<{ path: string; body: any }> = [];
    const api = {
      get: vi.fn(async () => ({})),
      getWith: vi.fn(async (path: string) => {
        if (path === '/api/student/permissions') return { writing: true };
        if (path === '/api/writing/my-assignments') return { student: { full_name: 'A' }, assignments: [] };
        if (path === '/api/writing/my-essays') return { essays: [] };
        if (path === '/api/writing/prompt-bank') {
          return {
            enabled: true,
            prompts: [{ id: 'p-1', task_type: 'task2', title: 'Urban Parks', prompt_text: 'Prompt body' }],
          };
        }
        if (path === '/api/writing/self-practice/eligibility') {
          eligCalls += 1;
          const exhausted = eligCalls >= 2;
          return {
            enabled: true,
            eligible: true,
            limit: 3,
            used: exhausted ? 3 : 2,
            remaining: exhausted ? 0 : 1,
            active_sessions: [],
          };
        }
        return {};
      }),
      post: vi.fn(async (path: string) => {
        if (path === '/api/writing/self-practice/sessions') {
          return {
            session_id: 'sp-sess-m7',
            prompt_id: 'p-1',
            status: 'in_progress',
            draft_text: 'Initial',
            word_count: 1,
            elapsed_seconds: 5,
            paste_events: [],
            prompt: { id: 'p-1', task_type: 'task2', title: 'Urban Parks', prompt_text: 'Prompt body' },
          };
        }
        if (path === '/api/writing/self-practice/sessions/sp-sess-m7/submit') {
          const err: any = new Error('Hôm nay bạn đã viết đủ 3 bài tự luyện');
          err.status = 429;
          err.detail = { error_code: 'daily_limit_reached', limit: 3, used: 3, remaining: 0, message: err.message };
          throw err;
        }
        return {};
      }),
      patch: vi.fn(async (path: string, body: any) => {
        patchCalls.push({ path, body });
        return { session_id: 'sp-sess-m7', word_count: 3, elapsed_seconds: 6 };
      }),
    };
    Object.defineProperty(window, 'api', { configurable: true, value: api });

    render(<><WritingShell /><WritingBehavior /></>);
    await waitFor(() => expect(document.querySelector('[data-pb-write-id="p-1"]')).toBeTruthy());

    fireEvent.click(document.querySelector('[data-pb-write-id="p-1"]')!);
    await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));

    const textarea = document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;
    textarea.value = 'Unsaved edits before 429';
    fireEvent.click(document.getElementById('modal-btn-submit')!);

    await waitFor(() => {
      expect(patchCalls.some((c) => c.path.endsWith('/draft') && c.body?.draft_text === 'Unsaved edits before 429')).toBe(true);
    });
    const submitBtn = document.getElementById('modal-btn-submit') as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('[data-pb-write-id="p-1"]')!.disabled).toBe(true);
  });

  it('uses sibling buttons in Kho đề cards without nested interactive traps (M8)', async () => {
    const api = {
      get: vi.fn(async () => ({})),
      getWith: vi.fn(async (path: string) => {
        if (path === '/api/student/permissions') return { writing: true };
        if (path === '/api/writing/my-assignments') return { student: { full_name: 'A' }, assignments: [] };
        if (path === '/api/writing/my-essays') return { essays: [] };
        if (path === '/api/writing/prompt-bank') {
          return {
            enabled: true,
            prompts: [{ id: 'p-1', task_type: 'task2', title: 'Urban Parks', prompt_text: 'Prompt body' }],
          };
        }
        if (path === '/api/writing/self-practice/eligibility') {
          return { enabled: true, eligible: true, limit: 3, used: 0, remaining: 3, active_sessions: [] };
        }
        return {};
      }),
      post: vi.fn(async (path: string) => {
        if (path === '/api/writing/self-practice/sessions') {
          return {
            session_id: 'sp-sess-m8',
            prompt_id: 'p-1',
            status: 'in_progress',
            draft_text: '',
            word_count: 0,
            elapsed_seconds: 0,
            paste_events: [],
            prompt: { id: 'p-1', task_type: 'task2', title: 'Urban Parks', prompt_text: 'Prompt body' },
          };
        }
        return {};
      }),
    };
    Object.defineProperty(window, 'api', { configurable: true, value: api });

    render(<><WritingShell /><WritingBehavior /></>);
    await waitFor(() => expect(document.querySelector('[data-pb-write-id="p-1"]')).toBeTruthy());

    const readBtn = document.querySelector<HTMLButtonElement>('[data-pb-id="p-1"]')!;
    const writeBtn = document.querySelector<HTMLButtonElement>('[data-pb-write-id="p-1"]')!;
    expect(readBtn.tagName).toBe('BUTTON');
    expect(writeBtn.tagName).toBe('BUTTON');
    expect(readBtn.contains(writeBtn)).toBe(false);
    expect(writeBtn.closest('[role="button"]')).toBeNull();

    fireEvent.click(readBtn);
    await waitFor(() => expect(document.getElementById('tip-modal')!.classList.contains('hidden')).toBe(false));
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(document.getElementById('tip-modal')!.classList.contains('hidden')).toBe(true));

    fireEvent.click(writeBtn);
    await waitFor(() => expect(document.getElementById('submit-modal')!.classList.contains('hidden')).toBe(false));
    expect(document.getElementById('tip-modal')!.classList.contains('hidden')).toBe(true);
  });

  it('flushes draft synchronously on 429 before awaiting slow eligibility refresh so immediate close preserves edits (M5)', async () => {
    let eligCalls = 0;
    let resolveDelayedElig!: (v: any) => void;
    const patchCalls: Array<{ path: string; body: any }> = [];
    const api = {
      get: vi.fn(async () => ({})),
      getWith: vi.fn(async (path: string) => {
        if (path === '/api/student/permissions') return { writing: true };
        if (path === '/api/writing/my-assignments') return { student: { full_name: 'A' }, assignments: [] };
        if (path === '/api/writing/my-essays') return { essays: [] };
        if (path === '/api/writing/prompt-bank') {
          return { enabled: true, prompts: [{ id: 'p-1', task_type: 'task2', title: 'Urban Parks', prompt_text: 'Prompt body' }] };
        }
        if (path === '/api/writing/self-practice/eligibility') {
          eligCalls += 1;
          if (eligCalls === 1) {
            return { enabled: true, eligible: true, limit: 3, used: 2, remaining: 1, active_sessions: [] };
          }
          return new Promise((res) => { resolveDelayedElig = res; });
        }
        return {};
      }),
      post: vi.fn(async (path: string) => {
        if (path === '/api/writing/self-practice/sessions') {
          return {
            session_id: 'sp-sess-m5',
            prompt_id: 'p-1',
            status: 'in_progress',
            draft_text: 'Initial',
            word_count: 1,
            elapsed_seconds: 5,
            paste_events: [],
            prompt: { id: 'p-1', task_type: 'task2', title: 'Urban Parks', prompt_text: 'Prompt body' },
            quota: { limit: 3, used: 2, remaining: 1 },
          };
        }
        if (path === '/api/writing/self-practice/sessions/sp-sess-m5/submit') {
          const err: any = new Error('Limit reached');
          err.status = 429;
          err.detail = { error_code: 'daily_limit_reached', limit: 3, used: 3, remaining: 0, message: 'Limit reached' };
          throw err;
        }
        return {};
      }),
      patch: vi.fn(async (path: string, body: any) => {
        patchCalls.push({ path, body });
        return { session_id: 'sp-sess-m5', word_count: 4, elapsed_seconds: 6 };
      }),
    };
    Object.defineProperty(window, 'api', { configurable: true, value: api });

    render(<><WritingShell /><WritingBehavior /></>);
    await waitFor(() => expect(document.querySelector('[data-pb-write-id="p-1"]')).toBeTruthy());

    fireEvent.click(document.querySelector('[data-pb-write-id="p-1"]')!);
    await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));
    expect(document.getElementById('modal-notice')!.textContent).toContain('1/3 bài tự luyện');

    const textarea = document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;
    textarea.value = 'Draft preserved even on fast close';
    fireEvent.click(document.getElementById('modal-btn-submit')!);

    await waitFor(() => {
      expect(patchCalls.some((c) => c.path.endsWith('/draft') && c.body?.draft_text === 'Draft preserved even on fast close')).toBe(true);
    });
    // Close modal BEFORE slow eligibility refresh resolves.
    fireEvent.click(document.getElementById('modal-close')!);
    resolveDelayedElig?.({ enabled: true, eligible: true, limit: 3, used: 3, remaining: 0, active_sessions: [] });
  });

  it('serializes draft saves across delayed autosave + 429 flush and caps pasteEvents at 200 preserving >=50 events (M3/M5-fe)', async () => {
    const {
      recordSelfPracticePaste,
      saveSelfPracticeDraft,
    } = await import('../../app/(authed-writing)/writing/dashboard/writing-self-practice-behavior');

    const sp: any = {
      sessionId: 'sp-seq',
      promptId: 'p-1',
      startedAtMs: Date.now() - 5000,
      elapsedBase: 0,
      pasteEvents: [],
      pendingRequestId: null,
      pendingText: null,
    };
    for (let i = 0; i < 204; i += 1) {
      recordSelfPracticePaste(sp, { char_count: 10, timestamp: `2026-12-04T00:00:${i}` });
      if (i === 5 || i === 150) {
        recordSelfPracticePaste(sp, { char_count: 80, timestamp: `2026-12-04T00:01:${i}` });
      }
    }
    expect(sp.pasteEvents.length).toBe(200);
    expect(sp.pasteEvents.filter((e: any) => e.char_count >= 50).length).toBe(2);

    const textarea = document.createElement('textarea');
    textarea.id = 'modal-essay-textarea';
    textarea.value = 'Draft v1';
    document.body.appendChild(textarea);

    const sentTexts: string[] = [];
    let resolveFirstPatch: ((v: any) => void) | null = null;
    const api = {
      patch: vi.fn((_path: string, body: any) => {
        sentTexts.push(body.draft_text);
        if (sentTexts.length === 1) {
          return new Promise((res) => { resolveFirstPatch = res; });
        }
        return Promise.resolve({ session_id: 'sp-seq', word_count: 3, elapsed_seconds: 6 });
      }),
    };
    Object.defineProperty(window, 'api', { configurable: true, value: api });

    const ms: any = { selfPractice: sp, workspaceReady: true, dead: false, openGeneration: 1 };
    const hooks: any = {
      $: (id: string) => document.getElementById(id),
      hideDraftSaveError: vi.fn(),
      showDraftSaveError: vi.fn(),
    };

    const p1 = saveSelfPracticeDraft(ms, hooks);
    expect(sentTexts).toEqual(['Draft v1']);
    // While autosave #1 is still in flight, user edits and 429 flush runs saveSelfPracticeDraft #2.
    textarea.value = 'Draft v2 after 429';
    const p2 = saveSelfPracticeDraft(ms, hooks);
    // #2 does not race ahead of #1; it runs strictly after #1 and sends the latest text.
    expect(sentTexts).toEqual(['Draft v1']);
    resolveFirstPatch?.({ session_id: 'sp-seq', word_count: 2, elapsed_seconds: 5 });
    await Promise.all([p1, p2]);
    expect(sentTexts).toEqual(['Draft v1', 'Draft v2 after 429']);
    textarea.remove();
  });
});
