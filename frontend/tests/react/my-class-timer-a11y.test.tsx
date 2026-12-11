import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MyClassWorkspace } from '@/app/(authed-my-class)/course/assigned/my-class-workspace';

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const CLASS = { id: 'c1', name: 'Lớp 1', description: null, course: null };

describe('MyClassWorkspace countdown timer accessibility (MYCLASS-TIMER-A11Y-1)', () => {
  beforeEach(() => {
    (window as any).showToast = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete (window as any).api;
    delete (window as any).showToast;
  });

  it('renders .mc-countdown with role="timer" and aria-live="off" rather than "polite"', async () => {
    const dueAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const payload = {
      has_class: true,
      class: CLASS,
      classes: [CLASS],
      assignments: [
        {
          item_id: 'item-due-1',
          state: 'assigned',
          submitted_at: null,
          passed_at: null,
          score: null,
          course_action: 'start',
          is_late: false,
          is_missing: false,
          writing_expected: null,
          review_state: null,
          band: null,
          result_path: null,
          assignment: {
            id: 'a-due-1',
            cohort_id: 'c1',
            cohort_name: 'Lớp 1',
            title: 'Bài đọc có hạn nộp',
            skill: 'reading',
            instructions: null,
            due_at: dueAt,
            content_config: {},
          },
        },
      ],
      lessons: [],
      progress: { total: 1, submitted: 0, todo: 1, missing: 0, late: 0, on_time_pct: null },
      degraded: [],
    };
    const get = vi.fn(async () => payload);
    (window as any).api = { get, getWith: get };

    render(<MyClassWorkspace />);

    const timer = await screen.findByRole('timer');
    expect(timer.classList.contains('mc-countdown')).toBe(true);
    expect(timer.getAttribute('role')).toBe('timer');
    expect(timer.getAttribute('aria-live')).toBe('off');
    expect(timer.getAttribute('aria-live')).not.toBe('polite');
  });
});
