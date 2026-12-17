import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = { status: 'signed-in', user: { id: 'u-s037' } };

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';
import {
  WritingBehavior,
  createModalState,
  createPageState,
  submitFromModal,
} from '@/app/(authed-writing)/writing/dashboard/writing-behavior';

const ASSIGNMENT_ID = 'asg-s037-1';
const TERMINAL_STATUSES = new Set(['submitted', 'grading', 'graded', 'reviewed', 'delivered', 'failed']);

beforeEach(() => {
  window.history.replaceState(null, '', '/writing/dashboard');
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Object.defineProperty(window, 'confirm', { configurable: true, value: () => true });
  Object.defineProperty(window, 'scrollTo', { configurable: true, value: vi.fn() });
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
  Object.defineProperty(window, 'WritingSubmitReceipt', {
    configurable: true,
    value: {
      begin: vi.fn((_acc: string, assignmentId: string, essayText: string) => ({
        assignmentId,
        essayText,
        requestId: '11111111-1111-4111-8111-111111111111',
      })),
      read: () => null,
      list: () => [],
      remove: vi.fn(),
      normalizeAck: (raw: any, assignmentId: string) => {
        if (!raw || typeof raw !== 'object') return null;
        if (typeof raw.essay_id !== 'string' || raw.assignment_id !== assignmentId) return null;
        if (!TERMINAL_STATUSES.has(raw.status)) return null;
        return { isFlagged: raw.is_flagged === true, message: raw.message || '' };
      },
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
  window.history.replaceState(null, '', '/');
});

function installApi({ promptBankEnabled, prompts }: { promptBankEnabled: boolean; prompts: any[] }) {
  const api = {
    get: vi.fn(async (path: string) => api.getWith(path)),
    getWith: vi.fn(async (path: string) => {
      if (path === '/api/student/permissions') return { writing: true };
      if (path === '/api/writing/my-assignments') return { student: { full_name: 'Lan' }, assignments: [] };
      if (path === '/api/writing/my-essays') return { essays: [] };
      if (path === '/api/writing/prompt-bank') return { enabled: promptBankEnabled, prompts };
      if (path === '/api/writing/self-practice/eligibility') {
        return { enabled: promptBankEnabled, eligible: true, limit: 3, used: 0, remaining: 3, active_sessions: [] };
      }
      return {};
    }),
    postWith: vi.fn(async () => ({
      essay_id: 'essay-s037-1',
      assignment_id: ASSIGNMENT_ID,
      status: 'submitted',
      is_flagged: false,
    })),
  };
  Object.defineProperty(window, 'api', { configurable: true, value: api });
  return api;
}

describe('K-D52-S037 /writing/dashboard empty assignments & post-submit next steps', () => {
  it('shows Chọn từ Kho đề and Ôn Grammar Wiki in empty assignments state when Kho đề is enabled, and switches tabs on click', async () => {
    installApi({
      promptBankEnabled: true,
      prompts: [{ id: 'pb-1', task_type: 'task2', title: 'Remote Work', prompt_text: 'Discuss remote work.' }],
    });

    render(<><WritingShell /><WritingBehavior /></>);

    const emptyBox = document.getElementById('assignments-empty')!;
    await waitFor(() => {
      expect(emptyBox.classList.contains('hidden')).toBe(false);
      const pbBtn = document.getElementById('assignments-empty-prompt-bank') as HTMLButtonElement;
      expect(pbBtn.hidden).toBe(false);
      expect(pbBtn.classList.contains('hidden')).toBe(false);
    });

    const wikiLink = within(emptyBox).getByRole('link', { name: 'Ôn Grammar Wiki' });
    expect(wikiLink.getAttribute('href')).toBe('/grammar');

    const pbBtn = within(emptyBox).getByRole('button', { name: 'Chọn từ Kho đề' });
    fireEvent.click(pbBtn);

    expect(document.getElementById('tab-prompt-bank')!.classList.contains('active')).toBe(true);
    expect(document.getElementById('content-prompt-bank')!.classList.contains('hidden')).toBe(false);
    expect(document.getElementById('content-assignments')!.classList.contains('hidden')).toBe(true);
  });

  it('keeps Chọn từ Kho đề hidden in empty assignments state when Kho đề is disabled, while keeping Ôn Grammar Wiki', async () => {
    installApi({ promptBankEnabled: false, prompts: [] });

    render(<><WritingShell /><WritingBehavior /></>);

    const emptyBox = document.getElementById('assignments-empty')!;
    await waitFor(() => {
      expect(emptyBox.classList.contains('hidden')).toBe(false);
    });
    // Wait a tick for async loadPromptBank to settle.
    await act(async () => { await Promise.resolve(); });

    const pbBtn = document.getElementById('assignments-empty-prompt-bank') as HTMLButtonElement;
    expect(pbBtn.hidden).toBe(true);
    expect(pbBtn.classList.contains('hidden')).toBe(true);

    const wikiLink = within(emptyBox).getByRole('link', { name: 'Ôn Grammar Wiki' });
    expect(wikiLink.getAttribute('href')).toBe('/grammar');
  });

  it('renders Grammar Wiki and Kho đề next-step actions inside #writing-submit-notice after assignment submit success', async () => {
    installApi({
      promptBankEnabled: true,
      prompts: [{ id: 'pb-1', task_type: 'task2', title: 'Urban Parks', prompt_text: 'Topic' }],
    });

    render(<><WritingShell /><WritingBehavior /></>);

    await waitFor(() => {
      expect((document.getElementById('tab-prompt-bank') as HTMLButtonElement).hidden).toBe(false);
    });

    const textarea = document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;
    textarea.value = 'This essay discusses why urban parks matter for community health and wellbeing in modern cities. '.repeat(3);

    const ms = createModalState(createPageState());
    ms.accountId = 'u-s037';
    ms.assignmentId = ASSIGNMENT_ID;
    ms.workspaceReady = true;

    await act(async () => {
      await submitFromModal(ms, false);
    });

    const notice = document.getElementById('writing-submit-notice')!;
    expect(notice.classList.contains('hidden')).toBe(false);
    expect(notice.classList.contains('is-success')).toBe(true);
    expect(notice.textContent).toContain('Đã gửi bài thành công!');

    const wikiLink = within(notice).getByRole('link', { name: 'Ôn Grammar Wiki' });
    expect(wikiLink.getAttribute('href')).toBe('/grammar');

    const pbBtn = within(notice).getByRole('button', { name: 'Chọn từ Kho đề' });
    expect((pbBtn as HTMLButtonElement).hidden).toBe(false);
    fireEvent.click(pbBtn);

    expect(document.getElementById('tab-prompt-bank')!.classList.contains('active')).toBe(true);
    expect(document.getElementById('content-prompt-bank')!.classList.contains('hidden')).toBe(false);
  });

  it('omits Kho đề action in #writing-submit-notice when prompt bank is disabled and omits next-step actions on flagged warning', async () => {
    const api = installApi({ promptBankEnabled: false, prompts: [] });

    render(<><WritingShell /><WritingBehavior /></>);
    await waitFor(() => expect(api.getWith.mock.calls.some(([p]) => p === '/api/writing/prompt-bank')).toBe(true));

    const textarea = document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;
    textarea.value = 'Sample essay text for submission testing with enough words. '.repeat(3);

    const ms = createModalState(createPageState());
    ms.accountId = 'u-s037';
    ms.assignmentId = ASSIGNMENT_ID;
    ms.workspaceReady = true;

    await act(async () => {
      await submitFromModal(ms, false);
    });

    const notice = document.getElementById('writing-submit-notice')!;
    expect(within(notice).getByRole('link', { name: 'Ôn Grammar Wiki' }).getAttribute('href')).toBe('/grammar');
    const pbBtn = notice.querySelector('[data-notice-action="prompt-bank"]') as HTMLButtonElement;
    expect(pbBtn).toBeTruthy();
    expect(pbBtn.hidden).toBe(true);
    expect(pbBtn.classList.contains('hidden')).toBe(true);

    // Warning (flagged) notice must not render next-step action links/buttons.
    api.postWith.mockResolvedValueOnce({
      essay_id: 'essay-s037-flagged',
      assignment_id: ASSIGNMENT_ID,
      status: 'submitted',
      is_flagged: true,
      message: 'Bài bị đánh dấu kiểm tra nội dung.',
    });
    ms.assignmentId = ASSIGNMENT_ID;
    ms.workspaceReady = true;
    await act(async () => {
      await submitFromModal(ms, false);
    });
    expect(notice.classList.contains('is-warning')).toBe(true);
    expect(notice.querySelector('.wd-notice-actions')).toBeNull();
  });
});
