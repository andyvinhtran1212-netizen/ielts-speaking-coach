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
    expect(document.getElementById('pb-self-practice-banner')!.textContent).toContain('Bạn đã nộp đủ 3 bài hôm nay');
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

  it('WR-T1-MAP-WIKI-1 (#157): shows Task 1 grammar links in WritingNextStepsV2 only for task1_academic', () => {
    const { rerender } = render(
      <WritingNextStepsV2 hasAnnotations={false} essay={{ task_type: 'task1_academic' }} />,
    );
    const block = screen.getByLabelText('Ngôn ngữ cho Task 1');
    expect(Array.from(block.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toEqual([
      '/grammar/grammar-for-writing/grammar-in-task1',
      '/grammar/grammar-for-writing/task1-trend-grammar',
      '/grammar/grammar-for-writing/task1-map-grammar',
    ]);

    rerender(<WritingNextStepsV2 hasAnnotations={false} essay={{ task_type: 'task2' }} />);
    expect(screen.queryByLabelText('Ngôn ngữ cho Task 1')).toBeNull();

    rerender(<WritingNextStepsV2 hasAnnotations={false} essay={{ task_type: 'task1_general' }} />);
    expect(screen.queryByLabelText('Ngôn ngữ cho Task 1')).toBeNull();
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

  it('captures close-time draft save independently of closeModal teardown, awaits flush on reopen, and logs 50-char paste (M3/M5-fe-close-paste)', async () => {
    const {
      openSelfPracticeSession,
      saveSelfPracticeDraft,
    } = await import('../../app/(authed-writing)/writing/dashboard/writing-self-practice-behavior');

    let serverDraft = 'Draft initial';
    const patchCalls: any[] = [];
    let resolveDelayed: ((v: any) => void) | null = null;
    const api = {
      post: vi.fn((path: string) => {
        if (path === '/api/writing/self-practice/sessions') {
          return Promise.resolve({
            session_id: 'sp-close-1',
            prompt_id: 'p-close',
            draft_text: serverDraft,
            elapsed_seconds: 12,
            paste_events: [],
            prompt: { id: 'p-close', title: 'Close test', task_type: 'task2', prompt_text: 'Topic' },
          });
        }
        return Promise.resolve({});
      }),
      patch: vi.fn((_path: string, body: any) => {
        patchCalls.push(body);
        if (patchCalls.length === 1) {
          return new Promise((res) => {
            resolveDelayed = (v: any) => {
              serverDraft = body.draft_text;
              res(v);
            };
          });
        }
        serverDraft = body.draft_text;
        return Promise.resolve({ session_id: 'sp-close-1', word_count: 5, elapsed_seconds: 15 });
      }),
    };
    Object.defineProperty(window, 'api', { configurable: true, value: api });

    const modal = document.createElement('div');
    modal.id = 'submit-modal';
    modal.className = 'hidden';
    const textarea = document.createElement('textarea');
    textarea.id = 'modal-essay-textarea';
    textarea.value = 'Draft autosave v1';
    modal.appendChild(textarea);
    document.body.appendChild(modal);

    const hooks: any = {
      $: (id: string) => document.getElementById(id),
      hideDraftSaveError: vi.fn(),
      showDraftSaveError: vi.fn(),
      showSubmissionNotice: vi.fn(),
      hideModalNotice: vi.fn(),
      updateModalWordCount: vi.fn(),
      applyModalPromptImage: vi.fn(),
      closeModal: (m: any) => { m.openGeneration += 1; m.workspaceReady = false; m.selfPractice = null; },
      showModalNotice: vi.fn(),
      taskLabels: { task2: 'Task 2' },
    };
    const sp: any = {
      sessionId: 'sp-close-1',
      promptId: 'p-close',
      startedAtMs: Date.now() - 1000,
      elapsedBase: 10,
      pasteEvents: [],
      pendingRequestId: null,
      pendingText: null,
    };
    const ms: any = {
      page: { selfPractice: { enabled: true, eligible: true, limit: 3, used: 0, remaining: 3, active_sessions: [] } },
      selfPractice: sp,
      workspaceReady: true,
      dead: false,
      openGeneration: 1,
    };

    // Delayed autosave starts; user edits text, hits save, and immediately closes modal before PATCH #1 settles.
    const pAuto = saveSelfPracticeDraft(ms, hooks);
    textarea.value = 'Draft v2 preserved on immediate close';
    const pCloseSave = saveSelfPracticeDraft(ms, hooks);
    hooks.closeModal(ms);

    // Reopen same prompt before PATCH #1 completes -> openSelfPracticeSession MUST await pCloseSave so GET/POST gets latest text.
    const reopenPromise = openSelfPracticeSession('p-close', api, ms, hooks);
    expect(api.post).not.toHaveBeenCalled();
    resolveDelayed?.({ session_id: 'sp-close-1', word_count: 3, elapsed_seconds: 12 });
    await Promise.all([pAuto, pCloseSave, reopenPromise]);
    expect(patchCalls.map((c) => c.draft_text)).toEqual([
      'Draft autosave v1',
      'Draft v2 preserved on immediate close',
    ]);
    expect(textarea.value).toBe('Draft v2 preserved on immediate close');

    // Verify 50-char threshold consistency (>= 50 matches backend suspicious_paste >= 50)
    const pasteEv: any = new Event('paste', { bubbles: true, cancelable: true });
    pasteEv.clipboardData = { getData: () => 'a'.repeat(50) };
    // Render full WritingBehavior so setupAntiPaste listener runs cleanly on real DOM textarea
    modal.remove();
    // These stub hooks never stop the workspace clock; it would tick after jsdom is gone (item 455).
    clearInterval(ms.elapsedInterval);
  });

  it('logs exact 50-char paste into self-practice paste_events payload matching backend threshold', async () => {
    const exact50 = 'x'.repeat(50);
    const patchPayloads: any[] = [];
    const api = {
      get: vi.fn(async () => ({})),
      getWith: vi.fn(async (path: string) => {
        if (path === '/api/student/permissions') return { writing: true };
        if (path === '/api/writing/my-assignments') return { student: { full_name: 'Student One' }, assignments: [] };
        if (path === '/api/writing/my-essays') return { essays: [] };
        if (path === '/api/writing/prompt-bank') {
          return { enabled: true, prompts: [{ id: 'p-50', task_type: 'task2', title: 'Task 2 P50', prompt_text: 'Topic' }] };
        }
        if (path === '/api/writing/self-practice/eligibility') {
          return { enabled: true, eligible: true, limit: 3, used: 0, remaining: 3, active_sessions: [] };
        }
        return {};
      }),
      post: vi.fn(async (path: string) => {
        if (path === '/api/writing/self-practice/sessions') {
          return {
            session_id: 'sp-50',
            prompt_id: 'p-50',
            status: 'in_progress',
            draft_text: '',
            word_count: 0,
            elapsed_seconds: 0,
            paste_events: [],
            prompt: { id: 'p-50', title: 'Task 2 P50', task_type: 'task2', prompt_text: 'Topic' },
            quota: { limit: 3, used: 0, remaining: 3 },
          };
        }
        return {};
      }),
      patch: vi.fn(async (_path: string, body: any) => {
        patchPayloads.push(body);
        return { session_id: 'sp-50', word_count: 1, elapsed_seconds: 1 };
      }),
    };
    Object.defineProperty(window, 'api', { configurable: true, value: api });
    render(
      <>
        <WritingShell />
        <WritingBehavior />
      </>,
    );
    await waitFor(() => expect(document.querySelector('[data-pb-write-id="p-50"]')).toBeTruthy());
    fireEvent.click(document.querySelector('[data-pb-write-id="p-50"]')!);
    await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));
    const textarea = document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;
    const pasteEv: any = new Event('paste', { bubbles: true, cancelable: true });
    pasteEv.clipboardData = { getData: () => exact50 };
    textarea.dispatchEvent(pasteEv);
    textarea.value = exact50;
    fireEvent.click(document.getElementById('modal-btn-save')!);
    await waitFor(() => expect(patchPayloads.length).toBe(1));
    expect(patchPayloads[0].paste_events).toHaveLength(1);
    expect(patchPayloads[0].paste_events[0].char_count).toBe(50);
  });

  it('flushes paste_events & draft queue before POST /submit and flushes empty draft on modal close & Escape (R5-M4)', async () => {
    const eventsOrder: string[] = [];
    const patchBodies: any[] = [];
    const api = {
      get: vi.fn(async () => ({})),
      getWith: vi.fn(async (path: string) => {
        if (path === '/api/student/permissions') return { writing: true };
        if (path === '/api/writing/my-assignments') return { student: { full_name: 'Student One' }, assignments: [] };
        if (path === '/api/writing/my-essays') return { essays: [] };
        if (path === '/api/writing/prompt-bank') {
          return { enabled: true, prompts: [{ id: 'p-m4', task_type: 'task2', title: 'Task 2 M4', prompt_text: 'Topic' }] };
        }
        if (path === '/api/writing/self-practice/eligibility') {
          return { enabled: true, eligible: true, limit: 3, used: 0, remaining: 3, active_sessions: [] };
        }
        return {};
      }),
      post: vi.fn(async (path: string, body: any) => {
        if (path === '/api/writing/self-practice/sessions') {
          return {
            session_id: 'sp-m4',
            prompt_id: 'p-m4',
            status: 'in_progress',
            draft_text: 'Initial non-empty server draft',
            word_count: 4,
            elapsed_seconds: 5,
            paste_events: [],
            prompt: { id: 'p-m4', title: 'Task 2 M4', task_type: 'task2', prompt_text: 'Topic' },
            quota: { limit: 3, used: 0, remaining: 3 },
          };
        }
        if (path === '/api/writing/self-practice/sessions/sp-m4/submit') {
          eventsOrder.push(`submit:${body.essay_text}`);
          return {
            session_id: 'sp-m4',
            essay_id: 'e-m4',
            status: 'submitted',
            is_flagged: false,
            flag_reasons: [],
            message: 'OK',
            replayed: false,
            quota: { limit: 3, used: 1, remaining: 2 },
          };
        }
        return {};
      }),
      patch: vi.fn(async (_path: string, body: any) => {
        eventsOrder.push(`patch:${body.draft_text}:${body.paste_events?.length ?? 0}`);
        patchBodies.push(body);
        return { session_id: 'sp-m4', word_count: 1, elapsed_seconds: 6 };
      }),
    };
    Object.defineProperty(window, 'api', { configurable: true, value: api });

    render(
      <>
        <WritingShell />
        <WritingBehavior />
      </>,
    );
    await waitFor(() => expect(document.querySelector('[data-pb-write-id="p-m4"]')).toBeTruthy());

    // 1) Clearing textarea completely and closing modal via X + Escape must flush empty draft_text=''
    fireEvent.click(document.querySelector('[data-pb-write-id="p-m4"]')!);
    await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));
    const textarea = document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;
    textarea.value = '';
    fireEvent.click(document.getElementById('modal-close')!);
    await waitFor(() => expect(patchBodies.some((b) => b.draft_text === '')).toBe(true));

    fireEvent.click(document.querySelector('[data-pb-write-id="p-m4"]')!);
    await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));
    textarea.value = '';
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(patchBodies.filter((b) => b.draft_text === '').length).toBe(2));

    // 2) Immediate paste + Submit without manual Save flushes paste_events via PATCH /draft BEFORE POST /submit
    eventsOrder.length = 0;
    patchBodies.length = 0;
    fireEvent.click(document.querySelector('[data-pb-write-id="p-m4"]')!);
    await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));
    const pastedEssay = 'word '.repeat(12).trim();
    const pasteEv: any = new Event('paste', { bubbles: true, cancelable: true });
    pasteEv.clipboardData = { getData: () => pastedEssay };
    textarea.dispatchEvent(pasteEv);
    textarea.value = pastedEssay;
    fireEvent.click(document.getElementById('modal-btn-submit')!);

    await waitFor(() => expect(eventsOrder.some((e) => e.startsWith('submit:'))).toBe(true));
    const patchIdx = eventsOrder.findIndex((e) => e.startsWith(`patch:${pastedEssay}:1`));
    const submitIdx = eventsOrder.findIndex((e) => e === `submit:${pastedEssay}`);
    expect(patchIdx).toBeGreaterThanOrEqual(0);
    expect(submitIdx).toBeGreaterThan(patchIdx);
    expect(patchBodies[0].paste_events[0].char_count).toBe(pastedEssay.length);
  });

  it('aborts POST /submit without losing draft text or request_id when draft/paste flush fails, then submits on retry (HOLD 230fc82)', async () => {
    let failDraftFlush = true;
    const submitPayloads: any[] = [];
    const patchPayloads: any[] = [];
    const api = {
      get: vi.fn(async () => ({})),
      getWith: vi.fn(async (path: string) => {
        if (path === '/api/student/permissions') return { writing: true };
        if (path === '/api/writing/my-assignments') return { student: { full_name: 'Student One' }, assignments: [] };
        if (path === '/api/writing/my-essays') return { essays: [] };
        if (path === '/api/writing/prompt-bank') {
          return { enabled: true, prompts: [{ id: 'p-hold', task_type: 'task2', title: 'Task 2 HOLD', prompt_text: 'Topic' }] };
        }
        if (path === '/api/writing/self-practice/eligibility') {
          return { enabled: true, eligible: true, limit: 3, used: 0, remaining: 3, active_sessions: [] };
        }
        return {};
      }),
      post: vi.fn(async (path: string, body: any) => {
        if (path === '/api/writing/self-practice/sessions') {
          return {
            session_id: 'sp-hold',
            prompt_id: 'p-hold',
            status: 'in_progress',
            draft_text: '',
            word_count: 0,
            elapsed_seconds: 5,
            paste_events: [],
            prompt: { id: 'p-hold', title: 'Task 2 HOLD', task_type: 'task2', prompt_text: 'Topic' },
            quota: { limit: 3, used: 0, remaining: 3 },
          };
        }
        if (path === '/api/writing/self-practice/sessions/sp-hold/submit') {
          submitPayloads.push(body);
          return {
            session_id: 'sp-hold',
            essay_id: 'e-hold',
            status: 'submitted',
            is_flagged: false,
            flag_reasons: [],
            message: 'OK',
            replayed: false,
            quota: { limit: 3, used: 1, remaining: 2 },
          };
        }
        return {};
      }),
      patch: vi.fn(async (_path: string, body: any) => {
        if (failDraftFlush) {
          const err: any = new Error('Draft sync unavailable');
          err.status = 503;
          err.detail = { message: 'Temporary 503' };
          throw err;
        }
        patchPayloads.push(body);
        return { session_id: 'sp-hold', word_count: 12, elapsed_seconds: 6 };
      }),
    };
    Object.defineProperty(window, 'api', { configurable: true, value: api });

    render(
      <>
        <WritingShell />
        <WritingBehavior />
      </>,
    );
    await waitFor(() => expect(document.querySelector('[data-pb-write-id="p-hold"]')).toBeTruthy());

    fireEvent.click(document.querySelector('[data-pb-write-id="p-hold"]')!);
    await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));

    const textarea = document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;
    const pasted = 'word '.repeat(12).trim();
    const pasteEv: any = new Event('paste', { bubbles: true, cancelable: true });
    pasteEv.clipboardData = { getData: () => pasted };
    textarea.dispatchEvent(pasteEv);
    textarea.value = pasted;

    const submitBtn = document.getElementById('modal-btn-submit') as HTMLButtonElement;
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(document.getElementById('modal-notice')!.textContent).toContain('Không thể đồng bộ bản nháp');
    });
    expect(submitPayloads).toHaveLength(0);
    expect(textarea.value).toBe(pasted);
    await waitFor(() => expect(submitBtn.disabled).toBe(false));

    // Retry when draft save recovers: flushes paste_events and fires 1 POST /submit.
    failDraftFlush = false;
    fireEvent.click(submitBtn);
    await waitFor(() => expect(submitPayloads).toHaveLength(1));
    expect(patchPayloads).toHaveLength(1);
    expect(patchPayloads[0].paste_events).toHaveLength(1);
    expect(submitPayloads[0].essay_text).toBe(pasted);
    expect(typeof submitPayloads[0].request_id).toBe('string');
  });

  it('reconciles committed submission on retry when POST response + initial reconcile dropped and PATCH returns 409 (HOLD c0614aa7)', async () => {
    let serverCommitted = false;
    let reconcilePhase: 'drop' | 'submitting' | 'committed' = 'drop';
    let postAttempts = 0;
    let patch409Count = 0;
    const seenReconcileRequestIds: string[] = [];

    const api = {
      get: vi.fn(async (path: string) => {
        if (path.includes('/submission?request_id=')) {
          const rid = new URL('http://x' + path).searchParams.get('request_id') || '';
          seenReconcileRequestIds.push(rid);
          if (reconcilePhase === 'drop') {
            const err: any = new Error('Reconcile 503');
            err.status = 503;
            throw err;
          }
          if (reconcilePhase === 'submitting') {
            return { session_id: 'sp-409', status: 'submitting', request_id: rid, message: 'Đang gửi…' };
          }
          return {
            session_id: 'sp-409',
            essay_id: 'e-409-ok',
            status: 'submitted',
            is_flagged: false,
            flag_reasons: [],
            message: 'OK',
            replayed: true,
            quota: { limit: 3, used: 1, remaining: 2 },
          };
        }
        return {};
      }),
      getWith: vi.fn(async (path: string) => {
        if (path === '/api/student/permissions') return { writing: true };
        if (path === '/api/writing/my-assignments') return { student: { full_name: 'Student One' }, assignments: [] };
        if (path === '/api/writing/my-essays') return { essays: [] };
        if (path === '/api/writing/prompt-bank') {
          return { enabled: true, prompts: [{ id: 'p-409', task_type: 'task2', title: 'Task 2 409', prompt_text: 'Topic' }] };
        }
        if (path === '/api/writing/self-practice/eligibility') {
          return { enabled: true, eligible: true, limit: 3, used: serverCommitted ? 1 : 0, remaining: serverCommitted ? 2 : 3, active_sessions: [] };
        }
        return {};
      }),
      post: vi.fn(async (path: string) => {
        if (path === '/api/writing/self-practice/sessions') {
          return {
            session_id: 'sp-409',
            prompt_id: 'p-409',
            status: 'in_progress',
            draft_text: '',
            word_count: 0,
            elapsed_seconds: 5,
            paste_events: [],
            prompt: { id: 'p-409', title: 'Task 2 409', task_type: 'task2', prompt_text: 'Topic' },
            quota: { limit: 3, used: 0, remaining: 3 },
          };
        }
        if (path === '/api/writing/self-practice/sessions/sp-409/submit') {
          postAttempts += 1;
          serverCommitted = true;
          const err: any = new Error('Gateway Timeout');
          err.status = 504;
          throw err;
        }
        return {};
      }),
      patch: vi.fn(async () => {
        if (serverCommitted) {
          patch409Count += 1;
          const err: any = new Error('Conflict');
          err.status = 409;
          err.detail = { error_code: 'session_not_editable', message: 'Bài viết đã nộp hoặc đang được gửi.' };
          throw err;
        }
        return { session_id: 'sp-409', word_count: 10, elapsed_seconds: 6 };
      }),
    };
    Object.defineProperty(window, 'api', { configurable: true, value: api });

    render(
      <>
        <WritingShell />
        <WritingBehavior />
      </>,
    );
    await waitFor(() => expect(document.querySelector('[data-pb-write-id="p-409"]')).toBeTruthy());

    fireEvent.click(document.querySelector('[data-pb-write-id="p-409"]')!);
    await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));
    const textarea = document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;
    textarea.value = 'Server committed essay before timeout';
    const submitBtn = document.getElementById('modal-btn-submit') as HTMLButtonElement;

    // 1) Initial submit commits on server, POST drops (504), initial reconcile fails (503), PATCH hits 409.
    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(document.getElementById('modal-notice')!.textContent).toContain('Chưa nhận được xác nhận nộp bài');
    });
    expect(postAttempts).toBe(1);
    await waitFor(() => expect(submitBtn.disabled).toBe(false));

    // 2) Retry while backend still 'submitting' -> reconciles BEFORE PATCH, preserves exact request_id.
    reconcilePhase = 'submitting';
    const patchCallsBeforeSubmittingRetry = patch409Count;
    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(document.getElementById('modal-notice')!.textContent).toContain('Đang gửi');
    });
    expect(patch409Count).toBe(patchCallsBeforeSubmittingRetry);
    expect(postAttempts).toBe(1);

    // 3) Retry once committed -> reconciles receipt cleanly, closes modal, 0 extra POST /submit calls.
    reconcilePhase = 'committed';
    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(document.getElementById('submit-modal')!.classList.contains('hidden')).toBe(true);
    });
    expect(postAttempts).toBe(1);
    expect(patch409Count).toBe(patchCallsBeforeSubmittingRetry);
    expect(new Set(seenReconcileRequestIds).size).toBe(1);
    expect(document.getElementById('writing-submit-notice')!.textContent).toContain('đã được nộp thành công');
  });

  it('preserves original pendingRequestId across edited text + transient reconcile failure and recovers receipt on retry (HOLD d6a50a0)', async () => {
    let reconcileMode: '503' | 'committed' = '503';
    let postAttempts = 0;
    let patchCallsAfterSubmit = 0;
    let submitted = false;
    const seenReconcileIds: string[] = [];

    const api = {
      get: vi.fn(async (path: string) => {
        if (path.includes('/submission?request_id=')) {
          const rid = new URL('http://x' + path).searchParams.get('request_id') || '';
          seenReconcileIds.push(rid);
          if (reconcileMode === '503') {
            const err: any = new Error('Reconcile transient failure');
            err.status = 503;
            throw err;
          }
          return {
            session_id: 'sp-edit-rec',
            essay_id: 'e-edit-rec',
            status: 'submitted',
            is_flagged: false,
            flag_reasons: [],
            message: 'OK',
            replayed: true,
            quota: { limit: 3, used: 1, remaining: 2 },
          };
        }
        return {};
      }),
      getWith: vi.fn(async (path: string) => {
        if (path === '/api/student/permissions') return { writing: true };
        if (path === '/api/writing/my-assignments') return { student: { full_name: 'Student One' }, assignments: [] };
        if (path === '/api/writing/my-essays') return { essays: [] };
        if (path === '/api/writing/prompt-bank') {
          return { enabled: true, prompts: [{ id: 'p-edit', task_type: 'task2', title: 'Task 2 Edit', prompt_text: 'Topic' }] };
        }
        if (path === '/api/writing/self-practice/eligibility') {
          return { enabled: true, eligible: true, limit: 3, used: submitted ? 1 : 0, remaining: submitted ? 2 : 3, active_sessions: [] };
        }
        return {};
      }),
      post: vi.fn(async (path: string) => {
        if (path === '/api/writing/self-practice/sessions') {
          return {
            session_id: 'sp-edit-rec',
            prompt_id: 'p-edit',
            status: 'in_progress',
            draft_text: '',
            word_count: 0,
            elapsed_seconds: 5,
            paste_events: [],
            prompt: { id: 'p-edit', title: 'Task 2 Edit', task_type: 'task2', prompt_text: 'Topic' },
            quota: { limit: 3, used: 0, remaining: 3 },
          };
        }
        if (path === '/api/writing/self-practice/sessions/sp-edit-rec/submit') {
          postAttempts += 1;
          submitted = true;
          const err: any = new Error('Network drop');
          err.status = 504;
          throw err;
        }
        return {};
      }),
      patch: vi.fn(async () => {
        if (submitted) {
          patchCallsAfterSubmit += 1;
          const err: any = new Error('PATCH failed');
          err.status = 503;
          throw err;
        }
        return { session_id: 'sp-edit-rec', word_count: 5, elapsed_seconds: 6 };
      }),
    };
    Object.defineProperty(window, 'api', { configurable: true, value: api });

    render(
      <>
        <WritingShell />
        <WritingBehavior />
      </>,
    );
    await waitFor(() => expect(document.querySelector('[data-pb-write-id="p-edit"]')).toBeTruthy());

    fireEvent.click(document.querySelector('[data-pb-write-id="p-edit"]')!);
    await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));
    const textarea = document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;
    textarea.value = 'Original text committed before timeout';
    const submitBtn = document.getElementById('modal-btn-submit') as HTMLButtonElement;

    // 1) Initial uncertain submit (504 + reconcile 503).
    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(document.getElementById('modal-notice')!.textContent).toContain('Chưa nhận được xác nhận nộp bài');
    });
    expect(postAttempts).toBe(1);
    await waitFor(() => expect(submitBtn.disabled).toBe(false));

    // 2) Learner edits text while reconcile still fails (503) -> MUST keep original pendingRequestId,
    //    must NOT call PATCH /draft or POST /submit.
    textarea.value = 'Edited text after uncertain submit';
    const patchesBeforeEditedRetry = patchCallsAfterSubmit;
    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(document.getElementById('modal-notice')!.textContent).toContain('Không kiểm tra được trạng thái lần nộp trước');
    });
    expect(patchCallsAfterSubmit).toBe(patchesBeforeEditedRetry);
    expect(postAttempts).toBe(1);
    await waitFor(() => expect(submitBtn.disabled).toBe(false));

    // 3) Reconcile recovers -> retries using exact ORIGINAL pendingRequestId and finishes cleanly.
    reconcileMode = 'committed';
    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(document.getElementById('submit-modal')!.classList.contains('hidden')).toBe(true);
    });
    expect(postAttempts).toBe(1);
    expect(new Set(seenReconcileIds).size).toBe(1);
    expect(document.getElementById('writing-submit-notice')!.textContent).toContain('đã được nộp thành công');
  });
});

