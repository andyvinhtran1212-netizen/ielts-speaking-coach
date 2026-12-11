import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));

import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';
import { WritingBehavior } from '@/app/(authed-writing)/writing/dashboard/writing-behavior';

const authState = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-pb-1' } }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => authState,
}));

vi.mock('@/lib/auth/auth-me-single-flight.mjs', () => ({
  getAuthMeProfile: () => null,
  subscribeAuthMeProfile: () => () => {},
}));

const originalLocation = window.location;

beforeEach(() => {
  authState.status = 'signed-in';
  authState.user = { id: 'learner-pb-1' };
  window.history.replaceState(null, '', '/writing/dashboard?tab=prompt-bank');
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      get href() { return originalLocation.href; },
      set href(_value: string) {},
      get search() { return originalLocation.search; },
      get pathname() { return originalLocation.pathname; },
      assign: vi.fn(),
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
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = vi.fn();
  }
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
  window.history.replaceState(null, '', '/');
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  vi.restoreAllMocks();
});

function stubPromptBankApi(prompts: Array<Record<string, unknown>>) {
  const get = vi.fn((path: string) => {
    if (path.includes('/api/writing/my-assignments')) return Promise.resolve({ assignments: [], student: null });
    if (path.includes('/api/writing/my-essays')) return Promise.resolve({ essays: [], student: null });
    if (path.includes('/api/student/permissions')) return Promise.resolve({ writing: true });
    if (path.includes('/api/writing/self-practice/eligibility')) return Promise.resolve({ enabled: false, eligible: false });
    if (path.includes('/api/writing/prompt-bank')) return Promise.resolve({ enabled: true, prompts });
    return Promise.resolve({});
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post: vi.fn(async () => ({})) } });
}

