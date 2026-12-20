import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));

import { HomeBehavior } from '@/app/(authed-home)/home/home-behavior';
import { HomeShell } from '@/app/(authed-home)/home/page-shell';
import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';
import { WritingBehavior } from '@/app/(authed-writing)/writing/dashboard/writing-behavior';
import { SkillHubSwitch } from '@/components/learner/skill-hub/skill-hub-switch';

const authState = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-p4' } }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => authState,
}));

const profileState = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock('@/lib/auth/auth-me-single-flight.mjs', () => ({
  getAuthMeProfile: (id: string | null) => (id && profileState.current?.id === id ? profileState.current : null),
  subscribeAuthMeProfile: () => () => {},
  sharedAuthMe: vi.fn(async () => ({ ok: false, status: 500, payload: null, requestId: 'req-1' })),
}));

let navigatedTo = '';
const originalLocation = window.location;

beforeEach(() => {
  navigatedTo = '';
  authState.status = 'signed-in';
  authState.user = { id: 'learner-p4' };
  profileState.current = null;
  window.history.replaceState(null, '', '/writing/dashboard');
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      get href() { return originalLocation.href; },
      set href(value: string) { navigatedTo = value; },
      get search() { return originalLocation.search; },
      get pathname() { return originalLocation.pathname; },
      assign: vi.fn((value: string) => { navigatedTo = value; }),
      replace: vi.fn(),
    },
  });
  Object.defineProperty(window, 'ResizeObserver', {
    configurable: true,
    value: class { observe() {} disconnect() {} },
  });
  Object.defineProperty(window, 'scrollTo', {
    configurable: true,
    value: vi.fn(),
  });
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
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  window.history.replaceState(null, '', '/');
});

function setupWritingApi(essays: unknown[]) {
  const get = vi.fn(async (path: string) => {
    if (path.includes('/api/writing/my-assignments')) return { assignments: [], student: null };
    if (path.includes('/api/writing/my-essays')) return { essays, student: null };
    if (path.includes('/api/student/permissions')) return { writing: true };
    if (path.includes('/api/writing/prompt-bank')) return { enabled: false, prompts: [] };
    return {};
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get, post: vi.fn(async () => ({})) },
  });
}

it('shows new feedback badge count on the Bài đã nộp tab, routes Chờ chấm cards to the pending filter list, and routes Đang duyệt / Bị đánh dấu / Đã chấm to /writing/result', async () => {
  setupWritingApi([
    { id: 'essay-delivered', status: 'delivered', is_flagged: false, has_new_feedback: true, task_type: 'task2', created_at: '2026-12-01T10:00:00Z', prompt_preview: 'Delivered essay', overall_band_score: 7.0 },
    { id: 'essay-pending', status: 'pending', is_flagged: false, has_new_feedback: false, task_type: 'task2', created_at: '2026-12-02T09:00:00Z', prompt_preview: 'Pending essay' },
    { id: 'essay-submitted', status: 'submitted', is_flagged: false, has_new_feedback: false, task_type: 'task2', created_at: '2026-12-02T09:30:00Z', prompt_preview: 'Submitted essay' },
    { id: 'essay-grading', status: 'grading', is_flagged: false, has_new_feedback: false, task_type: 'task2', created_at: '2026-12-02T10:00:00Z', prompt_preview: 'Grading essay' },
    { id: 'essay-graded', status: 'graded', is_flagged: false, has_new_feedback: false, task_type: 'task1_academic', created_at: '2026-12-03T09:00:00Z', prompt_preview: 'Graded essay' },
    { id: 'essay-reviewed', status: 'reviewed', is_flagged: false, has_new_feedback: false, task_type: 'task1_academic', created_at: '2026-12-03T10:00:00Z', prompt_preview: 'Reviewed essay' },
    { id: 'essay-flagged', status: 'submitted', is_flagged: true, has_new_feedback: false, task_type: 'task2', created_at: '2026-12-04T10:00:00Z', prompt_preview: 'Flagged essay' },
    { id: 'essay-failed', status: 'failed', is_flagged: false, has_new_feedback: false, task_type: 'task2', created_at: '2026-12-05T10:00:00Z', prompt_preview: 'Failed essay' },
  ]);

  const { container } = render(
    <>
      <WritingShell />
      <WritingBehavior />
    </>,
  );

  const badge = container.querySelector('#essays-new-badge') as HTMLElement;
  await waitFor(() => expect(badge.textContent).toBe('1 mới'));
  expect(badge.classList.contains('hidden')).toBe(false);

  expect(screen.getAllByText('⏳ Chờ chấm', { selector: '.pill' })).toHaveLength(3);
  expect(screen.getAllByText('⏳ Đang duyệt', { selector: '.pill' })).toHaveLength(2);
  expect(screen.getByText('⚠ Bị đánh dấu')).toBeTruthy();
  expect(screen.getByText('Mới')).toBeTruthy();

  const apiPost = (window as unknown as { api: { post: ReturnType<typeof vi.fn> } }).api.post;
  for (const id of ['essay-pending', 'essay-submitted', 'essay-grading']) {
    navigatedTo = '';
    const card = container.querySelector(`[data-essay-id="${id}"]`) as HTMLElement;
    expect(card.classList.contains('clickable')).toBe(true);
    fireEvent.click(card);
    expect(navigatedTo).toBe('/writing/dashboard?tab=essays&filter=pending');
  }
  expect(apiPost).not.toHaveBeenCalled();

  const gradedCard = container.querySelector('[data-essay-id="essay-graded"]') as HTMLElement;
  expect(gradedCard.classList.contains('clickable')).toBe(true);
  fireEvent.click(gradedCard);
  expect(navigatedTo).toBe('/writing/result?essay_id=essay-graded');

  const reviewedCard = container.querySelector('[data-essay-id="essay-reviewed"]') as HTMLElement;
  expect(reviewedCard.classList.contains('clickable')).toBe(true);
  fireEvent.click(reviewedCard);
  expect(navigatedTo).toBe('/writing/result?essay_id=essay-reviewed');

  const flaggedCard = container.querySelector('[data-essay-id="essay-flagged"]') as HTMLElement;
  expect(flaggedCard.classList.contains('clickable')).toBe(true);
  fireEvent.click(flaggedCard);
  expect(navigatedTo).toBe('/writing/result?essay_id=essay-flagged');

  const deliveredCard = container.querySelector('[data-essay-id="essay-delivered"]') as HTMLElement;
  expect(deliveredCard.classList.contains('clickable')).toBe(true);
  fireEvent.click(deliveredCard);
  expect(navigatedTo).toBe('/writing/result?essay_id=essay-delivered');

  const failedCard = container.querySelector('[data-essay-id="essay-failed"]') as HTMLElement;
  expect(failedCard.classList.contains('clickable')).toBe(false);
});