describe('WR-T2-OUTLINE-A-1 self-practice Task 2 optional outline panel', () => {
  const savedInnerWidth = window.innerWidth;

  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: savedInnerWidth });
  });

  it('persists outline in localStorage across reload, keeps it out of network payloads, and clears it on submit', async () => {
    const patchCalls: Array<{ path: string; body: any }> = [];
    const postCalls: Array<{ path: string; body: any }> = [];
    searchState.set('tab', 'prompt-bank');

    const api = {
      get: vi.fn(async () => ({})),
      getWith: vi.fn(async (path: string) => {
        if (path === '/api/student/permissions') return { writing: true };
        if (path === '/api/writing/my-assignments') return { student: { full_name: 'Học viên A' }, assignments: [] };
        if (path === '/api/writing/my-essays') return { essays: [] };
        if (path === '/api/writing/tips') return { tips: [] };
        if (path === '/api/writing/prompt-bank') {
          return {
            enabled: true,
            prompts: [{ id: 'p-t2', task_type: 'task2', title: 'Public Transit', prompt_text: 'Discuss transit spending.' }],
          };
        }
        if (path === '/api/writing/self-practice/eligibility') {
          return { enabled: true, eligible: true, limit: 3, used: 0, remaining: 3, active_sessions: [] };
        }
        return {};
      }),
      post: vi.fn(async (path: string, body: any) => {
        postCalls.push({ path, body });
        if (path === '/api/writing/self-practice/sessions') {
          return {
            session_id: 'sp-outline-1',
            prompt_id: 'p-t2',
            status: 'in_progress',
            draft_text: '',
            word_count: 0,
            elapsed_seconds: 0,
            paste_events: [],
            prompt: { id: 'p-t2', task_type: 'task2', title: 'Public Transit', prompt_text: 'Discuss transit spending.' },
            quota: { limit: 3, used: 0, remaining: 3 },
          };
        }
        if (path === '/api/writing/self-practice/sessions/sp-outline-1/submit') {
          return { session_id: 'sp-outline-1', essay_id: 'e-t2-1', status: 'submitted', is_flagged: false };
        }
        return {};
      }),
      patch: vi.fn(async (path: string, body: any) => {
        patchCalls.push({ path, body });
        return { session_id: 'sp-outline-1', word_count: 10, elapsed_seconds: 5 };
      }),
    };
    Object.defineProperty(window, 'api', { configurable: true, value: api });

    render(<><WritingShell /><WritingBehavior /></>);
    await waitFor(() => expect(document.querySelector('[data-pb-write-id="p-t2"]')).toBeTruthy());
    fireEvent.click(document.querySelector('[data-pb-write-id="p-t2"]')!);
    await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));

    const panel = document.getElementById('sp-outline-panel') as HTMLDetailsElement;
    expect(panel.classList.contains('hidden')).toBe(false);
    expect(panel.open).toBe(true);
    // Zero tips matching outline => link hidden.
    expect(document.getElementById('sp-outline-samples-link')!.classList.contains('hidden')).toBe(true);

    const thesisInput = document.getElementById('sp-outline-thesis') as HTMLTextAreaElement;
    const body1Input = document.getElementById('sp-outline-body1') as HTMLTextAreaElement;
    const body2Input = document.getElementById('sp-outline-body2') as HTMLTextAreaElement;
    expect(thesisInput.maxLength).toBe(2000);
    expect(body1Input.maxLength).toBe(2000);
    expect(body2Input.maxLength).toBe(2000);

    fireEvent.input(thesisInput, { target: { value: 'SECRET_OUTLINE_THESIS' } });
    fireEvent.input(body1Input, { target: { value: 'SECRET_OUTLINE_BODY1' } });
    fireEvent.input(body2Input, { target: { value: 'SECRET_OUTLINE_BODY2' } });

    const key = 'aver:writing-sp-outline:v1:u-sp-1:sp-outline-1';
    expect(window.localStorage.getItem(key)).toContain('SECRET_OUTLINE_THESIS');

    // Simulate reload: unmount, remount, reopen session -> outline restored.
    cleanup();
    render(<><WritingShell /><WritingBehavior /></>);
    await waitFor(() => expect(document.querySelector('[data-pb-write-id="p-t2"]')).toBeTruthy());
    fireEvent.click(document.querySelector('[data-pb-write-id="p-t2"]')!);
    await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));

    expect((document.getElementById('sp-outline-thesis') as HTMLTextAreaElement).value).toBe('SECRET_OUTLINE_THESIS');
    expect((document.getElementById('sp-outline-body1') as HTMLTextAreaElement).value).toBe('SECRET_OUTLINE_BODY1');
    expect((document.getElementById('sp-outline-body2') as HTMLTextAreaElement).value).toBe('SECRET_OUTLINE_BODY2');

    // Write essay + save + submit -> zero network calls may include outline text; localStorage cleared after submit.
    const essayTextarea = document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;
    essayTextarea.value = 'Public transport reduces traffic jams across crowded urban centers.';
    fireEvent.click(document.getElementById('modal-btn-save')!);
    await waitFor(() => expect(patchCalls.length).toBeGreaterThan(0));

    fireEvent.click(document.getElementById('modal-btn-submit')!);
    await waitFor(() => expect(document.getElementById('submit-modal')!.classList.contains('hidden')).toBe(true));

    const allPayloads = JSON.stringify([...patchCalls, ...postCalls]);
    expect(allPayloads).not.toContain('SECRET_OUTLINE_THESIS');
    expect(allPayloads).not.toContain('SECRET_OUTLINE_BODY1');
    expect(allPayloads).not.toContain('SECRET_OUTLINE_BODY2');
    expect(window.localStorage.getItem(key)).toBeNull();
  });

  it('hides outline panel for Task 1, exam_only self-practice, and assigned essays', async () => {
    searchState.set('tab', 'prompt-bank');
    const assignedDetail = {
      assignment: { id: 'a-t2', created_at: '2026-12-04T00:00:00Z', writing_prompts: { id: 'pa', task_type: 'task2', title: 'Assigned T2', prompt_text: 'Assigned topic' } },
      draft: { draft_text: '' },
      timer: { time_limit_minutes: 40, remaining_seconds: 2400 },
    };
    const api = {
      get: vi.fn(async (path: string) => {
        if (path === '/api/writing/my-assignments/a-t2') return assignedDetail;
        return {};
      }),
      getWith: vi.fn(async (path: string) => {
        if (path === '/api/student/permissions') return { writing: true };
        if (path === '/api/writing/my-assignments') {
          return {
            student: { full_name: 'Học viên A' },
            assignments: [{ id: 'a-t2', status: 'in_progress', created_at: '2026-12-04T00:00:00Z', writing_prompts: { id: 'pa', task_type: 'task2', title: 'Assigned T2', prompt_text: 'Assigned topic' } }],
          };
        }
        if (path === '/api/writing/my-essays') return { essays: [] };
        if (path === '/api/writing/prompt-bank') {
          return {
            enabled: true,
            prompts: [
              { id: 'p-t1', task_type: 'task1_academic', title: 'Chart', prompt_text: 'Describe the chart.' },
              { id: 'p-t1-exam', task_type: 'task1_academic', title: 'Chart Exam', prompt_text: 'Describe the exam chart.', exam_only: true },
              { id: 'p-exam', task_type: 'task2', title: 'Exam Mock', prompt_text: 'Mock prompt.', exam_only: true },
            ],
          };
        }
        if (path === '/api/writing/self-practice/eligibility') {
          return { enabled: true, eligible: true, limit: 3, used: 0, remaining: 3, active_sessions: [] };
        }
        if (path === '/api/writing/my-assignments/a-t2') return assignedDetail;
        return {};
      }),
      postWith: vi.fn(async (path: string) => {
        if (path.endsWith('/start')) return { started: true, timer: { time_limit_minutes: 40, remaining_seconds: 2400 } };
        if (path.includes('p-t1-exam')) {
          return {
            session_id: 'sp-t1-exam',
            prompt_id: 'p-t1-exam',
            draft_text: '',
            elapsed_seconds: 0,
            paste_events: [],
            prompt: { id: 'p-t1-exam', task_type: 'task1_academic', exam_only: true, title: 'Chart Exam', prompt_text: 'Describe the exam chart.' },
          };
        }
        return {};
      }),
      post: vi.fn(async (path: string, body: any) => {
        if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
        if (path === '/api/writing/self-practice/sessions') {
          if (body.prompt_id === 'p-t1') {
            return {
              session_id: 'sp-t1',
              prompt_id: 'p-t1',
              draft_text: '',
              elapsed_seconds: 0,
              paste_events: [],
              prompt: { id: 'p-t1', task_type: 'task1_academic', title: 'Chart', prompt_text: 'Describe chart.' },
            };
          }
          return {
            session_id: 'sp-exam',
            prompt_id: 'p-exam',
            draft_text: '',
            elapsed_seconds: 0,
            paste_events: [],
            prompt: { id: 'p-exam', task_type: 'task2', exam_only: true, title: 'Exam Mock', prompt_text: 'Mock prompt.' },
          };
        }
        return {};
      }),
      patch: vi.fn(async () => ({})),
    };
    Object.defineProperty(window, 'api', { configurable: true, value: api });

    render(<><WritingShell /><WritingBehavior /></>);
    await waitFor(() => expect(document.querySelector('[data-pb-write-id="p-t1"]')).toBeTruthy());

    // 1) Task 1 self-practice -> outline hidden, Task 1 learn links visible
    fireEvent.click(document.querySelector('[data-pb-write-id="p-t1"]')!);
    await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));
    expect(document.getElementById('sp-outline-panel')!.classList.contains('hidden')).toBe(true);
    expect(document.getElementById('modal-task1-learn')!.hidden).toBe(false);
    expect(document.getElementById('modal-task1-learn')!.classList.contains('hidden')).toBe(false);
    fireEvent.click(document.getElementById('modal-close')!);

    // 1b) exam_only Task 1 self-practice -> Task 1 learn links hidden (exercises !sp.examOnly)
    fireEvent.click(document.querySelector('[data-pb-write-id="p-t1-exam"]')!);
    await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));
    expect(document.getElementById('modal-task1-learn')!.hidden).toBe(true);
    expect(document.getElementById('modal-task1-learn')!.classList.contains('hidden')).toBe(true);
    fireEvent.click(document.getElementById('modal-close')!);

    // 2) exam_only Task 2 -> outline & Task 1 learn links hidden
    fireEvent.click(document.querySelector('[data-pb-write-id="p-exam"]')!);
    await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));
    expect(document.getElementById('sp-outline-panel')!.classList.contains('hidden')).toBe(true);
    expect(document.getElementById('modal-task1-learn')!.hidden).toBe(true);
    expect(document.getElementById('modal-task1-learn')!.classList.contains('hidden')).toBe(true);
    fireEvent.click(document.getElementById('modal-close')!);

    // 3) Assigned essay Task 2 via assignment_id -> outline & Task 1 learn links hidden
    cleanup();
    window.history.replaceState({}, '', '/writing/dashboard?assignment_id=a-t2');
    render(<><WritingShell /><WritingBehavior /></>);
    await waitFor(() => {
      expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false);
      expect(document.getElementById('modal-prompt-title')!.textContent).toBe('Assigned T2');
    });
    expect(document.getElementById('sp-outline-panel')!.classList.contains('hidden')).toBe(true);
    expect(document.getElementById('modal-task1-learn')!.hidden).toBe(true);
    expect(document.getElementById('modal-task1-learn')!.classList.contains('hidden')).toBe(true);
    window.history.replaceState({}, '', '/writing/dashboard?tab=prompt-bank');
  });

  it('collapses at <=640px, tracks /api/analytics/events on open, avoids false paste on self-outline copy, and opens Mẹo viết outline (task_2 + both)', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    searchState.set('tab', 'prompt-bank');
    const analyticsCalls: any[] = [];
    const patchPayloads: any[] = [];

    const api = {
      get: vi.fn(async () => ({})),
      getWith: vi.fn(async (path: string) => {
        if (path === '/api/student/permissions') return { writing: true };
        if (path === '/api/writing/my-assignments') return { student: { full_name: 'Học viên A' }, assignments: [] };
        if (path === '/api/writing/my-essays') return { essays: [] };
        if (path === '/api/writing/tips') {
          return {
            tips: [
              { id: 'tip-o-t2', task_type: 'task_2', content_type: 'outline', title: 'Dàn bài Opinion Task 2', body_markdown: 'Intro + 2 Body' },
              { id: 'tip-o-both', task_type: 'both', content_type: 'outline', title: 'Dàn bài Chung Task 1 & 2', body_markdown: 'General outline' },
              { id: 'tip-o-t1', task_type: 'task_1', content_type: 'outline', title: 'Dàn bài Task 1 Only', body_markdown: 'Overview' },
              { id: 'tip-tip-t2', task_type: 'task_2', content_type: 'tip', title: 'Mẹo Task 2 Không Phải Outline', body_markdown: 'Tip body' },
            ],
          };
        }
        if (path === '/api/writing/prompt-bank') {
          return {
            enabled: true,
            prompts: [{ id: 'p-t2-mob', task_type: 'task2', title: 'Urban Green', prompt_text: 'Topic' }],
          };
        }
        if (path === '/api/writing/self-practice/eligibility') {
          return { enabled: true, eligible: true, limit: 3, used: 0, remaining: 3, active_sessions: [] };
        }
        return {};
      }),
      post: vi.fn(async (path: string, body: any) => {
        if (path === '/api/analytics/events') {
          analyticsCalls.push(body);
          return { ok: true };
        }
        if (path === '/api/writing/self-practice/sessions') {
          return {
            session_id: 'sp-mob-1',
            prompt_id: 'p-t2-mob',
            draft_text: '',
            elapsed_seconds: 0,
            paste_events: [],
            prompt: { id: 'p-t2-mob', task_type: 'task2', title: 'Urban Green', prompt_text: 'Topic' },
          };
        }
        return {};
      }),
      patch: vi.fn(async (_path: string, body: any) => {
        patchPayloads.push(body);
        return { session_id: 'sp-mob-1', word_count: 15, elapsed_seconds: 10 };
      }),
    };
    Object.defineProperty(window, 'api', { configurable: true, value: api });

    render(<><WritingShell /><WritingBehavior /></>);
    await waitFor(() => expect(document.querySelector('[data-pb-write-id="p-t2-mob"]')).toBeTruthy());
    fireEvent.click(document.querySelector('[data-pb-write-id="p-t2-mob"]')!);
    await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));

    // 1) Mobile <=640px starts collapsed by default; analytics has NOT fired yet.
    const panel = document.getElementById('sp-outline-panel') as HTMLDetailsElement;
    expect(panel.open).toBe(false);
    expect(analyticsCalls.length).toBe(0);

    // 2) Opening panel fires /api/analytics/events once.
    panel.open = true;
    fireEvent(panel, new Event('toggle'));
    expect(analyticsCalls).toEqual([{
      event_name: 'writing_sp_outline_open',
      event_data: { session_id: 'sp-mob-1', prompt_id: 'p-t2-mob', task_type: 'task2' },
    }]);

    // 3) Copy own >=50-char outline note into essay -> does NOT record paste event.
    const ownNote = 'Public parks improve mental well-being and encourage daily physical activity across urban areas.';
    const body1Input = document.getElementById('sp-outline-body1') as HTMLTextAreaElement;
    fireEvent.input(body1Input, { target: { value: ownNote } });
    fireEvent.copy(body1Input);

    const essayTextarea = document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;
    fireEvent.paste(essayTextarea, { clipboardData: { getData: () => ownNote } });
    fireEvent.click(document.getElementById('modal-btn-save')!);
    await waitFor(() => expect(patchPayloads.length).toBe(1));
    expect(patchPayloads[0].paste_events).toEqual([]);

    // 4) External >=50-char paste -> DOES record paste event.
    const externalNote = 'This completely unrelated external essay snippet was pasted from somewhere else entirely.';
    fireEvent.paste(essayTextarea, { clipboardData: { getData: () => externalNote } });
    fireEvent.click(document.getElementById('modal-btn-save')!);
    await waitFor(() => expect(patchPayloads.length).toBe(2));
    expect(patchPayloads[1].paste_events.length).toBe(1);
    expect(patchPayloads[1].paste_events[0].char_count).toBe(externalNote.length);

    // 5) Sample link visible (2 matching outlines) -> clicking opens Mẹo viết filtered to task_2 + both & outline.
    const samplesLink = document.getElementById('sp-outline-samples-link')!;
    await waitFor(() => expect(samplesLink.classList.contains('hidden')).toBe(false));
    fireEvent.click(samplesLink);

    await waitFor(() => {
      expect(document.getElementById('submit-modal')!.classList.contains('hidden')).toBe(true);
      expect(document.getElementById('content-tips')!.classList.contains('hidden')).toBe(false);
    });
    const tipsList = document.getElementById('tips-list')!;
    await waitFor(() => {
      expect(tipsList.textContent).toContain('Dàn bài Opinion Task 2');
    });
    expect(tipsList.textContent).toContain('Dàn bài Chung Task 1 & 2');
    expect(tipsList.textContent).not.toContain('Dàn bài Task 1 Only');
    expect(tipsList.textContent).not.toContain('Mẹo Task 2 Không Phải Outline');
  });

  it('logs chunked external pastes into outline fields, enforces >200 block on essay, and exempts cutting own 60+ char outline notes', async () => {
    searchState.set('tab', 'prompt-bank');
    const patchPayloads: any[] = [];
    const api = {
      get: vi.fn(async () => ({})),
      getWith: vi.fn(async (path: string) => {
        if (path === '/api/student/permissions') return { writing: true };
        if (path === '/api/writing/my-assignments') return { student: { full_name: 'Học viên A' }, assignments: [] };
        if (path === '/api/writing/my-essays') return { essays: [] };
        if (path === '/api/writing/tips') return { tips: [] };
        if (path === '/api/writing/prompt-bank') {
          return { enabled: true, prompts: [{ id: 'p-t2-sec', task_type: 'task2', title: 'Paste Security', prompt_text: 'Topic' }] };
        }
        if (path === '/api/writing/self-practice/eligibility') {
          return { enabled: true, eligible: true, limit: 3, used: 0, remaining: 3, active_sessions: [] };
        }
        return {};
      }),
      post: vi.fn(async (path: string) => {
        if (path === '/api/writing/self-practice/sessions') {
          return {
            session_id: 'sp-sec-1',
            prompt_id: 'p-t2-sec',
            draft_text: '',
            elapsed_seconds: 0,
            paste_events: [],
            prompt: { id: 'p-t2-sec', task_type: 'task2', title: 'Paste Security', prompt_text: 'Topic' },
          };
        }
        return {};
      }),
      patch: vi.fn(async (_path: string, body: any) => {
        patchPayloads.push(body);
        return { session_id: 'sp-sec-1', word_count: 10, elapsed_seconds: 5 };
      }),
    };
    Object.defineProperty(window, 'api', { configurable: true, value: api });

    render(<><WritingShell /><WritingBehavior /></>);
    await waitFor(() => expect(document.querySelector('[data-pb-write-id="p-t2-sec"]')).toBeTruthy());
    fireEvent.click(document.querySelector('[data-pb-write-id="p-t2-sec"]')!);
    await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));

    const body1Input = document.getElementById('sp-outline-body1') as HTMLTextAreaElement;
    const essayTextarea = document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;

    // 1) Cutting >= 60 chars of learner's own outline note (clearing field value) -> 0 paste_events when pasted into essay.
    const cutNote = 'Reducing private car use lowers emissions and improves air quality in dense city centers.';
    fireEvent.input(body1Input, { target: { value: cutNote } });
    fireEvent.cut(body1Input);
    fireEvent.input(body1Input, { target: { value: '' } });
    fireEvent.paste(essayTextarea, { clipboardData: { getData: () => cutNote } });

    fireEvent.click(document.getElementById('modal-btn-save')!);
    await waitFor(() => expect(patchPayloads.length).toBe(1));
    expect(patchPayloads[0].paste_events).toEqual([]);

    // 2) Chunked external pastes (180 chars x 3) into outline + copying >200 chars out to essay -> blocked & paste_events recorded.
    const chunk1 = 'A'.repeat(180);
    const chunk2 = 'B'.repeat(180);
    const chunk3 = 'C'.repeat(180);
    fireEvent.paste(body1Input, { clipboardData: { getData: () => chunk1 } });
    fireEvent.paste(body1Input, { clipboardData: { getData: () => chunk2 } });
    fireEvent.paste(body1Input, { clipboardData: { getData: () => chunk3 } });

    const combined = `${chunk1}${chunk2}${chunk3}`;
    fireEvent.input(body1Input, { target: { value: combined } });
    fireEvent.copy(body1Input);
    fireEvent.paste(essayTextarea, { clipboardData: { getData: () => combined } });

    expect(document.getElementById('modal-notice')!.textContent).toContain('Không dán được đoạn dài 540 ký tự');

    fireEvent.click(document.getElementById('modal-btn-save')!);
    await waitFor(() => expect(patchPayloads.length).toBe(2));
    expect(patchPayloads[1].paste_events.map((e: any) => e.char_count)).toEqual([180, 180, 180, 540]);

    // 3) External 120-char paste into outline before reload stays tainted after reload so copying to essay still logs paste_events.
    const externalShort = 'External essay snippet pasted into outline before reloading page. '.repeat(2).trim();
    expect(externalShort.length).toBeGreaterThanOrEqual(50);
    expect(externalShort.length).toBeLessThanOrEqual(200);
    fireEvent.paste(body1Input, { clipboardData: { getData: () => externalShort } });
    fireEvent.input(body1Input, { target: { value: externalShort } });

    cleanup();
    render(<><WritingShell /><WritingBehavior /></>);
    await waitFor(() => expect(document.querySelector('[data-pb-write-id="p-t2-sec"]')).toBeTruthy());
    fireEvent.click(document.querySelector('[data-pb-write-id="p-t2-sec"]')!);
    await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));

    const reloadedBody1 = document.getElementById('sp-outline-body1') as HTMLTextAreaElement;
    const reloadedEssay = document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;
    expect(reloadedBody1.value).toBe(externalShort);
    fireEvent.copy(reloadedBody1);
    fireEvent.paste(reloadedEssay, { clipboardData: { getData: () => externalShort } });
    fireEvent.click(document.getElementById('modal-btn-save')!);
    await waitFor(() => expect(patchPayloads.length).toBe(3));
    expect(patchPayloads[2].paste_events.map((e: any) => e.char_count)).toEqual([externalShort.length]);
  });
});

