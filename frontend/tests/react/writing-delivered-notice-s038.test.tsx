import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));

import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';
import { WritingBehavior } from '@/app/(authed-writing)/writing/dashboard/writing-behavior';

const authState = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-s038-a' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));

beforeEach(() => {
  authState.status = 'signed-in';
  authState.user = { id: 'learner-s038-a' };
  window.history.replaceState(null, '', '/writing/dashboard');
  Object.defineProperty(window, 'ResizeObserver', {
    configurable: true,
    value: class { observe() {} disconnect() {} },
  });
  Object.defineProperty(window, 'scrollTo', { configurable: true, value: vi.fn() });
  Object.defineProperty(window, 'WritingSubmitReceipt', {
    configurable: true,
    value: {
      begin: vi.fn(),
      list: vi.fn(() => []),
      read: vi.fn(() => null),
      write: vi.fn(),
      remove: vi.fn(),
      normalizeAck: vi.fn(),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

function setupApi(essaysByAccount: Record<string, unknown[] | 'fail'>) {
  const get = vi.fn(async (path: string) => {
    if (path.includes('/api/writing/my-assignments')) return { assignments: [], student: null };
    if (path.includes('/api/writing/my-essays')) {
      const value = essaysByAccount[authState.user.id];
      if (value === 'fail') throw Object.assign(new Error('Network fail'), { status: 500 });
      return { essays: value || [], student: null };
    }
    if (path.includes('/api/student/permissions')) return { writing: true };
    if (path.includes('/api/writing/prompt-bank')) return { enabled: false, prompts: [] };
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn(async () => ({})) } });
}

describe('K-D52-S038: in-app delivered essay notification on /writing/dashboard', () => {
  it('shows direct result link and filtered tab CTA immediately when 1 unviewed delivered essay exists', async () => {
    setupApi({
      'learner-s038-a': [
        {
          id: 'essay-del-1',
          status: 'delivered',
          is_flagged: false,
          has_new_feedback: true,
          overall_band_score: 7.5,
          task_type: 'task2',
          created_at: '2026-12-05T10:00:00Z',
          delivered_at: '2026-12-06T09:00:00Z',
          prompt_preview: 'Delivered essay one',
        },
        {
          id: 'essay-pending-1',
          status: 'pending',
          is_flagged: false,
          has_new_feedback: false,
          task_type: 'task1_academic',
          created_at: '2026-12-06T11:00:00Z',
          prompt_preview: 'Pending essay one',
        },
      ],
    });

    render(<><WritingShell /><WritingBehavior /></>);

    const notice = document.getElementById('writing-delivered-notice')!;
    await waitFor(() => expect(notice.classList.contains('hidden')).toBe(false));
    expect(notice.textContent).toContain('Bạn có 1 bài viết đã được chấm và trả kết quả (Band 7.5).');

    const resultLink = within(notice).getByRole('link', { name: /Xem kết quả ngay/ });
    expect(resultLink.getAttribute('href')).toBe('/writing/result?essay_id=essay-del-1');

    fireEvent.click(within(notice).getByRole('button', { name: 'Mở danh sách đã chấm' }));
    expect(document.getElementById('tab-essays')!.classList.contains('active')).toBe(true);
    expect(document.getElementById('content-essays')!.classList.contains('hidden')).toBe(false);
    expect(document.querySelector('[data-essay-id="essay-del-1"]')).toBeTruthy();
    expect(document.querySelector('[data-essay-id="essay-pending-1"]')).toBeNull();
  });

  it('shows plural notice, filtered tab button, and newest delivered result link for multiple new essays', async () => {
    setupApi({
      'learner-s038-a': [
        {
          id: 'essay-older',
          status: 'delivered',
          is_flagged: false,
          has_new_feedback: true,
          task_type: 'task2',
          created_at: '2026-12-04T08:00:00Z',
          delivered_at: '2026-12-05T08:00:00Z',
          prompt_preview: 'Older delivered',
        },
        {
          id: 'essay-newest',
          status: 'delivered',
          is_flagged: false,
          has_new_feedback: true,
          task_type: 'task2',
          created_at: '2026-12-03T08:00:00Z',
          delivered_at: '2026-12-07T08:00:00Z',
          prompt_preview: 'Newest delivered',
        },
      ],
    });

    render(<><WritingShell /><WritingBehavior /></>);

    const notice = document.getElementById('writing-delivered-notice')!;
    await waitFor(() => expect(notice.classList.contains('hidden')).toBe(false));
    expect(notice.textContent).toContain('Bạn có 2 bài viết mới được chấm và trả kết quả.');
    expect(within(notice).getByRole('link', { name: 'Mở bài mới nhất' }).getAttribute('href')).toBe('/writing/result?essay_id=essay-newest');

    fireEvent.click(within(notice).getByRole('button', { name: /Xem 2 bài đã chấm/ }));
    expect(document.getElementById('tab-essays')!.classList.contains('active')).toBe(true);
    expect(document.querySelector('.essay-filter-btn[data-filter="delivered"]')!.classList.contains('is-active')).toBe(true);
  });

  it('stays hidden when no unviewed delivered feedback exists and clears synchronously on account switch', async () => {
    setupApi({
      'learner-s038-a': [
        {
          id: 'essay-new-a',
          status: 'delivered',
          is_flagged: false,
          has_new_feedback: true,
          task_type: 'task2',
          created_at: '2026-12-06T08:00:00Z',
          prompt_preview: 'Account A delivered',
        },
      ],
      'learner-s038-b': [
        {
          id: 'essay-seen-b',
          status: 'delivered',
          is_flagged: false,
          has_new_feedback: false,
          task_type: 'task2',
          created_at: '2026-12-06T09:00:00Z',
          prompt_preview: 'Account B seen',
        },
      ],
    });

    const view = render(<><WritingShell /><WritingBehavior /></>);
    const notice = document.getElementById('writing-delivered-notice')!;
    await waitFor(() => expect(notice.classList.contains('hidden')).toBe(false));

    authState.user = { id: 'learner-s038-b' };
    act(() => {
      view.rerender(<><WritingShell /><WritingBehavior /></>);
    });
    expect(notice.classList.contains('hidden')).toBe(true);
    expect(notice.textContent).toBe('');

    await screen.findByText('Account B seen');
    expect(notice.classList.contains('hidden')).toBe(true);
  });

  it('excludes ungraded flagged essays from the notice in flagged-only and mixed responses', async () => {
    setupApi({
      'learner-s038-a': [
        {
          id: 'essay-flagged-only',
          status: 'delivered',
          is_flagged: true,
          has_new_feedback: true,
          task_type: 'task2',
          created_at: '2026-12-07T12:00:00Z',
          delivered_at: '2026-12-07T12:00:00Z',
          prompt_preview: 'Flagged only',
        },
      ],
      'learner-s038-b': [
        {
          id: 'essay-flagged-newer',
          status: 'delivered',
          is_flagged: true,
          has_new_feedback: true,
          task_type: 'task2',
          created_at: '2026-12-07T13:00:00Z',
          delivered_at: '2026-12-07T13:00:00Z',
          prompt_preview: 'Flagged newer',
        },
        {
          id: 'essay-graded-1',
          status: 'delivered',
          is_flagged: false,
          has_new_feedback: true,
          overall_band_score: 6.5,
          task_type: 'task2',
          created_at: '2026-12-06T10:00:00Z',
          delivered_at: '2026-12-06T11:00:00Z',
          prompt_preview: 'Real graded essay',
        },
      ],
    });

    const view = render(<><WritingShell /><WritingBehavior /></>);
    await screen.findByText('Flagged only');
    const notice = document.getElementById('writing-delivered-notice')!;
    expect(notice.classList.contains('hidden')).toBe(true);

    authState.user = { id: 'learner-s038-b' };
    act(() => {
      view.rerender(<><WritingShell /><WritingBehavior /></>);
    });
    await waitFor(() => expect(notice.classList.contains('hidden')).toBe(false));
    expect(notice.textContent).toContain('Bạn có 1 bài viết đã được chấm và trả kết quả (Band 6.5).');
    expect(within(notice).getByRole('link', { name: /Xem kết quả ngay/ }).getAttribute('href')).toBe('/writing/result?essay_id=essay-graded-1');
  });

  it('reveals assignments immediately once permissions + my-assignments settle while my-essays is pending, without shifting .wd-tabs-frame', async () => {
    let resolveEssays!: (value: unknown) => void;
    const get = vi.fn((path: string) => {
      if (path.includes('/api/student/permissions')) return Promise.resolve({ writing: true });
      if (path.includes('/api/writing/my-assignments')) {
        return Promise.resolve({
          assignments: [{
            id: 'assign-1',
            prompt_id: 'prompt-1',
            status: 'pending',
            writing_prompts: {
              title: 'Task 2 Climate',
              task_type: 'task2',
            },
          }],
          student: null,
        });
      }
      if (path.includes('/api/writing/my-essays')) {
        return new Promise((resolve) => { resolveEssays = resolve; });
      }
      if (path.includes('/api/writing/prompt-bank')) return Promise.resolve({ enabled: false, prompts: [] });
      return Promise.resolve({});
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn(async () => ({})) } });

    render(<><WritingShell /><WritingBehavior /></>);
    await waitFor(() => expect(typeof resolveEssays).toBe('function'));

    const content = document.getElementById('content')!;
    const notice = document.getElementById('writing-delivered-notice')!;
    const tabsFrame = document.querySelector('.wd-tabs-frame')!;

    // Permissions + my-assignments resolve while my-essays is still pending:
    // #content MUST reveal immediately so the learner can view and start assignments.
    await waitFor(() => expect(content.classList.contains('wd-permissions-pending')).toBe(false));
    const startBtn = await screen.findByRole('button', { name: /Làm bài/ });
    expect((startBtn as HTMLButtonElement).disabled).toBe(false);
    expect(notice.classList.contains('hidden')).toBe(true);
    // Out-of-flow placement: notice comes AFTER tabsFrame in DOM so it never pushes tabs.
    expect(Boolean(tabsFrame.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    // Once my-essays resolves later, the delivered notice appears cleanly and can be dismissed.
    await act(async () => {
      resolveEssays({
        essays: [{
          id: 'essay-no-cls',
          status: 'delivered',
          is_flagged: false,
          has_new_feedback: true,
          overall_band_score: 7.5,
          task_type: 'task2',
          created_at: '2026-12-06T09:00:00Z',
          delivered_at: '2026-12-06T10:00:00Z',
          prompt_preview: 'Delivered no CLS',
        }],
        student: null,
      });
    });

    await waitFor(() => expect(notice.classList.contains('hidden')).toBe(false));
    expect(notice.classList.contains('wd-delivered-notice')).toBe(true);
    expect(notice.textContent).toContain('Bạn có 1 bài viết đã được chấm và trả kết quả (Band 7.5).');

    fireEvent.click(within(notice).getByRole('button', { name: 'Đóng thông báo' }));
    expect(notice.classList.contains('hidden')).toBe(true);
  });

  it('keeps the delivered notice hidden on error and ignores stale my-essays responses after account switch', async () => {
    let resolveStaleA!: (value: unknown) => void;
    const get = vi.fn((path: string) => {
      if (path.includes('/api/writing/my-assignments')) return Promise.resolve({ assignments: [], student: null });
      if (path.includes('/api/student/permissions')) return Promise.resolve({ writing: true });
      if (path.includes('/api/writing/prompt-bank')) return Promise.resolve({ enabled: false, prompts: [] });
      if (path.includes('/api/writing/my-essays')) {
        if (authState.user.id === 'learner-s038-a') {
          return new Promise((resolve) => { resolveStaleA = resolve; });
        }
        if (authState.user.id === 'learner-s038-b') {
          return Promise.reject(Object.assign(new Error('Network fail'), { status: 500 }));
        }
      }
      return Promise.resolve({});
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn(async () => ({})) } });

    const view = render(<><WritingShell /><WritingBehavior /></>);
    await waitFor(() => expect(typeof resolveStaleA).toBe('function'));

    // Switch to account B whose /my-essays fails, then resolve stale account A response late.
    authState.user = { id: 'learner-s038-b' };
    act(() => {
      view.rerender(<><WritingShell /><WritingBehavior /></>);
    });
    await screen.findByText('Không tải được bài viết. Vui lòng thử lại.');

    const content = document.getElementById('content')!;
    const notice = document.getElementById('writing-delivered-notice')!;
    await waitFor(() => expect(content.classList.contains('wd-permissions-pending')).toBe(false));
    expect(notice.classList.contains('hidden')).toBe(true);

    await act(async () => {
      resolveStaleA({
        essays: [{
          id: 'essay-stale-a',
          status: 'delivered',
          is_flagged: false,
          has_new_feedback: true,
          overall_band_score: 8.0,
          task_type: 'task2',
          created_at: '2026-12-06T09:00:00Z',
          delivered_at: '2026-12-06T10:00:00Z',
          prompt_preview: 'Stale essay A',
        }],
        student: null,
      });
      await Promise.resolve();
    });
    expect(notice.classList.contains('hidden')).toBe(true);
    expect(notice.textContent).toBe('');
  });

  it('persists dismissal across subsequent loadEssays reloads while surfacing new unviewed IDs and resetting on account switch', async () => {
    let loadPass = 0;
    const baseEssay = {
      id: 'essay-dismiss-1',
      status: 'delivered',
      is_flagged: false,
      has_new_feedback: true,
      overall_band_score: 7.0,
      task_type: 'task2',
      created_at: '2026-12-06T08:00:00Z',
      delivered_at: '2026-12-06T09:00:00Z',
      prompt_preview: 'Dismissed essay 1',
    };
    const newEssay = {
      id: 'essay-new-2',
      status: 'delivered',
      is_flagged: false,
      has_new_feedback: true,
      overall_band_score: 7.5,
      task_type: 'task2',
      created_at: '2026-12-07T08:00:00Z',
      delivered_at: '2026-12-07T09:00:00Z',
      prompt_preview: 'New unviewed 2',
    };
    const get = vi.fn(async (path: string) => {
      if (path.includes('/api/student/permissions')) return { writing: true };
      if (path.includes('/api/writing/my-assignments')) {
        // Passes 1 & 2 trigger data-stage error so clicking #error-retry re-runs loadEssays
        // for the same learner without resetting PageState.dismissedDeliveredIds.
        if (authState.user.id === 'learner-s038-a' && loadPass < 2) {
          throw Object.assign(new Error('Assignments temporary error'), { status: 500 });
        }
        return { assignments: [], student: null };
      }
      if (path.includes('/api/writing/my-essays')) {
        if (authState.user.id === 'learner-s038-a') {
          loadPass += 1;
          return { essays: loadPass >= 3 ? [baseEssay, newEssay] : [baseEssay], student: null };
        }
        return {
          essays: [{ ...baseEssay, overall_band_score: 8.0, prompt_preview: 'Account B same id check' }],
          student: null,
        };
      }
      if (path.includes('/api/writing/prompt-bank')) return { enabled: false, prompts: [] };
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn(async () => ({})) } });

    const view = render(<><WritingShell /><WritingBehavior /></>);
    const notice = document.getElementById('writing-delivered-notice')!;
    const retryBtn = document.getElementById('error-retry')!;

    // Pass 1: toast reveals for essay-dismiss-1; click "Đóng"
    await waitFor(() => expect(notice.classList.contains('hidden')).toBe(false));
    await waitFor(() => expect(retryBtn.classList.contains('hidden')).toBe(false));
    fireEvent.click(within(notice).getByRole('button', { name: 'Đóng thông báo' }));
    expect(notice.classList.contains('hidden')).toBe(true);

    // Pass 2: reload loadEssays with same essay-dismiss-1 still unviewed -> toast stays hidden
    fireEvent.click(retryBtn);
    await waitFor(() => expect(loadPass).toBe(2));
    await waitFor(() => expect(retryBtn.classList.contains('hidden')).toBe(false));
    expect(notice.classList.contains('hidden')).toBe(true);

    // Pass 3: reload loadEssays with newly graded essay-new-2 -> only new ID surfaces
    fireEvent.click(retryBtn);
    await waitFor(() => expect(loadPass).toBe(3));
    await waitFor(() => expect(notice.classList.contains('hidden')).toBe(false));
    expect(notice.textContent).toContain('Bạn có 1 bài viết đã được chấm và trả kết quả (Band 7.5).');
    expect(within(notice).getByRole('link', { name: /Xem kết quả ngay/ }).getAttribute('href')).toBe('/writing/result?essay_id=essay-new-2');

    // Switching account clears dismissedDeliveredIds so account B still sees essay-dismiss-1
    authState.user = { id: 'learner-s038-b' };
    act(() => {
      view.rerender(<><WritingShell /><WritingBehavior /></>);
    });
    await waitFor(() => expect(notice.classList.contains('hidden')).toBe(false));
    expect(notice.textContent).toContain('Bạn có 1 bài viết đã được chấm và trả kết quả (Band 8).');
  });
});