it('activates Bài đã nộp and applies filter=pending from query parameters and hides new badge when 0 new feedback', async () => {
  window.history.replaceState(null, '', '/writing/dashboard?tab=essays&filter=pending');
  setupWritingApi([
    { id: 'essay-delivered', status: 'delivered', is_flagged: false, has_new_feedback: false, task_type: 'task2', created_at: '2026-12-01T10:00:00Z', prompt_preview: 'Delivered essay' },
    { id: 'essay-pending', status: 'pending', is_flagged: false, has_new_feedback: false, task_type: 'task2', created_at: '2026-12-02T10:00:00Z', prompt_preview: 'Pending essay' },
  ]);

  const { container } = render(
    <>
      <WritingShell />
      <WritingBehavior />
    </>,
  );

  await waitFor(() => expect(container.querySelector('#tab-essays')?.classList.contains('active')).toBe(true));
  expect(container.querySelector('#content-essays')?.classList.contains('hidden')).toBe(false);
  expect(container.querySelector('[data-essay-id="essay-pending"]')).toBeTruthy();
  expect(container.querySelector('[data-essay-id="essay-delivered"]')).toBeNull();
  expect(container.querySelector('#essays-new-badge')?.classList.contains('hidden')).toBe(true);
});

it('renders "2 mới" on the /home Writing skill card when new_feedback_count > 0', async () => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (path: string) => {
        if (path === '/api/student/permissions') return { writing: true };
        if (path === '/api/student/home-summary') {
          return {
            student: { name: 'An' },
            skills: {
              writing: {
                last_band: 7.0,
                essays_count: 3,
                essays_in_progress: 1,
                new_feedback_count: 2,
                primary_cta: 'Xem bài viết',
                primary_cta_url: '/writing/dashboard',
              },
            },
          };
        }
        return { has_class: false };
      }),
    },
  });

  const { container } = render(
    <>
      <HomeShell />
      <HomeBehavior />
    </>,
  );

  await waitFor(() => expect(container.querySelector('[data-skill="writing"] .home-new-badge')?.textContent).toBe('2 mới'));
  const card = container.querySelector('[data-skill="writing"]') as HTMLElement;
  expect(card.querySelector('.js-sub')?.textContent).toContain('3 bài đã nộp');

  const pendingLink = card.querySelector('.home-pending-link') as HTMLAnchorElement;
  expect(pendingLink).toBeTruthy();
  expect(pendingLink.getAttribute('href')).toBe('/writing/dashboard?tab=essays&filter=pending');
  expect(pendingLink.textContent).toBe('1 đang chờ');

  // Avoid nested-interactive `<a>` inside `role="link"` while keeping two clean sibling links.
  expect(card.getAttribute('role')).toBeNull();
  expect(card.getAttribute('tabindex')).toBeNull();
  const ctaLink = card.querySelector('a.js-cta') as HTMLAnchorElement;
  expect(ctaLink).toBeTruthy();
  expect(ctaLink.getAttribute('href')).toBe('/writing/dashboard');
  expect(ctaLink.textContent).toBe('Xem bài viết');

  // Clicking the pending link stops propagation so parent card click handler does not hijack it.
  fireEvent.click(pendingLink);
  expect(navigatedTo).toBe('');

  // Clicking non-link space on the card still navigates to /writing/dashboard.
  fireEvent.click(card.querySelector('h3')!);
  expect(navigatedTo).toBe('/writing/dashboard');
});