it('hides empty Task tabs, shows whitelisted >=2 Vietnamese topics and Vietnamese difficulty, and combines filters', async () => {
  stubPromptBankApi([
    {
      id: 'p-t1-ed',
      title: 'School Chart',
      prompt_text: 'Describe school enrollment.',
      task_type: 'task1_academic',
      difficulty: 'beginner',
      tags: ['education', 'line-graph', 'course:2'],
    },
    {
      id: 'p-t2-ed',
      title: 'University Essay',
      prompt_text: 'Discuss university tuition.',
      task_type: 'task2',
      difficulty: 'intermediate',
      tags: ['course:2', 'education', 'opinion', 'formal', 'mystery_tag'],
    },
    {
      id: 'p-t2-env',
      title: 'Clean Energy',
      prompt_text: 'Discuss renewable power.',
      task_type: 'task2',
      difficulty: 'custom_band',
      tags: ['environment', 'science'],
    },
  ]);

  const { container } = render(
    <>
      <WritingShell />
      <WritingBehavior />
    </>,
  );

  await waitFor(() => expect(container.querySelectorAll('#pb-list .pb-card-wrap').length).toBe(3));

  // Task 1 General has 0 prompts -> hidden; Task 1 Academic (1) & Task 2 (2) visible
  const generalTab = container.querySelector('[data-pb-filter="task1_general"]') as HTMLButtonElement;
  expect(generalTab.hidden).toBe(true);
  expect(generalTab.classList.contains('hidden')).toBe(true);
  expect((container.querySelector('[data-pb-filter="task2"]') as HTMLButtonElement).hidden).toBe(false);

  // Topic row shows only education (count 2); hides environment (1), science (1), course:2, opinion, formal, line-graph, mystery_tag
  const topicRow = container.querySelector('#pb-topic-filters') as HTMLElement;
  expect(topicRow.classList.contains('hidden')).toBe(false);
  const topicBtns = Array.from(topicRow.querySelectorAll('[data-pb-topic]')).map((el) => el.textContent?.trim());
  expect(topicBtns).toEqual(['Tất cả', 'Giáo dục']);

  // Difficulty row translates standard levels and keeps raw fallback
  const diffRow = container.querySelector('#pb-difficulty-filters') as HTMLElement;
  expect(diffRow.classList.contains('hidden')).toBe(false);
  const diffBtns = Array.from(diffRow.querySelectorAll('[data-pb-difficulty]')).map((el) => el.textContent?.trim());
  expect(diffBtns).toEqual(['Tất cả', 'Cơ bản', 'Trung bình', 'custom_band']);

  // Card pills display Vietnamese difficulty (plus raw fallback for unknown)
  const cats = Array.from(container.querySelectorAll('#pb-list .tip-card__cat')).map((el) => el.textContent);
  expect(cats).toEqual(['Cơ bản', 'Trung bình', 'custom_band']);

  // Combine Task 2 + Giáo dục + Trung bình -> narrows to p-t2-ed and preserves focus on re-rendered chips
  fireEvent.click(container.querySelector('[data-pb-filter="task2"]') as HTMLElement);
  expect(Array.from(container.querySelectorAll('[data-pb-id]')).map((el) => el.getAttribute('data-pb-id'))).toEqual(['p-t2-ed', 'p-t2-env']);

  const topicBtn = container.querySelector('[data-pb-topic="education"]') as HTMLButtonElement;
  topicBtn.focus();
  expect(document.activeElement).toBe(topicBtn);
  fireEvent.click(topicBtn);
  expect(Array.from(container.querySelectorAll('[data-pb-id]')).map((el) => el.getAttribute('data-pb-id'))).toEqual(['p-t2-ed']);
  const rebuiltTopicBtn = container.querySelector('[data-pb-topic="education"]') as HTMLButtonElement;
  expect(rebuiltTopicBtn).not.toBe(topicBtn);
  expect(document.activeElement).toBe(rebuiltTopicBtn);

  const diffBtn = container.querySelector('[data-pb-difficulty="intermediate"]') as HTMLButtonElement;
  diffBtn.focus();
  expect(document.activeElement).toBe(diffBtn);
  fireEvent.click(diffBtn);
  expect(Array.from(container.querySelectorAll('[data-pb-id]')).map((el) => el.getAttribute('data-pb-id'))).toEqual(['p-t2-ed']);
  const rebuiltDiffBtn = container.querySelector('[data-pb-difficulty="intermediate"]') as HTMLButtonElement;
  expect(rebuiltDiffBtn).not.toBe(diffBtn);
  expect(document.activeElement).toBe(rebuiltDiffBtn);

  // Open prompt modal -> displays translated Vietnamese difficulty
  fireEvent.click(container.querySelector('[data-pb-id="p-t2-ed"]') as HTMLElement);
  await waitFor(() => expect(container.querySelector('#tip-modal-meta')?.textContent).toBe('Task 2 · Trung bình'));
});

it('hides #pb-topic-filters completely when no topic reaches >= 2 prompts', async () => {
  stubPromptBankApi([
    {
      id: 'p-1',
      title: 'Single Science',
      prompt_text: 'Science prompt.',
      task_type: 'task2',
      difficulty: 'advanced',
      tags: ['science', 'course:1', 'formal'],
    },
    {
      id: 'p-2',
      title: 'Single Work',
      prompt_text: 'Work prompt.',
      task_type: 'task2',
      difficulty: 'beginner',
      tags: ['work', 'opinion'],
    },
  ]);

  const { container } = render(
    <>
      <WritingShell />
      <WritingBehavior />
    </>,
  );

  await waitFor(() => expect(container.querySelectorAll('#pb-list .pb-card-wrap').length).toBe(2));
  const topicRow = container.querySelector('#pb-topic-filters') as HTMLElement;
  expect(topicRow.classList.contains('hidden')).toBe(true);
  expect(topicRow.children.length).toBe(0);
  expect(Array.from(container.querySelectorAll('#pb-list .tip-card__cat')).map((el) => el.textContent)).toEqual([
    'Nâng cao',
    'Cơ bản',
  ]);
});
