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
});