it('keeps role="link" on /home Writing card when essays_in_progress is 0 (no pending anchor)', async () => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (path: string) => {
        if (path === '/api/student/permissions') return { writing: true };
        if (path === '/api/student/home-summary') {
          return {
            student: { name: 'An' },
            skills: {
              writing: {
                last_band: 7.0,
                essays_count: 3,
                essays_in_progress: 0,
                new_feedback_count: 0,
                primary_cta: 'Xem bài viết',
                primary_cta_url: '/writing/dashboard',
              },
            },
          };
        }
        return { has_class: false };
      }),
    },
  });

  const { container } = render(
    <>
      <HomeShell />
      <HomeBehavior />
    </>,
  );

  await waitFor(() => expect(container.querySelector('[data-skill="writing"] .js-sub')?.textContent).toBe('3 bài đã nộp'));
  const card = container.querySelector('[data-skill="writing"]') as HTMLElement;
  expect(card.querySelector('.home-pending-link')).toBeNull();
  expect(card.getAttribute('role')).toBe('link');
  expect(card.getAttribute('tabindex')).toBe('0');
  fireEvent.click(card);
  expect(navigatedTo).toBe('/writing/dashboard');
});

it('renders classic Writing dashboard with tab=essays&filter=pending through SkillHubSwitch when learner_v2 is enabled (M1)', async () => {
  profileState.current = { id: 'learner-p4', learner_v2_enabled: true };
  window.history.replaceState(null, '', '/writing/dashboard?tab=essays&filter=pending');
  setupWritingApi([
    { id: 'essay-delivered', status: 'delivered', is_flagged: false, has_new_feedback: false, task_type: 'task2', created_at: '2026-12-01T10:00:00Z', prompt_preview: 'Delivered essay' },
    { id: 'essay-pending', status: 'pending', is_flagged: false, has_new_feedback: false, task_type: 'task2', created_at: '2026-12-02T10:00:00Z', prompt_preview: 'Pending essay' },
  ]);

  const { container } = render(
    <SkillHubSwitch skill="writing">
      <WritingShell />
      <WritingBehavior />
    </SkillHubSwitch>,
  );

  await waitFor(() => expect(container.querySelector('#tab-essays')?.classList.contains('active')).toBe(true));
  expect(container.querySelector('[data-essay-id="essay-pending"]')).toBeTruthy();
  expect(container.querySelector('[data-essay-id="essay-delivered"]')).toBeNull();
});

