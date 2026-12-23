/** D-421 LIS-SKILLS-ERROR-RETRY-1: /listening/skills retry and learner-facing empty copy. */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningSkillsBehavior } from '@/app/(authed-listening)/listening/skills/listening-skills-behavior';

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-a' } as { id: string } | null }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));

const DRILLS = {
  items: [{ id: 'dr-1', test_id: 'DR-1', title: 'Form L1', drill_type: 'form', level: 'L1',
    task: 'T1', user_attempt_count: 0, user_submitted_attempt_count: 0 }],
};

beforeEach(() => {
  auth.status = 'signed-in';
  auth.user = { id: 'learner-a' };
  window.history.replaceState(null, '', '/listening/skills');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('D-421 /listening/skills error retry', () => {
  it('Thử lại refetches after a failed load and shows the drill list', async () => {
    let calls = 0;
    const getWith = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error('503');
      return DRILLS;
    });
    Object.assign(window, { api: { getWith } });

    render(<ListeningSkillsBehavior />);
    const alert = await screen.findByRole('alert');
    fireEvent.click(within(alert).getByRole('button', { name: 'Thử lại' }));

    expect(await screen.findByText('Form L1')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(getWith).toHaveBeenCalledTimes(2);
  });

  it('the empty state speaks to learners, not about admins or skill drills', async () => {
    Object.assign(window, { api: { getWith: vi.fn(async () => ({ items: [] })) } });

    const { container } = render(<ListeningSkillsBehavior />);
    await screen.findByText('Chưa có bài luyện nào sẵn sàng.');
    const empty = container.querySelector('#state-empty') as HTMLElement;
    expect(empty.textContent).toContain('Bài luyện mới sẽ hiện ở đây khi có.');
    expect(empty.textContent).not.toMatch(/admin|skill drill/i);
  });

  it('refetches the list for a different account (replaces the retired `[accountKey]` deps regex)', async () => {
    const getWith = vi.fn(async () => DRILLS);
    Object.assign(window, { api: { getWith } });

    const { rerender } = render(<ListeningSkillsBehavior />);
    await screen.findByText('Form L1');
    expect(getWith).toHaveBeenCalledTimes(1);

    auth.user = { id: 'learner-b' };
    rerender(<ListeningSkillsBehavior />);
    await screen.findByText('Form L1');
    expect(getWith).toHaveBeenCalledTimes(2);
  });
});