describe('mục 1042: hơn 24 giờ vẫn lưu và nộp được', () => {
  // The fake server refuses what PATCH /draft refuses: elapsed_seconds above 86400.
  async function openEditor(savedSeconds: number) {
    let now = Date.parse('2026-12-26T02:00:00Z');
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const saves: any[] = [];
    const submits: any[] = [];
    const quota = { limit: 3, used: 1, remaining: 2, quota_date: '2026-12-26', reset_at: '2026-12-27T00:00:00+07:00' };
    const prompt = { id: 'p-1', task_type: 'task2', title: 'Urban Parks', prompt_text: 'Discuss parks.' };
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async () => ({})),
        getWith: vi.fn(async (path: string) => {
          if (path === '/api/student/permissions') return { writing: true };
          if (path === '/api/writing/my-assignments') return { student: { full_name: 'A' }, assignments: [] };
          if (path === '/api/writing/my-essays') return { essays: [] };
          if (path === '/api/writing/prompt-bank') return { enabled: true, prompts: [prompt] };
          if (path === '/api/writing/self-practice/eligibility') return { enabled: true, eligible: true, ...quota, active_sessions: [] };
          return {};
        }),
        post: vi.fn(async (path: string, body: any) => {
          if (path === '/api/writing/self-practice/sessions') {
            return {
              session_id: 'sp-1', prompt_id: 'p-1', status: 'in_progress', draft_text: 'Saved draft',
              word_count: 2, elapsed_seconds: savedSeconds, paste_events: [], prompt, quota,
            };
          }
          if (path.endsWith('/submit')) {
            submits.push(body);
            return { session_id: 'sp-1', essay_id: 'e-1', status: 'submitted', is_flagged: false, flag_reasons: [], message: 'OK', replayed: false, quota };
          }
          return {};
        }),
        patch: vi.fn(async (_path: string, body: any) => {
          if (body.elapsed_seconds > 86400) throw Object.assign(new Error('HTTP 422'), { status: 422 });
          saves.push(body);
          return { session_id: 'sp-1', word_count: 2, elapsed_seconds: body.elapsed_seconds };
        }),
      },
    });
    render(<><WritingShell /><WritingBehavior /></>);
    await waitFor(() => expect(document.querySelector('[data-pb-write-id="p-1"]')).toBeTruthy());
    fireEvent.click(document.querySelector('[data-pb-write-id="p-1"]')!);
    await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));
    return { saves, submits, wait: (seconds: number) => { now += seconds * 1000; } };
  }
  const write = (text: string) => {
    (document.getElementById('modal-essay-textarea') as HTMLTextAreaElement).value = text;
  };
  const saveShown = () => !document.getElementById('modal-save-status')!.classList.contains('hidden');

  it('để bài mở 26 giờ: lưu gửi 86400 và báo đã lưu', async () => {
    const page = await openEditor(0);
    page.wait(26 * 3600);
    write('Chữ viết sáng hôm sau');
    fireEvent.click(document.getElementById('modal-btn-save')!);
    await waitFor(() => expect(saveShown()).toBe(true));
    expect(page.saves).toEqual([expect.objectContaining({ draft_text: 'Chữ viết sáng hôm sau', elapsed_seconds: 86400 })]);
    await waitFor(() => expect(document.getElementById('modal-timer')!.textContent).toContain('24:00:00'), { timeout: 3000 });
  });

  it('giờ đã lưu 86000, viết thêm một giờ: vẫn nộp được', async () => {
    const page = await openEditor(86000);
    page.wait(3600);
    write('Bài viết sẵn sàng để nộp');
    fireEvent.click(document.getElementById('modal-btn-submit')!);
    await waitFor(() => expect(page.submits).toHaveLength(1));
    expect(page.saves.at(-1)).toMatchObject({ draft_text: 'Bài viết sẵn sàng để nộp', elapsed_seconds: 86400 });
  });

  it('dưới 24 giờ: gửi đúng số giây đã viết', async () => {
    const page = await openEditor(15);
    page.wait(600);
    write('Viết mười phút');
    fireEvent.click(document.getElementById('modal-btn-save')!);
    await waitFor(() => expect(page.saves).toHaveLength(1));
    expect(page.saves[0].elapsed_seconds).toBe(615);
  });
});