it('preserves essays error message when GET /api/writing/my-essays fails and keeps requested filter across retry (M2)', async () => {
  window.history.replaceState(null, '', '/writing/dashboard?tab=essays&filter=pending');
  let essayAttempts = 0;
  const get = vi.fn(async (path: string) => {
    if (path.includes('/api/writing/my-assignments')) return { assignments: [], student: null };
    if (path.includes('/api/writing/my-essays')) {
      essayAttempts += 1;
      if (essayAttempts === 1) throw Object.assign(new Error('Service unavailable'), { status: 503 });
      return {
        essays: [
          { id: 'essay-delivered', status: 'delivered', is_flagged: false, has_new_feedback: false, task_type: 'task2', created_at: '2026-12-01T10:00:00Z', prompt_preview: 'Delivered essay' },
          { id: 'essay-pending', status: 'pending', is_flagged: false, has_new_feedback: false, task_type: 'task2', created_at: '2026-12-02T10:00:00Z', prompt_preview: 'Pending essay' },
        ],
        student: null,
      };
    }
    if (path.includes('/api/student/permissions')) return { writing: true };
    if (path.includes('/api/writing/prompt-bank')) return { enabled: false, prompts: [] };
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn(async () => ({})) } });

  const { container } = render(
    <>
      <WritingShell />
      <WritingBehavior />
    </>,
  );

  await waitFor(() => expect(container.querySelector('#essays-list .wd-inline-error')).toBeTruthy());
  expect(container.querySelector('#tab-essays')?.classList.contains('active')).toBe(true);
  expect(container.querySelector('#essays-list')?.textContent).not.toContain('Chưa có');

  const retryBtn = container.querySelector('#error-retry') as HTMLElement;
  expect(retryBtn).toBeTruthy();
  expect(retryBtn.classList.contains('hidden')).toBe(false);
  fireEvent.click(retryBtn);

  await waitFor(() => expect(container.querySelector('[data-essay-id="essay-pending"]')).toBeTruthy());
  expect(container.querySelector('[data-essay-id="essay-delivered"]')).toBeNull();
  expect(container.querySelector('[data-tip-filter="all"]')?.classList.contains('is-active')).toBe(true);
  expect(container.querySelector('[data-tip-type-filter="all"]')?.classList.contains('is-active')).toBe(true);
  expect(container.querySelector('[data-pb-filter="all"]')?.classList.contains('is-active')).toBe(true);
  expect(essayAttempts).toBe(2);
});

it('synchronously clears #essays-new-badge on account switch before the new account response arrives (M3)', async () => {
  let resolveSecondAccount!: (value: unknown) => void;
  const pendingSecondAccount = new Promise((resolve) => { resolveSecondAccount = resolve; });
  let accountPhase = 1;
  const get = vi.fn((path: string) => {
    if (path.includes('/api/writing/my-assignments')) return Promise.resolve({ assignments: [], student: null });
    if (path.includes('/api/writing/my-essays')) {
      if (accountPhase === 1) {
        return Promise.resolve({
          essays: [
            { id: 'essay-a1', status: 'delivered', is_flagged: false, has_new_feedback: true, task_type: 'task2', created_at: '2026-12-01T10:00:00Z', prompt_preview: 'A1' },
          ],
          student: null,
        });
      }
      return pendingSecondAccount;
    }
    if (path.includes('/api/student/permissions')) return Promise.resolve({ writing: true });
    if (path.includes('/api/writing/prompt-bank')) return Promise.resolve({ enabled: false, prompts: [] });
    return Promise.resolve({});
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn(async () => ({})) } });

  const { container, rerender } = render(
    <>
      <WritingShell />
      <WritingBehavior />
    </>,
  );

  const badge = container.querySelector('#essays-new-badge') as HTMLElement;
  await waitFor(() => expect(badge.textContent).toBe('1 mới'));
  expect(badge.classList.contains('hidden')).toBe(false);
  expect(container.querySelector('[data-tip-filter="all"]')?.classList.contains('is-active')).toBe(true);
  expect(container.querySelector('[data-tip-type-filter="all"]')?.classList.contains('is-active')).toBe(true);
  expect(container.querySelector('[data-pb-filter="all"]')?.classList.contains('is-active')).toBe(true);

  const deliveredFilterBtn = container.querySelector('.essay-filter-btn[data-filter="delivered"]') as HTMLElement;
  fireEvent.click(deliveredFilterBtn);
  expect(deliveredFilterBtn.classList.contains('is-active')).toBe(true);
  expect(container.querySelector('[data-tip-filter="all"]')?.classList.contains('is-active')).toBe(true);

  accountPhase = 2;
  authState.user = { id: 'learner-p4-b' };
  rerender(
    <>
      <WritingShell />
      <WritingBehavior />
    </>,
  );

  expect(badge.textContent).toBe('');
  expect(badge.classList.contains('hidden')).toBe(true);
  expect(container.querySelector('.essay-filter-btn[data-filter="all"]')?.classList.contains('is-active')).toBe(true);
  expect(deliveredFilterBtn.classList.contains('is-active')).toBe(false);
  expect(container.querySelector('[data-tip-filter="all"]')?.classList.contains('is-active')).toBe(true);
  expect(container.querySelector('[data-tip-type-filter="all"]')?.classList.contains('is-active')).toBe(true);
  expect(container.querySelector('[data-pb-filter="all"]')?.classList.contains('is-active')).toBe(true);

  resolveSecondAccount({ essays: [], student: null });
  await waitFor(() => expect(container.querySelector('#essays-list')?.textContent).not.toContain('Đang tải'));
  expect(badge.textContent).toBe('');
  expect(badge.classList.contains('hidden')).toBe(true);
});
